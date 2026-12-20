import { tick } from './scheduler.mjs';
import { pathToFileURL } from 'node:url';

process.once('message', async ({dir,dataDir,adapter,wake,rollback}) => {
  try {
    const read = async () => {
      const {createEngine} = await import('../src/engine.mjs');
      return createEngine({dataDir,readOnly:true}).snapshot();
    };
    const reflect = adapter && !rollback ? (await import(pathToFileURL(adapter).href)).reflect : undefined;
    if (adapter && !rollback && typeof reflect !== 'function') throw Error('Adapter unavailable');
    process.send(await tick({dir, read, reflect, wake, rollback}), () => process.exit(0));
  } catch { process.send('worker-error', () => process.exit(1)); }
});
