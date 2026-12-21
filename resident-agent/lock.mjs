import {readFileSync,existsSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {load} from './state.mjs'

// Never signal other processes. PID reuse or an unreadable owner fails closed.
export function recoverStaleLock(dir,probe=pid=>process.kill(pid,0)){
 const lock=join(dir,'monitor.pid')
 if(!existsSync(lock)) return false
 const raw=readFileSync(lock,'utf8')
 const previous=load(join(dir,'heartbeat.json'),{})
 if(!/^[1-9]\d*$/.test(raw)||previous.pid!==Number(raw))return false
 for(const pid of [previous.pid,previous.workerPid]){
  if(pid===undefined)continue
  if(!Number.isSafeInteger(pid)||pid<1)return false
  try{probe(pid);return false}
  catch(error){if(error.code!=='ESRCH')return false}
 }
 if(readFileSync(lock,'utf8')!==raw)return false
 unlinkSync(lock)
 return true
}
