// Regression tests for architect ruling R-01 (t10): F6 fixed scale bands, F7
// evaluation-domain vs application-domain, and M1 structural visible-tool-rounds proxy.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreHarness } from '../support/neuro-harness.mjs'
import { SCALE_RULES_VERSION, METHOD_PROXY_BASIS, METHOD_PROXY_LABEL, methodEvidenceDecision } from '../../src/core/index.js'

const TASK3 = '核对字段并生成月报，3 份'
const TASK5 = '核对字段并生成月报，5 份'
const FIELDS = '字段表.md'

function tick(h) { return h.engine.tick(h.now()) }
function policyOf(h, penalty) { return h.state.policies.find(p => p.id === penalty.policyId) }

test('R-01 F6: fixed-tools-v1 bands cover 0/1/2 → low, 3/6 → mid, 7 → high; explicit units override the tool band; evidence records the rule', () => {
  for (const [count, expected] of [[0, 'tools-low'], [1, 'tools-low'], [2, 'tools-low'], [3, 'tools-mid'], [6, 'tools-mid'], [7, 'tools-high']]) {
    const h = createCoreHarness()
    const sid = `scale-${count}`
    h.startTurn(sid, 1)
    h.user(sid, '检查项目状态')
    for (let i = 0; i < count; i += 1) h.execTool(sid, { name: 'read', args: { path: `file-${i}.md` }, emitAssistant: false })
    h.assistant(sid, { text: '完成' })
    h.finishTurn(sid, 'completed')
    const ep = h.state.episodes[0]
    assert.equal(ep.scale.toolCalls, count)
    assert.equal(ep.scaleBucket, expected, `${count} root tool calls → ${expected}`)
    assert.equal(ep.taskKindBasis.scaleRule, SCALE_RULES_VERSION)
    assert.equal(SCALE_RULES_VERSION, 'fixed-tools-v1')
    assert.match(ep.taskKindBasis.scaleBasis, /fixed-tools-v1|明确数量/)
    assert.equal(ep.cohortKey.endsWith(`|${expected}`), true)
  }
  // Explicit quantity wins over any root-tool count.
  for (const [count, text, expected] of [[7, '生成月报，3 份', 'units-3 份'], [0, '生成周报，2 份', 'units-2 份']]) {
    const h = createCoreHarness()
    h.startTurn('u', 1); h.user('u', text)
    for (let i = 0; i < count; i += 1) h.execTool('u', { name: 'read', args: { path: `f${i}.md` }, emitAssistant: false })
    h.assistant('u', { text: '完成' }); h.finishTurn('u', 'completed')
    const ep = h.state.episodes[0]
    assert.equal(ep.scaleBucket, expected)
    assert.match(ep.taskKindBasis.scaleBasis, /用户消息明确数量/)
    assert.equal(ep.taskKindBasis.scaleRule, 'fixed-tools-v1')
  }
  // A correction turn inherits the rejected task's cohort/scale band (no retroactive re-bucketing).
  const h = createCoreHarness()
  h.pushbackCorrection('scale-inherit', {
    firstTurn: 1, secondTurn: 2, taskText: '生成月报，3 份',
    stepsBefore: [{ name: 'write', args: { path: 'r.md', content: 'v1' } }],
    pushbackText: '不对，字段漏了，重做',
    stepsAfter: [{ name: 'read', args: { path: FIELDS } }, { name: 'write', args: { path: 'r.md', content: 'v2' } }],
  }).pushback
  const [first, second] = h.state.episodes
  assert.equal(first.scaleBucket, 'units-3 份')
  assert.equal(second.cohortKey, first.cohortKey)
  assert.equal(second.scaleBucket, 'units-3 份')
  assert.equal(second.taskKindBasis.inheritedFromEpisodeId, first.id)
  assert.equal(second.taskKindBasis.scaleRule, 'fixed-tools-v1')
})

function midBaseSteps() {
  return [
    { name: 'read', args: { path: 'a.md' } },
    { name: 'glob', args: { pattern: '*.md' } },
    { name: 'write', args: { path: '月报.md', content: '初版' } },
  ]
}

