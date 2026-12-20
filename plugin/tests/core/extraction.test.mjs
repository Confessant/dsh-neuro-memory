import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreHarness } from '../support/neuro-harness.mjs'
import { matchPushback, matchAntiRestriction } from '../../src/core/pushback.js'
import { deriveTaskKindBase, extractUnits, isModifyingTool, targetOfCall } from '../../src/core/text.js'
import { formatDuration } from '../../src/core/format.js'

test('U1 event projection: conversation, task episodes, durations and injection isolation', () => {
  const h = createCoreHarness()
  const s = 'sess-u1'
  h.startTurn(s, 1, { header: { id: s, createdAt: 1, agentPreset: '月报助手' } })
  const u = h.user(s, '请生成11月月报，3 份')
  h.execTool(s, { name: 'write', args: { path: '月报.md', content: 'v1' } })
  h.assistant(s, { text: '月报已生成', usage: { inputTokens: 100, outputTokens: 20, details: { reasoningTokens: 5 } } })
  // Injected runtime context / neuro-memory notices are recorded raw but never count as tasks or user messages.
  h.inject(s, '<system-reminder>【经验回执 NM-deadbeef】提醒</system-reminder>', 'runtime-context')
  h.inject(s, '不对，重做', 'neuro-memory')
  const end = h.finishTurn(s)

  const conv = h.state.conversations[0]
  assert.equal(h.state.conversations.length, 1)
  assert.equal(conv.id, s)
  assert.equal(conv.title, '请生成11月月报，3 份')
  assert.equal(conv.titleSource, 'first-user')
  assert.equal(conv.sourceLabel, '月报助手')
  assert.equal(h.state.episodes.length, 1)
  const ep = h.state.episodes[0]
  assert.equal(ep.status, 'completed')
  assert.equal(ep.durationMs, end.time - u.time)
  assert.equal(ep.usage.totalTokens, 125)
  assert.equal(ep.scale.units, '3 份')
  assert.equal(ep.scaleBucket, 'units-3 份')
  assert.equal(ep.scale.toolCalls, 1)
  assert.equal(h.state.pushbacks.length, 0, 'injected neuro-memory text must never count as pushback')
  assert.equal(h.state.penalties.length, 0)
  assert.equal(conv.taskAmount, 1)
  assert.equal(conv.taskAmountLabel, '1 个任务')
  assert.equal(h.engine.snapshot(h.now()).rows[0].durationLabel, formatDuration(ep.durationMs))

  // A turn with only injected context never creates a task episode.
  h.startTurn(s, 2)
  h.inject(s, 'context only', 'runtime-context')
  h.assistant(s, { text: 'continued' })
  h.finishTurn(s)
  assert.equal(h.state.episodes.length, 1)
  assert.equal(h.engine.snapshot(h.now()).rows[0].taskAmount, 1)
})

test('U1 turn end reasons map to completed / aborted / error', () => {
  const h = createCoreHarness()
  const s = 'sess-reasons'
  h.startTurn(s, 1); h.user(s, '任务一'); h.assistant(s, { text: 'ok' }); h.finishTurn(s, 'completed')
  h.startTurn(s, 2); h.user(s, '任务二'); h.finishTurn(s, 'aborted', { reason: { kind: 'user' } })
  h.startTurn(s, 3); h.user(s, '任务三'); h.finishTurn(s, 'error', { error: { message: 'model failed', code: 'X' } })
  h.startTurn(s, 4); h.user(s, '任务四'); h.finishTurn(s, 'max-tokens')
  assert.deepEqual(h.state.episodes.map(e => e.status), ['completed', 'aborted', 'error', 'aborted'])
  assert.equal(h.state.episodes[1].endReason.cancelKind, 'user')
  assert.equal(h.state.conversations[0].taskAmount, 4)
})

