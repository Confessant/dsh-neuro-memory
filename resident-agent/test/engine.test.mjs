import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ResidentEngine } from '../src/engine.mjs'
import { FakeRunner, makeWorld, makeClock, baseSnapshot, penalty, experience, pushback, reflection, validPlaybook } from './helpers/world.mjs'

function readJournal(world) {
  if (!fs.existsSync(world.paths.journal)) return []
  return fs.readFileSync(world.paths.journal, 'utf8').split('\n').filter(l => l.trim()).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}
function makeEngine(world, clock, handler) {
  const runner = new FakeRunner(handler)
  const engine = new ResidentEngine({ cfg: world.cfg, runner, now: clock.now })
  engine.init()
  return { engine, runner }
}
const update = (reason, title) => ({ playbookUpdate: { reason, content: validPlaybook(title) } })

test('engine: idle cycles make no model call; one delta triggers one call; rewrite becomes active and the next prompt reads the new version', async () => {
  const world = makeWorld()
  try {
    const clock = makeClock()
    world.writeSnapshot(baseSnapshot())
    const responses = [
      reflection({ summary: '首次真实复盘', ...update('新增惩罚点，补充前置条件复核', '常驻 Agent 工作手册（v2）') }),
      reflection({ summary: '第二轮复盘', ...update('想再次改写，但实验尚未评估', '常驻 Agent 工作手册（v3）') }),
    ]
    const { engine, runner } = makeEngine(world, clock, () => ({ ok: true, text: responses.shift() ?? reflection() }))

    const idle = await engine.tick()
    assert.equal(idle.trigger, 'idle')
    assert.equal(runner.calls.length, 0, 'first cycle is baseline only; no model call')
    assert.equal(engine.store.getActive().pointer.version, 'v0001')
    assert.ok(readJournal(world).some(j => j.type === 'baseline_initialized'))

    world.writeSnapshot(baseSnapshot({ rev: 2, penalties: [penalty('pen_1', { updatedAt: 5100 })] }))
    clock.advance(1000)
    const first = await engine.tick()
    assert.equal(first.trigger, 'new_events')
    assert.equal(first.changes, 1)
    assert.equal(runner.calls.length, 1)
    assert.match(runner.calls[0].prompt, /new_penalty/)
    assert.match(runner.calls[0].prompt, /pen_1/)
    assert.match(runner.calls[0].prompt, /v0001/)
    assert.match(runner.calls[0].prompt, /常驻 Agent 工作手册/) // seed content
    assert.equal(first.thought.mode, 'model_ok')
    const active2 = engine.store.getActive()
    assert.equal(active2.pointer.version, 'v0002')
    assert.equal(active2.pointer.source, 'model')
    assert.match(active2.content, /v2/)
    const applied = readJournal(world).find(j => j.type === 'playbook_applied')
    assert.equal(applied.from, 'v0001'); assert.equal(applied.to, 'v0002')
    assert.equal(applied.oldHash.length, 64); assert.equal(applied.newHash, active2.meta.sha256)
    assert.match(applied.reason, /前置条件/)
    const exp = engine.state.playbook.experiment
    assert.equal(exp.status, 'pending'); assert.equal(exp.baselineVersion, 'v0001'); assert.equal(exp.candidateVersion, 'v0002')
    assert.equal(engine.state.pending.length, 0)
    assert.equal(engine.state.model.sessionId, 'session-fake-fixed')

    // No new events → no model call, even though cycles keep happening.
    clock.advance(1000)
    const stillIdle = await engine.tick()
    assert.equal(stillIdle.changes, 0); assert.equal(stillIdle.trigger, 'idle'); assert.equal(runner.calls.length, 1)

    // A new experience arrives. The next prompt must carry the newly active handbook, not the seed.
    world.writeSnapshot(baseSnapshot({ rev: 3, penalties: [penalty('pen_1', { updatedAt: 5100 })], experiences: [experience('exp_1', { updatedAt: 7100 })] }))
    clock.advance(1000)
    const second = await engine.tick()
    assert.equal(runner.calls.length, 2)
    assert.match(runner.calls[1].prompt, /常驻 Agent 工作手册（v2）/)
    assert.match(runner.calls[1].prompt, new RegExp(active2.meta.sha256))
    assert.equal(second.thought.mode, 'model_ok')
    assert.equal(second.thought.applied.outcome, 'deferred', 'a second rewrite must wait while the first is still being evaluated')
    const deferred = readJournal(world).find(j => j.type === 'playbook_update_deferred')
    assert.equal(deferred.reason, 'experiment_pending')
    assert.equal(engine.store.getActive().pointer.version, 'v0002')
    assert.ok(!engine.store.listVersionNumbers().includes(3), 'deferred proposal must not create v0003')

    // Restart: a new process with the same data directory reloads state and must not re-call the model.
    clock.advance(1000)
    const runner2 = new FakeRunner(() => ({ ok: true, text: reflection() }))
    const engine2 = new ResidentEngine({ cfg: world.cfg, runner: runner2, now: clock.now })
    engine2.init()
    assert.equal(engine2.state.cycle, engine.state.cycle)
    assert.equal(engine2.state.model.sessionId, 'session-fake-fixed')
    assert.equal(engine2.store.getActive().pointer.version, 'v0002')
    const afterRestart = await engine2.tick()
    assert.equal(afterRestart.trigger, 'idle')
    assert.equal(runner2.calls.length, 0, 'state restore must not replay already-consumed events')
    assert.equal(engine2.state.pending.length, 0)
  } finally { world.cleanup() }
})

