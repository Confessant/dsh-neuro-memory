import {readFileSync} from 'node:fs'
export const inject=['llm']
export function apply(ctx) {
 const exit=ctx.get('appExit')
 async function oneShot(){
  const {provider,model,content,maxTokens}=JSON.parse(readFileSync(new URL('./request.json',import.meta.url),'utf8'))
  const options={
   provider,model,maxTokens,sessionId:'neuro-review-v1',
   signal:AbortSignal.timeout(40000),tools:[],
   messages:[{role:'user',content:[{type:'text',text:content}],source:{kind:'user'}}]
  }
  let text='',ok=false
  for await(const chunk of ctx.llm.stream(options)){
   if(chunk.type==='block-end'){
    if(chunk.block.type==='text')text+=chunk.block.text
    else if(chunk.block.type==='tool-call')throw Error('Tools disabled')
   }
   if(chunk.type==='finish')ok=chunk.reason.kind==='stop'
  }
  if(!ok||!text)throw Error('Incomplete review')
  process.stdout.write('NEURO_RESULT '+JSON.stringify(JSON.parse(text))+'\n',()=>exit(0))
 }
 oneShot().catch(()=>exit(1))
}
