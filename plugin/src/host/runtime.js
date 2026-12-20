// Host adapter: wires real DSH hooks (session/event, tools/pre|post-execute, tools/result,
// session/flush, systemPrompt.context, tools.register, webServer.register) to the pure core and
// to durable persistence. Every hook is fail-open: internal errors only produce diagnostics.

import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createEngine, methodToolParameters, describeMethod } from '../core/engine.js'
import { DEFAULT_CONFIG as CORE_DEFAULTS, RESTRICT_INFO_NAME, RESTRICT_CODE } from '../core/constants.js'
import { isPlainObject } from '../core/util.js'
import { isOwnToolName, messageText } from '../core/text.js'
import { NeuroMemoryPersistence, resolveDataDir } from './persistence.js'
import { createRouteHandlers, ROUTES } from './routes.js'

function safeClone(value) {
  if (value === undefined) return undefined
  try { return JSON.parse(JSON.stringify(value)) } catch { return String(value).slice(0, 4000) }
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && b.type === 'text').map(b => b.text).join('')
}

export class NeuroMemoryRuntime {
  constructor(ctx, config = {}, options = {}) {
    this.ctx = ctx
    this.config = { ...CORE_DEFAULTS, ...(isPlainObject(config) ? config : {}) }
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.dataDir = resolveDataDir(this.config, options.env ?? process.env, options.homedir ?? os.homedir)
    this.persistence = new NeuroMemoryPersistence(this.dataDir)
    this.engine = null
    this.isReady = false
    this.started = false
    this.fallbacks = []
    this.pendingEvents = []
    this.pendingAttempts = []
    this.pendingResults = []
    this.registeredTools = new Map()
    // Programmatic ctx.tools.execute() calls made by a method body have no exec.parent marker;
    // AsyncLocalStorage tags every step they run as nested, without touching the real tool API.
    this.methodScope = new AsyncLocalStorage()
    this.seenSessions = new Set()
    this.timers = new Set()
    this.evalTimer = null
    this.persistTimer = null
    this.persisting = false
    this.persistAgain = false
    this.sweeping = false
    this.createUserMessage = undefined
    this.dshLlmChecked = false
    this.routeErrors = []
    this.disposed = false
    // Services are only ever read inside an injected child scope (real Cordis throws on
    // undeclared property access). Fake test contexts without ctx.inject fall back to direct reads.
    this.services = { systemPrompt: null, webServer: null, tools: null, sessions: null }
    this.toolsService = null
    this.sessionsService = null
    this.backfillStarted = false
    // Highest (sessionId, seq) already accepted into raw log + core in this runtime. Live events
    // and the optional alive-session backfill share it so a seq is never appended twice.
    this.rawSeen = new Map()
    // RV-01: first model step of a new turn is assembled before its session events commit.
    // agent/pre-step hands us the claimed incoming user message; kept here until refreshContext.
    this.pendingPreviews = new Map()
    this.earlyDiagnostics = []
    this._disposePromise = null
    this.ready = this._init()
  }

