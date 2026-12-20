// Regression tests for QA t4 F1–F4 and the last-turn/headless timing issue:
// strict Cordis-style inject enforcement, early diagnostics, immediate turn-end evaluation,
// session/flush evaluation, and serialized/idempotent persistence under concurrent flushes.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyRuntime } from '../../src/host/runtime.js'
import { createFakeCtx, createHostDriver, makeSession } from '../support/neuro-harness.mjs'

const TASK = '核对字段并生成月报，3 份'
const FIELDS = '字段表.md'
const SERVICE_NAMES = ['systemPrompt', 'webServer', 'tools', 'sessions']

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neuro-memory-inject-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}

/**
 * A Cordis-like context that enforces the real rule: reading an undeclared service on the root
 * context (or on a scope that did not declare it) throws `cannot get property "<name>" without inject`.
 * Services are only visible through ctx.inject(['name'], scope => …).
 */
function createStrictCtx(existingSessions = []) {
  const base = createFakeCtx()
  const services = {
    systemPrompt: base.systemPrompt,
    webServer: base.webServer,
    tools: base.tools,
    sessions: { list: async () => existingSessions },
  }
  for (const name of SERVICE_NAMES) {
    delete base[name]
    Object.defineProperty(base, name, {
      configurable: true, enumerable: true,
      get() { throw new Error(`cannot get property "${name}" without inject`) },
    })
  }
  const injections = []
  base.inject = (deps, callback) => {
    injections.push([...deps])
    const scope = { effect: base.effect, on: base.on }
    for (const dep of deps) {
      Object.defineProperty(scope, dep, { configurable: true, enumerable: true, get() { return services[dep] } })
    }
    const proxy = new Proxy(scope, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && SERVICE_NAMES.includes(prop) && !deps.includes(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`)
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    callback(proxy)
    return { then(onFulfilled, onRejected) { return Promise.resolve().then(() => (onFulfilled ? onFulfilled() : undefined), onRejected) } }
  }
  return { ctx: base, services, injections }
}

test('F1/F2/F3: services are only read through ctx.inject scopes — systemPrompt context mounts, tools register a real method tool, sessions backfill works, sweeps stay healthy', async (t) => {
  const dir = tempDir(t)
  const clock = { t: 1_800_000_000_000 }
  const existingSession = {
    id: 'pre-existing-session',
    header: { id: 'pre-existing-session', createdAt: 100, agentPreset: '旧助手' },
    snapshotEvents() {
      return [
        { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, time: 1001, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '旧会话任务' }], source: { kind: 'user' } } },
        { seq: 3, time: 1002, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      ]
    },
  }
  const { ctx, services, injections } = createStrictCtx([existingSession])
  // Direct access really throws on this context, so the runtime must never do it.
  assert.throws(() => ctx.systemPrompt, /without inject/)
  assert.throws(() => ctx.tools, /without inject/)
  assert.throws(() => ctx.sessions, /without inject/)
  ctx._defineTool('read', async args => `read:${args.path}`)
  ctx._defineTool('bash', async args => `ran:${args.command}:${args.env}:${args.timeout}`)
  ctx._defineTool('write', async args => `written:${args.path}`)
  const runtime = applyRuntime(ctx, { dataDir: dir, sweepMs: 5, evalDebounceMs: 5, persistDebounceMs: 5 }, { now: () => clock.t })
  await runtime.ready
  // The generated entry / adapter must have injected every optional service, never touched root getters.
  for (const name of SERVICE_NAMES) assert.equal(injections.some(deps => deps.length === 1 && deps[0] === name), true, `ctx.inject used for ${name}`)
  assert.equal(runtime.toolsService, services.tools)
  assert.equal(runtime.sessionsService, services.sessions)
  assert.equal(ctx._contexts.length, 1)
  const definition = ctx._contexts[0]
  assert.equal(definition.name, 'neuro-memory:reminders')
  assert.equal(definition.interpolate, false)
  assert.equal(ctx._routes.length, 2, 'webServer routes are registered through the injected webServer scope')
  assert.equal(typeof definition.text({ session: { id: 'unknown' } }), 'string')

  // F3: optional backfill of the pre-existing alive session ran through the injected sessions service.
  const backfilled = runtime.engine.state.conversations.find(c => c.id === 'pre-existing-session')
  assert.ok(backfilled, 'existing live session was backfilled')
  assert.equal(backfilled.title, '旧会话任务')
  assert.equal(backfilled.agentPreset, '旧助手')
  assert.equal(runtime.engine.state.rawCursor.sessions['pre-existing-session'], 3)
  assert.equal(runtime.engine.state.rawCursor.eventCount, 3)
  assert.ok(runtime.backfilled >= 3)

  // Live work in the same strict context: three clean turns with varying scalars create a method trial.
  const session = makeSession('strict-live', { agentPreset: '发布助手' })
  const driver = createHostDriver(ctx, clock)
  for (const [turn, env, timeout] of [[1, 'staging', 30], [2, 'prod', 60], [3, 'prod', 45]]) {
    driver.startTurn(session, turn, '执行发布检查，2 次')
    await driver.tool(session, turn, 'read', { path: 'deploy.json' })
    await driver.tool(session, turn, 'bash', { command: 'deploy', env, timeout })
    driver.assistantText(session, turn, 99, '发布检查通过')
    driver.finishTurn(session, turn, 'completed')
  }
  await runtime.runTick(clock.t)
  const exp = runtime.engine.state.experiences.find(e => e.title === 'read → bash')
  assert.ok(exp, 'repeated clean pattern produced an experience')
  assert.equal(exp.level, 'method')
  const policy = runtime.engine.state.policies.find(p => p.artifactId === exp.id && p.active)
  assert.equal(policy.kind, 'method')
  const toolName = policy.methodSpec.registeredToolName
  assert.match(toolName, /^neuro_read_bash_[0-9a-f]{4}$/)
  assert.equal(ctx._tools.has(toolName), true, 'F2: method tool registered into the injected tools registry')
  assert.equal(typeof ctx._tools.get(toolName).execute, 'function')
  await runtime.persistence.syncMethodArtifacts()
  assert.equal(fs.existsSync(path.join(dir, policy.methodSpec.tsFile)), true, 'F2: TS artifact written')
  const invoked = await ctx._invoke(toolName, { env: 'prod', timeout: 30 }, { agent: { id: session.id } })
  assert.equal(invoked.result.isError, false)
  assert.equal(JSON.parse(invoked.result.value).results[1].value, 'ran:deploy:prod:30')
  driver.assistantText(session, 4, 99, '方法完成')
  driver.finishTurn(session, 4, 'completed')

  // F1: the injected dynamic system-prompt context really renders a receipt for the active method policy.
  driver.startTurn(session, 5, '执行发布检查，2 次')
  const text = definition.text({ session, scope: { id: session.id } })
  assert.match(text, /^【经验回执 NM-[0-9a-f]{8}】/)
  assert.ok(text.includes(toolName), 'injected system-prompt context renders the real method notice')
  assert.match(text, /带参 TS 方法|env: string|timeout: number/)
  driver.assistantText(session, 5, 99, '完成'); driver.finishTurn(session, 5, 'completed')

  // Let several autonomous sweeps run; none may fail because of an uninjected service.
  await new Promise(resolve => setTimeout(resolve, 45))
  await runtime.persistNow()
  const diagnostics = runtime.engine.state.diagnostics.map(d => d.message)
  const joined = diagnostics.join('\n')
  assert.doesNotMatch(joined, /without inject/)
  assert.doesNotMatch(joined, /降级为内存态/)
  assert.doesNotMatch(joined, /sweep 失败/)
  assert.doesNotMatch(joined, /回填跳过/)
  assert.doesNotMatch(joined, /服务注入失败|服务注入回调失败|服务挂载失败/)
  const snapshot = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'snapshot.json'), 'utf8'))
  assert.equal(snapshot.diagnostics.some(d => /without inject|sweep 失败|降级为内存态/.test(d.message)), false)
  assert.ok(snapshot.rawCursor.eventCount >= 3)
  ctx._unload()
})

test('startup diagnostics before the engine exists are buffered, flushed into the engine and persisted; a service mount failure never degrades the core', async (t) => {
  const dir = tempDir(t)
  const clock = { t: 1_800_000_000_000 }
  const ctx = createFakeCtx()
  ctx.systemPrompt.context = () => { throw new Error('context mount exploded') }
  ctx._defineTool('write', async () => 'ok')
  const runtime = applyRuntime(ctx, { dataDir: dir, sweepMs: 600000, evalDebounceMs: 5, persistDebounceMs: 5 }, { now: () => clock.t })
  await runtime.ready
  assert.ok(runtime.engine, 'engine exists')
  const messages = runtime.engine.state.diagnostics.map(d => d.message)
  assert.ok(messages.some(m => /context mount exploded/.test(m)), `early diagnostic preserved: ${JSON.stringify(messages)}`)
  assert.equal(messages.some(m => /降级为内存态|初始化失败/.test(m)), false, 'a failed optional context mount must not degrade the engine')
  assert.equal(ctx._contexts.length, 0)
  // The diagnostic survives into the persisted snapshot.
  await runtime.persistNow()
  const snap = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'snapshot.json'), 'utf8'))
  assert.ok(snap.diagnostics.some(d => /context mount exploded/.test(d.message)))
  // Core hooks still work after the failed optional mount.
  const session = makeSession('after-context-failure')
  const driver = createHostDriver(ctx, clock)
  driver.startTurn(session, 1, '简单任务')
  const inv = await driver.tool(session, 1, 'write', { path: 'x.md' })
  assert.equal(inv.result.isError, false)
  driver.assistantText(session, 1, 99, '完成'); driver.finishTurn(session, 1, 'completed')
  assert.equal(runtime.engine.snapshot(clock.t).rows.length, 1)
  ctx._unload()
})

test('last turn/end evaluates immediately and persists without debounce timers; session/flush evaluates pending TTL expiry before flushing', async (t) => {
  const dir = tempDir(t)
  const clock = { t: 1_800_000_000_000 }
  const ctx = createFakeCtx()
  for (const [name, fn] of Object.entries({
    write: async args => `written:${args.path}`, read: async args => `read:${args.path}`,
  })) ctx._defineTool(name, fn)
  // Huge debounce/sweep periods: nothing below can depend on a debounce timer firing.
  const runtime = applyRuntime(ctx, { dataDir: dir, sweepMs: 600000, evalDebounceMs: 60000, persistDebounceMs: 60000 }, { now: () => clock.t })
  await runtime.ready
  const driver = createHostDriver(ctx, clock)
  const session = makeSession('last-turn-session', { agentPreset: '月报助手' })
  const expose = (sess) => {
    const t = ctx._contexts[0].text({ session: sess, scope: { id: sess.id } })
    if (t) driver.runtimeContext(sess, `<system-reminder>\n${t}\n</system-reminder>`)
    return t
  }
  // Complete the whole scenario with awaited tool invocations only; no manual tick/persist calls.
  async function tool(turn, name, args) {
    const inv = await driver.tool(session, turn, name, args)
    return inv
  }
  driver.startTurn(session, 1, TASK)
  await tool(1, 'write', { path: '月报.md', content: '初版' })
  driver.assistantText(session, 1, 99, '初版已完成'); driver.finishTurn(session, 1, 'completed')
  driver.startTurn(session, 2, '不对，字段漏了，重做')
  await tool(2, 'read', { path: FIELDS }); await tool(2, 'write', { path: '月报.md', content: '修正版' })
  driver.assistantText(session, 2, 99, '已核对字段表并修正'); driver.finishTurn(session, 2, 'completed')
  // risk opportunity 1 inside the cohort
  driver.startTurn(session, 3, TASK); assert.match(expose(session), /经验回执/); await tool(3, 'write', { path: '月报.md', content: '一次通过' }); driver.assistantText(session, 3, 99, '完成'); driver.finishTurn(session, 3, 'completed')
  // two recurrence pairs inside the cohort; each turn gets the reminder before its risky action
  for (const [baseTurn, corrTurn] of [[4, 5], [6, 7]]) {
    driver.startTurn(session, baseTurn, TASK); assert.match(expose(session), /经验回执/); await tool(baseTurn, 'write', { path: '月报.md', content: `初版${baseTurn}` }); driver.assistantText(session, baseTurn, 99, '初版'); driver.finishTurn(session, baseTurn, 'completed')
    driver.startTurn(session, corrTurn, '不对，字段又漏了，重做'); clock.t += 6000; assert.match(expose(session), /经验回执/); await tool(corrTurn, 'read', { path: FIELDS }); await tool(corrTurn, 'write', { path: '月报.md', content: `修正${corrTurn}` }); driver.assistantText(session, corrTurn, 99, '已修正'); driver.finishTurn(session, corrTurn, 'completed')
  }
  // finishTurn emitted turn/end synchronously → the adapter's turn/end boundary already ran the tick.
  const pen = runtime.engine.state.penalties[0]
  assert.ok(pen)
  assert.equal(pen.level, 'restrict', 'last turn/end triggered the autonomous trial-start tick without waiting for debounce timers')
  assert.equal(pen.trial, 'restrict-trial')
  const trial = runtime.engine.state.policies.find(p => p.id === pen.policyId)
  assert.equal(trial.kind, 'restriction')
  assert.equal(runtime.engine.state.evolutions.some(e => e.kind === 'trial-start'), true)
  // Persisted state on disk reflects the final turn's evaluation (awaiting persistNow waits in the serial queue).
  await runtime.persistNow()
  let snap = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'snapshot.json'), 'utf8'))
  assert.equal(snap.penalties[0].level, 'restrict')
  assert.equal(snap.episodes.length, 7)
  assert.equal(snap.episodes.every(e => e.status === 'completed' && e.analyzed === true), true)
  assert.equal(snap.rawCursor.eventCount, runtime.engine.state.rawCursor.eventCount)
  const eventFile = fs.readdirSync(path.join(dir, 'raw')).find(f => f.startsWith('session-events-'))
  const rawEvents = fs.readFileSync(path.join(dir, 'raw', eventFile), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rawEvents.length, snap.rawCursor.eventCount, 'raw event lines and snapshot cursor agree (no backfill/live duplicates)')
  assert.equal(new Set(rawEvents.map(e => e.seq)).size, rawEvents.length)
  const evoLines = fs.readFileSync(path.join(dir, 'evolution', 'evolution.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(evoLines.length, snap.evolutions.length)
  assert.equal(new Set(evoLines.map(e => e.id)).size, evoLines.length)

  // Now let the restriction trial TTL expire; only session/flush is called (no sweep timer, no manual tick).
  clock.t += runtime.engine.state.meta.ttlBase.restrictionTrial + 5000
  await runtime.onSessionFlush(session)
  assert.equal(pen.level, 'remember', 'session/flush runs the pending autonomous evaluation (TTL expiry → demote) before flushing')
  snap = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'snapshot.json'), 'utf8'))
  assert.equal(snap.penalties[0].level, 'remember')
  assert.equal(trial.active, false)
  const demoted = runtime.engine.state.evolutions.filter(e => e.artifactId === pen.id && e.kind === 'demote').slice(-1)[0]
  assert.ok(demoted)
  const evoOnDisk = fs.readFileSync(path.join(dir, 'evolution', 'evolution.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(evoOnDisk.length, runtime.engine.state.evolutions.length)
  assert.equal(evoOnDisk.some(e => e.id === demoted.id), true)
  ctx._unload()
})

test('F4 concurrency: overlapping session/flush, persistNow, direct flush/snapshot and artifact sync append each evolution exactly once and keep the snapshot cursor current', async (t) => {
  const dir = tempDir(t)
  const clock = { t: 1_800_000_000_000 }
  const ctx = createFakeCtx()
  for (const [name, fn] of Object.entries({ write: async args => `written:${args.path}`, read: async args => `read:${args.path}` })) ctx._defineTool(name, fn)
  const runtime = applyRuntime(ctx, { dataDir: dir, sweepMs: 600000, evalDebounceMs: 60000, persistDebounceMs: 60000 }, { now: () => clock.t })
  await runtime.ready
  const driver = createHostDriver(ctx, clock)
  const session = makeSession('concurrent-session', { agentPreset: '月报助手' })
  const expose = (sess) => {
    const t = ctx._contexts[0].text({ session: sess, scope: { id: sess.id } })
    if (t) driver.runtimeContext(sess, `<system-reminder>\n${t}\n</system-reminder>`)
    return t
  }
  const readEvo = () => fs.readFileSync(path.join(dir, 'evolution', 'evolution.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const evoFile = path.join(dir, 'evolution', 'evolution.jsonl')
  const linesOnDisk = () => (fs.existsSync(evoFile) ? readEvo().length : 0)
  // Hold the persistence queue briefly so real evolutions produced by live hooks are still pending
  // on disk when the overlapping flush calls are issued (reproduces the real session/flush race).
  const gate = runtime.persistence._enqueue(async () => { await new Promise(resolve => setTimeout(resolve, 35)) }, 'test gate')
  // Real scenario: pushback → penalty extract, same-cohort recurrences → autonomous restriction trial.
  driver.startTurn(session, 1, TASK)
  await driver.tool(session, 1, 'write', { path: '月报.md', content: '初版' })
  driver.assistantText(session, 1, 99, '初版'); driver.finishTurn(session, 1, 'completed')
  driver.startTurn(session, 2, '不对，字段漏了，重做')
  await driver.tool(session, 2, 'read', { path: FIELDS }); await driver.tool(session, 2, 'write', { path: '月报.md', content: '修正版' })
  driver.assistantText(session, 2, 99, '已修正'); driver.finishTurn(session, 2, 'completed')
  driver.startTurn(session, 3, TASK); expose(session); await driver.tool(session, 3, 'write', { path: '月报.md', content: '一次通过' }); driver.assistantText(session, 3, 99, '完成'); driver.finishTurn(session, 3, 'completed')
  for (const [baseTurn, corrTurn] of [[4, 5], [6, 7]]) {
    driver.startTurn(session, baseTurn, TASK); expose(session); await driver.tool(session, baseTurn, 'write', { path: '月报.md', content: `初版${baseTurn}` }); driver.assistantText(session, baseTurn, 99, '初版'); driver.finishTurn(session, baseTurn, 'completed')
    driver.startTurn(session, corrTurn, '不对，字段又漏了，重做'); clock.t += 6000; expose(session); await driver.tool(session, corrTurn, 'read', { path: FIELDS }); await driver.tool(session, corrTurn, 'write', { path: '月报.md', content: `修正${corrTurn}` }); driver.assistantText(session, corrTurn, 99, '已修正'); driver.finishTurn(session, corrTurn, 'completed')
  }
  const pending = runtime.engine.state.evolutions.length
  assert.ok(pending >= 2, `multiple evolutions exist in state (extract + trial-start), got ${pending}`)
  assert.equal(runtime.engine.state.penalties[0].level, 'restrict')
  assert.ok(linesOnDisk() < pending, 'evolutions are still pending on disk while the queue gate is held')
  await gate
  await Promise.all([
    runtime.onSessionFlush(session), runtime.persistNow(), runtime.onSessionFlush(session),
    runtime.persistNow(), runtime.persistence.syncMethodArtifacts(), runtime.persistence.flush(clock.t),
    runtime.persistence.snapshot(clock.t), runtime.onSessionFlush(session),
  ])
  let lines = readEvo()
  assert.equal(lines.length, pending, 'each EvolutionEvent is appended exactly once under concurrent flushes')
  assert.equal(new Set(lines.map(e => e.id)).size, pending)
  assert.deepEqual(lines.map(e => e.id), runtime.engine.state.evolutions.map(e => e.id))
  // Another turn adds new evolutions; another overlapping round must append only the new ones.
  const gate2 = runtime.persistence._enqueue(async () => { await new Promise(resolve => setTimeout(resolve, 25)) }, 'test gate 2')
  const session2 = makeSession('concurrent-session-2', { agentPreset: '月报助手' })
  driver.startTurn(session2, 1, '生成另一份月报，3 份')
  await driver.tool(session2, 1, 'write', { path: '另一份.md', content: '初版' }); driver.assistantText(session2, 1, 99, '初版'); driver.finishTurn(session2, 1, 'completed')
  driver.startTurn(session2, 2, '不对，字段漏了，重做')
  await driver.tool(session2, 2, 'read', { path: FIELDS }); await driver.tool(session2, 2, 'write', { path: '另一份.md', content: '修正版' }); driver.assistantText(session2, 2, 99, '已修正'); driver.finishTurn(session2, 2, 'completed')
  const total = runtime.engine.state.evolutions.length
  assert.ok(total > pending, 'a second real penalty extract adds new evolutions')
  assert.ok(linesOnDisk() < total, 'new evolutions pending behind the second gate')
  await gate2
  await Promise.all([
    runtime.persistNow(), runtime.onSessionFlush(session), runtime.persistence.flush(clock.t), runtime.onSessionFlush(session),
  ])
  lines = readEvo()
  assert.equal(lines.length, total)
  assert.equal(new Set(lines.map(e => e.id)).size, total)
  assert.deepEqual(lines.map(e => e.id), runtime.engine.state.evolutions.map(e => e.id))
  const snap = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'snapshot.json'), 'utf8'))
  assert.equal(snap.rawCursor.eventCount, runtime.engine.state.rawCursor.eventCount)
  // Directly overlapping persistence.flush calls without going through the runtime are serialized too.
  const before = readEvo().length
  await Promise.all([runtime.persistence.flush(clock.t), runtime.persistence.flush(clock.t), runtime.persistence.flush(clock.t)])
  assert.equal(readEvo().length, before)
  // Restart on the same directory: cursor and evolution log stay one-to-one (no replay duplicates).
  ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 20))
  const ctx2 = createFakeCtx()
  for (const [name, fn] of Object.entries({ write: async args => `written:${args.path}`, read: async args => `read:${args.path}` })) ctx2._defineTool(name, fn)
  const clock2 = { t: clock.t + 1000 }
  const runtime2 = applyRuntime(ctx2, { dataDir: dir, sweepMs: 600000, evalDebounceMs: 60000, persistDebounceMs: 60000 }, { now: () => clock2.t })
  await runtime2.ready
  await runtime2.onSessionFlush(makeSession('concurrent-session'))
  const after = readEvo()
  assert.equal(after.length, runtime2.engine.state.evolutions.length)
  assert.equal(new Set(after.map(e => e.id)).size, after.length)
  assert.equal(after.length, total, 'restart does not append any already-persisted evolution again')
  ctx2._unload()
  assert.equal(runtime.dispose !== undefined, true)
})

test('RV-01 runtime first-step preview via agent/pre-step, RV-09 dirty snapshot + bounded payloads/queue, RV-10 awaited dispose', async (t) => {
  const dir = tempDir(t)
  const clock = { t: 1_800_000_000_000 }
  const ctx = createFakeCtx()
  ctx._defineTool('write', async args => `written:${args.path}`)
  ctx._defineTool('read', async args => `read:${args.path}`)
  const runtime = applyRuntime(ctx, { dataDir: dir, sweepMs: 600000, evalDebounceMs: 60000, persistDebounceMs: 60000 }, { now: () => clock.t })
  await runtime.ready
  const driver = createHostDriver(ctx, clock)
  const session = makeSession('rv-runtime', { agentPreset: '月报助手' })
  // Turn 1: large payload delivery (raw full, snapshot bounded) and clean episode.
  driver.startTurn(session, 1, TASK)
  const big = 'x'.repeat(20000)
  await driver.tool(session, 1, 'write', { path: '大文件.md', content: big })
  driver.assistantText(session, 1, 99, '初版'); driver.finishTurn(session, 1, 'completed')
  // Turn 2: pushback correction creates the penalty reminder policy.
  driver.startTurn(session, 2, '不对，字段漏了，重做')
  await driver.tool(session, 2, 'read', { path: FIELDS }); await driver.tool(session, 2, 'write', { path: '月报.md', content: big })
  driver.assistantText(session, 2, 99, '已按字段表修正'); driver.finishTurn(session, 2, 'completed')
  assert.equal(runtime.engine.state.penalties.length, 1)
  await runtime.persistence.flush(clock.t)
  const writesAfterFirst = runtime.persistence.snapshotWrites
  // RV-09 dirty check: idle sweeps do not rewrite the snapshot.
  await runtime.onSweep(); await runtime.onSweep(); await runtime.onSweep()
  assert.equal(runtime.persistence.snapshotWrites, writesAfterFirst, 'idle sweeps skip full snapshot rewrite')
  assert.ok(runtime.persistence.skippedSnapshots >= 3)
  // RV-09 payload bounds: raw keeps full content; derived snapshot bounds arguments/value.
  const rawDir = path.join(dir, 'raw')
  const rawAttempts = fs.readdirSync(rawDir).filter(f => f.startsWith('tool-attempts-')).map(f => fs.readFileSync(path.join(rawDir, f), 'utf8')).join('\n')
  assert.ok(rawAttempts.includes(big), 'raw tool-attempts keep the full payload')
  const snapText = fs.readFileSync(path.join(dir, 'state', 'snapshot.json'), 'utf8')
  const snap = JSON.parse(snapText)
  assert.ok(snapText.length < rawAttempts.length, 'snapshot is bounded and smaller than the full raw logs')
  const bigArg = snap.attempts.map(a => a.argumentsRaw?.content).find(v => typeof v === 'string' && v.includes('truncated'))
  assert.ok(bigArg && bigArg.length < 700, 'snapshot arguments are bounded with a truncation marker')
  // RV-09 raw queue is bounded when disk writes keep failing.
  const beforeQ = runtime.persistence.rawQueue.length
  runtime.persistence.rawQueue = new Array(20005).fill({ file: 'dummy.jsonl', line: '' })
  runtime.persistence._boundRawQueue()
  assert.equal(runtime.persistence.rawQueue.length, 20000)
  assert.ok(runtime.persistence.rawDropped >= 5)
  runtime.persistence.rawQueue.splice(0) // do not write dummy items
  assert.equal(beforeQ, 0)

  // RV-01: a NEW turn is assembled before its session events commit. agent/pre-step records the preview;
  // the dynamic context renders a provisional receipt; then events commit, adopt and confirm it.
  const newTurn = 3
  await ctx._emit('agent/pre-step', { agent: { id: session.id }, messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: TASK }] }], turn: newTurn, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(runtime.engine.currentEpisode(session.id), null)
  const firstText = ctx._contexts[0].text({ session, scope: { id: session.id } })
  assert.match(firstText, /^【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(firstText, /添加记忆级/)
  const provisional = runtime.engine.state.deliveries.find(d => d.provisional === true)
  assert.ok(provisional && provisional.episodeId === null)
  driver.emit(session, 'turn/start', { turn: newTurn })
  driver.emit(session, 'step/start', { turn: newTurn, step: 1 })
  driver.emit(session, 'user/message', { role: 'user', content: [{ type: 'text', text: TASK }], source: { kind: 'user' } })
  const realEp = runtime.engine.currentEpisode(session.id)
  assert.ok(realEp)
  assert.equal(provisional.episodeId, realEp.id, 'provisional delivery adopted by committed episode')
  driver.runtimeContext(session, `<system-reminder>\n${firstText}\n</system-reminder>`)
  assert.equal(provisional.status, 'delivered')
  assert.equal(provisional.deliveredSeq < 999999, true)
  await driver.tool(session, newTurn, 'write', { path: '月报.md', content: '按提醒先核对后写入' })
  driver.assistantText(session, newTurn, 99, '完成'); driver.finishTurn(session, newTurn, 'completed')
  // RV-10: dispose returns a promise that flushes; a successor on the same dataDir waits for it.
  const beforeDisposeRev = runtime.engine.state.rev
  const disposing = runtime.dispose()
  assert.equal(typeof disposing.then, 'function')
  const ctx2 = createFakeCtx()
  const runtime2 = applyRuntime(ctx2, { dataDir: dir, sweepMs: 600000, evalDebounceMs: 60000, persistDebounceMs: 60000 }, { now: () => clock.t + 5000 })
  await disposing
  await runtime2.ready
  const snapAfter = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'snapshot.json'), 'utf8'))
  assert.ok(Array.isArray(snapAfter.deliveries) && snapAfter.rawCursor.eventCount === runtime.engine.state.rawCursor.eventCount)
  assert.equal(snapAfter.conversations.length, 1)
  assert.ok(beforeDisposeRev > 0)
  assert.equal(runtime2.engine.state.conversations.length, 1)
  ctx2._unload()
})
