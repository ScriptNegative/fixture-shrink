import {spawn} from 'node:child_process';
import {open} from 'node:fs/promises';
import path from 'node:path';
import {performance} from 'node:perf_hooks';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new Error(message); };
const nonblank = value => typeof value === 'string' && value.trim().length > 0;

function fields(value, allowed, required, label) {
  if (!object(value)) fail(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`Unknown ${label} field: ${key}`);
  for (const key of required) if (!Object.hasOwn(value, key)) fail(`Missing ${label} field: ${key}`);
}

function integer(value, minimum, maximum, label) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) fail(`${label} must be an integer from ${minimum} to ${maximum}`);
  return value;
}

function literals(value, label) {
  if (nonblank(value)) return value;
  if (!Array.isArray(value) || !value.length || !Array.from(value).every(nonblank)) {
    fail(`${label} must be a non-blank literal string or a non-empty array of them`);
  }
  return [...new Set(value)];
}

export function validateOracle(config) {
  fields(config, ['command', 'expect', 'timeout_ms', 'max_output_bytes', 'preserve', 'input_mode'], ['command', 'expect'], 'oracle');
  if (!Array.isArray(config.command) || !config.command.length || !Array.from(config.command).every(nonblank)) {
    fail('command must be a non-empty array of non-blank strings');
  }
  const input_mode = config.input_mode === undefined ? 'file' : config.input_mode;
  if (!['file', 'stdin'].includes(input_mode)) fail('input_mode must be file or stdin');
  const placeholders = config.command.filter(argument => argument.includes('{input}'));
  if (input_mode === 'stdin' && placeholders.length) fail('stdin commands cannot contain {input}');
  if (input_mode === 'file' && (config.command[0] === '{input}' || placeholders.length !== 1 || placeholders[0] !== '{input}')) {
    fail('command requires exactly one standalone {input} argument, after the executable');
  }
  fields(config.expect, ['exit_code', 'stream', 'includes', 'excludes'], ['exit_code', 'stream', 'includes'], 'expect');
  const exit_code = integer(config.expect.exit_code, 0, 255, 'expect.exit_code');
  if (!['stdout', 'stderr'].includes(config.expect.stream)) fail('expect.stream must be stdout or stderr');
  const expect = {exit_code, stream: config.expect.stream, includes: literals(config.expect.includes, 'expect.includes')};
  if (Object.hasOwn(config.expect, 'excludes')) expect.excludes = literals(config.expect.excludes, 'expect.excludes');
  const timeout_ms = integer(config.timeout_ms === undefined ? 3000 : config.timeout_ms, 50, 60000, 'timeout_ms');
  const max_output_bytes = integer(config.max_output_bytes === undefined ? 65536 : config.max_output_bytes, 1024, 1048576, 'max_output_bytes');
  const preserve = config.preserve === undefined ? [] : config.preserve;
  if (!Array.isArray(preserve) || preserve.some(pointer => typeof pointer !== 'string' || !/^(?:\/(?:[^~]|~[01])*)*$/.test(pointer))) {
    fail('preserve must be an array of RFC 6901 JSON Pointer strings');
  }
  return {command: [...config.command], ...(input_mode === 'stdin' ? {input_mode} : {}), expect,
    timeout_ms, max_output_bytes, preserve: [...new Set(preserve)]};
}