  // ------------------------------------------------------------------ lifecycle
  async _init() {
    try {
      // Hot-reload handover (RV-10): a previous instance for the same dataDir may still be
      // flushing its final snapshot. Wait for it before reading, so an old state can never be
      // written over a newer one after the new instance has loaded.
      const previous = NeuroMemoryRuntime._disposals.get(this.dataDir)
      if (previous) { try { await previous } catch { /* old instance diagnostics only */ } }
      await this.persistence.ensureDirs()
      const loaded = await this.persistence.loadSnapshot(this.now())
      let engine
      if (loaded.state) {
        engine = createEngine({ state: loaded.state, config: this.config })
        if (loaded.primaryFailed) engine.diagnostic(`快照损坏，已回退到 snapshot.prev.json 并继续：${loaded.errors.join('；')}`, this.now())
        else if (loaded.source === 'snapshot.prev.json') engine.diagnostic('主快照不可用，已使用 snapshot.prev.json 恢复', this.now())
      } else {
        engine = createEngine({ config: this.config })
        if (loaded.errors.length > 0) engine.diagnostic(`快照不可用，已从空状态重建并保留损坏文件：${loaded.errors.join('；')}`, this.now())
      }
      this.engine = engine
      this._flushEarlyDiagnostics()
      this.persistence.attach(engine)
      const replay = await this.persistence.replayTail(engine, () => this.now())
      this.lastReplay = replay
      // Seqs already present in the raw log / snapshot must never be appended again.
      for (const [sid, maxSeq] of Object.entries(engine.state.rawCursor.sessions ?? {})) {
        if (Number.isFinite(maxSeq)) this.rawSeen.set(sid, maxSeq)
      }
      // Existing live sessions (optional best-effort backfill) before draining live events.
      await this._backfillExistingSessions()
      for (const record of this.pendingAttempts.splice(0)) this._applyAttempt(record)
      for (const record of this.pendingEvents.splice(0)) this._applyEvent(record)
      for (const item of this.pendingResults.splice(0)) { try { this.finishAttempt(item.exec, item.result, item.at) } catch { /* diagnosed below */ } }
      this.isReady = true
      try { engine.tick(this.now()) } catch { /* tick diagnoses itself */ }
      this.syncMethodTools()
      this._flushEarlyDiagnostics()
      this._schedulePersist()
    } catch (error) {
      // Never break plugin activation on a storage problem: fall back to in-memory core.
      if (!this.engine) this.engine = createEngine({ config: this.config })
      this._flushEarlyDiagnostics()
      // Even after an initialization failure, project everything that was queued while the
      // engine was starting: no pending event/result may be silently dropped (RV-10).
      this.isReady = false
      for (const record of this.pendingAttempts.splice(0)) { try { this._applyAttempt(record) } catch (e) { this.diagnostic(`降级排空 attempt 失败：${e?.message ?? e}`, this.now()) } }
      for (const record of this.pendingEvents.splice(0)) { try { this._applyEvent(record) } catch (e) { this.diagnostic(`降级排空 event 失败：${e?.message ?? e}`, this.now()) } }
      for (const item of this.pendingResults.splice(0)) { try { this.finishAttempt(item.exec, item.result, item.at) } catch (e) { this.diagnostic(`降级排空 result 失败：${e?.message ?? e}`, this.now()) } }
      this.isReady = true
      this._flushEarlyDiagnostics()
      this.diagnostic(`神经记忆初始化失败，已降级为内存态继续运行：${error?.message ?? error}`, this.now())
      try { this.syncMethodTools() } catch { /* diagnosed in syncMethodTools */ }
      this._schedulePersist()
    }
  }

  /** Register all hooks synchronously during apply so Cordis can dispose them with the plugin. */
  start() {
    if (this.started) return
    this.started = true
    const ctx = this.ctx
    const listen = (eventName, handler) => this._effect(() => {
      if (typeof ctx.on !== 'function') return undefined
      const off = ctx.on(eventName, handler)
      return () => { try { if (typeof off === 'function') off(); else if (typeof off?.dispose === 'function') off.dispose() } catch { /* already disposed */ } }
    }, `neuro-memory:${eventName}`)
    listen('session/event', (session, event) => this.onSessionEvent(session, event))
    listen('session/flush', (session) => this.onSessionFlush(session))
    listen('tools/pre-execute', (exec, next) => this.onPreExecute(exec, next))
    listen('tools/post-execute', (exec, result, next) => this.onPostExecute(exec, result, next))
    listen('tools/result', (exec, result) => this.onResult(exec, result))
    listen('agent/pre-step', (input, next) => this.onAgentPreStep(input, next))

    // Dynamic model-context reminders (real user-role runtime-context snapshot in the model request).
    this._mountService('systemPrompt', (scope, svc) => {
      if (typeof svc.context !== 'function') return
      this._effectOn(scope, () => {
        const dispose = svc.context({
          name: 'neuro-memory:reminders',
          order: 900,
          interpolate: false,
          required: false,
          text: (assembly) => this.onSystemPromptContext(assembly),
        })
        return () => { try { if (typeof dispose === 'function') dispose() } catch { /* already disposed */ } }
      }, 'neuro-memory:prompt-context')
    })

    // Read-only console routes; absent in headless compositions.
    this._mountService('webServer', (scope, svc) => {
      if (typeof svc.register !== 'function') return
      const handlers = createRouteHandlers(this)
      for (const route of ROUTES) {
        this._effectOn(scope, () => {
          const dispose = svc.register({
            kind: route.kind,
            path: route.path,
            auth: 'required',
            handler: (req, res, peer) => handlers[route.name](req, res, peer),
          })
          return () => { try { if (typeof dispose === 'function') dispose() } catch { /* already disposed */ } }
        }, `neuro-memory:route:${route.name}`)
      }
    })

    // Tools are needed for method registration and programmatic step execution. Capture the
    // service inside an injected scope; never read ctx.tools from the uninjected root context.
    this._mountService('tools', (scope, svc) => {
      this.toolsService = svc
      try {
        if (this.isReady && this.engine) this.syncMethodTools()
      } catch (error) {
        this.diagnostic(`tools 服务就绪后同步方法失败：${error?.message ?? error}`, this.now())
      }
    })

    // Optional read-only backfill of sessions that are already alive when the plugin activates.
    this._mountService('sessions', (scope, svc) => {
      this.sessionsService = svc
      if (this.isReady && this.engine) {
        this._backfillExistingSessions().then(() => this._schedulePersist()).catch(() => {})
      }
    })

    // Autonomous controller timers (cleaned by effect disposal on unload).
    this._effect(() => {
      const timer = setInterval(() => { this.onSweep().catch(() => {}) }, this.config.sweepMs)
      timer.unref?.()
      this.timers.add(timer)
      return () => { clearInterval(timer); this.timers.delete(timer) }
    }, 'neuro-memory:sweep-timer')

    this._effect(() => () => this.dispose(), 'neuro-memory:lifecycle')
  }