test('engine: transport timeout is retried, then a valid reflection succeeds and clears the breaker', async () => {
  const world = makeWorld({ model: { maxRetries: 1, retryDelayMs: 1, maxBatchAttempts: 2, failureBackoffMs: 10 } })
  try {
    const clock = makeClock()
    world.writeSnapshot(baseSnapshot())
    const { engine, runner } = makeEngine(world, clock, ({ index }) => {
      if (index === 0) return { ok: false, error: { code: 'timeout', message: 'simulated timeout' }, timedOut: true, elapsedMs: 2000 }
      return { ok: true, text: reflection({ summary: '超时重试后的成功复盘' }) }
    })
    await engine.tick()
    world.writeSnapshot(baseSnapshot({ rev: 2, penalties: [penalty('pen_1')] }))
    clock.advance(1000)
    const out = await engine.tick()
    assert.equal(runner.calls.length, 2, 'one transient timeout + one retry')
    assert.equal(out.thought.mode, 'model_ok')
    assert.equal(engine.state.pending.length, 0)
    assert.equal(engine.state.model.breaker.consecutiveFailures, 0)
    assert.equal(engine.state.batch.attempts, 0)
    const types = readJournal(world).map(j => j.type)
    assert.ok(types.includes('model_call_failed')); assert.ok(types.includes('model_call_finished')); assert.ok(types.includes('reflection'))
    assert.equal(engine.state.status, 'idle')
  } finally { world.cleanup() }
})

test('engine: invalid model output falls back to an honest rule-only digest after max attempts and never changes the playbook', async () => {
  const world = makeWorld({ model: { maxRetries: 0, maxBatchAttempts: 2, failureBackoffMs: 10, maxFailureBackoffMs: 40 } })
  try {
    const clock = makeClock()
    world.writeSnapshot(baseSnapshot())
    const { engine, runner } = makeEngine(world, clock, () => ({ ok: true, text: '这不是 JSON，也不是复盘。' }))
    await engine.tick()
    world.writeSnapshot(baseSnapshot({ rev: 2, experiences: [experience('exp_1')] }))
    clock.advance(1000)
    const first = await engine.tick()
    assert.equal(first.thought.mode, 'failed')
    assert.equal(engine.state.batch.attempts, 1)
    assert.equal(engine.state.pending.length, 1, 'pending events stay queued for a retry')
    assert.equal(engine.state.status, 'degraded_model_backoff')
    assert.equal(engine.store.getActive().pointer.version, 'v0001')

    clock.advance(50) // pass the 10ms failure backoff
    const second = await engine.tick()
    assert.equal(second.thought.mode, 'failed')
    assert.equal(runner.calls.length, 2)
    assert.equal(engine.state.batch.attempts, 0)
    assert.equal(engine.state.pending.length, 0, 'after exhausting attempts the batch is consumed by the rule digest')
    assert.equal(engine.state.status, 'degraded_rule_only')
    assert.equal(engine.state.stats.ruleDigests, 1)
    assert.equal(engine.state.stats.invalidOutputs, 2)
    assert.equal(engine.store.getActive().pointer.version, 'v0001')
    assert.equal(engine.state.playbook.experiment, null)
    const digest = readJournal(world).find(j => j.type === 'rule_digest')
    assert.equal(digest.mode, 'rule_only')
    assert.match(digest.note, /不冒充模型思考/)
    assert.equal(digest.eventCount, 1)
    assert.ok(!readJournal(world).some(j => j.type === 'reflection' && j.mode === 'model'))
    assert.ok(!readJournal(world).some(j => j.type === 'playbook_applied'))

    clock.advance(60_000)
    const idle = await engine.tick()
    assert.equal(idle.trigger, 'idle')
    assert.equal(runner.calls.length, 2, 'no pending events and no wake point → no extra model call')
  } finally { world.cleanup() }
})