function midBaseTurn(h, sid, turn) {
  h.startTurn(sid, turn)
  h.user(sid, TASK3)
  h.remind(sid)
  for (const step of midBaseSteps()) h.execTool(sid, step)
  h.assistant(sid, { text: '初版已完成' })
  h.finishTurn(sid, 'completed')
}

function midCorrectionTurn(h, sid, turn) {
  h.startTurn(sid, turn)
  h.user(sid, '不对，字段漏了，重做')
  h.advance(5000) // realistic rework time for benefit > estimated reminder cost
  h.remind(sid)
  h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '修正版' } })
  h.assistant(sid, { text: '已核对字段表并修正' })
  h.finishTurn(sid, 'completed')
}

test('R-01 F7: application domain is same taskBase across scale buckets, evaluation stays in the strict cohort; cross-scale denials count in actual correction/false-positive safety stats and are auditable', () => {
  const h = createCoreHarness()
  const sid = 'ruling-f7'
  // Learn a penalty (and a prompt-level experience) in the units-3份 cohort of this taskBase.
  midBaseTurn(h, sid, 1); midCorrectionTurn(h, sid, 2)
  const pen = h.state.penalties[0]
  assert.ok(pen?.safeguard)
  assert.equal(pen.cohortKey.includes('|units-3 份'), true)
  const reminderPolicy = policyOf(h, pen)
  assert.equal(reminderPolicy.kind, 'reminder')
  // One clean opportunity + two recurrence pairs inside the target cohort → Bayesian trial start.
  midBaseTurn(h, sid, 3)
  midBaseTurn(h, sid, 4); midCorrectionTurn(h, sid, 5)
  midBaseTurn(h, sid, 6); midCorrectionTurn(h, sid, 7)
  tick(h)
  assert.equal(pen.level, 'restrict')
  assert.equal(pen.trial, 'restrict-trial')
  const trial = policyOf(h, pen)
  assert.equal(trial.kind, 'restriction')
  assert.equal(trial.cohortKey, pen.cohortKey)
  assert.equal(reminderPolicy.stats.opportunities, 3, 'only same-cohort episodes form the target denominator')
  assert.equal(reminderPolicy.stats.recurred, 2)
  const exp = h.state.experiences.find(e => e.title === 'read → glob → write')
  assert.ok(exp, 'clean repeated pattern in units-3份 cohort became a prompt-level experience')
  assert.equal(exp.level, 'prompt')
  assert.equal(exp.cohortKey, pen.cohortKey)

  // ---- cross-scale, same taskBase: application still applies (reminder + matcher + next-step notice)
  const turn8 = 8
  h.startTurn(sid, turn8)
  h.user(sid, TASK5)
  const ep8 = h.state.episodes[h.state.episodes.length - 1]
  assert.equal(ep8.scaleBucket, 'units-5 份')
  assert.notEqual(ep8.cohortKey, trial.cohortKey, 'different scale bucket → different evaluation cohort')
  assert.equal(ep8.work.taskKindBase, pen.taskKind.split('|')[0], 'same normalized taskBase')
  const reminderText = h.engine.renderReminders({ session: { id: sid } }, h.now())
  assert.match(reminderText, /【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(reminderText, /限制级/, 'active restriction reminder reaches a different scale of the same task')
  assert.match(reminderText, /read → glob → write/, 'prompt-level experience reminder also applies across scales of the same taskBase')
  const agent = { id: sid }
  const deny1 = h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: '直接写' }, agent }, h.now())
  assert.equal(deny1.kind, 'deny', 'restriction matcher checks cross-scale same-taskBase calls')
  assert.equal(deny1.cohortKey, ep8.cohortKey)
  assert.equal(deny1.policyCohortKey, trial.cohortKey)
  assert.match(deny1.reason, /read/)
  // Wrong prior still fails to satisfy; the denied call is observed with its actual episode cohort.
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '直接写' }, ok: false, error: deny1.reason, errorCode: 'NEURO_MEMORY_RESTRICTED', decision: { kind: 'deny', policyId: trial.id, cohortKey: ep8.cohortKey, policyCohortKey: trial.cohortKey }, callId: 'cross-deny-8' })
  const readOk = h.execTool(sid, { name: 'read', args: { path: FIELDS } })
  assert.equal(h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: '按字段表修正' }, agent }, h.now()).kind, 'allow')
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '按字段表修正' } })
  h.assistant(sid, { text: '已按字段表修正' })
  h.finishTurn(sid, 'completed')
  assert.equal(readOk.callSeq > 0, true)
  assert.equal(ep8.work.metrics.firstPassClean, false)
  tick(h)
  // Cross-scale denial counted in the restriction's actual correction statistics (and its cohort is auditable).
  assert.equal(trial.stats.denied, 1)
  assert.equal(trial.stats.corrected, 1)
  assert.equal(trial.stats.falsePositives, 0)
  const crossKey1 = ep8.cohortKey
  assert.equal(trial.stats.denialsByCohort[crossKey1].denied, 1)
  assert.equal(trial.stats.denialsByCohort[crossKey1].corrected, 1)
  assert.equal(trial.stats.denialsByCohort[crossKey1].cohortKey, crossKey1)
  // …but never enters the target cohort's recurrence numerator/denominator or opportunities.
  assert.equal(trial.stats.opportunities, 0)
  assert.equal(trial.stats.recurred, 0)
  assert.equal(reminderPolicy.stats.opportunities, 3)
  assert.equal(reminderPolicy.stats.recurred, 2)
  assert.equal(pen.level, 'restrict')
  assert.equal(trial.active, true, 'one corrected cross-scale denial is not enough to promote or demote')

  // Evidence document lets the cross-scale exposure be looked up by its own cohortKey.
  const doc = h.engine.evidence(sid, h.now())
  const exposure = doc.exposures.find(e => e.policyId === trial.id)
  assert.ok(exposure)
  const ep8Exposure = exposure.episodes.find(e => e.episodeId === ep8.id)
  assert.ok(ep8Exposure)
  assert.equal(ep8Exposure.sameCohort, false)
  assert.equal(ep8Exposure.cohortKey, ep8.cohortKey)
  assert.equal(ep8Exposure.policyCohortKey, trial.cohortKey)
  assert.equal(ep8Exposure.deliveries.some(d => d.status !== undefined && d.id.startsWith('NM-')), true)
  assert.equal(ep8Exposure.denials.length, 1)
  assert.equal(ep8Exposure.denials[0].cohortKey, ep8.cohortKey)
  assert.equal(ep8Exposure.denials[0].corrected, true)
  assert.equal(ep8Exposure.denials[0].falsePositive, false)
  assert.equal(exposure.denialsByCohort[crossKey1].corrected, 1)

  // ---- cross taskBase: neither reminder, matcher, nor next-step notice applies.
  const otherSid = 'ruling-other-base'
  h.startTurn(otherSid, 1)
  h.user(otherSid, '整理发票，3 份')
  assert.equal(h.engine.renderReminders({ session: { id: otherSid } }, h.now()), '', 'different taskBase gets no reminder from this policy')
  assert.equal(h.engine.decide({ name: 'write', arguments: { path: '发票.md', content: 'x' }, agent: { id: otherSid } }, h.now()).kind, 'allow', 'restriction matcher never applies to another taskBase')
  h.execTool(otherSid, { name: 'read', args: { path: 'a.md' } })
  assert.equal(h.engine.buildPostToolNotice({ name: 'read', agent: { id: otherSid } }, { isError: false }, h.now()), null, 'next-step experience notice is not attached to another taskBase')
  h.assistant(otherSid, { text: '完成' }); h.finishTurn(otherSid, 'completed')

  // ---- positive next-step notice across scales of the same taskBase (fresh conversation, no prior delivery this episode)
  const noticeSid = 'ruling-notice-cross-scale'
  h.startTurn(noticeSid, 1)
  h.user(noticeSid, TASK5)
  const noticeEp = h.state.episodes[h.state.episodes.length - 1]
  assert.equal(noticeEp.scaleBucket, 'units-5 份')
  h.execTool(noticeSid, { name: 'read', args: { path: 'a.md' } })
  const notice = h.engine.buildPostToolNotice({ name: 'read', agent: { id: noticeSid } }, { isError: false }, h.now())
  assert.ok(notice, 'next-step notice applies to a different scale bucket of the same taskBase')
  assert.match(notice.text, /^【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(notice.text, /glob/)
  assert.equal(notice.delivery.channel, 'post-tool-notice')
  h.assistant(noticeSid, { text: '完成' }); h.finishTurn(noticeSid, 'completed')

  // ---- cross-scale recurrence creates its own cohort artifact and never enters the target's numerator/denominator.
  // Use a fresh pair with the same taskBase but units-5份 only.
  const beforeCount = h.state.penalties.length
  const targetOccurrencesBefore = pen.occurrenceCount
  assert.equal(targetOccurrencesBefore, 3, 'target penalty had three same-cohort occurrences (ep2, ep5, ep7)')
  h.startTurn(sid, 9); h.user(sid, TASK5); h.remind(sid); h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '五份初版' } }); h.assistant(sid, { text: '初版' }); h.finishTurn(sid, 'completed')
  h.startTurn(sid, 10); h.user(sid, '不对，字段漏了，重做'); h.remind(sid); h.execTool(sid, { name: 'read', args: { path: FIELDS } }); h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '五份修正' } }); h.assistant(sid, { text: '已修正' }); h.finishTurn(sid, 'completed')
  const ep10 = h.state.episodes[h.state.episodes.length - 1]
  assert.equal(ep10.scaleBucket, 'units-5 份')
  assert.equal(h.state.penalties.length, beforeCount + 1, 'recurrence in another cohort is a separate artifact, not merged into the target cohort penalty')
  const crossPenalty = h.state.penalties[h.state.penalties.length - 1]
  assert.notEqual(crossPenalty.id, pen.id)
  assert.equal(crossPenalty.cohortKey, ep10.cohortKey)
  assert.equal(crossPenalty.signature.includes('units-5 份'), true)
  tick(h)
  assert.equal(pen.occurrenceCount, targetOccurrencesBefore, 'target penalty occurrences untouched by cross-cohort recurrence')
  assert.equal(crossPenalty.occurrenceCount, 1)
  assert.equal(trial.stats.opportunities, 0)
  assert.equal(trial.stats.recurred, 0)
  assert.equal(policyOf(h, pen).id, trial.id)
  assert.equal(policyOf(h, pen).levelAtCreation, 'restrict')

  // ---- cross-scale false positive counts in the policy's actual safety statistics and drives demotion.
  h.startTurn(sid, 11); h.user(sid, TASK5)
  const ep11 = h.state.episodes[h.state.episodes.length - 1]
  assert.equal(ep11.scaleBucket, 'units-5 份')
  const deny2 = h.engine.decide({ name: 'write', arguments: { path: '月报.md', content: '直接写' }, agent }, h.now())
  assert.equal(deny2.kind, 'deny')
  h.execTool(sid, { name: 'write', args: { path: '月报.md', content: '直接写' }, ok: false, error: deny2.reason, errorCode: 'NEURO_MEMORY_RESTRICTED', decision: { kind: 'deny', policyId: trial.id, cohortKey: ep11.cohortKey, policyCohortKey: trial.cohortKey }, callId: 'cross-deny-11' })
  h.assistant(sid, { text: '改用其他方式完成' })
  h.finishTurn(sid, 'completed')
  // RV-08(a): the user explicitly rejects this restriction in the next turn (real DSH user
  // messages open a new turn), naming the denied tool and saying it is unnecessary.
  h.startTurn(sid, 12); h.user(sid, '没必要拦 write，直接做就行'); h.assistant(sid, { text: '好的，继续' }); h.finishTurn(sid, 'completed')
  tick(h)
  assert.equal(pen.level, 'remember', 'cross-scale false-positive exposure triggers automatic demotion (R-01: safety stats count actual exposure)')
  const demote = h.state.evolutions.filter(e => e.artifactId === pen.id && e.kind === 'demote').slice(-1)[0]
  assert.ok(demote)
  assert.equal(demote.metricsSnapshot.denied, 2)
  assert.equal(demote.metricsSnapshot.corrected, 1)
  assert.equal(demote.metricsSnapshot.falsePositives, 1)
  const buckets = Object.values(demote.metricsSnapshot.denialsByCohort)
  assert.equal(buckets.reduce((s, b) => s + b.denied, 0), 2)
  assert.equal(buckets.reduce((s, b) => s + b.corrected, 0), 1)
  assert.equal(buckets.reduce((s, b) => s + b.falsePositives, 0), 1)
  assert.equal(buckets.every(b => b.cohortKey.includes('units-5 份')), true, 'both actual denials came from cross-scale units-5份 exposures')
  assert.equal(buckets.some(b => b.cohortKey === trial.cohortKey), false, 'no denial is misattributed to the evaluation cohort')
  assert.equal(trial.active, false)
})

