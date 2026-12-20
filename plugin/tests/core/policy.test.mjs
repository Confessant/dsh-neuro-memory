import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreHarness } from '../support/neuro-harness.mjs'
import { computeConversationMetrics } from '../../src/core/metrics.js'
import { betaCdf, betaTail, betaMean, betaSummary, betaQuantile } from '../../src/core/stats.js'
import { RESTRICT_CODE, RESTRICT_INFO_NAME, DAY_MS } from '../../src/core/constants.js'

const TASK = '核对字段并生成月报，3 份'
const FIELDS = '字段表.md'

function setupSafeguardPenalty(h, sid = 'sess-policy') {
  h.startTurn(sid, 1)
  h.user(sid, TASK)
  const first = h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '初版' } })
  h.assistant(sid, { text: '初版已完成' })
  h.finishTurn(sid, 'completed')
  h.startTurn(sid, 2)
  const pb = h.user(sid, '不对，字段漏了，重做')
  h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  const fixed = h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '修正版' } })
  const final = h.assistant(sid, { text: '已核对字段表并修正' })
  h.finishTurn(sid, 'completed')
  const pen = h.state.penalties[0]
  assert.ok(pen && pen.safeguard, 'fixture must produce a penalty with verifiable prior')
  return { pen, first, fixed, pb, final }
}

function runRecurrencePair(h, sid, baseTurn, corrTurn) {
  h.startTurn(sid, baseTurn)
  h.user(sid, TASK)
  h.remind(sid) // real model-step exposure before the risky call
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: `初版${baseTurn}` } })
  h.assistant(sid, { text: '初版已完成' })
  h.finishTurn(sid, 'completed')
  h.startTurn(sid, corrTurn)
  h.user(sid, '不对，字段又漏了，重做')
  h.advance(5000) // realistic rework time so estimated reminder cost stays below the real loss
  h.remind(sid)
  h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: `修正${corrTurn}` } })
  h.assistant(sid, { text: '已修正' })
  h.finishTurn(sid, 'completed')
}

function tick(h) { return h.engine.tick(h.now()) }

function policyOf(h, penalty) { return h.state.policies.find(p => p.id === penalty.policyId) }

/** Simulate a denied call + subsequent real actions recorded through the real attempt channel. */
function deniedCall(h, sid, penalty, policy, { corrected = true, readFirst = true, turn = 99, task = TASK } = {}) {
  if (turn !== null) { h.startTurn(sid, turn); h.user(sid, task) }
  const agent = { id: sid }
  const decision = h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: '直接写' }, agent }, h.now())
  assert.equal(decision.kind, 'deny')
  assert.deepEqual(decision.info, { name: RESTRICT_INFO_NAME, code: RESTRICT_CODE, reason: decision.reason })
  assert.equal(decision.policyId, policy.id)
  const denied = h.execTool(sid, {
    name: 'write', args: { path: '月报.md', content: '直接写' }, ok: false, error: decision.reason, errorCode: RESTRICT_CODE,
    decision: { kind: 'deny', policyId: policy.id }, emitAssistant: true, callId: `deny_${turn}_${h.nextSeq(sid)}`,
  })
  if (corrected) {
    if (readFirst) h.execTool(sid, { name: 'read', args: { path: FIELDS } })
    h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '按字段表修正后写入' } })
  }
  h.assistant(sid, { text: corrected ? '已按前提完成后重试' : '换个方式说明' })
  h.finishTurn(sid, 'completed')
  return { decision, denied }
}

test('U7 fixed metrics: first-pass rate, problem/pushback/rework counts, recurrence posterior and cost are computed from real events only', () => {
  const h = createCoreHarness()
  const s = 'sess-metrics'
  const steps = [{ name: 'read', args: { path: 'a.md' } }]
  h.cleanTurn(s, 1, '检查文档', steps) // clean completed
  // completed with a confirmed penalty
  h.startTurn(s, 2); h.user(s, '检查文档')
  h.execTool(s, { name: 'read', args: { path: 'a.md' }, ok: false, error: 'ENOENT' })
  h.execTool(s, { name: 'read', args: { path: 'a.md' } })
  h.assistant(s, { text: '已重试成功' }); h.finishTurn(s, 'completed')
  // aborted turn: excluded from ratio denominators, duration not in closed metrics sum if open; its pushback still counted
  h.startTurn(s, 3); h.user(s, '检查文档'); h.assistant(s, { text: '尝试中' }); h.user(s, '不对，重做'); h.finishTurn(s, 'aborted', { reason: { kind: 'user' } })
  const conv = h.state.conversations[0]
  const m = computeConversationMetrics(h.state, conv, h.now())
  assert.equal(m.firstPassRate.den, 2, 'only completed episodes enter ratio denominator')
  assert.equal(m.firstPassRate.num, 1)
  assert.equal(m.firstPassRate.value, 0.5)
  assert.equal(m.recurrence.n, 2)
  assert.equal(m.recurrence.recurred, 1)
  assert.equal(m.recurrence.value, betaMean(2, 2), 'posterior mean (r+1)/(n+2) with r=1, n=2')
  assert.ok(m.recurrence.lo < m.recurrence.value && m.recurrence.value < m.recurrence.hi)
  assert.equal(m.recurrence.lo, betaQuantile(0.05, 2, 2))
  assert.equal(m.recurrence.hi, betaQuantile(0.95, 2, 2))
  assert.equal(m.problemCount, 1)
  assert.equal(m.pushbackCount, 1)
  assert.ok(m.reworkMs > 0)
  assert.equal(m.retryCount, 1)
  assert.equal(m.cost.estimator, 'chars/4-ceil-v1')
  assert.equal(m.cost.extraSteps, 0)
  // fixed formulas on a synthetic posterior check
  assert.equal(betaMean(1, 1), 0.5)
  assert.ok(Math.abs(betaCdf(0.5, 2, 2) - 0.5) < 1e-9)
  assert.ok(Math.abs(betaTail(0.25, 2, 2) - 0.84375) < 1e-9)
  const summary = betaSummary(1, 2)
  assert.equal(summary.value, 0.5)
})

