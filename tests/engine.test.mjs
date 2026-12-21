import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { createEngine } from '../src/engine.mjs'

function setup(t){
  const dataDir=mkdtempSync(join(tmpdir(),'neuro-test-'))
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}))
  const engine=createEngine({dataDir})
  let at=0
  const base={task:'edit',scale:'small',tool:'write'}
  const add=(sessionId,type,extra={})=>engine.record({...base,sessionId,type,at:++at,...extra})
  const open=id=>add(id,'user',{text:'请写一份摘要'})
  const success=id=>add(id,'tool',{ok:true,args:{target:'note'}})
  const retry=id=>{
    open(id)
    add(id,'tool',{ok:false,required:'target',args:{},error:'missing target'})
    success(id)
  }
  return {engine,dataDir,base,add,open,success,retry}
}

test('empty sessions excluded; correction must be followed by rework',t=>{
  const {engine,add,open}=setup(t)
  add('z','raw')
  assert.deepEqual(engine.snapshot().sessions,[])
  open('a')
  add('a','assistant',{text:'回答 A'})
  add('a','user',{text:'不对，请重做'})
  assert.equal(engine.snapshot().rules.length,0)
  add('a','assistant',{text:'抱歉'})
  assert.equal(engine.snapshot().rules.length,0)
  add('a','assistant',{text:'回答 B'})
  const {rules,sessions}=engine.snapshot()
  assert.equal(rules[0].level,'memory')
  assert.equal(sessions[0].reworkMs,2)
  assert.equal(sessions[0].corrections,1)
  assert.ok(engine.context({sessionId:'a'}).includes('核对'))
})

test('failure without retry or machine-verifiable prerequisite cannot restrict',t=>{
  const {engine,add,open,base,success}=setup(t)
  for(const id of ['a','b','c','d']){
    open(id)
    add(id,'tool',{ok:false,args:{}})
    if(id!=='a') success(id)
  }
  assert.equal(engine.snapshot().rules[0].count,3)
  assert.equal(engine.pre(base).deny,false)
})

test('single call restriction, corrected retry, isolation, rollback and feedback',t=>{
  const {engine,retry,base,add}=setup(t)
  retry('a')
  assert.equal(engine.pre(base).deny,false)
  retry('b');retry('c')
  assert.equal(engine.pre(base).deny,true)
  assert.match(engine.pre(base).reason,/target/)
  for(const diff of [{task:'read'},{scale:'big'},{tool:'read'},{args:{target:'x'}}])
    assert.equal(engine.pre({...base,...diff}).deny,false)
  assert.equal(engine.rollback().rules[0].level,'memory')
  assert.equal(engine.reflect().rules[0].level,'limit')
  add('c','feedback',{falsePositive:true})
  assert.equal(engine.pre(base).deny,false)
})

test('clean repeated successes produce validated reusable method and forward errors',async t=>{
  const {engine,dataDir,success,open}=setup(t)
  for(const id of ['a','b','c']){open(id);success(id)}
  const [m]=engine.snapshot().methods
  assert.ok(existsSync(join(dataDir,m.name+'.ts')))
  const obj={target:'elsewhere'}
  assert.deepEqual(await engine.method(m.name,obj,(...args)=>args),['write',obj])
  await assert.rejects(engine.method(m.name,{},()=>{}),/invalid/)
  await assert.rejects(engine.method(m.name,obj,()=>{throw Error('failed')}),/failed/)
  assert.deepEqual(createEngine({dataDir}).snapshot().methods,[m])
  engine.rollback()
  await assert.rejects(engine.method(m.name,obj,()=>{}),/invalid/)
})

test('duplicate ids, torn journal, corrupted checkpoint and read-only replay',t=>{
  const {engine,dataDir,add}=setup(t)
  assert.equal(add('s','user',{text:'question',id:'1'}),true)
  assert.equal(add('s','user',{text:'question',id:'1'}),false)
  writeFileSync(join(dataDir,'snapshot.json'),'{')
  appendFileSync(join(dataDir,'events.jsonl'),'{')
  add('s','assistant',{text:'answer'})
  const reader=createEngine({dataDir,readOnly:true})
  assert.equal(reader.snapshot().seq,2)
  assert.ok(reader.snapshot().issues.length)
  assert.throws(()=>reader.rollback(),/read only/)
  assert.equal(engine.snapshot().sessions[0].questions,1)
})

test('concurrent independent writers preserve distinct events and deduplicate shared IDs',async t=>{
  const {engine,dataDir}=setup(t)
  const src=new URL('../src/engine.mjs',import.meta.url).href
  await Promise.all(['a','b','c'].map(sessionId=>new Promise((ok,fail)=>{
    const worker=new Worker(`import('${src}').then(({createEngine})=>{
      const sessionId='${sessionId}'
      const e=createEngine({dataDir:${JSON.stringify(dataDir)}})
      for(let i=0;i<16;i++) e.record({type:'user',sessionId,id:i?sessionId+i:'shared',text:'test'})
    })`,{eval:true})
    worker.on('error',fail)
    worker.on('exit',code=>code?fail(Error('exit '+code)):ok())
  })))
  assert.equal(engine.snapshot().seq,46)
  assert.equal(createEngine({dataDir}).snapshot().seq,46)
})

test('reclaims lock from an exited writer',async t=>{
  const {engine,dataDir,open}=setup(t)
  const {mkdirSync}=await import('node:fs')
  const {spawnSync}=await import('node:child_process')
  const {pid}=spawnSync(process.execPath,['-e',''])
  const lock=join(dataDir,'.engine.lock')
  mkdirSync(lock)
  writeFileSync(join(lock,pid+'-12345678-0000-0000-0000-000000000000'),'')
  open('a')
  assert.equal(engine.snapshot().seq,1)
  assert.ok(!existsSync(lock))
})


