// Independent acceptance tests for the generated Host plugin (root index.js): real hook wiring,
// raw recording, tool pre/post pipeline, dynamic prompt context, method tools, read-only routes.
// The fake Cordis-like ctx lives in tests/acceptance/_host.mjs; production code is never modified.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { apply, applyRuntime, name as pluginName } from '../../index.js'
import { POLICY_SUMMARY, RESTRICT_CODE, RESTRICT_INFO_NAME } from '../../src/core/constants.js'
import { createQaCtx, createFakeResponse, HostTrace } from './_host.mjs'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'neuro-qa-accept-'))
process.on('exit', () => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ } })
let dirCounter = 0
function freshDir(tag) { return path.join(tmpRoot, `${tag}-${++dirCounter}`) }
async function boot(tag, config = {}) {
  const dataDir = freshDir(tag)
  const ctx = createQaCtx()
  const runtime = apply(ctx, { dataDir, sweepMs: 600000, evalDebounceMs: 3, persistDebounceMs: 3, ...config })
  await runtime.ready
  return { ctx, runtime, dataDir }
}
async function readJsonl(file) {
  const text = await fsp.readFile(file, 'utf8')
  return text.split('\n').filter(l => l.trim().length > 0).map(l => JSON.parse(l))
}
const DAY = 86_400_000
const readTool = { name: 'read_fields', args: { table: 'v4' } }
const write = (month, extra = {}) => ({ name: 'write_report', args: { month, table: 'v4', path: 'reports/monthly.md', ...extra } })

test('H1 (AC-01/04/24): generated index.js registers all DSH hooks on a Cordis-style ctx and disposes them cleanly', async () => {
  assert.equal(pluginName, 'neuro-memory')
  assert.equal(typeof apply, 'function')
  assert.equal(typeof applyRuntime, 'function')
  const { ctx, runtime, dataDir } = await boot('wiring')
  // Five event hooks are registered.
  for (const event of ['session/event', 'session/flush', 'tools/pre-execute', 'tools/post-execute', 'tools/result']) {
    assert.equal(ctx._listeners.get(event)?.length, 1, `${event} listener registered`)
  }
  // Dynamic system prompt context with interpolation disabled (evidence quotes may contain {{ }}).
  assert.equal(ctx._contexts.length, 1)
  const def = ctx._contexts[0]
  assert.equal(def.name, 'neuro-memory:reminders')
  assert.equal(def.interpolate, false)
  assert.equal(def.required, false)
  assert.equal(typeof def.text, 'function')
  assert.equal(def.text({ session: { id: 'no-such-session' } }), '')
  // Read-only routes: exactly two, exact paths, auth required.
  assert.deepEqual(ctx._routes.map(r => ({ kind: r.kind, path: r.path, auth: r.auth })), [
    { kind: 'exact', path: '/api/neuro-memory/console', auth: 'required' },
    { kind: 'exact', path: '/api/neuro-memory/evidence', auth: 'required' },
  ])
  // Sweep timer effect + lifecycle effect registered.
  assert.ok(ctx._effects.some(e => e.label === 'neuro-memory:sweep-timer'))
  assert.ok(ctx._effects.some(e => e.label === 'neuro-memory:lifecycle'))
  // Persistent directories were prepared.
  for (const d of ['raw', 'state', 'evolution', 'methods']) assert.ok(fs.existsSync(path.join(dataDir, d)), `${d} dir`)
  // No approval / ask interface exists on the runtime object.
  assert.equal(typeof runtime.approve, 'undefined')
  assert.equal(typeof runtime.ask, 'undefined')
  // Unload cleans every registration.
  ctx._unload()
  for (const event of ['session/event', 'session/flush', 'tools/pre-execute', 'tools/post-execute', 'tools/result']) assert.equal(ctx._listeners.get(event)?.length ?? 0, 0, `${event} listener removed`)
  assert.equal(ctx._contexts.length, 0)
  assert.equal(ctx._routes.length, 0)
  assert.equal(ctx._tools.size, 0)
  assert.equal(runtime.disposed, true)
})

