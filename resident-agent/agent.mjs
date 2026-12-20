#!/usr/bin/env node
// Independent resident agent entrypoint. Run with:
//   node agent.mjs run            long-lived loop (run-forever.ps1 starts this)
//   node agent.mjs once           exactly one cycle, then exit (debug/tests)
//   node agent.mjs wake [note]    manual wake point for the running agent
//   node agent.mjs status         heartbeat + liveness summary
//   node agent.mjs stop           graceful stop request (flag + process-tree kill on Windows)
//   node agent.mjs rollback [--to v0002] [--reason text]
//   node agent.mjs evaluate [--no-force]
//   node agent.mjs playbook       print the active handbook
//   node agent.mjs history [n]    print the last n journal records
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { loadConfig, derivePaths, ROOT_DIR } from './src/config.mjs'
import { ResidentEngine } from './src/engine.mjs'
import { Readable } from 'node:stream'
import { atomicWriteJson, ensureDir, isAlive, iso, readJsonSafe, sleep, truncate } from './src/util.mjs'

const rawArgs = process.argv.slice(2)
let command = rawArgs[0] ?? 'help'
if (command === '--wake') command = 'wake'
if (command === '--once') command = 'once'
if (command === '--help' || command === '-h') command = 'help'

function opt(name, fallback = null) {
  const i = rawArgs.indexOf(name)
  if (i >= 0 && rawArgs[i + 1] !== undefined && !rawArgs[i + 1].startsWith('--')) return rawArgs[i + 1]
  return fallback
}
function hasFlag(name) { return rawArgs.includes(name) }
function positional(afterCommand = 1) {
  const out = []
  for (let i = afterCommand; i < rawArgs.length; i += 1) {
    const a = rawArgs[i]
    if (a === '--config' || a === '--to' || a === '--reason' || a === '--note') { i += 1; continue }
    if (a.startsWith('--')) continue
    out.push(a)
  }
  return out
}

let cfg
try {
  cfg = loadConfig({ rootDir: ROOT_DIR, configPath: opt('--config') })
} catch (error) {
  console.error(`[resident-agent] config error: ${error.message}`)
  process.exit(2)
}
const paths = derivePaths(cfg)

