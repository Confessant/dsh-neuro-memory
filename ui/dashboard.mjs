const style = `
:host{display:block;color-scheme:light dark}
*{box-sizing:border-box}
main{--ink:#192f3b;--low:#506771;--line:#dce5e5;--teal:#006d62;--paper:white;--tint:#eef6f4;background:var(--paper);color:var(--ink);font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;padding:clamp(14px,3vw,40px);min-height:100%;max-width:1500px;margin:auto}
@media(prefers-color-scheme:dark){main{--ink:#e3f1f3;--low:#acc3ca;--line:#36474f;--teal:#78dcca;--paper:#15232b;--tint:#1c333b}}
header,nav{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
h1{font-size:24px;letter-spacing:1px;margin:0}small,output{font-size:13px;color:var(--low)}
output:before{content:"";background:var(--teal);width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:7px}output[data-off]:before{background:#d8913a}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(116px,1fr));background:var(--tint);padding:18px 8px;margin:24px 0;border-radius:12px}
article{padding:0 18px}strong{display:block;font-size:26px;font-weight:550;font-variant-numeric:tabular-nums}
input{padding:9px 12px;border-radius:7px;border:1px solid var(--line);background:var(--paper);color:inherit;max-width:100%}
div.scroll{overflow:auto;margin-top:14px}table{width:100%;min-width:740px;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}
th,td{padding:13px 10px;border-bottom:1px solid var(--line)}th{font-size:13px;color:var(--low);font-weight:500;border-top:1px solid var(--line)}
td:first-child{max-width:280px;overflow-wrap:anywhere}button{font:inherit;cursor:pointer;background:none;border:0;padding:3px;color:var(--teal);white-space:nowrap}
tr:hover,td[colspan]{background:var(--tint)}li{margin:8px;white-space:pre-wrap;overflow-wrap:anywhere}p{text-align:center;color:var(--low);padding:32px}
`
const clock=t=>Number.isFinite(t)?new Date(t).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—'
export function rowsFor(snapshot,q=''){
 if(!Array.isArray(snapshot?.sessions))throw Error('Invalid snapshot')
 return snapshot.sessions.filter(s=>s?.sessionId && typeof s.task==='string' && s.task.trim() && (s.task+' '+s.sessionId).toLowerCase().includes(q.trim().toLowerCase())).sort((a,b)=>b.updatedAt-a.updatedAt)
}
const labels={user:'用户',assistant:'助手',feedback:'反馈',attempt:'工具调用',raw:'原始事件',memory:'提醒',limit:'单次限制',prompt:'经验提示',method:'参数化方法',history:'历史记录'}
export function mount(root,load,{archive=false}={}){
 const host=document.createElement('div')
 root.replaceChildren(host)
 const view=host.attachShadow({mode:'open'})
 view.innerHTML='<style>'+style+'</style><main><header><h1>神经记忆</h1><output aria-live="polite">正在加载</output></header><section></section><nav><b>任务记录</b><input type="search" aria-label="搜索任务或会话" placeholder="搜索任务或会话"></nav><div class="scroll"><table><thead><tr><th>任务 / 规模</th><th>最近活动</th><th>提问</th><th>纠正</th><th>返工耗时</th><th>工具失败 / 重试</th><th>证据</th></tr></thead><tbody></tbody></table></div><p>正在读取本机记录…</p></main>'
 const $=s=>view.querySelector(s), make=(tag,text)=>{const el=document.createElement(tag);el.textContent=text??'';return el}
 let data,stopped=false,timer,offline=false,signature
 if(archive){
  $('h1').textContent='历史记忆 · 只读副本'
  $('nav b').textContent='已保留的任务片段'
  $('th:nth-child(3)').textContent='任务片段'
  $('th:nth-child(6)').textContent='工具失败 / 记录'
  $('main').insertBefore(make('small','来自旧版快照，仅展示可核实的摘要。原始会话可能不完整，历史规则不参与当前拦截。'),$('section'))
 }
 const open=new Set()
 function draw(){
  if(!data)return
  const active=view.activeElement?.dataset?.session,all=rowsFor(data),rows=rowsFor(data,$('input').value)
  const sum=k=>all.reduce((a,s)=>a+(Number(s[k])||0),0)
  $('section').replaceChildren(...[['任务会话',all.length],['用户纠正',sum('corrections')],[archive?'已记录工具调用':'工具重试',sum(archive?'attemptCount':'retries')],[archive?'历史惩罚点':'记忆规则',data.rules?.length??0],[archive?'历史经验点':'经验方法',data.methods?.length??0]].map(([label,n])=>{let el=make('article');el.append(make('small',label),make('strong',n));return el}))
  const frag=document.createDocumentFragment()
  for(const s of rows){
   const tr=make('tr'),id=s.sessionId,expanded=open.has(id),info=make('td',s.task)
   info.append(make('br'),make('small',[s.scale,id.slice(-8)].filter(Boolean).join(' · ')))
   tr.append(info,...[clock(s.updatedAt),s.questions,s.corrections,((s.reworkMs||0)/1000).toFixed(1)+' 秒',(s.failures??0)+' / '+((archive?s.attemptCount:s.retries)??0)].map(x=>make('td',x)))
   const toggle=make('button',expanded?'收起 ↑':'查看 ↓'),td=make('td')
   toggle.dataset.session=id;toggle.setAttribute('aria-expanded',String(expanded))
   toggle.onclick=()=>{expanded?open.delete(id):open.add(id);draw()}
   td.append(toggle);tr.append(td);frag.append(tr)
   if(expanded){
    const row=make('tr'),cell=make('td'),list=make('ol');cell.colSpan=7
    cell.append(make('small',id))
    const cohort=data.cohorts?.find(c=>c.task===s.task&&c.scale===s.scale)
    if(cohort)cell.append(make('div',['同类任务 '+cohort.sessions+' 次','一次通过率 '+(cohort.firstPassRate==null?'待统计':Math.round(cohort.firstPassRate*100)+'%'),'采纳 '+cohort.adopted+' 次','误报 '+cohort.falsePositives+' 次','令牌 '+cohort.tokens].join(' · ')))
    for(const e of s.evidence||[])list.append(make('li',[clock(e.at),e.tool||labels[e.type]||e.type,e.ok===false?'失败':e.ok===true?'成功':'',e.text||e.error].filter(Boolean).join(' · ')))
    for(const rule of data.rules||[])if((!rule.sessionId||rule.sessionId===id)&&rule.task===s.task&&rule.scale===s.scale)list.append(make('li',[rule.tool,labels[rule.level]||rule.level,rule.reason].filter(Boolean).join(' · ')))
    cell.append(list.children.length?list:make('small',' 暂无可展开的证据'));row.append(cell);frag.append(row)
   }
  }
  $('tbody').replaceChildren(frag)
  if(active)Array.from(view.querySelectorAll('button')).find(b=>b.dataset.session===active)?.focus({preventScroll:true})
  $('p').hidden=!!rows.length;$('p').textContent=all.length?'没有匹配的任务':'尚无任务记录。完成一次会话后，这里会显示可核验的事件。'
 }
 $('input').oninput=draw
 async function tick(){
  let deadline
  try{
   const fresh=await Promise.race([load(),new Promise((_,reject)=>{deadline=setTimeout(reject,7000)})])
   if(stopped)return
   rowsFor(fresh)
   const next=JSON.stringify(fresh)
   if(next!==signature){data=fresh;draw();signature=next}
   $('output').removeAttribute('data-off');$('output').textContent=archive?'离线存档 · 不联网':(offline?'连接已恢复':'在线')+' · '+clock(Date.now());offline=false
  }catch{
   if(stopped)return
   offline=true;$('output').setAttribute('data-off','');$('output').textContent=data?'离线 · 保留上次记录':'连接失败 · 自动重试'
   if(!data)$('p').textContent='暂时无法读取本机数据，请检查插件连接。'
  }finally{clearTimeout(deadline);if(!stopped&&!archive)timer=setTimeout(tick,1500)}
 }
 tick()
 return ()=>{stopped=true;clearTimeout(timer);host.remove()}
}
