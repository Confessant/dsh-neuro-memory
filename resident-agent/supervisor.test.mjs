import test from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,mkdirSync,rmSync,existsSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {load,save} from './state.mjs'
import {createEngine} from '../src/engine.mjs'
test('only supervised child recovers after crash and stop stays stopped', {timeout:30000}, async()=>{
 const tmp=mkdtempSync(join(tmpdir(),'resident-recovery-'))
 const dir=join(tmp,'state'),data=join(tmp,'input')
 mkdirSync(data)
 createEngine({dataDir:data}).record({id:'in',sessionId:'test',type:'user',at:100,text:'test'})
 const child=fork(new URL('./supervisor.mjs',import.meta.url),[],{execArgv:[],windowsHide:true,env:{...process.env,NEURO_DATA_DIR:data,NEURO_RESIDENT_DIR:dir,NEURO_REFLECTOR:''}})
 const done=once(child,'exit')
 const beat=()=>load(join(dir,'heartbeat.json'),{})
 async function settled(old){
  for(let n=0;n<100;n++){
    const b=beat()
    if(b.pid && !b.busy && b.pid!==old && ['reviewed','idle','waiting'].includes(b.last))return b
    await delay(100)
  }
  throw Error('monitor timeout')
 }
 try{
  const original=await settled()
  assert.equal(load(join(dir,'owner.json')).pid,original.pid)
  writeFileSync(join(dir,'heartbeat.json'),'{')
  process.kill(original.pid,'SIGKILL')
  // Wait until the replacement writes a complete heartbeat.
  for(let n=0;n<100;n++){
   try{if(beat().pid!==original.pid)break}catch(error){if(!(error instanceof SyntaxError))throw error}
   await delay(100)
  }
  const recovered=await settled(original.pid)
  assert.notEqual(recovered.pid,original.pid)
  assert.equal(load(join(dir,'state.json')).seq,1)
  save(join(dir,'stop'),true)
  assert.equal((await done)[0],0)
  assert.equal(beat().stopped,true)
  assert.equal(existsSync(join(dir,'monitor.pid')),false)
  assert.equal(existsSync(join(dir,'owner.json')),false)
 }finally{
  if(child.connected)child.disconnect()
  await done
  rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:200})
 }
})
import {recoverStaleLock} from './lock.mjs'
import {writeFileSync} from 'node:fs'
test('orphaned lock requires matching heartbeat and both processes absent',t=>{
 const dir=mkdtempSync(join(tmpdir(),'monitor-lock-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const lock=join(dir,'monitor.pid')
 writeFileSync(lock,'300')
 const gone=()=>{throw Object.assign(Error(),{code:'ESRCH'})}
 assert.equal(recoverStaleLock(dir,gone),false)
 save(join(dir,'heartbeat.json'),{pid:300,workerPid:400})
 assert.equal(recoverStaleLock(dir,p=>{if(p===300)gone()}),false)
 assert.equal(recoverStaleLock(dir,()=>{}),false)
 assert.equal(recoverStaleLock(dir,()=>{throw Object.assign(Error(),{code:'EPERM'})}),false)
 assert.equal(recoverStaleLock(dir,gone),true)
 assert.equal(existsSync(lock),false)
})

test('independent ownership record recovers after lost, stale or torn heartbeat',t=>{
 const dir=mkdtempSync(join(tmpdir(),'monitor-owner-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const lock=join(dir,'monitor.pid'),beat=join(dir,'heartbeat.json')
 const gone=()=>{throw Object.assign(Error(),{code:'ESRCH'})}
 for(const value of [undefined,'{"pid":301}','{']){
  writeFileSync(lock,'300')
  if(value)writeFileSync(beat,value)
  save(join(dir,'owner.json'),{pid:300,workerPid:400})
  assert.equal(recoverStaleLock(dir,p=>{if(p===300)gone()}),false)
  assert.equal(recoverStaleLock(dir,gone),true)
  assert.equal(existsSync(lock),false)
 }
})

test('recovery checks both matching worker records and never reclaims a changed lock',t=>{
 const dir=mkdtempSync(join(tmpdir(),'monitor-workers-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const lock=join(dir,'monitor.pid')
 writeFileSync(lock,'300')
 save(join(dir,'heartbeat.json'),{pid:300,workerPid:400})
 save(join(dir,'owner.json'),{pid:300,workerPid:401})
 const gone=()=>{throw Object.assign(Error(),{code:'ESRCH'})}
 for(const live of [400,401]){
  assert.equal(recoverStaleLock(dir,p=>{if(p!==live)gone()}),false)
 }
 assert.equal(recoverStaleLock(dir,p=>{if(p===401)writeFileSync(lock,'500');gone()}),false)
 assert.equal(load(lock),500)
})
