import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tick } from './scheduler.mjs';
import { hash, handbook } from './state.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(),'neuro-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
const sample=(seq,failures=0,successes=0)=>()=>({schema:1,seq,rules:[],methods:[],
 sessions:[{failures,successes,task:'private',evidence:[{text:'sensitive'}]}]});
const reflect=()=>({summary:'review',playbook:'proposed revision'});

test('no empty calls, manual wake, cursor survives restart and source regression',async t=>{
  const dir=temp(t);
  let calls=0;
  const opts={dir,read:sample(0),interval:0,reflect(){calls++;return reflect();}};
  assert.equal(await tick(opts),'idle');
  assert.equal(await tick({...opts,wake:true}),'reviewed');
  assert.equal(await tick({...opts,read:sample(1)}),'reviewed');
  assert.equal(await tick({...opts,read:sample(1)}),'idle');
  assert.equal(await tick(opts),'source-regressed');
  assert.equal(calls,2);
  assert.doesNotMatch(readFileSync(join(dir,'state.json'),'utf8'),/private|sensitive/);
});

test('pending batches retry with backoff, circuit opens, eventual recovery',async t=>{
  const dir=temp(t);
  const opts={dir,read:sample(1),reflect:()=>null,hourly:100000};
  assert.equal(await tick({...opts,now:0}),'retry');
  assert.equal(await tick({...opts,now:1000}),'waiting');
  opts.read=sample(2);
  assert.equal(await tick({...opts,now:30000}),'retry');
  assert.equal(await tick({...opts,now:90000}),'retry');
  assert.equal(await tick({...opts,now:91000}),'circuit-open');
  assert.equal(await tick({...opts,now:3690000,reflect:({sample})=>{
    assert.equal(sample.seq,1);
    return reflect();
  }}),'reviewed');
});

test('timeout aborts model, reservation survives timeout',async t=>{
  let aborted=false;
  const opts={dir:temp(t),now:0,read:sample(2),timeout:10,hourly:8000,
    reflect:({signal})=>new Promise(()=>signal.addEventListener('abort',()=>aborted=true))};
  assert.equal(await tick(opts),'retry');
  assert.ok(aborted);
  assert.equal(await tick({...opts,now:30000}),'budget');
});

test('worse results or integrity failure revert the playbook',async t=>{
  const dir=temp(t);
  const initial=handbook(dir).current();
  assert.equal(await tick({dir,read:sample(3,0,3),reflect,interval:0}),'reviewed');
  assert.equal(handbook(dir).current(),'proposed revision');
  assert.equal(await tick({dir,read:sample(6,2,4),reflect}),'rolled-back');
  assert.equal(handbook(dir).current(),initial);
  handbook(dir).revise('next','reason',0);
  writeFileSync(join(dir,'versions',hash('next')+'.md'),'modified');
  assert.equal(handbook(dir).current(),initial);
});

test('read real engine from isolated fixture',async t=>{
  const {createEngine}=await import('../src/engine.mjs');
  const dataDir=temp(t), dir=temp(t);
  await createEngine({dataDir}).record({id:'1',sessionId:'abc',type:'user',
    text:'test',task:'edit',scale:'small',at:Date.now()});
  const read=()=>createEngine({dataDir,readOnly:true}).snapshot();
  assert.equal(await tick({dir,read,interval:0}),'reviewed');
  assert.equal(await tick({dir,read}),'idle');
  assert.ok(existsSync(join(dir,'journal')));
});

