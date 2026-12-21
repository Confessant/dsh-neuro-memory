import test from 'node:test'
import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createEngine} from '../src/engine.mjs'

const record=(engine,i)=>engine.record({sessionId:'shared',type:'raw',id:String(i),at:i+1})
if(process.argv[2]==='child' && process.send){
 const engine=createEngine({dataDir:process.argv[3]})
 const read=fs.readSync
 let bytes=0
 fs.readSync=(...args)=>{const size=read(...args);bytes+=size;return size}
 syncBuiltinESMExports()
 process.on('message',i=>{
  record(engine,i)
  const {seq,issues}=engine.snapshot()
  process.send({seq,issues,bytes})
 })
}else test('two processes alternate writes across a large checkpoint',{timeout:30000},async t=>{
 const dataDir=fs.mkdtempSync(join(tmpdir(),'journal-alternate-'))
 const engine=createEngine({dataDir})
 engine.record({sessionId:'shared',type:'raw',id:'seed',at:0,text:'a'.repeat(1024*1024)})
 const child=fork(new URL(import.meta.url),['child',dataDir],{windowsHide:true,execArgv:[]})
 const done=once(child,'exit')
 t.after(async()=>{
  if(child.connected)child.disconnect()
  await done
  fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:3})
 })
 let bytes
 for(let i=1;i<=12;i++){
  assert.equal(record(engine,i*2-1),true)
  const result=once(child,'message',{signal:AbortSignal.timeout(5000)})
  child.send(i*2)
  const [sample]=await result
  assert.deepEqual(sample.issues,[])
  assert.equal(sample.seq,i*2+1)
  bytes=sample.bytes
 }
 const logSize=fs.statSync(join(dataDir,'events.jsonl')).size
 t.diagnostic(JSON.stringify({logSize,childReadBytes:bytes}))
 assert.ok(bytes<=13*logSize)
 assert.equal(engine.snapshot().seq,25)
 assert.deepEqual(createEngine({dataDir,readOnly:true}).snapshot(),engine.snapshot())
})
