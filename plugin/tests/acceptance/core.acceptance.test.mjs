// Independent acceptance tests for the pure core (QA / t4).
// Inputs use the real DSH 0.3.0-rc.4 event shapes captured from a live headless run; assertions are
// written from docs/IMPLEMENTATION_SPEC.md (AC-01..AC-28), not copied from the implementation tests.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Trace, correctionToolsReadFirst } from './_driver.mjs'
import { generateTypeScript } from '../../src/core/methods.js'
import { RESTRICT_CODE, META_BOUNDS, META_PRIOR, PENALTY_LEVEL_LABELS, EXPERIENCE_LEVEL_LABELS } from '../../src/core/constants.js'

const SID = 'qa-session-monthly-report'
const monthTools = month => [{ name: 'write_report', args: { month, path: `reports/${month}.md` } }]

/** Establish penalty pen_1 (remember) with a verifiable safeguard read_fields(table=v4). */
function establishPenalty(t, sid = SID) {
  t.cleanTurn(sid, 1, '生成11月月报', monthTools('11月'), { finalText: '初版完成' })
  t.startTurn(sid, 2, '不对，字段口径错了，请重做')
  const pushback = t.rawEvents[t.rawEvents.length - 1]
  t.tool(sid, 'read_fields', { table: 'v4' }, { durationMs: 100 })
  t.tool(sid, 'write_report', { month: '11月', table: 'v4', path: 'reports/11月.md' }, { durationMs: 150 })
  const fixed = t.assistant(sid, { text: '已按 v4 修正', dt: 4000 })
  t.endTurn(sid)
  const penalty = t.state.penalties[0]
  return { penalty, pushback, fixed }
}

/** A risky delivery episode (write_report only), optionally followed by a pushback turn that recurs the penalty. */
function deliveryEpisode(t, sid, turn, month) {
  return t.cleanTurn(sid, turn, `生成${month}月报`, monthTools(month), { finalText: `${month}月报初版`, finalDelayMs: 200 })
}
function correctionEpisode(t, sid, turn, month, { delayMs = 6000 } = {}) {
  t.startTurn(sid, turn, '不对，字段口径错了，请重做')
  t.clock.t += 6000 // realistic rework loss so estimated reminder cost stays below it
  t.exposeReminder(sid)
  t.tool(sid, 'write_report', { month, path: `reports/${month}.md` }, { durationMs: 150 })
  t.assistant(sid, { text: '已修正', dt: delayMs })
  t.endTurn(sid)
}

// ───────────────────────────── A. 感知、反驳、后果与默认定级 ─────────────────────────────

test('AC-02/06/07/08: real-shaped events project a conversation; only content pushback followed by real rework confirms a penalty', () => {
  const t = new Trace()
  t.cleanTurn(SID, 1, '生成11月月报', [{ name: 'write_report', args: { month: '11月', path: 'reports/nov.md' } }], { finalText: '初版完成' })
  const conv = t.state.conversations[0]
  assert.equal(conv.id, SID)
  assert.equal(conv.title, '生成11月月报')
  assert.equal(conv.titleSource, 'first-user')
  assert.equal(conv.taskAmount, 1)
  assert.equal(t.state.penalties.length, 0)

  // Pure tone / urgency: explicitly NOT a pushback and never a penalty.
  t.startTurn(SID, 2, '急死了，怎么这么慢，快点！')
  t.assistant(SID, { text: '好的', dt: 100 })
  t.endTurn(SID)
  assert.equal(t.state.pushbacks.length, 0)
  assert.equal(t.state.penalties.length, 0)

  // Plugin's own injected reminder must never count as a user message, task or pushback.
  t.startTurn(SID, 3, '生成12月月报')
  const inj = t.injectedNotice(SID, '【经验回执 NM-deadbeef】不对，错了，重做。这是插件注入的提醒。')
  assert.equal(inj.data.source.kind, 'neuro-memory')
  t.contextMessage(SID, '<system-reminder>runtime context</system-reminder>', { kind: 'runtime-context', form: 'snapshot' })
  t.tool(SID, 'write_report', { month: '12月', path: 'reports/dec.md' }, { durationMs: 200 })
  t.assistant(SID, { text: '12月月报初稿', dt: 300 })
  t.endTurn(SID)
  assert.equal(t.state.pushbacks.length, 0, 'injected neuro-memory / runtime-context text must not count as pushback')
  assert.equal(conv.taskAmount, 3, 'only real user turns count as tasks')
  assert.equal(conv.aggregates.pushbackCount, 0)

  // A real content pushback against the immediately preceding delivery, followed by explicit rework.
  t.startTurn(SID, 4, '不对，字段口径错了，请重做')
  const pbRecord = t.rawEvents[t.rawEvents.length - 1]
  assert.equal(pbRecord.data.source.kind, 'user')
  t.tool(SID, 'read_fields', { table: 'v4' }, { durationMs: 100 })
  const rewrite = t.tool(SID, 'write_report', { month: '12月', table: 'v4', path: 'reports/dec.md' }, { durationMs: 250 })
  const fixed = t.assistant(SID, { text: '已按 v4 修正', dt: 5000 })
  t.endTurn(SID)

  assert.equal(t.state.pushbacks.length, 1)
  const pb = t.state.pushbacks[0]
  assert.equal(pb.seq, pbRecord.seq)
  assert.equal(pb.quote, '不对，字段口径错了，请重做')
  assert.equal(pb.outcome, 'rework')
  assert.equal(pb.matchedRule, 'content-negation')
  assert.ok(pb.reworkMs >= 5000, 'rework time must come from real event timestamps')

  assert.equal(t.state.penalties.length, 1)
  const pen = t.state.penalties[0]
  assert.equal(pen.kind, 'user-rejection')
  assert.equal(pen.level, 'remember', 'new confirmed penalty defaults to 添加记忆级')
  assert.equal(PENALTY_LEVEL_LABELS[pen.level], '添加记忆级')
  assert.deepEqual(pen.trigger.toolNames, ['write_report'], 'culprit is the real modifying call that produced the rejected delivery')
  assert.equal(pen.consequence.userQuote, pb.quote)
  assert.equal(pen.consequence.pushbackSeq, pbRecord.seq)
  assert.equal(pen.consequence.reworkMs, fixed.seq ? fixed.time - pbRecord.time : -1)
  assert.equal(pen.consequence.redoCount, 1, 'only the modifying write is a redo, not the read')
  assert.deepEqual(pen.consequence.redoTargets, ['reports/dec.md'])
  assert.equal(pen.occurrenceCount, 1)
  assert.ok(pen.evidenceSeqs.includes(pbRecord.seq))
  assert.ok(pen.evidence.some(e => e.role === 'user' && e.seq === pbRecord.seq && e.text.includes('字段口径错了')))
  assert.ok(rewrite.attemptId)
  // Evidence can be traced back to raw sessionId+seq and raw text.
  const ev = t.evidence(SID)
  const pev = ev.penaltyPoints.find(p => p.id === pen.id)
  assert.equal(pev.facts.userQuote, pb.quote)
  assert.ok(pev.evidence.every(e => e.sessionId === SID && Number.isFinite(e.seq)))
  assert.ok(pev.history.some(h => h.kind === 'extract' && h.to === 'remember' && h.evidenceSeqs.includes(pbRecord.seq)))
  assert.ok(pev.inference.whyLevel.length > 0)
  assert.ok(pev.inference.safeguardBasis.includes('read_fields'))

  const row = t.snapshot().rows[0]
  assert.equal(row.conversationId, SID)
  assert.equal(row.pushbackCount, 1)
  assert.equal(row.problemCount, 1)
  assert.equal(row.penaltyPoints[0].levelLabel, '添加记忆级')
  assert.equal(row.taskAmount, 4)
  assert.equal(row.durationMs, conv.aggregates.durationMs)
})

