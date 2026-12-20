// QA-owned Host harness: loads the *generated* root index.js with a Cordis-like context that
// mimics the real DSH hooks used by the plugin (events, waterfall pre/post-execute, tools/result,
// tools registry + programmatic execute, systemPrompt.context, webServer.register, effects).
// Only tests import this file.

import { apply } from '../../index.js'

export const RESTRICT_CODE = 'NEURO_MEMORY_RESTRICTED'

export function createQaCtx() {
  const listeners = new Map()
  const effects = []
  const contexts = []
  const routes = []
  const tools = new Map()
  const toolRuns = []
  const emitted = []
  let callCounter = 0
  const toolFailures = new Map() // name -> array of error strings (consumed in order)

  const ctx = {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(handler)
      return () => { const list = listeners.get(event) ?? []; const i = list.indexOf(handler); if (i >= 0) list.splice(i, 1) }
    },
    effect(execute, label) {
      const dispose = execute()
      if (typeof dispose === 'function') effects.push({ dispose, label })
      return dispose
    },
    systemPrompt: {
      context(def) { contexts.push(def); return () => { const i = contexts.indexOf(def); if (i >= 0) contexts.splice(i, 1) } },
    },
    webServer: {
      register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) } },
    },
    tools: {
      register(tool) { tools.set(tool.name, tool); return () => { if (tools.get(tool.name) === tool) tools.delete(tool.name) } },
      async execute(input) { return runBatch(input) },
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
    for (const handler of [...listenersOf(event)]) await handler(...args)
  }
  function defineTool(name, execute, { describe = name } = {}) {
    tools.set(name, {
      name, description: describe,
      parameters: { type: 'object', properties: {}, additionalProperties: true },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v) }] },
      execute,
    })
  }

  /** Run one tool call through the real pre-execute → body → post-execute → tools/result pipeline. */
  async function runOne(exec, { downstreamContexts = [] } = {}) {
    const decision = await waterfall('tools/pre-execute', [exec], async () => ({ kind: 'allow' }))
    let result
    if (decision.kind === 'deny') {
      result = { isError: true, error: { message: decision.reason, info: decision.info }, content: [{ type: 'text', text: `Error: ${decision.reason}` }] }
    } else if (decision.kind === 'ask' || decision.kind === 'cancel') {
      throw new Error(`unexpected pre-execute decision kind: ${decision.kind}`)
    } else {
      const tool = tools.get(exec.name)
      try {
        if (!tool) throw new Error(`tool "${exec.name}" is not registered`)
        const value = await tool.execute(exec.arguments, exec)
        result = { isError: false, value, content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] }
      } catch (error) {
        result = { isError: true, error: { message: error?.message ?? String(error) }, content: [{ type: 'text', text: `Error: ${error?.message ?? error}` }] }
      }
    }
    const rawResult = result
    // Simulate real body execution time between tools/pre-execute and tools/result (denied calls never run a body).
    if (decision.kind === 'allow' && typeof ctx._afterBody === 'function') await ctx._afterBody(exec)
    const post = await waterfall('tools/post-execute', [exec, rawResult], async () => ({ kind: 'accept', additionalContexts: downstreamContexts }))
    if (post.kind === 'block') {
      result = { isError: true, error: { message: 'blocked' }, content: post.feedback }
    } else {
      result = { ...rawResult, ...(post.content !== undefined ? { content: post.content } : {}) }
    }
    const additionalContexts = post.additionalContexts ?? []
    if (additionalContexts.length > 0) result = { ...result, additionalContexts }
    for (const handler of [...listenersOf('tools/result')]) await handler(exec, result)
    return { decision, result, postDecision: post, additionalContexts }
  }

  async function runBatch(input) {
    const results = []
    for (const call of input.calls ?? []) {
      const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments || '{}') : (call.arguments ?? {})
      const exec = { callId: call.id, name: call.name, arguments: args, agent: input.agent, signal: input.signal, parent: { callId: `batch_${call.id}` } }
      const { result } = await runOne(exec)
      results.push({ callId: call.id, result })
    }
    return { results, additionalContexts: [], concluded: false }
  }

  /** Simulate one model-direct tool invocation (pre-execute/isError/result/tools/result). */
  async function invoke(name, args, { agent, callId, downstreamContexts = [] } = {}) {
    const id = callId ?? `host_call_${++callCounter}`
    const exec = { callId: id, name, arguments: args ?? {}, agent }
    const { decision, result, postDecision, additionalContexts } = await runOne(exec, { downstreamContexts })
    toolRuns.push({ name, args, decision: decision.kind, isError: result.isError === true })
    return { exec, decision, result, postDecision, additionalContexts }
  }

  function _unload() {
    for (const entry of effects.splice(0).reverse()) { try { entry.dispose() } catch { /* ignore */ } }
  }

  function takeFailure(name) {
    const list = toolFailures.get(name)
    return list && list.length > 0 ? list.shift() : null
  }

  Object.assign(ctx, {
    _listeners: listeners, _effects: effects, _contexts: contexts, _routes: routes, _tools: tools, _toolRuns: toolRuns,
    _emitted: emitted, _defineTool: defineTool, _failNext: (name, message) => { const list = toolFailures.get(name) ?? []; list.push(message); toolFailures.set(name, list) },
    _takeFailure: takeFailure,
    _waterfall: waterfall, _emit: emit, _invoke: invoke, _unload,
  })
  return ctx
}