test('independent monitor and worker shut down without touching source', async t=>{
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const {fileURLToPath}=await import('node:url');
  const {setTimeout:delay}=await import('node:timers/promises');
  const {createEngine}=await import('../src/engine.mjs');
  const dataDir=temp(t),dir=temp(t);
  await createEngine({dataDir}).record({id:'1',sessionId:'abc',type:'user',
    text:'offline',task:'edit',scale:'small',at:Date.now()});
  const env={...process.env,NEURO_DATA_DIR:dataDir,NEURO_RESIDENT_DIR:dir,NEURO_REFLECTOR:''};
  const script=fileURLToPath(new URL('./agent.mjs',import.meta.url));
  const child=spawn(process.execPath,[script,'run'],{env,windowsHide:true});
  const closed=once(child,'close');
  const timer=setTimeout(()=>child.kill(),15000);
  try {
    for(let i=0;i<80 && !existsSync(join(dir,'journal'));i++) await delay(100);
    const stop=spawn(process.execPath,[script,'stop'],{env,windowsHide:true});
    assert.equal((await once(stop,'close'))[0],0);
    assert.equal((await closed)[0],0);
    const beat=JSON.parse(readFileSync(join(dir,'heartbeat.json'),'utf8'))
    assert.equal(beat.stopped,true)
    assert.equal(beat.intervalMs,1200000)
    assert.equal(JSON.parse(readFileSync(join(dir,'model-status.json'),'utf8')).mode,'offline-statistics')
    assert.equal(JSON.parse(readFileSync(join(dir,'state.json'),'utf8')).seq,1);
    assert.equal(createEngine({dataDir,readOnly:true}).snapshot().seq,1);
  } finally { clearTimeout(timer); if (child.exitCode===null) child.kill(); }
});

test('adapter resolving from abort cannot turn a timeout into success',async t=>{
  const dir=temp(t)
  const result=await tick({dir,now:0,read:sample(3,0,3),timeout:15,
    reflect:({signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>resolve(reflect())))})
  assert.equal(result,'retry')
  assert.equal(existsSync(join(dir,'journal')),false)
  const state=JSON.parse(readFileSync(join(dir,'state.json')))
  assert.equal(state.seq,0)
  assert.equal(state.pending.seq,3)
  assert.equal(state.charges.length,1)
})

test('pending model review survives offline restart and rolling budget boundaries',async t=>{
  const dir=temp(t),hour=3600000
  let calls=0
  const options={dir,read:sample(4,1,3),timeout:15,interval:0,hourly:8000,daily:16000,
    reflect:()=>{calls++;return new Promise(()=>{})}}
  assert.equal(await tick({...options,now:0}),'retry')
  assert.equal(await tick({...options,reflect:undefined,now:30000}),'adapter-unavailable')
  const state=()=>JSON.parse(readFileSync(join(dir,'state.json')))
  assert.equal(state().pending.seq,4)
  assert.equal(state().seq,0)
  assert.equal(await tick({...options,now:hour-1}),'budget')
  assert.equal(await tick({...options,now:hour}),'retry')
  assert.equal(await tick({...options,now:24*hour-1}),'budget')
  assert.equal(calls,2)
  assert.equal(await tick({...options,now:24*hour,reflect}),'reviewed')
  assert.deepEqual(state().charges,[hour,24*hour])
  assert.equal(state().pending,null)
})

test('legacy budget hold remains pending across two offline cycles',async t=>{
  const dir=temp(t),path=join(dir,'state.json')
  await tick({dir,read:sample(3),reflect,hourly:0,now:0})
  const state=JSON.parse(readFileSync(path))
  delete state.pendingModel
  writeFileSync(path,JSON.stringify(state))
  for(const now of [1,2]){
    assert.equal(await tick({dir,read:sample(5),now}),'adapter-unavailable')
    assert.equal(JSON.parse(readFileSync(path)).pending.seq,3)
  }
})

test('rewound or replaced source invalidates a queued sample before another charge',async t=>{
  for(const read of [sample(2,0,2),sample(4,2,2)]){
    const dir=temp(t)
    assert.equal(await tick({dir,now:0,read:sample(4,1,3),reflect:()=>null}),'retry')
    let calls=0
    assert.equal(await tick({dir,now:30000,read,reflect(){calls++;return reflect()}}),'source-changed')
    const state=JSON.parse(readFileSync(join(dir,'state.json')))
    assert.equal(calls,0)
    assert.equal(state.charges.length,1)
    assert.equal(state.seq,0)
    assert.equal(state.pending,null)
    assert.equal(await tick({dir,now:31000,read,reflect}),'reviewed')
  }
})

test('source regression while reflecting cannot commit a stale review',async t=>{
  const dir=temp(t)
  let read=sample(4,1,3)
  const status=await tick({dir,read:()=>read(),reflect:()=>{read=sample(2);return reflect()}})
  assert.equal(status,'source-changed')
  assert.equal(existsSync(join(dir,'journal')),false)
  assert.equal(JSON.parse(readFileSync(join(dir,'state.json'))).charges.length,1)
})