function readLock() {
  const r = readJsonSafe(paths.lock)
  return r.ok && r.value ? r.value : null
}
function liveHolder() {
  const h = readLock()
  if (h && Number.isInteger(h.pid) && isAlive(h.pid)) return h
  return null
}
function acquireLock() {
  ensureDir(paths.runDir)
  for (let i = 0; i < 4; i += 1) {
    try {
      const fd = fs.openSync(paths.lock, 'wx')
      fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: iso(), command, node: process.execPath })}\n`)
      fs.closeSync(fd)
      return { ok: true }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const holder = readLock()
      if (holder && Number.isInteger(holder.pid) && isAlive(holder.pid)) return { ok: false, holder }
      try { fs.rmSync(paths.lock, { force: true }) } catch { /* race: retry */ }
    }
  }
  return { ok: false, holder: readLock() }
}
function releaseLock() {
  try {
    const h = readLock()
    if (h && h.pid === process.pid) fs.rmSync(paths.lock, { force: true })
  } catch { /* ignore */ }
}

function consoleSummary(hb) {
  if (!hb) return { running: Boolean(liveHolder()), heartbeat: null }
  return {
    running: Boolean(liveHolder()),
    pid: hb.pid, cycle: hb.cycle, status: hb.status, lastWakeAt: hb.lastWakeAt, lastBeatAt: hb.lastBeatAt,
    heartbeatAgeMs: Date.now() - (hb.lastBeatAtMs ?? 0),
    cursor: hb.cursor, model: hb.model ? { sessionId: hb.model.sessionId, last: hb.model.last, breaker: hb.model.breaker, callsLastHour: hb.model.callsLastHour, callsToday: hb.model.callsToday } : null,
    playbook: hb.playbook, pending: hb.pending, diagnostics: hb.diagnostics, journal: hb.journal,
  }
}

function readWakeFlag() {
  if (!fs.existsSync(paths.wakeFlag)) return null
  const r = readJsonSafe(paths.wakeFlag)
  try { fs.rmSync(paths.wakeFlag, { force: true }) } catch { /* next poll */ }
  if (r.ok && r.value) return r.value
  return { reason: 'manual wake' }
}

async function runLoop(engine, { once = false } = {}) {
  engine.init()
  if (fs.existsSync(paths.stopFlag)) { try { fs.rmSync(paths.stopFlag, { force: true }) } catch { /* ignore */ } }
  const startedAtIso = iso()
  engine.nextCycleAt = engine.now()
  let nextCycleAt = engine.now()
  let wakePending = null
  let stopping = false
  let stopReason = 'signal'
  const onSignal = signal => { stopping = true; stopReason = signal }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  process.on('SIGBREAK', onSignal)
  engine.log('agent_start', { pid: process.pid, cycleMs: cfg.cycleMs, heartbeatMs: cfg.heartbeatMs, modelEnabled: Boolean(cfg.model.enabled), node: process.version, startedAtIso })
  engine.startHeartbeat()
  if (once) {
    const wake = readWakeFlag()
    await engine.tick({ wakeReason: wake?.reason ?? null })
    return 'once'
  }
  while (!stopping && !fs.existsSync(paths.stopFlag)) {
    try { await engine.processCommands() } catch (error) { engine.log('command_error', { error: String(error?.message ?? error) }) }
    if (stopping || fs.existsSync(paths.stopFlag)) break
    const wake = readWakeFlag()
    if (wake) wakePending = wake.reason ?? 'manual wake'
    if (wakePending || engine.now() >= nextCycleAt) {
      const t0 = engine.now()
      const reason = wakePending
      wakePending = null
      engine.nextCycleAt = t0
      await engine.tick({ wakeReason: reason })
      nextCycleAt = Math.max(t0 + cfg.cycleMs, engine.now() + 1000)
      engine.nextCycleAt = nextCycleAt
      try { engine.writeHeartbeat() } catch { /* ignore */ }
      try { await engine.processCommands() } catch (error) { engine.log('command_error', { error: String(error?.message ?? error) }) }
    }
    await sleep(Math.min(cfg.commandPollMs ?? 300, 300))
  }
  if (fs.existsSync(paths.stopFlag)) stopReason = 'stop_flag'
  return stopReason
}

function runFatal(engine, error) {
  try { engine.stopHeartbeat() } catch { /* ignore */ }
  try {
    engine.diag('error', 'fatal', String(error?.stack ?? error).slice(0, 700))
    engine.log('fatal', { pid: process.pid, error: String(error?.stack ?? error).slice(0, 3000) })
    engine.saveState()
    engine.writeHeartbeat()
  } catch { /* ignore */ }
  releaseLock()
  console.error(`[resident-agent] fatal: ${error?.stack ?? error}`)
  process.exit(1)
}

async function commandRun(once) {
  const lock = acquireLock()
  if (!lock.ok) {
    console.error(`[resident-agent] already running (pid=${lock.holder?.pid ?? '?'}); refusing to start a second instance`)
    process.exit(3)
  }
  const engine = new ResidentEngine({ cfg, rootDir: ROOT_DIR })
  process.on('uncaughtException', error => runFatal(engine, error))
  process.on('unhandledRejection', error => runFatal(engine, error))
  let reason = 'exit'
  try {
    reason = await runLoop(engine, { once })
    engine.finalize(reason)
    releaseLock()
    process.exit(0)
  } catch (error) {
    runFatal(engine, error)
  }
}

function enqueueWake(note) {
  const holder = liveHolder()
  if (!holder) {
    console.error('[resident-agent] agent is not running (no live lock). Start it first: powershell -File start.ps1')
    return 2
  }
  atomicWriteJson(paths.wakeFlag, { requestedAt: iso(), reason: note || 'manual wake', fromPid: process.pid })
  console.log(JSON.stringify({ ok: true, queued: true, wake: 'manual', reason: note || 'manual wake', agentPid: holder.pid, flag: paths.wakeFlag }))
  return 0
}

async function commandStop() {
  ensureDir(paths.runDir)
  atomicWriteJson(paths.stopFlag, { requestedAt: iso(), byPid: process.pid })
  const holder = liveHolder()
  const wrapperPid = (() => { try { return Number(fs.readFileSync(paths.wrapperPid, 'utf8').trim()) } catch { return 0 } })()
  if (!holder) {
    console.log(JSON.stringify({ ok: true, status: 'not_running', stopFlagWritten: true }))
    return 0
  }
  const pid = holder.pid
  // Give the daemon a short grace period to notice stop.flag and finish its current atomic step
  // (idle loops notice within commandPollMs). A long model call is force-terminated with its tree.
  if (process.platform !== 'win32') {
    try { process.kill(pid, 'SIGTERM') } catch { /* ignore */ }
  }
  for (let i = 0; i < 30 && isAlive(pid); i += 1) await sleep(100)
  if (isAlive(pid)) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    else { try { process.kill(pid, 'SIGKILL') } catch { /* ignore */ } }
  }
  for (let i = 0; i < 20 && isAlive(pid); i += 1) await sleep(100)
  let wrapperStopped = false
  if (wrapperPid && isAlive(wrapperPid)) {
    for (let i = 0; i < 20 && isAlive(wrapperPid); i += 1) await sleep(100)
    if (isAlive(wrapperPid)) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(wrapperPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      else { try { process.kill(wrapperPid, 'SIGKILL') } catch { /* ignore */ } }
      wrapperStopped = true
    }
  }
  let stale = false
  try { const h = readLock(); if (h && h.pid === pid && !isAlive(pid)) { fs.rmSync(paths.lock, { force: true }); stale = true } } catch { /* ignore */ }
  const result = { ok: !isAlive(pid), status: isAlive(pid) ? 'still_alive' : 'stopped', pid, wrapperPid: wrapperPid || null, wrapperStopped, removedStaleLock: stale, stopFlag: paths.stopFlag }
  console.log(JSON.stringify(result))
  return isAlive(pid) ? 1 : 0
}

function newCommandId() { return `${Date.now()}-${crypto.randomBytes(4).toString('hex')}` }

async function waitForCommandResult(id, timeoutMs) {
  const file = path.join(paths.commandResultsDir, `${id}.json`)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      const r = readJsonSafe(file)
      if (r.ok) { try { fs.rmSync(file, { force: true }) } catch { /* ignore */ } return r.value }
    }
    await sleep(150)
  }
  return null
}

async function sendCommand(cmd) {
  ensureDir(paths.commandsDir)
  ensureDir(paths.commandResultsDir)
  cmd.id ??= newCommandId()
  const holder = liveHolder()
  if (holder) {
    atomicWriteJson(path.join(paths.commandsDir, `${cmd.id}.json`), cmd)
    const result = await waitForCommandResult(cmd.id, cfg.commandWaitMs ?? 20000)
    if (result) return result
    return { status: 'timeout', commandId: cmd.id, queued: fs.existsSync(path.join(paths.commandsDir, `${cmd.id}.json`)), note: `no result within ${cfg.commandWaitMs}ms; the agent may be inside a model call. The command stays queued and is handled after the current cycle; check journal/state later.` }
  }
  // Not running: execute offline under the (absent) lock. If another instance grabbed the lock meanwhile, fall back to queue mode.
  const engine = new ResidentEngine({ cfg, rootDir: ROOT_DIR })
  engine.init()
  const result = await engine.handleCommand(cmd)
  engine.stopHeartbeat()
  try { fs.rmSync(path.join(paths.commandResultsDir, `${cmd.id}.json`), { force: true }) } catch { /* ignore */ }
  engine.writeHeartbeat()
  return result
}

function printHelp() {
  console.log(`resident-agent — 独立常驻 Agent