test('U1 duplicate (sessionId, seq) delivery is idempotent', () => {
  const h = createCoreHarness()
  const s = 'sess-dup'
  h.startTurn(s, 1)
  const u = h.user(s, '一个任务')
  h.assistant(s, { text: 'ok' })
  const end = h.finishTurn(s)
  const before = JSON.stringify(h.engine.snapshot(h.now()))
  const d1 = h.engine.ingestEvent({ ...u }, h.now())
  const d2 = h.engine.ingestEvent({ ...end }, h.now())
  assert.equal(d1.duplicate, true)
  assert.equal(d2.duplicate, true)
  assert.equal(JSON.stringify(h.engine.snapshot(h.now())), before)
})

test('U2 pushback rules: explicit content rejection only, never tone or urgency', () => {
  for (const text of ['不对，字段漏了', '你搞错了标题', 'this is incorrect', "that's wrong, redo it", '请重做这一版', '还是不行', 'not what I asked']) {
    assert.ok(matchPushback(text), `expected pushback: ${text}`)
  }
  for (const text of ['快点', '怎么这么慢', '气死了', '不用了', '算了', '好的谢谢', 'please hurry up', 'great job']) {
    assert.equal(matchPushback(text), null, `must not count as pushback: ${text}`)
  }
  assert.equal(matchPushback('气死了，你又搞错了')?.matchedRule, 'content-negation', 'content negation inside an emotional sentence still counts by content rule only')
  assert.equal(matchAntiRestriction('不用限制了，直接做')?.startsWith('不用'), true)
  assert.equal(matchAntiRestriction('请继续'), null)
})

test('task kind normalization and units are deterministic inferences', () => {
  const a = deriveTaskKindBase('请生成11月月报。详细一点')
  const b = deriveTaskKindBase('生成12月月报')
  assert.equal(a, '生成#月月报')
  assert.equal(b, '生成#月月报')
  assert.notEqual(deriveTaskKindBase('把README的标题改成发布说明'), a)
  assert.equal(extractUnits('生成 3 份月报'), '3 份')
  assert.equal(extractUnits('跑 4 次发布检查'), '4 次')
  assert.equal(extractUnits('整理 2 个文件'), '2 个文件')
  assert.equal(extractUnits('帮我看下这个'), null)
  assert.equal(isModifyingTool('write'), true)
  assert.equal(isModifyingTool('pwsh'), true)
  assert.equal(isModifyingTool('read'), false)
  assert.equal(isModifyingTool('neuro_read_write_ab12'), false)
  assert.equal(targetOfCall('write', { path: 'a.md', content: 'x' }), 'a.md')
})

test('U2/U3 user pushback inside one turn → rework interval, redo metrics and penalty (remember by default)', () => {
  const h = createCoreHarness()
  const s = 'sess-pb'
  h.startTurn(s, 1)
  h.user(s, '生成月报')
  const first = h.execTool(s, { name: 'write', args: { path: '月报.md', content: 'v1' } })
  h.assistant(s, { text: '初版已完成' })
  const pb = h.user(s, '不对，字段漏了，重做')
  const second = h.execTool(s, { name: 'write', args: { path: '月报.md', content: 'v2' } })
  const final = h.assistant(s, { text: '已重新生成' })
  h.finishTurn(s, 'completed')

  assert.equal(h.state.pushbacks.length, 1)
  const push = h.state.pushbacks[0]
  assert.equal(push.matchedRule, 'content-negation')
  assert.equal(push.outcome, 'rework')
  assert.equal(push.seq, pb.seq)
  assert.equal(push.quote, '不对，字段漏了，重做')
  assert.equal(push.correctedAt, final.time)
  assert.equal(push.reworkMs, final.time - pb.time)

  assert.equal(h.state.penalties.length, 1)
  const pen = h.state.penalties[0]
  assert.equal(pen.kind, 'user-rejection')
  assert.equal(pen.level, 'remember', 'new penalty starts as remember, never restrict directly')
  assert.equal(pen.status, 'active')
  assert.deepEqual(pen.trigger.toolNames, ['write'])
  assert.equal(pen.consequence.userQuote, '不对，字段漏了，重做')
  assert.equal(pen.consequence.pushbackSeq, pb.seq)
  assert.equal(pen.consequence.reworkMs, final.time - pb.time)
  assert.equal(pen.consequence.redoCount, 1)
  assert.deepEqual(pen.consequence.redoTargets, ['月报.md'])
  assert.equal(pen.occurrenceCount, 1)
  assert.equal(pen.safeguard, undefined, 'retrying the same tool with changed free-text content yields no machine-checkable prior')
  assert.ok(pen.title.startsWith('用户退回：'))
  assert.ok(pen.evidence.some(e => e.role === 'user' && e.seq === pb.seq && e.text === '不对，字段漏了，重做'))
  assert.ok(pen.causedBy.seqs.includes(first.callSeq))
  assert.equal(pen.evidenceSeqs.includes(pb.seq), true)

  const ep = h.state.episodes[0]
  assert.equal(ep.work.metrics.problemCount, 1)
  assert.equal(ep.work.metrics.reworkMs, final.time - pb.time)
  assert.equal(ep.work.metrics.redoCount, 1)
  assert.equal(ep.work.metrics.firstPassClean, false)

  const policy = h.state.policies.find(p => p.id === pen.policyId)
  assert.equal(policy.kind, 'reminder')
  assert.equal(policy.active, true)
  assert.ok(policy.expiresAt > h.now())
  assert.match(policy.textTemplate, /添加记忆级/)
  assert.doesNotMatch(policy.textTemplate, /限制级/)
  const evo = h.state.evolutions.find(e => e.artifactId === pen.id && e.kind === 'extract')
  assert.equal(evo.from, null)
  assert.equal(evo.to, 'remember')
  assert.ok(evo.evidenceSeqs.includes(pb.seq))

  const row = h.engine.snapshot(h.now()).rows[0]
  assert.equal(row.problemCount, 1)
  assert.equal(row.pushbackCount, 1)
  assert.equal(row.reworkMs, final.time - pb.time)
  assert.equal(row.penaltyPoints[0].levelLabel, '添加记忆级')
  assert.equal(row.penaltyPoints[0].trial, false)
})

