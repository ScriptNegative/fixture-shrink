import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,readFile,readdir,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {shrinkFile} from '../skills/fixture-shrink/scripts/shrink.mjs';

const cli=fileURLToPath(new URL('../skills/fixture-shrink/scripts/shrink.mjs',import.meta.url));
const stdinExample=fileURLToPath(new URL('../examples/stdin/',import.meta.url));
const checker=`import{readFileSync}from'node:fs';
try{
 const d=JSON.parse(readFileSync(process.argv[2],'utf8'));
 if(d.schemaVersion!==1||!Array.isArray(d.items)||d.items.some(x=>!x||typeof x.key!=='string'||!x.key)){console.error('VALIDATION: missing fields');process.exit(1)}
 if(new Set(d.items.map(x=>x.key)).size>new Set(d.items.map(x=>x.key.trim().toLowerCase())).size){console.error('REPRO: collision');process.exit(1)}
}catch(e){console.error('VALIDATION: '+e.message);process.exit(1)}`;

test('stdin init, focused reduction, and replay compose with compact output and three confirmations',async()=>{
  await fixture(async({directory,oraclePath,out})=>{
    const input = path.join(stdinExample,'input.json');
    const oracle = path.join(directory,'stdin oracle.json');
    const run = (...args) => spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
    const created = run('init','--out',oracle,'--stdin','--stream','stdout','--exit-code','0',
      '--signature','REPRO: duplicate-event','--signature','REGION: EU','--exclude','VALIDATION:',
      '--preserve','/schemaVersion','--',process.execPath,path.join(stdinExample,'check.mjs'));
    assert.equal(created.status,0,created.stderr);
    const config = JSON.parse(await readFile(oracle,'utf8'));
    assert.equal(config.input_mode,'stdin');
    assert.deepEqual(config.expect.includes,['REPRO: duplicate-event','REGION: EU']);
    const missing = run('reduce',input,'--oracle',oracle,'--out',out,'--focus','/missing');
    assert.equal(missing.status,1);
    assert.match(missing.stderr,/focus pointer does not resolve/);
    await assert.rejects(access(out));

    const reduced = run('reduce',input,'--oracle',oracle,'--out',out,'--focus','/events','--compact','--confirmations','3');
    assert.equal(reduced.status,0,reduced.stderr);
    const output = path.join(out,'reduced.json');
    const original = JSON.parse(await readFile(input,'utf8'));
    const bytes = await readFile(output,'utf8');
    const result = JSON.parse(bytes);
    assert.equal(bytes,`${JSON.stringify(result)}\n`);
    assert.deepEqual(result,{...original,events:[{id:'Ticket-17',region:'EU'},{id:' TICKET-17 ',region:'EU'}]});
    const report = JSON.parse(await readFile(path.join(out,'report.json'),'utf8'));
    assert.deepEqual(report.reduction_options.focus,['/events']);
    assert.ok(report.reduction.trace.every(({path})=>path==='/events'||path.startsWith('/events/')));
    const checked = run('check',output,'--oracle',oracle,'--confirmations','3');
    assert.equal(checked.status,0,checked.stderr);
    const evidence = JSON.parse(checked.stdout);
    assert.equal(evidence.verified,true);
    assert.deepEqual(evidence.runs.map(o=>o.exit_code),[0,0,0]);
    assert.equal(JSON.parse(await readFile(oraclePath,'utf8')).expect.exit_code,1);
  });
});

async function fixture(run) {
  const parent=path.resolve(tmpdir());
  const directory=await mkdtemp(path.join(parent,'fixture-shrink-cli-'));
  const input=path.join(directory,'input with spaces.json');
  const oraclePath=path.join(directory,'oracle.json');
  const program=path.join(directory,'check with spaces.mjs');
  const out=path.join(directory,'result');
  const value={schemaVersion:1,metadata:{extra:'irrelevant'},items:[...Array.from({length:8},(_,i)=>({key:`sku-${i}`,notes:'not part of the failure'})),{key:'needle',notes:'noise'},{key:' NEEDLE ',notes:'noise'}]};
  const config={command:[process.execPath,program,'{input}'],expect:{exit_code:1,stream:'stderr',includes:'REPRO: collision'},preserve:['/schemaVersion']};
  await writeFile(input,JSON.stringify(value));
  await writeFile(program,checker);
  await writeFile(oraclePath,JSON.stringify(config));
  try {await run({directory,input,oraclePath,program,out,value,config});}
  finally {
    const resolved=path.resolve(directory);
    assert.ok(resolved.startsWith(`${parent}${path.sep}`)&&path.basename(resolved).startsWith('fixture-shrink-cli-'));
    await rm(resolved,{recursive:true,force:true});
  }
}

