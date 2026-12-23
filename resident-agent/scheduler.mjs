import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { load, save, handbook } from './state.mjs';

const hour = 3600000;
export function summarize(snapshot) {
  const {schema, seq, sessions, rules, methods} = snapshot;
  if (schema !== 1 || !Number.isSafeInteger(seq) || seq < 0) throw Error('Invalid snapshot');
  const total = key => sessions.reduce((n, s) => n + (s[key] ?? 0), 0);
  const failures = total('failures'), successes = total('successes');
  return {seq, sessions:sessions.length, failures, successes,
    retries:total('retries'), corrections:total('corrections'),
    rules:rules.length, methods:methods.length};
}

export async function tick({dir, read, now=Date.now(), wake=false, rollback=false,
  reflect, timeout=60000, interval=300000, hourly=16000, daily=64000, reserve=8000}) {
  mkdirSync(dir, {recursive:true, mode:0o700});
  const path = join(dir,'state.json'), book = handbook(dir);
  const state = load(path, {seq:0, charges:[], failures:0, next:0});
  const finish = status => {
    save(path, {...state,status});
    return status;
  };
  if (rollback) {
    book.rollback();
    return finish('rolled-back');
  }
  book.current();
  if (now < state.next) return state.failures >= 3 ? 'circuit-open' : 'waiting';
  const rollbackRequested = () => existsSync(join(dir,'rollback'));
  function invalidated(snapshot,latest=summarize(snapshot)) {
    const queued=state.pending;
    const sameSample=latest.seq===queued.seq &&
      Object.keys(latest).every(key=>latest[key]===queued[key]);
    // An old queue can acquire a marker only from an identical current summary.
    if (!state.pendingPrefix && snapshot.journalPrefix && sameSample) {
      state.pendingPrefix=snapshot.journalPrefix;
      return false;
    }
    const samePrefix=state.pendingPrefix ? snapshot.prefixMatches===true : !snapshot.journalPrefix;
    if (samePrefix && (latest.seq>queued.seq || sameSample)) return false;
    // Keep reservations and the last committed cursor, never the stale payload.
    Object.assign(state,{pending:null,pendingPrefix:null,pendingModel:false,failures:0,next:0});
    return true;
  }
  if (rollbackRequested()) return finish('rollback-pending');
  const snapshot = await read(state.pendingPrefix);
  const latest = summarize(snapshot);
  if (state.pending && invalidated(snapshot,latest)) return finish('source-changed');
  if (!state.pending) {
    const sample = latest;
    if (sample.seq < state.seq) return finish('source-regressed');
    if (!wake && sample.seq === state.seq) return finish('idle');
    state.pending = sample;
    state.pendingPrefix = snapshot.journalPrefix;
    state.pendingModel = Boolean(reflect);
    save(path, state);
  }
  // A restart in statistics-only mode cannot complete a reserved model review.
  state.pendingModel ??= state.failures>0 || state.status==='budget';
  if (!reflect && state.pendingModel) return finish('adapter-unavailable');
  if (reflect) state.pendingModel=true;
  const sample = state.pending;
  const f = sample.failures - (state.previous?.failures ?? 0);
  const s = sample.successes - (state.previous?.successes ?? 0);
  const rate = f >= 0 && s >= 0 && f+s >= 3 ? f/(f+s) : null;
  let timer;
  try {
    let review = {summary: 'New successes: '+s+', failures: '+f};
    if (reflect) {
      if (rollbackRequested()) return finish('rollback-pending');
      state.charges = state.charges.filter(t => now-t < 24*hour);
      if ((state.charges.length+1)*reserve > daily ||
          (state.charges.filter(t => now-t < hour).length+1)*reserve > hourly)
        return finish('budget');
      state.charges.push(now);
      state.next = now + interval;
      save(path, state);
      const control = new AbortController();
      review = await Promise.race([
        reflect({sample:structuredClone(sample),playbook:book.current(),signal:control.signal,maxTokens:reserve}),
        new Promise((_,reject) => {
          timer = setTimeout(() => { reject(Error('timeout')); control.abort(); }, timeout);
        })
      ]);
      if (typeof review?.summary !== 'string' || !review.summary.trim() || review.summary.length > 2000)
        throw Error('Invalid review');
      if (invalidated(await read(state.pendingPrefix))) return finish('source-changed');
    }
    if (rollbackRequested()) return finish('rollback-pending');
    const reverted = book.evaluate(rate);
    if (!reverted && review.playbook && rate !== null)
      book.revise(review.playbook, review.summary.slice(0,500), rate);
    const journal = join(dir,'journal');
    mkdirSync(journal, {recursive:true, mode:0o700});
    save(join(journal, sample.seq+'-'+now+'.json'), {sample,rate,reverted,summary:review.summary});
    Object.assign(state,{seq:sample.seq, previous:sample, pending:null, pendingPrefix:null, pendingModel:false, failures:0, next:now+interval});
    return finish(reverted ? 'rolled-back' : 'reviewed');
  } catch {
    state.failures++;
    state.next = now + (state.failures >= 3 ? hour : 30000 * 2**(state.failures-1));
    return finish('retry');
  } finally { clearTimeout(timer); }
}