test('U2 pushback without any subsequent action counts as pushback only (no penalty)', () => {
  const h = createCoreHarness()
  const s = 'sess-norework'
  h.startTurn(s, 1); h.user(s, '生成周报'); h.execTool(s, { name: 'write', args: { path: '周报.md', content: 'v1' } }); h.assistant(s, { text: '好了' }); h.user(s, '不对，重做'); h.finishTurn(s, 'completed')
  assert.equal(h.state.pushbacks.length, 1)
  assert.equal(h.state.pushbacks[0].outcome, 'no-rework')
  assert.equal(h.state.penalties.length, 0)
  const ep = h.state.episodes[0]
  assert.equal(ep.work.metrics.pushbackCount, 1)
  assert.equal(ep.work.metrics.problemCount, 0)
  assert.equal(ep.work.metrics.reworkMs, 0)
  assert.equal(h.engine.snapshot(h.now()).rows[0].pushbackCount, 1)
  assert.equal(h.engine.snapshot(h.now()).rows[0].problemCount, 0)
})

test('U3 overlapping rework intervals are merged; penalty consequence uses merged duration', () => {
  const h = createCoreHarness()
  const s = 'sess-overlap'
  h.startTurn(s, 1)
  h.user(s, '生成月报')
  h.execTool(s, { name: 'write', args: { path: '月报.md', content: 'v1' } })
  h.assistant(s, { text: '初版' })
  const pb1 = h.user(s, '不对，重做')
  h.assistant(s, { text: '正在改' })
  h.advance(200)
  const pb2 = h.user(s, '不对，重做')
  h.execTool(s, { name: 'write', args: { path: '月报.md', content: 'v2' } })
  const final = h.assistant(s, { text: '已修正' })
  h.finishTurn(s, 'completed')
  const ep = h.state.episodes[0]
  assert.equal(h.state.pushbacks.length, 2)
  assert.equal(h.state.pushbacks.every(p => p.outcome === 'rework'), true)
  const expected = final.time - pb1.time
  assert.equal(ep.work.metrics.reworkMs, expected, 'union of [pb1, final] and [pb2, final]')
  assert.ok(expected < (final.time - pb1.time) + (final.time - pb2.time))
  assert.equal(h.state.penalties.length, 1, 'the same concrete complaint in one episode merges into one occurrence')
  assert.equal(h.state.penalties[0].occurrenceCount, 1)
  assert.equal(h.state.penalties[0].title, '用户退回：不对，重做')
  assert.equal(h.state.penalties[0].consequence.userQuote, '不对，重做')
  assert.equal(h.state.penalties[0].consequence.reworkMs, expected)
  assert.ok(h.state.penalties[0].consequence.reworkMs < (final.time - pb1.time) + (final.time - pb2.time))
})