test('H1/H2 (AC-02/03): real-shaped events and tool attempts are recorded losslessly; session/flush persists; snapshot matches state', async () => {
  const { ctx, runtime, dataDir } = await boot('recording')
  const h = new HostTrace(ctx, runtime)
  const sid = 'qa-host-recording'
  const tricky = '第一行：生成11月月报\n第二行含 {{template}} 与引号 " \' </script> 🚀 以及很长的不可截断内容'.repeat(3)
  await h.startTurn(sid, 1, tricky)
  const usage = { inputTokens: 321, outputTokens: 45, totalTokens: 366 }
  await h.emit(sid, 'assistant/message', {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'trunc_call', name: 'write_report', arguments: JSON.stringify({ month: '11月', path: 'reports/nov.md' }) }], source: { kind: 'model', provider: 'qa-scripted', model: 'qa-model' } },
    usage, stream: [{ type: 'chunk', time: h.now(), chunk: { type: 'block-start', index: 0, blockType: 'tool-call' } }],
  }, { dt: 0 })
  await h.emit(sid, 'tool/call', { turn: 1, step: 1, callId: 'trunc_call', name: 'write_report', arguments: JSON.stringify({ month: '11月', path: 'reports/nov.md' }) }, { dt: 0 })
  h.advance(250)
  const invocation = await ctx._invoke('write_report', { month: '11月', path: 'reports/nov.md' }, { agent: { id: sid }, callId: 'trunc_call' })
  assert.equal(invocation.result.isError, false)
  await h.emit(sid, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'trunc_call', isError: false, content: invocation.result.content } }, { dt: 0 })
  await h.assistant(sid, { text: '已完成初版', dt: 50, usage })
  // An injected runtime-context message is also recorded verbatim, but is not a user task.
  await h.context(sid, '<system-reminder>runtime context with {{must stay raw}}</system-reminder>')
  await h.endTurn(sid)
  // A second session with another header (e.g. a subagent-like origin) is also recorded.
  await h.startTurn('qa-child-session', 1, '子任务：整理附件')
  await h.endTurn('qa-child-session')
  await h.flush(sid)

  const rawDir = path.join(dataDir, 'raw')
  const eventFiles = (await fsp.readdir(rawDir)).filter(f => f.startsWith('session-events-'))
  const attemptFiles = (await fsp.readdir(rawDir)).filter(f => f.startsWith('tool-attempts-'))
  assert.equal(eventFiles.length, 1)
  assert.equal(attemptFiles.length, 1)
  const rawEvents = (await Promise.all(eventFiles.map(f => readJsonl(path.join(rawDir, f))))).flat()
  const rawAttempts = (await Promise.all(attemptFiles.map(f => readJsonl(path.join(rawDir, f))))).flat()
  assert.equal(rawEvents.length, h.events.length)
  assert.ok(rawEvents.every(r => r.kind === 'session-event' && typeof r.sessionId === 'string' && Number.isFinite(r.seq)))
  // Exact, untruncated event payloads.
  const userRec = rawEvents.find(r => r.type === 'user/message' && r.data.source.kind === 'user')
  assert.equal(userRec.data.content[0].text, tricky)
  const headerRec = rawEvents.find(r => r.sessionId === sid)
  assert.equal(headerRec.header.agentPreset, '验收助手')
  assert.equal(headerRec.header.id, sid)
  assert.equal(rawEvents.filter(r => r.sessionId === sid).every(r => r.header === undefined || r.header.id === sid), true)
  const assistantRecs = rawEvents.filter(r => r.type === 'assistant/message')
  assert.ok(assistantRecs.some(r => r.data.usage?.totalTokens === 366 && Array.isArray(r.data.stream)))
  assert.ok(rawEvents.some(r => r.type === 'tool/result' && r.sessionId === sid))
  assert.ok(rawEvents.some(r => r.sessionId === 'qa-child-session'))
  assert.ok(rawEvents.some(r => r.type === 'turn/start' && r.sessionId === 'qa-child-session'))
  // Tool attempt start + final preserve arguments and real measured duration; no fabricated duration.
  const start = rawAttempts.find(r => r.phase === 'start' && r.callId === 'trunc_call')
  const fin = rawAttempts.find(r => r.phase === 'final' && r.callId === 'trunc_call')
  assert.ok(start && fin)
  assert.equal(start.id, fin.id)
  assert.deepEqual(start.argumentsRaw, { month: '11月', path: 'reports/nov.md' })
  assert.equal(fin.durationMs, fin.endedAt - fin.startedAt)
  assert.equal(fin.durationMs, 37, 'duration is measured between the real pre-execute start and tools/result final')
  assert.equal(fin.isError, false)
  assert.deepEqual(fin.decision, { kind: 'allow' })
  assert.ok(Array.isArray(fin.content) && fin.content[0].text.includes('written:11月@default'))

  // Snapshot via registered owner-only route.
  const res = createFakeResponse()
  await ctx._routes[0].handler({ method: 'GET', url: '/api/neuro-memory/console' }, res, { principal: { kind: 'owner' } })
  assert.equal(res.statusCode, 200)
  const snap = JSON.parse(res.body)
  assert.equal(snap.version, 1)
  assert.equal(snap.source, 'real')
  assert.equal(snap.live, true)
  assert.equal(snap.status.conversationCount, 2)
  assert.equal(snap.status.eventCount, h.events.length)
  assert.equal(snap.status.policySummary, POLICY_SUMMARY)
  assert.equal(snap.rows.length, 2)
  const row = snap.rows.find(r => r.conversationId === sid)
  assert.equal(row.title, Array.from(tricky.split('\n')[0]).slice(0, 24).join(''))
  assert.equal(row.taskAmount, 1)
  assert.equal(row.taskAmountLabel, '1 个任务')
  assert.equal(row.sourceLabel, '验收助手')
  const firstUser = h.events.find(e => e.sid === sid && e.type === 'user/message' && e.data.source.kind === 'user')
  const turnEnd = h.events.find(e => e.sid === sid && e.type === 'turn/end')
  assert.equal(row.durationMs, turnEnd.time - firstUser.time, 'duration = turn end − first real user message')
  assert.equal(row.problemCount, 0)
  assert.equal(row.pushbackCount, 0)
  assert.equal(row.running, false)
  assert.equal('demoData' in snap, false)
  // Handler output equals the core snapshot for the same clock.
  assert.deepEqual(snap, runtime.engine.snapshot(h.now()))
  // Snapshot file written by flush and equal to the same state (modulo generatedAt, which is absent).
  const onDisk = JSON.parse(await fsp.readFile(path.join(dataDir, 'state', 'snapshot.json'), 'utf8'))
  assert.equal(onDisk.schemaVersion, 1)
  assert.equal(onDisk.conversations.length, 2)
  assert.equal(onDisk.counters.att >= 1, true)
  // Raw logs remain after snapshot advancement (not deleted/truncated).
  assert.ok(rawEvents.length === h.events.length)
  ctx._unload()
})

