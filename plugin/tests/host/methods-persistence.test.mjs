import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyRuntime } from '../../src/host/runtime.js'
import { generateTypeScript } from '../../src/core/methods.js'
import { createFakeCtx, createHostDriver, makeSession } from '../support/neuro-harness.mjs'

const DAY = 24 * 60 * 60 * 1000
const TASK = '执行发布检查，2 次'

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neuro-memory-host-'))
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })
  return dir
}

async function startHost(t, dir, clock, defineTools) {
  const ctx = createFakeCtx()
  const executed = []
  const tools = defineTools ?? {
    read: async args => { executed.push({ tool: 'read', args }); return `fields:${args.path}` },
    bash: async args => { executed.push({ tool: 'bash', args }); return `ran:${args.command}:${args.env}:${args.timeout}` },
    write: async args => { executed.push({ tool: 'write', args }); return `written:${args.path}` },
  }
  for (const [name, fn] of Object.entries(tools)) ctx._defineTool(name, fn)
  const runtime = applyRuntime(ctx, { dataDir: dir, sweepMs: 600000, evalDebounceMs: 5, persistDebounceMs: 5 }, { now: () => clock.t })
  await runtime.ready
  t.after(() => { try { ctx._unload() } catch { /* ignore */ } })
  const driver = createHostDriver(ctx, clock)
  return { ctx, runtime, driver, executed, clock }
}

async function buildMethodThroughHost(ctx, runtime, driver, clock, sid = 'method-host') {
  const session = makeSession(sid, { agentPreset: '发布助手' })
  const variants = [['staging', 30], ['prod', 60], ['prod', 45]]
  let turn = 0
  for (const [env, timeout] of variants) {
    turn += 1
    driver.startTurn(session, turn, TASK)
    await driver.tool(session, turn, 'read', { path: 'deploy.json' })
    await driver.tool(session, turn, 'bash', { command: 'deploy', env, timeout })
    driver.assistantText(session, turn, 99, '发布检查通过')
    driver.finishTurn(session, turn, 'completed')
  }
  return { session, turn }
}