test('U3 cross-turn pushback: culprit from rejected delivery turn, rework and safeguard from correction turn', () => {
  const h = createCoreHarness()
  const s = 'sess-cross'
  const res = h.pushbackCorrection(s, {
    firstTurn: 1, secondTurn: 2, taskText: '整理客户清单，2 份',
    stepsBefore: [{ name: 'write', args: { path: '清单.md', content: '旧版' } }],
    pushbackText: '不对，漏了字段，重做',
    stepsAfter: [
      { name: 'read', args: { path: '字段表.md' } },
      { name: 'write', args: { path: '清单.md', content: '新版' } },
    ],
  })
  const [firstEp, secondEp] = h.state.episodes
  assert.equal(firstEp.work.metrics.firstPassClean, true, 'initial delivery alone was a clean turn')
  assert.equal(secondEp.cohortKey, firstEp.cohortKey, 'correction turn inherits the task cohort')
  assert.equal(secondEp.work.inheritCohort, true)
  assert.match(secondEp.taskKindBasis.note, /继承/)
  assert.equal(h.state.penalties.length, 1)
  const pen = h.state.penalties[0]
  assert.deepEqual(pen.trigger.toolNames, ['write'], 'culprit is the rejected delivery tool from the previous turn')
  assert.equal(pen.causedBy.seqs.includes(res.before[0].callSeq), true)
  assert.ok(pen.safeguard, 'read → write correction yields a verifiable prior')
  assert.deepEqual(pen.safeguard.requiresPrior, [{ toolNames: ['read'], argPatterns: [{ path: 'path', op: 'equals', value: '字段表.md' }] }])
  assert.equal(pen.safeguard.derivedFromAttemptIds.includes(res.after[0].attemptId), true)
  assert.equal(pen.level, 'remember')
  assert.equal(pen.consequence.redoCount, 1)
  assert.equal(pen.consequence.redoTargets.includes('清单.md'), true)
  assert.equal(pen.consequence.pushbackSeq, res.pushback.seq)
  assert.equal(secondEp.work.metrics.pushbackCount, 1)
  assert.equal(secondEp.work.metrics.problemCount, 1)
  assert.equal(firstEp.work.metrics.problemCount, 0)
  const row = h.engine.snapshot(h.now()).rows[0]
  assert.equal(row.taskAmount, 2)
  assert.equal(row.problemCount, 1)
  assert.equal(row.pushbackCount, 1)
})

test('U3 tool failure retried successfully → tool-failure penalty with real retry count and time lost', () => {
  const h = createCoreHarness()
  const s = 'sess-fail'
  h.startTurn(s, 1)
  h.user(s, '写入配置')
  const failed = h.execTool(s, { name: 'write', args: { path: 'config.json', content: '{bad}' }, ok: false, error: 'EACCES: permission denied', durationMs: 300 })
  const retry = h.execTool(s, { name: 'write', args: { path: 'config.json', content: '{"ok":true}' }, durationMs: 400 })
  h.assistant(s, { text: '已修复并写入' })
  h.finishTurn(s, 'completed')
  assert.equal(h.state.penalties.length, 1)
  const pen = h.state.penalties[0]
  assert.equal(pen.kind, 'tool-failure')
  assert.equal(pen.level, 'remember')
  assert.deepEqual(pen.trigger.toolNames, ['write'])
  assert.match(pen.title, /^write 失败：EACCES/)
  assert.equal(pen.consequence.failedAttemptIds.includes(failed.attemptId), true)
  assert.equal(pen.consequence.retryCount, 1)
  assert.equal(pen.consequence.redoCount, 1)
  assert.equal(pen.consequence.redoTargets[0], 'config.json')
  assert.equal(pen.consequence.reworkMs, retry.endedAt - failed.endedAt)
  assert.equal(pen.consequence.timeLostMs, 300 + (retry.endedAt - failed.endedAt))
  assert.equal(pen.safeguard, undefined)
  const ep = h.state.episodes[0]
  assert.equal(ep.work.metrics.retryCount, 1)
  assert.equal(ep.work.metrics.problemCount, 1)
  assert.equal(ep.work.metrics.firstPassClean, false)
  assert.equal(ep.work.metrics.reworkMs, retry.endedAt - failed.endedAt)
})

