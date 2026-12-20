import {readFileSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'

const values=x=>Object.values(x??{})
export function projectArchive(raw){
 if(!raw?.conversations||!raw?.episodes)throw Error('Expected a legacy snapshot')
 const sessions=[],rules=[],methods=[]
 for(const c of values(raw.conversations)){
  const id=c.id,records=values(raw.episodes).filter(e=>e.conversationId===id)
  if(!id||!records.length)continue
  const attempts=values(raw.attempts).filter(a=>a.sessionId===id&&a.phase==='final')
  const feedback=values(raw.pushbacks).filter(p=>p.conversationId===id)
  const task=String(c.title||'未命名任务').slice(0,100)
  const evidence=records.map(e=>({at:e.startedAt,type:'history',text:'第 '+e.turn+' 轮 · '+({completed:'已完成',aborted:'中断',running:'进行中'}[e.status]||'状态未知')+' · 关联工具 '+(e.toolAttemptIds?.length||0)+' 次'}))
  for(const f of feedback)evidence.push({at:f.time,type:'feedback',text:f.outcome==='rework'?'用户纠正后返工 '+(f.reworkMs/1000).toFixed(1)+' 秒':'用户纠正'})
  evidence.sort((a,b)=>a.at-b.at)
  sessions.push({sessionId:id,task,scale:'历史',updatedAt:c.lastEventAt,questions:records.length,corrections:feedback.length,
    reworkMs:feedback.reduce((n,f)=>n+(Number(f.reworkMs)||0),0),attemptCount:attempts.length,failures:attempts.filter(a=>a.isError===true).length,evidence})
  for(const p of values(raw.penalties).filter(p=>p.conversationId===id))rules.push({sessionId:id,scale:'历史',task,level:'history',reason:'历史惩罚点 · '+(p.occurrenceCount??1)+' 次 · '+(p.kind||'未分类')})
  for(const e of values(raw.experiences).filter(e=>e.conversationId===id))methods.push({sessionId:id})
 }
 return {sessions,rules,methods}
}
export function renderArchive(data){
 const module=readFileSync(new URL('./dashboard.mjs',import.meta.url),'utf8')
 const literal=JSON.stringify(data).replaceAll('<','\\u003c')
 return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline'"><title>历史记忆 · 只读副本</title><body style="margin:0"><div id="root"></div><script type="module">${module}
mount(document.querySelector('#root'),async()=>(${literal}),{archive:true})
</script></body></html>`
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const [source,output]=process.argv.slice(2)
 const data=projectArchive(JSON.parse(readFileSync(source,'utf8')))
 writeFileSync(output,renderArchive(data),{flag:'wx',mode:0o600})
 console.log(data.sessions.length,'sessions',data.sessions.reduce((n,s)=>n+s.questions,0),'episodes')
}