test('U5 reminder only: remember-level policy renders a real receipt, never denies; delivery is confirmed only by a committed model-visible message', () => {
  const h = createCoreHarness()
  const sid = 'sess-remind'
  const { pen } = setupSafeguardPenalty(h, sid)
  const policy = policyOf(h, pen)
  const agent = { id: sid }
  // Next episode in the same cohort: remember level → allow even without the prior.
  h.startTurn(sid, 3); h.user(sid, TASK)
  const decision = h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: 'x' }, agent }, h.now())
  assert.equal(decision.kind, 'allow', 'remember level only reminds, never blocks')
  const text = h.engine.renderReminders({ session: { id: sid } }, h.now())
  assert.match(text, /【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(text, /添加记忆级/)
  assert.match(text, /用户退回/)
  assert.match(text, /应先：先成功完成 read/)
  assert.ok(Array.from(text.split('\n')[0]).length <= 220)
  const deliveries = h.state.deliveries.filter(d => d.episodeId === 'ep_3')
  assert.equal(deliveries.length, 1)
  const d = deliveries[0]
  assert.equal(d.channel, 'prompt-context')
  assert.equal(d.status, 'rendered')
  assert.equal(d.deliveredSeq, null)
  assert.equal(d.policyId, policy.id)
  // Repeated assembly before admission is idempotent (same receipt id, no duplicate delivery).
  const again = h.engine.renderReminders({ session: { id: sid } }, h.now())
  assert.equal(again, text)
  assert.equal(h.state.deliveries.filter(x => x.episodeId === 'ep_3').length, 1)
  // The committed runtime-context snapshot containing the receipt confirms delivery.
  const receiptId = d.id
  const injected = h.inject(sid, `<system-reminder>\nCurrent runtime context:\n${text}\n</system-reminder>`, 'runtime-context')
  assert.equal(d.status, 'delivered')
  assert.equal(d.deliveredSeq, injected.seq)
  assert.equal(d.deliveredAt, injected.time)
  assert.equal(h.state.episodes.find(e => e.id === 'ep_3').deliveryIds.includes(receiptId), true)
  // A model step with no relevant policy returns an empty string (nothing injected).
  h.finishTurn(sid, 'completed')
  assert.equal(h.engine.renderReminders({ session: { id: sid } }, h.now()), '', 'no open episode → no reminder')
  assert.equal(policy.active, true)
  assert.equal(pen.level, 'remember')
})