test('engine: hourly call budget blocks spending, keeps events pending, and resumes after the window', async () => {
  const world = makeWorld({ model: { maxCallsPerHour: 1, maxCallsPerDay: 100, minIntervalMs: 0, maxRetries: 0 } })
  try {
    const clock = makeClock()
    world.writeSnapshot(baseSnapshot())
    const { engine, runner } = makeEngine(world, clock, () => ({ ok: true, text: reflection() }))
    await engine.tick()
    world.writeSnapshot(baseSnapshot({ rev: 2, penalties: [penalty('pen_1')] }))
    clock.advance(1000)
    await engine.tick()
    assert.equal(runner.calls.length, 1)

    world.writeSnapshot(baseSnapshot({ rev: 3, penalties: [penalty('pen_1')], experiences: [experience('exp_1')] }))
    clock.advance(1000)
    const blocked = await engine.tick()
    assert.equal(blocked.thought.mode, 'skipped')
    assert.equal(blocked.thought.reason, 'hourly_budget')
    assert.equal(runner.calls.length, 1, 'budget exhausted → must not call the model')
    assert.equal(engine.state.pending.length, 1, 'blocked events stay pending for later')
    assert.equal(engine.state.status, 'degraded_rate_limited')
    assert.ok(readJournal(world).some(j => j.type === 'model_skipped' && j.reason === 'hourly_budget'))

    clock.advance(3600001)
    const resumed = await engine.tick()
    assert.equal(resumed.thought.mode, 'model_ok')
    assert.equal(runner.calls.length, 2)
    assert.equal(engine.state.pending.length, 0)
    assert.equal(engine.state.status, 'idle')
  } finally { world.cleanup() }
})

