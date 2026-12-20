// QA-owned independent driver for the pure core engine.
// It speaks the *real* DSH event shapes observed in a live DSH 0.3.0-rc.4 headless run:
//   user/message      data = { role, content, source, id }
//   assistant/message data = { turn, step, message, usage?, stream? }
//   tool/call         data = { turn, step, callId, name, arguments }
//   tool/result       data = { turn, step, message: { role, toolCallId, isError, content }, error? }
//   turn/start|end    data = { turn } / { turn, reason }
// Tool attempts are emitted as the Host adapter does: start record at pre-execute, final at tools/result.
// Nothing here is imported by production code; it exists only under tests/acceptance/.

import { createEngine } from '../../src/core/engine.js'
import { RESTRICT_CODE, RESTRICT_INFO_NAME } from '../../src/core/constants.js'

let nextCall = 0
let nextMsg = 0

export class Trace {
  constructor({ start = 1_800_000_000_000, config = {} } = {}) {
    this.clock = { t: start }
    this.start = start
    this.engine = createEngine({ config })
    this.state = this.engine.state
    this.seqs = new Map()
    this.turns = new Map()
    this.steps = new Map()
    this.headers = new Map()
    this.rawEvents = []
    this.rawAttempts = []
  }

  now() { return this.clock.t }
  advance(ms) { this.clock.t += ms }
  _seq(sid) { const n = (this.seqs.get(sid) ?? 0) + 1; this.seqs.set(sid, n); return n }

  event(sid, type, data, opts = {}) {
    this.clock.t += opts.dt ?? 5
    const seq = this._seq(sid)
    const time = opts.time ?? this.clock.t
    const record = { kind: 'session-event', sessionId: sid, seq, time, type, observedAt: time, data }
    if (!this.headers.has(sid)) {
      const header = { id: sid, createdAt: this.start, agentPreset: '验收助手', ...(opts.header ?? {}) }
      this.headers.set(sid, header)
      record.header = header
    }
    this.rawEvents.push(record)
    this.engine.ingestEvent(record, time)
    return record
  }

  startTurn(sid, turn, text, opts = {}) {
    this.turns.set(sid, turn)
    this.steps.set(sid, 0)
    const started = this.event(sid, 'turn/start', { turn }, opts)
    const user = this.user(sid, text, opts.afterStart)
    return { started, user }
  }

  user(sid, text, opts = {}) {
    this.clock.t += opts.dt ?? 10
    const time = this.clock.t
    const seq = this._seq(sid)
    const data = { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: `qa-user-${++nextMsg}` }
    const record = { kind: 'session-event', sessionId: sid, seq, time, type: 'user/message', observedAt: time, data }
    if (!this.headers.has(sid)) { const header = { id: sid, createdAt: this.start, agentPreset: '验收助手' }; this.headers.set(sid, header); record.header = header }
    this.rawEvents.push(record)
    this.engine.ingestEvent(record, time)
    return record
  }

  /** Simulate a real model step: render active reminders and commit them as runtime-context. */
  exposeReminder(sid) {
    const text = this.engine.renderReminders({ session: { id: sid } }, this.clock.t)
    if (!text) return null
    return this.contextMessage(sid, `<system-reminder>\n${text}\n</system-reminder>`, { kind: 'runtime-context', form: 'snapshot' })
  }

  /** A committed runtime-context / plugin-injected user-role message (never a real user task). */
  contextMessage(sid, text, source = { kind: 'runtime-context', form: 'snapshot' }) {
    this.clock.t += 1
    const time = this.clock.t
    const seq = this._seq(sid)
    const data = { content: [{ type: 'text', text }], source, role: 'user', id: `qa-ctx-${++nextMsg}` }
    const record = { kind: 'session-event', sessionId: sid, seq, time, type: 'user/message', observedAt: time, data }
    this.rawEvents.push(record)
    this.engine.ingestEvent(record, time)
    return record
  }

  /** Append a plugin-injected notice (source.kind = neuro-memory) exactly as post-execute would deliver it. */
  injectedNotice(sid, text) {
    return this.contextMessage(sid, text, { kind: 'neuro-memory', form: 'notice', summary: 'QA notice' })
  }

  _step(sid) { const n = (this.steps.get(sid) ?? 0) + 1; this.steps.set(sid, n); return n }

