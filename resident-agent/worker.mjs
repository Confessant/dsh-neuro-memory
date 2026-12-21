import {save} from './state.mjs';
import {join} from 'node:path';
import { tick } from './scheduler.mjs';
import { pathToFileURL } from 'node:url';

process.once('message', async ({dir,dataDir,adapter,wake,rollback,interval}) => {
  try {
    const read = async () => {
      const {createEngine} = await import('../src/engine.mjs');
      return createEngine({dataDir,readOnly:true}).snapshot();
    };
    const reflect = adapter && !rollback ? (await import(pathToFileURL(adapter).href)).reflect : undefined;
    if (adapter && !rollback && typeof reflect !== 'function') throw Error('Adapter unavailable');
    const model=process.env.NEURO_MODEL||'deepseekfalsh1214';
    save(join(dir,'model-status.json'),{requested:model,checkedAt:Date.now(),mode:reflect?'adapter':'offline-statistics',
      reason:reflect?null:'No dedicated review credential or adapter configured. No substitute model used.'});
    process.send(await tick({dir, read, reflect, wake, rollback,interval}), () => process.exit(0));
  } catch { process.send('worker-error', () => process.exit(1)); }
});
