// Test support for the real core/host code. Fixtures here are synthetic *real-shaped* event
// streams used only by tests; production code has no demo data path.

import { createEngine } from '../../src/core/engine.js'

export function createCoreHarness({ start = 1_000_000, config = {} } = {}) {
  const clock = { t: start }
  const engine = createEngine({ config })
  const seqs = new Map()
  const turns = new Map()
  const seenHeaders = new Set()
  const now = () => clock.t
  const nextSeq = sid => { const s = (seqs.get(sid) ?? 0) + 1; seqs.set(sid, s); return s }

  function event(sid, type, data, opts = {}) {
    clock.t += opts.dt ?? 1
    const record = {
      kind: 'session-event', sessionId: sid, seq: opts.seq ?? nextSeq(sid), time: clock.t, type,
      observedAt: clock.t, data,
    }
    if (opts.header || !seenHeaders.has(sid)) {
      record.header = opts.header ?? { id: sid, createdAt: start, agentPreset: '测试助手' }
      seenHeaders.add(sid)
    }
    engine.ingestEvent(record, clock.t)
    return record
  }

  function startTurn(sid, turn, opts = {}) {
    turns.set(sid, turn)
    return event(sid, 'turn/start', { turn }, opts)
  }

  function user(sid, text, opts = {}) {
    return event(sid, 'user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, opts)
  }

  function inject(sid, text, sourceKind = 'runtime-context', opts = {}) {
    return event(sid, 'user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: sourceKind, form: 'notice', summary: 'test' } }, opts)
  }

  let callCounter = 0
  function assistant(sid, { text = '', toolCalls = [], usage } = {}, opts = {}) {
    const content = []
    if (text) content.push({ type: 'text', text })
    for (const tc of toolCalls) {
      content.push({ type: 'tool-call', id: tc.id, name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}) })
    }
    return event(sid, 'assistant/message', {
      turn: turns.get(sid) ?? 1, step: 1,
      message: { role: 'assistant', content, source: { kind: 'model', provider: 'test', model: 'test' } },
      ...(usage ? { usage } : {}),
    }, opts)
  }

  let stepCounter = 0
  /**
   * Emit one real-shaped tool execution: optional assistant tool-call message, tool/call event,
   * attempt start (from pre-execute observation), attempt final (from tools/result), tool/result event.
   */
  function execTool(sid, opts = {}) {
    const name = opts.name
    const callId = opts.callId ?? `call_${sid}_${++callCounter}`
    const args = opts.args ?? {}
    const argsString = typeof args === 'string' ? args : JSON.stringify(args)
    stepCounter += 1
    if (opts.emitAssistant !== false) {
      clock.t += opts.startDt ?? 10
      event(sid, 'assistant/message', {
        turn: turns.get(sid) ?? 1, step: stepCounter,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name, arguments: argsString }], source: { kind: 'model' } },
      }, { dt: 0 })
    } else {
      clock.t += opts.startDt ?? 10
    }
    const callRecord = event(sid, 'tool/call', { turn: turns.get(sid) ?? 1, step: stepCounter, callId, name, arguments: argsString }, { dt: 0 })
    const startedAt = clock.t
    const attemptId = engine._newAttemptId()
    const base = {
      kind: 'tool-attempt', id: attemptId, sessionId: sid, callId, toolName: name,
      argumentsRaw: args, startedAt, observedAt: startedAt, nested: opts.nested === true, ownTool: name.startsWith('neuro_'),
      decision: opts.decision ?? { kind: 'allow' },
    }
    engine.ingestAttempt({ ...base, phase: 'start' }, clock.t)
    clock.t += opts.durationMs ?? 500
    const endedAt = clock.t
    const isError = opts.ok === false
    const error = isError ? { message: opts.error ?? 'boom', ...(opts.errorCode ? { code: opts.errorCode } : {}) } : undefined
    engine.ingestAttempt({ ...base, phase: 'final', endedAt, durationMs: endedAt - startedAt, isError, ...(error ? { error } : {}) }, clock.t)
    const resultRecord = event(sid, 'tool/result', {
      turn: turns.get(sid) ?? 1, step: stepCounter,
      message: { role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text: isError ? `Error: ${error.message}` : (opts.resultText ?? 'ok') }] },
      ...(error ? { error: { message: error.message, ...(opts.errorCode ? { code: opts.errorCode, info: { code: opts.errorCode } } : {}) } } : {}),
    }, { dt: 0 })
    return { callId, attemptId, startedAt, endedAt, callSeq: callRecord.seq, resultSeq: resultRecord.seq, seq: callRecord.seq }
  }

  function finishTurn(sid, kind = 'completed', extra = {}, opts = {}) {
    return event(sid, 'turn/end', { turn: turns.get(sid) ?? 1, reason: { kind, ...extra } }, opts)
  }

  function advance(ms) { clock.t += ms }

  /** Simulate real DSH model-step exposure: render reminders, commit them as runtime-context, then act. */
  function remind(sid) {
    const text = engine.renderReminders({ session: { id: sid } }, clock.t)
    if (!text) return { text: '', delivery: null }
    const record = inject(sid, `<system-reminder>\n${text}\n</system-reminder>`, 'runtime-context')
    return { text, delivery: record }
  }

  /** One complete clean task: turn/start, user, tool steps, final assistant text, turn/end completed. */
  function cleanTurn(sid, turn, userText, steps = [], opts = {}) {
    startTurn(sid, turn)
    const u = user(sid, userText)
    if (opts.remind === true) remind(sid)
    const calls = []
    for (const step of steps) calls.push(execTool(sid, step))
    const a = assistant(sid, { text: opts.finalText ?? '已完成' })
    const end = finishTurn(sid, opts.endKind ?? 'completed')
    return { user: u, calls, assistant: a, end }
  }

  /** One complete turn whose final assistant delivery gets rejected in a following correction turn. */
  function pushbackCorrection(sid, { firstTurn, secondTurn, taskText, stepsBefore, pushbackText, stepsAfter, finalText = '已修正' }) {
    startTurn(sid, firstTurn)
    user(sid, taskText)
    const before = stepsBefore.map(step => execTool(sid, step))
    assistant(sid, { text: '初版已完成' })
    finishTurn(sid, 'completed')
    startTurn(sid, secondTurn)
    const pb = user(sid, pushbackText)
    const after = stepsAfter.map(step => execTool(sid, step))
    assistant(sid, { text: finalText })
    finishTurn(sid, 'completed')
    return { before, pushback: pb, after }
  }

  return { engine, state: engine.state, clock, now, event, startTurn, user, inject, assistant, execTool, finishTurn, advance, remind, cleanTurn, pushbackCorrection, nextSeq }
}