test('AC-06/07: a pushback without rework counts as pushback only; a content pushback with rework confirmed; English rules work; a mere "算了" is not pushback', () => {
  const t = new Trace()
  t.startTurn(SID, 1, '改一下 README 标题')
  t.assistant(SID, { text: '未修改', dt: 50 })
  t.endTurn(SID)

  // "算了" / "不用了" are not pushbacks; "还是不行" + no following action is only a pushback.
  t.startTurn(SID, 2, '算了，不用了')
  t.assistant(SID, { text: '好的', dt: 50 })
  t.endTurn(SID)
  assert.equal(t.state.pushbacks.length, 0)

  t.startTurn(SID, 3, '还是不行')
  t.endTurn(SID, { kind: 'completed' }) // no assistant/tool action after pushback
  assert.equal(t.state.pushbacks.length, 1)
  assert.equal(t.state.pushbacks[0].outcome, 'no-rework')
  assert.equal(t.state.penalties.length, 0, 'no consequence → no penalty')
  assert.equal(t.snapshot().rows[0].pushbackCount, 1)
  assert.equal(t.snapshot().rows[0].problemCount, 0)

  // English explicit rejection in a correction turn after a delivery.
  t.cleanTurn(SID, 4, 'fix the README title', [{ name: 'edit_file', args: { path: 'README.md' } }], { finalText: 'done' })
  t.startTurn(SID, 5, "That's wrong, please redo it")
  t.tool(SID, 'edit_file', { path: 'README.md', content: '正确标题' }, { durationMs: 100 })
  t.assistant(SID, { text: 'fixed', dt: 800 })
  t.endTurn(SID)
  assert.equal(t.state.pushbacks.length, 2)
  assert.equal(t.state.pushbacks[1].matchedRule, 'content-en')
  assert.equal(t.state.penalties.length, 1)
  assert.equal(t.state.penalties[0].level, 'remember')
})

