import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {sampleResident} from './resources.mjs'

test('resource sampling rejects stale owners, PID reuse and unavailable counters',t=>{
 const dir=mkdtempSync(join(tmpdir(),'resource-test-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const save=(file,value)=>writeFileSync(join(dir,file),JSON.stringify(value))
 const stats={started:100,privateBytes:1000,workingBytes:900,handles:20,cpuMs:10}
 let calls=0
 const read=()=>sampleResident(dir,()=>{calls++;return {...stats,secret:'omit'}},20000)
 save('heartbeat.json',{at:5000,stopped:false,pid:30})
 save('monitor.pid',30)
 assert.equal(read().status,'inactive')
 save('heartbeat.json',{at:19000,stopped:false,pid:31})
 assert.equal(read().status,'unowned')
 assert.equal(calls,0)
 save('monitor.pid',31)
 assert.deepEqual(read(),{status:'ok',...stats})
 stats.started=19500
 assert.equal(read().status,'invalid')
 assert.equal(sampleResident(dir,()=>{throw Error('gone')},20000).status,'unavailable')
})
import {restartIfOrphaned} from './resources.mjs'
import {readFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
test('rotation requests recovery only after an unclean exit, without removing the lock',{skip:process.platform!=='win32'},t=>{
 const dir=mkdtempSync(join(tmpdir(),'resident-fallback-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const save=(file,value)=>writeFileSync(join(dir,file),JSON.stringify(value))
 let calls=0
 const launch=()=>{calls++;return {status:0,stdout:'requested'}}
 const gone=()=>{throw Object.assign(Error(),{code:'ESRCH'})}
 const check=(probe=gone,now=61000)=>restartIfOrphaned(dir,launch,probe,now)
 const beat={pid:300,at:1000,stopped:false}
 save('monitor.pid',300)
 save('heartbeat.json',beat)
 save('owner.json',{pid:300,workerPid:400})
 assert.equal(check(gone,60999),'skipped')
 assert.equal(check(()=>{}),'skipped')
 assert.equal(check(pid=>{if(pid===300)gone()}),'skipped')
 assert.equal(check(()=>{throw Error('denied')}),'skipped')
 assert.equal(check(),'requested')
 assert.equal(readFileSync(join(dir,'monitor.pid'),'utf8'),'300')
 save('heartbeat.json',{...beat,stopped:true})
 assert.equal(check(),'skipped')
 save('heartbeat.json',beat)
 save('stop',true)
 assert.equal(check(),'skipped')
 assert.equal(calls,1)
})
test('Windows resident guard checks task arguments, clean exit and disabled state',{skip:process.platform!=='win32'},()=>{
 const result=execFileSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
  ['-NoProfile','-NonInteractive','-File',fileURLToPath(new URL('./recover-resident.test.ps1',import.meta.url))],
  {windowsHide:true,encoding:'utf8',timeout:15000})
 assert.equal(result.trim(),'PASS')
})