test('U8 Bayesian escalation: single opportunity never upgrades; stable same-cohort recurrences with a verifiable prior enter restriction trial', () => {
  const h = createCoreHarness()
  const sid = 'sess-escalate'
  const { pen } = setupSafeguardPenalty(h, sid)
  const metaTtl = h.state.meta.ttlBase.remember
  assert.equal(pen.level, 'remember')
  // Zero opportunities after the policy exists: no upgrade.
  tick(h)
  assert.equal(pen.level, 'remember')
  // One clean risk opportunity in the same cohort after the policy exists: still no upgrade.
  h.cleanTurn(sid, 3, TASK, [{ name: 'write', args: { path: '月报.md', content: '一次通过' } }], { remind: true })
  tick(h)
  assert.equal(pen.level, 'remember')
  assert.equal(policyOf(h, pen).stats.opportunities, 1, 'a delivered-before-risk exposure counts as one opportunity')
  // Two recurrence pairs: five risk opportunities in total, two recurrences (rate posterior stable).
  runRecurrencePair(h, sid, 4, 5)
  runRecurrencePair(h, sid, 6, 7)
  const statsBefore = pen.level
  assert.equal(statsBefore, 'remember', 'analysis alone does not change level; the autonomous tick does')
  const reminderPolicy = policyOf(h, pen)
  tick(h)
  assert.equal(pen.level, 'restrict')
  assert.equal(pen.trial, 'restrict-trial')
  const trial = policyOf(h, pen)
  assert.equal(trial.kind, 'restriction')
  assert.equal(trial.trial, true)
  assert.equal(trial.active, true)
  assert.equal(trial.expiresAt, h.now() + h.state.meta.ttlBase.restrictionTrial)
  assert.match(trial.textTemplate, /限制级/)
  assert.match(trial.textTemplate, /read/)
  const evo = h.state.evolutions.find(e => e.artifactId === pen.id && e.kind === 'trial-start')
  assert.ok(evo)
  assert.equal(evo.from, 'remember')
  assert.equal(evo.to, 'restrict')
  assert.equal(evo.trial, true)
  assert.equal(evo.metricsSnapshot.cohortKey, pen.cohortKey)
  assert.equal(evo.metricsSnapshot.opportunities, 3)
  assert.equal(evo.metricsSnapshot.recurred, 2)
  assert.ok(evo.metricsSnapshot.tail >= h.state.meta.confidence)
  assert.ok(evo.metricsSnapshot.trend >= -0.05)
  assert.ok(evo.evidenceSeqs.length >= 2)
  assert.equal(h.state.policies.filter(p => p.artifactId === pen.id && p.active).length, 1, 'only one active main policy per artifact')
  // A different cohort never contributes to this policy's statistics.
  const other = '另一个完全不同的任务，3 份'
  h.cleanTurn('sess-other', 1, other, [{ name: 'write', args: { path: 'x', content: 'y' } }])
  assert.equal(reminderPolicy.stats.opportunities, 3)
  assert.equal(reminderPolicy.stats.recurred, 2)
  assert.equal(reminderPolicy.active, false)
})

test('U5/U6 restriction only rejects the triggering call missing verifiable prerequisites; correction then retry passes; trial promotes only with stable evidence; TTL demotes', () => {
  const h = createCoreHarness()
  const sid = 'sess-restrict'
  const { pen } = setupSafeguardPenalty(h, sid)
  runRecurrencePair(h, sid, 3, 4)
  runRecurrencePair(h, sid, 5, 6)
  tick(h)
  assert.equal(pen.level, 'restrict')
  const trialPolicy = policyOf(h, pen)
  const agent = { id: sid }
  // Episode 7: trigger tool write without prior read → deny.
  h.startTurn(sid, 7); h.user(sid, TASK)
  const deny1 = h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: '直接写' }, agent }, h.now())
  assert.equal(deny1.kind, 'deny')
  assert.equal(deny1.info.name, RESTRICT_INFO_NAME)
  assert.equal(deny1.info.code, RESTRICT_CODE)
  assert.match(deny1.reason, /限制级/)
  assert.match(deny1.reason, /read/)
  assert.match(deny1.reason, /重试 write 即可通过/)
  // A non-trigger tool is never blocked; read of a wrong file does not satisfy the prior.
  assert.equal(h.engine.decide({ name: 'present', arguments: {}, agent }, h.now()).kind, 'allow')
  h.execTool(sid, { name: 'read', args: { path: '随便一个文件.md' } })
  const stillDeny = h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: '还是直接写' }, agent }, h.now())
  assert.equal(stillDeny.kind, 'deny', 'a different read does not satisfy the verifiable prior')
  // Simulate the denied call itself, then the real prerequisite read, then the same call retried.
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '被拒的调用' }, ok: false, error: deny1.reason, errorCode: RESTRICT_CODE, decision: { kind: 'deny', policyId: trialPolicy.id }, callId: 'deny-5' })
  const readOk = h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  const allowAfter = h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: '按字段表修正' }, agent }, h.now())
  assert.equal(allowAfter.kind, 'allow', 'prior satisfied by a real successful read since the last user message')
  const retry = h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '按字段表修正' } })
  h.assistant(sid, { text: '已先核对字段表再写入' }); h.finishTurn(sid, 'completed')
  assert.equal(readOk.resultSeq > 0, true)
  // Only ONE denial so far: single event must not promote.
  tick(h)
  assert.equal(pen.level, 'restrict')
  assert.equal(pen.trial, 'restrict-trial', 'one corrected denial is not enough to formalize')
  // Second independent denial + correction → promotion to formal restriction.
  const p2 = policyOf(h, pen)
  deniedCall(h, sid, pen, p2, { corrected: true, turn: 8 })
  tick(h)
  assert.equal(p2.stats.denied, 2)
  assert.equal(p2.stats.corrected, 2)
  assert.equal(p2.stats.falsePositives, 0)
  assert.equal(pen.level, 'restrict')
  assert.equal(pen.trial, undefined)
  const formal = policyOf(h, pen)
  assert.notEqual(formal.id, p2.id)
  assert.equal(formal.kind, 'restriction')
  assert.equal(formal.trial, false)
  assert.equal(formal.version, p2.version + 1)
  assert.equal(h.state.policies.filter(p => p.artifactId === pen.id && p.active).length, 1)
  const evoPromote = h.state.evolutions.find(e => e.artifactId === pen.id && e.kind === 'promote')
  assert.ok(evoPromote)
  assert.equal(evoPromote.to, 'restrict')
  assert.equal(evoPromote.trial, false)
  assert.equal(evoPromote.metricsSnapshot.denied, 2)
  assert.equal(evoPromote.metricsSnapshot.corrected, 2)
  assert.equal(evoPromote.metricsSnapshot.falsePositives, 0)
  assert.ok(evoPromote.metricsSnapshot.good >= h.state.meta.confidence)
  assert.equal(pen.promotion.outcome, 'confirmed')
  assert.equal(h.state.meta.errorStats.misPromote.beta, 10, 'successful formalization is non-error evidence for meta learning')
  // No renewal evidence: after formal TTL the restriction automatically falls back to remember (reminder kept).
  h.advance(h.state.meta.ttlBase.restrictionFormal + 1000)
  tick(h)
  assert.equal(pen.level, 'remember')
  assert.equal(pen.status, 'active')
  const back = policyOf(h, pen)
  assert.equal(back.kind, 'reminder')
  assert.equal(back.active, true)
  assert.equal(back.trial, false)
  assert.equal(h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: 'x' }, agent }, h.now()).kind, 'allow', 'after demotion the call is no longer blocked')
  const evoDemote = h.state.evolutions.filter(e => e.artifactId === pen.id && e.kind === 'demote').slice(-1)[0]
  assert.equal(evoDemote.from, 'restrict')
  assert.equal(evoDemote.to, 'remember')
  assert.match(evoDemote.reason, /TTL 到期/)
  assert.ok(h.state.penalties.find(p => p.id === pen.id).evidenceSeqs.length > 0, 'raw evidence retained')
  assert.equal(trialPolicy.active, false)
  assert.equal(formal.active, false)
})