test('U3 tool failure followed by a real prerequisite call extracts a prior safeguard', () => {
  const h = createCoreHarness()
  const s = 'sess-fail-prior'
  h.startTurn(s, 1)
  h.user(s, '导出发布检查表')
  const failed = h.execTool(s, { name: 'write', args: { path: 'release.md', content: '{}' }, ok: false, error: 'missing required field version', durationMs: 200 })
  const read = h.execTool(s, { name: 'read', args: { path: '版本.json' }, durationMs: 150 })
  h.execTool(s, { name: 'write', args: { path: 'release.md', content: '{"version":"1.0"}' }, durationMs: 250 })
  h.assistant(s, { text: '已按版本文件重新生成' })
  h.finishTurn(s, 'completed')
  const pen = h.state.penalties[0]
  assert.ok(pen.safeguard)
  assert.deepEqual(pen.safeguard.requiresPrior, [{ toolNames: ['read'], argPatterns: [{ path: 'path', op: 'equals', value: '版本.json' }] }])
  assert.equal(pen.safeguard.derivedFromAttemptIds.includes(read.attemptId), true)
  assert.equal(pen.consequence.retryCount, 1, 'the corrected write of the same tool counts as one retry')
  assert.equal(pen.consequence.redoCount, 1)
})

test('U3 plugin denial is not a system error; user cancellation is not a penalty; error-ended turn confirms real failure', () => {
  const h = createCoreHarness()
  // Plugin-denied call followed by an allowed retry.
  const s1 = 'sess-denied'
  h.startTurn(s1, 1); h.user(s1, '写报告')
  const denied = h.execTool(s1, { name: 'write', args: { path: 'r.md', content: 'x' }, ok: false, error: '被打回：缺少前提', errorCode: 'NEURO_MEMORY_RESTRICTED', decision: { kind: 'deny', policyId: 'pol_x' } })
  h.execTool(s1, { name: 'write', args: { path: 'r.md', content: 'y' } })
  h.assistant(s1, { text: 'done' }); h.finishTurn(s1, 'completed')
  assert.equal(h.state.penalties.filter(p => p.conversationId === s1).length, 0)
  assert.equal(h.state.episodes.find(e => e.conversationId === s1).work.metrics.retryCount, 0)
  assert.equal(h.state.attempts.find(a => a.callId === denied.callId).decision.kind, 'deny')
  assert.equal(h.state.episodes.find(e => e.conversationId === s1).work.metrics.firstPassClean, false)

  // User cancellation after a failing tool: no penalty, no fabricated rework.
  const s2 = 'sess-cancel'
  h.startTurn(s2, 1); h.user(s2, '跑测试')
  h.execTool(s2, { name: 'pwsh', args: { command: 'npm test' }, ok: false, error: 'cancelled by user', durationMs: 100 })
  h.finishTurn(s2, 'aborted', { reason: { kind: 'user' } })
  assert.equal(h.state.penalties.filter(p => p.conversationId === s2).length, 0)
  assert.equal(h.state.episodes.find(e => e.conversationId === s2).status, 'aborted')
  assert.equal(h.state.episodes.find(e => e.conversationId === s2).work.metrics.reworkMs, 0)

  // Turn ends in error right after a real failure: confirmed without any retry.
  const s3 = 'sess-error'
  h.startTurn(s3, 1); h.user(s3, '部署')
  const fail = h.execTool(s3, { name: 'bash', args: { command: 'deploy' }, ok: false, error: 'exit code 1', durationMs: 120 })
  const end = h.finishTurn(s3, 'error', { error: { message: 'tool failed' } })
  const ep3 = h.state.episodes.find(e => e.conversationId === s3)
  assert.equal(ep3.status, 'error')
  const pen3 = h.state.penalties.find(p => p.conversationId === s3)
  assert.ok(pen3)
  assert.equal(pen3.consequence.retryCount, 0)
  assert.equal(pen3.consequence.timeLostMs, 120 + (end.time - fail.endedAt))
  assert.equal(pen3.safeguard, undefined)
  assert.ok(pen3.consequence.severityEvidence.some(line => line.includes('回合以 error 结束')))
})

