import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const hash = data => createHash('sha256').update(data).digest('hex');
export function load(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return fallback; throw err; }
}
export function save(path, obj, publish=renameSync) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(obj), {flag:'wx', mode:0o600});
  // A Windows reader may briefly hold the destination without delete sharing.
  for(let attempt=0;;attempt++){
    try {publish(temp,path);return;}
    catch(error){
      if(attempt>=6 || !['EPERM','EACCES','EBUSY'].includes(error.code)){
        try{unlinkSync(temp);}catch{}
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5*2**attempt);
    }
  }
}

// Only generated content hashes can select a file. No model-supplied path is used.
export function handbook(dir) {
  const folder = join(dir, 'versions'), active = join(dir, 'active.json');
  mkdirSync(folder, {recursive:true, mode:0o700});
  const history = load(active, []);
  function current() {
    while (history.length) {
      const {id} = history.at(-1);
      if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid version id');
      try {
        const text = readFileSync(join(folder, id + '.md'), 'utf8');
        if (hash(text) === id) return text;
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
      history.pop();
      save(active, history);
    }
    return 'Review confirmed evidence only. Do not change source data.';
  }
  function rollback() {
    history.pop();
    save(active, history);
    return current();
  }
  function revise(text, reason, rate) {
    if (typeof text !== 'string' || !text.trim() || text.length > 4000 ||
        typeof reason !== 'string' || !reason.trim() || reason.length > 500 ||
        !Number.isFinite(rate) || rate < 0 || rate > 1) throw Error('Invalid revision');
    if (current() === text) return;
    const id = hash(text);
    const path = join(folder, id + '.md');
    try { writeFileSync(path, text, {mode:0o600, flag:'wx'}); }
    catch (err) {
      if (err.code !== 'EEXIST' || readFileSync(path,'utf8') !== text) throw err;
    }
    history.push({id, reason, rate});
    save(active, history);
  }
  function evaluate(rate) {
    current();
    if (!history.length || rate == null || history.at(-1).rate >= rate) return false;
    rollback();
    return true;
  }
  return {current, revise, rollback, evaluate};
}