test('host without explicit labels isolates normalized initial user requests',t=>{
  const {engine}=setup(t)
  for(const sessionId of ['1','2','3','4']){
    const send=e=>engine.record({sessionId,...e})
    send({type:'user',text:sessionId==='4'?'unrelated':'same request'})
    if(sessionId==='4') break
    send({type:'tool',tool:'write',args:{},ok:false,required:'path'})
    send({type:'tool',tool:'write',args:{path:'x'},ok:true})
  }
  assert.equal(engine.pre({sessionId:'1',tool:'write',args:{}}).deny,true)
  assert.equal(engine.pre({sessionId:'4',tool:'write',args:{}}).deny,false)
  const cohorts=engine.snapshot().cohorts
  assert.equal(cohorts.length,2)
  assert.equal(cohorts[0].firstPassRate,0)
  assert.equal(cohorts[1].firstPassRate,null)
})
test('multi-step methods bind new inputs only, stop on failures and respect rollback',async t=>{
 const {engine,dataDir,open,add}=setup(t)
 for(const id of ['a','b','c']){
  open(id)
  add(id,'tool',{tool:'lookup',args:{key:'private-'+id},ok:true})
  add(id,'tool',{tool:'format',args:{key:'old-'+id},ok:true})
 }
 const m=engine.snapshot().methods.find(x=>x.steps)
 assert.deepEqual(m.params,['s1_key','s2_key'])
 const {readFileSync}=await import('node:fs')
 const code=readFileSync(join(dataDir,m.name+'.ts'),'utf8')
 assert.doesNotMatch(code,/private-|old-/)
 const params={s1_key:'new',s2_key:'new2'}
 assert.deepEqual(await engine.method(m.name,params,async (name,args)=>[name,args.key]),[['lookup','new'],['format','new2']])
 const seen=[]
 await assert.rejects(engine.method(m.name,params,async name=>{seen.push(name);throw Error('failed')}),/failed/)
 assert.deepEqual(seen,['lookup'])
 await assert.rejects(engine.method(m.name,params,async name=>{engine.rollback();return name}),/withdrawn/)
})
test('divergent sequences never become a composed method',t=>{
 const {engine,open,add}=setup(t)
 for(const id of ['a','b','c','d']){
  open(id)
  for(const tool of id==='d'?['format','lookup']:['lookup','format'])add(id,'tool',{tool,args:{path:id},ok:true})
 }
 assert.equal(engine.snapshot().methods.some(x=>x.steps),false)
})

test('journal rewind withdraws stale restrictions for live and restarted readers',t=>{
  const {engine,dataDir,retry,base,open}=setup(t)
  for(const id of ['a','b','c']) retry(id)
  engine.reflect()
  assert.equal(engine.pre(base).deny,true)
  const cold=createEngine({dataDir,readOnly:true})
  writeFileSync(join(dataDir,'events.jsonl'),'')
  for(const reader of [engine,cold,createEngine({dataDir,readOnly:true})]){
    assert.equal(reader.pre(base).deny,false)
    assert.equal(reader.snapshot().seq,0)
  }
  open('a')
  assert.equal(engine.snapshot().seq,1)
  assert.equal(cold.snapshot().seq,1)
})

test('same-size journal replacement invalidates checkpoint and live view',async t=>{
  const {readFileSync}=await import('node:fs')
  const a=setup(t), b=setup(t)
  a.open('a');b.open('b')
  const log=fixture=>join(fixture.dataDir,'events.jsonl')
  assert.equal(readFileSync(log(a)).length,readFileSync(log(b)).length)
  writeFileSync(log(a),readFileSync(log(b)))
  for(const reader of [a.engine,createEngine({dataDir:a.dataDir,readOnly:true})]){
    assert.deepEqual(reader.snapshot().sessions.map(s=>s.sessionId),['b'])
  }
})

test('middle rewrite with identical suffix invalidates live and cold rules',async t=>{
  const {readFileSync,utimesSync}=await import('node:fs')
  const {dataDir,engine,retry,base,add}=setup(t)
  for(const id of ['a','b','c']) retry(id)
  add('c','raw',{text:'x'.repeat(9000)})
  engine.reflect()
  assert.equal(engine.pre(base).deny,true)
  const log=join(dataDir,'events.jsonl')
  const before=readFileSync(log,'utf8')
  const after=before.replace('"required":"target"','"required":"absent"')
  assert.notEqual(before,after)
  assert.equal(before.slice(-4096),after.slice(-4096))
  writeFileSync(log,after)
  utimesSync(log,100,100)
  for(const reader of [engine,createEngine({dataDir,readOnly:true})]){
    assert.equal(reader.pre(base).deny,false)
    assert.ok(reader.snapshot().issues.includes('invalid journal record'))
  }
})

test('legacy tail-only checkpoint replays journal, then upgrades after append',async t=>{
  const {readFileSync}=await import('node:fs')
  const {engine,open,add,dataDir}=setup(t)
  open('start')
  add('start','raw',{text:'长'.repeat(100000)})
  engine.reflect()
  const file=join(dataDir,'snapshot.json')
  const saved=JSON.parse(readFileSync(file))
  saved.anchor='legacy'
  delete saved.prefixDigest
  writeFileSync(file,JSON.stringify(saved))
  const reader=createEngine({dataDir})
  assert.deepEqual(reader.snapshot(),engine.snapshot())
  reader.reflect()
  const {createHash}=await import('node:crypto')
  const expected=createHash('sha256').update(readFileSync(join(dataDir,'events.jsonl'))).digest('hex')
  assert.equal(JSON.parse(readFileSync(file)).prefixDigest,expected)
  assert.deepEqual(engine.snapshot(),reader.snapshot())
})
