import {recoverStaleLock} from './lock.mjs'
import {fork} from 'node:child_process'
import {existsSync,readFileSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {once} from 'node:events'
import {load} from './state.mjs'
if(process.argv.length===4){
 process.env.NEURO_DATA_DIR=process.argv[2]
 process.env.NEURO_RESIDENT_DIR=process.argv[3]
 process.env.NEURO_MODEL='deepseekfalsh1214'
 delete process.env.NEURO_REFLECTOR
 delete process.env.NEURO_DEEPSEEK_API_KEY
}
const dir=process.env.NEURO_RESIDENT_DIR
if(!dir || !process.env.NEURO_DATA_DIR)throw Error('Missing resident paths')
const lock=join(dir,'monitor.pid'),beat=join(dir,'heartbeat.json')
if(process.argv.length===4)recoverStaleLock(dir)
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
 const heartbeat=load(beat,{})
 if(heartbeat.pid===pid && heartbeat.workerPid){
   const until=Date.now()+95000
   while(true){
     try{process.kill(heartbeat.workerPid,0)}
     catch(e){if(e.code==='ESRCH')break;throw e}
     if(Date.now()>=until)throw Error('Previous worker still running')
     await wait(250)
   }
 }
 if(readFileSync(lock,'utf8')!==String(pid))throw Error('Lock changed')
 unlinkSync(lock)
 failures=Date.now()-start>60000?1:failures+1
 if(failures>5)throw Error('Restart limit reached')
 await wait(1000 * 2**(failures-1))
}
if(process.connected)process.disconnect()