test('real process reduction keeps the observed business failure and rejects unrelated validation errors',async()=>{
  await fixture(async({input,oraclePath,program,out})=>{
    const original=await readFile(input);
    const report=await shrinkFile(input,oraclePath,out,{maxRuns:80});
    assert.equal(report.verified,true);
    assert.equal(report.status,'reduced');
    assert.ok(report.runs.length<=80);
    assert.equal(report.final_confirmations,2);
    const reduced=JSON.parse(await readFile(path.join(out,'reduced.json'),'utf8'));
    assert.equal(reduced.schemaVersion,1);
    assert.equal(reduced.items.length,2);
    assert.deepEqual(reduced.items.map(item=>Object.keys(item)),[['key'],['key']]);
    const replay=spawnSync(process.execPath,[program,path.join(out,'reduced.json')],{encoding:'utf8'});
    assert.equal(replay.status,1);
    assert.match(replay.stderr,/REPRO: collision/);
    assert.ok(report.runs.some(run=>run.verdict==='uninteresting'&&run.stderr.preview.includes('VALIDATION:')));
    assert.ok(report.reduction.accepted_reductions>0);
    assert.deepEqual(await readFile(input),original);
    assert.deepEqual((await readdir(out)).sort(),['reduced.json','report.json','report.md']);
    const disk=JSON.parse(await readFile(path.join(out,'report.json'),'utf8'));
    assert.equal(disk.result.sha256,report.result.sha256);
  });
});

test('six-run budget preserves final replays and returns an explicitly partial verified result',async()=>{
  await fixture(async({input,oraclePath,out})=>{
    const report=await shrinkFile(input,oraclePath,out,{maxRuns:6});
    assert.equal(report.status,'budget_exhausted');
    assert.equal(report.verified,true);
    assert.equal(report.runs.length,6);
    assert.deepEqual(report.runs.map(run=>run.phase),['baseline-original','baseline-original','baseline-normalized','baseline-normalized','final','final']);
    assert.equal(report.final_confirmations,2);
    assert.equal(report.reduction.candidates_tested,0);
    assert.deepEqual(report.reduction.trace,[]);
    assert.match(await readFile(path.join(out,'report.md'),'utf8'),/0 tested, 0 accepted/);
  });
});

test('a capped search reports only candidates whose oracle actually ran',async()=>{
  await fixture(async({input,oraclePath,out})=>{
    const report=await shrinkFile(input,oraclePath,out,{maxRuns:8});
    assert.equal(report.status,'budget_exhausted');
    assert.equal(report.reduction.candidates_tested,1);
    assert.equal(report.reduction.trace.length,1);
    assert.equal(report.runs.filter(run=>run.phase==='candidate'&&run.repeat===1).length,1);
    assert.equal(report.final_confirmations,2);
  });
});

test('three confirmations cover every reduction phase and leave room for final replays',async()=>{
  await fixture(async({input,oraclePath,program,out})=>{
    await writeFile(input,'{"schemaVersion":1,"trigger":true,"noise":42}');
    await writeFile(program,`import {readFileSync} from 'node:fs';
const candidate = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (candidate.trigger === true) {
  console.error('REPRO: collision');
  process.exitCode = 1;
}`);
    const args = ['reduce',input,'--oracle',oraclePath,'--out',out,'--confirmations','3'];
    const tooSmall = spawnSync(process.execPath,[cli,...args,'--max-runs','8'],{encoding:'utf8'});
    assert.equal(tooSmall.status,1);
    assert.match(tooSmall.stderr,/at least 9/);
    await assert.rejects(access(out));

    const reduced = spawnSync(process.execPath,[cli,...args,'--max-runs','14'],{encoding:'utf8'});
    assert.equal(reduced.status,0,reduced.stderr);
    assert.equal(JSON.parse(reduced.stdout).required_confirmations,3);
    const report = JSON.parse(await readFile(path.join(out,'report.json'),'utf8'));
    assert.equal(report.limits.confirmations,3);
    assert.equal(report.runs.length,14);
    assert.deepEqual(JSON.parse(await readFile(path.join(out,'reduced.json'),'utf8')),{schemaVersion:1,trigger:true});
    for (const phase of ['baseline-original','baseline-normalized','candidate','final']) {
      assert.deepEqual(report.runs.filter(run=>run.phase===phase&&run.verdict==='interesting').map(run=>run.repeat),[1,2,3]);
    }
    assert.equal(report.final_confirmations,3);
  });
});

