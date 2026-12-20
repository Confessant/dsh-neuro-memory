// Independent acceptance tests for durability/recovery of the generated Host plugin:
// snapshot + raw tail replay, duplicate idempotency, corrupt snapshot/prev/raw-line recovery,
// raw-log preservation, data-dir isolation, and method artifacts/tools across restarts.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../index.js'
import { createQaCtx, HostTrace } from './_host.mjs'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'neuro-qa-persist-'))
process.on('exit', () => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ } })
let n = 0
const freshDir = tag => path.join(tmpRoot, `${tag}-${++n}`)
const START = 1_950_000_000_000
const DAY = 86_400_000
const readTool = { name: 'read_fields', args: { table: 'v4' } }
const write = (month, extra = {}) => ({ name: 'write_report', args: { month, table: 'v4', path: 'reports/monthly.md', ...extra } })

async function bootAt(dataDir, { clockStart = START } = {}) {
  const ctx = createQaCtx()
  const runtime = apply(ctx, { dataDir, sweepMs: 600000, evalDebounceMs: 3, persistDebounceMs: 3 })
  await runtime.ready
  const h = new HostTrace(ctx, runtime, { start: clockStart })
  return { ctx, runtime, h }
}
async function readJsonl(file) {
  return (await fsp.readFile(file, 'utf8')).split('\n').filter(l => l.trim().length > 0).map(l => JSON.parse(l))
}
async function rawFiles(dataDir) {
  const rawDir = path.join(dataDir, 'raw')
  const names = await fsp.readdir(rawDir)
  const events = (await Promise.all(names.filter(f => f.startsWith('session-events-')).map(f => readJsonl(path.join(rawDir, f))))).flat()
  const attempts = (await Promise.all(names.filter(f => f.startsWith('tool-attempts-')).map(f => readJsonl(path.join(rawDir, f))))).flat()
  return { names, events, attempts }
}

async function richScenario(h, sid = 'qa-persist-session') {
  await h.cleanTurn(sid, 1, '生成11月月报', [write('11月')], { finalText: '初版完成', finalUsage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } })
  await h.rejectedThenCorrected(sid, 2, 3, {
    taskText: '生成12月月报',
    firstTools: [{ name: 'write_report', args: { month: '12月', path: 'reports/12月.md' } }],
    secondTools: [readTool, { name: 'write_report', args: { month: '12月', table: 'v4', path: 'reports/12月.md' } }],
    correctionDelayMs: 4000,
  })
  await h.startTurn(sid, 4, '生成1月月报')
  const reminder = await h.promptContext(sid, { commit: true })
  assert.match(reminder, /【经验回执 NM-/)
  await h.tool(sid, 'read_fields', { table: 'v4' })
  await h.tool(sid, 'write_report', { month: '1月', table: 'v4', path: 'reports/monthly.md' })
  await h.assistant(sid, { text: '完成', dt: 150 })
  await h.endTurn(sid)
  await h.tick()
  await h.flush(sid)
}

