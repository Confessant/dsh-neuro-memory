import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync,readdirSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readRuns} from './history.mjs'

test('invalid rotation history is preserved before restarting the test sequence',t=>{
 const base=mkdtempSync(join(tmpdir(),'history-test-'))
 t.after(()=>rmSync(base,{recursive:true,force:true}))
 const log=join(base,'runs.json')
 assert.deepEqual(readRuns(log),{runs:[]})
 const invalid=['[{"n":1','{}','null','[null]','[{"n":-1}]','[{"n":"9"}]']
 for(const raw of invalid){
  writeFileSync(log,raw)
  assert.deepEqual(readRuns(log),{runs:[],historyDamaged:true})
  assert.equal(readFileSync(log,'utf8'),raw)
 }
 const copies=readdirSync(base).filter(f=>f.startsWith('runs.json.damaged-'))
 assert.deepEqual(copies.map(f=>readFileSync(join(base,f),'utf8')).sort(),invalid.sort())
 writeFileSync(log,'[{"n":9}]')
 assert.deepEqual(readRuns(log),{runs:[{n:9}]})
 assert.throws(()=>readRuns(base),/regular rotation log/)
})
