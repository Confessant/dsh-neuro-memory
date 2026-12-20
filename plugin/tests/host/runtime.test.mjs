import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../index.js'
import { applyRuntime } from '../../src/host/runtime.js'
import { createFakeCtx, createFakeResponse, createHostDriver, makeSession } from '../support/neuro-harness.mjs'

const TASK = '核对字段并生成月报，3 份'
const FIELDS = '字段表.md'
const RESTRICT_CODE = 'NEURO_MEMORY_RESTRICTED'

function tempDir(t, prefix = 'neuro-memory-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}

async function hostHarness(t, config = {}) {
  const dir = tempDir(t)
  const ctx = createFakeCtx()
  const executed = []
  ctx._defineTool('write', async args => { executed.push({ tool: 'write', args }); return `written:${args.path}` })
  ctx._defineTool('read', async args => { executed.push({ tool: 'read', args }); return `fields-of:${args.path}` })
  ctx._defineTool('present', async args => { executed.push({ tool: 'present', args }); return 'presented' })
  ctx._defineTool('bash', async args => { executed.push({ tool: 'bash', args }); return `ran:${args.command}` })
  const clock = { t: 1_800_000_000_000 }
  // applyRuntime is the exact function exported by the generated index.js apply(ctx, config).
  const runtime = applyRuntime(ctx, { dataDir: dir, sweepMs: 600000, evalDebounceMs: 5, persistDebounceMs: 5, staleEpisodeMs: 15 * 60 * 1000, ...config }, { now: () => clock.t })
  await runtime.ready
  t.after(() => { try { ctx._unload() } catch { /* ignore */ } })
  const driver = createHostDriver(ctx, clock)
  return { dir, ctx, runtime, driver, executed, clock }
}

function topUpSession(id, extra = {}) { return makeSession(id, extra) }

test('H1 lifecycle: real Host hooks, dynamic prompt context, read-only routes and sweep timer are registered and disposed with the plugin', async (t) => {
  // The generated root index.js entry itself must really activate the Host runtime.
  const entryDir = tempDir(t)
  const entryCtx = createFakeCtx()
  const entryRuntime = apply(entryCtx, { dataDir: entryDir, sweepMs: 600000 })
  await entryRuntime.ready
  assert.equal(typeof apply, 'function')
  assert.ok((entryCtx._listeners.get('session/event') ?? []).length >= 1)
  assert.equal(entryCtx._contexts.length, 1)
  assert.equal(entryCtx._routes.length, 2)
  assert.ok(fs.existsSync(path.join(entryDir, 'raw')) && fs.existsSync(path.join(entryDir, 'state')))
  entryCtx._unload()
  assert.equal(entryRuntime.disposed, true)
  const { ctx, runtime } = await hostHarness(t)
  for (const event of ['session/event', 'session/flush', 'tools/pre-execute', 'tools/post-execute', 'tools/result']) {
    assert.ok((ctx._listeners.get(event) ?? []).length >= 1, `listener registered for ${event}`)
  }
  assert.equal(ctx._contexts.length, 1)
  const def = ctx._contexts[0]
  assert.equal(def.name, 'neuro-memory:reminders')
  assert.equal(def.interpolate, false)
  assert.equal(def.required, false)
  assert.equal(typeof def.text, 'function')
  assert.ok(Number.isFinite(def.order))
  assert.equal(def.text({ session: { id: 'does-not-exist' } }), '')
  assert.equal(def.text({}), '')
  assert.equal(ctx._routes.length, 2)
  assert.deepEqual(ctx._routes.map(r => [r.kind, r.path, r.auth]), [
    ['exact', '/api/neuro-memory/console', 'required'],
    ['exact', '/api/neuro-memory/evidence', 'required'],
  ])
  assert.deepEqual(runtime.engine.snapshot(Date.now()).rows, [])
  assert.equal(runtime.disposed, false)
  assert.ok(runtime.timers.size >= 1)
  ctx._unload()
  assert.equal(runtime.disposed, true)
  assert.equal(ctx._contexts.length, 0)
  assert.equal(ctx._routes.length, 0)
  for (const event of ['session/event', 'tools/pre-execute', 'tools/post-execute', 'tools/result', 'session/flush']) {
    assert.equal((ctx._listeners.get(event) ?? []).length, 0, `${event} listener disposed`)
  }
  assert.equal(runtime.timers.size, 0)
})

test('H1 persistence & console: real session events and tool results are recorded losslessly; console route is owner-only GET', async (t) => {
  const { dir, ctx, runtime, driver, executed } = await hostHarness(t)
  const session = topUpSession('real-1', { agentPreset: '月报助手' })
  const { started, user } = driver.startTurn(session, 1, '生成月报，3 份')
  const args = { path: '月报.md', content: 'v1 — 完整内容不截断' }
  const invocation = await driver.tool(session, 1, 'write', args)
  assert.equal(invocation.decision.kind, 'allow')
  assert.equal(invocation.result.isError, false)
  driver.assistantText(session, 1, 2, '月报已生成')
  const end = driver.finishTurn(session, 1)
  await ctx._emit('session/flush', session)

  // Raw logs are append-only JSONL named by UTC date.
  const rawFiles = fs.readdirSync(path.join(dir, 'raw')).sort()
  assert.ok(rawFiles.includes(`session-events-${new Date(started.time).toISOString().slice(0, 10)}.jsonl`))
  assert.ok(rawFiles.some(f => f.startsWith('tool-attempts-')))
  const eventLines = fs.readFileSync(path.join(dir, 'raw', rawFiles.find(f => f.startsWith('session-events-'))), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(eventLines.length, 7)
  assert.equal(eventLines[0].type, 'turn/start')
  assert.equal(eventLines[1].type, 'user/message')
  assert.equal(eventLines[1].data.content[0].text, '生成月报，3 份')
  assert.equal(eventLines[0].header.agentPreset, '月报助手')
  assert.equal(eventLines[0].header.createdAt, 1)
  assert.equal(eventLines[0].header.id, 'real-1')
  assert.equal(eventLines.filter(e => e.header !== undefined).length, 1, 'header recorded once on first sight of the session')
  const rawToolCall = eventLines.find(e => e.type === 'tool/call')
  assert.equal(rawToolCall.data.arguments, JSON.stringify(args))
  assert.equal(eventLines.some(e => e.type === 'tool/result'), true)
  assert.deepEqual(eventLines.map(e => e.seq), [1, 2, 3, 4, 5, 6, 7])
  const attemptLines = fs.readFileSync(path.join(dir, 'raw', rawFiles.find(f => f.startsWith('tool-attempts-'))), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(attemptLines.length, 2)
  assert.equal(attemptLines[0].phase, 'start')
  assert.equal(attemptLines[1].phase, 'final')
  assert.equal(attemptLines[0].id, attemptLines[1].id)
  assert.equal(attemptLines[1].toolName, 'write')
  assert.deepEqual(attemptLines[1].argumentsRaw, args)
  assert.equal(attemptLines[1].isError, false)
  assert.equal(typeof attemptLines[1].durationMs, 'number')
  assert.ok(attemptLines[1].durationMs >= 0)
  assert.equal(attemptLines[1].startedAt, attemptLines[0].startedAt)
  assert.equal(attemptLines[1].endedAt >= attemptLines[1].startedAt, true)
  assert.deepEqual(attemptLines[1].content, invocation.result.content)
  assert.equal(executed.length, 1)
  assert.equal(attemptLines.filter(a => a.nested !== true).length, 2)

  // Snapshot and HTTP route agree item by item with the real core state.
  const snapshot = await runtime.getConsoleSnapshot()
  assert.equal(snapshot.source, 'real')
  assert.equal(snapshot.live, true)
  assert.equal(snapshot.status.conversationCount, 1)
  assert.equal(snapshot.status.eventCount, 7)
  assert.equal(snapshot.rows.length, 1)
  const row = snapshot.rows[0]
  assert.equal(row.conversationId, 'real-1')
  assert.equal(row.title, '生成月报，3 份')
  assert.equal(row.taskAmount, 1)
  assert.equal(row.taskAmountLabel, '1 个任务')
  assert.equal(row.sourceLabel, '月报助手')
  assert.equal(row.running, false)
  assert.equal(row.problemCount, 0)
  assert.equal(row.pushbackCount, 0)
  assert.equal(row.reworkMs, 0)
  assert.deepEqual(row.penaltyPoints, [])
  assert.deepEqual(row.experiencePoints, [])
  assert.equal(row.lastActivityAt, end.time)
  assert.ok(row.durationMs >= end.time - user.time)
  const metrics = runtime.engine.state.episodes[0]
  assert.equal(row.durationMs, metrics.durationMs)

  const consoleRoute = ctx._routes.find(r => r.path === '/api/neuro-memory/console')
  const evidenceRoute = ctx._routes.find(r => r.path === '/api/neuro-memory/evidence')
  const owner = { principal: { kind: 'owner' } }
  const get = async (route, url, method = 'GET', peer = owner) => {
    const res = createFakeResponse()
    await route.handler({ method, url: new URL(url, 'http://127.0.0.1:57471'), headers: { accept: 'application/json' } }, res, peer)
    return res
  }
  let res = await get(consoleRoute, '/api/neuro-memory/console')
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(res.body).rows, (await runtime.getConsoleSnapshot()).rows)
  res = await get(consoleRoute, '/api/neuro-memory/console', 'HEAD')
  assert.equal(res.statusCode, 200)
  assert.equal(res.body, undefined, 'HEAD has no body')
  res = await get(consoleRoute, '/api/neuro-memory/console', 'POST')
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers.allow, 'GET, HEAD')
  assert.equal(JSON.parse(res.body).code, 'METHOD_NOT_ALLOWED')
  res = await get(consoleRoute, '/api/neuro-memory/console', 'GET', null)
  assert.equal(res.statusCode, 401)
  res = await get(consoleRoute, '/api/neuro-memory/console', 'GET', { principal: { kind: 'guest' } })
  assert.equal(res.statusCode, 403)
  // Evidence document (row expansion / audit)
  res = await get(evidenceRoute, '/api/neuro-memory/evidence?id=real-1')
  assert.equal(res.statusCode, 200)
  const doc = JSON.parse(res.body)
  assert.equal(doc.version, 1)
  assert.equal(doc.conversationId, 'real-1')
  assert.equal(doc.tasks.length, 1)
  assert.equal(doc.tasks[0].userQuote, '生成月报，3 份')
  assert.equal(doc.tasks[0].inference, true)
  assert.equal(doc.tasks[0].status, 'completed')
  assert.equal(doc.tasks[0].cohortKey, runtime.engine.state.episodes[0].cohortKey)
  assert.equal(doc.metrics.firstPassRate.value, 1)
  assert.equal(doc.metrics.firstPassRate.den, 1)
  assert.equal(doc.metrics.cost.usageKnown, false)
  res = await get(evidenceRoute, '/api/neuro-memory/evidence')
  assert.equal(res.statusCode, 400)
  res = await get(evidenceRoute, '/api/neuro-memory/evidence?id=missing')
  assert.equal(res.statusCode, 404)
  res = await get(evidenceRoute, '/api/neuro-memory/evidence?id=real-1', 'DELETE')
  assert.equal(res.statusCode, 405)
  res = await get(evidenceRoute, '/api/neuro-memory/evidence?id=real-1', 'GET', { principal: { kind: 'guest' } })
  assert.equal(res.statusCode, 403)
  // Internal errors are 500 without stack leakage.
  const original = runtime.getEvidence.bind(runtime)
  runtime.getEvidence = async () => { throw new Error('sensitive internal detail') }
  res = await get(evidenceRoute, '/api/neuro-memory/evidence?id=real-1')
  assert.equal(res.statusCode, 500)
  assert.equal(JSON.parse(res.body).code, 'INTERNAL_ERROR')
  assert.equal(res.body.includes('sensitive internal detail'), false)
  runtime.getEvidence = original
  assert.ok(runtime.routeErrors.length >= 1)
  // Snapshot flushed atomically to disk.
  await runtime.persistence.flush(Date.now())
  assert.equal(fs.existsSync(path.join(dir, 'state', 'snapshot.json')), true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state', 'snapshot.json'), 'utf8')).schemaVersion, 1)
})

async function buildPenaltyThroughHost(ctx, driver, session, sid) {
  let turn = 1
  driver.startTurn(session, turn, TASK)
  await driver.tool(session, turn, 'write', { path: '月报.md', content: '初版' })
  driver.assistantText(session, turn, 99, '初版已完成')
  driver.finishTurn(session, turn, 'completed')
  turn += 1
  driver.startTurn(session, turn, '不对，字段漏了，重做')
  await driver.tool(session, turn, 'read', { path: FIELDS })
  await driver.tool(session, turn, 'write', { path: '月报.md', content: '修正版' })
  driver.assistantText(session, turn, 99, '已核对字段表并修正')
  driver.finishTurn(session, turn, 'completed')
  return turn
}

test('H1 real injection & restriction: system context receipt is confirmed by the committed event; restriction denies only the triggering call, returns the reason, then allows the corrected retry; post-execute notice preserves downstream contexts', async (t) => {
  const { ctx, runtime, driver, executed, clock } = await hostHarness(t)
  const session = topUpSession('host-guard')
  let turn = await buildPenaltyThroughHost(ctx, driver, session, session.id)
  const pen = runtime.engine.state.penalties[0]
  assert.ok(pen)
  assert.equal(pen.level, 'remember')
  assert.deepEqual(pen.trigger.toolNames, ['write'])
  assert.equal(pen.safeguard.requiresPrior[0].toolNames[0], 'read')
  const agent = { id: session.id }

  // ---- remember level: dynamic context renders a receipt; real DSH commits it as a runtime-context user/message
  turn += 1
  driver.startTurn(session, turn, TASK)
  const def = ctx._contexts[0]
  const text = def.text({ session, scope: agent })
  assert.match(text, /^【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(text, /添加记忆级/)
  const rendered = runtime.engine.state.deliveries.filter(d => d.episodeId === runtime.engine.currentEpisode(session.id).id)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].status, 'rendered')
  assert.equal(rendered[0].channel, 'prompt-context')
  const committed = driver.runtimeContext(session, `<system-reminder>\nThe following information describes your current session:\n${text}\n</system-reminder>`)
  assert.equal(rendered[0].status, 'delivered')
  assert.equal(rendered[0].deliveredSeq, committed.seq)
  // Remember level must only remind: the very call that the restriction would later block is allowed now.
  const remembered = await driver.tool(session, turn, 'write', { path: '月报.md', content: '直接写' })
  assert.equal(remembered.decision.kind, 'allow')
  assert.equal(executed.filter(e => e.tool === 'write').length, 3, 'two writes from the penalty setup plus this allowed remembered-level write')
  driver.assistantText(session, turn, 99, '完成'); driver.finishTurn(session, turn, 'completed')

  // ---- escalate to restriction trial through real same-cohort episodes + autonomous tick (no human input)
  const expose = (sess) => {
    const t = def.text({ session: sess, scope: agent })
    if (t) driver.runtimeContext(sess, `<system-reminder>\n${t}\n</system-reminder>`)
    return t
  }
  for (const [baseTurn, corrTurn] of [[turn + 1, turn + 2], [turn + 3, turn + 4]]) {
    driver.startTurn(session, baseTurn, TASK)
    assert.match(expose(session), /经验回执/, 'new-turn first step exposes the active reminder before the risky call')
    await driver.tool(session, baseTurn, 'write', { path: '月报.md', content: `初版${baseTurn}` })
    driver.assistantText(session, baseTurn, 99, '初版已完成'); driver.finishTurn(session, baseTurn, 'completed')
    driver.startTurn(session, corrTurn, '不对，字段又漏了，重做')
    clock.t += 6000 // realistic rework time so estimated reminder cost stays below the real loss
    assert.match(expose(session), /经验回执/)
    await driver.tool(session, corrTurn, 'read', { path: FIELDS })
    await driver.tool(session, corrTurn, 'write', { path: '月报.md', content: `修正${corrTurn}` })
    driver.assistantText(session, corrTurn, 99, '已修正'); driver.finishTurn(session, corrTurn, 'completed')
  }
  turn += 4
  await runtime.runTick(runtime.now())
  assert.equal(pen.level, 'restrict')
  const policy = runtime.engine.state.policies.find(p => p.id === pen.policyId)
  assert.equal(policy.kind, 'restriction')
  assert.equal(policy.trial, true)

  // ---- restriction level: next same-task episode, first write without prior read is really denied before the body
  turn += 1
  driver.startTurn(session, turn, TASK)
  const executedBefore = executed.length
  const writesBeforeDenied = executed.filter(e => e.tool === 'write').length
  const denied = await driver.tool(session, turn, 'write', { path: '月报.md', content: '又被直接写' })
  assert.equal(denied.decision.kind, 'deny')
  assert.equal(denied.decision.info.name, 'NeuroMemory')
  assert.equal(denied.decision.info.code, RESTRICT_CODE)
  assert.match(denied.decision.reason, /限制级/)
  assert.match(denied.decision.reason, /read/)
  assert.equal(denied.result.isError, true)
  assert.equal(denied.result.error.info.code, RESTRICT_CODE)
  assert.equal(denied.result.error.message, denied.decision.reason)
  assert.equal(denied.result.content[0].text, `Error: ${denied.decision.reason}`, 'model receives Error: <reason>')
  assert.equal(executed.length, executedBefore, 'tool body must not execute when denied')
  const deniedAttempt = runtime.engine.state.attempts.find(a => a.callId === denied.exec.callId)
  assert.equal(deniedAttempt.decision.kind, 'deny')
  assert.equal(deniedAttempt.decision.policyId, policy.id)
  assert.equal(deniedAttempt.isError, true)
  assert.equal(deniedAttempt.error.code, RESTRICT_CODE)
  // Wrong prior does not satisfy the requirement.
  const wrongRead = await driver.tool(session, turn, 'read', { path: '别的文件.md' })
  assert.equal(wrongRead.decision.kind, 'allow')
  const stillDenied = await driver.tool(session, turn, 'write', { path: '月报.md', content: '还是直接写' })
  assert.equal(stillDenied.decision.kind, 'deny')
  // Real prerequisite action then retry of the SAME call passes and executes for real.
  const goodRead = await driver.tool(session, turn, 'read', { path: FIELDS })
  assert.equal(goodRead.decision.kind, 'allow')
  assert.equal(goodRead.result.isError, false)
  const retried = await driver.tool(session, turn, 'write', { path: '月报.md', content: '按字段表修正' })
  assert.equal(retried.decision.kind, 'allow', 'same call is allowed once the verifiable prerequisite is satisfied')
  assert.equal(retried.result.isError, false)
  assert.equal(executed.filter(e => e.tool === 'write').length, writesBeforeDenied + 1, 'only the corrected retry executed the write body; denials never did')
  assert.equal(executed[executed.length - 1].tool, 'write')
  driver.assistantText(session, turn, 99, '已先核对字段表再写入'); driver.finishTurn(session, turn, 'completed')
  assert.equal(runtime.engine.state.penalties.filter(p => p.conversationId === session.id).length, 1, 'plugin denials are never counted as new tool-failure penalties')

  // ---- post-execute next-step notice (experience) preserves downstream additionalContexts
  const noticeSession = topUpSession('host-notice')
  for (const t of [1, 2]) {
    driver.startTurn(noticeSession, t, '固定流程通知测试')
    await driver.tool(noticeSession, t, 'read', { path: 'same.json' })
    await driver.tool(noticeSession, t, 'write', { path: 'same.out', content: 'fixed' })
    driver.assistantText(noticeSession, t, 99, '完成'); driver.finishTurn(noticeSession, t, 'completed')
  }
  const exp = runtime.engine.state.experiences.find(e => e.title === 'read → write' && e.cohortKey.includes('固定流程通知测试'))
  assert.ok(exp, 'two clean identical tool sequences created a prompt-level experience')
  assert.equal(exp.level, 'prompt')
  const downstreamMessage = { id: 'downstream-1', role: 'user', content: [{ type: 'text', text: 'downstream context must survive' }], source: { kind: 'other-plugin', form: 'notice', summary: 'downstream' } }
  ctx.on('tools/post-execute', async () => ({ kind: 'accept', additionalContexts: [downstreamMessage] }))
  driver.startTurn(noticeSession, 3, '固定流程通知测试')
  const first = await driver.tool(noticeSession, 3, 'read', { path: 'same.json' })
  assert.equal(first.postDecision.kind, 'accept')
  assert.equal(first.additionalContexts.length, 2)
  const ours = first.additionalContexts[0]
  assert.equal(ours.role, 'user')
  assert.equal(ours.source.kind, 'neuro-memory')
  assert.equal(ours.source.form, 'notice')
  assert.equal(typeof ours.id, 'string')
  assert.ok(runtime.engine.state.diagnostics.some(d => /dsh-llm 不可解析/.test(d.message)), 'unresolvable built-in peer import degrades explicitly and is diagnosed; equivalent user message object used')
  assert.match(ours.content[0].text, /^【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(ours.content[0].text, /write/)
  assert.equal(first.additionalContexts[1], downstreamMessage, 'downstream additionalContexts are preserved after ours')
  const noticeDelivery = runtime.engine.state.deliveries.find(d => d.channel === 'post-tool-notice' && d.episodeId === runtime.engine.currentEpisode(noticeSession.id).id)
  assert.ok(noticeDelivery)
  assert.equal(noticeDelivery.status, 'rendered')
  // Only once per episode/policy: the next call does not attach another receipt.
  const second = await driver.tool(noticeSession, 3, 'write', { path: 'same.out', content: 'fixed' })
  assert.equal(second.additionalContexts.length, 1)
  assert.equal(second.additionalContexts[0], downstreamMessage)
  // When the loop admits our notice as the next-step user message, the receipt counts as delivered.
  const admitted = driver.injectNotice(noticeSession, ours.content[0].text)
  assert.equal(noticeDelivery.status, 'delivered')
  assert.equal(noticeDelivery.deliveredSeq, admitted.seq)
  driver.assistantText(noticeSession, 3, 99, '完成'); driver.finishTurn(noticeSession, 3, 'completed')

  // ---- fail-open: internal errors are isolated, tool still executes and downstream decisions stay intact
  const originalDecide = runtime.engine.decide.bind(runtime.engine)
  runtime.engine.decide = () => { throw new Error('decide exploded') }
  driver.startTurn(noticeSession, 4, '固定流程通知测试')
  const beforeFail = executed.length
  const afterFail = await driver.tool(noticeSession, 4, 'read', { path: 'same.json' })
  assert.equal(afterFail.decision.kind, 'allow')
  assert.equal(afterFail.result.isError, false)
  assert.equal(executed.length, beforeFail + 1)
  runtime.engine.decide = originalDecide
  const originalRender = runtime.engine.renderReminders.bind(runtime.engine)
  runtime.engine.renderReminders = () => { throw new Error('render exploded') }
  assert.equal(ctx._contexts[0].text({ session: noticeSession }), '')
  runtime.engine.renderReminders = originalRender
  const originalNotice = runtime.engine.buildPostToolNotice.bind(runtime.engine)
  runtime.engine.buildPostToolNotice = () => { throw new Error('notice exploded') }
  const third = await driver.tool(noticeSession, 4, 'write', { path: 'same.out', content: 'fixed' })
  assert.equal(third.decision.kind, 'allow')
  assert.equal(third.postDecision.kind, 'accept')
  assert.equal(third.result.isError, false)
  assert.equal(third.additionalContexts[0], downstreamMessage, 'downstream context survives a broken notice builder')
  runtime.engine.buildPostToolNotice = originalNotice
  driver.assistantText(noticeSession, 4, 99, '完成'); driver.finishTurn(noticeSession, 4, 'completed')
  assert.ok(runtime.engine.state.diagnostics.some(d => /decide exploded/.test(d.message)))
  assert.ok(runtime.engine.state.diagnostics.some(d => /render exploded/.test(d.message)))
  assert.ok(runtime.engine.state.diagnostics.some(d => /notice exploded/.test(d.message)))
})
