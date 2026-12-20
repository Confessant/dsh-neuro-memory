export const inject=['llm','tools']
export function apply(ctx){
 const route='offline-neuro'
 let count=0
 ctx.llm.registerAdapter([route],{
  providerInfo:id=>({id,name:id}),providerRetryPolicy:()=>undefined,
  listModels:async()=>[],imageRequestPricing:()=>undefined,
  resolveModel:async(provider,id)=>({provider,id,name:id}),
  async prepareCall(provider,id){
   return {model:await this.resolveModel(provider,id),async *stream(options){
    if(++count>4)throw Error('unexpected extra call')
    const block=count<=2?{type:'tool-call',id:'call'+count,name:'neuro_fixture_echo',arguments:count===1?'{}':'{"value":"sample"}'}:{type:'text',text:'NEURO_FIXTURE_OK'}
    yield {type:'block-start',index:0,blockType:block.type}
    yield {type:'block-end',index:0,block}
    yield {type:'finish',reason:{kind:count<=2?'tool-call':'stop'}}
   }}
  }
 })
 ctx.tools.register({name:'neuro_fixture_echo',description:'offline echo',parameters:{type:'object',properties:{value:{type:'string'}},required:['value']},output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},execute:async args=>{if(!args.value)throw Error('deny hook missed');return args.value}})
}
