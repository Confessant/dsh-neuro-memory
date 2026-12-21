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
