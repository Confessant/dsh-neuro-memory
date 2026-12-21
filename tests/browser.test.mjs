import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {chromium} from 'playwright-core'
import {createEngine} from '../src/engine.mjs'
import {endpoint} from '../plugin/host.mjs'

const executablePath=[process.env.NEURO_UI_CHROME,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(p=>p&&existsSync(p))
test('real browser, real endpoint and engine, keyboard evidence, offline recovery and compact width',{skip:!executablePath,timeout:45000},async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'neuro-e2e-'))
 const engine=createEngine({dataDir})
 const route=endpoint(engine)
 let offline=false
 const requests=[]
 const server=createServer((req,res)=>{
  if(req.url==='/'){
   res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
   return res.end('<!doctype html><html lang="zh"><body style="margin:0"><div id="root"></div><script type="module">import {mount} from "/dashboard.mjs"; mount(document.querySelector("#root"),async()=>{const r=await fetch("/neuro-memory/snapshot");if(!r.ok)throw Error();return r.json()})</script></body></html>')
  }
  if(req.url==='/dashboard.mjs'){
   res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'})
   return res.end(readFileSync(new URL('../ui/dashboard.mjs',import.meta.url)))
  }
  if(req.url!==route.path){res.writeHead(404);return res.end()}
  requests.push(req.method)
  if(offline){res.writeHead(503);return res.end()}
  route.handler(req,res,{local:true})
 })
 t.after(()=>{server.close();server.closeAllConnections();rmSync(dataDir,{recursive:true,force:true})})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
 const browser=await chromium.launch({executablePath,headless:true})
 t.after(()=>browser.close())
 const page=await browser.newPage({viewport:{width:1120,height:720},locale:'zh-CN'})
 page.setDefaultTimeout(6500)
 const errors=[]
 page.on('pageerror',err=>errors.push(err.message))
 await page.goto('http://127.0.0.1:'+server.address().port)
 await page.getByText(/尚无任务记录/).waitFor()
 assert.equal(await page.locator('th').count(),7)
 let at=Date.now()-12000
 const add=(type,extra)=>engine.record({sessionId:'local-e2e',task:'整理本地笔记',scale:'S',at:at+=1000,type,...extra})
 add('user',{text:'核对文件标题'})
 add('tool',{tool:'read',ok:false,args:{},required:'path',error:'缺少文件路径'})
 add('tool',{tool:'read',ok:true,args:{path:'sample'}})
 const btn=page.getByRole('button',{name:'查看 ↓'})
 await btn.waitFor()
 await btn.focus();await btn.press('Enter')
 await page.getByText(/缺少文件路径/).waitFor()
 add('assistant',{text:'标题核对完成'})
 await page.getByText(/标题核对完成/).waitFor()
 assert.ok(await page.locator('button').evaluate(b=>b.getRootNode().activeElement===b))
 offline=true
 await page.getByText(/保留上次记录/).waitFor()
 assert.ok(await page.getByText(/标题核对完成/).isVisible())
 offline=false
 await page.getByText(/连接已恢复/).waitFor()
 if(process.env.NEURO_UI_SCREENSHOT)await page.screenshot({path:process.env.NEURO_UI_SCREENSHOT})
 await page.setViewportSize({width:370,height:760})
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 await page.getByRole('searchbox').fill('无匹配')
 await page.getByText('没有匹配的任务').waitFor()
 await page.getByRole('searchbox').fill('')
 writeFileSync(join(dataDir,'events.jsonl'),'')
 await page.getByText(/尚无任务记录/).waitFor()
 assert.equal(await page.getByText(/标题核对完成/).count(),0)
 assert.deepEqual([...new Set(requests)],['GET'])
 assert.deepEqual(errors,[])
})
import {projectArchive,renderArchive} from '../ui/archive.mjs'
import {writeFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
test('read-only archived memory excludes private payloads and renders locally',{skip:!executablePath},async t=>{
 const tmp=mkdtempSync(join(tmpdir(),'archive-test-'))
 t.after(()=>rmSync(tmp,{recursive:true,force:true}))
 const archived=projectArchive({conversations:[{id:'a',title:'</script><img src=x>',lastEventAt:100000},{id:'empty'}],
   episodes:[{turn:1,startedAt:80000,status:'completed',conversationId:'a',userQuote:'never-export'}],
   attempts:[{phase:'final',sessionId:'a',value:'never-export',isError:false}],pushbacks:[{conversationId:'a',outcome:'rework',reworkMs:9000,time:90000}]})
 assert.equal(archived.sessions.length,1)
 const html=renderArchive(archived)
 assert.ok(!html.includes('never-export'))
 const file=join(tmp,'index.html')
 writeFileSync(file,html)
 const browser=await chromium.launch({executablePath,headless:true})
 t.after(()=>browser.close())
 const page=await browser.newPage()
 const outbound=[]
 page.on('request',r=>{if(!r.url().startsWith('file:'))outbound.push(r.url())})
 await page.goto(pathToFileURL(file).href)
 await page.getByText('离线存档 · 不联网').waitFor({timeout:5000})
 await page.getByRole('button',{name:'查看 ↓'}).click()
 assert.equal(await page.locator('img').count(),0)
 assert.ok(await page.getByText(/用户纠正后返工 9.0 秒/).isVisible())
 assert.deepEqual(outbound,[])
})
