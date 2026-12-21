import {readFileSync,existsSync,unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {load} from './state.mjs'

// Never signal other processes. PID reuse or an unreadable owner fails closed.
export function recoverStaleLock(dir,probe=pid=>process.kill(pid,0),expected){
 const lock=join(dir,'monitor.pid')
 if(!existsSync(lock)) return false
 const raw=readFileSync(lock,'utf8')
 if(!/^[1-9][0-9]*$/.test(raw)||(expected!==undefined&&String(expected)!==raw))return false
 const records=[]
 for(const name of ['heartbeat.json','owner.json']){
  try{
   const record=load(join(dir,name),null)
   if(record?.pid===Number(raw))records.push(record)
  }catch(error){if(!(error instanceof SyntaxError))throw error}
 }
 if(!records.length)return false
 for(const pid of new Set([Number(raw),...records.map(r=>r.workerPid)])){
  if(pid===undefined)continue
  if(!Number.isSafeInteger(pid)||pid<1)return false
  try{probe(pid);return false}
  catch(error){if(error.code!=='ESRCH')return false}
 }
 if(readFileSync(lock,'utf8')!==raw)return false
 unlinkSync(lock)
 return true
}
