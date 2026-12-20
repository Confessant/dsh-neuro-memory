import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import { join, resolve } from 'node:path'

const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const str = v => typeof v === 'string' && v.trim().length > 0
const field = v => str(v) && /^[a-zA-Z_][\w.-]{0,95}$/.test(v) &&
  !['__proto__','prototype','constructor'].includes(v)
const object = v => v && typeof v === 'object' && !Array.isArray(v)
const present = (args, key) => object(args) && Object.hasOwn(args,key) &&
  args[key] != null && (typeof args[key] !== 'string' || str(args[key]))
const scope = e => [e.task, e.scale, e.tool]
const same = (a,b) => a.task === b.task && a.scale === b.scale && (!b.tool || b.tool === a.tool)
const known = e => [e.task,e.scale].every(x => str(x) && !/^(unknown|default|未知|未分类)$/i.test(x))
const corrected = text => /(?:不对|错误|有误|错了|弄错|搞错|重做|请返工|重新做|不是我要|没有按|未按|\b(?:wrong|incorrect|redo)\b)/i.test(text)
const publicEvent = e => ['user','assistant','tool','feedback','attempt','raw'].includes(e.type)
const valid = e => object(e) && str(e.id) && Number.isFinite(e.at) &&
  ((publicEvent(e) && str(e.sessionId)) || ['reflect','rollback'].includes(e.type))

function atomic(file, contents) {
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    fs.writeFileSync(temp, contents, {flag:'wx', mode:0o600, flush:true})
    fs.renameSync(temp,file)
  } finally { fs.rmSync(temp,{force:true}) }
}

// Beta(1,1) prior, P(success rate > 1/2) for independent session outcomes.
// Approximate the tail for large samples to avoid binomial overflow.
function confidence(hits, misses) {
  const n = hits+misses+1
  if (n > 900) return 1/(1+Math.exp(-1.7*(hits-misses)/Math.sqrt(n)))
  let sum = 0, p = 2 ** -n
  for(let i=0; i<=hits; i++) {
    sum += p
    p *= (n-i)/(i+1)
  }
  return sum
}

