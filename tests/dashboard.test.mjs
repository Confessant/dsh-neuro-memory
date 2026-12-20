import test from 'node:test'
import assert from 'node:assert/strict'
import {parseHTML} from 'linkedom'
import {rowsFor,mount} from '../ui/dashboard.mjs'
const row={sessionId:'a1',task:'测试',scale:'S',updatedAt:1234,evidence:[{at:1100,text:'<img src=x onerror=alert()>'}]}
test('filters blank sessions, search and newest first',()=>{
 const data={sessions:[row,{...row,task:' '},{...row,sessionId:'b',updatedAt:2345}]}
 assert.deepEqual(rowsFor(data).map(s=>s.sessionId),['b','a1'])
 assert.equal(rowsFor(data,'a1').length,1)
 assert.throws(()=>rowsFor({}))
})
test('offline preservation, recovery, safe evidence and disposal',async t=>{
 const {document}=parseHTML('<html><body></body></html>')
 globalThis.document=document
 const tasks=[]
 t.mock.method(globalThis,'setTimeout',(fn,ms)=>{if(ms===1500)tasks.push(fn)})
 let data={sessions:[]}
 const stop=mount(document.body,async()=>data)
 t.after(()=>{stop();delete globalThis.document})
 await new Promise(resolve=>setImmediate(resolve))
 const root=document.body.firstChild.shadowRoot, q=s=>root.querySelector(s)
 assert.match(q('p').textContent,/尚无/)
 data={sessions:[row]}
 await tasks.shift()()
 assert.equal(root.querySelectorAll('tbody td').length,7)
 q('button').click()
 assert.match(q('li').textContent,/img/)
 assert.equal(q('img'),null)
 data=null;await tasks.shift()()
 assert.ok(q('li'));assert.match(q('output').textContent,/离线/)
 data={sessions:[{...row,updatedAt:2345}]};await tasks.shift()()
 assert.match(q('output').textContent,/恢复/);assert.ok(q('li'))
 stop();await tasks.shift()();assert.equal(document.body.children.length,0)
})