test('AC-05/18: snapshot + raw tail replay after restart reproduces conversations, events, penalties, experiences, levels and policies; duplicate event delivery is idempotent; raw logs are preserved', async () => {
  const dataDir = freshDir('restart')
  const first = await bootAt(dataDir)
  await richScenario(first.h)
  const sid = 'qa-persist-session'
  const snap1 = await first.runtime.getConsoleSnapshot()
  const state1 = first.runtime.engine.state
  const evo1 = state1.evolutions.length
  const raw1 = await rawFiles(dataDir)
  assert.equal(raw1.events.length, first.h.events.length)
  assert.ok(raw1.events.length > 10)
  assert.ok(state1.penalties.length === 1 && state1.experiences.length >= 1)
  assert.ok(state1.policies.length >= 2)
  assert.equal(state1.penalties[0].level, 'remember')
  assert.ok(raw1.events.some(e => e.type === 'tool/call'))
  const finals1 = raw1.attempts.filter(a => a.phase === 'final')
  assert.ok(finals1.length >= 6, 'every real tool call has a final observation')
  assert.ok(finals1.every(a => typeof a.isError === 'boolean' && Number.isFinite(a.durationMs) && a.endedAt >= a.startedAt))
  assert.ok(finals1.every(a => typeof a.toolName === 'string' && a.argumentsRaw !== undefined))
  assert.ok(finals1.some(a => a.toolName === 'read_fields' && a.decision?.kind === 'allow'))
  const snapshotBeforeText = await fsp.readFile(path.join(dataDir, 'state', 'snapshot.json'), 'utf8')
  const evolutionBefore = await fsp.readFile(path.join(dataDir, 'evolution', 'evolution.jsonl'), 'utf8')
  const eventSeqBefore = first.h.seqs.get(sid)
  first.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 40))

  // Restart from the same data directory.
  const second = await bootAt(dataDir)
  const snap2 = await second.runtime.getConsoleSnapshot()
  const state2 = second.runtime.engine.state
  assert.deepEqual(snap2.rows, snap1.rows, 'console rows are identical after restart')
  assert.equal(snap2.status.eventCount, snap1.status.eventCount)
  assert.equal(snap2.status.conversationCount, 1)
  assert.equal(snap2.rev, snap1.rev)
  assert.equal(state2.penalties.length, state1.penalties.length)
  assert.equal(state2.penalties[0].level, state1.penalties[0].level)
  assert.equal(state2.penalties[0].occurrenceCount, state1.penalties[0].occurrenceCount)
  assert.equal(state2.experiences.length, state1.experiences.length)
  assert.equal(state2.experiences[0].level, state1.experiences[0].level)
  assert.equal(state2.experiences[0].repetitionCount, state1.experiences[0].repetitionCount)
  assert.equal(state2.policies.length, state1.policies.length)
  assert.equal(state2.evolutions.length, evo1)
  assert.equal(state2.rawCursor.eventCount, state1.rawCursor.eventCount)
  assert.equal(state2.rawCursor.attemptCount, state1.rawCursor.attemptCount)
  // Restart did not append duplicate evolution lines or delete raw logs.
  assert.equal(await fsp.readFile(path.join(dataDir, 'evolution', 'evolution.jsonl'), 'utf8'), evolutionBefore)
  const raw2 = await rawFiles(dataDir)
  assert.ok(raw2.events.length >= raw1.events.length && raw2.attempts.length >= raw1.attempts.length)
  assert.ok((await fsp.readFile(path.join(dataDir, 'state', 'snapshot.json'), 'utf8')).length > 100)

  // Duplicate delivery of an already-seen event (same sessionId + seq) must not double count.
  const lastUserEvent = [...first.h.events].reverse().find(e => e.type === 'user/message')
  const seqBefore = second.h.seqs.get(sid) ?? eventSeqBefore
  second.h.seqs.set(sid, seqBefore)
  second.h.clock.t = first.h.clock.t
  const beforeRev = second.runtime.engine.state.rev
  await second.ctx._emit('session/event', { id: sid, header: { id: sid, createdAt: START } }, { seq: lastUserEvent.seq, time: lastUserEvent.time, type: lastUserEvent.type, data: lastUserEvent.data })
  const stateDup = second.runtime.engine.state
  assert.equal(stateDup.rawCursor.eventCount, state1.rawCursor.eventCount, 'duplicate event not counted again')
  assert.equal(stateDup.penalties[0].occurrenceCount, 1)
  assert.equal(stateDup.conversations[0].taskAmount, state1.conversations[0].taskAmount)
  assert.equal(stateDup.rev, beforeRev, 'duplicate event changes nothing')
  const snapDup = await second.runtime.getConsoleSnapshot()
  assert.deepEqual(snapDup.rows, snap1.rows)

  // New work after restart continues from the persisted seq and is counted exactly once.
  await second.h.cleanTurn(sid, 5, '生成2月月报', [write('2月')], { finalText: '完成' })
  await second.h.flush(sid)
  const snap3 = await second.runtime.getConsoleSnapshot()
  assert.equal(snap3.rows[0].taskAmount, 5)
  assert.equal(snap3.rows[0].conversationId, sid)
  assert.equal(snap3.rows[0].experiencePoints.length >= 1, true)
  const raw3 = await rawFiles(dataDir)
  assert.equal(raw3.events.length, raw1.events.length + second.h.events.length + 1, 'duplicate appended once to raw, then only new events appended')
  second.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('AC-05: corrupt primary snapshot falls back to snapshot.prev.json with diagnosis; truncated/corrupt raw lines are skipped without breaking valid records', async () => {
  const dataDir = freshDir('corrupt-primary')
  const first = await bootAt(dataDir)
  await richScenario(first.h)
  await first.h.flush()
  const snapBefore = await first.runtime.getConsoleSnapshot()
  const stateBefore = JSON.parse(JSON.stringify(first.runtime.engine.state))
  first.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 40))

  const stateDir = path.join(dataDir, 'state')
  assert.ok(fs.existsSync(path.join(stateDir, 'snapshot.prev.json')), 'prev snapshot exists after flush')
  // Corrupt the primary snapshot, keep prev valid, append a truncated raw line and a corrupt line in the middle.
  await fsp.writeFile(path.join(stateDir, 'snapshot.json'), '{"schemaVersion":1,"broken":', 'utf8')
  const rawDir = path.join(dataDir, 'raw')
  const evFile = path.join(rawDir, (await fsp.readdir(rawDir)).find(f => f.startsWith('session-events-')))
  const attFile = path.join(rawDir, (await fsp.readdir(rawDir)).find(f => f.startsWith('tool-attempts-')))
  const evText = await fsp.readFile(evFile, 'utf8')
  const attText = await fsp.readFile(attFile, 'utf8')
  await fsp.writeFile(evFile, evText + '{"kind":"session-event","sessionId":"broken","seq":', 'utf8')
  await fsp.writeFile(attFile, attText + '{not-json-at-all}\n', 'utf8')

  const second = await bootAt(dataDir)
  const st = second.runtime.engine.state
  assert.equal(second.runtime.lastReplay.corruptLines, 2, 'both the truncated raw events line and the corrupt attempt line were diagnosed/skipped')
  assert.ok(st.diagnostics.some(d => /快照损坏/.test(d.message)), 'snapshot corruption is diagnosed')
  assert.ok(st.diagnostics.some(d => /原始日志.*损坏行已跳过/.test(d.message)), 'raw line corruption is diagnosed')
  assert.equal(st.rawCursor.sessions.broken, undefined, 'the truncated line was not accepted as an event')
  assert.deepEqual(second.runtime.engine.snapshot(START).rows, snapBefore.rows, 'state fully recovered from prev + raw tail replay')
  assert.equal(st.penalties.length, stateBefore.penalties.length)
  assert.equal(st.penalties[0].occurrenceCount, stateBefore.penalties[0].occurrenceCount)
  assert.equal(st.experiences.length, stateBefore.experiences.length)
  assert.equal(st.policies.length, stateBefore.policies.length)
  // Raw logs still exist and still contain all original valid lines after corruption.
  assert.ok((await fsp.readFile(evFile, 'utf8')).startsWith(evText))
  assert.ok((await fsp.readFile(attFile, 'utf8')).startsWith(attText))
  // Plugin remains functional after recovery.
  await second.h.cleanTurn('qa-after-recovery', 1, '恢复后继续记录', [write('3月')], { finalText: '完成' })
  await second.h.flush('qa-after-recovery')
  const snapAfter = await second.runtime.getConsoleSnapshot()
  assert.equal(snapAfter.rows.some(r => r.conversationId === 'qa-after-recovery'), true)
  assert.equal(snapAfter.rows.find(r => r.conversationId === 'qa-after-recovery').problemCount, 0)
  second.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('AC-05: when both snapshots are corrupt, the plugin rebuilds from raw logs with a diagnosis without crashing', async () => {
  const dataDir = freshDir('corrupt-both')
  const first = await bootAt(dataDir)
  await richScenario(first.h)
  const snapBefore = await first.runtime.getConsoleSnapshot()
  first.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 40))
  const stateDir = path.join(dataDir, 'state')
  await fsp.writeFile(path.join(stateDir, 'snapshot.json'), 'not json', 'utf8')
  await fsp.writeFile(path.join(stateDir, 'snapshot.prev.json'), 'also not json', 'utf8')
  const third = await bootAt(dataDir)
  const st = third.runtime.engine.state
  assert.ok(st.diagnostics.some(d => /快照不可用.*从空状态重建/.test(d.message)))
  assert.ok(third.runtime.lastReplay.events > 0 && third.runtime.lastReplay.attempts > 0)
  const rebuilt = await third.runtime.getConsoleSnapshot()
  assert.equal(rebuilt.rows.length, snapBefore.rows.length)
  const row = rebuilt.rows.find(r => r.conversationId === 'qa-persist-session')
  const before = snapBefore.rows.find(r => r.conversationId === 'qa-persist-session')
  assert.ok(row, 'conversation rebuilt from raw log')
  assert.equal(row.taskAmount, before.taskAmount)
  assert.equal(row.title, before.title)
  assert.equal(row.pushbackCount, before.pushbackCount)
  assert.equal(row.problemCount, before.problemCount)
  assert.equal(row.penaltyPoints.length, before.penaltyPoints.length)
  assert.equal(row.experiencePoints.length, before.experiencePoints.length)
  // Observation-derived values are replayed too (attempt records), so tool failure/denial evidence survives a total snapshot loss.
  assert.equal(row.penaltyPoints[0].levelLabel, before.penaltyPoints[0].levelLabel)
  third.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('AC-05/27: two plugin instances with different dataDir never share state or raw logs', async () => {
  const a = await bootAt(freshDir('iso-a'))
  const b = await bootAt(freshDir('iso-b'))
  await a.h.cleanTurn('session-a', 1, '生成11月月报', [write('11月')], { finalText: '完成' })
  await a.h.flush('session-a')
  await b.h.cleanTurn('session-b', 1, '整理会议纪要', [{ name: 'write_report', args: { month: '无', path: 'notes/meeting.md' } }], { finalText: '完成' })
  await b.h.flush('session-b')
  const sa = await a.runtime.getConsoleSnapshot()
  const sb = await b.runtime.getConsoleSnapshot()
  assert.deepEqual(sa.rows.map(r => r.conversationId), ['session-a'])
  assert.deepEqual(sb.rows.map(r => r.conversationId), ['session-b'])
  assert.equal(a.runtime.dataDir !== b.runtime.dataDir, true)
  const rawA = await rawFiles(a.runtime.dataDir)
  const rawB = await rawFiles(b.runtime.dataDir)
  assert.ok(rawA.events.every(e => e.sessionId === 'session-a'))
  assert.ok(rawB.events.every(e => e.sessionId === 'session-b'))
  a.ctx._unload(); b.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('AC-13/18/28: method TS artifacts persist, the registered method tool is restored after restart, and retiring the method unregisters the tool while keeping old TS/evidence', async () => {
  const dataDir = freshDir('method-restart')
  const first = await bootAt(dataDir)
  const h = first.h
  const sid = 'qa-method-restart'
  await h.cleanTurn(sid, 1, '生成11月月报', [readTool, write('11月')])
  await h.cleanTurn(sid, 2, '生成12月月报', [readTool, write('12月')])
  await h.startTurn(sid, 3, '生成1月月报')
  const reminder = await h.promptContext(sid, { commit: true })
  assert.match(reminder, /【经验回执 NM-/)
  await h.tool(sid, 'read_fields', { table: 'v4' })
  await h.tool(sid, 'write_report', { month: '1月', table: 'v4', path: 'reports/monthly.md' })
  await h.assistant(sid, { text: '完成', dt: 150 })
  await h.endTurn(sid)
  await h.tick()
  const exp = first.runtime.engine.state.experiences.find(e => e.title.includes('read_fields'))
  assert.ok(exp && exp.level === 'method')
  const toolName = [...first.ctx._tools.keys()].find(n => n.startsWith('neuro_'))
  assert.ok(toolName, 'method tool registered in first process')
  await h.flush(sid)
  const tsPath = path.join(dataDir, 'methods', exp.id, 'v1.ts')
  const tsText = await fsp.readFile(tsPath, 'utf8')
  assert.match(tsText, /export interface NeuroMethodParams/)
  assert.match(tsText, /export async function run/)
  const rawBefore = await rawFiles(dataDir)
  const evoBefore = (await readJsonl(path.join(dataDir, 'evolution', 'evolution.jsonl'))).length
  const methodNameBefore = toolName
  first.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 40))

  // Restart: plugin re-registers the active method tool from the persisted MethodSpec.
  const second = await bootAt(dataDir)
  const toolAfter = [...second.ctx._tools.keys()].find(n => n.startsWith('neuro_'))
  assert.equal(toolAfter, methodNameBefore, 'active method tool re-registered after restart')
  assert.equal(second.ctx._tools.get(toolAfter).parameters.properties.month.type, 'string')
  // Call it after restart; it really executes the persisted steps.
  await second.h.startTurn(sid, 4, '生成5月月报')
  const beforeLog = second.h.toolLog.length
  const inv = await second.ctx._invoke(toolName, { month: '5月' }, { agent: { id: sid }, callId: 'post_restart_method' })
  assert.equal(inv.result.isError, false, inv.result.error?.message)
  assert.deepEqual(JSON.parse(inv.result.value).results.map(r => r.value), ['fields:v4', 'written:5月@v4'])
  assert.deepEqual(second.h.toolLog.slice(beforeLog).map(r => r.tool), ['read_fields', 'write_report'])
  await second.h.assistant(sid, { text: '方法完成', dt: 100 })
  await second.h.endTurn(sid)
  await second.h.tick()
  await second.h.flush(sid)

  // Advance beyond TTL and tick: method demoted, tool unregistered, artifact + raw evidence retained, evolution appended.
  const active = second.runtime.engine.state.policies.find(p => p.active && p.kind === 'method')
  assert.ok(active)
  second.h.advance(active.expiresAt - second.h.now() + 1000)
  await second.h.tick()
  const expAfter = second.runtime.engine.state.experiences.find(e => e.id === exp.id)
  assert.notEqual(expAfter.level, 'method')
  assert.equal([...second.ctx._tools.keys()].some(n => n.startsWith('neuro_')), false)
  assert.equal(await fsp.readFile(tsPath, 'utf8'), tsText, 'old TS artifact retained verbatim after retiring/demotion')
  const rawAfter = await rawFiles(dataDir)
  assert.ok(rawAfter.events.length > rawBefore.events.length)
  assert.deepEqual(rawAfter.events.slice(0, rawBefore.events.length).map(e => `${e.sessionId}:${e.seq}`), rawBefore.events.map(e => `${e.sessionId}:${e.seq}`), 'earlier raw events are append-only and intact')
  const evoLines = await readJsonl(path.join(dataDir, 'evolution', 'evolution.jsonl'))
  assert.ok(evoLines.length > evoBefore)
  assert.equal(evoLines.length, second.runtime.engine.state.evolutions.length, 'evolution.jsonl matches state.evolutions one-to-one after restart (no duplicated audit lines)')
  assert.ok(evoLines.some(e => e.kind === 'method-generated' && e.artifactId === exp.id))
  assert.ok(evoLines.some(e => e.kind === 'demote' && e.artifactId === exp.id && e.from === 'method' && e.to === 'prompt'))
  second.ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 20))
})

