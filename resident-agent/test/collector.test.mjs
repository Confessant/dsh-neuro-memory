import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { Collector } from '../src/collector.mjs'
import { newState } from '../src/engine.mjs'
import { makeWorld, baseSnapshot, makeClock, penalty, experience, policy, evolution, pushback } from './helpers/world.mjs'

function setup(world) {
  const clock = makeClock()
  const journal = []
  const diags = []
  const collector = new Collector({
    cfg: world.cfg,
    journal: (type, payload) => journal.push({ type, ...payload }),
    diag: (level, code, message) => diags.push({ level, code, message }),
    now: clock.now,
  })
  return { clock, journal, diags, collector, state: newState(clock.t) }
}

const rawFileName = 'session-events-2026-12-20.jsonl'
const userEvent = (seq, text, sessionId = 'sess-a') => ({ kind: 'session-event', sessionId, seq, time: 1000 + seq, type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind: 'user' } } })
const turnEnd = (seq, reasonKind, sessionId = 'sess-a') => ({ kind: 'session-event', sessionId, seq, time: 1000 + seq, type: 'turn/end', data: { turn: 9, reason: { kind: reasonKind } } })

test('collector: baseline ingests nothing and sets cursors; later collects only report deltas once', async () => {
  const world = makeWorld()
  try {
    world.writeSnapshot(baseSnapshot())
    world.appendRaw(rawFileName, [userEvent(99, 'OLD history that must never be replayed')])
    world.appendEvolution([evolution('evo_old')])
    const { collector, state, journal } = setup(world)

    const first = await collector.collect(state)
    assert.equal(first.info.baseline, true)
    assert.equal(first.changes.length, 0)
    assert.equal(state.cursor.rawSeenSeq['sess-a'], 100)
    const rawSize = fs.statSync(path.join(world.rawDir, rawFileName)).size
    assert.equal(state.cursor.raw[rawFileName].offset, rawSize)
    assert.equal(state.cursor.evolution.offset, fs.statSync(world.evolution).size)
    assert.ok(journal.some(j => j.type === 'baseline_initialized'))

    const snap2 = baseSnapshot({
      rev: 2,
      penalties: [penalty('pen_1', { updatedAt: 5500 })],
      experiences: [experience('exp_1')],
      policies: [policy('pol_1')],
      pushbacks: [pushback('pb_1')],
      evolutions: [evolution('evo_1')],
      conversations: [...baseSnapshot().conversations, { id: 'conv-b', title: '第二个会话', origin: 'user', lastEventAt: 3000, taskAmount: 1 }],
    })
    world.writeSnapshot(snap2)
    world.appendRaw(rawFileName, [
      userEvent(102, '请重新核对这个表格'),
      { kind: 'session-event', sessionId: 'sess-a', seq: 103, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'huge hidden thought' }] } } },
      turnEnd(104, 'aborted'),
    ])
    world.appendEvolution([evolution('evo_1'), evolution('evo_2', { kind: 'promote', reason: '升级为限制级' })])

    const second = await collector.collect(state)
    const kinds = second.changes.map(c => c.kind)
    for (const kind of ['new_penalty', 'new_experience', 'new_policy', 'new_pushback', 'new_conversation', 'raw_user_message', 'raw_turn_abnormal']) {
      assert.ok(kinds.includes(kind), `expected ${kind} in ${kinds.join(',')}`)
    }
    // evo_1 came from the snapshot; the same id in evolution.jsonl must not duplicate. evo_2 is new.
    assert.equal(kinds.filter(k => k === 'new_evolution').length, 2)
    const rawUser = second.changes.find(c => c.kind === 'raw_user_message')
    assert.equal(rawUser.detail.text, '请重新核对这个表格')
    assert.equal(rawUser.detail.seq, 102)
    assert.ok(!JSON.stringify(second.changes).includes('OLD history'), 'old raw history must not be replayed')
    assert.equal(second.changes.find(c => c.kind === 'new_penalty').detail.id, 'pen_1')
    assert.equal(state.cursor.rawSeenSeq['sess-a'], 104)
    assert.equal(second.metrics.completedEpisodes, 4)
    assert.equal(second.metrics.penalties, 1)
    assert.equal(second.metrics.pushbacks, 1)

    const third = await collector.collect(state)
    assert.equal(third.changes.length, 0, 'same snapshot/raw/evolution must not produce duplicate changes')
  } finally { world.cleanup() }
})