test('check rejects a failure that disappears on the requested third run',async()=>{
  await fixture(async({directory,input,oraclePath,program,config})=>{
    const counter = path.join(directory,'check-count.txt');
    await writeFile(counter,'0');
    await writeFile(program,`import {readFileSync, writeFileSync} from 'node:fs';
const counter = process.argv[3];
const count = Number(readFileSync(counter, 'utf8')) + 1;
writeFileSync(counter, String(count));
if (count < 3) {
  console.error('REPRO: collision');
  process.exitCode = 1;
}`);
    await writeFile(oraclePath,JSON.stringify({...config,command:[...config.command,counter]}));
    const checked = spawnSync(process.execPath,[cli,'check',input,'--oracle',oraclePath,'--confirmations','3'],{encoding:'utf8'});
    assert.equal(checked.status,2,checked.stderr);
    const evidence = JSON.parse(checked.stdout);
    assert.equal(evidence.verified,false);
    assert.equal(evidence.required_confirmations,3);
    assert.deepEqual(evidence.runs.map(run=>run.verdict),['interesting','interesting','uninteresting']);
  });
});

test('the original must reproduce twice and normalized JSON must reproduce independently',async()=>{
  await fixture(async({directory,input,oraclePath,program,out,config})=>{
    await writeFile(program,`import{readFileSync}from'node:fs';const s=readFileSync(process.argv[2],'utf8');if(s.includes('"style":"compact"')){console.error('REPRO: collision');process.exit(1)}`);
    await writeFile(input,'{"style":"compact","schemaVersion":1}');
    const report=await shrinkFile(input,oraclePath,out);
    assert.equal(report.status,'normalization_rejected');
    assert.equal(report.verified,false);
    assert.equal(report.runs.length,3);
    await assert.rejects(access(path.join(out,'reduced.json')));
    const out2=path.join(directory,'wrong-matcher');
    await writeFile(oraclePath,JSON.stringify({...config,expect:{...config.expect,includes:'unrelated symptom'}}));
    const mismatch=await shrinkFile(input,oraclePath,out2);
    assert.equal(mismatch.status,'baseline_rejected');
    assert.equal(mismatch.runs.length,1);
    assert.equal(mismatch.result,null);
  });
});

test('compact mode verifies and saves the same unindented fixture bytes',async()=>{
  await fixture(async({input,oraclePath,program,out})=>{
    await writeFile(program,`import {readFileSync} from 'node:fs';
const bytes = readFileSync(process.argv[2], 'utf8');
if (bytes.includes('"style":"compact"')) {
  console.error('REPRO: collision');
  process.exitCode = 1;
}`);
    const original = '{"schemaVersion":1,"style":"compact","metadata":"irrelevant"}';
    await writeFile(input,original);
    const result = spawnSync(process.execPath,[cli,'reduce',input,'--oracle',oraclePath,'--out',out,'--compact'],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).output_format,'compact');

    const output = path.join(out,'reduced.json');
    const reduced = await readFile(output,'utf8');
    assert.equal(reduced,'{"schemaVersion":1,"style":"compact"}\n');
    const digest = createHash('sha256').update(reduced).digest('hex');
    const report = JSON.parse(await readFile(path.join(out,'report.json'),'utf8'));
    assert.equal(report.normalization.output_format,'compact');
    assert.equal(report.result.sha256,digest);
    const final = report.runs.filter(run=>run.phase==='final');
    assert.deepEqual(final.map(run=>run.input_sha256),[digest,digest]);
    assert.deepEqual(final.map(run=>run.verdict),['interesting','interesting']);
    const checked = spawnSync(process.execPath,[cli,'check',output,'--oracle',oraclePath],{encoding:'utf8'});
    assert.equal(checked.status,0,checked.stderr);
    assert.equal(JSON.parse(checked.stdout).verified,true);
    assert.equal(await readFile(input,'utf8'),original);
  });
});

