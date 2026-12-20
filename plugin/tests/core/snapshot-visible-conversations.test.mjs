// Live regression: DSH creates unnamed session shells before a real task starts. The console is a
// list of real conversations, not a list of every reserved session id. Raw events stay recorded,
// but the projection must not render zero-task "未命名会话" rows.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreHarness } from '../support/neuro-harness.mjs'

test('empty unnamed session shells are recorded but hidden from console rows and count', () => {
  const h = createCoreHarness()
  // Non-task session metadata/placeholder events create internal conversations but no episode.
  h.event('5b2a8e1e-0001', 'agent/inbox/spliced', { reason: 'placeholder' })
  h.event('5b2a8e1e-0002', 'session/meta', { title: '未命名会话' })
  assert.equal(h.state.conversations.length, 2, 'raw/projection still knows the sessions')
  assert.equal(h.state.episodes.length, 0)
  const snap = h.engine.snapshot(h.now())
  assert.deepEqual(snap.rows, [])
  assert.equal(snap.status.conversationCount, 0)
  assert.equal(snap.status.eventCount, 2, 'the raw event count is not falsified')
})

test('only conversations with a real task are visible; empty shells never appear beside them', () => {
  const h = createCoreHarness()
  h.event('5b2a8e1e-0003', 'session/meta', {})
  h.cleanTurn('real-session', 1, '核对字段并生成月报，3 份', [
    { name: 'read', args: { path: '字段表.md' } },
    { name: 'write', args: { path: '月报.md', content: '完成' } },
  ])
  h.event('5b2a8e1e-0004', 'agent/inbox/spliced', {})
  h.event('5b2a8e1e-0005', 'session/meta', { title: '未命名会话' })
  assert.equal(h.state.conversations.length, 4)
  const snap = h.engine.snapshot(h.now())
  assert.equal(snap.rows.length, 1)
  assert.equal(snap.rows[0].conversationId, 'real-session')
  assert.equal(snap.rows[0].taskAmount, 1)
  assert.equal(snap.status.conversationCount, 1)
  assert.ok(snap.rows.every(r => r.title !== '未命名会话' || r.taskAmount > 0))
  assert.ok(snap.rows.every(r => r.taskAmount > 0))
})

test('a real in-progress task is visible immediately after its first real user message', () => {
  const h = createCoreHarness()
  h.startTurn('active-session', 1)
  h.user('active-session', '读一下配置并告诉我当前状态')
  const snap = h.engine.snapshot(h.now())
  assert.equal(snap.rows.length, 1)
  assert.equal(snap.rows[0].conversationId, 'active-session')
  assert.equal(snap.rows[0].taskAmount, 1)
  assert.equal(snap.rows[0].running, true)
  assert.equal(snap.status.conversationCount, 1)
})

test('system-only injected messages do not turn an empty shell into a visible conversation', () => {
  const h = createCoreHarness()
  h.startTurn('injection-only', 1)
  h.inject('injection-only', '<system-reminder>context only</system-reminder>', 'runtime-context')
  assert.equal(h.state.conversations.length, 1)
  assert.equal(h.state.episodes.length, 0)
  const snap = h.engine.snapshot(h.now())
  assert.deepEqual(snap.rows, [])
  assert.equal(snap.status.conversationCount, 0)
})