test('H1 (AC-09/10/17): post-execute pipeline preserves downstream contexts; dynamic prompt context delivers verifiable receipts; restriction denies only the bad call, returns the reason, corrected retry passes', async () => {
  const { ctx, runtime, dataDir } = await boot('hooks')
  const h = new HostTrace(ctx, runtime)
  const sid = 'qa-host-restrict'

  // 1) Clean first delivery + pushback correction reading the field table first → penalty pen_1 (remember + safeguard).
  await h.cleanTurn(sid, 1, '生成11月月报', [{ name: 'write_report', args: { month: '11月', path: 'reports/11月.md' } }], { finalText: '初版完成' })
  await h.startTurn(sid, 2, '不对，字段口径错了，请重做')
  await h.tool(sid, 'read_fields', { table: 'v4' })
  await h.tool(sid, 'write_report', { month: '11月', table: 'v4', path: 'reports/11月.md' })
  await h.assistant(sid, { text: '已按 v4 修正', dt: 4000 })
  await h.endTurn(sid)
  assert.equal(runtime.engine.state.penalties.length, 1)
  const pen = runtime.engine.state.penalties[0]
  assert.equal(pen.level, 'remember')

  // 2) Next same-category task: systemPrompt.context must return a real receipt, recorded as rendered until committed.
  await h.startTurn(sid, 3, '生成12月月报')
  const contextText1 = await h.promptContext(sid, { commit: false })
  assert.match(contextText1, /【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(contextText1, /添加记忆级/)
  assert.match(contextText1, /read_fields/)
  assert.ok(contextText1.length <= 220)
  // unrelated session → empty text; no reminder leak.
  assert.equal(ctx._contexts[0].text({ session: { id: 'qa-unrelated' } }), '')
  assert.equal(ctx._contexts[0].text({}), '')
  const delivery1 = runtime.engine.state.deliveries.find(d => d.text === contextText1)
  assert.equal(delivery1.status, 'rendered')
  assert.equal(delivery1.deliveredSeq, null)
  // The text is committed by DSH as a runtime-context user message; delivery becomes verifiable.
  await h.context(sid, contextText1)
  assert.equal(delivery1.status, 'delivered')
  assert.equal(typeof delivery1.deliveredSeq, 'number')
  // Trigger the risky call without reading → reminder-level does not block yet.
  const firstWrite = await h.tool(sid, 'write_report', { month: '12月', path: 'reports/12月.md' })
  assert.equal(firstWrite.decision.kind, 'allow')
  await h.assistant(sid, { text: '12月月报初版', dt: 150 })
  await h.endTurn(sid)

  // 3) Pushback recurrence turn: long real rework so loss median beats the reminder cost proxy.
  await h.startTurn(sid, 4, '不对，字段口径错了，请重做')
  const contextText2 = await h.promptContext(sid, { commit: true })
  assert.match(contextText2, /【经验回执 NM-/)
  await h.tool(sid, 'write_report', { month: '12月', path: 'reports/12月.md' })
  await h.assistant(sid, { text: '已修正12月月报', dt: 12000 })
  await h.endTurn(sid)
  // RV-01/RV-04: a second exposed base delivery + rejected correction gives n=2 recurred=2
  // (recurrence is attributed to the rejected-delivery episode; correction turns are not double counted).
  await h.startTurn(sid, 41, '生成1月月报')
  const contextTextNext = await h.promptContext(sid, { commit: true })
  assert.match(contextTextNext, /【经验回执 NM-/)
  await h.tool(sid, 'write_report', { month: '1月', path: 'reports/1月.md' })
  await h.assistant(sid, { text: '1月月报初版', dt: 150 })
  await h.endTurn(sid)
  await h.startTurn(sid, 42, '不对，字段口径错了，请重做')
  await h.promptContext(sid, { commit: true })
  await h.tool(sid, 'write_report', { month: '1月', path: 'reports/1月.md' })
  await h.assistant(sid, { text: '已修正1月月报', dt: 12000 })
  await h.endTurn(sid)
  await h.tick()
  assert.equal(pen.level, 'restrict', 'two exposed same-cohort recurrences promote to restriction trial')
  const activeRestriction = runtime.engine.state.policies.find(p => p.active && p.kind === 'restriction')
  assert.equal(activeRestriction.trial, true)
  assert.ok(runtime.engine.state.evolutions.some(e => e.kind === 'trial-start' && e.artifactId === pen.id))

  // 4) New same-category task: the pre-call context receipt now announces the restriction and how to pass.
  await h.startTurn(sid, 5, '生成1月月报')
  const contextText3 = await h.promptContext(sid, { commit: true })
  assert.match(contextText3, /【经验回执 NM-/)
  assert.match(contextText3, /限制级/)
  const runsBefore = h.toolLog.length
  const janWrites = h.toolLog.filter(r => r.tool === 'write_report' && r.args.month === '1月').length
  const denied = await h.tool(sid, 'write_report', { month: '1月', path: 'reports/1月.md' })
  assert.equal(denied.decision.kind, 'deny')
  assert.equal(denied.decision.reason.includes('read_fields'), true)
  assert.equal(denied.result.isError, true)
  assert.equal(denied.result.error.info.code, RESTRICT_CODE)
  assert.equal(denied.result.error.info.name, RESTRICT_INFO_NAME)
  assert.ok(denied.result.content[0].text.startsWith('Error: '), 'reason is carried in the model-visible tool error text')
  assert.ok(denied.result.content[0].text.includes('read_fields') && denied.result.content[0].text.includes('table=v4'))
  assert.equal(h.toolLog.length, runsBefore, 'the denied tool body did not execute')
  // No forced approval: the decision is a deny with reason, never ask/cancel.
  assert.notEqual(denied.decision.kind, 'ask')
  // Corrected path: prerequisite first, then retry the same call.
  const prior = await h.tool(sid, 'read_fields', { table: 'v4' })
  assert.equal(prior.decision.kind, 'allow')
  assert.equal(prior.result.isError, false)
  const retried = await h.tool(sid, 'write_report', { month: '1月', path: 'reports/1月.md' })
  assert.equal(retried.decision.kind, 'allow')
  assert.equal(retried.result.isError, false)
  assert.equal(h.toolLog.filter(r => r.tool === 'write_report' && r.args.month === '1月').length, janWrites + 1, 'only the corrected retry executed the body')
  await h.assistant(sid, { text: '1月月报已完成', dt: 150 })
  await h.endTurn(sid)
  await h.flush(sid)
  // Denied call was still recorded as a real attempt observation with the plugin decision.
  const attempts = (await readJsonl((await fsp.readdir(path.join(dataDir, 'raw'))).filter(f => f.startsWith('tool-attempts-')).map(f => path.join(dataDir, 'raw', f))[0]))
  const deniedFinal = attempts.find(a => a.phase === 'final' && a.isError === true && a.decision?.kind === 'deny')
  assert.ok(deniedFinal, 'denied call persisted as an attempt')
  assert.equal(deniedFinal.decision.policyId, activeRestriction.id)
  assert.ok(deniedFinal.error.message.includes('限制级'))
  assert.ok(Number.isFinite(deniedFinal.durationMs) && deniedFinal.durationMs === deniedFinal.endedAt - deniedFinal.startedAt && deniedFinal.durationMs >= 0, 'deny duration is exactly the measured start→result delta, never fabricated')

  // 5) post-execute notice preserves downstream additionalContexts and only uses the neuro-memory source.
  const sid2 = 'qa-host-notice'
  await h.cleanTurn(sid2, 1, '生成11月月报', [readTool, write('11月')], { finalText: '完成' })
  await h.cleanTurn(sid2, 2, '生成12月月报', [readTool, write('12月')], { finalText: '完成' })
  const noticeExp = runtime.engine.state.experiences.find(e => e.title.includes('read_fields'))
  assert.ok(noticeExp && noticeExp.level === 'prompt', 'the repeated read→write pattern is now a prompt-level experience')
  assert.ok(noticeExp.occurrences.every(o => runtime.engine.state.episodes.find(ep => ep.id === o.episodeId).conversationId === sid2))
  await h.startTurn(sid2, 3, '生成1月月报')
  const downstream = { id: 'downstream-notice', role: 'user', content: [{ type: 'text', text: 'other plugin notice' }], source: { kind: 'other-plugin' } }
  const readInvocation = await h.tool(sid2, 'read_fields', { table: 'v4' }, { downstreamContexts: [downstream] })
  assert.equal(readInvocation.result.isError, false)
  const contexts = readInvocation.result.additionalContexts
  assert.ok(Array.isArray(contexts) && contexts.length === 2, 'plugin notice prepended, downstream context preserved')
  const notice = contexts[0]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.kind, 'neuro-memory')
  assert.equal(notice.source.form, 'notice')
  assert.match(notice.content[0].text, /【经验回执 NM-[0-9a-f]{8}】/)
  assert.match(notice.content[0].text, /write_report/)
  assert.equal(contexts[1], downstream)
  assert.equal(readInvocation.postDecision.kind, 'accept')
  // Post-execute never alters the raw result content.
  assert.deepEqual(readInvocation.result.content, [{ type: 'text', text: 'fields:v4' }])
  // Commit the notice as DSH does in the next step; it must be marked delivered from the real event.
  await h.context(sid2, notice.content[0].text, { kind: 'neuro-memory', form: 'notice', summary: notice.source.summary })
  const noticeDelivery = runtime.engine.state.deliveries.find(d => d.channel === 'post-tool-notice')
  assert.equal(noticeDelivery.status, 'delivered')
  assert.equal(typeof noticeDelivery.deliveredSeq, 'number')
  // A second post-execute notice in the same episode is not emitted again.
  const again = await h.tool(sid2, 'write_report', { month: '1月', table: 'v4', path: 'reports/monthly.md' }, { downstreamContexts: [downstream] })
  assert.deepEqual(again.result.additionalContexts, [downstream])
  await h.assistant(sid2, { text: '完成', dt: 100 })
  await h.endTurn(sid2)
  ctx._unload()
})

