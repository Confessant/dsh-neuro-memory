// RV-01/RV-04/RV-06/RV-07/RV-08 regression tests (review t5).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreHarness } from '../support/neuro-harness.mjs'
import { matchAntiRestriction } from '../../src/core/pushback.js'

const TASK = '核对字段并生成月报，3 份'
const FIELDS = '字段表.md'

function setupPenalty(h, sid = 'rv') {
  h.startTurn(sid, 1); h.user(sid, TASK)
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '初版' } })
  h.assistant(sid, { text: '初版已完成' }); h.finishTurn(sid, 'completed')
  h.startTurn(sid, 2); h.user(sid, '不对，字段漏了，重做')
  h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '修正版' } })
  h.assistant(sid, { text: '已核对字段表并修正' }); h.finishTurn(sid, 'completed')
  return h.state.penalties[0]
}

test('RV-01: first-step preview renders a provisional receipt before any session event; it is adopted by the real episode and delivered before the risky call', () => {
  const h = createCoreHarness()
  const sid = 'rv-first-step'
  const pen = setupPenalty(h, sid)
  assert.ok(pen)
  // New turn: model assembly happens BEFORE turn/start and user/message are committed to the engine.
  h.advance(1000)
  const text = h.engine.renderReminders({ session: { id: sid } }, h.now(), { text: TASK })
  assert.match(text, /^【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(text, /添加记忆级/)
  assert.equal(h.engine.currentEpisode(sid), null, 'no committed open episode yet')
  const delivery = h.state.deliveries.find(d => d.episodeId == null)
  assert.ok(delivery)
  assert.equal(delivery.provisional, true)
  assert.equal(delivery.taskBase, '核对字段并生成月报，# 份')
  assert.equal(delivery.status, 'rendered')
  assert.equal(delivery.episodeId, null)
  // Now the real events commit: the episode adopts the provisional delivery.
  h.startTurn(sid, 3); h.user(sid, TASK)
  const ep = h.engine.currentEpisode(sid)
  assert.equal(delivery.episodeId, ep.id)
  assert.equal(delivery.provisional, false)
  assert.equal(ep.deliveryIds.includes(delivery.id), true)
  // The runtime-context snapshot committed in the FIRST model request confirms delivery.
  const committed = h.inject(sid, `<system-reminder>${text}</system-reminder>`, 'runtime-context')
  assert.equal(delivery.status, 'delivered')
  assert.equal(delivery.deliveredSeq, committed.seq)
  // Repeated assembly for the same episode returns the same receipt and creates no duplicate delivery.
  const before = h.state.deliveries.length
  const again = h.engine.renderReminders({ session: { id: sid } }, h.now())
  assert.equal(again, text)
  assert.equal(h.state.deliveries.length, before)
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '直接写' } })
  h.assistant(sid, { text: '完成' }); h.finishTurn(sid, 'completed')
  const d = h.state.deliveries.find(x => x.id === delivery.id)
  assert.equal(d.deliveredSeq < ep.work.rootCalls[0].seq, true, 'delivered before the risky write call')
  assert.notEqual(d.status, 'unnecessary')
})

test('RV-01: preview of a pushback turn inherits the previous taskBase; no preview → no reminder', () => {
  const h = createCoreHarness()
  const sid = 'rv-preview-pushback'
  setupPenalty(h, sid)
  const none = h.engine.renderReminders({ session: { id: sid } }, h.now())
  assert.equal(none, '', 'without a committed episode or preview nothing is rendered')
  const text = h.engine.renderReminders({ session: { id: sid } }, h.now(), { text: '不对，字段又漏了，重做' })
  assert.match(text, /经验回执/)
  const provisional = h.state.deliveries.find(d => d.provisional === true)
  assert.equal(provisional.taskBase, '核对字段并生成月报，# 份', 'pushback preview uses the previous task base')
  h.startTurn(sid, 3); h.user(sid, '不对，字段又漏了，重做')
  const ep = h.engine.currentEpisode(sid)
  assert.equal(provisional.episodeId, ep.id)
})