test('manual rollback during review targets the prior version exactly once',async t=>{
  const dir=temp(t), initial=handbook(dir).current()
  handbook(dir).revise('active','test',1)
  const read=sample(3,0,3)
  const status=await tick({dir,read,reflect:()=>{
    writeFileSync(join(dir,'rollback'),'true')
    return reflect()
  }})
  assert.equal(status,'rollback-pending')
  assert.equal(handbook(dir).current(),'active')
  assert.equal(await tick({dir,read,rollback:true,wake:true}),'rolled-back')
  assert.equal(handbook(dir).current(),initial)
  assert.equal(existsSync(join(dir,'journal')),false)
})

test('isolated engine truncation during model review preserves last committed cursor',async t=>{
  const {createEngine}=await import('../src/engine.mjs')
  const dataDir=temp(t),dir=temp(t)
  const engine=createEngine({dataDir})
  const add=id=>engine.record({id,sessionId:'test',type:'user',text:'fixture'})
  const read=()=>createEngine({dataDir,readOnly:true}).snapshot()
  add('one')
  assert.equal(await tick({dir,read,interval:0}),'reviewed')
  add('two')
  assert.equal(await tick({dir,read,reflect:()=>{
    writeFileSync(join(dataDir,'events.jsonl'),'')
    return reflect()
  }}),'source-changed')
  assert.equal(await tick({dir,read}),'source-regressed')
  const state=JSON.parse(readFileSync(join(dir,'state.json')))
  assert.equal(state.seq,1)
  assert.equal(state.pending,null)
  assert.equal(state.charges.length,1)
})

test('larger replacement journal invalidates retries while genuine appends preserve the queue',async t=>{
  const {createEngine}=await import('../src/engine.mjs')
  for(const replace of [true,false]){
    const dir=temp(t),dataDir=temp(t),other=temp(t)
    const source=createEngine({dataDir})
    const add=(engine,id)=>engine.record({id,sessionId:'test',type:'user',text:'fixture'})
    add(source,'old')
    const read=prior=>{
      const engine=createEngine({dataDir,readOnly:true})
      return engine.reviewSnapshot(prior)
    }
    assert.equal(await tick({dir,read,now:0,reflect:()=>null}),'retry')
    if(replace){
      const next=createEngine({dataDir:other})
      add(next,'new')
      add(next,'additional')
      writeFileSync(join(dataDir,'events.jsonl'),readFileSync(join(other,'events.jsonl')))
    }else add(source,'additional')
    let calls=0
    const result=await tick({dir,read,now:30000,reflect:({sample})=>{
      calls++
      assert.equal(sample.seq,1)
      assert.doesNotMatch(JSON.stringify(sample),/digest|prefix|fixture|bytes/i)
      return reflect()
    }})
    assert.equal(result,replace?'source-changed':'reviewed')
    assert.equal(calls,replace?0:1)
    const state=JSON.parse(readFileSync(join(dir,'state.json')))
    assert.equal(state.charges.length,replace?1:2)
    assert.equal(state.pending,null)
    assert.ok(!state.pendingPrefix)
  }
})

test('legacy review binds only to an unchanged source and keeps the offline hold',async t=>{
  const {createEngine}=await import('../src/engine.mjs')
  const dataDir=temp(t),dir=temp(t)
  const engine=createEngine({dataDir})
  engine.record({id:'a',sessionId:'one',type:'user',text:'fixture'})
  const read=prior=>createEngine({dataDir,readOnly:true}).reviewSnapshot(prior)
  assert.equal(await tick({dir,read:engine.snapshot,now:0,reflect:()=>null}),'retry')
  assert.equal(await tick({dir,read,now:30000}),'adapter-unavailable')
  const state=JSON.parse(readFileSync(join(dir,'state.json')))
  assert.equal(state.pendingPrefix.bytes,readFileSync(join(dataDir,'events.jsonl')).length)
  assert.ok(!('journalPrefix' in engine.snapshot()))
  assert.equal(state.pendingModel,true)
  assert.equal(state.pending.seq,1)
})