test('engine: an activated rewrite is rolled back when later observed metrics worsen, kept when they do not', async () => {
  const world = makeWorld({ playbook: { evaluateAfterCycles: 1, minNewEpisodes: 2, maxWaitMs: 100000000, rateTolerance: 0 } })
  try {
    const clock = makeClock()
    const snap = baseSnapshot({ penalties: [penalty('pen_base')] })
    world.writeSnapshot(snap)
    const responses = [
      reflection({ summary: 'apply v2', ...update('补充前置条件复核', '常驻 Agent 工作手册（v2）') }),
      reflection({ summary: 'rollback 后的普通复盘' }),
      reflection({ summary: 'apply v3', ...update('增加恢复力规则', '常驻 Agent 工作手册（v3）') }),
    ]
    const { engine, runner } = makeEngine(world, clock, ({ index }) => ({ ok: true, text: responses[index] ?? reflection() }))
    await engine.tick()

    // A new experience triggers the first model cycle, which rewrites the handbook to v2.
    snap.experiences = [experience('exp_1', { updatedAt: 7100 })]; snap.rev = 2
    world.writeSnapshot(snap)
    clock.advance(1000)
    await engine.tick()
    assert.equal(engine.store.getActive().pointer.version, 'v0002')
    const firstExp = engine.state.playbook.experiment
    assert.equal(firstExp.status, 'pending')
    assert.equal(firstExp.baselineMetrics.completedEpisodes, 4)
    assert.equal(firstExp.baselineMetrics.penalties, 1)
    assert.equal(firstExp.baselineMetrics.pushbacks, 0)

    // Candidate window: two completed episodes arrive, but also two pushbacks + a new penalty → worse rate.
    const extraEpisodes = [5, 6].map(n => ({ id: `ep_${n}`, conversationId: 'conv-a', status: 'completed', turn: n }))
    snap.episodes = [...snap.episodes, ...extraEpisodes]
    snap.pushbacks = [pushback('pb_1'), pushback('pb_2', { episodeId: 'ep_2' })]
    snap.penalties = [...snap.penalties, penalty('pen_2', { updatedAt: 8100 })]
    snap.rev = 3
    world.writeSnapshot(snap)
    clock.advance(1000)
    const worsened = await engine.tick()
    assert.equal(worsened.evaluation.status, 'rolled_back')
    assert.equal(worsened.evaluation.worsened, true)
    assert.equal(worsened.evaluation.newEpisodes, 2)
    assert.ok(worsened.evaluation.current.rate > worsened.evaluation.baseline.rate)
    assert.equal(engine.store.getActive().pointer.version, 'v0001', 'active pointer returns to the experiment baseline')
    assert.equal(engine.state.playbook.experiment, null)
    assert.equal(engine.state.playbook.lastGoodVersion, 'v0001')
    assert.equal(engine.state.stats.rollbacks, 1)
    const rb = readJournal(world).find(j => j.type === 'evaluation_rollback')
    assert.equal(rb.from, 'v0002'); assert.equal(rb.to, 'v0001'); assert.equal(rb.reason, 'observed metrics worsened')
    // The reflection in the same tick already saw the rolled-back handbook.
    assert.equal(runner.calls.length, 2)
    assert.match(runner.calls[1].prompt, /v0001/)
    assert.doesNotMatch(runner.calls[1].prompt, /常驻 Agent 工作手册（v2）/)
    const v2meta = engine.store.readMeta('v0002')
    assert.ok(fs.existsSync(path.join(world.paths.playbookDir, 'versions', 'v0002.md')), 'rollback keeps the candidate snapshot for audit')
    assert.equal(v2meta.sha256, firstExp.candidateHash)

    // Second experiment: v3 is activated from the current (post-rollback) metrics, then only completed episodes
    // arrive → the adverse rate improves, so the rewrite is kept.
    snap.experiences = [experience('exp_1', { updatedAt: 7100 }), experience('exp_2', { updatedAt: 9100 })]
    snap.rev = 4
    world.writeSnapshot(snap)
    clock.advance(1000)
    const applied3 = await engine.tick()
    assert.equal(applied3.evaluation, null)
    assert.equal(runner.calls.length, 3)
    assert.equal(engine.store.getActive().pointer.version, 'v0003')
    const exp3 = engine.state.playbook.experiment
    assert.equal(exp3.status, 'pending'); assert.equal(exp3.baselineMetrics.completedEpisodes, 6)
    assert.equal(exp3.baselineMetrics.pushbacks, 2); assert.equal(exp3.baselineMetrics.penalties, 2)

    snap.episodes = [...snap.episodes, ...[7, 8].map(n => ({ id: `ep_${n}`, conversationId: 'conv-a', status: 'completed', turn: n }))]
    snap.rev = 5
    world.writeSnapshot(snap)
    clock.advance(1000)
    const kept = await engine.tick()
    assert.equal(kept.evaluation.status, 'kept')
    assert.equal(kept.evaluation.worsened, false)
    assert.equal(engine.store.getActive().pointer.version, 'v0003')
    assert.equal(engine.state.playbook.experiment, null)
    assert.equal(engine.state.playbook.lastGoodVersion, 'v0003')
    assert.ok(readJournal(world).some(j => j.type === 'evaluation_keep' && j.version === 'v0003'))
    assert.equal(engine.state.playbook.history.length, 2)
    assert.deepEqual(engine.state.playbook.history.map(h => h.status), ['rolled_back', 'kept'])
    assert.equal(runner.calls.length, 3, 'evaluation-only ticks with no pending events do not spend model tokens')
  } finally { world.cleanup() }
})

test('engine: tampered active handbook is detected on the next cycle and rolled back to a hash-valid older snapshot', async () => {
  const world = makeWorld()
  try {
    const clock = makeClock()
    world.writeSnapshot(baseSnapshot())
    const { engine, runner } = makeEngine(world, clock, () => ({ ok: true, text: reflection({ ...update('首次改写', '常驻 Agent 工作手册（v2）') }) }))
    await engine.tick()
    world.writeSnapshot(baseSnapshot({ rev: 2, penalties: [penalty('pen_1')] }))
    clock.advance(1000)
    await engine.tick()
    assert.equal(engine.store.getActive().pointer.version, 'v0002')

    // Simulate an invalid rewrite / manual corruption of the active snapshot on disk.
    fs.appendFileSync(path.join(world.paths.playbookDir, 'versions', 'v0002.md'), '\n<script>evil()</script>\n')
    clock.advance(1000)
    const out = await engine.tick()
    assert.equal(out.trigger, 'idle')
    assert.equal(runner.calls.length, 1)
    const active = engine.store.getActive()
    assert.equal(active.pointer.version, 'v0001', 'integrity recovery must restore the previous valid snapshot')
    assert.equal(engine.state.playbook.lastGoodVersion, 'v0001')
    assert.equal(engine.state.playbook.experiment, null)
    const recovered = readJournal(world).find(j => j.type === 'playbook_integrity_recovered')
    assert.equal(recovered.fallbackVersion, 'v0001'); assert.match(recovered.error, /hash_mismatch|invalid/)
    assert.ok(engine.state.diagnostics.some(d => d.code === 'playbook_integrity_failed'))
    assert.ok(fs.existsSync(path.join(world.paths.playbookDir, 'versions', 'v0003.md')) === false)
  } finally { world.cleanup() }
})