test('H1/H2 (AC-12/13): active method tool is registered in the real tool registry, binds parameters, executes real nested steps, surfaces validation and step failures; unregisters after demotion', async () => {
  const { ctx, runtime, dataDir } = await boot('method-tool')
  const h = new HostTrace(ctx, runtime)
  const sid = 'qa-host-method'
  await h.cleanTurn(sid, 1, '生成11月月报', [readTool, write('11月')])
  await h.cleanTurn(sid, 2, '生成12月月报', [readTool, write('12月')])
  await h.startTurn(sid, 3, '生成1月月报')
  const reminder = await h.promptContext(sid, { commit: true })
  assert.match(reminder, /提示词级|重复成功的步骤/)
  await h.tool(sid, 'read_fields', { table: 'v4' })
  await h.tool(sid, 'write_report', { month: '1月', table: 'v4', path: 'reports/monthly.md' })
  await h.assistant(sid, { text: '完成', dt: 200 })
  await h.endTurn(sid)
  await h.tick()
  const exp = runtime.engine.state.experiences[0]
  assert.equal(exp.level, 'method')
  const methodToolName = [...ctx._tools.keys()].find(n => n.startsWith('neuro_'))
  assert.ok(methodToolName, 'method tool is registered in the DSH tool registry')
  const toolDef = ctx._tools.get(methodToolName)
  assert.equal(toolDef.name, methodToolName)
  assert.equal(toolDef.parameters.type, 'object')
  assert.deepEqual(toolDef.parameters.required, ['month'])
  assert.equal(toolDef.parameters.properties.month.type, 'string')
  assert.equal(toolDef.parameters.additionalProperties, false)
  assert.ok(toolDef.description.includes('read_fields') && toolDef.description.includes('write_report'))
  assert.ok(toolDef.description.includes(exp.id))
  // Real TS artifact written next to the state.
  const tsFile = path.join(dataDir, 'methods', exp.id, 'v1.ts')
  const tsSource = await fsp.readFile(tsFile, 'utf8')
  assert.match(tsSource, /export interface NeuroMethodParams \{\s*month: string\s*\}/)
  assert.match(tsSource, /export async function run[A-Za-z0-9_]+\(params: NeuroMethodParams, tools: NeuroToolInvoker\): Promise<unknown\[\]>/)
  const meta = JSON.parse(await fsp.readFile(tsFile.replace(/\.ts$/, '.json'), 'utf8'))
  assert.equal(meta.registeredToolName, methodToolName)
  assert.equal(meta.params[0].name, 'month')

  // Invoke the method tool as the model would: arguments only; steps are bound and run through real tools.
  await h.startTurn(sid, 4, '生成5月月报')
  const logStart = h.toolLog.length
  const outerCallId = 'qa_method_call_1'
  const ok = await ctx._invoke(methodToolName, { month: '5月' }, { agent: { id: sid }, callId: outerCallId })
  assert.equal(ok.decision.kind, 'allow')
  assert.equal(ok.result.isError, false, ok.result.error?.message)
  const payload = JSON.parse(ok.result.value)
  assert.equal(payload.method, methodToolName)
  assert.equal(payload.version, 1)
  assert.equal(payload.experienceId, exp.id)
  assert.deepEqual(payload.results.map(r => ({ step: r.step, tool: r.tool, value: r.value })), [
    { step: 1, tool: 'read_fields', value: 'fields:v4' },
    { step: 2, tool: 'write_report', value: 'written:5月@v4' },
  ])
  const newRuns = h.toolLog.slice(logStart)
  assert.deepEqual(newRuns.map(r => r.tool), ['read_fields', 'write_report'], 'real underlying tools executed in learned order')
  assert.deepEqual(newRuns[0].args, { table: 'v4' })
  assert.deepEqual(newRuns[1].args, { month: '5月', table: 'v4', path: 'reports/monthly.md' }, 'caller only passed month; literals are bound')

  // Validation errors are real tool errors (not silently ignored).
  for (const [badArgs, needle] of [[{}, '缺少参数'], [{ month: 5 }, '应为 string'], [{ month: '6月', extra: 1 }, '未知参数']]) {
    const before = h.toolLog.length
    const bad = await ctx._invoke(methodToolName, badArgs, { agent: { id: sid } })
    assert.equal(bad.result.isError, true)
    assert.match(bad.result.error.message, /参数校验失败/)
    assert.ok(bad.result.error.message.includes(needle))
    assert.equal(h.toolLog.length, before, 'invalid args never execute a step')
  }

  // A real step failure must propagate with its position and real reason; it must not be swallowed.
  ctx._failNext('write_report', '磁盘已满')
  const beforeFail = h.toolLog.length
  const failed = await ctx._invoke(methodToolName, { month: '6月' }, { agent: { id: sid }, callId: 'qa_method_call_fail' })
  assert.equal(failed.result.isError, true)
  assert.match(failed.result.error.message, /第 2 步/)
  assert.match(failed.result.error.message, /write_report/)
  assert.match(failed.result.error.message, /磁盘已满/)
  assert.deepEqual(h.toolLog.slice(beforeFail).map(r => r.tool), ['read_fields', 'write_report'], 'first step ran; second attempted for real')
  await h.assistant(sid, { text: '方法失败，已如实收到错误', dt: 150 })
  await h.endTurn(sid)
  await h.flush(sid)

  // Nested attempts are recorded as real observations; outer method attempt is flagged ownTool.
  const attemptFiles = (await fsp.readdir(path.join(dataDir, 'raw'))).filter(f => f.startsWith('tool-attempts-'))
  const attempts = (await Promise.all(attemptFiles.map(f => readJsonl(path.join(dataDir, 'raw', f))))).flat().filter(a => a.phase === 'final')
  const outer = attempts.find(a => a.callId === outerCallId)
  assert.ok(outer && outer.ownTool === true && outer.isError === false && outer.toolName === methodToolName)
  const nested = attempts.filter(a => a.toolName === 'write_report' && a.nested === true && a.sessionId === sid)
  assert.ok(nested.length >= 2, 'nested method steps recorded as nested attempts')
  assert.ok(nested.some(a => a.isError === true && a.nested === true && a.error.message.includes('磁盘已满')))
  assert.ok(nested.some(a => a.isError === false && a.nested === true))

  // A method call never creates new experiences/method recursion: only the original experience exists.
  await h.tick()
  assert.equal(runtime.engine.state.experiences.length, 1)

  // After TTL expiry without stable success, the trial is demoted and the tool is unregistered.
  const active = runtime.engine.state.policies.find(p => p.active && p.kind === 'method')
  assert.ok(active)
  h.advance(active.expiresAt - h.now() + 1000)
  await h.tick()
  assert.notEqual(runtime.engine.state.experiences[0].level, 'method')
  assert.equal([...ctx._tools.keys()].some(n => n.startsWith('neuro_')), false, 'method tool removed from the real registry')
  const afterExpiry = await ctx._invoke(methodToolName, { month: '7月' }, { agent: { id: sid } })
  assert.equal(afterExpiry.result.isError, true, 'a removed method cannot be called any more')
  assert.match(afterExpiry.result.error.message, /not registered|已停用|已过期/)
  ctx._unload()
})

