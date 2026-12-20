import {mount} from '../ui/dashboard.mjs'
window.__ModuleLoader__.load({
  id:'@local/neuro-memory',
  factory(require) {
    const React = require('react')
    const id='neuro-memory'
    function Panel() {
      const ref=React.useRef(null)
      React.useEffect(()=>mount(ref.current,async()=>{
        const res=await fetch('/neuro-memory/snapshot',{cache:'no-store',credentials:'same-origin'})
        if (!res.ok) throw new Error('HTTP '+res.status)
        return res.json()
      }),[])
      return React.createElement('div',{ref,style:{height:'100%',width:'100%',overflow:'auto'}})
    }
    function Icon() {
      return React.createElement('svg',{viewBox:'0 0 32 32',height:20,width:20,'aria-hidden':true},
        React.createElement('path',{d:'M3 17h7l4-10 4 18 4-10h7',fill:'none',stroke:'currentColor',strokeWidth:3}))
    }
    return {inject:['slots'],apply(ctx) {
      ctx.slots.inject('main',()=>ctx.slots.register({name:'main',id,key:id},Panel))
      ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({name:'sidebar.panellist',id,label:'神经记忆',order:60},Icon))
    }}
  }
})
