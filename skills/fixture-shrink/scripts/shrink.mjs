#!/usr/bin/env node
import {realpathSync} from 'node:fs';
import {readFile, writeFile, mkdir, mkdtemp, rmdir, unlink, stat, lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {validateFocus, validatePreserve, minimize} from './reduce.mjs';
import {validateOracle, runOracle} from './oracle.mjs';

const fail = message => { throw new Error(message); };
const hash = value => createHash('sha256').update(value).digest('hex');
const serialize = (value, spaces = 2) => `${JSON.stringify(value, null, spaces)}\n`;
export const version = '0.3.0';
const defaultConfirmations = 2;
const maxInputBytes = 1024 * 1024;
const maxOracleBytes = 64 * 1024;
// Formatted results can exceed the source limit because of indentation.
const maxCheckBytes = 32 * 1024 * 1024;

async function readBounded(file, maximum) {
  const info = await stat(file);
  if (!info.isFile() || info.size > maximum) fail(`Expected a regular file no larger than ${maximum} bytes: ${file}`);
  const buffer = await readFile(file);
  if (buffer.length > maximum) fail(`File exceeds ${maximum} bytes: ${file}`);
  // Invalid UTF-8 must not silently become replacement characters.
  new TextDecoder('utf-8', {fatal:true}).decode(buffer);
  return buffer;
}

const parse = buffer => JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
const readOracle = async file => validateOracle(parse(await readBounded(path.resolve(file), maxOracleBytes)));

async function observeCandidate(directory, input, oracle, cwd) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const candidatePath = path.join(directory, `.fixture-shrink-${randomUUID()}.json`);
  await writeFile(candidatePath, bytes, {flag:'wx', mode:0o600});
  try {
    const identity = await lstat(candidatePath);
    const observed = await runOracle(oracle, candidatePath, {cwd});
    let intact = false;
    try {
      const after = await lstat(candidatePath);
      intact = after.isFile() && !after.isSymbolicLink() && after.nlink === 1 && after.dev === identity.dev
        && after.ino === identity.ino && after.size === bytes.length
        && bytes.equals(await readBounded(candidatePath, bytes.length));
    } catch { /* Missing or replaced candidates fail the integrity check. */ }
    const preview = text => ({preview:text.slice(0,2048), preview_truncated:text.length>2048, sha256:hash(text)});
    return {...observed, stdout:preview(observed.stdout), stderr:preview(observed.stderr), input_unchanged:intact,
      input_sha256:hash(bytes), input_bytes:bytes.length};
  } finally {
    await unlink(candidatePath).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

function requireIntact(observation) {
  if (!observation.input_unchanged) fail('Oracle modified or replaced its candidate input; use a read-only oracle');
}

function validateConfirmations(confirmations) {
  if (!Number.isSafeInteger(confirmations) || confirmations < 2 || confirmations > 10) {
    fail('confirmations must be an integer from 2 to 10');
  }
}

async function checkFile(inputPath, oraclePath, cwd, confirmations) {
  validateConfirmations(confirmations);
  const input = path.resolve(inputPath);
  const bytes = await readBounded(input, maxCheckBytes);
  const sha256 = hash(bytes);
  const oracle = await readOracle(oraclePath);
  validatePreserve(parse(bytes), oracle.preserve);
  const directory = await mkdtemp(path.join(tmpdir(), 'fixture-shrink-check-'));
  try {
    const runs = [];
    for (let repeat = 1; repeat <= confirmations; repeat++) {
      const observed = await observeCandidate(directory, bytes, oracle, cwd);
      requireIntact(observed);
      runs.push({repeat, ...observed});
      if (observed.verdict !== 'interesting') break;
    }
    const sourceUnchanged = hash(await readBounded(input, maxCheckBytes)) === sha256;
    const verified = sourceUnchanged && runs.length === confirmations && runs.every(run => run.verdict === 'interesting');
    return {status:!sourceUnchanged ? 'source_changed' : verified ? 'matched' : 'mismatch', verified,
      input, input_bytes:bytes.length, input_sha256:sha256, oracle:{...oracle,cwd}, required_confirmations:confirmations, runs};
  } finally {
    await rmdir(directory).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

function markdown(report) {
  const search = report.reduction;
  const {focus} = report.reduction_options;
  const replay = report.oracle.input_mode === 'stdin'
    ? 'Send the result file to the command on standard input. Run from the recorded working directory.'
    : 'Replace the standalone {input} argument with the result file. Run from the recorded working directory.';
  const searchLines = search ? [
    `Candidate search: ${search.candidates_tested} tested, ${search.accepted_reductions} accepted.`,
    search.reason === 'budget_exhausted' ? 'Search stopped to reserve final replays.' : 'No further deletion accepted.'
  ] : [];
  const lines = ['# FixtureShrink result', '', `Status: **${report.status}**. Final replay verified: **${report.verified}**.`, '',
    `Oracle runs: ${report.runs.length}/${report.limits.max_runs}.`,
    `Matches required per check: ${report.limits.confirmations}.`,
    ...searchLines,
    `Original: ${report.source.bytes} bytes. Normalized: ${report.normalization.bytes} bytes.`,
    `Result: ${report.result ? `${report.result.bytes} bytes in ${report.result.path}` : 'no accepted result'}.`, '',
    `Output format: **${report.normalization.output_format}**.`, '',
    ...(focus?.length ? ['Focused paths (JSON Pointer):', '', '```json', JSON.stringify(focus), '```', ''] : []),
    `String-value reduction: ${report.reduction_options.shrink_strings ? 'enabled (Unicode code points)' : 'disabled (structure only)'}.`, '',
    'The matcher identifies an observed failure signature; it does not establish the same root cause or a global minimum.', '',
    '## Replay command', '', 'Arguments (no shell):', '', '```json', JSON.stringify(report.oracle.command), '```', '',
    replay, '',
    '## Evidence', '', 'Expected exit code and literal output:', '', '```json', serialize(report.oracle.expect).trimEnd(), '```', '',
    'See report.json for the exact matcher, protected pointers, hashes, ordered run observations, and reduction trace. Output previews are bounded; classification uses the complete captured output within the configured byte limit.', '',
    'Review the fixture and report before sharing. No secret removal, process isolation, environment snapshot, or application source-drift verification is performed.'];
  if (report.note) lines.splice(4,0,report.note,'');
  return `${lines.join('\n')}\n`;
}

export async function shrinkFile(inputPath, oraclePath, outputPath, {
  maxRuns=80, cwd=process.cwd(), shrinkStrings=false, compact=false, confirmations=defaultConfirmations, focus=[]
}={}) {
  if (!Number.isSafeInteger(maxRuns) || maxRuns < 6 || maxRuns > 10000) fail('max-runs must be an integer from 6 to 10000');
  validateConfirmations(confirmations);
  const baselineAndFinalRuns = 3 * confirmations;
  if (maxRuns < baselineAndFinalRuns) fail(`max-runs must be at least ${baselineAndFinalRuns} for ${confirmations} confirmations`);
  if (typeof shrinkStrings !== 'boolean') fail('shrinkStrings must be a boolean');
  if (typeof compact !== 'boolean') fail('compact must be a boolean');
  const sourcePath = path.resolve(inputPath);
  const output = path.resolve(outputPath);
  const workingDirectory = path.resolve(cwd);
  const source = await readBounded(sourcePath, maxInputBytes);
  const originalHash = hash(source);
  const value = parse(source);
  const oracle = await readOracle(oraclePath);
  // Validate protected paths before executing the user's command or creating output.
  validatePreserve(value,oracle.preserve);
  validateFocus(value,focus);
  const serializeFixture = value => serialize(value, compact ? 0 : 2);
  const normalized = serializeFixture(value);
  try {
    await mkdir(output,{mode:0o700}); // Intentionally refuses to reuse an existing directory.
  } catch(error) {
    if (error.code==='ENOENT' || error.code==='ENOTDIR') fail(`Output parent must already exist as a directory: ${path.dirname(output)}. Create it first; --out must name a new directory.`);
    throw error;
  }
  const report = {
    format:1,tool:'FixtureShrink',version,created_at:new Date().toISOString(),
    status:'in_progress',verified:false,
    source:{path:sourcePath,sha256:originalHash,bytes:source.length},
    oracle:{...oracle,cwd:workingDirectory},limits:{max_runs:maxRuns,confirmations},
    reduction_options:{shrink_strings:shrinkStrings,...(focus.length ? {focus:[...new Set(focus)]} : {})},
    normalization:{json_parse_stringify:true,output_format:compact?'compact':'pretty',bytes:Buffer.byteLength(normalized),sha256:hash(normalized),note:'Whitespace, number spelling, object-key ordering, and duplicate-key representation are normalized by JavaScript JSON parsing/serialization.'},
    runs:[],reduction:null,result:null,final_confirmations:0
  };

  const observe = async (bytes, phase, metadata={}) => {
    if (report.runs.length >= maxRuns) fail('Internal run budget exhausted');
    const observed = await observeCandidate(output, bytes, oracle, workingDirectory);
    report.runs.push({index:report.runs.length+1, phase, ...metadata, ...observed});
    requireIntact(observed);
    return observed.verdict;
  };

  const finish = async (status, bytes, verified, note) => {
    report.status=status;
    report.verified=verified;
    if (note) report.note=note;
    if (bytes!==undefined) {
      const filename=verified?'reduced.json':'candidate.json';
      await writeFile(path.join(output,filename),bytes,{flag:'wx',mode:0o600});
      report.result={path:filename,sha256:hash(bytes),bytes:Buffer.byteLength(bytes)};
    }
    await writeFile(path.join(output,'report.json'),serialize(report),{flag:'wx',mode:0o600});
    await writeFile(path.join(output,'report.md'),markdown(report),{flag:'wx',mode:0o600});
    return report;
  };

  try {
    for (let repeat = 1; repeat <= confirmations; repeat++) {
      if (await observe(source,'baseline-original',{repeat})!=='interesting') {
        return await finish('baseline_rejected',undefined,false,`The original input must match in all ${confirmations} baseline runs. Check the command and use a specific, repeatable failure signature.`);
      }
    }
    for (let repeat = 1; repeat <= confirmations; repeat++) {
      if (await observe(normalized,'baseline-normalized',{repeat})!=='interesting') {
        const hint = compact ? '' : ' Try --compact if the checker expects JSON without indentation.';
        return await finish('normalization_rejected',undefined,false,`The normalized JSON did not preserve the required signature.${hint}`);
      }
    }
    const reduction=await minimize(value,{
      maxCandidates:maxRuns<baselineAndFinalRuns+confirmations?0:maxRuns,preserve:oracle.preserve,shrinkStrings,focus,
      test:async (candidate, metadata) => {
        // Reserve a full set of final replays and enough runs to confirm this candidate.
        if (report.runs.length + 2 * confirmations > maxRuns) return 'stop';
        const bytes=serializeFixture(candidate);
        for (let repeat = 1; repeat <= confirmations; repeat++) {
          const verdict = await observe(bytes,'candidate',{...metadata,repeat});
          if (verdict !== 'interesting') return repeat === 1 ? verdict : 'unresolved';
        }
        return 'interesting';
      }
    });
    // The reducer counts its stop callback, but no oracle ran for that candidate.
    const trace = reduction.trace.filter(candidate => candidate.verdict !== 'stop');
    report.reduction={candidates_tested:trace.length,accepted_reductions:reduction.accepted_reductions,reason:reduction.reason,trace};
    const best=serializeFixture(reduction.value);
    for (let repeat = 1; repeat <= confirmations; repeat++) {
      if (await observe(best,'final',{repeat})!=='interesting') {
        return await finish('unstable_result',best,false,`The final candidate did not pass all ${confirmations} replays. Investigate flakiness or stateful side effects.`);
      }
      report.final_confirmations++;
    }
    if (hash(await readBounded(sourcePath,maxInputBytes))!==originalHash) {
      return await finish('source_changed',best,false,'The original input changed during this run. The tool does not edit it; inspect oracle side effects or concurrent writers.');
    }
    const status=reduction.reason==='budget_exhausted'?'budget_exhausted':reduction.accepted_reductions?'reduced':'unchanged';
    return await finish(status,best,true);
  } catch (error) {
    // Preserve observed evidence on an operational failure without labeling a fixture verified.
    if (report.status==='in_progress') {
      await finish('error',undefined,false,error.message).catch(()=>{});
    }
    throw error;
  }
}

const usage = `Usage: fixture-shrink <command>

  init --signature <text> ... [--exclude <text> ...] [--out oracle.json]
       [--stream stderr|stdout] [--exit-code N] [--preserve <pointer> ...]
       [--stdin] -- <executable> [args ...]
  check <input.json> --oracle <oracle.json> [--cwd <directory>] [--confirmations N]
  reduce <input.json> --oracle <oracle.json> --out <new-directory>
       [--cwd <directory>] [--max-runs N] [--confirmations N] [--focus <pointer> ...]
       [--shrink-strings] [--compact]

Use init to save your checker and expected failure, check to verify a fixture,
and reduce to keep verified deletions. Confirmations default to 2 (range: 2–10).
Put a standalone '{input}' in the checker arguments unless you use --stdin.
You can omit reduce for the original syntax.
Use --version to show the installed version.`;

function flags(args, schema) {
  const options = Object.create(null);
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    const equals = token.indexOf('=');
    const name = equals < 0 ? token : token.slice(0, equals);
    if (!Object.hasOwn(schema, name)) fail(`Unknown option ${name}. See --help.`);
    const kind = schema[name];
    if (kind !== 'repeat' && Object.hasOwn(options, name)) fail(`Duplicate option ${name}.`);
    if (kind === 'boolean') {
      if (equals >= 0) fail(`${name} does not take a value.`);
      options[name] = true;
      continue;
    }
    const value = equals < 0 ? args[++index] : token.slice(equals + 1);
    if (value === undefined || (equals < 0 && value.startsWith('--')) || (kind !== 'repeat' && value === '')) fail(`${name} requires a value.`);
    if (kind === 'repeat') (options[name] ??= []).push(value);
    else options[name] = value;
  }
  return options;
}

function decimal(value, fallback, label) {
  if (value === undefined) return fallback;
  if (!/^(?:0|[1-9]\d*)$/.test(value)) fail(`${label} must be a non-negative decimal integer.`);
  return Number(value);
}

const print = value => process.stdout.write(serialize(value));
const oneOrMany = values => values.length === 1 ? values[0] : values;

async function main(args) {
  if (args.length === 1 && args[0] === '--version') {
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if ((args.length === 1 && args[0] === '--help') ||
      (args.length === 2 && ['init','check','reduce'].includes(args[0]) && args[1] === '--help')) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  if (args[0] === 'init') {
    const separator = args.indexOf('--');
    if (separator < 0) fail('Place -- before the checker command. See --help.');
    const options = flags(args.slice(1, separator), {
      '--out':'value', '--signature':'repeat', '--exclude':'repeat', '--stream':'value', '--exit-code':'value',
      '--preserve':'repeat', '--stdin':'boolean'
    });
    if (!options['--signature']) fail('init requires --signature.');
    const expect = {includes:oneOrMany(options['--signature']), stream:options['--stream'] ?? 'stderr', exit_code:decimal(options['--exit-code'], 1, '--exit-code')};
    if (options['--exclude']) expect.excludes = oneOrMany(options['--exclude']);
    const oracle = validateOracle({
      command:args.slice(separator + 1), preserve:options['--preserve'],
      input_mode:options['--stdin'] ? 'stdin' : 'file', expect
    });
    const output = path.resolve(options['--out'] ?? 'oracle.json');
    await writeFile(output, serialize(oracle), {flag:'wx', mode:0o600});
    print({status:'created', oracle:output});
    return 0;
  }

  const checking = args[0] === 'check';
  const [input, ...rest] = (checking || args[0] === 'reduce') ? args.slice(1) : args;
  if (!input || input.startsWith('--')) fail(usage);
  const common = {'--oracle':'value', '--cwd':'value', '--confirmations':'value'};
  const options = flags(rest, checking ? common : {...common, '--out':'value', '--max-runs':'value', '--focus':'repeat', '--shrink-strings':'boolean', '--compact':'boolean'});
  if (!options['--oracle']) fail('--oracle is required. See --help.');
  const cwd = path.resolve(options['--cwd'] ?? process.cwd());
  const confirmations = decimal(options['--confirmations'], defaultConfirmations, '--confirmations');
  if (checking) {
    const result = await checkFile(input, options['--oracle'], cwd, confirmations);
    print(result);
    return result.verified ? 0 : 2;
  }

  if (!options['--out']) fail('reduce requires --out. See --help.');
  const output = path.resolve(options['--out']);
  const maxRuns = decimal(options['--max-runs'], 80, '--max-runs');
  const report = await shrinkFile(input, options['--oracle'], output, {
    maxRuns, cwd, confirmations, focus:options['--focus'], shrinkStrings:options['--shrink-strings'] === true, compact:options['--compact'] === true
  });
  print({status:report.status, verified:report.verified, original_bytes:report.source.bytes, normalized_bytes:report.normalization.bytes,
    result_bytes:report.result?.bytes ?? null, oracle_runs:report.runs.length, max_runs:maxRuns,
    required_confirmations:report.limits.confirmations, output_format:report.normalization.output_format, output});
  return report.verified ? 0 : report.status === 'unstable_result' ? 3 : 2;
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`FixtureShrink: ${error.message}`);
    process.exitCode = 1;
  }
}
