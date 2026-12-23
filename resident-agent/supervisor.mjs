import {recoverStaleLock} from './lock.mjs'
import {watchSchedules} from '../ops/catchup.mjs'
import {fork} from 'node:child_process'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {once} from 'node:events'
if(process.argv.length===4){
 process.env.NEURO_DATA_DIR=process.argv[2]
 process.env.NEURO_RESIDENT_DIR=process.argv[3]
 process.env.NEURO_MODEL='deepseekfalsh1214'
 delete process.env.NEURO_REFLECTOR
 delete process.env.NEURO_DEEPSEEK_API_KEY
}
const dir=process.env.NEURO_RESIDENT_DIR
if(!dir || !process.env.NEURO_DATA_DIR)throw Error('Missing resident paths')
const lock=join(dir,'monitor.pid')
if(process.argv.length===4)recoverStaleLock(dir)
const stopWatch=process.argv.length===4 && process.platform==='win32' && process.env.LOCALAPPDATA
 ? watchSchedules(dir) : null
let running, stopping=false
function shutdown(){
 stopping=true
 if(running?.connected)running.send('stop')
}
process.on('SIGINT',shutdown)
process.on('SIGTERM',shutdown)
process.once('disconnect',shutdown)
let failures=0
while(!stopping){
 const start=Date.now()
 running=fork(new URL('./agent.mjs',import.meta.url),['run'],{windowsHide:true,execArgv:[]})
 const pid=running.pid
 const [code]=await once(running,'exit')
 running=null
 if(code===0||stopping)break
 // Only reclaim the PID we launched, and never while its worker is alive.
 if(!existsSync(lock)||readFileSync(lock,'utf8')!==String(pid))throw Error('Monitor did not own lock')
 const until=Date.now()+95000
 while(!recoverStaleLock(dir,undefined,pid)){
   if(readFileSync(lock,'utf8')!==String(pid))throw Error('Lock changed')
   if(Date.now()>=until)throw Error('Could not verify monitor and worker exit')
   await wait(250)
 }
 failures=Date.now()-start>60000?1:failures+1
 if(failures>5)throw Error('Restart limit reached')
 await wait(1000 * 2**(failures-1))
}
stopWatch?.()
if(process.connected)process.disconnect()