test('R-01 M1: method promotion evidence names the structural visible-tool-rounds proxy; avgSteps=1, <2 calls, zero successes or significantly worse success never promote', () => {
  assert.equal(METHOD_PROXY_BASIS, 'structural-visible-tool-rounds-proxy')
  assert.match(METHOD_PROXY_LABEL, /结构性轮次压缩代理/)
  assert.match(METHOD_PROXY_LABEL, /非实测耗时\/token/)
  // Positive: reliable baseline (rate .75, avgSteps 2), 5/5 successful method calls → proxy path only.
  const positive = methodEvidenceDecision({ successes: 5, failures: 0, baselineRate: 0.75, baselineAvgSteps: 2, margin: 0.05, confidence: 0.8 })
  assert.equal(positive.rateBetter, false, 'rate improvement alone is not significant against a .75 baseline with 5/5')
  assert.equal(positive.costBetter, true)
  assert.equal(positive.promote, true)
  assert.equal(positive.costSaving, 0.5)
  assert.equal(positive.basis, METHOD_PROXY_BASIS)
  assert.equal(positive.baselineAvgSteps, 2)
  // Negative: baseline avgSteps = 1 → no structural rounds to compress, proxy must not promote.
  const oneStep = methodEvidenceDecision({ successes: 5, failures: 0, baselineRate: 0.75, baselineAvgSteps: 1, margin: 0.05, confidence: 0.8 })
  assert.equal(oneStep.costSaving, 0)
  assert.equal(oneStep.costBetter, false)
  assert.equal(oneStep.promote, false)
  // Negative: fewer than 2 real calls / only one success cannot promote via either path.
  const singleCall = methodEvidenceDecision({ successes: 1, failures: 0, baselineRate: 0.5, baselineAvgSteps: 2, margin: 0.05, confidence: 0.8 })
  assert.equal(singleCall.promote, false)
  // Negative: zero successes never promote even with a strong rounds proxy.
  const zeroSuccess = methodEvidenceDecision({ successes: 0, failures: 2, baselineRate: 0.5, baselineAvgSteps: 3, margin: 0.05, confidence: 0.8 })
  assert.equal(zeroSuccess.costBetter, false)
  assert.equal(zeroSuccess.rateBetter, false)
  assert.equal(zeroSuccess.promote, false)
  // Negative: success rate significantly worse than baseline never promotes.
  const worse = methodEvidenceDecision({ successes: 0, failures: 2, baselineRate: 0.75, baselineAvgSteps: 3, margin: 0.05, confidence: 0.8 })
  assert.ok(worse.worse >= 0.8, 'posterior P(rate < baseline - margin) crosses confidence')
  assert.equal(worse.promote, false)
  const mostlyFailing = methodEvidenceDecision({ successes: 1, failures: 4, baselineRate: 0.75, baselineAvgSteps: 3, margin: 0.05, confidence: 0.8 })
  assert.equal(mostlyFailing.promote, false)
})