test('U8/RV-08 restriction false positives require explicit rejecting wording or a same-cohort unconstrained control; they demote the trial and feed meta mis-promotion evidence', () => {
  const h = createCoreHarness()
  const sid = 'sess-fp'
  const { pen } = setupSafeguardPenalty(h, sid)
  runRecurrencePair(h, sid, 3, 4)
  runRecurrencePair(h, sid, 5, 6)
  tick(h)
  const trial = policyOf(h, pen)
  assert.equal(trial.trial, true)
  // RV-08: a same-cohort clean control episode (after the policy exists) where the same tool +
  // same argument shape succeeds without the prerequisite being satisfied proves the rule too broad.
  h.cleanTurn(sid, 41, TASK, [{ name: 'write', args: { path: '别的文件.md', content: '正常内容' } }])
  const controlEp = h.state.episodes[h.state.episodes.length - 1]
  assert.equal(controlEp.work.metrics.firstPassClean, true)
  assert.equal(controlEp.cohortKey, pen.cohortKey)
  for (const turn of [7, 8]) {
    h.startTurn(sid, turn); h.user(sid, TASK)
    const decision = h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: '直接写' }, agent: { id: sid } }, h.now())
    assert.equal(decision.kind, 'deny')
    h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '直接写' }, ok: false, error: decision.reason, errorCode: RESTRICT_CODE, decision: { kind: 'deny', policyId: trial.id }, callId: `fp-deny-${turn}` })
    h.assistant(sid, { text: '已用另一种方式完成' })
    h.finishTurn(sid, 'completed')
    tick(h)
  }
  // After first denial nothing; after second (both never corrected, task still completed) the proxy is high.
  assert.equal(pen.level, 'remember')
  const back = policyOf(h, pen)
  assert.equal(back.kind, 'reminder')
  assert.equal(back.trial, false)
  const evo = h.state.evolutions.filter(e => e.artifactId === pen.id && e.kind === 'demote').slice(-1)[0]
  assert.equal(evo.metricsSnapshot.wasTrial, true)
  assert.equal(evo.metricsSnapshot.falsePositives, 2)
  assert.match(evo.reason, /误报/)
  assert.equal(pen.promotion.outcome, 'mis-promoted')
  assert.equal(h.state.meta.errorStats.misPromote.alpha, 2)
  assert.equal(h.state.meta.errorStats.pendingMisPromote, 1)
})