export async function runOracle(inputConfig, inputPath, {cwd = process.cwd()} = {}) {
  const config = validateOracle(inputConfig);
  if (!nonblank(inputPath)) fail('inputPath must be a non-blank path string');
  if (!nonblank(cwd)) fail('cwd must be a non-blank path string');
  const started = performance.now();
  let input;
  let inputError;
  if (config.input_mode === 'stdin') {
    try { input = await open(path.resolve(cwd, inputPath), 'r'); }
    catch (error) { inputError = error; }
  }
  return new Promise(resolve => {
    const output = {stdout: [], stderr: []};
    let bytes = 0;
    let child;
    let timedOut = false;
    let outputLimited = false;
    let failure = null;
    let settled = false;
    let terminating = false;
    let exitCode = null;
    let exitSignal = null;
    let timeout;
    let forceClose;

    function finish(code = exitCode, signal = exitSignal) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(forceClose);
      let stdout = Buffer.concat(output.stdout).toString('utf8');
      let stderr = Buffer.concat(output.stderr).toString('utf8');
      if (!outputLimited) {
        try {
          const decoder = new TextDecoder('utf-8', {fatal: true});
          stdout = decoder.decode(Buffer.concat(output.stdout));
          stderr = decoder.decode(Buffer.concat(output.stderr));
        } catch {
          failure ??= 'Oracle output is not valid UTF-8';
        }
      }
      const exit_code = Number.isInteger(code) ? code : null;
      const actualSignal = typeof signal === 'string' ? signal : null;
      if (actualSignal) failure ??= `Oracle terminated by signal ${actualSignal}`;
      if (exit_code === null && !failure) failure = 'Oracle did not complete with an exit code';
      const unresolved = timedOut || outputLimited || failure !== null || actualSignal !== null || exit_code === null;
      const selectedOutput = config.expect.stream === 'stdout' ? stdout : stderr;
      const matches = exit_code === config.expect.exit_code
        && [].concat(config.expect.includes).every(fragment => selectedOutput.includes(fragment))
        && [].concat(config.expect.excludes ?? []).every(fragment => !selectedOutput.includes(fragment));
      resolve({
        verdict: unresolved ? 'unresolved' : matches ? 'interesting' : 'uninteresting',
        exit_code,
        signal: actualSignal,
        timed_out: timedOut,
        output_limited: outputLimited,
        stdout,
        stderr,
        duration_ms: Math.max(0, Math.round(performance.now() - started)),
        error: failure
      });
    }

    function directKill() {
      if (child && child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch (error) { failure ??= `Could not stop oracle: ${error.message}`; }
      }
    }

    function terminate() {
      if (terminating || settled) return;
      terminating = true;
      // Closing inherited pipes is bounded even if a detached descendant escapes
      // the process group or its parent exits before Windows can inspect the tree.
      forceClose = setTimeout(() => {
        failure ??= 'Oracle streams remained open after termination; detached descendants may still be running';
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        directKill();
        finish();
      }, 1500);
      if (!child?.pid) { finish(); return; }
      if (process.platform === 'win32') {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const executable = path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'taskkill.exe');
        try {
          const killer = spawn(executable, ['/PID', String(child.pid), '/T', '/F'], {shell: false, windowsHide: true, stdio: 'ignore', timeout: 1000});
          killer.once('error', directKill);
          killer.once('close', directKill);
          killer.unref();
        } catch { directKill(); }
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') failure ??= `Could not stop oracle process group: ${error.message}`; directKill(); }
      }
    }

    function collect(stream, chunk) {
      if (settled || terminating) return;
      const remaining = Math.max(0, config.max_output_bytes - bytes);
      if (remaining) output[stream].push(Buffer.from(chunk.subarray(0, remaining)));
      bytes += chunk.length;
      if (bytes > config.max_output_bytes) {
        outputLimited = true;
        terminate();
      }
    }

    const args = config.command.slice(1).map(argument => argument === '{input}' ? inputPath : argument);
    try {
      if (inputError) throw inputError;
      child = spawn(config.command[0], args, {cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: [input?.fd ?? 'ignore', 'pipe', 'pipe']});
      timeout = setTimeout(() => { timedOut = true; terminate(); }, config.timeout_ms);
      child.stdout.on('data', chunk => collect('stdout', chunk));
      child.stderr.on('data', chunk => collect('stderr', chunk));
      child.once('error', error => {
        failure ??= `Could not run oracle: ${error.message}`;
        if (child.pid) terminate(); else finish();
      });
      child.once('exit', (code, signal) => { exitCode = code; exitSignal = signal; });
      child.once('close', (code, signal) => finish(code, signal));
    } catch (error) {
      failure = `Could not run oracle: ${error.message}`;
      finish();
    }
  }).finally(() => input?.close());
}
