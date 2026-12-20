import {createEngine} from '../../src/engine.mjs'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import assert from 'node:assert/strict'
const base=process.env.DSH_INSTALL||join(process.env.LOCALAPPDATA,'Programs','DeepSeek Harness')
const exe=join(base,'DeepSeek Harness.exe')
const cli=join(base,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
const plugin=fileURLToPath(new URL('../index.js',import.meta.url))
const tmp=mkdtempSync(join(tmpdir(),'neuro-dsh-'))
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(systemroot|windir|path|pathext|comspec|processor_architecture|systemdrive)$/i.test(k)))
Object.assign(env,{TEMP:tmp,TMP:tmp,APPDATA:tmp,LOCALAPPDATA:tmp,HOME:tmp,USERPROFILE:tmp,DSH_HOME:tmp,ELECTRON_RUN_AS_NODE:'1'})
const patch=join(tmp,'patch.yml')
const fix=join(tmp,'fixture.mjs')
writeFileSync(fix,readFileSync(new URL('./scripted-provider.mjs',import.meta.url)))
writeFileSync(patch,`- id: agent-default-model
  config:
    provider: offline-neuro
    model: fixture
- id: session-title-llm
  disabled: true
- insert:
    - id: offline-neuro
      name: ${JSON.stringify(fix.replaceAll('\\','/'))}
    - id: neuro-memory
      name: ${JSON.stringify(plugin.replaceAll('\\','/'))}
`)
function run(...args){
 const r=spawnSync(exe,['--expose-internals',cli,'headless','--patch',patch,...args],{env,cwd:tmp,windowsHide:true,encoding:'utf8',timeout:60000,maxBuffer:4e6})
 if(r.status!==0)throw Error([r.error?.message,r.stdout?.slice(-600),r.stderr?.slice(0,1200)].join('\n'))
 return r.stdout
}
try{
 const tree=run('--dump-config')
 assert.ok(tree.includes('provider: offline-neuro')&&tree.includes('id: neuro-memory'),tree.slice(-600))
 const dataDir=join(tmp,'neuro-memory-codex')
 const engine=createEngine({dataDir})
 for(const sessionId of ['a','b','c']){
  const base={sessionId,tool:'neuro_fixture_echo'}
  engine.record({...base,type:'user',text:'inspect sample'})
  engine.record({...base,type:'tool',ok:false,required:'value',args:{}})
  engine.record({...base,type:'tool',ok:true,args:{value:'sample'}})
 }
 assert.equal(engine.snapshot().rules[0].level,'limit')
 const out=run('inspect sample')
 console.log(out.slice(-500))
 const view=createEngine({dataDir:join(tmp,'neuro-memory-codex'),readOnly:true}).snapshot()
 const session=view.sessions.find(s=>s.sessionId.startsWith('session-'))
 assert.ok(session)
 const events=session.evidence
 console.log(events.filter(e=>e.type!=='raw').map(e=>[e.type,e.phase,e.ok,e.denied,e.error?.slice(0,80)]))
 assert.match(out,/NEURO_FIXTURE_OK/)
 assert.equal(session.questions,1)
 assert.ok(events.some(e=>e.raw?.data?.source?.kind==='runtime-context'&&e.text?.includes('调用 neuro_fixture_echo 前请补齐参数 value')),'expected runtime context receipt')
 assert.deepEqual(view.issues,[])
 assert.deepEqual(events.filter(e=>e.phase==='pre').map(e=>e.denied),[true,false])
 assert.ok(events.some(e=>e.type==='tool'&&e.ok===false&&e.error?.includes('value')))
 assert.ok(events.some(e=>e.phase==='post'&&e.ok))
 assert.ok(events.some(e=>e.type==='tool'&&e.ok&&e.args.value==='sample'))
 assert.equal(events.at(-1).raw.type,'turn/end')
 console.log('DSH offline integration passed')
}finally{rmSync(tmp,{recursive:true,force:true,maxRetries:3})}