test('AC-06/08/09: a real tool failure confirmed only when retried/remedied/failed-turn; user cancel is not a penalty; no fixed severity fields', () => {
  const t = new Trace()
  const s2 = 'qa-session-release-check'
  // Failed once, then retried with the SAME parameters and succeeded → confirmed tool-failure penalty.
  t.startTurn(s2, 1, '运行发布检查')
  const fail = t.tool(s2, 'run_check', { environment: 'prod' }, { ok: false, error: 'exit code 2: tests failed', durationMs: 300 })
  const retry = t.tool(s2, 'run_check', { environment: 'prod' }, { ok: true, durationMs: 200 })
  t.assistant(s2, { text: '重试后通过', dt: 100 })
  t.endTurn(s2)
  assert.equal(t.state.penalties.length, 1)
  const pen = t.state.penalties[0]
  assert.equal(pen.kind, 'tool-failure')
  assert.equal(pen.level, 'remember')
  assert.match(pen.title, /run_check 失败/)
  assert.deepEqual(pen.trigger.toolNames, ['run_check'])
  assert.equal(pen.safeguard, undefined, 'same-parameter retry yields no verifiable prerequisite, so it can never become a restriction')
  assert.equal(pen.consequence.retryCount, 1)
  assert.equal(pen.consequence.redoCount, 1, 'retry of the failed tool is counted as a redo action')
  const lost = pen.consequence.timeLostMs
  assert.ok(lost >= 500, `timeLost includes failed duration + recovery interval (got ${lost})`)
  assert.equal(lost, fail.endedAt - fail.startedAt + (retry.endedAt - fail.endedAt))
  assert.ok(!('severity' in pen) && !('severityLevel' in pen), 'no fixed severity grade exists')
  const ep1 = t.state.episodes[0]
  assert.equal(ep1.work.metrics.firstPassClean, false)
  assert.equal(ep1.work.metrics.retryCount, 1)
  assert.equal(ep1.work.metrics.reworkMs, retry.endedAt - fail.endedAt, 'rework interval = failure end → recovery success end')
  assert.equal(t.evidence(s2).metrics.retryCount, 1)
  assert.equal(t.evidence(s2).metrics.firstPassRate.num, 0)
  assert.equal(t.evidence(s2).metrics.firstPassRate.den, 1)

  // A single failure with no retry/remedy and a completed turn is NOT a confirmed penalty.
  t.startTurn(s2, 2, '再运行一次')
  t.tool(s2, 'run_check', { environment: 'prod' }, { ok: false, error: 'exit code 2: tests failed', durationMs: 300 })
  t.assistant(s2, { text: '失败了', dt: 100 })
  t.endTurn(s2)
  assert.equal(t.state.penalties.length, 1)
  assert.equal(t.state.penalties[0].occurrenceCount, 1, 'unconfirmed failure must not add an occurrence')
  assert.equal(t.state.pushbacks.length, 0)

  // Same failure that ends the turn with an error IS confirmed.
  t.startTurn(s2, 3, '继续运行检查')
  t.tool(s2, 'run_check', { environment: 'prod' }, { ok: false, error: 'exit code 2: tests failed', durationMs: 300 })
  t.endTurn(s2, { kind: 'error', error: { message: 'turn failed' } })
  assert.equal(t.state.penalties[0].occurrenceCount, 2)
  const ep3 = t.state.episodes[2]
  assert.equal(ep3.status, 'error')
  assert.equal(t.state.penalties[0].level, 'remember')

  // User-cancelled turn with no tool error must not create a penalty.
  const s3 = 'qa-session-cancel'
  t.startTurn(s3, 1, '先做一件事')
  t.tool(s3, 'edit_file', { path: 'a.txt' }, { ok: true, durationMs: 100 })
  t.endTurn(s3, { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(t.state.penalties.filter(p => p.conversationId === s3).length, 0)
  assert.equal(t.state.episodes.find(e => e.conversationId === s3).status, 'aborted')
  assert.equal(t.state.pushbacks.length, 0)
})

// ───────────────────────────── B. 限制级、前提、重复经验、方法 ─────────────────────────────

test('AC-09/10/17: no-safeguard penalty never becomes a restriction even after many stable recurrences', () => {
  const t = new Trace()
  const sid = 'qa-no-safeguard'
  t.rejectedThenCorrected(sid, 1, 2, {
    taskText: '检查发布包',
    pushbackText: '不对，还是漏了校验，重做',
    firstTools: [{ name: 'run_check', args: { environment: 'prod' } }],
    secondTools: [{ name: 'run_check', args: { environment: 'prod' } }], // identical params → no prerequisite extractable
    correctionDelayMs: 5000,
  })
  assert.equal(t.state.penalties.length, 1)
  assert.equal(t.state.penalties[0].safeguard, undefined)
  let turn = 3
  for (let i = 0; i < 5; i += 1) {
    t.cleanTurn(sid, turn++, `检查发布包${'。'.repeat(0)}`, [{ name: 'run_check', args: { environment: 'prod' } }], { finalText: '交付' })
    t.startTurn(sid, turn++, '不对，还是漏了校验，重做')
    t.tool(sid, 'run_check', { environment: 'prod' }, { durationMs: 150 })
    t.assistant(sid, { text: '已修正', dt: 7000 })
    t.endTurn(sid)
    t.tick()
  }
  const pen = t.state.penalties[0]
  assert.equal(pen.level, 'remember')
  assert.equal(pen.occurrenceCount, 6)
  assert.ok(pen.occurrenceCount > 5, 'no fixed count threshold promoted it')
  assert.equal(t.state.policies.filter(p => p.kind === 'restriction').length, 0)
  assert.equal(t.state.evolutions.filter(e => e.kind === 'trial-start').length, 0)
})

test('AC-09/14/16: recurring evidence in the same cohort promotes remember→restriction trial only when stable; fading/high-variance history does not; single episode never', () => {
  // Stable history: every risky opportunity recurs, losses exceed proxy cost → promotion.
  const stable = new Trace()
  const a = 'qa-stable'
  establishPenalty(stable, a)
  const pen = stable.state.penalties[0]
  assert.equal(pen.cohortKey, '生成#月月报|write_report|tools-low', 'cohort = normalized task category + scale bucket')
  // Only one risky opportunity so far (delivery turn after policy creation) → never promote on a single event.
  deliveryEpisode(stable, a, 3, '12月')
  stable.tick()
  assert.equal(pen.level, 'remember', 'one opportunity must never trigger a level change')
  // RV-04/RV-01: the pushback correction's recurrence is attributed to the rejected delivery
  // turn 3. A second exposed, independently rejected delivery turn 5 gives n=2 recurred=2.
  correctionEpisode(stable, a, 4, '12月')
  stable.tick()
  assert.equal(pen.level, 'remember', 'one exposed opportunity is never enough (n>=2 required)')
  deliveryEpisode(stable, a, 5, '1月')
  correctionEpisode(stable, a, 6, '1月')
  stable.tick()
  assert.equal(pen.level, 'restrict')
  assert.equal(pen.trial, 'restrict-trial')
  const active = stable.state.policies.find(p => p.active && p.artifactId === pen.id)
  assert.equal(active.kind, 'restriction')
  assert.equal(active.trial, true)
  assert.ok(active.expiresAt > active.createdAt)
  assert.equal(active.expiresAt - active.createdAt, stable.state.meta.ttlBase.restrictionTrial)
  const evo = stable.state.evolutions.filter(e => e.kind === 'trial-start')
  assert.equal(evo.length, 1)
  assert.equal(evo[0].from, 'remember')
  assert.equal(evo[0].to, 'restrict')
  assert.ok(evo[0].metricsSnapshot.posterior && evo[0].metricsSnapshot.posterior.lo !== undefined, 'metrics snapshot with interval is stored')
  assert.ok(evo[0].metricsSnapshot.tail >= stable.state.meta.confidence)
  assert.ok(evo[0].evidenceSeqs.length > 0)

  // Fading recurrence: 6 risky opportunities in the same cohort with only 2 recurrences and a negative trend → no promotion.
  const fading = new Trace()
  const b = 'qa-fading'
  establishPenalty(fading, b)
  const p2 = fading.state.penalties[0]
  // Sequence of completed risky opportunities after the policy existed: [recur, none, recur, none, none, none].
  correctionEpisode(fading, b, 3, '12月')
  deliveryEpisode(fading, b, 4, '1月')
  correctionEpisode(fading, b, 5, '1月')
  deliveryEpisode(fading, b, 6, '2月')
  deliveryEpisode(fading, b, 7, '3月')
  deliveryEpisode(fading, b, 8, '4月')
  fading.tick()
  const epCount = fading.state.episodes.filter(e => e.cohortKey === p2.cohortKey && e.status === 'completed').length
  assert.equal(epCount, 8)
  assert.equal(p2.level, 'remember', 'many opportunities with fading outcomes must not promote')
  assert.equal(fading.state.policies.filter(p => p.kind === 'restriction').length, 0)
  assert.equal(fading.state.evolutions.filter(e => e.kind === 'trial-start').length, 0)
  // RV-01/RV-04: the final exposed, unrejected base episodes (1月/2月/3月/4月, turns 5-8? base only)
  // are the independent opportunities; correction turn 3 is not an independent opportunity.
  const statsPolicy = fading.state.policies.find(p => p.active && p.artifactId === p2.id)
  assert.ok(statsPolicy.stats.opportunities >= 3, 'only exposed original base episodes count as opportunities')
  assert.ok(statsPolicy.stats.opportunities < epCount, 'correction turns are not double counted as independent opportunities')
  assert.ok(statsPolicy.stats.recurred >= 1)
})

test('AC-10 (core matcher): restriction denies only the triggering call missing a verifiable prerequisite; prior success or corrected retry passes; other tasks pass', () => {
  const t = new Trace()
  const sid = 'qa-restrict'
  establishPenalty(t, sid)
  deliveryEpisode(t, sid, 3, '12月')
  correctionEpisode(t, sid, 4, '12月')
  deliveryEpisode(t, sid, 5, '1月')
  correctionEpisode(t, sid, 6, '1月')
  t.tick()
  const pen = t.state.penalties[0]
  assert.equal(pen.level, 'restrict')
  assert.deepEqual(pen.safeguard.requiresPrior[0].toolNames, ['read_fields'])
  assert.deepEqual(pen.safeguard.requiresPrior[0].argPatterns, [{ path: 'table', op: 'equals', value: 'v4' }])

  // New turn, same task category: culprit without prerequisite → deny, reason names the remedy.
  const occurrencesBeforeDeny = t.state.penalties[0].occurrenceCount
  t.startTurn(sid, 7, '生成1月月报')
  const denied = t.tool(sid, 'write_report', { month: '1月', path: 'reports/1月.md' }, { decision: 'auto' })
  assert.equal(denied.decision.kind, 'deny')
  assert.equal(denied.isError, true)
  assert.equal(denied.error.code, RESTRICT_CODE)
  assert.ok(denied.error.message.includes('限制级'))
  assert.ok(denied.error.message.includes('read_fields'))
  assert.ok(denied.error.message.includes('table=v4'))
  assert.ok(denied.error.message.includes('只打回本次调用'))
  assert.equal(denied.decision.penaltyId, pen.id)
  assert.equal(t.state.penalties[0].occurrenceCount, occurrencesBeforeDeny, 'plugin denial is not counted as a new system problem occurrence')

  // A wrong prerequisite value does not unlock.
  const wrongPrior = t.tool(sid, 'read_fields', { table: 'v3' }, { durationMs: 50 })
  assert.equal(wrongPrior.isError, false)
  const stillDenied = t.tool(sid, 'write_report', { month: '1月', path: 'reports/1月.md' }, { decision: 'auto' })
  assert.equal(stillDenied.decision.kind, 'deny', 'read_fields(table=v3) does not satisfy table=v4')

  // Correct prerequisite → retry passes and the tool body executes.
  const prior = t.tool(sid, 'read_fields', { table: 'v4' }, { durationMs: 60 })
  assert.equal(prior.decision.kind, 'allow')
  const allowed = t.tool(sid, 'write_report', { month: '1月', path: 'reports/1月.md' }, { decision: 'auto' })
  assert.equal(allowed.decision.kind, 'allow')
  assert.equal(allowed.isError, false)
  // A clean write in the same episode now succeeds normally.
  t.assistant(sid, { text: '1月月报已完成', dt: 200 })
  t.endTurn(sid)
  t.tick()
  const after = t.state.attempts.filter(a => a.episodeId === t.state.episodes.find(e => e.turn === 7 && e.conversationId === sid).id && a.decision?.kind === 'deny')
  assert.equal(after.length, 2)
  const formal = t.state.policies.find(p => p.active && p.artifactId === pen.id)
  assert.equal(formal.kind, 'restriction')
  assert.equal(formal.trial, false, 'two denials both corrected → formal restriction')
  const trialPolicy = t.state.policies.find(p => p.id === denied.decision.policyId)
  assert.ok(trialPolicy.stats.denied >= 2 && trialPolicy.stats.corrected >= 2)
  assert.ok(trialPolicy.renewedCount >= 1, 'a corrected denial is real effective use and renews TTL')

  // Different task category in the same session must never be denied even without any prior.
  t.startTurn(sid, 8, '整理会议纪要')
  const other = t.tool(sid, 'write_report', { month: '任意', path: 'notes/meeting.md' }, { decision: 'auto' })
  assert.equal(other.decision.kind, 'allow')
  t.assistant(sid, { text: '纪要已整理', dt: 100 })
  t.endTurn(sid)
  // Nested step (method body) is still subject to the restriction.
  t.startTurn(sid, 9, '生成2月月报')
  const nestedDeny = t.tool(sid, 'write_report', { month: '2月', path: 'reports/2月.md' }, { decision: 'auto', nested: true })
  assert.equal(nestedDeny.decision.kind, 'deny', 'nested method steps are subject to restrictions')
  t.endTurn(sid, { kind: 'completed' })
})

test('AC-11/12/13: only the second identical clean repeat in the same cohort creates an experience; cross-task never merges; parameterized repeat generates a real typed TS method', () => {
  const t = new Trace()
  const sid = 'qa-experience'
  // One clean occurrence only → no experience point, just a hidden candidate.
  t.cleanTurn(sid, 1, '生成11月月报', correctionToolsReadFirst('11月'), { finalText: '完成' })
  assert.equal(t.state.experiences.length, 0)
  assert.equal(t.snapshot().rows[0].experiencePoints.length, 0)
  assert.equal(Object.keys(t.state.experienceCandidates).length, 1)

  // Different task category with exactly the same tool sequence → must not merge.
  const other = 'qa-experience-other-task'
  t.cleanTurn(other, 1, '整理会议纪要', correctionToolsReadFirst('11月'), { finalText: '完成' })
  assert.equal(t.state.experiences.length, 0, 'cross-cohort occurrence must not count toward the monthly-report experience')
  assert.equal(Object.keys(t.state.experienceCandidates).length, 2)

  // Second clean identical occurrence in the same cohort → prompt-level trial experience.
  t.cleanTurn(sid, 2, '生成12月月报', correctionToolsReadFirst('12月'), { finalText: '完成' })
  assert.equal(t.state.experiences.length, 1)
  const exp = t.state.experiences[0]
  assert.equal(exp.level, 'prompt')
  assert.equal(EXPERIENCE_LEVEL_LABELS[exp.level], '提示词级')
  assert.equal(exp.status, 'trial')
  assert.equal(exp.repetitionCount, 2)
  assert.equal(exp.occurrences.length, 2)
  assert.ok(exp.occurrences[0].seqs.length === 2 && exp.occurrences[1].seqs.length === 2)
  assert.deepEqual(exp.stepPattern.map(s => s.tool), ['read_fields', 'write_report'])
  const policy0 = t.state.policies.find(p => p.active && p.artifactId === exp.id)
  assert.equal(policy0.kind, 'reminder')
  assert.equal(policy0.trial, true)
  assert.ok(t.state.evolutions.some(e => e.kind === 'extract' && e.artifactId === exp.id && e.to === 'prompt'))

  // Reminder rendered for this cohort → committed as a real runtime-context message → confirmed delivered.
  t.startTurn(sid, 3, '生成1月月报')
  const reminder = t.engine.renderReminders(sid, t.now())
  assert.match(reminder, /【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(reminder, /read_fields → write_report/)
  assert.match(reminder, /已真实成功 2 次/)
  assert.ok(reminder.length <= 220)
  const delivery = t.state.deliveries.at(-1)
  assert.equal(delivery.status, 'rendered')
  assert.equal(delivery.deliveredSeq, null)
  const committed = t.contextMessage(sid, reminder)
  assert.equal(t.state.deliveries.at(-1).status, 'delivered')
  assert.equal(t.state.deliveries.at(-1).deliveredSeq, committed.seq)
  // Same episode re-assembly returns the same receipt and does not create a duplicate exposure.
  const before = t.state.deliveries.length
  assert.equal(t.engine.renderReminders(sid, t.now()), reminder)
  assert.equal(t.state.deliveries.length, before)
  // Execute the repeated pattern → observably adopted.
  t.tool(sid, 'read_fields', { table: 'v4' })
  t.tool(sid, 'write_report', { month: '1月', table: 'v4', path: 'reports/monthly.md' })
  t.assistant(sid, { text: '1月已完成', dt: 150 })
  t.endTurn(sid)
  assert.equal(t.state.deliveries.find(d => d.id === delivery.id).status, 'adopted')
  assert.equal(t.state.experiences[0].occurrences.length, 3)

  // Adoption unlocks the parameterized method trial (either at episode analysis or on the next tick).
  t.tick()
  const expNow = t.state.experiences[0]
  assert.equal(expNow.level, 'method')
  assert.equal(EXPERIENCE_LEVEL_LABELS[expNow.level], '带参 TS 方法级')
  assert.equal(expNow.status, 'trial')
  const methodPolicy = t.state.policies.find(p => p.active && p.kind === 'method' && p.artifactId === expNow.id)
  assert.ok(methodPolicy, 'method policy must be active')
  assert.equal(methodPolicy.trial, true)
  const spec = methodPolicy.methodSpec
  assert.equal(spec.experienceId, expNow.id)
  assert.equal(spec.version, 1)
  assert.ok(spec.registeredToolName.startsWith('neuro_'))
  assert.deepEqual(spec.params.map(p => ({ name: p.name, type: p.type, argPath: p.argPath })), [{ name: 'month', type: 'string', argPath: 'month' }])
  assert.deepEqual(spec.steps.map(s => s.tool), ['read_fields', 'write_report'])
  // The generated file is real TypeScript source with named typed params, steps and evidence.
  const ts = generateTypeScript(spec)
  assert.match(ts, /export interface NeuroMethodParams \{\s*month: string\s*\}/)
  assert.match(ts, /export interface NeuroToolInvoker \{/)
  assert.match(ts, /export async function run[A-Za-z0-9_]+\(params: NeuroMethodParams, tools: NeuroToolInvoker\): Promise<unknown\[\]>/)
  assert.match(ts, /tools\.call\("read_fields", \{\s*table: "v4",?\s*\}\)/)
  assert.match(ts, /tools\.call\("write_report", \{\s*month: params\.month,\s*table: "v4",\s*path: "reports\/monthly\.md",?\s*\}\)/)
  assert.ok(ts.includes(exp.id), 'evidence/version comment names the experience')
  assert.ok(ts.includes('Evidence: ep_1, ep_2') || /Evidence: ep_\d+/.test(ts))
  assert.ok(spec.tsHash && spec.tsHash.length > 0)
  assert.equal(spec.tsFile, `methods/${exp.id}/v1.ts`)
  // Runtime binding + strict parameter validation.
  const ok = t.engine.prepareMethodInvocation(methodPolicy, { month: '2月' })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.steps.map(s => s.args), [{ table: 'v4' }, { month: '2月', table: 'v4', path: 'reports/monthly.md' }])
  assert.equal(t.engine.prepareMethodInvocation(methodPolicy, {}).ok, false, 'missing required param')
  assert.equal(t.engine.prepareMethodInvocation(methodPolicy, { month: 2 }).ok, false, 'wrong type')
  assert.equal(t.engine.prepareMethodInvocation(methodPolicy, { month: '2月', extra: true }).ok, false, 'unknown param')
  assert.deepEqual(t.engine.activeMethodPolicies(t.now()).map(p => p.id), [methodPolicy.id])
  const ev = t.evidence(sid)
  assert.equal(ev.experiencePoints[0].method.registeredToolName, spec.registeredToolName)
  assert.equal(ev.experiencePoints[0].method.params[0].name, 'month')
  assert.ok(ev.experiencePoints[0].history.some(h => h.kind === 'method-generated'))
  // The cross-task candidate is still only a candidate: never merged, never shown as an experience.
  assert.equal(t.state.experiences.length, 1)
})

test('AC-12: identical parameters never become a parameterized method; no method trial is created', () => {
  const t = new Trace()
  const sid = 'qa-identical-params'
  t.cleanTurn(sid, 1, '生成11月月报', [{ name: 'read_fields', args: { table: 'v4' } }, { name: 'write_report', args: { table: 'v4', path: 'reports/fixed.md' } }])
  t.cleanTurn(sid, 2, '生成12月月报', [{ name: 'read_fields', args: { table: 'v4' } }, { name: 'write_report', args: { table: 'v4', path: 'reports/fixed.md' } }])
  const exp = t.state.experiences[0]
  assert.equal(exp.level, 'prompt')
  t.startTurn(sid, 3, '生成1月月报')
  const reminder = t.engine.renderReminders(sid, t.now())
  t.contextMessage(sid, reminder)
  t.tool(sid, 'read_fields', { table: 'v4' })
  t.tool(sid, 'write_report', { table: 'v4', path: 'reports/fixed.md' })
  t.assistant(sid, { text: '完成', dt: 100 })
  t.endTurn(sid)
  t.tick()
  assert.equal(t.state.experiences[0].level, 'prompt')
  assert.equal(t.state.policies.filter(p => p.kind === 'method').length, 0)
  assert.equal(t.state.experiences[0].lastMethodCandidate?.ok, false)
  assert.match(t.state.experiences[0].lastMethodCandidate.reason, /没有可参数化的输入/)
})

test('AC-12: clean sequences with failed tool results, pushback, or plugin denials are not experience occurrences', () => {
  const t = new Trace()
  const sid = 'qa-not-clean'
  // Turn with a failed tool → not clean.
  t.startTurn(sid, 1, '生成11月月报')
  t.tool(sid, 'read_fields', { table: 'v4' })
  t.tool(sid, 'write_report', { month: '11月' }, { ok: false, error: 'disk full' })
  t.assistant(sid, { text: '失败', dt: 100 })
  t.endTurn(sid)
  // Turn with an error recovered by a successful retry of the same tool: still has a confirmed penalty → not clean.
  t.startTurn(sid, 2, '再试一次生成11月月报')
  t.tool(sid, 'read_fields', { table: 'v4' })
  t.tool(sid, 'write_report', { month: '11月' }, { ok: false, error: 'disk full', durationMs: 50 })
  t.tool(sid, 'write_report', { month: '11月' }, { ok: true, durationMs: 50 })
  t.assistant(sid, { text: '成功', dt: 100 })
  t.endTurn(sid)
  // Two clean turns of a *different* pattern are needed; the dirty ones above must not have counted.
  t.cleanTurn(sid, 3, '生成12月月报', correctionToolsReadFirst('12月'))
  assert.equal(t.state.experiences.length, 0, 'only one clean occurrence exists so far')
  t.cleanTurn(sid, 4, '生成1月月报', correctionToolsReadFirst('1月'))
  assert.equal(t.state.experiences.length, 1)
  assert.equal(t.state.experiences[0].repetitionCount, 2)
  for (const occ of t.state.experiences[0].occurrences) {
    const ep = t.state.episodes.find(e => e.id === occ.episodeId)
    assert.equal(ep.work.metrics.firstPassClean, true)
    assert.ok([3, 4].includes(ep.turn))
  }
})

// ───────────────────────────── C. 指标、TTL、淘汰、恢复、元策略 ─────────────────────────────

test('AC-15: fixed metric formulas (first-pass, retry, rework merge, adoption, false-positive, cost) are computed from real events only; open/aborted excluded from rate denominators', () => {
  const t = new Trace()
  const sid = 'qa-metrics'
  // Ep1: clean completed.
  t.cleanTurn(sid, 1, '生成11月月报', [{ name: 'write_report', args: { month: '11月', path: 'r/11.md' } }], { finalText: '完成', usage: { inputTokens: 100, outputTokens: 20 } })
  // Ep2: tool failure + retry success (penalty, rework = recovery interval, retryCount 1).
  t.startTurn(sid, 2, '生成12月月报')
  t.tool(sid, 'write_report', { month: '12月', path: 'r/12.md' }, { ok: false, error: 'EACCES denied', durationMs: 300 })
  t.tool(sid, 'write_report', { month: '12月', path: 'r/12.md' }, { ok: true, durationMs: 200 })
  t.assistant(sid, { text: '重试成功', dt: 900 })
  t.endTurn(sid)
  // Ep3: user pushback → rework interval overlaps nothing else; redoCount counts modifying calls.
  t.startTurn(sid, 3, '不对，内容不符合要求，重做')
  t.tool(sid, 'write_report', { month: '12月', path: 'r/12.md', table: 'v4' }, { durationMs: 100 })
  t.tool(sid, 'write_report', { month: '12月', path: 'r/12.md', table: 'v4' }, { durationMs: 100 }) // same target twice = 2 redo actions, 1 target
  t.assistant(sid, { text: '已重做', dt: 2000 })
  t.endTurn(sid)
  // Ep4: aborted — kept in durations and task count, excluded from first-pass/recurrence denominators.
  t.startTurn(sid, 4, '生成1月月报')
  t.tool(sid, 'write_report', { month: '1月', path: 'r/1.md' }, { durationMs: 250 })
  t.endTurn(sid, { kind: 'aborted', reason: { kind: 'user' } })
  // Ep5: still open — displayed with elapsed time, not in denominators.
  t.startTurn(sid, 5, '生成2月月报')
  t.advance(800)

  const state = t.state
  const metrics = t.engine.evidence(sid, t.now()).metrics
  const episodes = state.episodes.filter(e => e.conversationId === sid)
  assert.equal(episodes.length, 5)
  assert.equal(episodes[3].status, 'aborted')
  assert.equal(episodes[4].status, 'open')
  // firstPassRate denominator = completed only = ep1, ep2, ep3.
  assert.equal(metrics.firstPassRate.den, 3)
  assert.equal(metrics.firstPassRate.num, 1)
  assert.equal(metrics.firstPassRate.value, 1 / 3)
  assert.equal(metrics.recurrence.n, 3)
  assert.equal(metrics.recurrence.recurred, 2)
  // conversation problem count = confirmed penalty occurrences (ep2 failure + ep3 pushback = 2).
  assert.equal(metrics.problemCount, 2)
  assert.equal(metrics.pushbackCount, 1)
  // retryCount: ep2 has a same-tool retry → 1; ep3's repeated writes after a pushback are redo, not retry.
  assert.equal(metrics.retryCount, 1)
  const ep2 = episodes[1]
  assert.equal(ep2.work.metrics.retryCount, 1)
  assert.equal(ep2.work.metrics.reworkMs, ep2.work.rootCalls.length && (() => {
    const failAttempt = state.attempts.find(a => a.toolName === 'write_report' && a.episodeId === ep2.id && a.isError === true)
    const okAttempt = state.attempts.find(a => a.toolName === 'write_report' && a.episodeId === ep2.id && a.isError === false)
    return okAttempt.endedAt - failAttempt.endedAt
  })())
  const ep3 = episodes[2]
  const pushback = state.pushbacks.find(pb => pb.episodeId === ep3.id)
  assert.equal(ep3.work.metrics.reworkMs, ep3.work.metrics.mergedReworkIntervals.reduce((s, i) => s + i.end - i.start, 0))
  assert.ok(ep3.work.metrics.reworkMs >= 2000)
  assert.ok(pushback.reworkMs >= 2000)
  // Redo scope: the two writes after the pushback, deduplicated to one target.
  assert.equal(ep3.work.metrics.redoCount, 2)
  assert.deepEqual(ep3.work.metrics.redoTargets, ['r/12.md'])
  const pen3 = state.penalties.find(p => p.kind === 'user-rejection')
  assert.equal(pen3.consequence.redoCount, 2)
  // Conversation duration = sum of closed episode durations + elapsed of the open episode.
  const sumClosed = episodes.filter(e => e.status !== 'open').reduce((s, e) => s + e.durationMs, 0)
  assert.equal(metrics.durationMs, sumClosed + (t.now() - episodes[4].startedAt))
  // usage tokens come from real assistant messages only when provided.
  assert.equal(metrics.cost.usageTotalTokens, 120)
  assert.equal(metrics.cost.usageKnown, true)
  // No reminders were delivered/rendered here → adoption & false-positive have no sample and are null, not invented.
  assert.equal(metrics.adoption.n, 0)
  assert.equal(metrics.adoption.value, null)
  assert.equal(metrics.falsePositive.n, 0)
  assert.equal(metrics.falsePositive.value, null)
  // Snapshot row numbers equal the evidence numbers (single source of truth).
  const row = t.snapshot(t.now()).rows[0]
  assert.equal(row.problemCount, metrics.problemCount)
  assert.equal(row.pushbackCount, metrics.pushbackCount)
  assert.equal(row.reworkMs, metrics.reworkMs)
  assert.equal(row.durationMs, metrics.durationMs)
  assert.equal(row.taskAmount, episodes.length)
})

test('AC-17/18: restriction trial → formal → TTL demote → retire; raw evidence preserved; later same-signature recurrence restores as a remember trial', () => {
  const t = new Trace()
  const sid = 'qa-lifecycle'
  establishPenalty(t, sid)
  deliveryEpisode(t, sid, 3, '12月')
  correctionEpisode(t, sid, 4, '12月')
  deliveryEpisode(t, sid, 5, '1月')
  correctionEpisode(t, sid, 6, '1月')
  t.tick()
  const pen = t.state.penalties[0]
  assert.equal(pen.level, 'restrict')
  const trial = t.state.policies.find(p => p.active && p.kind === 'restriction')
  assert.equal(trial.trial, true)
  const ttlBefore = trial.expiresAt

  // Two denials, both corrected by the scripted "model" → formal restriction.
  for (const [turn, month] of [[7, '1月'], [8, '2月']]) {
    t.startTurn(sid, turn, `生成${month}月报`)
    const d1 = t.tool(sid, 'write_report', { month, path: `reports/${month}.md` }, { decision: 'auto' })
    assert.equal(d1.decision.kind, 'deny')
    t.tool(sid, 'read_fields', { table: 'v4' })
    const ok = t.tool(sid, 'write_report', { month, path: `reports/${month}.md` }, { decision: 'auto' })
    assert.equal(ok.decision.kind, 'allow')
    t.assistant(sid, { text: '已完成', dt: 150 })
    t.endTurn(sid)
    t.tick()
  }
  const formal = t.state.policies.find(p => p.active && p.artifactId === pen.id)
  assert.equal(formal.kind, 'restriction')
  assert.equal(formal.trial, false)
  assert.ok(formal.expiresAt > ttlBefore, 'formal restriction has a longer TTL than the trial')
  assert.equal(formal.expiresAt - formal.createdAt, t.state.meta.ttlBase.restrictionFormal)
  assert.ok(t.state.evolutions.some(e => e.kind === 'promote' && e.artifactId === pen.id && e.from === 'restrict' && e.to === 'restrict'))
  assert.ok(t.state.policies.find(p => p.id === trial.id).renewedCount >= 1, 'corrected denials renewed the trial before promotion')
  assert.ok(t.state.evolutions.some(e => e.kind === 'renew' && e.artifactId === pen.id))

  const evidenceBefore = JSON.stringify(pen.evidence)
  const rawBefore = { events: t.rawEvents.length, attempts: t.rawAttempts.length, occurrences: pen.occurrenceCount, evolutions: t.state.evolutions.length }

  // TTL expiry with no effective use → demote to remember, never delete.
  t.advance(formal.expiresAt - t.now() + 1000)
  t.tick()
  const demoted = t.state.policies.find(p => p.active && p.artifactId === pen.id)
  assert.equal(demoted.kind, 'reminder')
  assert.equal(pen.level, 'remember')
  assert.equal(pen.status, 'active')
  assert.ok(t.state.evolutions.some(e => e.kind === 'demote' && e.artifactId === pen.id && e.from === 'restrict' && e.to === 'remember'))
  // Expired restriction no longer denies.
  t.startTurn(sid, 9, '生成3月月报')
  const nowAllowed = t.tool(sid, 'write_report', { month: '3月', path: 'reports/3月.md' }, { decision: 'auto' })
  assert.equal(nowAllowed.decision.kind, 'allow', 'after TTL demotion the restriction is no longer enforced')
  // BUT that completed clean write is a risky opportunity with no recurrence, and completes the turn:
  t.assistant(sid, { text: '已完成', dt: 100 })
  t.endTurn(sid)
  // At next expiry, the remember policy has no recurrence and no adopted use → retired.
  const reminder = t.state.policies.find(p => p.active && p.artifactId === pen.id)
  t.advance(reminder.expiresAt - t.now() + 1000)
  t.tick()
  assert.equal(pen.status, 'retired')
  assert.equal(pen.level, 'remember')
  assert.equal(t.state.policies.filter(p => p.active && p.artifactId === pen.id).length, 0)
  assert.ok(t.state.evolutions.some(e => e.kind === 'retire' && e.artifactId === pen.id))
  // Raw evidence and history are intact.
  assert.equal(JSON.stringify(pen.evidence), evidenceBefore)
  assert.ok(t.rawEvents.length >= rawBefore.events)
  assert.ok(t.rawAttempts.length >= rawBefore.attempts)
  assert.ok(t.state.evolutions.length > rawBefore.evolutions)
  assert.ok(t.state.penalties.includes(pen))
  // Retired penalty produces no penalty reminder text (an unrelated experience reminder may remain).
  t.startTurn(sid, 10, '生成4月月报')
  assert.equal(t.engine.renderReminders(sid, t.now()).includes('用户退回'), false)
  t.tool(sid, 'write_report', { month: '4月', path: 'reports/4月.md' }, { durationMs: 150 })
  t.assistant(sid, { text: '初版', dt: 150 })
  t.endTurn(sid)

  // Later confirmed recurrence of the same signature → restored as a REMEMBER trial (not directly restrict).
  correctionEpisode(t, sid, 11, '4月')
  // correctionEpisode joins a previous delivery episode; the open turn 10 is the rejected delivery.
  const restored = t.state.penalties[0]
  assert.equal(restored.status, 'active')
  assert.equal(restored.level, 'remember')
  assert.ok(restored.occurrenceCount >= rawBefore.occurrences + 1)
  assert.ok(t.state.evolutions.some(e => e.kind === 'restore' && e.artifactId === pen.id && e.from === 'retired' && e.to === 'remember'))
  const rp = t.state.policies.find(p => p.active && p.artifactId === pen.id)
  assert.equal(rp.kind, 'reminder')
  assert.equal(rp.trial, true)
  assert.equal(pen.safeguard?.requiresPrior?.[0]?.toolNames?.[0], 'read_fields')
})

test('AC-17/19: restriction false positives demote automatically and feed meta mis-promotion; meta updates are bounded and logged with before/after', () => {
  const t = new Trace()
  const sid = 'qa-false-positive'
  establishPenalty(t, sid)
  deliveryEpisode(t, sid, 3, '12月')
  correctionEpisode(t, sid, 4, '12月')
  deliveryEpisode(t, sid, 5, '1月')
  correctionEpisode(t, sid, 6, '1月')
  t.tick()
  const pen = t.state.penalties[0]
  assert.equal(pen.level, 'restrict')
  const trial = t.state.policies.find(p => p.active && p.kind === 'restriction')
  const metaBefore = JSON.parse(JSON.stringify(t.state.meta))
  // RV-08(b): a same-cohort clean episode AFTER the policy exists, with the same tool + argument
  // shape succeeding while the prerequisite is NOT satisfied, is the unconstrained-control proof
  // that the rule is too broad. (Old "not corrected but completed" proxy was removed.)
  t.cleanTurn(sid, 41, '生成12月月报', [{ name: 'write_report', args: { month: '12月', path: 'reports/12月.md' } }], { finalText: '正常完成' })

  // Two denials that are NOT corrected; each is classified false-positive by the control above.
  for (const [turn, month] of [[7, '1月'], [8, '2月']]) {
    t.startTurn(sid, turn, `生成${month}月报`)
    const d = t.tool(sid, 'write_report', { month, path: `reports/${month}.md` }, { decision: 'auto' })
    assert.equal(d.decision.kind, 'deny')
    t.assistant(sid, { text: '那就不生成了', dt: 150 })
    t.endTurn(sid)
    t.tick()
  }
  assert.equal(pen.level, 'remember', 'high false-positive posterior must demote the restriction')
  const reminder = t.state.policies.find(p => p.active && p.artifactId === pen.id)
  assert.equal(reminder.kind, 'reminder')
  assert.equal(t.state.meta.errorStats.misPromote.alpha, metaBefore.errorStats.misPromote.alpha + 1)
  assert.ok(t.state.meta.errorStats.pendingMisPromote >= 1)
  assert.ok(t.state.evolutions.some(e => e.kind === 'demote' && e.artifactId === pen.id && /误报/.test(e.reason)))

  // Meta update: accumulate enough pending mis-promotion evidence, then let the autonomous tick adjust.
  t.state.meta.errorStats.misPromote = { alpha: 7, beta: 10 }
  t.state.meta.errorStats.pendingMisPromote = 1
  const before = JSON.parse(JSON.stringify(t.state.meta))
  t.tick()
  const after = t.state.meta
  const adj = t.state.evolutions.filter(e => e.kind === 'meta-adjust').at(-1)
  assert.ok(adj, 'meta adjustment must be logged as an evolution event')
  assert.equal(adj.metaBefore.strictness, before.strictness)
  assert.equal(adj.metaAfter.strictness, after.strictness)
  assert.ok(after.strictness > before.strictness)
  assert.ok(after.confidence > before.confidence)
  assert.ok(after.margin > before.margin)
  assert.ok(after.ttlBase.restrictionTrial < before.ttlBase.restrictionTrial)
  assert.equal(after.errorStats.pendingMisPromote, 0)
  // Bounds hold even after many tighten/loosen adjustments.
  for (let i = 0; i < 200; i += 1) t.engine._adjustMeta(t.now(), 'tighten', 'QA bound probe', {})
  assert.ok(after.strictness <= META_BOUNDS.strictness[1] && after.strictness >= META_BOUNDS.strictness[0])
  assert.ok(after.confidence <= META_BOUNDS.confidence[1] && after.confidence >= META_BOUNDS.confidence[0])
  assert.ok(after.margin <= META_BOUNDS.margin[1] && after.margin >= META_BOUNDS.margin[0])
  assert.ok(after.ttlBase.restrictionTrial >= META_BOUNDS.ttlMinMs)
  assert.ok(after.ttlBase.remember >= META_BOUNDS.ttlMinMs && after.ttlBase.remember <= META_BOUNDS.rememberTtlMaxMs)
  for (let i = 0; i < 500; i += 1) t.engine._adjustMeta(t.now(), 'loosen', 'QA bound probe', {})
  assert.ok(after.strictness >= META_BOUNDS.strictness[0])
  assert.ok(after.confidence >= META_BOUNDS.confidence[0])
  assert.ok(after.margin >= META_BOUNDS.margin[0])
  assert.ok(after.ttlBase.remember <= META_BOUNDS.rememberTtlMaxMs)
  assert.ok(after.ttlBase.restrictionTrial <= after.ttlBase.remember)
  for (let i = 0; i < 500; i += 1) t.engine._adjustMeta(t.now(), 'extend', 'QA bound probe', {})
  assert.ok(after.ttlBase.method >= META_BOUNDS.ttlMinMs && after.ttlBase.method <= META_BOUNDS.methodTtlMaxMs)
  assert.equal(after.version, before.version + 1 + 200 + 500 + 500)
  assert.equal(t.state.meta.confidence < 1 && t.state.meta.confidence > 0, true)
})

test('AC-17/18 experience lifecycle: prompt adoption→formal, method trial→formal via real calls, method failure→uncollected, TTL demo, retire, restore', () => {
  // --- helper: drive a session to a method-trial experience using real reminder/adoption flow.
  function toMethodTrial() {
    const t = new Trace()
    const sid = 'qa-exp-life'
    t.cleanTurn(sid, 1, '生成11月月报', correctionToolsReadFirst('11月'))
    t.cleanTurn(sid, 2, '生成12月月报', correctionToolsReadFirst('12月'))
    t.startTurn(sid, 3, '生成1月月报')
    const reminder = t.engine.renderReminders(sid, t.now())
    t.contextMessage(sid, reminder)
    t.tool(sid, 'read_fields', { table: 'v4' })
    t.tool(sid, 'write_report', { month: '1月', table: 'v4', path: 'reports/monthly.md' })
    t.assistant(sid, { text: '完成', dt: 200 })
    t.endTurn(sid)
    t.tick()
    const exp = t.state.experiences[0]
    assert.equal(exp.level, 'method')
    const policy = t.state.policies.find(p => p.active && p.kind === 'method')
    return { t, sid, exp, policy }
  }

  // 1) Method trial with 5 successful real own-tool calls in clean episodes → formal method.
  {
    const { t, sid, exp, policy } = toMethodTrial()
    const toolName = policy.methodSpec.registeredToolName
    for (let i = 0; i < 5; i += 1) {
      const turn = 4 + i
      t.startTurn(sid, turn, `生成${i + 2}月月报`)
      const attemptId = t.engine._newAttemptId()
      const args = { month: `${i + 2}月` }
      const start = { kind: 'tool-attempt', id: attemptId, sessionId: sid, callId: `method_${i}`, toolName, argumentsRaw: args, startedAt: t.now() + 1, observedAt: t.now() + 1, ownTool: true, decision: { kind: 'allow' }, phase: 'start' }
      t.engine.ingestAttempt(start, t.now() + 1)
      t.advance(20)
      t.engine.ingestAttempt({ ...start, phase: 'final', endedAt: t.now(), durationMs: 20, isError: false }, t.now())
      t.assistant(sid, { text: '方法已完成', dt: 20 })
      t.endTurn(sid)
      t.tick()
    }
    assert.equal(exp.level, 'method')
    assert.equal(exp.status, 'active')
    const formal = t.state.policies.find(p => p.active && p.kind === 'method' && p.artifactId === exp.id)
    assert.equal(formal.trial, false)
    assert.ok(formal.expiresAt > policy.expiresAt)
    assert.ok(policy.stats.calls >= 5 && policy.stats.successes >= 5, 'the trial policy recorded the real calls it evaluated')
    assert.ok(t.state.evolutions.some(e => e.kind === 'promote' && e.artifactId === exp.id && e.to === 'method' && e.trial === false))
  }

  // 1b) TTL expiry of a trial with zero calls → demote to prompt trial (old TS/evidence kept).
  {
    const { t, exp, policy } = toMethodTrial()
    const evolutionsBefore = t.state.evolutions.length
    t.advance(policy.expiresAt - t.now() + 1000)
    t.tick()
    assert.equal(exp.level, 'prompt')
    assert.equal(exp.status, 'trial')
    assert.equal(t.state.policies.filter(p => p.active && p.kind === 'method').length, 0)
    assert.ok(t.state.evolutions.slice(evolutionsBefore).some(e => e.kind === 'demote' && e.artifactId === exp.id && e.from === 'method' && e.to === 'prompt'))
    assert.ok(t.state.evolutions.some(e => e.kind === 'method-generated' && e.artifactId === exp.id))
    assert.equal(t.engine.activeMethodPolicies(t.now()).length, 0)
  }

  // 1c) Formal method TTL with zero calls → uncollected (retired), original history preserved.
  {
    const { t, sid, exp, policy } = toMethodTrial()
    const toolName = policy.methodSpec.registeredToolName
    for (let i = 0; i < 5; i += 1) {
      t.startTurn(sid, 4 + i, `生成${i + 2}月月报`)
      const id = t.engine._newAttemptId()
      const base = { kind: 'tool-attempt', id, sessionId: sid, callId: `m${i}`, toolName, argumentsRaw: { month: 'x' }, startedAt: t.now() + 1, observedAt: t.now() + 1, ownTool: true, decision: { kind: 'allow' } }
      t.engine.ingestAttempt({ ...base, phase: 'start' }, t.now() + 1)
      t.advance(10)
      t.engine.ingestAttempt({ ...base, phase: 'final', endedAt: t.now(), durationMs: 10, isError: false }, t.now())
      t.assistant(sid, { text: '方法完成', dt: 10 })
      t.endTurn(sid)
      t.tick()
    }
    const formal = t.state.policies.find(p => p.active && p.kind === 'method' && p.artifactId === exp.id)
    assert.equal(formal.trial, false)
    const evo = t.state.evolutions.length
    t.advance(formal.expiresAt - t.now() + 1000)
    t.tick()
    assert.equal(exp.level, 'uncollected')
    assert.equal(exp.status, 'retired')
    assert.equal(t.state.policies.filter(p => p.active && p.kind === 'method').length, 0)
    assert.ok(t.state.evolutions.slice(evo).some(e => e.kind === 'method-retired' && e.to === 'uncollected'))
    assert.ok(exp.evidenceSeqs.length > 0 && exp.occurrences.length >= 3, 'experience evidence kept after retiring')
  }

  // 1d) Method trial whose real calls all fail → uncollected immediately, tool no longer active.
  {
    const { t, sid, exp, policy } = toMethodTrial()
    const toolName = policy.methodSpec.registeredToolName
    for (let i = 0; i < 2; i += 1) {
      t.startTurn(sid, 4 + i, `生成${i + 2}月月报`)
      const id = t.engine._newAttemptId()
      const base = { kind: 'tool-attempt', id, sessionId: sid, callId: `mf${i}`, toolName, argumentsRaw: { month: 'x' }, startedAt: t.now() + 1, observedAt: t.now() + 1, ownTool: true, decision: { kind: 'allow' } }
      t.engine.ingestAttempt({ ...base, phase: 'start' }, t.now() + 1)
      t.advance(10)
      t.engine.ingestAttempt({ ...base, phase: 'final', endedAt: t.now(), durationMs: 10, isError: true, error: { message: 'step failed' } }, t.now())
      t.assistant(sid, { text: '方法失败', dt: 10 })
      t.endTurn(sid)
      t.tick()
    }
    assert.equal(exp.level, 'uncollected')
    assert.equal(exp.status, 'retired')
    assert.ok(t.state.evolutions.some(e => e.kind === 'method-retired' && e.to === 'uncollected' && /全部失败/.test(e.reason)))
    assert.equal(t.engine.activeMethodPolicies(t.now()).length, 0)
    assert.ok(t.state.evolutions.some(e => e.kind === 'method-generated'))
  }

  // 1e) Prompt-level reminder TTL with no adoption → uncollected; a later clean repeat restores prompt trial.
  {
    const t = new Trace()
    const sid = 'qa-exp-ttl'
    t.cleanTurn(sid, 1, '生成11月月报', correctionToolsReadFirst('11月'))
    t.cleanTurn(sid, 2, '生成12月月报', correctionToolsReadFirst('12月'))
    const exp = t.state.experiences[0]
    assert.equal(exp.level, 'prompt')
    const promptPolicy = t.state.policies.find(p => p.active && p.artifactId === exp.id)
    // Two delivered reminders that are never followed by the pattern → no adoption → uncollected.
    for (let i = 0; i < 2; i += 1) {
      t.startTurn(sid, 3 + i, `生成${i + 2}月月报`)
      const reminder = t.engine.renderReminders(sid, t.now())
      t.contextMessage(sid, reminder)
      t.tool(sid, 'write_report', { month: `${i + 2}月`, path: `reports/x${i}.md` })
      t.assistant(sid, { text: '另一种做法', dt: 100 })
      t.endTurn(sid)
      t.tick()
    }
    assert.equal(exp.level, 'uncollected')
    assert.equal(exp.status, 'retired')
    assert.equal(t.state.policies.filter(p => p.active && p.artifactId === exp.id).length, 0)
    assert.equal(t.engine.renderReminders(sid + '-none', t.now()), '')
    // Later clean repeat of the same pattern in the same cohort → restored as prompt trial.
    t.cleanTurn(sid, 6, '生成8月月报', correctionToolsReadFirst('8月'))
    assert.equal(exp.status, 'trial')
    assert.equal(exp.level, 'prompt')
    assert.ok(exp.repetitionCount >= 1)
    assert.ok(t.state.evolutions.some(e => e.kind === 'restore' && e.artifactId === exp.id && e.from === 'retired' && e.to === 'prompt'))
    assert.ok(t.state.policies.some(p => p.active && p.kind === 'reminder' && p.artifactId === exp.id && p.trial === true))
  }
})

test('AC-13/17: TS artifact generation is real, deterministic, versioned and does not overwrite earlier versions on regeneration', async () => {
  const { generateTypeScript } = await import('../../src/core/methods.js')
  const spec = {
    id: 'method_exp_1', experienceId: 'exp_1', name: 'neuro_read_fields_write_report_ab12', exportName: 'runReadFieldsWriteReportAb12', version: 2,
    params: [{ name: 'month', type: 'string', required: true, description: '步骤 2 参数 month', argPath: 'month' }],
    steps: [
      { index: 0, tool: 'read_fields', argsTemplate: { table: 'v4' } },
      { index: 1, tool: 'write_report', argsTemplate: { month: { $param: 'month' }, table: 'v4', path: 'reports/x.md' } },
    ],
    tsFile: 'methods/exp_1/v2.ts', tsHash: '', registeredToolName: 'neuro_read_fields_write_report_ab12', sourceOccurrenceIds: ['ep_1', 'ep_2'],
  }
  const ts = generateTypeScript(spec)
  assert.match(ts, /export interface NeuroMethodParams \{\s*month: string\s*\}/)
  assert.match(ts, /export interface NeuroToolInvoker \{\s*call\(tool: string, args: Record<string, unknown>\): Promise<unknown>\s*\}/)
  assert.match(ts, /export async function runReadFieldsWriteReportAb12\(params: NeuroMethodParams, tools: NeuroToolInvoker\): Promise<unknown\[\]> \{/)
  assert.match(ts, /\/\/ step 1: read_fields/)
  assert.match(ts, /\/\/ step 2: write_report/)
  assert.match(ts, /tools\.call\("write_report", \{\s*month: params\.month,\s*table: "v4",\s*path: "reports\/x\.md",?\s*\}\)/)
  assert.match(ts, /Evidence: ep_1, ep_2/)
  assert.ok(ts.length > 300)
  assert.ok(spec.tsHash.length > 0)
  assert.equal(generateTypeScript(spec), ts, 'deterministic')
})

test('AC-20: autonomous tick needs no user input, approval, ask or scoring; stale open episodes are closed automatically by tick', () => {
  const t = new Trace()
  const sid = 'qa-autonomous'
  establishPenalty(t, sid)
  deliveryEpisode(t, sid, 3, '12月')
  correctionEpisode(t, sid, 4, '12月')
  deliveryEpisode(t, sid, 5, '1月')
  correctionEpisode(t, sid, 6, '1月')
  // No HTTP call, no confirmation, no scoring: tick alone advances the state.
  const before = t.state.evolutions.length
  t.tick()
  assert.ok(t.state.evolutions.length > before)
  assert.ok(t.state.policies.some(p => p.active && p.kind === 'restriction'))
  // Source has no ask/approval decisions.
  // (Static scan is done in static.acceptance.test.mjs; here we assert the autonomous engine itself.)
  assert.equal(t.engine.decide({ name: 'write_report', arguments: {}, agent: { id: 'unknown-session' } }, t.now()).kind, 'allow')
  // Stale open episode is closed by tick without any user action.
  const s2 = 'qa-stale'
  t.startTurn(s2, 1, '生成11月月报')
  t.tool(s2, 'write_report', { month: '11月', path: 'r/11.md' })
  const staleMs = t.engine.config.staleEpisodeMs
  t.advance(staleMs + 1000)
  const res = t.tick()
  assert.equal(res.finalizedEpisodes.length, 1)
  const staleEp = t.state.episodes.find(e => e.conversationId === s2)
  assert.equal(staleEp.status, 'aborted')
  assert.equal(staleEp.endReason.cancelKind, 'stale')
  assert.equal(t.snapshot(t.now()).rows.find(r => r.conversationId === s2).running, false)
})