test('U8/U18 TTL expiry retires an unused remember penalty without deleting evidence; a later confirmed recurrence restores it to a remember trial', () => {
  const h = createCoreHarness()
  const sid = 'sess-ttl'
  const { pen } = setupSafeguardPenalty(h, sid)
  const firstPolicy = policyOf(h, pen)
  const evidenceBefore = JSON.stringify({ seqs: pen.evidenceSeqs, evidence: pen.evidence, occurrences: pen.occurrences })
  h.advance(h.state.meta.ttlBase.remember + 1000)
  tick(h)
  assert.equal(pen.status, 'retired')
  assert.equal(pen.level, 'remember')
  assert.equal(firstPolicy.active, false)
  assert.equal(firstPolicy.retiredReason, 'ttl-expired')
  const retireEvo = h.state.evolutions.filter(e => e.artifactId === pen.id && e.kind === 'retire').slice(-1)[0]
  assert.ok(retireEvo)
  assert.ok(retireEvo.metricsSnapshot.opportunities === 0)
  assert.equal(h.state.penalties.length, 1, 'retirement never deletes the penalty record')
  assert.ok(pen.evidence.length > 0 && pen.occurrences.length === 1)
  assert.ok(pen.evidenceSeqs.includes(pen.consequence.pushbackSeq))
  assert.equal(h.engine.snapshot(h.now()).rows[0].penaltyPoints[0].status, 'retired')
  assert.equal(h.engine.snapshot(h.now()).rows[0].penaltyPoints[0].levelLabel, '添加记忆级')
  assert.equal(h.engine.renderReminders({ session: { id: sid } }, h.now()), '')
  // Same signature occurs again in the same cohort → restore as a remember trial.
  runRecurrencePair(h, sid, 3, 4)
  assert.equal(pen.status, 'active')
  assert.equal(pen.level, 'remember')
  assert.equal(pen.occurrenceCount, 2)
  const restored = policyOf(h, pen)
  assert.equal(restored.kind, 'reminder')
  assert.equal(restored.trial, true)
  assert.equal(restored.active, true)
  const restoreEvo = h.state.evolutions.filter(e => e.artifactId === pen.id && e.kind === 'restore').slice(-1)[0]
  assert.ok(restoreEvo)
  assert.equal(restoreEvo.from, 'retired')
  assert.equal(restoreEvo.to, 'remember')
  assert.ok(restoreEvo.evidenceSeqs.length > 0)
  assert.equal(h.state.meta.errorStats.prematureRetire.alpha, 2, 'premature retirement feeds meta evidence')
  assert.equal(h.state.meta.errorStats.pendingPrematureRetire, 1)
  assert.ok(evidenceBefore.length > 0)
})

test('U8 experience prompt trial → uncollected when reminders are observably ignored; later clean repetition restores prompt trial', () => {
  const h = createCoreHarness()
  const sid = 'sess-ignored'
  const steps = [{ name: 'read', args: { path: 'fields.json' } }, { name: 'write', args: { path: 'report.md', content: 'fixed' } }]
  h.cleanTurn(sid, 1, '生成5份月报', steps)
  h.cleanTurn(sid, 2, '生成5份月报', steps)
  const exp = h.state.experiences[0]
  assert.equal(exp.level, 'prompt')
  for (const turn of [3, 4]) {
    h.startTurn(sid, turn); h.user(sid, '生成5份月报')
    const text = h.engine.renderReminders({ session: { id: sid } }, h.now())
    assert.match(text, /提示词级|重复成功的步骤/)
    assert.match(text, /【经验回执 NM-[0-9a-f]{8}】/)
    h.inject(sid, `<system-reminder>${text}</system-reminder>`, 'runtime-context')
    h.execTool(sid, { name: 'read', args: { path: 'fields.json' } }) // only a partial pattern: reminder not adopted
    h.assistant(sid, { text: '先读取了字段' })
    h.finishTurn(sid, 'completed')
  }
  const deliveries = h.state.deliveries.filter(d => d.policyId === exp.policyId)
  assert.equal(deliveries.length, 2, 'one real receipt per opportunity episode')
  assert.ok(deliveries.every(d => typeof d.deliveredSeq === 'number'))
  assert.ok(deliveries.every(d => d.opportunity === true && d.status !== 'adopted'))
  tick(h)
  assert.equal(exp.level, 'uncollected')
  assert.equal(exp.status, 'retired')
  const evo = h.state.evolutions.filter(e => e.artifactId === exp.id && e.kind === 'retire').slice(-1)[0]
  assert.ok(evo)
  assert.equal(evo.to, 'uncollected')
  assert.ok(evo.metricsSnapshot.low >= h.state.meta.confidence)
  assert.ok(evo.metricsSnapshot.opportunity >= 2 && evo.metricsSnapshot.adopted === 0)
  const row = h.engine.snapshot(h.now()).rows[0]
  assert.equal(row.experiencePoints[0].levelLabel, '不收束')
  assert.equal(row.experiencePoints[0].status, 'retired')
  assert.equal(row.experiencePoints[0].methodToolName, null)
  assert.equal(h.engine.activeMethodPolicies(h.now()).length, 0)
  // Clean repetition of the same pattern again restores the prompt-level trial.
  h.cleanTurn(sid, 5, '生成5份月报', steps)
  h.cleanTurn(sid, 6, '生成5份月报', steps)
  assert.equal(exp.status, 'trial')
  assert.equal(exp.level, 'prompt')
  const restore = h.state.evolutions.filter(e => e.artifactId === exp.id && e.kind === 'restore').slice(-1)[0]
  assert.ok(restore)
  assert.equal(restore.from, 'retired')
  assert.equal(restore.to, 'prompt')
  assert.equal(h.state.meta.errorStats.prematureRetire.alpha, 2)
})