test('U4 repeated clean success pattern: first occurrence hidden, second creates prompt-level experience only for same cohort', () => {
  const h = createCoreHarness()
  const s = 'sess-exp'
  const steps = [{ name: 'read', args: { path: 'fields.json' } }, { name: 'write', args: { path: 'report.md', content: 'fixed' } }]
  h.cleanTurn(s, 1, '生成5份月报', steps)
  assert.equal(h.state.experiences.length, 0, 'a single occurrence is only a candidate')
  assert.equal(Object.keys(h.state.experienceCandidates).length, 1)
  assert.equal(h.engine.snapshot(h.now()).rows[0].experiencePoints.length, 0)
  h.cleanTurn(s, 2, '生成5份月报', steps)
  assert.equal(h.state.experiences.length, 1)
  const exp = h.state.experiences[0]
  assert.equal(exp.repetitionCount, 2)
  assert.equal(exp.level, 'prompt', 'identical args give no parameter → stays prompt level')
  assert.equal(exp.status, 'trial')
  assert.deepEqual(exp.stepPattern.map(p => p.tool), ['read', 'write'])
  assert.equal(exp.occurrences.length, 2)
  assert.equal(exp.occurrences[0].seqs.length, 2)
  assert.equal(exp.occurrences[1].seqs.length, 2)
  const policy = h.state.policies.find(p => p.artifactId === exp.id && p.active)
  assert.equal(policy.kind, 'reminder')
  assert.match(policy.textTemplate, /read → write/)
  assert.match(policy.textTemplate, /已真实成功 2 次/)
  const row = h.engine.snapshot(h.now()).rows[0]
  assert.equal(row.experiencePoints.length, 1)
  assert.equal(row.experiencePoints[0].levelLabel, '提示词级')
  assert.equal(row.experiencePoints[0].repetitionCount, 2)
  const evo = h.state.evolutions.find(e => e.artifactId === exp.id && e.kind === 'extract')
  assert.equal(evo.to, 'prompt')
  assert.deepEqual(evo.metricsSnapshot.occurrences.length, 2)

  // Different scale bucket (5份 vs 3份, same normalized task text) is a different cohort:
  // a single occurrence there is only its own cohort's candidate, never merged into the existing experience.
  const s2 = 'sess-exp-other-scale'
  h.cleanTurn(s2, 1, '生成3份月报', steps)
  assert.equal(h.state.experiences.length, 1, 'cross-cohort occurrences never merge into the 5份 experience')
  assert.equal(h.state.experiences[0].repetitionCount, 2)
  assert.notEqual(h.state.experiences[0].cohortKey, h.state.episodes.at(-1).cohortKey)
  h.cleanTurn(s2, 2, '生成3份月报', steps)
  assert.equal(h.state.experiences.length, 2, 'the other cohort gets its own experience with its own real count, not a merged count')
  assert.equal(h.state.experiences[1].repetitionCount, 2)
  assert.equal(h.state.experiences[1].occurrences.length, 2)

  // Different task category with identical tools is also a different cohort.
  const s3 = 'sess-exp-other-task'
  h.cleanTurn(s3, 1, '整理发票', steps)
  assert.equal(h.state.experiences.length, 2)
  assert.notEqual(h.state.experiences[0].cohortKey, h.state.episodes.at(-1).cohortKey)
})