test('engine: corrupt state.json is recovered from the mirrored backup without replaying events or calling the model twice', async () => {
  const world = makeWorld()
  try {
    const clock = makeClock()
    world.writeSnapshot(baseSnapshot())
    const { engine, runner } = makeEngine(world, clock, () => ({ ok: true, text: reflection() }))
    await engine.tick()
    world.writeSnapshot(baseSnapshot({ rev: 2, penalties: [penalty('pen_1')] }))
    clock.advance(1000)
    await engine.tick()
    assert.equal(runner.calls.length, 1)
    const goodState = JSON.parse(fs.readFileSync(world.paths.state, 'utf8'))
    assert.deepEqual(JSON.parse(fs.readFileSync(world.paths.stateBak, 'utf8')), goodState, 'backup mirrors the latest committed state')

    // Kill power mid-write: primary is torn, mirror is intact.
    fs.writeFileSync(world.paths.state, '{"schema":1,"pending":[{"broken', 'utf8')
    const runner2 = new FakeRunner(() => ({ ok: true, text: reflection() }))
    const engine2 = new ResidentEngine({ cfg: world.cfg, runner: runner2, now: clock.now })
    engine2.init()
    assert.equal(engine2.state.cycle, engine.state.cycle)
    assert.equal(engine2.state.pending.length, 0)
    assert.equal(engine2.state.cursor.baselineAt, goodState.cursor.baselineAt)
    assert.ok(engine2.state.seen.penalties.pen_1, 'seen ledger restored so the penalty is not replayed')
    assert.ok(readJournal(world).some(j => j.type === 'state_recovered_from_backup'))
    clock.advance(1000)
    const after = await engine2.tick()
    assert.equal(after.trigger, 'idle')
    assert.equal(runner2.calls.length, 0)
    // Primary was repaired on the next save.
    assert.equal(JSON.parse(fs.readFileSync(world.paths.state, 'utf8')).schema, 1)
  } finally { world.cleanup() }
})

test('engine: manual wake triggers a model reflection even with zero new events; rollback command switches pointer and journals it', async () => {
  const world = makeWorld()
  try {
    const clock = makeClock()
    world.writeSnapshot(baseSnapshot())
    const responses = [
      reflection({ summary: '唤醒点自检：没有新事件，本轮不改手册。' }),
      reflection({ summary: '第二次唤醒：提出改写', ...update('将复核规则写入手册', '常驻 Agent 工作手册（v2）') }),
    ]
    const { engine, runner } = makeEngine(world, clock, ({ index }) => ({ ok: true, text: responses[index] }))
    await engine.tick()
    clock.advance(1000)
    const wake = await engine.tick({ wakeReason: 'manual smoke' })
    assert.equal(wake.trigger, 'manual_wake')
    assert.equal(runner.calls.length, 1)
    assert.match(runner.calls[0].prompt, /manual smoke/)
    assert.match(runner.calls[0].prompt, /本轮没有新增事件/)
    assert.equal(wake.thought.parsed.playbookUpdate, null)
    assert.equal(engine.store.getActive().pointer.version, 'v0001')

    clock.advance(1000)
    await engine.tick({ wakeReason: 'second' })
    assert.equal(engine.store.getActive().pointer.version, 'v0002')
    clock.advance(1000)
    const result = await engine.handleCommand({ id: 'cmd-test-1', type: 'rollback', reason: 'manual rollback test' })
    assert.equal(result.status, 'rolled_back')
    assert.equal(result.from, 'v0002'); assert.equal(result.to, 'v0001')
    assert.equal(engine.store.getActive().pointer.version, 'v0001')
    assert.equal(engine.state.playbook.experiment, null)
    assert.ok(readJournal(world).some(j => j.type === 'playbook_rollback' && j.source === 'manual' && j.to === 'v0001'))
    assert.ok(fs.existsSync(path.join(world.paths.commandResultsDir, 'cmd-test-1.json')))
    // No rollback target remains: already at the oldest valid version.
    const again = await engine.handleCommand({ id: 'cmd-test-2', type: 'rollback' })
    assert.equal(again.status, 'error')
  } finally { world.cleanup() }
})