function setupMethodExperience(h, sid, task = '执行发布检查，2 次') {
  const mk = (env, timeout) => [
    { name: 'read', args: { path: 'deploy.json' } },
    { name: 'bash', args: { command: 'deploy', env, timeout } },
  ]
  h.cleanTurn(sid, 1, task, mk('staging', 30))
  h.cleanTurn(sid, 2, task, mk('prod', 60))
  h.cleanTurn(sid, 3, task, mk('prod', 45))
  const exp = h.state.experiences[0]
  assert.equal(exp.level, 'method')
  const policy = h.state.policies.find(p => p.artifactId === exp.id && p.active)
  return { exp, policy, spec: policy.methodSpec, task }
}

function methodCall(h, sid, task, spec, { ok = true, error = 'boom', turn = 10 } = {}) {
  h.startTurn(sid, turn); h.user(sid, task)
  h.execTool(sid, { name: spec.registeredToolName, args: { env: 'prod', timeout: 30 }, ok, error, durationMs: 80, callId: `m-${turn}` })
  h.assistant(sid, { text: ok ? '方法调用完成' : '方法调用失败' })
  h.finishTurn(sid, 'completed')
}

test('U8/U12 method trial: enough successful real calls (cost saving vs reliable same-cohort baseline) promote it to a formal active method', () => {
  const h = createCoreHarness()
  const sid = 'sess-method-promote'
  const { exp, policy, spec, task } = setupMethodExperience(h, sid)
  assert.equal(policy.trial, true)
  assert.match(spec.tsFile, /^methods\/exp_\d+\/v1\.ts$/)
  for (let turn = 4; turn <= 8; turn += 1) methodCall(h, sid, task, spec, { turn })
  tick(h)
  assert.equal(exp.level, 'method')
  assert.equal(exp.status, 'active')
  const active = h.engine.activeMethodPolicies(h.now())
  assert.equal(active.length, 1)
  assert.notEqual(active[0].id, policy.id, 'promotion creates a new policy version')
  assert.equal(active[0].version, policy.version + 1)
  assert.equal(active[0].trial, false)
  assert.equal(active[0].kind, 'method')
  assert.equal(active[0].methodSpec.registeredToolName, spec.registeredToolName)
  assert.equal(active[0].stats.calls, 0, 'a new policy version starts its own attribution window')
  const evo = h.state.evolutions.find(e => e.artifactId === exp.id && e.kind === 'promote')
  assert.ok(evo)
  assert.equal(evo.from, 'method')
  assert.equal(evo.to, 'method')
  assert.equal(evo.trial, false)
  assert.match(evo.reason, /结构性轮次压缩代理/)
  assert.match(evo.reason, /非实测耗时\/token 对比/)
  assert.equal(evo.reason.includes('成本节约'), false, 'R-01 M1: the structural proxy must not be described as a measured cost saving')
  assert.equal(evo.metricsSnapshot.basis, 'structural-visible-tool-rounds-proxy')
  assert.equal(evo.metricsSnapshot.baselineAvgSteps, 2)
  assert.match(evo.metricsSnapshot.proxyName, /结构性轮次压缩代理/)
  assert.equal(evo.metricsSnapshot.calls, 5)
  assert.equal(evo.metricsSnapshot.successes, 5)
  assert.equal(evo.metricsSnapshot.costSaving, 0.5)
  assert.ok(evo.metricsSnapshot.pNotWorse >= h.state.meta.confidence)
  assert.equal(policy.stats.methodBasis, 'structural-visible-tool-rounds-proxy', 'the evaluated trial policy records the proxy basis')
  assert.equal(policy.stats.baselineAvgSteps, 2)
  assert.equal(policy.stats.baseline.avgSteps, 2)
  assert.ok(policy.stats.calls >= 5 && policy.stats.successes === 5)
  assert.equal(policy.active, false)
  // Renewal happened on the first successful method call (effective use), logged as renew.
  assert.ok(h.state.evolutions.some(e => e.artifactId === exp.id && e.kind === 'renew'))
  assert.equal(policy.renewedCount, 1)
})