test('final instability keeps an unverified candidate and never publishes reduced.json',async()=>{
  await fixture(async({directory,input,oraclePath,program,out,config})=>{
    const counter=path.join(directory,'counter.txt');
    await writeFile(program,`import{readFileSync,writeFileSync,existsSync}from'node:fs';const f=process.argv[3];const n=existsSync(f)?Number(readFileSync(f,'utf8'))+1:1;writeFileSync(f,String(n));if(n<=5){console.error('REPRO: collision');process.exit(1)}`);
    await writeFile(oraclePath,JSON.stringify({...config,command:[process.execPath,program,'{input}',counter]}));
    const report=await shrinkFile(input,oraclePath,out,{maxRuns:6});
    assert.equal(report.status,'unstable_result');
    assert.equal(report.verified,false);
    assert.equal(report.final_confirmations,1);
    assert.equal(report.result.path,'candidate.json');
    await assert.rejects(access(path.join(out,'reduced.json')));
  });
});

test('an oracle cannot change a candidate silently',async()=>{
  await fixture(async({input,oraclePath,program,out})=>{
    await writeFile(program,`import{writeFileSync}from'node:fs';writeFileSync(process.argv[2],'{}');console.error('REPRO: collision');process.exit(1)`);
    await assert.rejects(shrinkFile(input,oraclePath,out),/modified or replaced its candidate/);
    const report=JSON.parse(await readFile(path.join(out,'report.json'),'utf8'));
    assert.equal(report.status,'error');
    assert.equal(report.verified,false);
    assert.equal(report.runs[0].input_unchanged,false);
    await assert.rejects(access(path.join(out,'reduced.json')));
  });
});

test('candidate replacement with an identical hardlink cannot make the helper overwrite the original',async()=>{
  await fixture(async({input,oraclePath,program,out,config})=>{
    const original=await readFile(input);
    await writeFile(program,`import{unlinkSync,linkSync}from'node:fs';unlinkSync(process.argv[2]);linkSync(process.argv[3],process.argv[2]);console.error('REPRO: collision');process.exit(1)`);
    await writeFile(oraclePath,JSON.stringify({...config,command:[process.execPath,program,'{input}',input]}));
    await assert.rejects(shrinkFile(input,oraclePath,out),/modified or replaced/);
    assert.deepEqual(await readFile(input),original);
    const report=JSON.parse(await readFile(path.join(out,'report.json'),'utf8'));
    assert.equal(report.status,'error');
    assert.equal(report.runs.length,1);
    assert.equal(report.runs[0].input_unchanged,false);
    assert.ok((await readdir(out)).every(name=>!name.startsWith('.fixture-shrink-')));
  });
});

test('preflight validation and exclusive output prevent accidental overwrites or lossy input handling',async()=>{
  await fixture(async({directory,input,oraclePath,out})=>{
    await writeFile(input,'{"unsafe":9007199254740993}');
    await assert.rejects(shrinkFile(input,oraclePath,out),/safe|integer/i);
    await assert.rejects(access(out));
    await writeFile(input,Buffer.from([0x7b,0x22,0xff,0x22,0x3a,0x31,0x7d]));
    await assert.rejects(shrinkFile(input,oraclePath,out),/encoded data|encoding|UTF/i);
    await writeFile(input,'{"schemaVersion":1,"items":[]}');
    await assert.rejects(shrinkFile(input,oraclePath,directory),/EEXIST/);
    await assert.rejects(shrinkFile(input,oraclePath,out,{maxRuns:5}),/6 to 10000/);
    assert.ok((await readdir(directory)).includes('oracle.json'));
  });
});