test('collector: partial raw lines wait for newline, rewrites/truncation reset without duplicate events', async () => {
  const world = makeWorld()
  try {
    world.writeSnapshot(baseSnapshot())
    const rawFile = path.join(world.rawDir, rawFileName)
    const { collector, state, journal } = setup(world)
    await collector.collect(state)
    assert.equal((await collector.collect(state)).changes.length, 0)
    assert.ok(journal.some(j => j.type === 'baseline_initialized'))

    // A line without its terminating newline is not complete: hold the cursor before it.
    fs.appendFileSync(rawFile, JSON.stringify(userEvent(106, '半行未完成')))
    const partial = await collector.collect(state)
    assert.equal(partial.changes.length, 0)
    // Now finish that line and append a complete next event.
    fs.appendFileSync(rawFile, '\n' + JSON.stringify(userEvent(107, '完整的新消息')) + '\n')
    const after = await collector.collect(state)
    assert.deepEqual(after.changes.map(c => [c.kind, c.detail.seq]), [['raw_user_message', 106], ['raw_user_message', 107]])

    // Rewrite the file from scratch (short prefix changed) with one old event and one new one.
    fs.writeFileSync(rawFile, [userEvent(107, '完整的新消息'), userEvent(108, '重写后的新消息')].map(e => JSON.stringify(e)).join('\n') + '\n')
    const rewritten = await collector.collect(state)
    assert.ok(journal.some(j => j.type === 'raw_file_reset'))
    assert.deepEqual(rewritten.changes.map(c => [c.kind, c.detail.seq]), [['raw_user_message', 108]])
  } finally { world.cleanup() }
})

test('collector: corrupt/missing snapshot is tolerated, state keeps old cursor, and recovery only reports new items', async () => {
  const world = makeWorld()
  try {
    const snap = baseSnapshot({ penalties: [penalty('pen_1')] })
    world.writeSnapshot(snap)
    const { collector, state, diags, clock } = setup(world)
    await collector.collect(state)
    const revBefore = state.cursor.snapshotRev

    fs.writeFileSync(world.snapshot, '{ this is not valid json', 'utf8')
    const corrupt = await collector.collect(state)
    assert.equal(corrupt.info.snapshotOk, false)
    assert.equal(corrupt.changes.length, 0)
    assert.equal(state.cursor.snapshotRev, revBefore)
    assert.ok(diags.some(d => d.code === 'snapshot_corrupt'))

    // DSH closed / state dir removed: keep beating without throwing.
    fs.rmSync(world.snapshot)
    const missing = await collector.collect(state)
    assert.equal(missing.info.snapshotOk, false)
    assert.ok(diags.some(d => d.code === 'snapshot_missing'))

    // Recovery: pen_1 still exists, pen_2 is new → only pen_2 is reported.
    world.writeSnapshot(baseSnapshot({ rev: 5, penalties: [penalty('pen_1'), penalty('pen_2', { updatedAt: 6000 })] }))
    const recovered = await collector.collect(state)
    assert.equal(recovered.info.snapshotOk, true)
    assert.deepEqual(recovered.changes.map(c => [c.kind, c.detail.id]), [['new_penalty', 'pen_2']])
    assert.equal(state.cursor.snapshotRev, 5)

    // Snapshot rebuilt with a lower rev: no flood; only a genuinely new experience is reported.
    world.writeSnapshot(baseSnapshot({ rev: 1, penalties: [penalty('pen_1'), penalty('pen_2', { updatedAt: 6000 })], experiences: [experience('exp_new')] }))
    clock.advance(1000)
    const rebuilt = await collector.collect(state)
    assert.deepEqual(rebuilt.changes.map(c => [c.kind, c.detail.id]), [['new_experience', 'exp_new']])
  } finally { world.cleanup() }
})