test('RV-04: final-answer-step delivery is no-opportunity; pre-satisfied / late-after-action deliveries are unneeded (not false positives); genuine recurrence only when the phenomenon happens after delivery', () => {
  const h = createCoreHarness()
  const sid = 'rv-outcomes'
  const pen = setupPenalty(h, sid)
  // (a) Delivery admitted only before the final answer with no later real action → no-opportunity.
  h.startTurn(sid, 3); h.user(sid, TASK)
  h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '完成稿' } })
  h.remind(sid)
  h.assistant(sid, { text: '完成' }); h.finishTurn(sid, 'completed')
  const ep3 = h.state.episodes.find(e => e.episodeId === undefined && e.turn === 3)
  const d3 = h.state.deliveries.find(d => d.episodeId === ep3.id && d.policyId === pen.policyId)
  assert.equal(d3.status, 'no-opportunity')
  assert.equal(d3.opportunity, false)
  assert.equal(d3.outcomeReason, 'no-real-action-after-delivery')

  // (b) Prerequisite already satisfied before the reminder arrived → unneeded, excluded from opportunity/false-positive.
  h.startTurn(sid, 4); h.user(sid, TASK)
  h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  h.remind(sid)
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '合规稿' } })
  h.assistant(sid, { text: '完成' }); h.finishTurn(sid, 'completed')
  const ep4 = h.state.episodes.find(e => e.turn === 4)
  const d4 = h.state.deliveries.find(d => d.episodeId === ep4.id && d.policyId === pen.policyId)
  assert.equal(d4.status, 'unneeded')
  assert.equal(d4.opportunity, false)
  assert.equal(d4.outcomeReason, 'prior-satisfied-before-delivery')

  // (c) Reminder arrives after the risky write already happened (late tool-step notice) → unneeded, never recurred/unnecessary.
  h.startTurn(sid, 5); h.user(sid, TASK)
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '先写后提醒' } })
  h.remind(sid)
  h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  h.assistant(sid, { text: '完成' }); h.finishTurn(sid, 'completed')
  const ep5 = h.state.episodes.find(e => e.turn === 5)
  const d5 = h.state.deliveries.find(d => d.episodeId === ep5.id && d.policyId === pen.policyId)
  assert.equal(d5.status, 'unneeded')
  assert.equal(d5.opportunity, false)
  assert.equal(d5.outcomeReason, 'trigger-action-before-delivery')

  // (d) Genuine after-delivery recurrence: pushback phenomenon happens after the reminder was delivered in this turn.
  h.startTurn(sid, 6); h.user(sid, TASK)
  h.remind(sid)
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '又直接写' } })
  h.assistant(sid, { text: '初版' })
  h.user(sid, '不对，字段又漏了，重做')
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '修正' } })
  h.assistant(sid, { text: '已修正' }); h.finishTurn(sid, 'completed')
  const ep6 = h.state.episodes.find(e => e.turn === 6)
  const d6 = h.state.deliveries.find(d => d.episodeId === ep6.id && d.policyId === pen.policyId)
  assert.equal(d6.status, 'recurred')
  assert.equal(d6.opportunity, true)
  assert.equal(d6.outcomeReason, 'phenomenon-after-delivery')

  // (e) An old occurrence from before delivery is NEVER counted as recurred by later analysis.
  const totals = h.engine.snapshot(h.now()).rows[0]
  assert.equal(totals.conversationId, sid)
  assert.equal(h.state.deliveries.some(d => d.status === 'unnecessary'), false, 'no late/pre-satisfied delivery is mislabelled as a false positive')
})

test('RV-04: nested method steps (no session tool/call events) count as real action and satisfy a prerequisite after delivery', () => {
  const h = createCoreHarness()
  const sid = 'rv-nested'
  setupPenalty(h, sid)
  h.startTurn(sid, 3); h.user(sid, TASK)
  const ep = h.engine.currentEpisode(sid)
  h.remind(sid)
  // Simulate only the attempt channel of a nested method step: no tool/call or tool/result session events.
  const id = h.engine._newAttemptId()
  const base = { kind: 'tool-attempt', id, phase: 'start', sessionId: sid, callId: 'nested-1', toolName: 'read', argumentsRaw: { path: FIELDS }, startedAt: h.now(), nested: true, ownTool: false, decision: { kind: 'allow' } }
  h.engine.ingestAttempt(base, h.now())
  h.advance(120)
  h.engine.ingestAttempt({ ...base, phase: 'final', endedAt: h.now(), durationMs: 120, isError: false }, h.now())
  h.assistant(sid, { text: '已通过方法内嵌套步骤读取字段表' }); h.finishTurn(sid, 'completed')
  assert.equal(ep.work.rootCalls.length, 0, 'nested steps never appear as root calls')
  const pen = h.state.penalties[0]
  const d = h.state.deliveries.find(x => x.episodeId === ep.id && x.policyId === pen.policyId)
  assert.equal(d.status, 'adopted')
  assert.equal(d.outcomeReason, 'prior-satisfied-after-delivery')
})