  assistant(sid, { text = '', toolCalls = [], usage, dt = 20 } = {}) {
    this.clock.t += dt
    const turn = this.turns.get(sid) ?? 1
    const step = this._step(sid)
    const content = []
    if (text) content.push({ type: 'text', text })
    for (const tc of toolCalls) content.push({ type: 'tool-call', id: tc.id, name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) })
    return this.event(sid, 'assistant/message', {
      turn, step,
      message: { role: 'assistant', content, source: { kind: 'model', provider: 'qa-scripted', model: 'qa-model' }, id: `qa-asst-${++nextMsg}` },
      ...(usage ? { usage } : {}),
    }, { dt: 0 })
  }

  /**
   * One real tool execution through the same ordering as DSH + Host adapter:
   * assistant tool-call message → tool/call → attempt start (pre-execute) → duration → attempt final
   * (tools/result) → tool/result event.
   * When opts.decision === 'auto', the engine's real decide() is consulted first; a deny skips the
   * tool body, records a denied failed attempt and returns the denial reason as the tool error.
   */
  tool(sid, name, args = {}, opts = {}) {
    const turn = this.turns.get(sid) ?? 1
    const step = this._step(sid)
    const callId = opts.callId ?? `qa_call_${++nextCall}`
    const argsString = typeof args === 'string' ? args : JSON.stringify(args)
    let decision = { kind: 'allow' }
    if (opts.decision === 'auto') {
      this.clock.t += 1
      decision = this.engine.decide({
        callId, name, arguments: typeof args === 'string' ? (() => { try { return JSON.parse(args) } catch { return args } })() : args,
        agent: { id: sid }, ...(opts.parent ? { parent: opts.parent } : {}),
      }, this.clock.t)
    }
    this.assistant(sid, { toolCalls: [{ id: callId, name, arguments: argsString }], dt: opts.startDt ?? 10 })
    const callEvent = this.event(sid, 'tool/call', { turn, step, callId, name, arguments: argsString }, { dt: 0 })
    const startedAt = this.clock.t
    const attemptId = this.engine._newAttemptId()
    const base = {
      kind: 'tool-attempt', id: attemptId, sessionId: sid, callId, toolName: name,
      argumentsRaw: args, startedAt, observedAt: startedAt, nested: opts.nested === true || Boolean(opts.parent), ownTool: name.startsWith('neuro_'),
      decision: decision.kind === 'deny' ? { kind: 'deny', policyId: decision.policyId ?? null, penaltyId: decision.penaltyId ?? null, reason: decision.reason } : { kind: 'allow' },
    }
    const start = { ...base, phase: 'start' }
    this.rawAttempts.push(start)
    this.engine.ingestAttempt(start, this.clock.t)
    this.clock.t += opts.durationMs ?? 400
    const endedAt = this.clock.t
    const denied = decision.kind === 'deny'
    const isError = denied ? true : opts.ok === false
    const error = denied
      ? { message: decision.reason, name: RESTRICT_INFO_NAME, code: RESTRICT_CODE, reason: decision.reason }
      : isError ? { message: opts.error ?? 'tool failed', ...(opts.errorCode ? { code: opts.errorCode } : {}) } : undefined
    const final = { ...base, phase: 'final', endedAt, durationMs: endedAt - startedAt, isError, ...(error ? { error } : {}), ...(opts.value !== undefined ? { value: opts.value } : {}) }
    this.rawAttempts.push(final)
    this.engine.ingestAttempt(final, this.clock.t)
    const resultEvent = this.event(sid, 'tool/result', {
      turn, step,
      message: { role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text: isError ? `Error: ${error.message}` : (opts.resultText ?? 'ok') }] },
      ...(error ? { error: { message: error.message, ...(error.code ? { code: error.code, info: { code: error.code, name: RESTRICT_INFO_NAME } } : {}) } } : {}),
    }, { dt: 0 })
    return { callId, attemptId, startedAt, endedAt, decision, isError, error, callSeq: callEvent.seq, resultSeq: resultEvent.seq }
  }

  endTurn(sid, opts = {}) {
    const turn = this.turns.get(sid) ?? 1
    const kind = opts.kind ?? 'completed'
    const reason = { kind, ...(opts.reason ? { reason: opts.reason } : {}), ...(opts.error ? { error: opts.error } : {}) }
    return this.event(sid, 'turn/end', { turn, reason }, { dt: opts.dt ?? 0 })
  }

  /** One complete clean task turn with a list of tool descriptors ({name,args}) then a final text. */
  cleanTurn(sid, turn, userText, tools = [], opts = {}) {
    this.startTurn(sid, turn, userText)
    this.exposeReminder(sid)
    const calls = []
    for (const t of tools) calls.push(this.tool(sid, t.name, t.args ?? {}, t.opts ?? {}))
    const final = this.assistant(sid, { text: opts.finalText ?? '已完成', dt: opts.finalDelayMs ?? 200, ...(opts.usage ? { usage: opts.usage } : {}) })
    const end = this.endTurn(sid, { kind: opts.endKind ?? 'completed' })
    return { calls, final, end }
  }

  /**
   * A delivery turn followed by an explicit correction turn (new user turn whose first message is an
   * objective pushback). Used to produce confirmed penalties and repeated occurrences.
   */
  rejectedThenCorrected(sid, firstTurn, secondTurn, { taskText, pushbackText = '不对，字段口径错了，请重做', firstTools, secondTools, correctionDelayMs = 5000 }) {
    const first = this.cleanTurn(sid, firstTurn, taskText, firstTools, { finalText: '初版完成' })
    this.startTurn(sid, secondTurn, pushbackText)
    this.exposeReminder(sid)
    const user = this.rawEvents[this.rawEvents.length - 1]
    const after = []
    for (const t of secondTools) after.push(this.tool(sid, t.name, t.args ?? {}, t.opts ?? {}))
    const final = this.assistant(sid, { text: '已修正', dt: correctionDelayMs })
    const end = this.endTurn(sid)
    return { first, pushback: user, after, final, end }
  }

  tick(now = this.clock.t) { return this.engine.tick(now) }
  snapshot(now = this.clock.t) { return this.engine.snapshot(now) }
  evidence(sid, now = this.clock.t) { return this.engine.evidence(sid, now) }
}

export const REPORT = { name: 'write_report', args: month => ({ month, table: 'v4', path: `reports/${month}.md` }) }
export const READ = { name: 'read_fields', args: () => ({ table: 'v4' }) }

/** Convenience: a pushback correction that first reads the authoritative table, then writes. */
export function correctionToolsReadFirst(month) {
  return [{ name: 'read_fields', args: { table: 'v4' } }, { name: 'write_report', args: { month, table: 'v4', path: 'reports/monthly.md' } }]
}
