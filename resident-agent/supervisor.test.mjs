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
  process.kill(original.pid,'SIGKILL')
  const recovered=await settled(original.pid)
  assert.notEqual(recovered.pid,original.pid)
  assert.equal(load(join(dir,'state.json')).seq,1)
  save(join(dir,'stop'),true)
  assert.equal((await done)[0],0)
  assert.equal(beat().stopped,true)
  assert.equal(existsSync(join(dir,'monitor.pid')),false)
 }finally{
  if(child.connected)child.disconnect()
  await done
  rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:200})
 }
})