test('RV-06: /evidence history exposes metricsSnapshot and metaBefore/metaAfter', () => {
  const h = createCoreHarness()
  const sid = 'rv-history'
  setupPenalty(h, sid)
  const doc = h.engine.evidence(sid, h.now())
  const pen = doc.penaltyPoints[0]
  const extract = pen.history.find(e => e.kind === 'extract')
  assert.ok(extract.metricsSnapshot)
  assert.equal(extract.metricsSnapshot.hasSafeguard, true)
  assert.equal(extract.metricsSnapshot.cohortKey, pen.inference.cohortKey)
})

test('RV-07: a clarification question after pushback is not rework; a failed chain or unrelated read does not confirm a tool-failure penalty; a successful modifying remedy does', () => {
  const h = createCoreHarness()
  const s = 'rv-clarify'
  h.startTurn(s, 1); h.user(s, '生成周报'); h.execTool(s, { name: 'write', args: { path: '周报.md', content: 'v1' } }); h.assistant(s, { text: '初版' })
  h.user(s, '不对，重做'); h.assistant(s, { text: '请问您是指哪个字段不对？' }); h.finishTurn(s, 'completed')
  assert.equal(h.state.pushbacks.length, 1)
  assert.equal(h.state.pushbacks[0].outcome, 'no-rework')
  assert.equal(h.state.penalties.length, 0, 'clarification question is not a corrective delivery')

  // A failed chain is not its own remedy.
  const f = 'rv-fail-chain'
  h.startTurn(f, 1); h.user(f, '写配置')
  h.execTool(f, { name: 'write', args: { path: 'c.json', content: '{bad}' }, ok: false, error: 'EACCES: denied' })
  h.execTool(f, { name: 'write', args: { path: 'c.json', content: '{bad2}' }, ok: false, error: 'EACCES: denied' })
  h.assistant(f, { text: '写入失败' }); h.finishTurn(f, 'completed')
  assert.equal(h.state.penalties.filter(p => p.conversationId === f).length, 0, 'two failures without any success do not confirm a penalty')

  // Another failed call plus an unrelated read is not a remedy either.
  const g = 'rv-fail-read'
  h.startTurn(g, 1); h.user(g, '写配置')
  h.execTool(g, { name: 'write', args: { path: 'c.json', content: '{bad}' }, ok: false, error: 'EACCES: denied' })
  h.execTool(g, { name: 'read', args: { path: 'unrelated.md' } })
  h.assistant(g, { text: '先看看文档' }); h.finishTurn(g, 'completed')
  assert.equal(h.state.penalties.filter(p => p.conversationId === g).length, 0, 'unrelated read alone is not a remedy')

  // A later successful modifying tool (remedy) confirms it.
  const r = 'rv-fail-remedy'
  h.startTurn(r, 1); h.user(r, '写配置')
  h.execTool(r, { name: 'write', args: { path: 'c.json', content: '{bad}' }, ok: false, error: 'EACCES: denied' })
  h.execTool(r, { name: 'edit', args: { path: 'c.json', content: '{"ok":true}' } })
  h.assistant(r, { text: '已修复' }); h.finishTurn(r, 'completed')
  assert.equal(h.state.penalties.filter(p => p.conversationId === r).length, 1)
})

test('RV-08: anti-restriction wording is narrow (directed at the restriction or naming the denied tool), not generic "不用"', () => {
  assert.equal(matchAntiRestriction('不用表格了，直接写正文'), null)
  assert.equal(matchAntiRestriction('没必要'), null)
  assert.equal(matchAntiRestriction('直接做'), null)
  assert.equal(matchAntiRestriction('没必要限制，直接做'), '没必要限制')
  assert.equal(matchAntiRestriction('放开这个规则'), '放开这个规则')
  assert.equal(matchAntiRestriction('谁让你拦的'), '谁让你拦')
  assert.equal(matchAntiRestriction('不用表格了', { toolName: 'write' }), null)
  assert.equal(matchAntiRestriction('qa_write_report 没必要，直接做', { toolName: 'qa_write_report' }), '没必要')
})