/** Fake Cordis-like ctx implementing the real DSH interfaces the Host adapter uses. */
export function createFakeCtx() {
  const listeners = new Map()
  const effects = []
  const contexts = []
  const routes = []
  const tools = new Map()
  let callCounter = 0
  const agentOf = agent => agent

  const ctx = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      const list = listeners.get(event)
      list.push(handler)
      return () => { const i = list.indexOf(handler); if (i >= 0) list.splice(i, 1) }
    },
    effect(execute) {
      const disposer = execute()
      if (typeof disposer === 'function') effects.push(disposer)
      return disposer
    },
    systemPrompt: {
      context(def) { contexts.push(def); return () => { const i = contexts.indexOf(def); if (i >= 0) contexts.splice(i, 1) } },
    },
    webServer: {
      register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) } },
    },
    tools: {
      register(tool) { tools.set(tool.name, tool); return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name) } },
      async execute(input) { return runNestedBatch(input) },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }

  function listenersOf(event) { return listeners.get(event) ?? [] }
  async function waterfall(event, args, terminal) {
    const hs = listenersOf(event)
    const dispatch = i => (i >= hs.length ? terminal() : hs[i](...args, () => dispatch(i + 1)))
    return dispatch(0)
  }
  async function emit(event, ...args) {
    for (const handler of [...listenersOf(event)]) {
      try { await handler(...args) } catch (error) { ctx._errors?.push?.(error) }
    }
  }
  function defineTool(name, execute) {
    tools.set(name, { name, description: name, parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] }, execute })
  }

  async function runToolBody(exec) {
    const decision = await waterfall('tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
    let result
    if (decision.kind === 'deny') {
      result = { isError: true, error: { message: decision.reason, info: decision.info }, content: [{ type: 'text', text: `Error: ${decision.reason}` }] }
    } else if (decision.kind === 'allow') {
      const tool = tools.get(exec.name)
      try {
        if (!tool) throw new Error(`tool "${exec.name}" is not registered`)
        const value = await tool.execute(exec.arguments, exec)
        result = { isError: false, value, content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }
      } catch (error) {
        result = { isError: true, error: { message: error?.message ?? String(error) }, content: [{ type: 'text', text: `Error: ${error?.message ?? error}` }] }
      }
    } else {
      result = { isError: true, error: { message: 'cancelled' }, content: [{ type: 'text', text: 'Error: cancelled' }] }
    }
    return { decision, result }
  }

  async function runNestedBatch(input) {
    const results = []
    for (const call of input.calls ?? []) {
      const args = (() => { try { return JSON.parse(call.arguments || '{}') } catch { return call.arguments } })()
      // Mirrors the real programmatic API: ctx.tools.execute() batches carry no `parent` field.
      const exec = {
        callId: call.id, name: call.name, arguments: args, agent: input.agent, signal: input.signal,
      }
      const { result } = await runToolBody(exec)
      for (const handler of [...listenersOf('tools/result')]) handler(exec, result)
      results.push({ callId: call.id, result })
    }
    return { results, additionalContexts: [], concluded: false }
  }

  /** Simulate one model-direct tool call through the full pre/execute/post/result pipeline. */
  async function invoke(name, args, { agent, callId } = {}) {
    const id = callId ?? `host_call_${++callCounter}`
    const exec = { callId: id, name, arguments: args, agent }
    const { decision, result: rawResult } = await runToolBody(exec)
    let result = rawResult
    let postDecision = { kind: 'accept' }
    // Real pipeline: post-execute runs for allowed AND denied calls; it cannot repair a denied call's error.
    postDecision = await waterfall('tools/post-execute', [exec, rawResult], async () => ({ kind: 'accept' }))
    if (postDecision.kind === 'block') {
      result = { isError: true, error: { message: 'blocked' }, content: postDecision.feedback }
    } else {
      result = { ...rawResult, ...(postDecision.content !== undefined ? { content: postDecision.content } : {}) }
    }
    if (postDecision.additionalContexts?.length) result = { ...result, additionalContexts: postDecision.additionalContexts }
    for (const handler of [...listenersOf('tools/result')]) handler(exec, result)
    return { exec, decision, result, additionalContexts: postDecision.additionalContexts ?? [], postDecision }
  }

  Object.assign(ctx, {
    _listeners: listeners,
    _effects: effects,
    _contexts: contexts,
    _routes: routes,
    _tools: tools,
    _defineTool: defineTool,
    _waterfall: waterfall,
    _emit: emit,
    _invoke: invoke,
    _unload() { for (const dispose of effects.splice(0)) { try { dispose() } catch { /* ignore */ } } },
  })
  return ctx
}