test('H1/U12 method tool: registered real DSH tool executes learned steps with bound params, validates args, surfaces real step failures, writes real TS artifacts, and unregisters on demotion', async (t) => {
  const dir = tempDir(t)
  const clock = { t: 1_800_000_000_000 }
  const h = await startHost(t, dir, clock)
  const { ctx, runtime, driver, executed } = h
  const { session } = await buildMethodThroughHost(ctx, runtime, driver, clock)
  await runtime.runTick(clock.t)
  const exp = runtime.engine.state.experiences[0]
  assert.equal(exp.level, 'method')
  const policy = runtime.engine.state.policies.find(p => p.artifactId === exp.id && p.active)
  const spec = policy.methodSpec
  assert.match(spec.registeredToolName, /^neuro_read_bash_[0-9a-f]{4}$/)
  assert.equal(ctx._tools.has(spec.registeredToolName), true, 'method is registered as a real model-visible tool in ctx.tools')
  const tool = ctx._tools.get(spec.registeredToolName)
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['env', 'timeout'])
  assert.equal(tool.parameters.properties.env.type, 'string')
  assert.equal(tool.parameters.properties.timeout.type, 'number')
  assert.equal(tool.parameters.additionalProperties, false)
  assert.match(tool.description, /带参 TS 方法/)
  assert.match(tool.description, new RegExp(spec.tsFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.deepEqual(tool.output.schema, { type: 'string' })
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.execute, 'function')

  // Persisted TS artifact is the real generated source, matching MethodSpec hash + metadata file.
  await runtime.persistence.flush(clock.t)
  const tsPath = path.join(dir, spec.tsFile)
  assert.equal(fs.existsSync(tsPath), true)
  const ts = fs.readFileSync(tsPath, 'utf8')
  assert.equal(ts, generateTypeScript(JSON.parse(JSON.stringify(spec))))
  assert.match(ts, /export interface NeuroMethodParams/)
  assert.match(ts, /export async function runReadBash[0-9a-f]{4}\(params: NeuroMethodParams, tools: NeuroToolInvoker\): Promise<unknown\[\]>/)
  assert.match(ts, /tools\.call\("bash", \{/)
  assert.match(ts, /env: params\.env/)
  assert.match(ts, /timeout: params\.timeout/)
  assert.match(ts, /Evidence: ep_1, ep_2, ep_3/)
  const metadata = JSON.parse(fs.readFileSync(tsPath.replace(/\.ts$/, '.json'), 'utf8'))
  assert.equal(metadata.registeredToolName, spec.registeredToolName)
  assert.equal(metadata.tsHash, spec.tsHash)
  assert.equal(metadata.policyId, policy.id)
  assert.ok(fs.existsSync(path.join(dir, 'evolution', 'evolution.jsonl')))
  const evoLines = fs.readFileSync(path.join(dir, 'evolution', 'evolution.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.ok(evoLines.some(e => e.kind === 'method-generated' && e.artifactId === exp.id))
  assert.ok(evoLines.some(e => e.kind === 'extract' && e.to === 'prompt' && e.artifactId === exp.id))

  // Real invocation: the root tool body calls ctx.tools.execute for each learned step via the real read/bash tools.
  const agent = { id: session.id }
  driver.startTurn(session, 4, TASK)
  const executedBefore = executed.length
  const invoked = await ctx._invoke(spec.registeredToolName, { env: 'prod', timeout: 30 }, { agent })
  assert.equal(invoked.decision.kind, 'allow')
  assert.equal(invoked.result.isError, false)
  const payload = JSON.parse(invoked.result.value)
  assert.equal(payload.method, spec.registeredToolName)
  assert.equal(payload.experienceId, exp.id)
  assert.equal(payload.version, 1)
  assert.equal(payload.results.length, 2)
  assert.deepEqual(payload.results[0], { step: 1, tool: 'read', value: 'fields:deploy.json' })
  assert.deepEqual(payload.results[1], { step: 2, tool: 'bash', value: 'ran:deploy:prod:30' })
  const nestedCalls = executed.slice(executedBefore)
  assert.deepEqual(nestedCalls, [
    { tool: 'read', args: { path: 'deploy.json' } },
    { tool: 'bash', args: { command: 'deploy', env: 'prod', timeout: 30 } },
  ], 'nested steps executed with the caller param bindings and literal bindings')
  assert.match(invoked.result.content[0].text, /"method":"neuro_read_bash_/)
  const episode = runtime.engine.currentEpisode(session.id)
  const rootAttempt = runtime.engine.findAttempt(session.id, invoked.exec.callId)
  assert.equal(rootAttempt.ownTool, true)
  assert.equal(rootAttempt.isError, false)
  assert.equal(rootAttempt.decision.kind, 'allow')
  assert.equal(episode.work.rootCalls.length, 0, 'own method calls never feed new experience patterns')
  // nested real steps were observed as nested attempts, not as root rework/experience calls
  const nestedAttempts = runtime.engine.state.attempts.filter(a => a.nested === true && a.episodeId === episode.id)
  driver.assistantText(session, 4, 99, '方法完成'); driver.finishTurn(session, 4, 'completed')
  assert.equal(nestedAttempts.length, 2)
  assert.deepEqual(nestedAttempts.map(a => a.toolName), ['read', 'bash'])
  assert.equal(nestedAttempts.every(a => a.ownTool === false && a.isError === false), true)

  // Validation failures are real tool errors and execute no nested step.
  const executedBeforeInvalid = executed.length
  driver.startTurn(session, 5, TASK)
  const missing = await ctx._invoke(spec.registeredToolName, { env: 'prod' }, { agent })
  assert.equal(missing.result.isError, true)
  assert.match(missing.result.error.message, /参数校验失败/)
  assert.match(missing.result.error.message, /缺少参数：timeout/)
  const extra = await ctx._invoke(spec.registeredToolName, { env: 'prod', timeout: 30, extra: true }, { agent })
  assert.equal(extra.result.isError, true)
  assert.match(extra.result.error.message, /未知参数：extra/)
  const wrong = await ctx._invoke(spec.registeredToolName, { env: 42, timeout: '30' }, { agent })
  assert.equal(wrong.result.isError, true)
  assert.match(wrong.result.error.message, /参数 env 应为 string/)
  assert.match(wrong.result.error.message, /参数 timeout 应为 number/)
  assert.equal(executed.length, executedBeforeInvalid, 'invalid args never reach nested tools')

  // A nested step failing is surfaced honestly with the step position and real reason; never swallowed.
  ctx._defineTool('bash', async () => { throw new Error('deploy failed: exit code 1') })
  const failed = await ctx._invoke(spec.registeredToolName, { env: 'prod', timeout: 30 }, { agent })
  assert.equal(failed.result.isError, true)
  assert.match(failed.result.error.message, new RegExp(`方法 ${spec.registeredToolName} 第 2 步（bash）失败：deploy failed: exit code 1`))
  assert.match(failed.result.content[0].text, /^Error: 方法 neuro_read_bash_/)
  const failedRootAttempt = runtime.engine.findAttempt(session.id, failed.exec.callId)
  assert.equal(failedRootAttempt.isError, true)
  driver.assistantText(session, 5, 99, '方法调用失败，已告知错误'); driver.finishTurn(session, 5, 'completed')

  // TTL expiry of an unused method trial demotes it and immediately unregisters the tool.
  const dir2 = tempDir(t)
  const clock2 = { t: 1_800_000_000_000 }
  const h2 = await startHost(t, dir2, clock2)
  await buildMethodThroughHost(h2.ctx, h2.runtime, h2.driver, clock2, 'method-ttl')
  await h2.runtime.runTick(clock2.t)
  const exp2 = h2.runtime.engine.state.experiences[0]
  const policy2 = h2.runtime.engine.state.policies.find(p => p.artifactId === exp2.id && p.active)
  const name2 = policy2.methodSpec.registeredToolName
  assert.equal(h2.ctx._tools.has(name2), true)
  clock2.t += 10 * DAY
  await h2.runtime.runTick(clock2.t)
  assert.equal(exp2.level, 'prompt')
  assert.equal(h2.ctx._tools.has(name2), false, 'demoted method tool is unregistered immediately')
  const callAfter = await h2.ctx._invoke(name2, { env: 'prod', timeout: 30 }, { agent: { id: 'method-ttl' } })
  assert.equal(callAfter.result.isError, true)
  assert.match(callAfter.result.error.message, /not registered/)
  assert.equal(fs.existsSync(path.join(dir2, policy2.methodSpec.tsFile)), true, 'old TS version stays on disk after demotion')
})

async function runHostScenario(h, sid = 'persist-a') {
  const { ctx, runtime, driver, clock } = h
  const session = makeSession(sid, { agentPreset: '月报助手' })
  // penalty with safeguard across two turns (writes + read)
  driver.startTurn(session, 1, '核对字段并生成月报，3 份')
  await driver.tool(session, 1, 'write', { path: '月报.md', content: '初版' })
  driver.assistantText(session, 1, 99, '初版已完成'); driver.finishTurn(session, 1, 'completed')
  driver.startTurn(session, 2, '不对，字段漏了，重做')
  await driver.tool(session, 2, 'read', { path: '字段表.md' })
  await driver.tool(session, 2, 'write', { path: '月报.md', content: '修正版' })
  driver.assistantText(session, 2, 99, '已核对字段表并修正'); driver.finishTurn(session, 2, 'completed')
  // experience pattern: three clean identical tool sequences, parameterized → method trial
  const s2 = makeSession('persist-b', { agentPreset: '发布助手' })
  let turn = 0
  for (const [env, timeout] of [['staging', 30], ['prod', 60], ['prod', 45]]) {
    turn += 1
    driver.startTurn(s2, turn, TASK)
    await driver.tool(s2, turn, 'read', { path: 'deploy.json' })
    await driver.tool(s2, turn, 'bash', { command: 'deploy', env, timeout })
    driver.assistantText(s2, turn, 99, '发布检查通过'); driver.finishTurn(s2, turn, 'completed')
  }
  await runtime.runTick(clock.t)
  await runtime.persistence.flush(clock.t)
  return { sessionA: session, sessionB: s2 }
}

function stableSnapshot(snapshot) {
  return { ...snapshot, generatedAt: 0, status: { ...snapshot.status, lastEventAt: snapshot.status.lastEventAt } }
}

test('U9 restart: snapshot + raw tail replay reproduces conversations, events, penalties, experiences, levels and policies; duplicate delivery is idempotent', async (t) => {
  const dir = tempDir(t)
  const clock = { t: 1_800_000_000_000 }
  const h1 = await startHost(t, dir, clock)
  const sessions = await runHostScenario(h1)
  const before = await h1.runtime.getConsoleSnapshot()
  const beforeState = JSON.parse(JSON.stringify({
    counts: {
      conversations: h1.runtime.engine.state.conversations.length,
      episodes: h1.runtime.engine.state.episodes.length,
      penalties: h1.runtime.engine.state.penalties.length,
      experiences: h1.runtime.engine.state.experiences.length,
      policies: h1.runtime.engine.state.policies.length,
      evolutions: h1.runtime.engine.state.evolutions.length,
      attempts: h1.runtime.engine.state.attempts.length,
      eventCount: h1.runtime.engine.state.rawCursor.eventCount,
    },
    penalties: h1.runtime.engine.state.penalties.map(p => ({ id: p.id, signature: p.signature, level: p.level, status: p.status, occurrenceCount: p.occurrenceCount, policyId: p.policyId })),
    experiences: h1.runtime.engine.state.experiences.map(e => ({ id: e.id, level: e.level, status: e.status, repetitionCount: e.repetitionCount, cohortKey: e.cohortKey, policyId: e.policyId })),
    policies: h1.runtime.engine.state.policies.map(p => ({ id: p.id, artifactId: p.artifactId, kind: p.kind, version: p.version, active: p.active, trial: p.trial, expiresAt: p.expiresAt })),
    evolutions: h1.runtime.engine.state.evolutions.map(e => ({ id: e.id, kind: e.kind, artifactId: e.artifactId, to: e.to })),
  }))
  assert.equal(before.rows.length, 2)
  assert.ok(beforeState.counts.penalties >= 1 && beforeState.counts.experiences >= 1)
  await h1.runtime.persistence.flush(clock.t)
  h1.ctx._unload()
  // RV-10: dispose() returns a promise that settles after the final flush. Wait for it instead of
  // sleeping a fixed 30 ms, otherwise a slow final flush can overwrite files this test corrupts.
  await h1.runtime.dispose()
  await new Promise(resolve => setTimeout(resolve, 30))

  const clock2 = { t: clock.t + 5000 }
  const h2 = await startHost(t, dir, clock2)
  assert.equal(h2.runtime.lastReplay.corruptLines, 0)
  const after = await h2.runtime.getConsoleSnapshot()
  assert.deepEqual(after.rows, before.rows, 'restored rows equal pre-restart rows item by item')
  assert.equal(after.status.eventCount, before.status.eventCount)
  const afterState = h2.runtime.engine.state
  assert.equal(afterState.conversations.length, beforeState.counts.conversations)
  assert.equal(afterState.episodes.length, beforeState.counts.episodes)
  assert.equal(afterState.penalties.length, beforeState.counts.penalties)
  assert.equal(afterState.experiences.length, beforeState.counts.experiences)
  assert.equal(afterState.policies.length, beforeState.counts.policies)
  assert.equal(afterState.evolutions.length, beforeState.counts.evolutions)
  assert.equal(afterState.attempts.length, beforeState.counts.attempts)
  assert.equal(afterState.rawCursor.eventCount, beforeState.counts.eventCount)
  assert.deepEqual(afterState.penalties.map(p => ({ id: p.id, signature: p.signature, level: p.level, status: p.status, occurrenceCount: p.occurrenceCount, policyId: p.policyId })), beforeState.penalties)
  assert.deepEqual(afterState.experiences.map(e => ({ id: e.id, level: e.level, status: e.status, repetitionCount: e.repetitionCount, cohortKey: e.cohortKey, policyId: e.policyId })), beforeState.experiences)
  assert.deepEqual(afterState.policies.map(p => ({ id: p.id, artifactId: p.artifactId, kind: p.kind, version: p.version, active: p.active, trial: p.trial, expiresAt: p.expiresAt })), beforeState.policies)
  assert.deepEqual(afterState.evolutions.map(e => ({ id: e.id, kind: e.kind, artifactId: e.artifactId, to: e.to })), beforeState.evolutions)
  // Method tool is re-registered after restart from persisted MethodSpec.
  const methodPolicy = afterState.policies.find(p => p.active && p.kind === 'method')
  assert.ok(methodPolicy)
  assert.equal(h2.ctx._tools.has(methodPolicy.methodSpec.registeredToolName), true)
  assert.equal(fs.existsSync(path.join(dir, methodPolicy.methodSpec.tsFile)), true)

  // Duplicate delivery of an already ingested event (same sessionId + seq) must not change any derived state.
  const rawFile = fs.readdirSync(path.join(dir, 'raw')).find(f => f.startsWith('session-events-'))
  const firstRecord = fs.readFileSync(path.join(dir, 'raw', rawFile), 'utf8').trim().split('\n').map(JSON.parse)[0]
  const snapshotBeforeDup = JSON.stringify((await h2.runtime.getConsoleSnapshot()).rows)
  h2.ctx._emit('session/event', sessions.sessionA, { seq: firstRecord.seq, time: firstRecord.time, type: firstRecord.type, data: firstRecord.data })
  const snapshotAfterDup = JSON.stringify((await h2.runtime.getConsoleSnapshot()).rows)
  assert.equal(snapshotAfterDup, snapshotBeforeDup)
  assert.equal(h2.runtime.engine.state.rawCursor.eventCount, beforeState.counts.eventCount)
  await h2.runtime.persistence.flush(clock2.t)
})

test('U9 recovery: truncated/corrupt raw lines are skipped with diagnostics; corrupt snapshot falls back to prev + tail replay; both snapshots corrupt rebuilds from raw logs', async (t) => {
  const dir = tempDir(t)
  const clock = { t: 1_800_000_000_000 }
  const h1 = await startHost(t, dir, clock)
  await runHostScenario(h1)
  const baseline = await h1.runtime.getConsoleSnapshot()
  // Two flushes guarantee snapshot.prev.json exists and differs from snapshot.json.
  await h1.runtime.persistence.flush(clock.t)
  await h1.runtime.persistence.flush(clock.t)
  h1.ctx._unload()
  await h1.runtime.dispose()
  await new Promise(resolve => setTimeout(resolve, 30))
  // Append a truncated half-line and garbage to the real raw log (simulating a crash mid-append).
  const rawFiles = fs.readdirSync(path.join(dir, 'raw'))
  const eventFile = rawFiles.find(f => f.startsWith('session-events-'))
  fs.appendFileSync(path.join(dir, 'raw', eventFile), '{"kind":"session-event","sessionId":"half-written","seq":999,"type":"user/mess', 'utf8')
  // 1) Valid snapshot + corrupt raw tail → recovers to baseline with a diagnostic, no crash.
  const clock2 = { t: clock.t + 1000 }
  const h2 = await startHost(t, dir, clock2)
  assert.equal(h2.runtime.lastReplay.corruptLines, 1)
  assert.ok(h2.runtime.engine.state.diagnostics.some(d => /损坏行已跳过/.test(d.message)))
  const rec1 = await h2.runtime.getConsoleSnapshot()
  assert.deepEqual(rec1.rows, baseline.rows)
  assert.equal(rec1.status.eventCount, baseline.status.eventCount)
  // 2) Corrupt main snapshot while prev is valid → falls back to prev, replays raw tail, converges to baseline.
  await h2.runtime.persistence.flush(clock2.t)
  h2.ctx._unload()
  await h2.runtime.dispose()
  await new Promise(resolve => setTimeout(resolve, 30))
  const snapPath = path.join(dir, 'state', 'snapshot.json')
  const prevPath = path.join(dir, 'state', 'snapshot.prev.json')
  assert.equal(fs.existsSync(prevPath), true)
  const validJson = fs.readFileSync(snapPath, 'utf8')
  fs.writeFileSync(snapPath, '{"schemaVersion":1,"broken":', 'utf8')
  const clock3 = { t: clock2.t + 1000 }
  const h3 = await startHost(t, dir, clock3)
  assert.ok(h3.runtime.engine.state.diagnostics.some(d => /快照损坏|回退/.test(d.message)))
  assert.ok(h3.runtime.lastReplay.events >= 0 || h3.runtime.lastReplay.duplicates >= 0)
  const rec2 = await h3.runtime.getConsoleSnapshot()
  assert.deepEqual(rec2.rows, baseline.rows, 'prev snapshot + raw tail replay reproduces the rows')
  assert.equal(rec2.status.eventCount, baseline.status.eventCount)
  assert.equal(h3.runtime.engine.state.penalties.length, h1.runtime.engine.state.penalties.length)
  assert.equal(h3.runtime.engine.state.experiences.length, h1.runtime.engine.state.experiences.length)
  // 3) Both snapshots corrupt → rebuild from empty state by replaying all raw logs, with diagnostics.
  h3.ctx._unload()
  await h3.runtime.dispose()
  await new Promise(resolve => setTimeout(resolve, 30))
  fs.writeFileSync(snapPath, 'not json at all', 'utf8')
  fs.writeFileSync(prevPath, '{"schemaVersion":999}', 'utf8')
  const clock4 = { t: clock3.t + 1000 }
  const h4 = await startHost(t, dir, clock4)
  const diag4 = h4.runtime.engine.state.diagnostics.map(d => d.message).join('\n')
  assert.match(diag4, /快照不可用|从空状态重建/)
  const rec3 = await h4.runtime.getConsoleSnapshot()
  assert.equal(rec3.rows.length, baseline.rows.length)
  assert.deepEqual(rec3.rows.map(r => ({ id: r.conversationId, title: r.title, taskAmount: r.taskAmount, problemCount: r.problemCount, pushbackCount: r.pushbackCount, reworkMs: r.reworkMs, penalties: r.penaltyPoints.map(p => [p.title, p.level, p.levelLabel, p.status]), experiences: r.experiencePoints.map(e => [e.title, e.level, e.levelLabel, e.repetitionCount, e.status]) })), baseline.rows.map(r => ({ id: r.conversationId, title: r.title, taskAmount: r.taskAmount, problemCount: r.problemCount, pushbackCount: r.pushbackCount, reworkMs: r.reworkMs, penalties: r.penaltyPoints.map(p => [p.title, p.level, p.levelLabel, p.status]), experiences: r.experiencePoints.map(e => [e.title, e.level, e.levelLabel, e.repetitionCount, e.status]) })))
  assert.equal(rec3.status.eventCount, baseline.status.eventCount)
  assert.ok(h4.runtime.engine.state.penalties.length >= 1)
  assert.ok(h4.runtime.engine.state.experiments === undefined)
  assert.ok(fs.existsSync(snapPath), 'new snapshot written after rebuild')
  assert.ok(validJson.length > 0)
})

test('U9 data directory isolation: two plugin instances with different dataDir never share state', async (t) => {
  const dirA = tempDir(t)
  const dirB = tempDir(t)
  const clockA = { t: 1_800_000_000_000 }
  const clockB = { t: 1_800_000_000_000 }
  const a = await startHost(t, dirA, clockA)
  const b = await startHost(t, dirB, clockB)
  const session = makeSession('isolated-session')
  a.driver.startTurn(session, 1, '只在 A 的任务'); a.driver.assistantText(session, 1, 1, 'ok'); a.driver.finishTurn(session, 1, 'completed')
  assert.equal((await a.runtime.getConsoleSnapshot()).rows.length, 1)
  assert.equal((await b.runtime.getConsoleSnapshot()).rows.length, 0)
  assert.deepEqual(fs.readdirSync(path.join(dirB, 'raw')), [])
  assert.notEqual(dirA, dirB)
})