  _effect(execute, label) {
    try {
      if (typeof this.ctx?.effect === 'function') return this.ctx.effect(execute, label)
    } catch (error) {
      this.diagnostic(`effect 注册失败 ${label}: ${error?.message ?? error}`, this.now())
    }
    try {
      const disposer = execute()
      if (typeof disposer === 'function') this.fallbacks.push(disposer)
      return disposer
    } catch (error) {
      this.diagnostic(`effect 直接执行失败 ${label}: ${error?.message ?? error}`, this.now())
      return undefined
    }
  }

  _effectOn(scope, execute, label) {
    try {
      if (scope && typeof scope.effect === 'function') return scope.effect(execute, label)
    } catch (error) {
      this.diagnostic(`effect 注册失败 ${label}: ${error?.message ?? error}`, this.now())
    }
    return this._effect(execute, label)
  }

  _mountService(name, mount) {
    try {
      if (typeof this.ctx?.inject === 'function') {
        // Injected child scope: the only legal way to read a Cordis service that is not
        // declared on the plugin's own `inject` list.
        let fiber = null
        try {
          fiber = this.ctx.inject([name], (scope) => {
            try {
              const svc = scope?.[name]
              if (svc) {
                this.services[name] = svc
                mount(scope, svc)
              }
            } catch (error) {
              this.diagnostic(`服务注入回调失败 ${name}: ${error?.message ?? error}`, this.now())
            }
          })
        } catch (error) {
          this.diagnostic(`服务注入失败 ${name}: ${error?.message ?? error}`, this.now())
        }
        try {
          if (fiber && typeof fiber.then === 'function') {
            fiber.then(() => {}, error => this.diagnostic(`服务注入异步失败 ${name}: ${error?.message ?? error}`, this.now()))
          }
        } catch { /* diagnostics only */ }
        return
      }
      // Test doubles / plain contexts without Cordis inject provide services directly.
      let direct = null
      try { direct = this.ctx?.[name] } catch (error) {
        this.diagnostic(`服务访问失败 ${name}: ${error?.message ?? error}`, this.now())
        return
      }
      if (direct) { mount(this.ctx, direct); return }
    } catch (error) {
      this.diagnostic(`服务挂载失败 ${name}: ${error?.message ?? error}`, this.now())
    }
  }

  dispose() {
    if (this._disposePromise) return this._disposePromise
    this.disposed = true
    for (const timer of this.timers) clearInterval(timer)
    this.timers.clear()
    if (this.evalTimer) clearTimeout(this.evalTimer)
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.evalTimer = null
    this.persistTimer = null
    for (const [policyId, entry] of [...this.registeredTools]) {
      try { if (typeof entry.dispose === 'function') entry.dispose() } catch { /* ignore */ }
      this.registeredTools.delete(policyId)
    }
    for (const disposer of this.fallbacks.splice(0)) { try { disposer?.() } catch { /* ignore */ } }
    // RV-10: unload returns a promise that settles only after the final raw drain, evolution
    // append, artifacts and snapshot are on disk. A same-dataDir successor awaits it first.
    this._disposePromise = (async () => {
      try {
        if (this.engine) await this.persistence.flush(this.now())
      } catch (error) {
        this.diagnostic(`dispose flush 失败：${error?.message ?? error}`, this.now())
      } finally {
        if (NeuroMemoryRuntime._disposals.get(this.dataDir) === this._disposePromise) NeuroMemoryRuntime._disposals.delete(this.dataDir)
      }
    })()
    NeuroMemoryRuntime._disposals.set(this.dataDir, this._disposePromise)
    return this._disposePromise
  }