export function createFakeResponse() {
  return {
    statusCode: 0, headers: {}, body: undefined, ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = { ...(headers ?? {}) } },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(body) { this.body = body; this.ended = true },
  }
}

/**
 * Drives the generated Host plugin through its registered hooks using a deterministic clock.
 * The underlying tools are plain QA tools registered through ctx.tools.register; all tool
 * invocations go through the plugin's real pre/post-execute hooks.
 */
export class HostTrace {
  constructor(ctx, runtime, { start = 1_900_000_000_000 } = {}) {
    this.ctx = ctx
    this.runtime = runtime
    this.clock = { t: start }
    this.start = start
    this.seqs = new Map()
    this.turns = new Map()
    this.steps = new Map()
    this.sessions = new Map()
    this.events = []
    runtime.now = () => this.clock.t
    ctx._afterBody = () => { this.clock.t += 37 }
    const toolLog = this.toolLog = []
    ctx._defineTool('read_fields', async args => { toolLog.push({ tool: 'read_fields', args }); const f = ctx._takeFailure('read_fields'); if (f) throw new Error(f); return `fields:${args.table}` })
    ctx._defineTool('write_report', async args => { toolLog.push({ tool: 'write_report', args }); const f = ctx._takeFailure('write_report'); if (f) throw new Error(f); return `written:${args.month}@${args.table ?? 'default'}` })
    ctx._defineTool('run_check', async args => { toolLog.push({ tool: 'run_check', args }); const f = ctx._takeFailure('run_check'); if (f) throw new Error(f); return 'check ok' })
  }