test('U4 dirty turns (error, pushback, denial) never enter clean patterns', () => {
  const h = createCoreHarness()
  const s = 'sess-dirty'
  const steps = [{ name: 'read', args: { path: 'a' } }]
  h.cleanTurn(s, 1, '检查配置', steps)
  // turn 2: tool error then recovered → dirty (has error + penalty)
  h.startTurn(s, 2); h.user(s, '检查配置')
  h.execTool(s, { name: 'read', args: { path: 'a' }, ok: false, error: 'ENOENT' })
  h.execTool(s, { name: 'read', args: { path: 'a' } })
  h.assistant(s, { text: '好了' }); h.finishTurn(s)
  // turn 3: pushback with no rework → dirty (pushback count > 0)
  h.startTurn(s, 3); h.user(s, '检查配置'); h.execTool(s, { name: 'read', args: { path: 'a' } }); h.assistant(s, { text: 'ok' }); h.user(s, '还是不行'); h.finishTurn(s)
  assert.equal(h.state.experiences.length, 0)
  // turn 4: clean again → second clean occurrence (turn 1 + turn 4)
  h.cleanTurn(s, 4, '检查配置', steps)
  assert.equal(h.state.experiences.length, 1)
  assert.equal(h.state.experiences[0].repetitionCount, 2)
  assert.equal(h.state.experiences[0].occurrences[0].episodeId, 'ep_1')
  assert.equal(h.state.experiences[0].occurrences[1].episodeId, 'ep_4')
})

test('U6 default prompt→method: later clean occurrence with structurally stable varying scalar args generates TS and registers spec', () => {
  const h = createCoreHarness()
  const s = 'sess-method'
  const mk = (env, timeout) => [
    { name: 'read', args: { path: 'deploy.json' } },
    { name: 'bash', args: { command: 'deploy', env, timeout } },
  ]
  h.cleanTurn(s, 1, '执行发布检查，2 次', mk('staging', 30))
  h.cleanTurn(s, 2, '执行发布检查，2 次', mk('prod', 60))
  const exp = h.state.experiences[0]
  assert.equal(exp.repetitionCount, 2)
  assert.equal(exp.level, 'prompt', 'first repeated appearance starts at prompt level by default')
  assert.equal(h.state.policies.filter(p => p.artifactId === exp.id && p.kind === 'method').length, 0)
  h.cleanTurn(s, 3, '执行发布检查，2 次', mk('prod', 45))
  assert.equal(exp.repetitionCount, 3)
  assert.equal(exp.level, 'method')
  assert.equal(exp.status, 'trial')
  const policy = h.state.policies.find(p => p.artifactId === exp.id && p.active)
  assert.equal(policy.kind, 'method')
  assert.equal(policy.trial, true)
  const spec = policy.methodSpec
  assert.ok(spec)
  assert.match(spec.registeredToolName, /^neuro_read_bash_[0-9a-f]{4}$/)
  assert.equal(spec.tsFile, `methods/${exp.id}/v1.ts`)
  assert.match(spec.tsHash, /^[0-9a-f]{8}$/)
  assert.deepEqual(spec.params.map(p => [p.name, p.type]), [['env', 'string'], ['timeout', 'number']])
  assert.equal(spec.params[0].argPath, 'env')
  assert.equal(spec.params[1].argPath, 'timeout')
  // literal steps remain bound; varying scalars become {$param}
  assert.deepEqual(spec.steps[0].argsTemplate, { path: 'deploy.json' })
  assert.deepEqual(spec.steps[1].argsTemplate, { command: 'deploy', env: { $param: 'env' }, timeout: { $param: 'timeout' } })
  assert.deepEqual(spec.sourceOccurrenceIds, ['ep_1', 'ep_2', 'ep_3'])
  const evo = h.state.evolutions.find(e => e.artifactId === exp.id && e.kind === 'method-generated')
  assert.ok(evo)
  assert.equal(evo.from, 'prompt')
  assert.equal(evo.to, 'method')
  assert.equal(evo.metricsSnapshot.registeredToolName, spec.registeredToolName)
  const row = h.engine.snapshot(h.now()).rows[0]
  assert.equal(row.experiencePoints[0].levelLabel, '带参 TS 方法级')
  assert.equal(row.experiencePoints[0].methodToolName, spec.registeredToolName)
  assert.equal(h.engine.activeMethodPolicies(h.now()).length, 1)
})
