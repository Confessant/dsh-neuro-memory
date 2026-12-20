import test from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {apply,install,endpoint} from '../index.js'

function host(){
 const hooks={},definitions=new Map(),dispose=[]
 return {hooks,definitions,dispose,on(k,cb){hooks[k]=cb},effect(cb){dispose.push(cb())},
   tools:{register(def){definitions.set(def.name,def);return ()=>definitions.delete(def.name)}},
   systemPrompt:{context(obj){hooks.prompt=obj.text}},webServer:{register(x){hooks.route=x}}}
}
function request(route,method='GET',url=route.path,peer={},headers={}){
 const res={writeHead(status){this.status=status},end(body){this.body=body}}
 route.handler({method,url,headers},res,peer)
 return res
}
test('read-only endpoint',()=>{
 const route=endpoint({snapshot:()=>({seq:7})})
 assert.equal(route.auth,'required')
 assert.equal(request(route).body,'{"seq":7}')
 assert.equal(request(route,'HEAD').body,'')
 assert.equal(request(route,'POST').status,405)
 assert.equal(request(route,'GET',undefined,null).status,401)
 assert.equal(request(route,'GET',undefined,{}, {'sec-fetch-site':'cross-site'}).status,403)
 assert.equal(request(route,'GET',route.path+'?limit=1').status,400)
 assert.equal(request(route,'GET','/').status,404)
 assert.equal(request(endpoint({snapshot(){throw Error()}})).status,503)
})
test('live engine in temporary directory, no invented sessions, idempotent projection',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'neuro-host-'))
 t.after(()=>rmSync(dataDir,{recursive:true,force:true}))
 const ctx=host(),h=ctx.hooks
 apply(ctx,{dataDir})
 const session={id:'s'},snap=()=>JSON.parse(request(h.route).body)
 h['session/event'](session,{seq:0,type:'turn/start',data:{turn:1}})
 assert.equal(snap().sessions.length,0)
 for(let i=0;i<2;i++)h['session/event'](session,{seq:1,type:'user/message',data:{content:[{type:'text',text:'检查文档'}]}})
 assert.equal(snap().sessions[0].questions,1)
 const exec={agent:{session},callId:'c',name:'read',arguments:{path:'a'}}
 const pass={additionalContexts:['keep']}
 assert.equal(await h['tools/pre-execute'](exec,()=>pass),pass)
 assert.equal(await h['tools/post-execute'](exec,{isError:false},()=>pass),pass)
 h['tools/result'](exec,{isError:false,value:'ok'})
 assert.equal(snap().sessions[0].successes,1)
 assert.equal(typeof h.prompt({session}),'string')
 ctx.dispose.forEach(fn=>fn())
})
test('deny once, retry, nested method and disposal',async()=>{
 const ctx=host(),h=ctx.hooks,seen=[]
 const method={name:'neuro_demo',tool:'read',params:['path']}
 install(ctx,{snapshot:()=>({methods:[method]}),method:(name,args,execute)=>execute('read',args),
   pre:e=>({deny:!e.args.path,reason:'path'}),record:e=>seen.push(e),context:()=>''})
 const exec={agent:{session:{id:'s'}},name:'read',arguments:{},definition:{parameters:{required:['path']}}}
 assert.deepEqual(await h['tools/pre-execute'](exec,()=>assert.fail()),{kind:'deny',reason:'path'})
 h['tools/result'](exec,{isError:true})
 assert.equal(seen.at(-1).required,'path')
 exec.arguments={path:'x'}
 assert.equal(await h['tools/pre-execute'](exec,()=>42),42)
 const def=ctx.definitions.get('neuro_demo')
 await assert.rejects(def.execute({},exec))
 ctx.tools.execute=async input=>({results:[{result:{value:JSON.parse(input.calls[0].arguments).path}}]})
 assert.equal(await def.execute(exec.arguments,exec),'x')
 ctx.tools.execute=async()=>({results:[{result:{isError:true,error:{message:'failure'}}}]})
 await assert.rejects(def.execute(exec.arguments,exec),/failure/)
 ctx.dispose.forEach(fn=>fn())
 assert.equal(ctx.definitions.size,0)
})
test('client module registers both slots',()=>{
 const slots=[]
 runInNewContext(readFileSync(new URL('../client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load(mod){
   mod.factory(()=>({})).apply({slots:{inject:(k,cb)=>cb(),register:s=>slots.push(s)}})
 }}}})
 assert.deepEqual(slots.map(s=>s.name),['main','sidebar.panellist'])
 assert.equal(slots[0].id,slots[1].id)
})
test('panel projects metrics without raw events or arguments',()=>{
 const secret='LOCAL_SENTINEL'
 const stage={task:'edit',scale:'S',sessions:4,firstPassRate:.75,adopted:1,falsePositives:0,tokens:126}
 const route=endpoint({snapshot:()=>({sessions:[{sessionId:'s',evidence:[{type:'raw',text:secret},{type:'tool',tool:'sample',raw:secret,args:secret}]}],
  methods:[{name:'neuro_demo',steps:secret}],cohorts:[{...stage,private:secret}]})})
 const {body}=request(route)
 assert.equal(body.includes(secret),false)
 assert.deepEqual(JSON.parse(body).cohorts,[stage])
})
test('method enforces ordered declared steps, cancellation and no nested calls',async()=>{
 const ctx=host(),calls=[]
 const m={name:'neuro_plan',tool:'a',steps:[{tool:'a'},{tool:'b'}],params:[]}
 let names=['a','b'],controller=new AbortController(),abort=false
 install(ctx,{snapshot:()=>({methods:[m]}),method:async(name,args,execute)=>{
   for(const n of names)await execute(n,{})
   return 'ok'
 }})
 ctx.tools.execute=async({calls:[call]})=>{
   calls.push(call.name)
   if(abort)controller.abort()
   return {results:[{result:{value:'done'}}]}
 }
 const def=ctx.definitions.get('neuro_plan'),invoke=()=>def.execute({},{signal:controller.signal})
 assert.match(def.description,/a → b/)
 assert.equal(await invoke(),'ok')
 assert.deepEqual(calls,['a','b'])
 for(names of [['b'],['a','c'],['neuro_plan']])await assert.rejects(invoke(),/未声明/)
 assert.deepEqual(calls,['a','b','a'])
 names=['a','b'];abort=true
 await assert.rejects(invoke(),{name:'AbortError'})
 assert.deepEqual(calls,['a','b','a','a'])
})
