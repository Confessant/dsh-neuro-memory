// Process-level test harness: runs the real ResidentEngine loop + lockfile protocol with an
// injected deterministic FakeRunner. Production agent.mjs always uses the real DSH runner.
import fs from 'node:fs'
import { loadConfig, derivePaths } from '../../src/config.mjs'
import { ResidentEngine } from '../../src/engine.mjs'
import { readJsonSafe, ensureDir, isAlive, sleep, iso } from '../../src/util.mjs'
import { FakeRunner, reflection } from './world.mjs'

const args = process.argv.slice(2)
function opt(name) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null }
const cfg = loadConfig({ rootDir: opt('--root'), configPath: opt('--config') })
const paths = derivePaths(cfg)

function readLock() { const r = readJsonSafe(paths.lock); return r.ok ? r.value : null }
ensureDir(paths.runDir)
let acquired = false
for (let i = 0; i < 4 && !acquired; i += 1) {
  try {
    const fd = fs.openSync(paths.lock, 'wx')
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: iso(), command: 'test-daemon' }) + '\n')
    fs.closeSync(fd)
    acquired = true
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const holder = readLock()
    if (holder && isAlive(holder.pid)) { console.error(`already running pid=${holder.pid}`); process.exit(3) }
    try { fs.rmSync(paths.lock, { force: true }) } catch { /* retry */ }
  }
}
if (!acquired) { console.error('could not acquire lock'); process.exit(3) }

const runner = new FakeRunner(() => ({ ok: true, text: reflection({ summary: 'fake-daemon reflection' }) }))
const engine = new ResidentEngine({ cfg, runner, now: () => Date.now() })
engine.init()
engine.startHeartbeat()
engine.log('agent_start', { pid: process.pid, harness: 'test-daemon' })
let stopping = false
let stopSignal = null
process.on('SIGTERM', () => { stopping = true; stopSignal = 'SIGTERM' })
process.on('SIGINT', () => { stopping = true; stopSignal = 'SIGINT' })
let nextCycleAt = engine.now()
engine.nextCycleAt = nextCycleAt
let wakePending = null
while (!stopping && !fs.existsSync(paths.stopFlag)) {
  await engine.processCommands()
  if (fs.existsSync(paths.wakeFlag)) {
    const r = readJsonSafe(paths.wakeFlag)
    try { fs.rmSync(paths.wakeFlag, { force: true }) } catch { /* ignore */ }
    wakePending = r.ok ? (r.value?.reason ?? 'manual wake') : 'manual wake'
  }
  if (wakePending || engine.now() >= nextCycleAt) {
    const t0 = engine.now()
    const reason = wakePending
    wakePending = null
    engine.nextCycleAt = t0
    await engine.tick({ wakeReason: reason })
    nextCycleAt = Math.max(t0 + cfg.cycleMs, engine.now() + 1000)
    engine.nextCycleAt = nextCycleAt
    engine.writeHeartbeat()
    await engine.processCommands()
  }
  await sleep(40)
}
const reason = fs.existsSync(paths.stopFlag) ? 'stop_flag' : (stopSignal ?? 'exit')
engine.finalize(reason)
try { const h = readLock(); if (h && h.pid === process.pid) fs.rmSync(paths.lock, { force: true }) } catch { /* ignore */ }
process.exit(0)