用法:
  node agent.mjs run [--config config.json]          常驻循环（由 run-forever.ps1 启动）
  node agent.mjs once [--config config.json]         跑一个完整周期后退出（运维/调试）
  node agent.mjs wake ["原因"] [--note 原因]          手动唤醒正在运行的 agent（不重启进程）
  node agent.mjs status [--json]                     查看心跳/锁/模型状态
  node agent.mjs stop                                停止 agent 与 wrapper
  node agent.mjs rollback [--to v0002] [--reason ..] 手工回滚（默认回到上一有效版本/实验基线）
  node agent.mjs evaluate [--no-force]               立即评估当前实验（默认 force）
  node agent.mjs playbook                            打印当前生效手册
  node agent.mjs history [n]                         打印最近 n 条 journal
  node agent.mjs help
配置: config.json 中的 dataDir 存放 state/heartbeat/journal/playbook/model-calls。`)
}

async function main() {
  switch (command) {
    case 'help': printHelp(); return 0
    case 'run': await commandRun(false); return 0
    case 'once': await commandRun(true); return 0
    case 'wake': {
      const note = (opt('--note') ?? positional(1).join(' ')) || null
      return enqueueWake(note)
    }
    case 'status': {
      const hb = readJsonSafe(paths.heartbeat)
      const out = consoleSummary(hb.ok ? hb.value : null)
      if (hasFlag('--json')) console.log(JSON.stringify(out, null, 2))
      else {
        console.log(`running=${out.running} pid=${out.pid ?? '-'} cycle=${out.cycle ?? '-'} status=${out.status ?? '-'}`)
        if (hb.ok) {
          console.log(`lastBeatAt=${hb.value.lastBeatAt} (age ${out.heartbeatAgeMs}ms) lastWakeAt=${hb.value.lastWakeAt}`)
          console.log(`pending=${hb.value.cursor?.pendingEvents} snapshotRev=${hb.value.cursor?.snapshotRev} rawFiles=${hb.value.cursor?.rawFiles} rawOffsetTotal=${hb.value.cursor?.rawOffsetTotal} evolutionOffset=${hb.value.cursor?.evolutionOffset}`)
          console.log(`playbook=${JSON.stringify(hb.value.playbook)}`)
          console.log(`model.sessionId=${hb.value.model?.sessionId} last=${JSON.stringify(hb.value.model?.last)} breaker=${JSON.stringify(hb.value.model?.breaker)} callsLastHour=${hb.value.model?.callsLastHour} callsToday=${hb.value.model?.callsToday}`)
          console.log(`diagnostics=${JSON.stringify(hb.value.diagnostics)}`)
          console.log(`journal=${hb.value.journal}`)
        }
      }
      return out.running ? 0 : 4
    }
    case 'stop': return await commandStop()
    case 'wake-file-check': return 0
    case 'rollback': {
      const to = opt('--to')
      if (to && !/^v\d{4,}$/.test(to)) { console.error('--to expects a version like v0002'); return 2 }
      const result = await sendCommand({ type: 'rollback', to: to || null, reason: opt('--reason') ?? 'manual rollback' })
      console.log(JSON.stringify(result, null, 2))
      return ['rolled_back', 'recovered_integrity', 'noop'].includes(result.status) ? 0 : 1
    }
    case 'evaluate': {
      const result = await sendCommand({ type: 'evaluate', force: !hasFlag('--no-force') })
      console.log(JSON.stringify(result, null, 2))
      return ['kept', 'rolled_back', 'waiting', 'none', 'error'].includes(result.status) ? 0 : 1
    }
    case 'playbook': {
      const engine = new ResidentEngine({ cfg, rootDir: ROOT_DIR })
      engine.init()
      engine.stopHeartbeat()
      const active = engine.store.getActive()
      if (hasFlag('--json')) console.log(JSON.stringify({ pointer: active.pointer, meta: active.meta, content: active.content }, null, 2))
      else { console.log(`# active ${active.pointer.version} sha256=${active.meta.sha256} activatedAt=${active.pointer.activatedAt} source=${active.pointer.source}`); console.log(active.content) }
      return 0
    }
    case 'history': {
      const n = Math.max(1, Math.min(200, Number(positional(1)[0] ?? 20) || 20))
      if (!fs.existsSync(paths.journal)) { console.log('(journal.jsonl not found)'); return 0 }
      const lines = fs.readFileSync(paths.journal, 'utf8').split('\n').filter(l => l.trim())
      for (const line of lines.slice(-n)) {
        if (hasFlag('--json')) { console.log(line); continue }
        try { const rec = JSON.parse(line); const { ts, at, type, ...rest } = rec; console.log(`[${ts}] ${type} ${truncate(JSON.stringify(rest), 420)}`) } catch { console.log(line) }
      }
      return 0
    }
    default:
      console.error(`unknown command: ${command}`)
      printHelp()
      return 2
  }
}

main().then(code => { if (typeof code === 'number') process.exit(code) }).catch(error => { console.error(`[resident-agent] ${error?.stack ?? error}`); process.exit(1) })