test('AC-17/18 concurrency: overlapping session/flush and debounced persist must append each evolution audit record exactly once', async () => {
  const dataDir = freshDir('concurrent-flush')
  const { ctx, runtime, h } = await bootAt(dataDir)
  const sid = 'qa-concurrent-flush'
  // Two clean repeated turns create a real evolution (extract → prompt) that is pending on disk.
  await h.cleanTurn(sid, 1, '生成11月月报', [readTool, write('11月')])
  await h.cleanTurn(sid, 2, '生成12月月报', [readTool, write('12月')])
  const pending = runtime.engine.state.evolutions.length
  assert.ok(pending >= 1)
  // A real session/flush can overlap the plugin's own debounced persistNow (session/flush handler calls
  // persistence.flush directly, bypassing the adapter's `persisting` mutex).
  await Promise.all([
    runtime.onSessionFlush(h._session(sid)),
    runtime.persistNow(),
    runtime.onSessionFlush(h._session(sid)),
  ])
  const lines = await readJsonl(path.join(dataDir, 'evolution', 'evolution.jsonl'))
  assert.equal(lines.length, pending, 'each EvolutionEvent is appended to evolution.jsonl exactly once under concurrent flushes')
  ctx._unload()
  await new Promise(resolve => setTimeout(resolve, 20))
})