test('AC-24: HTTP routes are owner-only read-only; 401/403/405/400/404/200/HEAD, no-store JSON, real HTTP server works, no write route', async () => {
  const { ctx, runtime, dataDir } = await boot('routes')
  const h = new HostTrace(ctx, runtime)
  const sid = 'qa-routes'
  await h.cleanTurn(sid, 1, '生成11月月报', [{ name: 'write_report', args: { month: '11月', path: 'reports/nov.md' } }], { finalText: '初版完成' })
  await h.startTurn(sid, 2, '不对，字段口径错了，请重做')
  await h.tool(sid, 'read_fields', { table: 'v4' })
  await h.tool(sid, 'write_report', { month: '11月', table: 'v4', path: 'reports/nov.md' })
  await h.assistant(sid, { text: '已按 v4 修正', dt: 3000 })
  await h.endTurn(sid)
  await h.flush(sid)

  const consoleRoute = ctx._routes.find(r => r.path === '/api/neuro-memory/console')
  const evidenceRoute = ctx._routes.find(r => r.path === '/api/neuro-memory/evidence')
  assert.ok(consoleRoute && evidenceRoute)
  const owner = { principal: { kind: 'owner' } }
  const call = async (route, req, peer) => {
    const res = createFakeResponse()
    await route.handler(req, res, peer)
    return { status: res.statusCode, headers: res.headers, body: res.body, ended: res.ended }
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    for (const route of [consoleRoute, evidenceRoute]) {
      const r = await call(route, { method, url: route.path + '?id=' + sid }, owner)
      assert.equal(r.status, 405, `${method} ${route.path}`)
      assert.equal(r.headers.allow ?? r.headers.Allow, 'GET, HEAD')
      const body = JSON.parse(r.body)
      assert.equal(body.code, 'METHOD_NOT_ALLOWED')
      assert.equal(typeof body.error, 'string')
    }
  }
  for (const route of [consoleRoute, evidenceRoute]) {
    for (const peer of [undefined, {}, { principal: {} }, { principal: { kind: 'guest' } }, { principal: { kind: 'agent' } }]) {
      const r = await call(route, { method: 'GET', url: route.path + '?id=' + sid }, peer)
      const expected = !peer?.principal?.kind ? 401 : 403
      assert.equal(r.status, expected, JSON.stringify(peer))
      assert.equal(JSON.parse(r.body).code, expected === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN')
    }
  }
  // Owner GET console
  const ok = await call(consoleRoute, { method: 'GET', url: '/api/neuro-memory/console' }, owner)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(ok.headers['cache-control'], 'no-store')
  const snap = JSON.parse(ok.body)
  assert.equal(snap.version, 1)
  assert.equal(snap.source, 'real')
  assert.equal(snap.rows[0].conversationId, sid)
  assert.equal(snap.rows[0].penaltyPoints.length, 1)
  assert.equal(snap.rows[0].penaltyPoints[0].level, 'remember')
  assert.equal(snap.rows[0].penaltyPoints[0].levelLabel, '添加记忆级')
  // HEAD returns no body but same status and headers.
  for (const route of [consoleRoute, evidenceRoute]) {
    const head = await call(route, { method: 'HEAD', url: route.path + (route.path.endsWith('evidence') ? '?id=' + sid : '') }, owner)
    assert.equal(head.status, 200)
    assert.equal(head.body, undefined)
    assert.equal(head.headers['cache-control'], 'no-store')
  }
  // Evidence: 400 / 404 / 200 with facts vs inference separation, raw seq, history.
  const missing = await call(evidenceRoute, { method: 'GET', url: '/api/neuro-memory/evidence' }, owner)
  assert.equal(missing.status, 400)
  assert.equal(JSON.parse(missing.body).code, 'MISSING_ID')
  const unknown = await call(evidenceRoute, { method: 'GET', url: '/api/neuro-memory/evidence?id=does-not-exist' }, owner)
  assert.equal(unknown.status, 404)
  assert.equal(JSON.parse(unknown.body).code, 'NOT_FOUND')
  const evRes = await call(evidenceRoute, { method: 'GET', url: '/api/neuro-memory/evidence?id=' + encodeURIComponent(sid) }, owner)
  assert.equal(evRes.status, 200)
  const ev = JSON.parse(evRes.body)
  assert.equal(ev.version, 1)
  assert.equal(ev.conversationId, sid)
  assert.equal(ev.tasks.length, 2)
  assert.equal(ev.tasks[0].inference, true)
  assert.equal(ev.penaltyPoints.length, 1)
  const pp = ev.penaltyPoints[0]
  assert.equal(pp.facts.userQuote, '不对，字段口径错了，请重做')
  assert.equal(typeof pp.facts.pushbackSeq, 'number')
  assert.ok(pp.facts.reworkMs >= 3000)
  assert.ok(pp.inference.whyLevel.length > 0)
  assert.ok(pp.inference.safeguardBasis.includes('read_fields'))
  assert.ok(pp.evidence.some(e => e.sessionId === sid && e.seq === pp.facts.pushbackSeq && e.role === 'user'))
  assert.ok(pp.history.length >= 1 && pp.history[0].kind === 'extract')
  assert.ok(ev.metrics && ev.metrics.pushbackCount === 1 && ev.metrics.problemCount === 1)
  assert.ok(Array.isArray(ev.experiencePoints))
  // Only the two read resources exist; there is no write/trigger/approve route anywhere in the route table or runtime.
  assert.equal(ctx._routes.length, 2)
  assert.ok(ctx._routes.every(r => r.path.startsWith('/api/neuro-memory/') && r.auth === 'required'))
  assert.equal(typeof runtime.approve, 'undefined')

  // Real HTTP server bridging the handlers: status/headers survive real responses.
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const peer = url.searchParams.get('as') === 'guest' ? { principal: { kind: 'guest' } } : (url.searchParams.get('as') === 'anon' ? undefined : owner)
    const route = ctx._routes.find(r => r.path === url.pathname)
    if (!route) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found","code":"NOT_FOUND"}'); return }
    await route.handler(req, res, peer)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const base = `http://127.0.0.1:${port}`
    const live = await fetch(base + '/api/neuro-memory/console')
    assert.equal(live.status, 200)
    assert.equal(live.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(live.headers.get('cache-control'), 'no-store')
    const liveSnap = await live.json()
    assert.equal(liveSnap.rows[0].conversationId, sid)
    assert.equal(liveSnap.source, 'real')
    assert.equal((await fetch(base + '/api/neuro-memory/console', { method: 'POST' })).status, 405)
    assert.equal((await fetch(base + '/api/neuro-memory/console?as=guest')).status, 403)
    assert.equal((await fetch(base + '/api/neuro-memory/console?as=anon')).status, 401)
    assert.equal((await fetch(base + '/api/neuro-memory/evidence?id=missing')).status, 404)
    const headLive = await fetch(base + '/api/neuro-memory/console', { method: 'HEAD' })
    assert.equal(headLive.status, 200)
    assert.equal(await headLive.text(), '')
    // snapshot served over HTTP equals the core snapshot.
    assert.deepEqual(liveSnap, runtime.engine.snapshot(h.now()))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
  ctx._unload()
})

test('H1 fail-open (AC-02/20): malformed events or missing data never throw into the session/tool pipeline; hooks still call next()', async () => {
  const { ctx, runtime } = await boot('failopen')
  const h = new HostTrace(ctx, runtime)
  // Malformed session/event payloads are ignored safely.
  await ctx._emit('session/event', null, null)
  await ctx._emit('session/event', { id: 'x' }, { seq: 'not-a-number', type: 'user/message' })
  await ctx._emit('session/event', { id: 'x' }, { seq: 1, type: 'user/message', data: { content: 'not-an-array', source: { kind: 'user' }, role: 'user' } })
  // pre-execute with no matching episode still allows through next().
  let nextCalled = 0
  const decision = await ctx._waterfall('tools/pre-execute', [{ callId: 'c1', name: 'some_tool', arguments: { x: 1 }, agent: { id: 'nope' } }], async () => { nextCalled += 1; return { kind: 'allow' } })
  assert.equal(decision.kind, 'allow')
  assert.equal(nextCalled, 1)
  // A tool with unserialisable-ish/circular args: beginAttempt safeClone falls back without breaking execution.
  const circular = { month: '1月' }; circular.self = circular
  const invocation = await ctx._invoke('write_report', circular, { agent: { id: 'nope' }, callId: 'circular_call' })
  assert.equal(invocation.result.isError, false, 'plugin failure must never block a real tool: ' + JSON.stringify(invocation.result.error) + ' diagnostics=' + JSON.stringify(runtime.engine.state.diagnostics.map(d => d.message)))
  // Unknown session in prompt context returns empty string.
  assert.equal(ctx._contexts[0].text({ session: { id: 'nope' } }), '')
  assert.equal(ctx._contexts[0].text(undefined), '')
  // post-execute passes downstream decisions through when no notice applies.
  const downstream = { kind: 'accept', extra: 'kept' }
  const pd = await ctx._waterfall('tools/post-execute', [{ callId: 'c2', name: 'write_report', arguments: {}, agent: { id: 'nope' } }, { isError: false }], async () => downstream)
  assert.deepEqual(pd, downstream)
  // Malformed events must not stop later valid events from being processed.
  await h.startTurn('qa-after-malformed', 1, '生成11月月报')
  await h.endTurn('qa-after-malformed')
  assert.ok(runtime.engine.state.conversations.some(c => c.id === 'qa-after-malformed'))
  ctx._unload()
})

test('AC-27 config precedence: explicit config.dataDir beats env, env beats default DSH_HOME/neuro-memory', async () => {
  const { resolveDataDir } = await import('../../src/host/persistence.js')
  const envDir = freshDir('env-data')
  const cfg = freshDir('cfg-dir')
  assert.equal(resolveDataDir({ dataDir: cfg }, { NEURO_MEMORY_DATA_DIR: envDir, DSH_HOME: path.join(tmpRoot, 'ignored-home') }, () => path.join(tmpRoot, 'ignored-user')), path.resolve(cfg))
  assert.equal(resolveDataDir({}, { NEURO_MEMORY_DATA_DIR: envDir, DSH_HOME: path.join(tmpRoot, 'ignored-home') }, () => path.join(tmpRoot, 'ignored-user')), path.resolve(envDir))
  assert.equal(resolveDataDir({}, { DSH_HOME: path.join(tmpRoot, 'home-x') }, () => path.join(tmpRoot, 'ignored-user')), path.join(path.join(tmpRoot, 'home-x'), 'neuro-memory'))
  assert.equal(resolveDataDir({}, {}, () => path.join(tmpRoot, 'user-home')), path.join(path.join(tmpRoot, 'user-home'), '.dsh', 'neuro-memory'))
})
