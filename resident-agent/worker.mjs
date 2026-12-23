import {save} from './state.mjs';
import {join} from 'node:path';
import { tick } from './scheduler.mjs';
import { pathToFileURL } from 'node:url';

const parent = new AbortController();
process.once('disconnect',()=>{
  parent.abort();
  setTimeout(()=>process.exit(1),2500).unref();
});
function finish(result,code){
  if(!process.connected)process.exit(1);
  process.send(result,error=>process.exit(error?1:code));
}

process.once('message', async ({dir,dataDir,adapter,wake,rollback,interval}) => {
  try {
    const read = async prior => {
      const {createEngine} = await import('../src/engine.mjs');
      return createEngine({dataDir,readOnly:true}).reviewSnapshot(prior);
    };
    const invoke = adapter && !rollback ? (await import(pathToFileURL(adapter).href)).reflect : undefined;
    if (adapter && !rollback && typeof invoke !== 'function') throw Error('Adapter unavailable');
    parent.signal.throwIfAborted();
    const reflect = invoke && (async request=>{
      const signal=AbortSignal.any([request.signal,parent.signal]);
      signal.throwIfAborted();
      const result=await invoke({...request,signal});
      signal.throwIfAborted();
      return result;
    });
    const model=process.env.NEURO_MODEL||'deepseekfalsh1214';
    save(join(dir,'model-status.json'),{requested:model,checkedAt:Date.now(),mode:reflect?'adapter':'offline-statistics',
      reason:reflect?null:'No dedicated review credential or adapter configured. No substitute model used.'});
    finish(await tick({dir, read, reflect, wake, rollback,interval}),0);
  } catch { finish('worker-error',1); }
});