function project(events) {
  const sessions = new Map(), buckets = new Map(), versions = []
  let rollback = false
  function bucket(s,tool,key,kind) {
    const id = JSON.stringify([s.task,s.scale,tool,key,kind,known(s)?null:s.sessionId])
    if(!buckets.has(id)) buckets.set(id, {
      task:s.task,scale:s.scale,tool,required:key,kind,
      ...(known(s)?{}:{sessionId:s.sessionId}),hits:new Set(),misses:new Set(),evidence:[],shapes:new Map()
    })
    return buckets.get(id)
  }
  function hit(b,s,pair) {
    b.hits.add(s.sessionId)
    b.evidence.push(pair.map(e=>e.id))
  }
  for (const e of events) {
    if (!publicEvent(e)) {
      rollback = e.type === 'rollback'
      versions.push({id:e.id,at:e.at,type:e.type,reason:e.reason})
      continue
    }
    if (!sessions.has(e.sessionId)) sessions.set(e.sessionId,{
      sessionId:e.sessionId,task:e.task || 'unknown',scale:e.scale || 'unknown',
      startedAt:e.at,updatedAt:e.at,questions:0,corrections:0,reworkMs:0,
      retries:0,failures:0,successes:0,adopted:0,falsePositives:0,tokens:0,
      evidence:[], errors:new Map(), clean:new Map()
    })
    const s=sessions.get(e.sessionId)
    s.updatedAt=Math.max(s.updatedAt,e.at)
    s.evidence.push(e)
    if (Number.isFinite(e.tokens) && e.tokens>0) s.tokens+=e.tokens
    if(e.type==='user' && str(e.text)){
      // Exact normalized task identity avoids merging unrelated user requests.
      // Subsequent turns keep the initial cohort unless the host labels them.
      if(!s.questions){
        const text=e.text.trim().replace(/\s+/g,' ')
        if(s.task==='unknown') s.task=text.length>64?text.slice(0,64)+'… '+hash(text).slice(0,16):text
        if(s.scale==='unknown') s.scale=text.length<=128?'S':text.length<=1024?'M':'L'
      }
      if(e.task!=null) s.task=e.task
      if(e.scale!=null) s.scale=String(e.scale)
      s.questions++
      s.pending=undefined
      if(s.answer && corrected(e.text)) {
        s.pending=e
        s.corrections++
        s.clean.clear()
      }
    }
    if(e.type==='assistant' && str(e.text)){
      if(s.pending && e.text.trim()!==s.answer.trim() &&
          !/^(抱歉|对不起|好的|收到|sorry)[！。！.!\s]*$/i.test(e.text.trim())){
        hit(bucket(s,'','','correction'),s,[s.pending,e])
        s.reworkMs+=Math.max(0,e.at-s.pending.at)
        s.pending=undefined
      }
      s.answer=e.text
    }
    if(e.type==='feedback') {
      if(e.adopted===true) s.adopted++
      if(e.falsePositive===true) {
        s.falsePositives++
        for(const b of buckets.values()) if(same(b,{...s,tool:e.tool}) &&
          (!b.sessionId || b.sessionId===s.sessionId)) b.misses.add(s.sessionId)
      }
    }
    if(e.type!=='tool'||!str(e.tool)||typeof e.ok!=='boolean'||e.denied||!s.questions) continue
    if(str(e.task)) s.task=e.task
    if(str(e.scale)) s.scale=e.scale
    const key=JSON.stringify(scope({...s,tool:e.tool}))
    const prior=s.errors.get(key)
    if(prior) s.retries++
    if(!e.ok){
      s.failures++
      s.errors.set(key,e)
      s.clean.delete(key)
      continue
    }
    s.successes++
    if(prior){
      const name=prior.required
      const required=field(name)&&object(prior.args)&&!present(prior.args,name)&&present(e.args,name)?name:''
      hit(bucket(s,e.tool,required,'recovery'),s,[prior,e])
      s.errors.delete(key)
    } else if(!s.failures&&!s.corrections&&s.questions) {
      s.clean.set(key,{task:s.task,scale:s.scale,sessionId:s.sessionId,event:e})
    }
  }
  for(const s of sessions.values()){
    if(!s.questions || s.failures || s.corrections || s.falsePositives) continue
    for(const rec of s.clean.values()){
      const e=rec.event
      if(!known(rec)) continue
      const b=bucket(rec,e.tool,'','success')
      hit(b,s,[e])
      const params=object(e.args)?Object.keys(e.args).sort():[]
      b.shapes.set(JSON.stringify(params),params)
      for(const r of buckets.values()) if(r.kind==='recovery' && r.required &&
        same(r,{...rec,tool:e.tool}) && !present(e.args,r.required)) r.misses.add(s.sessionId)
    }
  }
  const rules=[],methods=[]
  // Only learn a sequence when all clean exemplars agree on tool order and
  // argument names. Values are always supplied by the next caller.
  const sequences=new Map()
  for(const s of sessions.values()){
    if(!known(s)||!s.questions||s.failures||s.corrections||s.falsePositives) continue
    const calls=s.evidence.filter(e=>e.type==='tool')
    const key=JSON.stringify([s.task,s.scale])
    const bucket=sequences.get(key)??{examples:[],shapes:new Set(),task:s.task,scale:s.scale}
    sequences.set(key,bucket)
    if(calls.length<2||calls.length>6||s.questions!==1||calls.some(e=>e.ok!==true||e.denied||
      !field(e.tool)||e.tool.startsWith('neuro_')||!object(e.args)||
      !Object.keys(e.args).length||Object.keys(e.args).some(k=>!field(k)||!present(e.args,k)))){
      bucket.shapes.add('invalid')
      continue
    }
    const steps=calls.map((e,i)=>{
      const params=Object.keys(e.args).sort()
      return {tool:e.tool,params,keys:params.map(k=>'s'+(i+1)+'_'+k)}
    })
    bucket.shapes.add(JSON.stringify(steps))
    bucket.examples.push(calls.map(e=>e.id))
    bucket.steps=steps
  }
  for(const b of buckets.values()){
    const {hits,misses,shapes,...rule}=b
    const count=hits.size, risk=confidence(count,misses.size)
    if(!count || risk<0.5) continue
    const stable=known(b) && !rollback && risk>=0.93 && !misses.size
    const attrs={...rule,count,confidence:risk,falsePositives:misses.size}
    if(b.kind==='success'){
      if(risk<0.85) continue
      const [params]=shapes.values()
      const method=stable && shapes.size===1 && params.length>0 && params.every(field) &&
        field(b.tool) && !b.tool.startsWith('neuro_')
      if(method) methods.push({name:'neuro_'+hash([...scope(b),params]).slice(0,16),params,tool:b.tool,task:b.task,scale:b.scale})
      rules.push({...attrs,level:method?'method':'prompt',reason:'同类任务多次一次通过，可复用 '+b.tool})
    } else {
      const deny=stable && b.required
      const reason=b.kind==='correction'?'此前用户退回过内容，提交前请重新核对要求':
        b.required?'调用 '+b.tool+' 前请补齐参数 '+b.required:'此前 '+b.tool+' 失败后重试成功，请先核对输入'
      rules.push({...attrs,level:deny?'limit':'memory',reason})
    }
  }
  for(const {task,scale,examples,shapes,steps} of sequences.values()){
    if(rollback||!steps||shapes.size!==1||confidence(examples.length,0)<0.93) continue
    if(steps.some(step=>!methods.some(m=>m.task===task&&m.scale===scale&&m.tool===step.tool)))continue
    const name='neuro_'+hash([task,scale,steps]).slice(0,16)
    methods.push({name,params:steps.flatMap(step=>step.keys),tool:steps[0].tool,task,scale,steps})
    rules.push({kind:'sequence',task,scale,tool:steps[0].tool,level:'method',count:examples.length,
      evidence:examples,reason:'可按顺序复用 '+steps.map(s=>s.tool).join(' → ')+'，方法 '+name})
  }
  const groups=new Map()
  for(const s of sessions.values()){
    if(!s.questions || !known(s)) continue
    const key=JSON.stringify([s.task,s.scale])
    if(!groups.has(key)) groups.set(key,{task:s.task,scale:s.scale,sessions:0,completed:0,
      firstPass:0,retries:0,adopted:0,falsePositives:0,tokens:0,corrections:0,reworkMs:0})
    const g=groups.get(key)
    g.sessions++
    if(s.answer || s.successes || s.failures){
      g.completed++
      if(!s.failures&&!s.corrections) g.firstPass++
    }
    for(const k of ['retries','adopted','falsePositives','tokens','corrections','reworkMs']) g[k]+=s[k]
    g.firstPassRate=g.completed?g.firstPass/g.completed:null
  }
  return {schema:1,seq:events.length,versions,rules,methods,cohorts:[...groups.values()],
    sessions:[...sessions.values()].filter(s=>s.questions).map(({clean,errors,pending,answer,...s})=>({
      ...s,durationMs:s.updatedAt-s.startedAt,firstPass:!s.failures&&!s.corrections&&!!(answer||s.successes)
    }))}
}

