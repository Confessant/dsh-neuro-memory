import {copyFileSync,constants,lstatSync,readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'

export function readRuns(log){
 let raw
 try{
  if(!lstatSync(log).isFile())throw Error('Expected a regular rotation log')
  raw=readFileSync(log,'utf8')
 }catch(error){
  if(error.code==='ENOENT')return {runs:[]}
  throw error
 }
 try{
  const runs=JSON.parse(raw)
  if(Array.isArray(runs)&&runs.every(row=>Number.isSafeInteger(row?.n)&&row.n>=1&&row.n<Number.MAX_SAFE_INTEGER))
   return {runs}
 }catch(error){if(!(error instanceof SyntaxError))throw error}
 // Preserve the original bytes even when the first resumed test fails.
 const preserved=log+'.damaged-'+randomUUID()
 copyFileSync(log,preserved,constants.COPYFILE_EXCL)
 return {runs:[],historyDamaged:true}
}
