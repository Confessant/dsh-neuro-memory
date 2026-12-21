import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,appendFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createEngine} from '../src/engine.mjs'
import {randomInt} from 'node:crypto'

test('policy interventions cannot train themselves, including after an interrupted write',t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'dsh-policy-'))
 t.after(()=>rmSync(dataDir,{recursive:true,force:true}))
 const seed=Number(process.env.NEURO_TEST_SEED??randomInt(1,2147483647))
 t.diagnostic('NEURO_TEST_SEED='+seed)
 let state=seed
 const random=n=>((state=Math.imul(state,1664525)+1013904223>>>0)%n)
 let engine=createEngine({dataDir})
 const base={task:'复核表格',scale:'small',tool:'read'}
 const add=(sessionId,type,extra)=>engine.record({...base,sessionId,type,...extra})
 for(let i=0;i<3;i++){
   const id='base'+i
   add(id,'user',{text:'检查'})
   add(id,'tool',{ok:false,args:{},required:'path'})
   add(id,'tool',{ok:true,args:{path:'a'}})
 }
 assert.equal(engine.pre(base).deny,true)
 for(let i=0;i<12;i++){
   const id='test'+i,callId='call'+random(4)
   add(id,'user',{text:'检查'})
   add(id,'attempt',{callId,phase:'pre',denied:true})
   if(random(3)===0)engine=createEngine({dataDir})
   if(i===5)appendFileSync(join(dataDir,'events.jsonl'),'{"event":')
   add(id,'tool',{callId,ok:false,args:{},required:'path'})
   const args={path:'sheet'+random(100)}
   assert.equal(engine.pre({...base,args}).deny,false)
   add(id,'attempt',{callId,phase:'pre',denied:false})
   add(id,'tool',{callId,ok:true,args})
   assert.equal(engine.pre({...base,scale:'large'}).deny,false)
 }
 writeFileSync(join(dataDir,'snapshot.json'),'broken')
 const view=createEngine({dataDir,readOnly:true}).snapshot()
 assert.equal(view.rules.find(r=>r.level==='limit').count,3)
 assert.equal(view.methods.length,0)
 assert.equal(view.sessions.length,15)
 for(const s of view.sessions.slice(3)){
   assert.equal(s.interventions,1)
   assert.equal(s.failures,0)
   assert.equal(s.firstPass,false)
   assert.equal(s.successes,1)
 }
})
test('a pending Windows directory deletion is retried without losing the next writer',async t=>{
 const fs=(await import('node:fs')).default
 const {syncBuiltinESMExports}=await import('node:module')
 const dir=mkdtempSync(join(tmpdir(),'pending-removal-'))
 const lock=join(dir,'.engine.lock')
 const original=fs.rmdirSync
 let failures=0
 fs.mkdirSync(lock)
 const mock=t.mock.method(fs,'rmdirSync',function(path,...args){
   if(path===lock&&failures<2){
     failures++
     throw Object.assign(Error('simulated pending deletion'),{code:'EPERM'})
   }
   return original(path,...args)
 })
 syncBuiltinESMExports()
 try{
  const engine=createEngine({dataDir:dir})
  for(const id of ['a','b'])engine.record({sessionId:id,type:'user',text:'check'})
  assert.equal(failures,2)
  assert.equal(engine.snapshot().sessions.length,2)
  assert.equal(fs.existsSync(lock),false)
 }finally{
  mock.mock.restore()
  syncBuiltinESMExports()
  rmSync(dir,{recursive:true,force:true})
 }
})