  diagnostic(message, now = this.now(), detail) {
    if (this.engine) {
      try { this.engine.diagnostic(message, now, detail) } catch { /* ignore */ }
      return
    }
    // Before the engine exists keep diagnostics so startup problems are never lost.
    this.earlyDiagnostics.push({ message: String(message ?? ''), now, detail })
    if (this.earlyDiagnostics.length > 100) this.earlyDiagnostics.shift()
  }

  _flushEarlyDiagnostics() {
    if (!this.engine) return
    for (const item of this.earlyDiagnostics.splice(0)) {
      try { this.engine.diagnostic(item.message, item.now, item.detail) } catch { /* ignore */ }
    }
  }

  recordRouteError(kind, error) {
    this.routeErrors.push({ kind, at: this.now(), message: String(error?.message ?? error) })
    if (this.routeErrors.length > 20) this.routeErrors.shift()
    this.diagnostic(`console route ${kind} failed: ${error?.message ?? error}`, this.now())
  }

  // ------------------------------------------------------------------ persistence helpers
  _schedulePersist() {
    if (this.disposed || this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      this.persistNow().catch(() => {})
    }, this.config.persistDebounceMs ?? 60)
    this.persistTimer.unref?.()
  }

  async persistNow() {
    if (!this.engine) return
    // All flushes are serialized inside the persistence queue; awaiting always waits for a
    // flush that started after this call, so concurrent callers cannot lose a write.
    try {
      await this.persistence.flush(this.now())
    } catch (error) {
      this.diagnostic(`persistNow 失败：${error?.message ?? error}`, this.now())
    }
  }

  _scheduleEval() {
    if (this.disposed || this.evalTimer) return
    this.evalTimer = setTimeout(() => {
      this.evalTimer = null
      this.runTick(this.now()).then(() => this.persistNow()).catch(() => {})
    }, this.config.evalDebounceMs ?? 250)
    this.evalTimer.unref?.()
  }

  /** Run one autonomous evaluation tick now (also used by tests and the sweep timer). */
  async runTick(now = this.now()) {
    if (!this.engine) return { finalizedEpisodes: [], evolutionsAdded: 0 }
    const result = this.engine.tick(now)
    this.syncMethodTools()
    // Generated TS artifacts are real files: write them as soon as a method policy exists.
    try { await this.persistence.syncMethodArtifacts() } catch { /* diagnosed inside persistence */ }
    return result
  }

  async onSweep() {
    if (!this.isReady || this.sweeping || this.disposed) return
    this.sweeping = true
    try {
      await this.runTick(this.now())
      await this.persistNow()
    } catch (error) {
      this.diagnostic(`sweep 失败：${error?.message ?? error}`, this.now())
    } finally {
      this.sweeping = false
    }
  }

  // ------------------------------------------------------------------ session events
  _headerOf(session, sessionId) {
    try {
      const h = session?.header ?? {}
      const pick = {
        id: sessionId,
        createdAt: Number.isFinite(h.createdAt) ? h.createdAt : (Number.isFinite(session?.createdAt) ? session.createdAt : undefined),
        cwd: h.cwd ?? session?.cwd,
        parentSession: h.parentSession ?? session?.parentSession,
        origin: h.origin ?? session?.origin,
        agentPreset: h.agentPreset ?? session?.agentPreset,
        ...(typeof h.title === 'string' ? { title: h.title } : {}),
      }
      return safeClone(pick)
    } catch {
      return { id: sessionId }
    }
  }

  onSessionEvent(session, event) {
    try {
      if (!session || !event || !Number.isFinite(event.seq)) return
      const sessionId = session.id ?? session.sessionId
      if (typeof sessionId !== 'string' || !sessionId) return
      const t = this.now()
      const record = {
        kind: 'session-event', sessionId, seq: event.seq,
        time: Number.isFinite(event.time) ? event.time : t,
        type: event.type, observedAt: t, data: event.data,
      }
      const priorMax = this.rawSeen.get(sessionId)
      const duplicateOfSeen = Number.isFinite(priorMax) && event.seq <= priorMax
      if (!duplicateOfSeen) this.rawSeen.set(sessionId, event.seq)
      if (!this.seenSessions.has(sessionId)) {
        record.header = this._headerOf(session, sessionId)
        this.seenSessions.add(sessionId)
      }
      // The raw log is a full append-only record of what the Host delivered, including a
      // re-delivery; the core projection deduplicates it by (sessionId, seq) and never
      // double-counts. (Backfill skips seqs already seen live/backfilled, so normal runs do
      // not duplicate here.)
      this.persistence.appendRawEvent(record)
      if (!this.isReady) { this.pendingEvents.push(record); return }
      this._applyEvent(record)
    } catch (error) {
      this.diagnostic(`session/event 处理失败（已忽略，不影响会话）：${error?.message ?? error}`, this.now())
    }
  }

  _applyEvent(record) {
    try {
      const result = this.engine.ingestEvent(record, this.now())
      if (result?.accepted) {
        if (record?.type === 'turn/end' && this.engine) {
          // A completed turn is the natural evaluation boundary. Running the autonomous tick
          // synchronously here means short-lived/headless runs that exit right after the last
          // turn still get their evaluation (and start persistence) instead of relying on the
          // debounce timer surviving process exit.
          try {
            const tickResult = this.engine.tick(this.now())
            if (tickResult?.evolutionsAdded || tickResult?.finalizedEpisodes?.length) this.syncMethodTools()
          } catch (error) {
            this.diagnostic(`turn/end 即时评估失败（已安排后续重试）：${error?.message ?? error}`, this.now())
          }
          try { this.persistence.flush(this.now()).catch(() => {}) } catch { /* queued below */ }
        }
        this._scheduleEval()
      }
      this._schedulePersist()
      return result
    } catch (error) {
      this.diagnostic(`事件投影失败 ${record?.type}: ${error?.message ?? error}`, this.now())
      return null
    }
  }

  async onSessionFlush(session) {
    try {
      if (this.engine && this.isReady) {
        // Flush is awaited by DSH before shutdown: evaluate pending policies once more so the
        // final turn's autonomous decisions are part of the persisted state.
        try { this.engine.tick(this.now()) } catch { /* tick diagnoses itself */ }
        this.syncMethodTools()
      }
      await this.persistence.flush(this.now())
    } catch (error) {
      this.diagnostic(`session/flush 持久化失败（不影响会话）：${error?.message ?? error}`, this.now())
    }
  }

  async _backfillExistingSessions() {
    if (this.backfillStarted || !this.engine) return
    const sessions = this.sessionsService ?? this.services.sessions
    if (!sessions || typeof sessions.list !== 'function') return
    this.backfillStarted = true
    try {
      const list = await sessions.list()
      if (!Array.isArray(list)) return
      let count = 0
      for (const session of list) {
        let events = null
        try {
          if (typeof session?.snapshotEvents === 'function') events = session.snapshotEvents()
          else if (typeof session?.ownEvents === 'function') events = session.ownEvents()
        } catch { events = null }
        if (!Array.isArray(events)) continue
        const sessionId = session.id ?? session.sessionId
        if (typeof sessionId !== 'string') continue
        // A session already receiving live events in this process is never backfilled (race).
        // A session restored from our raw cursor MAY still have seqs allocated before this
        // plugin activated in this process (e.g. DSH resume startup events); per-event rawSeen
        // checks append only those missing seqs, never duplicates.
        if (this.seenSessions.has(sessionId)) continue
        const liveMax = this.rawSeen.get(sessionId)
        const header = this._headerOf(session, sessionId)
        for (const ev of events) {
          if (!ev || !Number.isFinite(ev.seq) || typeof ev.type !== 'string') continue
          const seen = this.rawSeen.get(sessionId)
          if (Number.isFinite(seen) && ev.seq <= seen) continue
          const record = { kind: 'session-event', sessionId, seq: ev.seq, time: Number.isFinite(ev.time) ? ev.time : this.now(), type: ev.type, observedAt: this.now(), header, data: ev.data, backfilled: true }
          this.rawSeen.set(sessionId, ev.seq)
          this.persistence.appendRawEvent(record)
          this.engine.ingestEvent(record, this.now())
          count += 1
        }
        if (count > 0 || !Number.isFinite(liveMax)) this.seenSessions.add(sessionId)
      }
      this.backfilled = count
      this._schedulePersist()
    } catch (error) {
      this.diagnostic(`在存活会话回填跳过：${error?.message ?? error}`, this.now())
    }
  }

  // ------------------------------------------------------------------ tool hooks
  _sessionIdOf(exec) {
    return exec?.agent?.id ?? exec?.agent?.session?.id ?? exec?.agent?.sessionId ?? null
  }

  async onPreExecute(exec, next) {
    let decision = { kind: 'allow' }
    try {
      if (!this.isReady) await this.ready.catch(() => {})
      const t = this.now()
      try {
        decision = this.engine.decide(exec, t)
      } catch (error) {
        this.diagnostic(`pre-execute 决策异常，按放行处理：${error?.message ?? error}`, t)
        decision = { kind: 'allow' }
      }
      if (!decision || typeof decision.kind !== 'string') decision = { kind: 'allow' }
      try {
        this.beginAttempt(exec, t, decision)
        this._schedulePersist()
      } catch (error) {
        this.diagnostic(`beginAttempt 失败（不影响调用）：${error?.message ?? error}`, t)
      }
      if (decision.kind === 'deny') {
        this._scheduleEval()
        return {
          kind: 'deny',
          reason: decision.reason,
          info: { name: RESTRICT_INFO_NAME, code: RESTRICT_CODE, reason: decision.reason },
        }
      }
    } catch (error) {
      this.diagnostic(`pre-execute 包装异常，按放行处理：${error?.message ?? error}`, this.now())
    }
    return next()
  }

  _isNestedCall(exec) {
    return exec?.parent !== undefined || this.methodScope.getStore() !== undefined
  }

  async onPostExecute(exec, result, next) {
    const downstream = await next()
    try {
      if (!this.isReady || !this.engine) return downstream
      if (this._isNestedCall(exec)) return downstream
      const notice = this.engine.buildPostToolNotice(exec, result, this.now())
      if (!notice) return downstream
      const creator = await this._userMessageCreator()
      const source = { kind: 'neuro-memory', form: 'notice', summary: notice.summary }
      const message = creator
        ? creator({ content: [{ type: 'text', text: notice.text }], source })
        : { id: randomUUID(), role: 'user', content: [{ type: 'text', text: notice.text }], source }
      this._schedulePersist()
      return { ...downstream, additionalContexts: [message, ...(downstream?.additionalContexts ?? [])] }
    } catch (error) {
      this.diagnostic(`post-execute 回执异常（已保留下游决策）：${error?.message ?? error}`, this.now())
      return downstream
    }
  }

  async _userMessageCreator() {
    if (this.dshLlmChecked) return this.createUserMessage ?? null
    this.dshLlmChecked = true
    try {
      const mod = await import('@deepseek-ai/dsh-llm')
      if (typeof mod.createUserMessage === 'function') this.createUserMessage = mod.createUserMessage
    } catch (error) {
      this.dshLlmUnavailable = String(error?.message ?? error)
      this.diagnostic(`@deepseek-ai/dsh-llm 不可解析，post-execute 回执使用等价内建消息对象（内置 createUserMessage 仅做 UUID 冻结克隆）：${this.dshLlmUnavailable}`, this.now())
      this.createUserMessage = null
    }
    return this.createUserMessage ?? null
  }

  onResult(exec, result) {
    try {
      const t = this.now()
      if (!this.isReady) { this.pendingResults.push({ exec, result, at: t }); return }
      this.finishAttempt(exec, result, t)
      this._schedulePersist()
      this._scheduleEval()
    } catch (error) {
      this.diagnostic(`tools/result 观测失败（不影响调用）：${error?.message ?? error}`, this.now())
    }
  }

  beginAttempt(exec, t, decision) {
    const engine = this.engine
    const sessionId = this._sessionIdOf(exec)
    const callId = exec.callId ?? `call_${randomUUID()}`
    const existing = engine.findAttempt(sessionId, callId)
    if (existing && existing.phase !== 'final' && existing.startedAt !== undefined) return existing
    const id = existing?.id ?? engine._newAttemptId()
    const nested = this._isNestedCall(exec)
    const ownTool = isOwnToolName(exec.name)
    const decisionRecord = decision.kind === 'deny'
      ? {
          kind: 'deny', policyId: decision.policyId ?? null, penaltyId: decision.penaltyId ?? null, reason: decision.reason,
          // Audit the actual exposed episode cohort (application domain = same taskBase, may be another scale bucket).
          cohortKey: decision.cohortKey ?? null, policyCohortKey: decision.policyCohortKey ?? null,
        }
      : { kind: 'allow' }
    const ep = engine.currentEpisode(sessionId)
    const record = {
      kind: 'tool-attempt', id, phase: 'start', sessionId: sessionId ?? null, callId,
      rootCallId: exec.rootCallId ?? exec.parent?.rootCallId ?? exec.parent?.callId ?? null,
      parentCallId: exec.parent?.callId ?? null,
      ...(ep ? { turn: ep.turn } : {}),
      toolName: String(exec.name ?? 'unknown'),
      argumentsRaw: safeClone(exec.arguments),
      startedAt: t, observedAt: t, nested, ownTool, decision: decisionRecord,
    }
    this.persistence.appendRawAttempt(record)
    engine.ingestAttempt(record, t)
    return record
  }

  finishAttempt(exec, result, t) {
    const engine = this.engine
    const sessionId = this._sessionIdOf(exec)
    const callId = exec.callId ?? null
    const existing = callId ? engine.findAttempt(sessionId, callId) : null
    const id = existing?.id ?? engine._newAttemptId()
    const startedAt = existing?.startedAt
    const isError = result?.isError === true
    const errInfo = isPlainObject(result?.error) ? result.error : {}
    const error = isError ? {
      message: errInfo.message ?? textOfContent(result?.content) ?? 'tool error',
      ...(errInfo.info?.name || errInfo.name ? { name: errInfo.info?.name ?? errInfo.name } : {}),
      ...(errInfo.info?.code || errInfo.code ? { code: errInfo.info?.code ?? errInfo.code } : {}),
      ...(errInfo.info?.reason || errInfo.reason ? { reason: errInfo.info?.reason ?? errInfo.reason } : {}),
    } : undefined
    const patch = {
      kind: 'tool-attempt', id, phase: 'final', sessionId: sessionId ?? null, callId,
      ...(existing ? {
        rootCallId: existing.rootCallId ?? null, parentCallId: existing.parentCallId ?? null,
        turn: existing.turn, step: existing.step,
        argumentsRaw: existing.argumentsRaw, startedAt: existing.startedAt,
        nested: existing.nested === true, ownTool: existing.ownTool === true,
        decision: existing.decision ?? { kind: 'allow' },
      } : {}),
      toolName: String(exec.name ?? existing?.toolName ?? 'unknown'),
      endedAt: t, observedAt: t, isError,
      ...(error ? { error } : {}),
      ...(result?.value !== undefined ? { value: safeClone(result.value) } : {}),
      ...(result?.content !== undefined ? { content: safeClone(result.content) } : {}),
      ...(result?.meta !== undefined ? { meta: safeClone(result.meta) } : {}),
    }
    // Duration is recorded only when a real start observation exists; never fabricated.
    if (Number.isFinite(startedAt)) patch.durationMs = Math.max(0, t - startedAt)
    if (!existing) patch.lateObserved = true
    if (!existing || existing.decision === undefined) patch.decision = { kind: 'allow' }
    if (error?.code === RESTRICT_CODE && (!existing || existing.decision?.kind !== 'deny')) {
      patch.decision = { kind: 'deny', policyId: null, reason: error.reason ?? error.message }
    }
    this.persistence.appendRawAttempt(patch)
    engine.ingestAttempt(patch, t, { decision: patch.decision })
    return patch
  }

  // ------------------------------------------------------------------ prompt context
  /**
   * Waterfall hook fired by AgentLoop after systemPrompt.assemble() and before refreshContext().
   * `messages` are the inbox messages claimed for this step (the new real user instruction on the
   * first step of a turn). Record a preview for the dynamic context provider and always enter.
   */
  async onAgentPreStep(input, next) {
    try {
      const sessionId = input?.agent?.id ?? input?.agent?.session?.id ?? input?.agent?.sessionId
      if (sessionId) {
        let text = ''
        for (const message of Array.isArray(input?.messages) ? input.messages : []) {
          if (message?.role !== 'user' || message?.source?.kind !== 'user') continue
          const t = messageText(message).trim()
          if (t) text = t
        }
        if (text) this.pendingPreviews.set(sessionId, { text, turn: input?.turn, step: input?.step, at: this.now() })
        else this.pendingPreviews.delete(sessionId)
      }
    } catch (error) {
      this.diagnostic(`agent/pre-step 预览失败（已忽略，不影响进入模型步骤）：${error?.message ?? error}`, this.now())
    }
    return next()
  }

  onSystemPromptContext(assembly) {
    try {
      if (!this.isReady || !this.engine) return ''
      const sessionId = assembly?.session?.id ?? assembly?.session?.sessionId ?? assembly?.sessionId
      if (!sessionId) return ''
      const preview = this.pendingPreviews.get(sessionId) ?? null
      return this.engine.renderReminders(sessionId, this.now(), preview)
    } catch (error) {
      this.diagnostic(`systemPrompt.context 渲染异常（返回空串）：${error?.message ?? error}`, this.now())
      return ''
    }
  }

  // ------------------------------------------------------------------ method tools
  _buildMethodTool(policyId) {
    const engine = this.engine
    const policy = engine.state.policies.find(p => p.id === policyId)
    if (!policy?.methodSpec) return null
    const spec = policy.methodSpec
    const exp = engine.state.experiences.find(e => e.id === spec.experienceId)
    return {
      name: spec.registeredToolName,
      description: describeMethod(spec, exp),
      parameters: methodToolParameters(spec),
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
      },
      execute: async (args, exec) => this.executeMethod(policyId, args, exec),
    }
  }

  /** Register active method tools / unregister inactive ones. Binds the exact policy version. */
  syncMethodTools() {
    try {
      const toolsService = this.toolsService ?? this.services.tools
      if (!toolsService || typeof toolsService.register !== 'function' || !this.engine) return
      const now = this.now()
      const active = new Map(this.engine.activeMethodPolicies(now).map(p => [p.id, p]))
      for (const [policyId, entry] of [...this.registeredTools]) {
        const policy = active.get(policyId)
        if (!policy || policy.methodSpec?.registeredToolName !== entry.toolName) {
          try { entry.dispose?.() } catch { /* ignore */ }
          this.registeredTools.delete(policyId)
        }
      }
      for (const [policyId, policy] of active) {
        if (this.registeredTools.has(policyId)) continue
        const tool = this._buildMethodTool(policyId)
        if (!tool) continue
        try {
          const dispose = toolsService.register(tool)
          this.registeredTools.set(policyId, { toolName: tool.name, dispose })
        } catch (error) {
          this.diagnostic(`方法工具注册失败 ${policy.methodSpec.registeredToolName}: ${error?.message ?? error}`, now)
        }
      }
    } catch (error) {
      this.diagnostic(`syncMethodTools 失败：${error?.message ?? error}`, this.now())
    }
  }

  async executeMethod(policyId, args, exec) {
    const engine = this.engine
    const policy = engine.state.policies.find(p => p.id === policyId)
    const name = policy?.methodSpec?.registeredToolName ?? 'neuro_method'
    if (!policy || !policy.active) throw new Error(`方法 ${name} 已停用，不可调用`)
    if (policy.expiresAt <= this.now()) throw new Error(`方法 ${name} 已过期，不可调用`)
    const prepared = engine.prepareMethodInvocation(policy, args)
    if (!prepared.ok) throw new Error(`方法 ${name} 参数校验失败：${prepared.errors.join('；')}`)
    const calls = prepared.steps.map(step => ({
      id: `${exec?.callId ?? 'neuro_method'}_step${step.index + 1}`,
      name: step.tool,
      arguments: JSON.stringify(step.args ?? {}),
    }))
    let batch
    try {
      const toolsService = this.toolsService ?? this.services.tools
      if (!toolsService || typeof toolsService.execute !== 'function') throw new Error('工具服务未就绪或不可执行')
      batch = await this.methodScope.run({ method: name, policyId, parentCallId: exec?.callId }, () =>
        toolsService.execute({ calls, signal: exec?.signal, agent: exec?.agent }))
    } catch (error) {
      throw new Error(`方法 ${name} 执行失败：${error?.message ?? error}`)
    }
    const results = batch?.results ?? []
    const outputs = []
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i]
      const outcome = results.find(r => r.callId === call.id)?.result ?? results[i]?.result
      if (!outcome) throw new Error(`方法 ${name} 第 ${i + 1} 步（${call.name}）没有返回结果`)
      if (outcome.isError) {
        const reason = outcome.error?.message ?? textOfContent(outcome.content) ?? '未知错误'
        throw new Error(`方法 ${name} 第 ${i + 1} 步（${call.name}）失败：${reason}`)
      }
      outputs.push({ step: i + 1, tool: call.name, value: outcome.value !== undefined ? outcome.value : textOfContent(outcome.content) })
    }
    return JSON.stringify({ method: name, version: policy.methodSpec.version, experienceId: policy.methodSpec.experienceId, results: outputs })
  }

  // ------------------------------------------------------------------ read-only data interface
  async getConsoleSnapshot() {
    await this.ready.catch(() => {})
    return this.engine.snapshot(this.now())
  }

  async getEvidence(conversationId) {
    await this.ready.catch(() => {})
    return this.engine.evidence(conversationId, this.now())
  }
}

NeuroMemoryRuntime._disposals = new Map()

export function applyRuntime(ctx, config, options) {
  const runtime = new NeuroMemoryRuntime(ctx, config, options)
  runtime.start()
  return runtime
}
