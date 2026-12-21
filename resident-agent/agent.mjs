import { fork } from 'node:child_process';
import { join, resolve, sep } from 'node:path';
import { mkdirSync, unlinkSync, existsSync, realpathSync } from 'node:fs';
import {claimMonitor} from './lock.mjs';
import { load, save } from './state.mjs';

const [cmd] = process.argv.slice(2);
const {NEURO_RESIDENT_DIR,NEURO_DATA_DIR,NEURO_REFLECTOR} = process.env;
if (!NEURO_RESIDENT_DIR || !NEURO_DATA_DIR) throw Error('Set NEURO_RESIDENT_DIR and NEURO_DATA_DIR');
const dataDir = realpathSync(NEURO_DATA_DIR);
const inside = (a,b) => (a.toLowerCase()+sep).startsWith(b.toLowerCase()+sep);
if (inside(resolve(NEURO_RESIDENT_DIR),dataDir)) throw Error('Use separate directories');
if (cmd === 'run') mkdirSync(NEURO_RESIDENT_DIR,{recursive:true,mode:0o700});
const dir = realpathSync(NEURO_RESIDENT_DIR);
if (inside(dir,dataDir) || inside(dataDir,dir)) throw Error('Use separate directories');
const file = n => join(dir,n);
if (cmd === 'status') {
  const heartbeat = load(file('heartbeat.json'),{});
  console.log(JSON.stringify({...heartbeat,live:!heartbeat.stopped && Date.now()-heartbeat.at < 15000,
    cursor:load(file('state.json'),{}).seq}));
} else if (['wake','rollback','stop'].includes(cmd)) {
  save(file(cmd),true);
} else if (cmd === 'run') {
  run();
} else throw Error('Use run, status, wake, rollback or stop');

function run() {
  const lock = file('monitor.pid');
  claimMonitor(dir);
  const owner = file('owner.json');
  const saveOwner = workerPid => save(owner,{pid:process.pid,workerPid});
  const intervalMs=1200000;
  let worker, next=0, last='starting', stopped=false, wakeRetry=0;
  const heartbeat = () => save(file('heartbeat.json'),{
    pid:process.pid, at:Date.now(), intervalMs, next, model:process.env.NEURO_MODEL||'deepseekfalsh1214', busy:!!worker,workerPid:worker?.pid,last,stopped
  });
  function stop() {
    if (stopped) return;
    stopped=true;
    clearInterval(timer);
    if (!worker) finish();
  }
  function finish() {
    heartbeat();
    unlinkSync(owner);
    unlinkSync(lock);
    if(process.connected)process.disconnect();
  }
  function poll() {
    heartbeat();
    if (existsSync(file('stop'))) {
      unlinkSync(file('stop'));
      return stop();
    }
    if (worker) return;
    const wake = Date.now()>=wakeRetry && existsSync(file('wake')), rollback = existsSync(file('rollback'));
    if (!wake && !rollback && Date.now() < next) return;
    next=Date.now()+intervalMs;
    worker = fork(new URL('./worker.mjs',import.meta.url),[],{
      windowsHide:true, stdio:['ignore','ignore','ignore','ipc'],execArgv:[]
    });
    const deadline=setTimeout(()=>worker?.kill(),90000);
    last='worker-error';
    worker.once('error',()=>{ last='worker-error'; });
    worker.once('message', result => {
      last=result;
      if (wake) wakeRetry=Date.now()+(result==='adapter-unavailable'?intervalMs:30000);
      if (rollback && result==='rolled-back') unlinkSync(file('rollback'));
      if (!rollback && wake && !['waiting','circuit-open','worker-error','budget','adapter-unavailable','rollback-pending','source-changed'].includes(result))
        unlinkSync(file('wake'));
    });
    worker.once('close',()=>{
      clearTimeout(deadline);
      worker=null;
      saveOwner();
      if (stopped) finish(); else heartbeat();
    });
    // Publish worker ownership before IPC permits review or state changes.
    saveOwner(worker.pid);
    heartbeat();
    worker.send({dir,dataDir,wake,rollback,interval:intervalMs,adapter:NEURO_REFLECTOR && resolve(NEURO_REFLECTOR)});
  }
  const timer=setInterval(poll,5000);
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  if(process.send){
    process.once('disconnect',stop);
    process.on('message',msg=>{if(msg==='stop')stop()});
  }
  poll();
}
