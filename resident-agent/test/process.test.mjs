import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { makeWorld, baseSnapshot, penalty } from './helpers/world.mjs'
import { isAlive, readJsonSafe, sleep } from '../src/util.mjs'

const here = import.meta.dirname
const helper = path.join(here, 'helpers', 'test-daemon.mjs')
const agentEntry = path.join(here, '..', 'agent.mjs')

async function waitFor(fn, { timeoutMs = 15000, interval = 50, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last } catch (error) { last = error }
    await sleep(interval)
  }
  throw new Error(`timed out waiting for ${label}; last=${last instanceof Error ? last.message : JSON.stringify(last)}`)
}
function startDaemon(world, configPath) {
  const child = spawn(process.execPath, [helper, '--config', configPath, '--root', world.dir], { cwd: world.dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  child.stdoutText = ''; child.stderrText = ''
  child.stdout.on('data', d => { child.stdoutText += String(d) })
  child.stderr.on('data', d => { child.stderrText += String(d) })
  child.exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })))
  return child
}
function cli(world, configPath, args) {
  return spawnSync(process.execPath, [agentEntry, ...args, '--config', configPath], { cwd: world.dir, encoding: 'utf8', timeout: 30000, windowsHide: true })
}
const readHeartbeat = world => (readJsonSafe(world.paths.heartbeat).value ?? null)
const readState = world => (readJsonSafe(world.paths.state).value ?? null)
const journal = world => fs.existsSync(world.paths.journal) ? fs.readFileSync(world.paths.journal, 'utf8').split('\n').filter(l => l.trim()).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) : []

test('process: independent daemon heartbeats while idle, wakes via CLI, refuses a second instance, restarts after a crash, and stops cleanly', { timeout: 90000 }, async () => {
  const world = makeWorld({ heartbeatMs: 120, commandPollMs: 40, cycleMs: 60000, commandWaitMs: 4000 })
  const configPath = path.join(world.dir, 'test-config.json')
  fs.writeFileSync(configPath, JSON.stringify(world.cfg, null, 2))
  world.writeSnapshot(baseSnapshot())
  const children = []
  try {
    const d1 = startDaemon(world, configPath); children.push(d1)
    await waitFor(() => { const hb = readHeartbeat(world); return hb && hb.pid === d1.pid && hb.cycle >= 1 && hb.cursor?.baselineAt ? hb : null }, { label: 'first daemon heartbeat/baseline' })
    const hb1 = readHeartbeat(world)
    assert.equal(hb1.status, 'idle')
    assert.equal(hb1.cursor.pendingEvents, 0)
    assert.equal(readState(world).stats.modelCalls, 0, 'baseline cycle must not call the model')

    // Heartbeat keeps moving even while no new cycle happens (cycleMs is 60s here).
    await sleep(450)
    const hb2 = readHeartbeat(world)
    assert.ok(hb2.lastBeatAtMs > hb1.lastBeatAtMs, 'heartbeat must update between cycles')
    assert.equal(hb2.cycle, 1, 'idle heartbeat must not be driven by new cycles')
    assert.equal(hb2.pid, d1.pid)

    // Manual wake: the CLI only drops a wake flag; the same process picks it up and calls the model once.
    const wake = cli(world, configPath, ['wake', 'process test wake'])
    assert.equal(wake.status, 0, wake.stderr)
    assert.match(wake.stdout, /"queued":true/)
    await waitFor(() => { const st = readState(world); return st && st.stats.modelCalls === 1 && st.pending.length === 0 && st.cycle >= 2 ? st : null }, { label: 'wake-driven model cycle' })
    const afterWake = readState(world)
    assert.equal(afterWake.model.sessionId, 'session-fake-fixed')
    assert.equal(afterWake.status, 'idle')
    assert.equal(afterWake.playbook.experiment, null, 'fake reflection proposed no rewrite')
    const callsDir = world.paths.modelCallsDir
    const callFiles = fs.readdirSync(callsDir).filter(n => n.endsWith('.json'))
    assert.equal(callFiles.length, 1)
    const callRecord = JSON.parse(fs.readFileSync(path.join(callsDir, callFiles[0]), 'utf8'))
    assert.match(callRecord.prompt, /process test wake/)
    assert.match(callRecord.responseText, /fake-daemon reflection/)
    assert.equal(callRecord.ok, true)
    assert.ok(journal(world).some(j => j.type === 'reflection' && j.mode === 'model'))
    assert.equal(readHeartbeat(world).pid, d1.pid, 'wake must not restart the process')

    // A second daemon on the same data directory must refuse to start and leave the first alive.
    const d2 = startDaemon(world, configPath); children.push(d2)
    const r2 = await d2.exited
    assert.equal(r2.code, 3, `second instance exit=${r2.code} stderr=${d2.stderrText}`)
    assert.match(d2.stderrText, /already running/)
    assert.ok(isAlive(d1.pid))
    assert.equal(readHeartbeat(world).pid, d1.pid)

    // Crash the daemon (no cleanup runs): the lock file becomes stale and a new daemon takes over.
    d1.kill()
    await d1.exited
    assert.ok(fs.existsSync(world.paths.lock), 'hard-killed daemon leaves its lock file behind')
    const statsBeforeRestart = readState(world).stats.modelCalls
    const cycleBeforeRestart = readState(world).cycle
    const d3 = startDaemon(world, configPath); children.push(d3)
    const hb3 = await waitFor(() => { const hb = readHeartbeat(world); return hb && hb.pid === d3.pid && hb.cycle >= cycleBeforeRestart + 1 ? hb : null }, { label: 'restarted daemon heartbeat' })
    assert.notEqual(hb3.pid, d1.pid)
    const stateAfterRestart = readState(world)
    assert.equal(stateAfterRestart.stats.modelCalls, statsBeforeRestart, 'restart with no new events/wake must not spend a model call')

    // The fixed model session id survives the restart; a second wake works on the new process.
    const wake2 = cli(world, configPath, ['wake', 'after restart'])
    assert.equal(wake2.status, 0, wake2.stderr)
    await waitFor(() => { const st = readState(world); return st && st.stats.modelCalls === statsBeforeRestart + 1 ? st : null }, { label: 'wake after restart' })
    const callFiles2 = fs.readdirSync(callsDir).filter(n => n.endsWith('.json'))
    assert.equal(callFiles2.length, 2)
    assert.equal(readState(world).model.sessionId, 'session-fake-fixed')

    // Clean stop: stop.flag lets the daemon finalize gracefully, release its lock and write a stopped heartbeat.
    const stop = cli(world, configPath, ['stop'])
    assert.equal(stop.status, 0, stop.stderr + stop.stdout)
    const exited = await Promise.race([d3.exited, sleep(5000).then(() => null)])
    assert.ok(exited, 'daemon should exit after stop')
    assert.ok(!isAlive(d3.pid))
    assert.ok(!fs.existsSync(world.paths.lock), 'clean stop removes the lock')
    const finalState = readState(world)
    assert.equal(finalState.status, 'stopped')
    const finalHb = readHeartbeat(world)
    assert.equal(finalHb.status, 'stopped')
    assert.ok(journal(world).some(j => j.type === 'agent_stop'))
  } finally {
    for (const child of children) { if (child.exitCode === null && child.pid && isAlive(child.pid)) { try { child.kill() } catch { /* ignore */ } } }
    await sleep(300)
    world.cleanup()
  }
})