test('CLI validates flags, exits distinctly for baseline rejection, and keeps stdout machine-readable',async()=>{
  await fixture(async({directory,input,oraclePath,out})=>{
    const command=(args)=>spawnSync(process.execPath,[cli,...args],{cwd:directory,encoding:'utf8'});
    for(const args of [[],[input,'--oracle',oraclePath],[input,'--oracle',oraclePath,'--out',out,'--max-runs','6.5'],[input,'--oracle',oraclePath,'--oracle',oraclePath,'--out',out]]) {
      const result=command(args);
      assert.equal(result.status,1,result.stderr);
      assert.equal(result.stdout,'');
    }
    const valid=command([input,'--oracle',oraclePath,'--out',out,'--max-runs','6']);
    assert.equal(valid.status,0,valid.stderr);
    assert.equal(JSON.parse(valid.stdout).status,'budget_exhausted');
    const wrong=path.join(directory,'missing-failure');
    await writeFile(input,'{"schemaVersion":1,"items":[]}');
    const rejected=command([input,'--oracle',oraclePath,'--out',wrong]);
    assert.equal(rejected.status,2,rejected.stderr);
    assert.equal(JSON.parse(rejected.stdout).verified,false);
  });
});

test('init, check and reduce work together with a relative checker and an explicit working directory',async()=>{
  await fixture(async({directory,input,oraclePath,program,out})=>{
    const generated = path.join(directory,'generated oracle.json');
    const command = (...args) => spawnSync(process.execPath,[cli,...args],{encoding:'utf8'});
    assert.equal(command('--version').stdout.trim(),'0.3.0');
    assert.match(command('--help').stdout,/init .*\n[\s\S]*check .*\n[\s\S]*reduce /);
    const initArgs = ['init','--out',generated,'--signature','REPRO: collision','--preserve','/schemaVersion',
      '--',process.execPath,path.basename(program),'{input}'];
    const created = command(...initArgs);
    assert.equal(created.status,0,created.stderr);
    assert.equal(JSON.parse(created.stdout).oracle,generated);
    const config = await readFile(generated);
    assert.equal(command(...initArgs).status,1);
    assert.deepEqual(await readFile(generated),config);
    assert.deepEqual(JSON.parse(config).command,[process.execPath,path.basename(program),'{input}']);
    const invalid = command('init','--out',path.join(directory,'bad.json'),'--signature','REPRO: collision','--',process.execPath);
    assert.equal(invalid.status,1);
    assert.match(invalid.stderr,/standalone \{input\}/);

    const original = await readFile(input);
    const matched = command('check',input,'--oracle',generated,'--cwd',directory);
    assert.equal(matched.status,0,matched.stderr);
    const checked = JSON.parse(matched.stdout);
    assert.equal(checked.verified,true);
    assert.equal(checked.input_bytes,original.length);
    assert.equal(checked.oracle.cwd,directory);
    assert.deepEqual(checked.runs.map(run=>run.verdict),['interesting','interesting']);

    const reduced = command('reduce',input,'--oracle',generated,'--out',out,'--cwd',directory);
    assert.equal(reduced.status,0,reduced.stderr);
    const replay = command('check',path.join(out,'reduced.json'),'--oracle',generated,'--cwd',directory);
    assert.equal(replay.status,0,replay.stderr);
    assert.equal(JSON.parse(replay.stdout).verified,true);
    assert.deepEqual(await readFile(input),original);

    const mismatch = command('check',input,'--oracle',oraclePath,'--cwd',path.join(directory,'missing'));
    assert.equal(mismatch.status,2,mismatch.stderr);
    const rejected = JSON.parse(mismatch.stdout);
    assert.equal(rejected.verified,false);
    assert.equal(rejected.runs[0].verdict,'unresolved');
    assert.match(rejected.runs[0].error,/Could not run oracle/);
  });
});

test('check rejects an oracle that changes its copy of the input',async()=>{
  await fixture(async({input,oraclePath,program})=>{
    const original = await readFile(input);
    await writeFile(program,`import{writeFileSync}from'node:fs';writeFileSync(process.argv[2],'{}');console.error('REPRO: collision');process.exit(1)`);
    const checked = spawnSync(process.execPath,[cli,'check',input,'--oracle',oraclePath],{encoding:'utf8'});
    assert.equal(checked.status,1);
    assert.match(checked.stderr,/modified or replaced its candidate/);
    assert.deepEqual(await readFile(input),original);
  });
});

