import {createEngine} from '../src/engine.mjs'
import {randomUUID} from 'node:crypto'
import {homedir} from 'node:os'
import {join} from 'node:path'

export const inject = ['tools','systemPrompt']
const path='/neuro-memory/snapshot'
function panelSnapshot({seq,sessions,rules,methods,cohorts}) {
  return {seq,cohorts:cohorts?.map(({task,scale,sessions,firstPassRate,adopted,falsePositives,tokens})=>({
    task,scale,sessions,firstPassRate,adopted,falsePositives,tokens
  })),sessions:sessions?.map(({sessionId,task,scale,updatedAt,questions,corrections,reworkMs,failures,successes,retries,evidence})=>({
    sessionId,task,scale,updatedAt,questions,corrections,reworkMs,failures,successes,retries,
    evidence:evidence.filter(e=>['user','assistant','tool','feedback'].includes(e.type))
      .map(({at,type,tool,ok,text,error})=>({at,type,tool,ok,text,error}))
  })),rules:rules?.map(({task,scale,tool,level,reason})=>({task,scale,tool,level,reason})),
    methods:methods?.map(({name})=>({name}))}
}
export function endpoint(engine){
  return {kind:'exact',path,auth:'required',handler(req,res,peer){
    const finish=(status,body='')=>{
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff',Allow:'GET, HEAD'})
      res.end(req.method==='HEAD'?'':body)
    }
    if (!peer) return finish(401)
    if (req.headers?.['sec-fetch-site']==='cross-site') return finish(403)
    if (!['GET','HEAD'].includes(req.method)) return finish(405)
    if (req.url!==path) return finish(req.url?.startsWith(path+'?')?400:404)
    let body
    try {body=JSON.stringify(panelSnapshot(engine.snapshot()))}catch{return finish(503)}
    finish(200,body)
  }}
}
const visibleText = data=>{
  const content=data?.message?.content??data?.content
  if(typeof content==='string')return content
  return Array.isArray(content)?content.filter(b=>b?.type==='text').map(b=>b.text).join('\n'):''
}
function toolEvent(exec){
  return {sessionId:exec.agent?.session?.id??exec.agent?.sessionId??exec.sessionId,tool:exec.name,args:exec.arguments,callId:exec.callId}
}
function definition(engine,tools,m) {
  const plan=(m.steps??[m]).map(s=>s.tool)
  return {name:m.name,description:'按已记录的成功步骤执行 '+plan.join(' → '),
    parameters:{type:'object',properties:Object.fromEntries(m.params.map(p=>[p,{}])),required:m.params,additionalProperties:false},
    output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
    async execute(args,exec) {
      if(!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length!==m.params.length||
        m.params.some(k=>!Object.hasOwn(args,k))) throw new Error('参数不符合经验方法定义')
      let index=0
      const result=await engine.method(m.name,args,async(name,params)=>{
        exec.signal?.throwIfAborted()
        if(name!==plan[index++]||name.startsWith('neuro_'))throw new Error('经验方法包含未声明步骤或嵌套调用')
        const batch=await tools.execute({calls:[{id:randomUUID(),type:'tool-call',name,arguments:JSON.stringify(params)}],agent:exec.agent,signal:exec.signal})
        const outcome=batch.results[0].result
        if(outcome.isError)throw new Error(outcome.error?.message||visibleText(outcome)||'工具执行失败')
        return outcome.value
      })
      return typeof result==='string'?result:JSON.stringify(result)
    }}
}
export function apply(ctx,config={}) {
  const dataDir=config.dataDir||join(process.env.DSH_HOME||join(homedir(),'.dsh'),'neuro-memory-codex')
  let engine
  try {engine=createEngine({dataDir})}catch{console.warn('[neuro-memory] 存储不可用，已跳过本次加载');return}
  install(ctx,engine)
}
export function install(ctx,engine){
  const methods=new Map()
  let warned=false
  function guard(fn,fallback){
    try{return fn()}catch{
      if(!warned)console.warn('[neuro-memory] 记录或评估失败，保留宿主默认行为')
      warned=true
      return fallback
    }
  }
  function sync(){
    const live=new Map(engine.snapshot().methods.map(m=>[m.name,m]))
    for(const [k,v] of methods)if(v.signature!==JSON.stringify(live.get(k))){v.dispose();methods.delete(k)}
    for(const [k,m] of live) if(!methods.has(k)&&/^neuro_\w+$/.test(k)&&!m.tool.startsWith('neuro_')){
      methods.set(k,{dispose:ctx.tools.register(definition(engine,ctx.tools,m)),signature:JSON.stringify(m)})
    }
  }
  ctx.effect(()=>{guard(sync);return ()=>{for(const v of methods.values())v.dispose();methods.clear()}})
  const record=event=>guard(()=>{
    if(event.sessionId)engine.record({id:randomUUID(),at:Date.now(),...event})
  })
  ctx.on('session/event',(session,e)=>{
    const sessionId=session.id
    const source=e.data?.source?.kind
    const type=e.type==='user/message'&&(!source||source==='user')?'user':e.type==='assistant/message'?'assistant':'raw'
    record({sessionId,type,raw:e,text:visibleText(e.data),id:sessionId+':'+(e.seq??e.id??randomUUID()),at:typeof e.timestamp==='number'?e.timestamp:Date.now()})
  })
  ctx.on('tools/pre-execute',async(exec,next)=>{
    const evt=toolEvent(exec)
    const policy=evt.sessionId&&guard(()=>engine.pre(evt))
    record({...evt,type:'attempt',phase:'pre',denied:!!policy?.deny})
    if(policy?.deny)return {kind:'deny',reason:policy.reason}
    return next()
  })
  ctx.on('tools/post-execute',async(exec,result,next)=>{
    record({...toolEvent(exec),type:'attempt',phase:'post',ok:!result.isError})
    return next()
  })
  ctx.on('tools/result',(exec,result)=>{
    const evt=toolEvent(exec)
    const required=exec.definition?.parameters?.required
    const missing=Array.isArray(required)?required.find(k=>!Object.hasOwn(exec.arguments??{},k)):undefined
    record({...evt,type:'tool',ok:!result.isError,required:missing,error:result.isError?(result.error?.message||visibleText(result)):undefined})
    guard(sync)
  })
  ctx.systemPrompt.context({name:'neuro-memory',order:60,interpolate:false,text:({session})=>session?.id?guard(()=>engine.context({sessionId:session.id}),''):''})
  const server=ctx.get ? ctx.get('webServer') : ctx.webServer
  server?.register(endpoint(engine))
}