test('U8 method trial with real failed calls → uncollected (retired, tool unregistered by activeMethodPolicies)', () => {
  const h = createCoreHarness()
  const sid = 'sess-method-fail'
  const { exp, policy, spec, task } = setupMethodExperience(h, sid)
  methodCall(h, sid, task, spec, { ok: false, error: 'step 2 failed', turn: 4 })
  methodCall(h, sid, task, spec, { ok: false, error: 'step 2 failed', turn: 5 })
  tick(h)
  assert.equal(exp.level, 'uncollected')
  assert.equal(exp.status, 'retired')
  assert.equal(policy.active, false)
  assert.equal(h.engine.activeMethodPolicies(h.now()).length, 0)
  const evo = h.state.evolutions.find(e => e.artifactId === exp.id && e.kind === 'method-retired')
  assert.ok(evo)
  assert.equal(evo.from, 'method')
  assert.equal(evo.to, 'uncollected')
  assert.ok(evo.metricsSnapshot.pWorse >= h.state.meta.confidence)
  assert.equal(evo.metricsSnapshot.calls, 2, 'only real invocations after the method policy was created')
})

test('U8 method trial → prompt level at TTL expiry when calls neither prove nor disprove improvement; old TS/evidence retained', () => {
  const h = createCoreHarness()
  const sid = 'sess-method-ttl'
  const { exp, policy, spec, task } = setupMethodExperience(h, sid)
  methodCall(h, sid, task, spec, { turn: 4 })
  tick(h)
  assert.equal(exp.level, 'method', 'a single successful call never promotes or demotes')
  h.advance(30 * DAY_MS)
  tick(h)
  assert.equal(exp.level, 'prompt')
  assert.equal(exp.status, 'trial')
  assert.equal(policy.active, false)
  assert.equal(h.engine.activeMethodPolicies(h.now()).length, 0)
  assert.equal(exp.lastMethodSpec.registeredToolName, spec.registeredToolName, 'old method spec/TS evidence kept')
  const evo = h.state.evolutions.filter(e => e.artifactId === exp.id && e.kind === 'demote').slice(-1)[0]
  assert.ok(evo)
  assert.equal(evo.from, 'method')
  assert.equal(evo.to, 'prompt')
  const reminder = h.state.policies.find(p => p.artifactId === exp.id && p.active)
  assert.equal(reminder.kind, 'reminder')
  const row = h.engine.snapshot(h.now()).rows[0]
  assert.equal(row.experiencePoints[0].levelLabel, '提示词级')
  assert.equal(row.experiencePoints[0].methodToolName, null)
})

test('U8/U19 meta-policy learns from repeated mis-promotions with bounded, logged adjustments', () => {
  const h = createCoreHarness()
  const sid = 'sess-meta'
  const { pen } = setupSafeguardPenalty(h, sid)
  const initial = JSON.parse(JSON.stringify(h.state.meta))
  let turn = 3
  const adjustments = []
  const tightenCount = () => h.state.evolutions.filter(e => e.kind === 'meta-adjust' && e.metricsSnapshot?.mode === 'tighten').length
  for (let cycle = 0; cycle < 10 && tightenCount() < 3; cycle += 1) {
    runRecurrencePair(h, sid, turn, turn + 1)
    runRecurrencePair(h, sid, turn + 2, turn + 3)
    turn += 4
    tick(h)
    assert.equal(pen.level, 'restrict', `cycle ${cycle + 1} should still escalate under the tighter but bounded priors`)
    const trial = policyOf(h, pen)
    // Trial expires without renewal evidence before its (possibly shortened) TTL → mis-promotion evidence.
    h.advance(Math.max(h.state.meta.ttlBase.restrictionTrial, trial.expiresAt - h.now()) + 1000)
    const before = h.state.evolutions.length
    tick(h)
    // Renewal-driven TTL 'extend' adjustments may also occur; tighten adjustments are tracked separately.
    const added = h.state.evolutions.slice(before).filter(e => e.kind === 'meta-adjust' && e.metricsSnapshot?.mode === 'tighten')
    adjustments.push(...added)
    assert.equal(pen.level, 'remember')
  }
  assert.equal(tightenCount(), 3, 'three mis-promotions push the posterior error rate above target and trigger three tightens')
  assert.equal(adjustments.length, 3)
  assert.ok(h.state.meta.adjustments >= 3)
  const meta = h.state.meta
  assert.ok(meta.strictness > initial.strictness && meta.strictness <= 1.6)
  assert.ok(meta.confidence > initial.confidence && meta.confidence <= 0.98)
  assert.ok(meta.margin > initial.margin && meta.margin <= 0.25)
  assert.ok(meta.ttlBase.restrictionTrial < initial.ttlBase.restrictionTrial)
  assert.ok(meta.ttlBase.restrictionTrial >= meta.bounds.ttlMinMs)
  for (const evo of adjustments) {
    assert.equal(evo.kind, 'meta-adjust')
    assert.ok(evo.metaBefore && evo.metaAfter)
    assert.ok(evo.metaAfter.strictness > evo.metaBefore.strictness)
    assert.match(evo.reason, /误升/)
    assert.ok(evo.metricsSnapshot.observation.tail >= 0.7)
  }
  const first = adjustments[0].metaAfter
  assert.ok(Math.abs(first.strictness - 1.08) < 1e-6)
  assert.ok(Math.abs(first.confidence - 0.82) < 1e-6)
  assert.ok(Math.abs(first.margin - 0.06) < 1e-6)
  // Bounds hold even under many direct tightenings (cannot drift to never-adjust or hair-trigger).
  for (let i = 0; i < 100; i += 1) h.engine._adjustMeta(h.now(), 'tighten', 'bounds check', {})
  assert.equal(h.state.meta.confidence, 0.98)
  assert.equal(h.state.meta.margin, 0.25)
  assert.equal(h.state.meta.strictness, 1.6)
  assert.ok(h.state.meta.ttlBase.restrictionTrial >= meta.bounds.ttlMinMs)
  for (let i = 0; i < 100; i += 1) h.engine._adjustMeta(h.now(), 'loosen', 'bounds check', {})
  assert.equal(h.state.meta.confidence, 0.6)
  assert.equal(h.state.meta.margin, 0.02)
  assert.equal(h.state.meta.strictness, 0.6)
  assert.ok(h.state.meta.ttlBase.remember <= h.state.meta.bounds.rememberTtlMaxMs)
})