  now() { return this.clock.t }
  advance(ms) { this.clock.t += ms }
  _session(sid, header = {}) {
    if (!this.sessions.has(sid)) this.sessions.set(sid, { id: sid, header: { id: sid, createdAt: this.start, agentPreset: '验收助手', ...header } })
    return this.sessions.get(sid)
  }
  async emit(sid, type, data, { dt = 10 } = {}) {
    this.clock.t += dt
    const seq = (this.seqs.get(sid) ?? 0) + 1
    this.seqs.set(sid, seq)
    const event = { seq, time: this.clock.t, type, data }
    this.events.push({ sid, type, data, seq, time: this.clock.t })
    await this.ctx._emit('session/event', this._session(sid), event)
    return event
  }
  async startTurn(sid, turn, text) {
    this.turns.set(sid, turn); this.steps.set(sid, 0)
    await this.emit(sid, 'turn/start', { turn })
    return this.user(sid, text)
  }
  async user(sid, text) {
    return this.emit(sid, 'user/message', { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: `qa-user-${++nextMsg}` })
  }
  async context(sid, text, source = { kind: 'runtime-context', form: 'snapshot' }) {
    return this.emit(sid, 'user/message', { content: [{ type: 'text', text }], source, role: 'user', id: `qa-ctx-${++nextMsg}` })
  }
  async assistant(sid, { text = '', dt = 100, usage } = {}) {
    this.clock.t += dt
    const turn = this.turns.get(sid) ?? 1
    const step = (this.steps.get(sid) ?? 0) + 1
    this.steps.set(sid, step)
    return this.emit(sid, 'assistant/message', {
      turn, step,
      message: { role: 'assistant', content: text ? [{ type: 'text', text }] : [], source: { kind: 'model', provider: 'qa-scripted', model: 'qa-model' }, id: `qa-asst-${++nextMsg}` },
      ...(usage ? { usage } : {}),
    }, { dt: 0 })
  }
  /** Model-direct tool call through the real Host hooks + real registered fake tool body. */
  async tool(sid, name, args = {}, { durationMs = 100, downstreamContexts = [] } = {}) {
    const turn = this.turns.get(sid) ?? 1
    const step = (this.steps.get(sid) ?? 0) + 1
    this.steps.set(sid, step)
    const callId = `host_call_${sid}_${step}_${this.clock.t}`
    await this.emit(sid, 'assistant/message', { turn, step, message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }], source: { kind: 'model' } } }, { dt: 10 })
    await this.emit(sid, 'tool/call', { turn, step, callId, name, arguments: JSON.stringify(args) }, { dt: 0 })
    this.clock.t += durationMs
    const invocation = await this.ctx._invoke(name, args, { agent: { id: sid }, callId, downstreamContexts })
    const r = invocation.result
    await this.emit(sid, 'tool/result', {
      turn, step,
      message: { role: 'tool', toolCallId: callId, isError: r.isError === true, content: r.content ?? [{ type: 'text', text: String(r.value ?? '') }] },
      ...(r.error ? { error: r.error } : {}),
    }, { dt: 0 })
    return invocation
  }
  async endTurn(sid, { kind = 'completed', reason } = {}) {
    const turn = this.turns.get(sid) ?? 1
    return this.emit(sid, 'turn/end', { turn, reason: { kind, ...(reason ? { reason } : {}) } }, { dt: 0 })
  }
  /** Evaluate the real systemPrompt.context definition for this session; commit if non-empty. */
  async promptContext(sid, { commit = true } = {}) {
    const def = this.ctx._contexts[0]
    const text = def.text({ session: { id: sid } })
    if (text && commit) await this.context(sid, text)
    return text
  }
  async flush(sid) {
    // Quiesce any debounced autonomous persist/eval first (so tests are deterministic), then exercise the real
    // session/flush hook and wait for its completion.
    for (let i = 0; i < 60; i += 1) {
      if (this.runtime.persistTimer) { clearTimeout(this.runtime.persistTimer); this.runtime.persistTimer = null }
      await this.runtime.persistNow()
      await new Promise(resolve => setTimeout(resolve, 4))
      if (!this.runtime.persisting && !this.runtime.persistTimer && !this.runtime.persistAgain) break
    }
    await this.ctx._emit('session/flush', this._session(sid))
  }
  async tick(now = this.clock.t) {
    const result = await this.runtime.runTick(now)
    await this.runtime.persistNow()
    return result
  }
  async cleanTurn(sid, turn, text, tools = [], { finalText = '已完成', finalDelayMs = 150, finalUsage } = {}) {
    await this.startTurn(sid, turn, text)
    const calls = []
    for (const t of tools) calls.push(await this.tool(sid, t.name, t.args ?? {}))
    const final = await this.assistant(sid, { text: finalText, dt: finalDelayMs, usage: finalUsage })
    const end = await this.endTurn(sid)
    return { calls, final, end }
  }
  async rejectedThenCorrected(sid, firstTurn, secondTurn, { taskText, firstTools, secondTools, pushbackText = '不对，字段口径错了，请重做', correctionDelayMs = 5000 }) {
    const first = await this.cleanTurn(sid, firstTurn, taskText, firstTools, { finalText: '初版完成' })
    await this.startTurn(sid, secondTurn, pushbackText)
    const pushback = this.events[this.events.length - 1]
    const after = []
    for (const t of secondTools) after.push(await this.tool(sid, t.name, t.args ?? {}))
    const final = await this.assistant(sid, { text: '已修正', dt: correctionDelayMs })
    const end = await this.endTurn(sid)
    return { first, pushback, after, final, end }
  }
}

let nextMsg = 0
