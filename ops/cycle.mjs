import {spawnSync} from 'node:child_process'
import {mkdirSync} from 'node:fs'
import {save} from '../resident-agent/state.mjs'
import {readRuns} from './history.mjs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomInt} from 'node:crypto'
import {sampleResident,restartIfOrphaned} from './resources.mjs'
const cwd=fileURLToPath(new URL('../',import.meta.url))
const state=join(process.env.LOCALAPPDATA,'DSH-Neuro-Stability')
mkdirSync(state,{recursive:true})
const log=join(state,'runs.json')
const {runs,historyDamaged}=readRuns(log)
const rotation=[
 ['tests/engine.test.mjs','tests/alternating.test.mjs'],
 ['plugin/deploy/desktop.test.mjs','plugin/tests/host.test.mjs','ops/catchup.test.mjs','ops/history.test.mjs'],
 ['resident-agent/agent.test.mjs','resident-agent/supervisor.test.mjs','ops/resources.test.mjs'],
 ['tests/browser.test.mjs','tests/dashboard.test.mjs']
]
const n=(runs.at(-1)?.n??0)+1,seed=randomInt(1,2147483647),start=Date.now()
const files=['tests/stability.test.mjs',...rotation[(n-1)%rotation.length]]
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(systemroot|windir|path|pathext|comspec|processor_architecture|systemdrive|userprofile|appdata|localappdata|tmp|temp|programfiles|programfiles\(x86\))$/i.test(k)))
env.NEURO_TEST_SEED=String(seed)
const testStart=performance.now()
const r=spawnSync(process.execPath,['--test','--test-reporter=tap',...files],{env,cwd,windowsHide:true,encoding:'utf8',timeout:240000,maxBuffer:2e6})
const total=Number(r.stdout?.match(/^# tests (\d+)/m)?.[1]??0)
const skipped=Number(r.stdout?.match(/^# skipped (\d+)/m)?.[1]??0)
const ok=r.status===0&&total>2&&!skipped
const entry={n,seed,start,ms:Math.round(performance.now()-testStart),files,ok,total,skipped,exit:r.status,reason:r.error?.code,historyDamaged}
const residentDir=join(process.env.LOCALAPPDATA,'DSH-Neuro-Resident')
entry.resident=sampleResident(residentDir)
if(entry.resident.status==='inactive')entry.recovery=restartIfOrphaned(residentDir)
runs.push(entry)
save(log,runs.slice(-504))
console.log(JSON.stringify(entry))
if(!ok)process.exitCode=1
