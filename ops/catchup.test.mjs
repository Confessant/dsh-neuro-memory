import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,utimesSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {makeCheck} from './catchup.mjs'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

test('Windows task guard ignores running, recent, disabled and unrelated tasks',{skip:process.platform!=='win32'},()=>{
 const output=execFileSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
  ['-NoProfile','-NonInteractive','-File',fileURLToPath(new URL('./catchup.test.ps1',import.meta.url))],
  {encoding:'utf8',windowsHide:true,timeout:15000})
 assert.equal(output.trim(),'PASS')
})

const minute=60000
function fixture(t){
 const base=mkdtempSync(join(tmpdir(),'catchup-'))
 t.after(()=>rmSync(base,{recursive:true,force:true}))
 const now=Date.now()
 for(const [folder,file] of [['DSH-Rescue','backup-status.json'],['DSH-Neuro-Stability','runs.json']]){
  mkdirSync(join(base,folder))
  const path=join(base,folder,file)
  writeFileSync(path,'{}')
  utimesSync(path,now/1000,now/1000)
 }
 return {base,now}
}
test('52-hour forward jump coalesces missed runs, skips concurrent poll and throttles failures',async t=>{
 const {base,now}=fixture(t)
 const calls=[]
 const check=makeCheck(base,async kind=>{
  calls.push(kind)
  if(kind==='Backup')throw Error('offline')
  return 'started'
 })
 assert.deepEqual(await check(now+24*minute),{})
 const later=now+52*60*minute
 const first=check(later)
 assert.deepEqual(await check(later+minute),{})
 assert.deepEqual(await first,{Backup:'error',Stability:'started'})
 assert.deepEqual(await check(later+19*minute),{})
 assert.deepEqual(calls,['Backup','Stability'])
 assert.deepEqual(await check(later+20*minute),{Backup:'error',Stability:'started'})
})
test('clock rollback does not block checks until future timestamps catch up',async t=>{
 const {base,now}=fixture(t)
 const check=makeCheck(base,async()=> 'recent')
 assert.deepEqual(await check(now-30000),{})
 assert.deepEqual(await check(now-60*minute),{Backup:'recent',Stability:'recent'})
 assert.deepEqual(await check(now-59*minute),{})
 assert.deepEqual(await check(now-120*minute),{Backup:'recent',Stability:'recent'})
})