export function makeSession(sid, extra = {}) {
  return { id: sid, header: { id: sid, createdAt: 1, agentPreset: '测试助手', ...extra } }
}

/**
 * Drives the fake ctx through the real registered Host hooks, emitting real-shaped session events.
 * With an injected clock each event/tool consumes deterministic milliseconds so durations and
 * rework intervals are realistic (real runtime uses Date.now through the same adapter code).
 */
export function createHostDriver(ctx, clock = null) {
  const seqs = new Map()
  let callCounter = 0
  let stepCounter = 0
  function emit(session, type, data, opts = {}) {
    const seq = (seqs.get(session.id) ?? 0) + 1
    seqs.set(session.id, seq)
    let time
    if (clock) { clock.t += opts.dt ?? 40; time = clock.t } else { time = opts.time ?? Date.now() }
    const event = { seq, time, type, data }
    ctx._emit('session/event', session, event)
    return event
  }
  function startTurn(session, turn, text) {
    const started = emit(session, 'turn/start', { turn })
    const user = emit(session, 'user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
    return { started, user }
  }
  function runtimeContext(session, text) {
    return emit(session, 'user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'runtime-context', form: 'snapshot' } })
  }
  function injectNotice(session, text, summary = 'next step') {
    return emit(session, 'user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'neuro-memory', form: 'notice', summary } })
  }
  function assistantText(session, turn, step, text) {
    return emit(session, 'assistant/message', { turn, step, message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } }, ...(text ? {} : {}) })
  }
  async function tool(session, turn, name, args, opts = {}) {
    stepCounter += 1
    const step = opts.step ?? stepCounter
    const callId = opts.callId ?? `host_${++callCounter}`
    const argsString = typeof args === 'string' ? args : JSON.stringify(args ?? {})
    emit(session, 'assistant/message', { turn, step, message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name, arguments: argsString }], source: { kind: 'model' } } })
    emit(session, 'tool/call', { turn, step, callId, name, arguments: argsString })
    if (clock) clock.t += opts.durationMs ?? 300
    const invocation = await ctx._invoke(name, typeof args === 'string' ? args : (args ?? {}), { agent: { id: session.id }, callId })
    const r = invocation.result
    emit(session, 'tool/result', {
      turn, step,
      message: { role: 'tool', toolCallId: callId, isError: r.isError === true, content: r.content ?? [{ type: 'text', text: String(r.value ?? '') }] },
      ...(r.error ? { error: r.error } : {}),
    })
    return invocation
  }
  function finishTurn(session, turn, kind = 'completed', extra = {}) {
    return emit(session, 'turn/end', { turn, reason: { kind, ...extra } })
  }
  return { emit, startTurn, runtimeContext, injectNotice, assistantText, tool, finishTurn, nextCallId: () => `host_${++callCounter}` }
}

/** Fake HTTP response capturing status/headers/body for route tests. */
export function createFakeResponse() {
  return {
    statusCode: 0, headers: {}, body: undefined, ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = { ...(headers ?? {}) } },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(body) { this.body = body; this.ended = true },
  }
}