test('U19 premature retirement evidence loosens strictness within bounds', () => {
  const h = createCoreHarness()
  const sid = 'sess-meta-loosen'
  const { pen } = setupSafeguardPenalty(h, sid)
  const initial = JSON.parse(JSON.stringify(h.state.meta))
  let turn = 3
  for (let cycle = 0; cycle < 3; cycle += 1) {
    // retire for lack of use, then same-cohort recurrence restores the penalty
    h.advance(h.state.meta.ttlBase.remember + 1000)
    tick(h)
    assert.equal(pen.status, 'retired')
    runRecurrencePair(h, sid, turn, turn + 1)
    turn += 2
    assert.equal(pen.status, 'active')
    tick(h)
  }
  const adj = h.state.evolutions.filter(e => e.kind === 'meta-adjust').slice(-1)[0]
  assert.ok(adj, 'premature-retirement posterior crosses the target after repeated restores')
  assert.match(adj.reason, /过早淘汰/)
  assert.ok(h.state.meta.strictness < initial.strictness)
  assert.ok(h.state.meta.confidence < initial.confidence)
  assert.ok(h.state.meta.ttlBase.remember > initial.ttlBase.remember)
  assert.ok(h.state.meta.strictness >= 0.6 && h.state.meta.confidence >= 0.6)
  assert.ok(h.state.meta.ttlBase.remember <= h.state.meta.bounds.rememberTtlMaxMs)
  assert.ok(adj.metaAfter.strictness < adj.metaBefore.strictness)
})

test('U6 experience → method only after prompt trial; identical parameters never become a method; method notice text mentions the real tool', () => {
  const h = createCoreHarness()
  const sid = 'sess-exp-method-notice'
  const mk = (env) => [{ name: 'read', args: { path: 'deploy.json' } }, { name: 'bash', args: { command: 'deploy', env } }]
  h.cleanTurn(sid, 1, '执行发布检查，2 次', mk('a'))
  h.cleanTurn(sid, 2, '执行发布检查，2 次', mk('b'))
  const exp = h.state.experiences[0]
  assert.equal(exp.level, 'prompt')
  h.cleanTurn(sid, 3, '执行发布检查，2 次', mk('c'))
  const methodPolicy = h.state.policies.find(p => p.artifactId === exp.id && p.active)
  assert.equal(methodPolicy.kind, 'method')
  assert.equal(methodPolicy.trial, true)
  h.startTurn(sid, 4); h.user(sid, '执行发布检查，2 次')
  const text = h.engine.renderReminders({ session: { id: sid } }, h.now())
  assert.match(text, new RegExp(methodPolicy.methodSpec.registeredToolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(text, /env: string/)
  // identical parameters cannot become a parameterized method
  const sid2 = 'sess-no-params'
  for (const turn of [1, 2, 3]) h.cleanTurn(sid2, turn, '固定流程', [{ name: 'read', args: { path: 'same.json' } }])
  const fixed = h.state.experiences.find(e => e.conversationId === undefined && e.title === 'read' && e.repetitionCount === 3)
  assert.ok(fixed)
  assert.equal(fixed.level, 'prompt')
})
