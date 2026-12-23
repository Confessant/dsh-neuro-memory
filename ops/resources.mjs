import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'

// Keep only numeric process counters. No command lines, titles or environment dumps.
function counters(pid){
 const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
 const script=`$ErrorActionPreference='Stop'
 $p=Get-Process -Id ${pid}
 if($p.ProcessName -ne 'node'){exit 2}
 [ordered]@{started=([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds();privateBytes=$p.PrivateMemorySize64;workingBytes=$p.WorkingSet64;handles=$p.HandleCount;cpuMs=[long]$p.TotalProcessorTime.TotalMilliseconds}|ConvertTo-Json -Compress`
 const r=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',script],
   {windowsHide:true,encoding:'utf8',timeout:8000,maxBuffer:16384})
 if(r.status!==0)throw Error('process unavailable')
 return JSON.parse(r.stdout)
}

export function sampleResident(dir,query=counters,now=Date.now()){
 try{
  const {pid,at,stopped}=JSON.parse(readFileSync(join(dir,'heartbeat.json'),'utf8'))
  if(!Number.isSafeInteger(pid)||pid<1||!Number.isSafeInteger(at)||at>now||
     stopped!==false||now-at>=15000)return {status:'inactive'}
  if(readFileSync(join(dir,'monitor.pid'),'utf8')!==String(pid))return {status:'unowned'}
  const {started,privateBytes,workingBytes,handles,cpuMs}=query(pid)
  if(started>at||![started,privateBytes,workingBytes,handles,cpuMs].every(n=>Number.isSafeInteger(n)&&n>=0))
   return {status:'invalid'}
  return {status:'ok',started,privateBytes,workingBytes,handles,cpuMs}
 }catch{return {status:'unavailable'}}
}
import {canRestartMonitor} from '../resident-agent/lock.mjs'
import {fileURLToPath} from 'node:url'

export function restartIfOrphaned(dir,launch=spawnSync,probe,now=Date.now()){
 if(!canRestartMonitor(dir,probe,now))return 'skipped'
 try{
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const file=fileURLToPath(new URL('./recover-resident.ps1',import.meta.url))
  const result=launch(shell,['-NoProfile','-NonInteractive','-File',file,'-NodePath',process.execPath],
   {windowsHide:true,encoding:'utf8',timeout:30000,maxBuffer:8192})
  const status=result.stdout?.trim()
  return result.status===0 && ['inactive','unmanaged','recent-or-clean','requested'].includes(status)?status:'error'
 }catch{return 'error'}
}