test('opt-in string mode reduces a real delimiter bug while structural defaults leave the message intact',async()=>{
  await fixture(async({directory,input,oraclePath,program,out,config})=>{
    const message='note:noise😀more text:trailing content';
    await writeFile(program,`import{readFileSync}from'node:fs';try{const d=JSON.parse(readFileSync(process.argv[2],'utf8'));if(d.schemaVersion!==1||typeof d.message!=='string'||!d.message.startsWith('note:')||d.message.length<=5){console.error('VALIDATION: invalid envelope');process.exit(1)}if(d.message.split(':')[1]!==d.message.slice(5)){console.error('REPRO: collision');process.exit(1)}}catch(e){console.error('VALIDATION: '+e.message);process.exit(1)}`);
    await writeFile(input,JSON.stringify({schemaVersion:1,message,noise:{remove:'extra text'}}));
    const original=await readFile(input);
    const structural=await shrinkFile(input,oraclePath,path.join(directory,'structural'),{maxRuns:100});
    assert.equal(structural.verified,true);
    assert.deepEqual(structural.reduction_options,{shrink_strings:false});
    assert.equal(JSON.parse(await readFile(path.join(directory,'structural','reduced.json'),'utf8')).message,message);
    const report=await shrinkFile(input,oraclePath,out,{maxRuns:250,shrinkStrings:true});
    assert.equal(report.verified,true);
    assert.equal(report.status,'reduced');
    assert.equal(report.version,'0.3.0');
    assert.deepEqual(report.reduction_options,{shrink_strings:true});
    assert.equal(JSON.parse(await readFile(path.join(out,'reduced.json'),'utf8')).message,'note::');
    assert.ok(report.reduction.trace.some(item=>item.operation.startsWith('remove_string_chunks[')&&item.accepted));
    assert.equal(report.final_confirmations,2);
    assert.ok(report.runs.length<=250);
    assert.deepEqual(await readFile(input),original);
    assert.match(await readFile(path.join(out,'report.md'),'utf8'),/String-value reduction: enabled/);
  });
});

test('standalone CLI string flag accepts either position and rejects duplicates or a value',async()=>{
  await fixture(async({directory,input,oraclePath,out})=>{
    const command=args=>spawnSync(process.execPath,[cli,...args],{cwd:directory,encoding:'utf8'});
    for(const args of [
      [input,'--shrink-strings','false','--oracle',oraclePath,'--out',out],
      [input,'--oracle',oraclePath,'--out',out,'--shrink-strings','--shrink-strings'],
      [input,'--shrink-strings=true','--oracle',oraclePath,'--out',out]
    ]) {
      const result=command(args);
      assert.equal(result.status,1,result.stderr);
      assert.equal(result.stdout,'');
    }
    for(const [index,args]of[
      [input,'--shrink-strings','--oracle',oraclePath,'--out',path.join(directory,'first'),'--max-runs','6'],
      [input,'--oracle',oraclePath,'--out',path.join(directory,'last'),'--max-runs','6','--shrink-strings']
    ].entries()) {
      const result=command(args);
      assert.equal(result.status,0,result.stderr);
      const report=JSON.parse(await readFile(path.join(directory,index===0?'first':'last','report.json'),'utf8'));
      assert.equal(report.reduction_options.shrink_strings,true);
      assert.equal(report.runs.length,6);
    }
  });
});

test('invalid string-mode API options fail before output creation or command execution',async()=>{
  await fixture(async({input,oraclePath,out})=>{
    for(const shrinkStrings of [null,'true',1,[]])await assert.rejects(shrinkFile(input,oraclePath,out,{shrinkStrings}),/boolean/);
    await assert.rejects(access(out));
  });
});

test('a missing output parent gives actionable guidance before the oracle can run',async()=>{
  await fixture(async({directory,input,oraclePath,program,config})=>{
    const marker=path.join(directory,'oracle-was-run.txt');
    await writeFile(program,`import{writeFileSync}from'node:fs';writeFileSync(process.argv[3],'ran');console.error('REPRO: collision');process.exit(1)`);
    await writeFile(oraclePath,JSON.stringify({...config,command:[process.execPath,program,'{input}',marker]}));
    const missing=path.join(directory,'missing-parent');
    const out=path.join(missing,'result');
    const result=spawnSync(process.execPath,[cli,input,'--oracle',oraclePath,'--out',out],{cwd:directory,encoding:'utf8'});
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.match(result.stderr,/Output parent must already exist/);
    assert.match(result.stderr,/Create it first/);
    await assert.rejects(access(missing));
    await assert.rejects(access(marker));
  });
});
