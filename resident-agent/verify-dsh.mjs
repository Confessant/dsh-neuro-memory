import {run} from './dsh-reflector.mjs'
import assert from 'node:assert/strict'
const fixture=`
export const inject=['llm']
export function apply(ctx){
 ctx.llm.registerAdapter(['offline-neuro'],{
  providerInfo:id=>({id,name:id}),providerRetryPolicy:()=>undefined,
  listModels:async()=>[],imageRequestPricing:()=>undefined,
  resolveModel:async(provider,id)=>({provider,id,name:id}),
  async prepareCall(provider,id){
   return {model:await this.resolveModel(provider,id),async *stream(options){
    if(options.tools?.length || options.maxTokens!==1200 || options.sessionId!=='neuro-review-v1'||process.env.DEEPSEEK_API_KEY)throw Error('isolation failed')
    const block={type:'text',text:JSON.stringify({summary:'offline OK'})}
    yield {type:'block-start',index:0,blockType:block.type}
    yield {type:'block-end',index:0,block}
    yield {type:'finish',reason:{kind:'stop'}}
   }}
  }
 })
}
`
const review=await run({sample:{successes:4},playbook:'sample',signal:AbortSignal.timeout(59000),maxTokens:8000},fixture)
assert.deepEqual(review,{summary:'offline OK'})
console.log('PASS: offline DSH headless, no agent loop, no tools, isolated home')
