import {statSync} from 'node:fs'
import {join} from 'node:path'
import {execFile} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {save} from '../resident-agent/state.mjs'

const run=promisify(execFile)
const minute=60000
const paths={
 Backup:['DSH-Rescue','backup-status.json'],
 Stability:['DSH-Neuro-Stability','runs.json']
}
async function request(kind){
 const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
 const script=fileURLToPath(new URL('./catchup.ps1',import.meta.url))
 const result=await run(shell,['-NoProfile','-NonInteractive','-File',script,'-Kind',kind],
  {windowsHide:true,timeout:30000,maxBuffer:8192})
 const outcome=result.stdout.trim()
 return ['started','recent','inactive','unmanaged'].includes(outcome)?outcome:'unknown'
}

export function makeCheck(base,launch=request){
 let busy=false
 const attempts=new Map()
 return async (now=Date.now())=>{
  if(busy)return {}
  busy=true
  const result={}
  try{
   for(const [kind,parts] of Object.entries(paths)){
    let age
    try{age=now-statSync(join(base,...parts)).mtimeMs}
    catch{age=Infinity}
    if(age>=-minute && age<25*minute)continue
    const elapsed=now-attempts.get(kind)
    if(elapsed>=0 && elapsed<20*minute)continue
    attempts.set(kind,now)
    try{result[kind]=await launch(kind)}catch{result[kind]='error'}
   }
   return result
  }finally{busy=false}
 }
}

export function watchSchedules(dir){
 const check=makeCheck(process.env.LOCALAPPDATA)
 async function poll(){
  try{
   const outcomes=await check()
   if(Object.keys(outcomes).length)save(join(dir,'catchup.json'),{at:Date.now(),outcomes})
  }catch{} // A missed check must never interrupt supervision.
 }
 const timer=setInterval(poll,minute)
 timer.unref()
 return ()=>clearInterval(timer)
}