// A single append-only journal is authoritative. A checkpoint includes the
// validated prefix so a damaged historical line need not destroy past work.
export function createEngine({dataDir,readOnly=false}) {
  if(!str(dataDir)) throw new TypeError('dataDir required')
  const dir=resolve(dataDir), path=name=>join(dir,name)
  const log=path('events.jsonl'), lock=path('.engine.lock')
  if(!readOnly) fs.mkdirSync(dir,{recursive:true,mode:0o700})
  let events=[],ids=new Set(),offset=0,view,issues=[]
  function checkpoint(){
    for(const name of ['snapshot.json','snapshot.prev.json']) try{
      const {schema,records,bytes,digest}=JSON.parse(fs.readFileSync(path(name),'utf8'))
      if(schema!==1||!Array.isArray(records)||!records.every(valid)||
          !Number.isSafeInteger(bytes)||bytes<0||digest!==hash([records,bytes])) continue
      events=records; ids=new Set(events.map(e=>e.id)); offset=bytes
      break
    } catch(error){ if(error.code!=='ENOENT') issues.push(name) }
  }
  checkpoint()
  function refresh(){
    if(!fs.existsSync(log)) { if(offset) throw Error('Missing journal'); return }
    const fd=fs.openSync(log,'r')
    try {
      const size=fs.fstatSync(fd).size
      if(size===offset) return
      if(size<offset){offset=0;issues.push('journal truncated')}
      const buf=Buffer.alloc(size-offset)
      const n=fs.readSync(fd,buf,0,buf.length,offset)
      const end=buf.subarray(0,n).lastIndexOf(10)
      if(end<0) return
      for(const line of buf.subarray(0,end).toString().split('\n')){
        if(!line.trim()) continue
        try {
          const {event,digest}=JSON.parse(line)
          if(!valid(event)||hash(event)!==digest) throw Error()
          if(!ids.has(event.id)) {events.push(event);ids.add(event.id);view=undefined}
        } catch { issues.push('invalid journal record') }
      }
      offset+=end+1
    } finally {fs.closeSync(fd)}
  }
  function snapshot(){
    refresh()
    view??=project(events)
    return structuredClone({...view,issues})
  }
  // Rename a populated directory to claim the lock. A unique marker prevents
  // another reaper from removing a new owner's lock after a stale-lock race.
  function acquire(){
    const until=Date.now()+5000, wait=new Int32Array(new SharedArrayBuffer(4))
    const marker=process.pid+'-'+randomUUID()
    const staging=lock+'.'+marker
    const release=(base,name)=>{
      fs.unlinkSync(join(base,name))
      try{fs.rmdirSync(base)}catch(err){
        if(!['ENOTEMPTY','ENOENT','EEXIST'].includes(err.code)) throw err
      }
    }
    fs.mkdirSync(staging,{mode:0o700})
    fs.writeFileSync(join(staging,marker),'',{flag:'wx',mode:0o600})
    try {
      for(;;){
        try {
          fs.renameSync(staging,lock)
          return ()=>release(lock,marker)
        } catch(err){
          if(!['EEXIST','ENOTEMPTY','EPERM','EACCES'].includes(err.code)||Date.now()>until) throw err
          try {
            const names=fs.readdirSync(lock)
            if(!names.length) fs.rmdirSync(lock)
            if(names.length===1 && /^[1-9]\d*-[\da-f-]{36}$/.test(names[0])){
              try{process.kill(Number(names[0].split('-')[0]),0)}
              catch(error){if(error.code==='ESRCH') release(lock,names[0])}
            }
          } catch(error){
            if(!['ENOTEMPTY','ENOENT','EEXIST'].includes(error.code)) throw error
          }
          Atomics.wait(wait,0,0,10)
        }
      }
    } catch(error){release(staging,marker);throw error}
  }
  function persist(event){
    if(readOnly) throw Error('read only')
    if(!valid(event)) throw TypeError('invalid event')
    const unlock=acquire()
    try{
      refresh()
      if(ids.has(event.id)) return false
      const data=JSON.stringify({schema:1,event,digest:hash(event)})
      fs.appendFileSync(log,'\n'+data+'\n',{mode:0o600,flush:true})
      refresh()
      try {
        view=project(events)
        if(events.length===1 || events.length%32===0 || !publicEvent(event)){
          const out=JSON.stringify({...view,records:events,bytes:offset,digest:hash([events,offset])})
          const file=path('snapshot.json')
          if(fs.existsSync(file)) atomic(path('snapshot.prev.json'),fs.readFileSync(file))
          atomic(file,out)
        }
        for(const m of view.methods){
          const file=path(m.name+'.ts')
          if(fs.existsSync(file)) continue
          const type=m.params.map(k=>JSON.stringify(k)+': unknown').join('; ')
          const calls=m.steps?.map(step=>'await execute('+JSON.stringify(step.tool)+', {'+
            step.params.map((p,i)=>JSON.stringify(p)+':args['+JSON.stringify(step.keys[i])+']').join(',')+'})')
          const body=calls?'[\n    '+calls.join(',\n    ')+'\n  ]':'execute('+JSON.stringify(m.tool)+', args)'
          atomic(file,'export async function '+m.name+'(args: {'+type+'}, execute: (tool:string,args:object)=>Promise<unknown>) {\n  return '+body+'\n}\n')
        }
      }catch{ issues.push('projection or checkpoint failed') }
      return true
    } finally { unlock() }
  }
  function matches(event) {
    const {sessions,rules}=snapshot()
    const s=sessions.find(s=>s.sessionId===event.sessionId)
    const e={...s,...event,task:event.task??s?.task,scale:String(event.scale??s?.scale)}
    return rules.filter(r=>(!r.sessionId||r.sessionId===event.sessionId)&&same(r,e))
  }
  return {
    snapshot,
    record(input){
      if(!publicEvent(input)) throw TypeError('unknown event type')
      const event=JSON.parse(JSON.stringify({...input,id:input.id??randomUUID(),at:input.at??Date.now()}))
      if(event.scale!=null) event.scale=String(event.scale)
      return persist(event)
    },
    pre(event){
      if(!str(event.tool)) return {deny:false,reason:''}
      const r=matches(event).find(r=>r.level==='limit'&&!present(event.args,r.required))
      return {deny:!!r,reason:r?.reason??''}
    },
    context(event){return matches(event).map(r=>r.reason).join('\n')},
    async method(name,args,execute){
      const m=snapshot().methods.find(m=>m.name===name)
      if(!m||!object(args)||Object.keys(args).length!==m.params.length||
        !m.params.every(k=>present(args,k))) throw TypeError('invalid method or arguments')
      if(!m.steps)return execute(m.tool,args)
      const results=[]
      for(const step of m.steps){
        if(!snapshot().methods.some(x=>x.name===name))throw Error('method withdrawn')
        const values=Object.fromEntries(step.params.map((p,i)=>[p,args[step.keys[i]]]))
        results.push(await execute(step.tool,values))
      }
      return results
    },
    reflect(reason='重新评估当前证据'){
      persist({type:'reflect',id:randomUUID(),at:Date.now(),reason})
      return snapshot()
    },
    rollback(reason='退回只提醒模式'){
      persist({type:'rollback',id:randomUUID(),at:Date.now(),reason})
      return snapshot()
    }
  }
}
