import {readFileSync,existsSync,unlinkSync,writeFileSync,linkSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {load,save} from './state.mjs'

export function claimMonitor(dir){
 const staged=join(dir,'.starting-'+process.pid+'.pid')
 const lock=join(dir,'monitor.pid')
 writeFileSync(staged,String(process.pid),{flag:'wx',mode:0o600,flush:true})
 try{linkSync(staged,lock)}
 catch(error){unlinkSync(staged);throw error}
 // Until the owner record exists the second link identifies a startup crash.
 save(join(dir,'owner.json'),{pid:process.pid})
 unlinkSync(staged)
}

// Never signal other processes. PID reuse or an unreadable owner fails closed.
function inspectStaleLock(dir,probe=pid=>process.kill(pid,0),expected){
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
 const staged=join(dir,'.starting-'+raw+'.pid')
 let starting=false
 if(existsSync(staged)){
  const a=lstatSync(staged,{bigint:true}),b=lstatSync(lock,{bigint:true})
  starting=a.isFile()&&b.isFile()&&a.dev===b.dev&&a.ino!==0n&&a.ino===b.ino
 }
 if(!records.length&&!starting)return false
 for(const pid of new Set([Number(raw),...records.map(r=>r.workerPid)])){
  if(pid===undefined)continue
  if(!Number.isSafeInteger(pid)||pid<1)return false
  try{probe(pid);return false}
  catch(error){if(error.code!=='ESRCH')return false}
 }
 if(readFileSync(lock,'utf8')!==raw)return false
 return {lock,starting,staged}
}

export function canRestartMonitor(dir,probe,now=Date.now()){
 try{
  const beat=load(join(dir,'heartbeat.json'),{})
  if(beat.stopped!==false||!Number.isSafeInteger(beat.at)||now-beat.at<60000||
     !Number.isSafeInteger(beat.pid)||existsSync(join(dir,'stop')))return false
  return !!inspectStaleLock(dir,probe,beat.pid)
 }catch{return false}
}

export function recoverStaleLock(dir,probe,expected){
 const stale=inspectStaleLock(dir,probe,expected)
 if(!stale)return false
 const {lock,starting,staged}=stale
 unlinkSync(lock)
 if(starting)unlinkSync(staged)
 return true
}
