// Pure synchronous core engine. No Node built-ins, no clock reads, no randomness:
// every entry point receives `now` from the Host adapter (or from a test clock).
//
// Responsibilities: raw session-event projection, tool-attempt reconciliation, deterministic
// extraction and grading, pre-call decisions, reminder rendering, post-tool notices, autonomous
// tick (stale episodes, Bayesian evaluation, TTL, meta learning), method invocation preparation.

import {
  SCHEMA_VERSION, DEFAULT_CONFIG, RESTRICT_CODE, RESTRICT_INFO_NAME, MAX_REMINDER_CHARS,
  TASK_KIND_RULES_VERSION, SCALE_RULES_VERSION, PENALTY_LEVEL_LABELS, EXPERIENCE_LEVEL_LABELS,
} from './constants.js'
import {
  fnv1a, fnv1a64, cloneJson, isPlainObject, isScalar, uniquePush, previewText, truncateChars, firstLine,
  roundTo, deepEqual,
} from './util.js'
import {
  isOwnToolName, messageText, messageToolCalls, parseArgs, sumUsage, deriveTaskKindBase,
  deriveTaskKind, taskKindOfCohort, cohortKeyOf, extractUnits, unitsNumber, isModifyingTool,
  targetOfCall, normalizeErrorSignature, normalizeRejectionComplaint, firstSentence,
  extractSafeArgPatterns, matchArgPatterns, SAFE_ARG_KEYS,
} from './text.js'
import { matchPushback, matchAntiRestriction, PUSHBACK_RULES_VERSION } from './pushback.js'
import { bindArgsTemplate, validateMethodArgs, methodToolParameters, describeMethod } from './methods.js'
import * as metrics from './metrics.js'
import {
  governanceMethods, createMetaPolicy, buildPenaltyReminderBody, buildExperienceReminderBody,
  consequenceSummary, describePriorCondition, emptyPolicyStats, ttlForKey,
} from './policies.js'
import { viewMethods } from './snapshot.js'
import { formatDuration } from './format.js'

const EPISODE_COUNTERS = ['ep', 'pen', 'exp', 'pol', 'evo', 'diag', 'att']
const MAX_DIAGNOSTICS = 200
const MAX_EVIDENCE_REFS = 80

export { metrics }

/** Merge one more same-episode consequence into an aggregated consequence. For user-rejection the
 * identity fields (the first quote, its pushback seq and its severity evidence) stay anchored to
 * the occurrence the title was derived from; only counts/targets are merged. */
function mergeSameEpisodeConsequence(prev, next, keepIdentity) {
  const merged = {
    ...next,
    reworkMs: (prev.reworkMs ?? 0) + (next.reworkMs ?? 0),
    timeLostMs: (prev.timeLostMs ?? 0) + (next.timeLostMs ?? 0),
    redoCount: (prev.redoCount ?? 0) + (next.redoCount ?? 0),
    retryCount: Math.max(prev.retryCount ?? 0, next.retryCount ?? 0),
    redoTargets: [...new Set([...(prev.redoTargets ?? []), ...(next.redoTargets ?? [])])],
    failedAttemptIds: [...new Set([...(prev.failedAttemptIds ?? []), ...(next.failedAttemptIds ?? [])])],
    severityEvidence: [...new Set([...(prev.severityEvidence ?? []), ...(next.severityEvidence ?? [])])],
  }
  if (keepIdentity) {
    merged.userQuote = prev.userQuote ?? next.userQuote
    merged.pushbackSeq = prev.pushbackSeq ?? next.pushbackSeq
    merged.severityEvidence = prev.severityEvidence ?? next.severityEvidence
  }
  return merged
}

export function createState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    rev: 0,
    rawCursor: { sessions: {}, attempts: {}, eventCount: 0, attemptCount: 0 },
    conversations: [],
    episodes: [],
    pushbacks: [],
    penalties: [],
    experiences: [],
    experienceCandidates: {},
    policies: [],
    deliveries: [],
    evolutions: [],
    attempts: [],
    meta: createMetaPolicy(),
    diagnostics: [],
    counters: { ep: 0, pen: 0, exp: 0, pol: 0, evo: 0, diag: 0, att: 0 },
  }
}

/** Validate/normalize a state loaded from disk. Throws when it is not a schemaVersion 1 snapshot. */
export function normalizeLoadedState(raw) {
  if (!isPlainObject(raw) || raw.schemaVersion !== SCHEMA_VERSION) throw new Error(`unsupported snapshot schemaVersion: ${raw?.schemaVersion}`)
  const base = createState()
  const state = { ...base, ...raw }
  for (const key of ['conversations', 'episodes', 'pushbacks', 'penalties', 'experiences', 'policies', 'deliveries', 'evolutions', 'attempts', 'diagnostics']) {
    if (!Array.isArray(state[key])) state[key] = []
  }
  if (!isPlainObject(state.experienceCandidates)) state.experienceCandidates = {}
  if (!isPlainObject(state.rawCursor)) state.rawCursor = base.rawCursor
  state.rawCursor = { sessions: {}, attempts: {}, eventCount: 0, attemptCount: 0, ...state.rawCursor }
  state.counters = { ...base.counters, ...(state.counters ?? {}) }
  const priorMeta = createMetaPolicy()
  state.meta = { ...priorMeta, ...(state.meta ?? {}) }
  state.meta.ttlBase = { ...priorMeta.ttlBase, ...(state.meta?.ttlBase ?? {}) }
  state.meta.errorStats = { ...priorMeta.errorStats, ...(state.meta?.errorStats ?? {}) }
  state.meta.bounds = priorMeta.bounds
  for (const ep of state.episodes) {
    if (!isPlainObject(ep.work)) ep.work = { rootCalls: [], toolResults: [], userMessages: [], timeline: [], toolFeatures: [], metrics: {}, assistantMessages: [] }
    for (const key of ['rootCalls', 'toolResults', 'userMessages', 'timeline', 'toolFeatures', 'assistantMessages']) if (!Array.isArray(ep.work[key])) ep.work[key] = []
    if (!isPlainObject(ep.work.metrics)) ep.work.metrics = {}
  }
  for (const conv of state.conversations) {
    if (!isPlainObject(conv.work)) conv.work = { currentTurn: null, lastTurn: 0, rootCalls: [] }
    if (!isPlainObject(conv.aggregates)) conv.aggregates = { durationMs: 0, problemCount: 0, pushbackCount: 0, reworkMs: 0, redoScope: 0 }
  }
  return state
}

export class NeuroMemoryEngine {
  constructor({ state, config } = {}) {
    this.state = state ?? createState()
    this.config = { ...DEFAULT_CONFIG, ...(config ?? {}) }
    this._metrics = metrics
  }

  exportState() {
    return this.state
  }

  // ------------------------------------------------------------------ ids / diagnostics
  _newId(kind) {
    const counters = this.state.counters
    counters[kind] = (counters[kind] ?? 0) + 1
    return `${kind}_${counters[kind]}`
  }

  _newAttemptId() {
    return this._newId('att')
  }

  _evolve(opts) {
    const state = this.state
    const evo = {
      id: this._newId('evo'),
      time: opts.at ?? 0,
      kind: opts.kind,
      artifactId: opts.artifactId ?? null,
      from: opts.from ?? null,
      to: opts.to ?? null,
      reason: opts.reason ?? '',
      evidenceSeqs: opts.evidenceSeqs ?? [],
      metricsSnapshot: opts.metricsSnapshot ?? {},
    }
    if (opts.trial !== undefined) evo.trial = opts.trial
    if (opts.metaBefore !== undefined) {
      evo.metaBefore = opts.metaBefore
      evo.metaAfter = opts.metaAfter
    }
    state.evolutions.push(evo)
    state.rev += 1
    return evo
  }

  diagnostic(message, now = 0, detail) {
    const state = this.state
    state.diagnostics.push({ id: this._newId('diag'), time: now, message: String(message ?? ''), ...(detail !== undefined ? { detail: String(detail).slice(0, 500) } : {}) })
    if (state.diagnostics.length > MAX_DIAGNOSTICS) state.diagnostics = state.diagnostics.slice(-MAX_DIAGNOSTICS)
    state.rev += 1
  }

  // ------------------------------------------------------------------ conversation / episode lookup
  _conversation(sessionId) {
    return this.state.conversations.find(c => c.id === sessionId) ?? null
  }

  currentEpisode(sessionId) {
    if (!sessionId) return null
    const list = this.state.episodes
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].conversationId === sessionId && list[i].status === 'open') return list[i]
    }
    return null
  }

  _episodeByTurn(conv, turn) {
    for (let i = this.state.episodes.length - 1; i >= 0; i -= 1) {
      const ep = this.state.episodes[i]
      if (ep.conversationId === conv.id && ep.turn === turn) return ep
    }
    return null
  }

  findAttempt(sessionId, callId) {
    const list = this.state.attempts
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].sessionId === sessionId && list[i].callId === callId) return list[i]
    }
    return null
  }

  // ------------------------------------------------------------------ session events
  _ensureConversation(raw, time) {
    let conv = this._conversation(raw.sessionId)
    if (conv) return conv
    const header = isPlainObject(raw.header) ? raw.header : {}
    const source = header.agentPreset || header.origin || (header.parentSession ? '子智能体会话' : 'DeepSeek Harness')
    conv = {
      id: raw.sessionId,
      title: typeof header.title === 'string' && header.title.trim() ? header.title.trim() : '未命名会话',
      titleSource: 'header',
      origin: header.origin ?? null,
      parentSession: header.parentSession ?? null,
      agentPreset: header.agentPreset ?? null,
      sourceLabel: String(source),
      startedAt: Number.isFinite(header.createdAt) ? header.createdAt : time,
      lastEventAt: time,
      episodeIds: [],
      taskAmount: 0,
      taskAmountLabel: '0 个任务',
      dominantCohortKey: null,
      aggregates: { durationMs: 0, problemCount: 0, pushbackCount: 0, reworkMs: 0, redoScope: 0 },
      work: { currentTurn: null, lastTurn: 0 },
    }
    this.state.conversations.push(conv)
    return conv
  }

  _createEpisode(conv, turn, time, seq) {
    const ep = {
      id: this._newId('ep'),
      conversationId: conv.id,
      turn,
      startedAt: time,
      endedAt: null,
      durationMs: null,
      status: 'open',
      endReason: null,
      userQuote: '',
      taskKind: '',
      taskKindBasis: null,
      scale: { units: null, toolCalls: 0, distinctTargets: 0 },
      scaleBucket: 'pending',
      cohortKey: '',
      toolAttemptIds: [],
      penaltyIds: [],
      experienceIds: [],
      deliveryIds: [],
      usage: { totalTokens: 0, known: false },
      createdAt: time,
      updatedAt: time,
      analyzed: false,
      work: {
        taskKindBase: '',
        taskUnits: null,
        toolFeatures: [],
        rootCalls: [],
        toolResults: [],
        timeline: [],
        userMessages: [],
        assistantMessages: [],
        pushbacks: [],
        lastRealUser: null,
        lastEventTime: time,
        lastEventSeq: seq,
        metrics: { reworkMs: 0, redoCount: 0, redoTargets: [], retryCount: 0, problemCount: 0, pushbackCount: 0, firstPassClean: false },
        extraMs: 0,
      },
    }
    this.state.episodes.push(ep)
    uniquePush(conv.episodeIds, ep.id)
    conv.updatedAt = time
    return ep
  }

  _scaleBucketFor(taskKind, units, toolCalls, selfId) {
    if (units) return `units-${units}`
    // Root tool call count bands (low ≤2 / mid 3–6 / high ≥7). Absolute bands keep the same
    // task in the same cohort over time; an expanding online tertile would re-bucket early
    // identical tasks mid-stream and break same-cohort comparison and pattern merging.
    if (toolCalls <= 2) return 'tools-low'
    if (toolCalls <= 6) return 'tools-mid'
    return 'tools-high'
  }

  _refreshTaskKind(ep) {
    const prev = ep.work.inheritCohort && ep.work.inheritedFrom ? this.state.episodes.find(e => e.id === ep.work.inheritedFrom) : null
    if (prev && prev.taskKind) {
      // A turn whose first real user message is an explicit pushback continues the rejected
      // task: it inherits the task category and cohort of the task it is correcting.
      ep.taskKind = prev.taskKind
      ep.scaleBucket = prev.scaleBucket
      ep.cohortKey = prev.cohortKey
      ep.scale = {
        units: prev.scale?.units ?? null,
        unitCount: prev.scale?.unitCount ?? null,
        toolCalls: ep.work.rootCalls.length,
        distinctTargets: new Set(ep.work.rootCalls.map(c => targetOfCall(c.tool, c.argsParsed))).size,
      }
      ep.taskKindBasis = {
        version: TASK_KIND_RULES_VERSION,
        normalizedText: prev.work.taskKindBase,
        toolFeatures: [...(prev.work.toolFeatures ?? [])],
        inheritedFromEpisodeId: prev.id,
        scaleRule: prev.taskKindBasis?.scaleRule ?? SCALE_RULES_VERSION,
        scaleBasis: prev.taskKindBasis?.scaleBasis ?? '',
        note: '本回合首条真实用户消息是明确反驳，属于对被反驳任务的纠正返工；任务类别、规模档与队列继承自被反驳任务（系统推断）',
        inference: true,
      }
      return
    }
    const base = ep.work.taskKindBase || '未分类任务'
    const features = [...ep.work.toolFeatures]
    const taskKind = deriveTaskKind(base, features)
    ep.taskKind = taskKind
    const units = ep.work.taskUnits
    const bucket = this._scaleBucketFor(taskKind, units, ep.work.rootCalls.length, ep.id)
    ep.scaleBucket = bucket
    ep.scale = { units: units ?? null, unitCount: unitsNumber(units), toolCalls: ep.work.rootCalls.length, distinctTargets: new Set(ep.work.rootCalls.map(c => targetOfCall(c.tool, c.argsParsed))).size }
    ep.cohortKey = cohortKeyOf(taskKind, bucket)
    ep.taskKindBasis = {
      version: TASK_KIND_RULES_VERSION,
      normalizedText: base,
      toolFeatures: features,
      scaleRule: SCALE_RULES_VERSION,
      scaleBasis: units ? `用户消息明确数量「${units}」` : `无明确数量；根工具调用 ${ep.work.rootCalls.length} 次，按 ${SCALE_RULES_VERSION} 固定规模带归档（0–2 tools-low / 3–6 tools-mid / ≥7 tools-high；边界确定、不追溯改写旧队列；固定带保证同任务跨时间同队列，在线三分位会在样本累积时改写早期任务的队列）`,
      inference: true,
    }
  }

  /**
   * Ingest one raw session event. Idempotent by (sessionId, seq).
   * @returns {{accepted:boolean, duplicate?:boolean, episodeFinalized?:string|null}}
   */
  ingestEvent(raw, now) {
    if (!raw || raw.kind !== 'session-event' || typeof raw.sessionId !== 'string' || !Number.isFinite(raw.seq)) {
      return { accepted: false, error: 'invalid raw session event' }
    }
    const state = this.state
    const cursor = state.rawCursor
    const seen = cursor.sessions[raw.sessionId]
    if (Number.isFinite(seen) && raw.seq <= seen) return { accepted: false, duplicate: true }
    const fallbackNow = Number.isFinite(now) ? now : (Number.isFinite(raw.observedAt) ? raw.observedAt : (Number.isFinite(raw.time) ? raw.time : 0))
    const time = Number.isFinite(raw.time) ? raw.time : fallbackNow
    cursor.sessions[raw.sessionId] = Math.max(Number.isFinite(seen) ? seen : -Infinity, raw.seq)
    cursor.eventCount = (cursor.eventCount ?? 0) + 1
    state.rev += 1
    const conv = this._ensureConversation(raw, time)
    if (time > conv.lastEventAt) conv.lastEventAt = time
    const data = isPlainObject(raw.data) ? raw.data : {}
    let episodeFinalized = null
    try {
      switch (raw.type) {
        case 'turn/start': {
          const turn = Number.isFinite(data.turn) ? data.turn : (conv.work.lastTurn ?? 0) + 1
          conv.work.currentTurn = turn
          conv.work.lastTurn = Math.max(conv.work.lastTurn ?? 0, turn)
          break
        }
        case 'user/message':
          this._onUserMessage(raw, conv, data, time)
          break
        case 'assistant/message':
          this._onAssistantMessage(raw, conv, data, time)
          break
        case 'tool/call':
          this._onToolCall(raw, conv, data, time)
          break
        case 'tool/result':
          this._onToolResult(raw, conv, data, time)
          break
        case 'turn/end': {
          const turn = Number.isFinite(data.turn) ? data.turn : conv.work.currentTurn
          const ep = this._episodeByTurn(conv, turn)
          if (ep && ep.status === 'open') {
            this._finalizeEpisode(ep, { reason: data.reason ?? { kind: 'completed' }, time, seq: raw.seq }, now ?? fallbackNow, conv)
            episodeFinalized = ep.id
          }
          if (conv.work.currentTurn === turn) conv.work.currentTurn = null
          break
        }
        default:
          break
      }
    } catch (error) {
      this.diagnostic(`ingestEvent ${raw.type} failed: ${error?.message ?? error}`, fallbackNow, String(error?.stack ?? ''))
    }
    return { accepted: true, episodeFinalized }
  }

  _scanReceipts(raw, conv, msg, time) {
    const text = messageText(msg)
    if (!text) return
    for (const delivery of this.state.deliveries) {
      if (delivery.sessionId !== conv.id || typeof delivery.deliveredSeq === 'number') continue
      if (!text.includes(delivery.id)) continue
      delivery.deliveredSeq = raw.seq
      delivery.deliveredAt = time
      if (delivery.status === 'rendered') delivery.status = 'delivered'
      const ep = delivery.episodeId ? this.state.episodes.find(e => e.id === delivery.episodeId) : null
      if (ep) uniquePush(ep.deliveryIds, delivery.id)
      this.state.rev += 1
    }
  }

  _onUserMessage(raw, conv, data, time) {
    const msg = isPlainObject(data.message) ? data.message : data
    const sourceKind = msg?.source?.kind ?? 'unknown'
    this._scanReceipts(raw, conv, msg, time)
    if (sourceKind !== 'user') return
    const text = messageText(msg).trim()
    if (!text) return
    let turn = conv.work.currentTurn
    if (turn === null || turn === undefined) {
      turn = (conv.work.lastTurn ?? 0) + 1
      conv.work.currentTurn = turn
      conv.work.lastTurn = turn
    }
    let ep = this._episodeByTurn(conv, turn)
    if (!ep) ep = this._createEpisode(conv, turn, time, raw.seq)
    const isFirst = ep.work.userMessages.length === 0
    ep.work.lastEventTime = Math.max(ep.work.lastEventTime ?? 0, time)
    ep.work.lastEventSeq = Math.max(ep.work.lastEventSeq ?? 0, raw.seq)
    ep.work.userMessages.push({ seq: raw.seq, time, text })
    ep.work.timeline.push({ kind: 'user', seq: raw.seq, time, text: text.slice(0, 4000), isPushback: false })
    const match = matchPushback(text)
    if (isFirst) {
      ep.startedAt = time
      ep.createdAt = time
      ep.userQuote = text
      let previous = null
      for (let i = this.state.episodes.length - 1; i >= 0; i -= 1) {
        const candidate = this.state.episodes[i]
        if (candidate.id !== ep.id && candidate.conversationId === conv.id && candidate.work?.taskKindBase) { previous = candidate; break }
      }
      if (match && previous) {
        ep.work.taskKindBase = previous.work.taskKindBase
        ep.work.taskUnits = previous.work.taskUnits ?? null
        ep.work.inheritedFrom = previous.id
        ep.work.inheritCohort = true
        ep.work.toolFeatures = []
        this._refreshTaskKind(ep)
      } else {
        ep.work.taskKindBase = deriveTaskKindBase(text)
        ep.work.taskUnits = extractUnits(text)
        this._refreshTaskKind(ep)
        if (conv.titleSource !== 'first-user') {
          const line = firstLine(text)
          if (line) {
            const cut = truncateChars(line, 24)
            conv.title = cut.truncated ? Array.from(line).slice(0, 24).join('') : cut.text
            conv.titleSource = 'first-user'
          }
        }
      }
    }
    if (isFirst) this._adoptProvisionalDeliveries(ep)
    ep.work.lastRealUser = { seq: raw.seq, time, text }
    if (match) {
      const pb = {
        id: `pb_${ep.id}_${raw.seq}`,
        conversationId: conv.id,
        episodeId: ep.id,
        seq: raw.seq,
        time,
        quote: text,
        matchedRule: match.matchedRule,
        matchedText: match.matchedText,
        ruleVersion: match.ruleVersion,
        pushbackRulesVersion: PUSHBACK_RULES_VERSION,
        outcome: null,
      }
      this.state.pushbacks.push(pb)
      ep.work.pushbacks.push(pb.id)
      const timelineEntry = ep.work.timeline[ep.work.timeline.length - 1]
      if (timelineEntry) {
        timelineEntry.isPushback = true
        timelineEntry.pushbackId = pb.id
      }
      conv.aggregates.pushbackCount = (conv.aggregates.pushbackCount ?? 0) + 1
    }
    ep.updatedAt = time
  }

  _onAssistantMessage(raw, conv, data, time) {
    const msg = data.message
    const text = messageText(msg)
    const toolCalls = messageToolCalls(msg)
    const ep = this.currentEpisode(conv.id)
    if (!ep) return
    const usage = data.usage
    const tokens = sumUsage(usage)
    if (usage && typeof usage === 'object') ep.usage.known = true
    ep.usage.totalTokens = (ep.usage.totalTokens ?? 0) + tokens
    ep.work.lastEventTime = Math.max(ep.work.lastEventTime ?? 0, time)
    ep.work.lastEventSeq = Math.max(ep.work.lastEventSeq ?? 0, raw.seq)
    const entry = {
      kind: 'assistant', seq: raw.seq, time,
      hasText: text.trim().length > 0,
      hasToolCall: toolCalls.length > 0,
      toolCallNames: toolCalls.map(b => b.name).filter(Boolean),
      textPreview: text.slice(0, 600),
      tokens,
    }
    ep.work.timeline.push(entry)
    ep.work.assistantMessages.push({ seq: raw.seq, time, hasText: entry.hasText, hasToolCall: entry.hasToolCall })
    ep.updatedAt = time
  }

  _onToolCall(raw, conv, data, time) {
    const ep = this.currentEpisode(conv.id)
    if (!ep) return
    const tool = String(data.name ?? 'unknown')
    const argsRaw = data.arguments
    const argsParsed = parseArgs(argsRaw)
    ep.work.lastEventTime = Math.max(ep.work.lastEventTime ?? 0, time)
    ep.work.lastEventSeq = Math.max(ep.work.lastEventSeq ?? 0, raw.seq)
    ep.work.timeline.push({ kind: 'tool-call', seq: raw.seq, time, callId: data.callId, tool, argumentsRaw: argsRaw, argsParsed, ownTool: isOwnToolName(tool) })
    if (!isOwnToolName(tool)) {
      const call = { seq: raw.seq, time, callId: data.callId, tool, argumentsRaw: argsRaw, argsParsed }
      ep.work.rootCalls.push(call)
      uniquePush(ep.work.toolFeatures, tool)
      this._refreshTaskKind(ep)
      const attempt = this.findAttempt(conv.id, data.callId)
      if (attempt) {
        attempt.episodeId = ep.id
        attempt.turn = ep.turn
        attempt.toolSeqs = attempt.toolSeqs ?? []
        uniquePush(attempt.toolSeqs, raw.seq)
        uniquePush(ep.toolAttemptIds, attempt.id)
      }
    }
    ep.updatedAt = time
  }

  _onToolResult(raw, conv, data, time) {
    const ep = this.currentEpisode(conv.id)
    if (!ep) return
    const message = isPlainObject(data.message) ? data.message : {}
    const callId = message.toolCallId ?? message.callId ?? data.callId
    const isError = message.isError === true
    const resultText = messageText(message)
    const errInfo = isPlainObject(data.error) ? data.error : {}
    const errorMessage = isError ? (errInfo.message ?? resultText.replace(/^Error:\s*/i, '') ?? 'error') : undefined
    const code = errInfo.code ?? errInfo.info?.code ?? undefined
    ep.work.lastEventTime = Math.max(ep.work.lastEventTime ?? 0, time)
    ep.work.lastEventSeq = Math.max(ep.work.lastEventSeq ?? 0, raw.seq)
    ep.work.toolResults.push({ seq: raw.seq, time, callId, isError, errorMessage, code })
    ep.work.timeline.push({ kind: 'tool-result', seq: raw.seq, time, callId, isError, errorMessage, code })
    const attempt = this.findAttempt(conv.id, callId)
    if (attempt) {
      attempt.episodeId = ep.id
      attempt.resultSeqs = attempt.resultSeqs ?? []
      uniquePush(attempt.resultSeqs, raw.seq)
      if (attempt.toolSeqs === undefined) attempt.toolSeqs = []
      uniquePush(attempt.toolSeqs, raw.seq)
    }
    ep.updatedAt = time
  }

  // ------------------------------------------------------------------ attempts
  /**
   * Ingest (start or final) tool attempt observation. Idempotent by attempt id; later records merge.
   */
  ingestAttempt(record, now, options = {}) {
    if (!record || isPlainObject(record) === false || typeof record.id !== 'string') return { accepted: false, error: 'invalid tool attempt' }
    const state = this.state
    let clean
    try {
      clean = cloneJson(record) ?? {}
    } catch {
      return { accepted: false, error: 'tool attempt not serializable' }
    }
    const existing = state.attempts.find(a => a.id === clean.id)
    const isFinal = clean.phase === 'final' || clean.endedAt !== undefined || typeof clean.isError === 'boolean'
    if (existing) {
      for (const [key, value] of Object.entries(clean)) {
        if (value !== undefined) existing[key] = value
      }
      existing.nested = existing.nested === true || clean.nested === true
      existing.ownTool = existing.ownTool === true || clean.ownTool === true || isOwnToolName(existing.toolName)
    } else {
      const attempt = {
        nested: false,
        ownTool: isOwnToolName(clean.toolName),
        phase: isFinal ? 'final' : 'start',
        ...clean,
      }
      attempt.nested = attempt.nested === true
      attempt.ownTool = attempt.ownTool === true || isOwnToolName(attempt.toolName)
      if (attempt.decision === undefined) attempt.decision = { kind: 'allow' }
      state.attempts.push(attempt)
    }
    const attempt = existing ?? state.attempts[state.attempts.length - 1]
    // Keep id allocation monotonic after rebuilding from raw logs (attempt ids arrive inside records).
    const idMatch = /^att_(\d+)$/.exec(attempt.id)
    if (idMatch) state.counters.att = Math.max(state.counters.att ?? 0, Number(idMatch[1]))
    state.rawCursor.attempts[attempt.id] = isFinal ? 'final' : 'started'
    state.rawCursor.attemptCount = (state.rawCursor.attemptCount ?? 0) + 1
    const ep = this.currentEpisode(attempt.sessionId)
    if (ep && attempt.episodeId === undefined) {
      attempt.episodeId = ep.id
      attempt.turn = attempt.turn ?? ep.turn
      if (attempt.nested !== true) uniquePush(ep.toolAttemptIds, attempt.id)
    }
    if (isPlainObject(options) && options.decision && attempt.decision?.kind !== 'deny') {
      attempt.decision = { ...attempt.decision, ...options.decision }
    }
    state.rev += 1
    return { accepted: true, id: attempt.id, final: isFinal }
  }

  // ------------------------------------------------------------------ decisions & reminders
  _safeguardSatisfied(prior, ep, execName, args) {
    const names = prior.toolNames ?? []
    if (prior.self && names.includes(execName) && matchArgPatterns(args, prior.argPatterns)) return true
    const sinceTime = ep.work.lastRealUser?.time ?? ep.startedAt
    for (const a of this.state.attempts) {
      if (a.sessionId !== ep.conversationId) continue
      if (a.nested === true || a.ownTool === true) continue
      if (a.isError !== false) continue
      if (a.decision?.kind === 'deny') continue
      if (!Number.isFinite(a.startedAt) || a.startedAt < sinceTime) continue
      if (!names.includes(a.toolName)) continue
      const parsed = isPlainObject(a.argumentsRaw) ? a.argumentsRaw : parseArgs(a.argumentsRaw)
      if (matchArgPatterns(parsed, prior.argPatterns)) return true
    }
    return false
  }

  /**
   * Pre-execute decision for one tool call. Pure read of in-memory state; never throws to caller
   * (the Host also wraps it fail-open). Allows everything except an active restriction in the same
   * cohort whose trigger matches and whose verifiable prerequisites are not yet satisfied.
   */
  decide(exec, now = 0) {
    try {
      const name = exec?.name
      if (typeof name !== 'string' || isOwnToolName(name)) return { kind: 'allow' }
      const sessionId = exec.agent?.id ?? exec.agent?.session?.id ?? exec.agent?.sessionId
      const ep = this.currentEpisode(sessionId)
      if (!ep) return { kind: 'allow' }
      const args = isPlainObject(exec.arguments) ? exec.arguments : (parseArgs(exec.arguments) ?? {})
      if (exec.parent !== undefined) {
        // Nested steps of a method invoke real tools and are subject to restriction too.
      }
      for (const penalty of this.state.penalties) {
        if (penalty.status !== 'active' || penalty.level !== 'restrict') continue
        const policy = this.state.policies.find(p => p.id === penalty.policyId)
        if (!policy || !policy.active || policy.kind !== 'restriction' || policy.expiresAt <= now) continue
        if (!this._sameTaskBase(policy, ep)) continue
        const trigger = penalty.trigger ?? {}
        if (!(trigger.toolNames ?? []).includes(name)) continue
        if ((trigger.argPatterns ?? []).length > 0 && !matchArgPatterns(args, trigger.argPatterns)) continue
        const priors = penalty.safeguard?.requiresPrior ?? []
        if (priors.length === 0) continue
        const unmet = priors.filter(prior => !this._safeguardSatisfied(prior, ep, name, args))
        if (unmet.length === 0) continue
        const reason = `【神经记忆·限制级】${penalty.title}。${consequenceSummary(penalty)}。本次调用 ${name} 被打回，原因：尚未满足可核验前提——${unmet.map(describePriorCondition).join('；')}。完成上述前置条件后重试 ${name} 即可通过；只打回本次调用，不是永久拒绝。`
        return {
          kind: 'deny',
          reason,
          info: { name: RESTRICT_INFO_NAME, code: RESTRICT_CODE, reason },
          policyId: policy.id,
          penaltyId: penalty.id,
          // The exposed episode's own cohortKey (application domain = same taskBase; it may differ from the policy's evaluation cohort).
          cohortKey: ep.cohortKey,
          policyCohortKey: policy.cohortKey,
        }
      }
      return { kind: 'allow' }
    } catch {
      return { kind: 'allow' }
    }
  }

  _receiptId(sessionId, episodeId, policy, body) {
    return `NM-${fnv1a(`${sessionId}|${episodeId}|${policy.id}|${policy.version}|${body}`).slice(0, 8)}`
  }

  /**
   * Whether an episode belongs to the same normalized task category as a policy. Relevance and
   * the restriction matcher use the task category (normalized first real user instruction); the
   * full cohortKey (category + root-tool features + scale bucket) is reserved for evaluation
   * statistics. At model-step assembly time the current episode's tool sequence is not known yet,
   * so feature-based matching could never deliver a pre-call reminder or deny the first culprit call.
   */
  _sameTaskBase(policy, ep) {
    const policyBase = taskKindOfCohort(policy.cohortKey).split('|')[0]
    const epBase = ep.work?.taskKindBase || taskKindOfCohort(ep.cohortKey).split('|')[0]
    return Boolean(policyBase) && policyBase === epBase
  }

  _relevantPolicies(ep) {
    const now = this._renderNow ?? 0
    const list = []
    for (const policy of this.state.policies) {
      if (!policy.active || policy.expiresAt <= now) continue
      if (!this._sameTaskBase(policy, ep)) continue
      if (policy.artifactKind === 'penalty') {
        const penalty = this.state.penalties.find(p => p.id === policy.artifactId)
        if (!penalty || penalty.status !== 'active') continue
        list.push({ policy, penalty, kind: policy.kind, sameCohort: policy.cohortKey === ep.cohortKey })
      } else if (policy.artifactKind === 'experience') {
        const exp = this.state.experiences.find(e => e.id === policy.artifactId)
        if (!exp || exp.status === 'retired') continue
        list.push({ policy, exp, kind: policy.kind, sameCohort: policy.cohortKey === ep.cohortKey })
      }
    }
    const weight = kind => (kind === 'restriction' ? 3 : kind === 'method' ? 2 : 1)
    list.sort((a, b) => (Number(b.sameCohort) - Number(a.sameCohort)) || (weight(b.kind) - weight(a.kind)) || (b.policy.createdAt - a.policy.createdAt) || (a.policy.id < b.policy.id ? -1 : 1))
    return list
  }

  _policyBody(policy, penalty, exp) {
    if (penalty) return buildPenaltyReminderBody(penalty, policy.kind === 'restriction' ? 'restriction' : 'reminder')
    return buildExperienceReminderBody(exp, policy)
  }

  /**
   * Build the system-prompt dynamic context text for the current model step of a session.
   * Records each rendered receipt as a Delivery (rendered); delivery is confirmed only when the
   * committed user/message event really contains the receipt id.
   * @param {string|{session?:{id?:string}, sessionId?:string}} input
   */
  /**
   * Task base a new, not-yet-committed user message belongs to (used for first-step preview).
   * A pushback instruction continues the previous task of the same conversation.
   */
  _previewTaskBase(sessionId, text) {
    let prev = null
    for (let i = this.state.episodes.length - 1; i >= 0; i -= 1) {
      const e = this.state.episodes[i]
      if (e.conversationId === sessionId && e.work?.taskKindBase) { prev = e; break }
    }
    if (matchPushback(text) && prev) return prev.work.taskKindBase
    return deriveTaskKindBase(text)
  }

  _adoptProvisionalDeliveries(ep) {
    const base = ep.work?.taskKindBase
    if (!base) return
    for (const d of this.state.deliveries) {
      if (d.provisional !== true || d.episodeId != null) continue
      if (d.sessionId !== ep.conversationId || d.taskBase !== base) continue
      d.episodeId = ep.id
      d.provisional = false
      uniquePush(ep.deliveryIds, d.id)
      this.state.rev += 1
    }
  }

  renderReminders(input, now = 0, preview = null) {
    try {
      const sessionId = typeof input === 'string' ? input : (input?.session?.id ?? input?.sessionId)
      if (!sessionId) return ''
      let ep = this.currentEpisode(sessionId)
      let provisionalBase = null
      if (!ep) {
        // RV-01: DSH assembles the first model step of a new turn BEFORE the turn/start and
        // user/message session events are committed. The agent/pre-step hook passes the claimed
        // real user instruction as `preview`; build a transient episode view from it so the
        // first request of the turn already carries applicable reminders. Deliveries created
        // here stay provisional (episodeId null) until the real episode is committed.
        const text = preview && typeof preview.text === 'string' ? preview.text.trim() : ''
        if (!text) return ''
        provisionalBase = this._previewTaskBase(sessionId, text)
        if (!provisionalBase) return ''
        ep = { id: null, provisional: true, conversationId: sessionId, status: 'open', cohortKey: '', work: { taskKindBase: provisionalBase }, deliveryIds: [] }
      }
      this._renderNow = now
      const relevant = this._relevantPolicies(ep)
      this._renderNow = 0
      const max = this.config.maxReminders ?? 3
      const maxChars = this.config.maxReminderChars ?? MAX_REMINDER_CHARS
      const taskBase = provisionalBase ?? (ep.work?.taskKindBase || taskKindOfCohort(ep.cohortKey).split('|')[0])
      const texts = []
      for (const item of relevant.slice(0, max)) {
        const { policy, penalty, exp } = item
        // Reuse an existing receipt for this policy version and episode (including a provisional
        // one from the first-step preview, possibly already adopted into the real episode).
        let existing = null
        for (const d of this.state.deliveries) {
          if (d.policyId !== policy.id || d.policyVersion !== policy.version) continue
          if (ep.id && d.episodeId === ep.id) { existing = d; break }
          if (d.provisional === true && d.episodeId == null && d.sessionId === sessionId && d.taskBase === taskBase) { existing = d; break }
        }
        if (existing && ep.id && existing.provisional === true) {
          existing.episodeId = ep.id
          existing.provisional = false
          uniquePush(ep.deliveryIds, existing.id)
          this.state.rev += 1
        }
        if (existing) { texts.push(existing.text); continue }
        const body = this._policyBody(policy, penalty, exp)
        // A provisional receipt is unique per upcoming turn so a later turn never reuses an
        // earlier turn's receipt id (the runtime-context snapshot must change and be re-committed).
        const episodeKey = ep.id ?? `pending:${taskBase}:turn:${preview?.turn ?? 'na'}`
        const receiptId = this._receiptId(sessionId, episodeKey, policy, body)
        const header = `【经验回执 ${receiptId}】`
        let text = `${header}${body}`
        if (Array.from(text).length > maxChars) {
          const keep = Math.max(20, maxChars - Array.from(header).length - 1)
          text = `${header}${Array.from(body).slice(0, keep).join('')}…`
        }
        if (!this.state.deliveries.some(d => d.id === receiptId)) {
          const delivery = {
            id: receiptId,
            policyId: policy.id,
            policyVersion: policy.version,
            policyKind: policy.kind,
            sessionId,
            episodeId: ep.id ?? null,
            provisional: !ep.id,
            taskBase,
            channel: 'prompt-context',
            text,
            renderedAt: now,
            deliveredSeq: null,
            deliveredAt: null,
            status: 'rendered',
          }
          this.state.deliveries.push(delivery)
          if (ep.id) uniquePush(ep.deliveryIds, receiptId)
          this.state.rev += 1
        }
        texts.push(text)
      }
      return texts.join('\n')
    } catch {
      return ''
    }
  }

  /** Validate + bind one method policy invocation into concrete real tool steps. */
  prepareMethodInvocation(policy, args) {
    try {
      const spec = policy?.methodSpec
      if (!spec) return { ok: false, errors: ['方法策略缺少 MethodSpec'] }
      const validation = validateMethodArgs(spec, args)
      if (!validation.ok) return { ok: false, errors: validation.errors }
      const steps = spec.steps.map(step => ({ index: step.index, tool: step.tool, args: bindArgsTemplate(step.argsTemplate, args) }))
      return { ok: true, steps, spec }
    } catch (error) {
      return { ok: false, errors: [`方法参数绑定失败：${error?.message ?? error}`] }
    }
  }

  /**
   * Optional next-step receipt attached by tools/post-execute (additionalContexts).
   * Fires at most once per episode/policy and only when the just-finished call is a non-final
   * step of a repeated successful pattern (or a step of a method-backed pattern).
   * @returns {{text:string, receiptId:string, summary:string, delivery:object}|null}
   */
  buildPostToolNotice(exec, result, now = 0) {
    try {
      const name = exec?.name
      if (typeof name !== 'string' || isOwnToolName(name)) return null
      if (exec?.parent !== undefined) return null // nested steps of a method do not get a second notice
      if (result?.isError === true && (result?.error?.info?.code === RESTRICT_CODE || result?.error?.info?.name === RESTRICT_INFO_NAME)) return null
      const sessionId = exec.agent?.id ?? exec.agent?.session?.id ?? exec.agent?.sessionId
      if (!sessionId) return null
      const ep = this.currentEpisode(sessionId)
      if (!ep || ep.status !== 'open') return null
      const maxChars = this.config.maxReminderChars ?? MAX_REMINDER_CHARS
      for (const exp of this.state.experiences) {
        if (exp.status === 'retired') continue
        const policy = this.state.policies.find(p => p.id === exp.policyId && p.active)
        if (!policy || policy.expiresAt <= now) continue
        if (!this._sameTaskBase(policy, ep)) continue
        if (this.state.deliveries.some(d => d.episodeId === ep.id && d.policyId === policy.id)) continue
        const pattern = (exp.stepPattern ?? []).map(s => s.tool)
        if (pattern.length < 2) continue
        const idx = pattern.indexOf(name)
        if (idx < 0 || idx >= pattern.length - 1) continue
        const base = taskKindOfCohort(exp.cohortKey).split('|')[0]
        let body
        if (policy.kind === 'method' && policy.methodSpec) {
          const p = policy.methodSpec.params.map(x => `${x.name}: ${x.type}`).join(', ')
          body = `下一步可改用 ${policy.methodSpec.registeredToolName}(${p}) 一次完成已验证步骤 ${pattern.join(' → ')}；同类任务「${base}」已干净成功 ${exp.repetitionCount} 次。`
        } else {
          body = `本回合接下来可继续：${pattern.slice(idx + 1).join(' → ')}；同类任务「${base}」已按 ${pattern.join(' → ')} 干净成功 ${exp.repetitionCount} 次。`
        }
        const receiptId = `NM-${fnv1a(`${sessionId}|${ep.id}|${policy.id}|${policy.version}|notice|${body}`).slice(0, 8)}`
        const header = `【经验回执 ${receiptId}】`
        let text = `${header}${body}`
        if (Array.from(text).length > maxChars) text = `${header}${Array.from(body).slice(0, Math.max(20, maxChars - Array.from(header).length - 1)).join('')}…`
        if (this.state.deliveries.some(d => d.id === receiptId)) return null
        const delivery = {
          id: receiptId, policyId: policy.id, policyVersion: policy.version, policyKind: policy.kind,
          sessionId, episodeId: ep.id, channel: 'post-tool-notice', text, renderedAt: now,
          deliveredSeq: null, deliveredAt: null, status: 'rendered',
        }
        this.state.deliveries.push(delivery)
        uniquePush(ep.deliveryIds, receiptId)
        this.state.rev += 1
        const summary = `下一步经验回执 ${receiptId}`.slice(0, 120)
        return { text, receiptId, summary, delivery }
      }
      return null
    } catch {
      return null
    }
  }

  // ------------------------------------------------------------------ episode finalization & analysis
  _finalizeEpisode(ep, endInfo, now, conv) {
    if (ep.status !== 'open') return
    const reasonKind = endInfo.reason?.kind ?? 'completed'
    ep.endReason = {
      kind: reasonKind,
      cancelKind: endInfo.reason?.reason?.kind ?? endInfo.reason?.cause?.kind ?? null,
      ...(endInfo.reason?.error ? { error: endInfo.reason.error } : {}),
    }
    ep.status = reasonKind === 'completed' ? 'completed' : reasonKind === 'error' ? 'error' : 'aborted'
    ep.endedAt = endInfo.time
    ep.endSeq = endInfo.seq
    ep.durationMs = Math.max(0, ep.endedAt - ep.startedAt)
    ep.work.turnEndSeq = endInfo.seq
    ep.work.lastEventTime = Math.max(ep.work.lastEventTime ?? 0, endInfo.time)
    if (conv.work && conv.work.currentTurn === ep.turn) conv.work.currentTurn = null
    this._refreshTaskKind(ep)
    this._analyzeEpisode(ep, now, conv)
    ep.updatedAt = now
  }

  _attemptForCall(sessionId, callId) {
    let fallback = null
    const list = this.state.attempts
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const a = list[i]
      if (a.sessionId !== sessionId || a.callId !== callId) continue
      if (typeof a.isError === 'boolean') return a
      fallback = fallback ?? a
    }
    return fallback
  }

  _resolveCalls(ep) {
    const sessionId = ep.conversationId
    const results = ep.work.toolResults ?? []
    return (ep.work.rootCalls ?? []).map((call, index) => {
      const attempt = this._attemptForCall(sessionId, call.callId)
      let isError
      let error
      let durationMs
      let startedAt
      let endedAt
      if (attempt && typeof attempt.isError === 'boolean') {
        isError = attempt.isError
        error = isError ? (attempt.error ?? { message: 'error' }) : undefined
        durationMs = attempt.durationMs
        startedAt = attempt.startedAt ?? call.time
        endedAt = attempt.endedAt ?? call.time
      } else {
        const res = results.find(r => r.callId === call.callId)
        if (res) {
          isError = res.isError
          error = res.isError ? { message: res.errorMessage ?? '', ...(res.code ? { code: res.code } : {}) } : undefined
          startedAt = call.time
          endedAt = res.time
        } else {
          startedAt = call.time
          endedAt = call.time
        }
      }
      const argsParsed = isPlainObject(call.argsParsed) ? call.argsParsed : parseArgs(call.argumentsRaw)
      return {
        index,
        ...call,
        argsParsed,
        target: targetOfCall(call.tool, argsParsed),
        isError,
        error,
        durationMs,
        startedAt,
        endedAt,
        attempt,
        attemptId: attempt?.id ?? null,
      }
    })
  }

  _diffCorrectedArgs(failedArgs, correctedArgs, max = 3) {
    const out = []
    if (!isPlainObject(failedArgs) || !isPlainObject(correctedArgs)) return out
    for (const key of Object.keys(correctedArgs)) {
      if (out.length >= max) break
      if (!SAFE_ARG_KEYS.has(key)) continue
      const after = correctedArgs[key]
      const before = failedArgs[key]
      if (!isScalar(after)) continue
      if (before !== undefined && deepEqual(before, after)) continue
      const str = String(after)
      if (str.length === 0 || str.length > 80) continue
      out.push({ path: key, op: str.length <= 48 ? 'equals' : 'contains', value: str })
    }
    return out
  }

  /**
   * Extract a machine-checkable safeguard from real post-event correction calls.
   * @returns {{requiresPrior:Array, derivedFromAttemptIds:string[], basis:string}|undefined}
   */
  _extractSafeguard({ culpritTools, windowCalls }) {
    if (!Array.isArray(windowCalls) || windowCalls.length === 0) return undefined
    const successCalls = windowCalls.filter(c => c.isError === false)
    if (successCalls.length === 0) return undefined
    const firstDelivery = successCalls.find(c => isModifyingTool(c.tool) || culpritTools.includes(c.tool))
    if (!firstDelivery) return undefined
    const prereqPool = successCalls.filter(c => c.seq < firstDelivery.seq && !culpritTools.includes(c.tool))
    if (prereqPool.length > 0) {
      const priors = []
      const seen = new Set()
      for (const c of prereqPool) {
        const patterns = extractSafeArgPatterns(c.argsParsed, 2)
        const key = `${c.tool}|${JSON.stringify(patterns)}`
        if (seen.has(key)) continue
        seen.add(key)
        priors.push({ toolNames: [c.tool], ...(patterns.length > 0 ? { argPatterns: patterns } : {}) })
        if (priors.length >= 3) break
      }
      return {
        requiresPrior: priors,
        derivedFromAttemptIds: prereqPool.map(c => c.attemptId ?? c.callId).filter(Boolean),
        basis: `从纠正过程中、首次成功交付动作（seq ${firstDelivery.seq}，${firstDelivery.tool}）之前完成的 ${prereqPool.length} 条真实成功前置调用提取：${priors.map(describePriorCondition).join('；')}。可在调用前真实核验。`,
      }
    }
    const failed = culpritTools.length > 0 ? windowCalls.find(c => c.isError === true && culpritTools.includes(c.tool)) : null
    if (firstDelivery && culpritTools.includes(firstDelivery.tool)) {
      const diffs = this._diffCorrectedArgs(failed?.argsParsed ?? failed?.argumentsRaw, firstDelivery.argsParsed)
      if (diffs.length > 0) {
        return {
          requiresPrior: [{ toolNames: [firstDelivery.tool], argPatterns: diffs, self: true }],
          derivedFromAttemptIds: [firstDelivery.attemptId ?? firstDelivery.callId].filter(Boolean),
          basis: `纠正只是同一工具 ${firstDelivery.tool} 改正参数后成功；从失败参数与成功参数差异提取重提时必须携带的改正值：${diffs.map(p => `${p.path}${p.op === 'equals' ? '=' : '含'}${p.value}`).join('、')}。`,
        }
      }
    }
    return undefined
  }

  _evidenceRef(sessionId, seq, time, role, text, head = 400, tail = 120) {
    const preview = previewText(text, head, tail)
    return { sessionId, seq, time, role, text: preview.text, ...(preview.truncated ? { truncated: true } : {}) }
  }

  _appendEvidence(penalty, refs) {
    penalty.evidence = penalty.evidence ?? []
    const seen = new Set(penalty.evidence.map(e => `${e.role}:${e.seq}`))
    for (const ref of refs) {
      const key = `${ref.role}:${ref.seq}`
      if (seen.has(key)) continue
      seen.add(key)
      penalty.evidence.push(ref)
    }
    if (penalty.evidence.length > MAX_EVIDENCE_REFS) penalty.evidence = penalty.evidence.slice(-MAX_EVIDENCE_REFS)
  }

  _recordPenaltyOccurrence({ signature, kind, title, trigger, safeguard, episode, at, attributedEpisodeId, consequence, causedBy, evidenceSeqs, evidenceRefs, summary, now }) {
    const state = this.state
    let penalty = state.penalties.find(p => p.signature === signature)
    // `at` is the confirmation time (analysis time); `eventAt` keeps the original phenomenon time.
    // Policy attribution windows compare confirmation times so a penalty confirmed at the end of
    // a turn is counted under the policy version that was active when it was confirmed.
    // attributedEpisodeId: the episode whose risk action caused this penalty (for a pushback that
    // opens a correction turn, the rejected-delivery episode of the previous turn). Policy
    // evaluation attributes recurrence to that episode, where the reminder was really exposed.
    const occurrence = { episodeId: episode.id, attributedEpisodeId: attributedEpisodeId ?? episode.id, at: now, eventAt: at, consequenceSummary: summary, seqs: [...new Set(evidenceSeqs)], consequence: cloneJson(consequence) }
    if (!penalty) {
      penalty = {
        id: this._newId('pen'),
        signature,
        title,
        conversationId: episode.conversationId,
        episodeId: episode.id,
        kind,
        cohortKey: episode.cohortKey,
        taskKind: episode.taskKind,
        trigger,
        causedBy: { attemptIds: [...new Set(causedBy.attemptIds)], seqs: [...new Set(causedBy.seqs)] },
        consequence,
        ...(safeguard ? { safeguard } : {}),
        level: 'remember',
        status: 'active',
        occurrences: [occurrence],
        occurrenceCount: 1,
        policyId: null,
        createdAt: now,
        updatedAt: now,
        evidenceSeqs: occurrence.seqs,
        evidence: [],
      }
      this._appendEvidence(penalty, evidenceRefs)
      state.penalties.push(penalty)
      this._createPenaltyPolicy(penalty, 'remember', {
        trial: false,
        kind: 'reminder',
        evolutionKind: 'extract',
        from: null,
        to: 'remember',
        reason: `确认为惩罚点（${kind === 'user-rejection' ? '用户明确内容反驳且随后返工' : '工具真实报错并引发重试/补救/回合失败'}）；初始定级为添加记忆级（默认只提醒，不拦调用）${safeguard ? '；已从真实补救动作提取可核验前提，可在同队列证据稳定后试用限制级' : '；未提取到可核验前提，永不升限制级'}`,
        evidenceSeqs: occurrence.seqs,
        metricsSnapshot: { cohortKey: episode.cohortKey, kind, occurrenceCount: 1, reworkMs: consequence.reworkMs ?? 0, redoCount: consequence.redoCount ?? 0, retryCount: consequence.retryCount ?? 0, timeLostMs: consequence.timeLostMs ?? 0, hasSafeguard: Boolean(safeguard), safeguardBasis: safeguard?.basis ?? null },
        now,
      })
    } else {
      const sameOccurrence = penalty.occurrences.find(o => o.episodeId === episode.id)
      if (sameOccurrence) {
        sameOccurrence.consequenceSummary = summary
        sameOccurrence.seqs = [...new Set([...(sameOccurrence.seqs ?? []), ...occurrence.seqs])]
        const isUserRejection = kind === 'user-rejection'
        if (isUserRejection && penalty.occurrences[0] !== sameOccurrence) {
          // A repeat inside a later occurrence's own episode updates only that occurrence's audit
          // consequence; the penalty headline stays anchored to the first occurrence.
          sameOccurrence.consequence = mergeSameEpisodeConsequence(sameOccurrence.consequence ?? {}, consequence, true)
        } else {
          // The title is derived from the first quote. A later same-complaint pushback in the same
          // episode must not replace that identity quote or its severity evidence.
          penalty.consequence = mergeSameEpisodeConsequence(penalty.consequence ?? {}, consequence, isUserRejection)
        }
      } else {
        penalty.occurrences.push(occurrence)
        penalty.occurrenceCount = penalty.occurrences.length
        // For user-rejection the signature is now scoped to one concrete complaint, so a later
        // occurrence is the same complaint repeating. Keep the top-level consequence (and therefore
        // title/quote/severityEvidence coherence) anchored to the first occurrence; every occurrence
        // keeps its own full consequence above. Tool-failure behavior is unchanged.
        if (kind !== 'user-rejection') penalty.consequence = consequence
      }
      penalty.causedBy = {
        attemptIds: [...new Set([...(penalty.causedBy?.attemptIds ?? []), ...(causedBy.attemptIds ?? [])])],
        seqs: [...new Set([...(penalty.causedBy?.seqs ?? []), ...(causedBy.seqs ?? [])])],
      }
      penalty.evidenceSeqs = [...new Set([...(penalty.evidenceSeqs ?? []), ...occurrence.seqs])]
      this._appendEvidence(penalty, evidenceRefs)
      if (!penalty.safeguard && safeguard) {
        penalty.safeguard = safeguard
        const active = this._activePolicyOf(penalty.id)
        if (active && active.kind === 'reminder') active.textTemplate = buildPenaltyReminderBody(penalty, 'reminder')
      }
      penalty.updatedAt = now
      if (penalty.status === 'retired') {
        this.restorePenalty(penalty, episode, now, at)
      }
    }
    uniquePush(episode.penaltyIds, penalty.id)
    return penalty
  }

  _recordExperienceOccurrence(ep, calls, now) {
    const state = this.state
    const tools = calls.map(c => c.tool)
    const stepsArgs = calls.map(c => ({ tool: c.tool, arguments: isPlainObject(c.argsParsed) ? cloneJson(c.argsParsed) : null }))
    const signature = `repeated-success:${ep.cohortKey}:${tools.join('>')}`
    const occurrence = {
      episodeId: ep.id,
      at: ep.endedAt,
      seqs: calls.map(c => c.seq),
      durationMs: ep.durationMs,
      parameters: { steps: stepsArgs },
    }
    const evidenceRefs = calls.map(c => {
      const raw = typeof c.argumentsRaw === 'string' ? c.argumentsRaw : JSON.stringify(c.argumentsRaw ?? c.argsParsed ?? {})
      return this._evidenceRef(ep.conversationId, c.seq, c.time, 'tool', `${c.tool} ${raw}`, 300, 80)
    })
    let exp = state.experiences.find(e => e.signature === signature)
    const title = truncateChars(tools.join(' → '), 80).text
    if (!exp) {
      const cand = state.experienceCandidates[signature]
      if (!cand) {
        state.experienceCandidates[signature] = { signature, cohortKey: ep.cohortKey, taskKind: ep.taskKind, title, first: { occurrence, evidence: evidenceRefs, episodeId: ep.id }, createdAt: now }
        return null
      }
      delete state.experienceCandidates[signature]
      exp = {
        id: this._newId('exp'),
        signature,
        title,
        kind: 'repeated-success',
        cohortKey: ep.cohortKey,
        taskKind: ep.taskKind,
        stepPattern: tools.map(t => ({ tool: t })),
        occurrences: [cand.first.occurrence, occurrence],
        repetitionCount: 2,
        level: 'prompt',
        status: 'trial',
        methodId: null,
        policyId: null,
        createdAt: now,
        updatedAt: now,
        evidenceSeqs: [...cand.first.occurrence.seqs, ...occurrence.seqs],
        evidence: [...cand.first.evidence, ...evidenceRefs].slice(-MAX_EVIDENCE_REFS),
      }
      state.experiences.push(exp)
      uniquePush(ep.experienceIds, exp.id)
      const policy = this._createExperiencePolicy(exp, 'prompt', {
        kind: 'reminder',
        trial: true,
        status: 'trial',
        evolutionKind: 'extract',
        from: null,
        to: 'prompt',
        reason: `同一任务队列（${ep.cohortKey}）内第 2 次出现完全相同的干净成功步骤：${tools.join(' → ')}；按默认口径进入提示词级试用提醒`,
        evidenceSeqs: [...exp.evidenceSeqs],
        metricsSnapshot: { repetitionCount: 2, cohortKey: ep.cohortKey, occurrences: [cand.first.episodeId, ep.id] },
        now,
      })
      this._statsForPolicy(policy, null, exp)
      return exp
    }
    if (!exp.occurrences.some(o => o.episodeId === ep.id)) {
      exp.occurrences.push(occurrence)
      exp.repetitionCount = exp.occurrences.length
      exp.updatedAt = now
      exp.evidenceSeqs = [...new Set([...(exp.evidenceSeqs ?? []), ...occurrence.seqs])]
      exp.evidence = [...(exp.evidence ?? []), ...evidenceRefs].slice(-MAX_EVIDENCE_REFS)
    }
    uniquePush(ep.experienceIds, exp.id)
    if (exp.status === 'retired') {
      this.restoreExperience(exp, ep, now)
      return exp
    }
    if (exp.level === 'prompt') this.maybeStartMethodTrial(exp, now)
    return exp
  }

  /** True when the penalty phenomenon really happened AFTER this delivery was admitted. */
  _occurrenceAfterDelivery(occurrence, delivery, deliveredAt) {
    const seqs = occurrence.seqs ?? []
    if (typeof delivery.deliveredSeq === 'number' && seqs.length > 0) return seqs.some(seq => seq > delivery.deliveredSeq)
    return (occurrence.eventAt ?? occurrence.at ?? 0) > deliveredAt
  }

  /** A clarification / question reply is not a corrective delivery (RV-07). */
  _isDeliveryAssistantText(text) {
    const value = String(text ?? '').trim()
    if (!value) return false
    if (/[?？]$/.test(value)) return false
    if (/^(请问|请确认|你是指|您是指|你是说|您是说|能(否)?(说明|确认)|可以(说明|确认)|需要我|是否)/.test(value)) return false
    if (/(请确认|你是指什么|您是指什么|能再说明|可以再说明|方便说明)/.test(value) && value.length < 80) return false
    return true
  }

  _evaluateEpisodeDeliveries(ep, calls, now, timeline = []) {
    const state = this.state
    const deliveries = state.deliveries.filter(d => d.episodeId === ep.id)
    // All real tool attempts of this episode — ROOT AND NESTED method steps (RV-04). Nested tool
    // calls never produce session tool/call events, so only the attempt channel sees them.
    const attempts = state.attempts.filter(a => a.episodeId === ep.id && typeof a.startedAt === 'number' && typeof a.isError === 'boolean')
    const parseAttemptArgs = a => (isPlainObject(a.argumentsRaw) ? a.argumentsRaw : (parseArgs(a.argumentsRaw) ?? {}))
    const toolsAfterTimeline = deliveredSeq => timeline.some(ev => ev.seq > deliveredSeq && (ev.kind === 'tool-call' || (ev.kind === 'assistant' && ev.hasToolCall === true)))
    for (const d of deliveries) {
      if (typeof d.deliveredSeq !== 'number') continue
      const policy = state.policies.find(p => p.id === d.policyId)
      if (!policy) continue
      const deliveredAt = d.deliveredAt ?? d.renderedAt ?? 0
      const deliveredSeq = d.deliveredSeq
      const laterAttempts = attempts.filter(a => a.startedAt >= deliveredAt)
      const laterReal = laterAttempts.filter(a => a.ownTool !== true)
      const earlierReal = attempts.filter(a => a.startedAt < deliveredAt && a.ownTool !== true)
      const laterRootCalls = calls.filter(c => c.seq > deliveredSeq)
      const hasFurtherAction = laterAttempts.length > 0 || laterRootCalls.length > 0 || toolsAfterTimeline(deliveredSeq)
      const finish = (status, opportunity, reason) => {
        d.status = status
        d.opportunity = opportunity
        d.outcomeReason = reason
        d.outcomeAt = now
      }
      if (policy.artifactKind === 'penalty') {
        const penalty = state.penalties.find(p => p.id === policy.artifactId)
        if (!penalty) continue
        const priors = penalty.safeguard?.requiresPrior ?? []
        const triggerNames = new Set(penalty.trigger?.toolNames ?? [])
        const attemptAfter = (list, prior) => list.some(a => a.isError === false && (prior.toolNames ?? []).includes(a.toolName) && matchArgPatterns(parseAttemptArgs(a), prior.argPatterns))
        // 1) Final-answer step / no further real action: there was no later opportunity at all.
        if (!hasFurtherAction) { finish('no-opportunity', false, 'no-real-action-after-delivery'); continue }
        // 2) Recurrence only when the confirmed phenomenon itself happened after delivery (real
        //    event time / seq), never because analysis runs at turn end.
        const recurred = (penalty.occurrences ?? []).some(o => o.episodeId === ep.id && this._occurrenceAfterDelivery(o, d, deliveredAt))
        if (recurred) { finish('recurred', true, 'phenomenon-after-delivery'); continue }
        // 3) The required prerequisite was already satisfied before delivery, or the risky trigger
        //    action had already happened before the reminder arrived: "无需提醒", excluded from
        //    both the adoption denominator and the false-positive numerator.
        const priorDoneBefore = priors.some(prior => !prior.self && attemptAfter(earlierReal, prior))
        const selfPriorDoneBefore = priors.some(prior => prior.self === true) && priors.every(prior => prior.self !== true || attemptAfter(earlierReal, prior))
        const triggerBefore = triggerNames.size > 0 && attempts.some(a => triggerNames.has(a.toolName) && a.startedAt < deliveredAt)
        if (priorDoneBefore || selfPriorDoneBefore) { finish('unneeded', false, 'prior-satisfied-before-delivery'); continue }
        if (triggerBefore) { finish('unneeded', false, 'trigger-action-before-delivery'); continue }
        // 4) Genuine after-delivery opportunity: look at ROOT + NESTED real attempts after delivery.
        const priorDoneAfter = priors.some(prior => !prior.self && attemptAfter(laterReal, prior))
        const triggerAfter = laterReal.filter(a => triggerNames.has(a.toolName))
        if (priorDoneAfter) { finish('adopted', true, 'prior-satisfied-after-delivery'); continue }
        if (triggerAfter.some(a => a.isError === false)) { finish('adopted', true, 'trigger-succeeded-after-delivery'); continue }
        if (triggerAfter.length > 0) { finish('delivered', true, 'trigger-attempted-after-delivery'); continue }
        if (ep.status === 'completed') { finish('unnecessary', true, 'no-risk-materialized-after-delivery'); continue }
        finish('delivered', true, 'unfinished-episode')
      } else if (policy.artifactKind === 'experience') {
        const exp = state.experiences.find(e => e.id === policy.artifactId)
        if (!exp) continue
        const methodNames = new Set(state.policies.filter(p => p.artifactId === exp.id && p.kind === 'method' && p.methodSpec).map(p => p.methodSpec.registeredToolName))
        if (policy.kind === 'method' && policy.methodSpec) {
          const ownName = policy.methodSpec.registeredToolName
          const ownAfter = laterAttempts.filter(a => a.ownTool === true && a.toolName === ownName)
          const ownBefore = attempts.some(a => a.ownTool === true && a.toolName === ownName && a.startedAt < deliveredAt)
          if (ownAfter.length > 0) {
            if (ownAfter.some(a => a.isError === false)) finish('adopted', true, 'method-called-successfully-after-delivery')
            else finish('delivered', true, 'method-attempted-after-delivery-not-yet-successful')
            continue
          }
          if (!hasFurtherAction) { finish('no-opportunity', false, 'no-real-action-after-delivery'); continue }
          if (ownBefore) { finish('unneeded', false, 'method-already-used-before-delivery'); continue }
          finish('delivered', true, 'no-method-call-after-delivery')
          continue
        }
        const pattern = (exp.stepPattern ?? []).map(s => s.tool)
        const orderedNames = list => list.slice().sort((a, b) => a.startedAt - b.startedAt).map(a => a.toolName)
        const afterTools = orderedNames(laterReal)
        let ptr = 0
        let matched = false
        for (const t of afterTools) {
          if (ptr < pattern.length && t === pattern[ptr]) ptr += 1
          if (ptr === pattern.length) { matched = true; break }
        }
        const usedMethodAfter = laterAttempts.some(a => a.ownTool === true && methodNames.has(a.toolName))
        if (matched || usedMethodAfter) { finish('adopted', true, matched ? 'pattern-match-after-delivery' : 'method-called-after-delivery'); continue }
        if (!hasFurtherAction) { finish('no-opportunity', false, 'no-real-action-after-delivery'); continue }
        // The whole pattern had already been executed before the reminder arrived: too late to help.
        let beforePtr = 0
        let beforeMatched = false
        for (const t of orderedNames(earlierReal)) {
          if (beforePtr < pattern.length && t === pattern[beforePtr]) beforePtr += 1
          if (beforePtr === pattern.length) { beforeMatched = true; break }
        }
        if (beforeMatched) { finish('unneeded', false, 'pattern-already-applied-before-delivery'); continue }
        if (afterTools.some(t => pattern.includes(t))) { finish('delivered', true, 'partial-pattern-after-delivery'); continue }
        finish('no-opportunity', false, 'pattern-not-applicable-after-delivery')
      }
    }
  }

  _analyzeEpisode(ep, now, conv) {
    if (ep.analyzed) return
    const state = this.state
    this._refreshTaskKind(ep)
    const timeline = [...(ep.work.timeline ?? [])].sort((a, b) => a.seq - b.seq)
    const turnEndSeq = ep.work.turnEndSeq ?? Number.MAX_SAFE_INTEGER
    const calls = this._resolveCalls(ep)
    const reworkIntervals = []
    const penaltyIntervals = new Map()
    const trackInterval = (penaltyId, start, end) => {
      if (!penaltyId || !(end > start)) return
      const list = penaltyIntervals.get(penaltyId) ?? []
      list.push({ start, end })
      penaltyIntervals.set(penaltyId, list)
    }
    const mergeRanges = list => {
      const out = []
      for (const interval of list.slice().sort((a, b) => a.start - b.start)) {
        const last = out[out.length - 1]
        if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end)
        else out.push({ ...interval })
      }
      return out
    }
    const pushbacks = state.pushbacks.filter(pb => pb.episodeId === ep.id)

    // ---- 1. user pushbacks → confirmed penalties when followed by real rework/actions
    for (const pb of pushbacks) {
      const after = timeline.filter(ev => ev.seq > pb.seq && ev.seq <= turnEndSeq)
      // RV-07: a pure clarification/question reply is not rework. Real rework needs a tool action
      // or a delivery-style final assistant answer after the pushback.
      const hasAction = after.some(ev => ev.kind === 'tool-call' || (ev.kind === 'assistant' && (ev.hasToolCall === true || (ev.hasText === true && this._isDeliveryAssistantText(ev.textPreview)))))
      if (!hasAction) {
        pb.outcome = 'no-rework'
        pb.correctedAt = null
        continue
      }
      pb.outcome = 'rework'
      let correctedAt
      let correctedSeq = turnEndSeq
      if (ep.status === 'completed') {
        const candidate = after.find(ev => ev.kind === 'assistant' && ev.hasText && ev.hasToolCall !== true && this._isDeliveryAssistantText(ev.textPreview) && !after.some(later => later.seq > ev.seq && (later.kind === 'tool-call' || (later.kind === 'assistant' && later.hasToolCall === true) || (later.kind === 'user' && later.isPushback))))
        if (candidate) {
          correctedAt = candidate.time
          correctedSeq = candidate.seq
        } else {
          correctedAt = ep.endedAt
        }
      } else {
        correctedAt = Math.max(pb.time, ep.work.lastEventTime ?? pb.time)
      }
      correctedAt = Math.max(pb.time, correctedAt)
      pb.correctedAt = correctedAt
      const reworkMs = Math.max(0, correctedAt - pb.time)
      pb.reworkMs = reworkMs
      reworkIntervals.push({ start: pb.time, end: correctedAt })
      const windowCalls = calls.filter(c => c.seq > pb.seq && c.seq <= correctedSeq)
      const redoCalls = windowCalls.filter(c => isModifyingTool(c.tool))
      const redoTargets = [...new Set(redoCalls.map(c => c.target))]
      let pre
      if (ep.work.inheritCohort && ep.work.inheritedFrom) {
        // Pushback opens a correction turn: the rejected delivery and culprit calls are in the
        // previous turn/episode of the same task; rework is measured in this correction turn.
        const prevEp = state.episodes.find(e => e.id === ep.work.inheritedFrom)
        const prevCalls = prevEp ? this._resolveCalls(prevEp) : []
        const prevAssistant = prevEp ? (prevEp.work.assistantMessages ?? []).filter(a => a.hasText).slice(-1)[0] : null
        pre = prevAssistant ? prevCalls.filter(c => c.seq < prevAssistant.seq) : prevCalls
        if (pre.length === 0) pre = prevCalls
      } else {
        const rejectedAssistant = timeline.filter(ev => ev.kind === 'assistant' && ev.hasText && ev.seq < pb.seq).slice(-1)[0]
        const cutSeq = rejectedAssistant ? rejectedAssistant.seq : pb.seq
        pre = calls.filter(c => c.seq < cutSeq)
        if (pre.length === 0) pre = calls.filter(c => c.seq < pb.seq)
      }
      let culprit = []
      for (let i = pre.length - 1; i >= 0; i -= 1) {
        if (isModifyingTool(pre[i].tool)) culprit.unshift(pre[i])
        else break
      }
      if (culprit.length === 0 && pre.length > 0) culprit = [pre[pre.length - 1]]
      const culpritTools = [...new Set(culprit.map(c => c.tool))]
      const safeguard = this._extractSafeguard({ culpritTools, windowCalls })
      const consequence = {
        userQuote: pb.quote,
        pushbackSeq: pb.seq,
        reworkMs,
        redoCount: redoCalls.length,
        redoTargets,
        retryCount: 0,
        timeLostMs: 0,
        failedAttemptIds: [],
        severityEvidence: [
          `用户原话：「${truncateChars(pb.quote.replace(/\s+/g, ' '), 160).text}」`,
          `命中内容规则 ${pb.matchedRule}（${pb.matchedText}）`,
          `反驳后同一回合出现真实返工动作；返工区间 ${pb.time}→${correctedAt}，时长 ${reworkMs}ms（${Math.round(reworkMs / 1000)} 秒）`,
          `返工期写/改/执行类真实调用 ${redoCalls.length} 次；去重目标：${redoTargets.join('、') || '无'}`,
        ],
      }
      const evidenceSeqs = [pb.seq, ...culprit.map(c => c.seq), ...redoCalls.map(c => c.seq)]
      const evidenceRefs = [
        this._evidenceRef(ep.conversationId, pb.seq, pb.time, 'user', pb.quote),
        ...culprit.map(c => this._evidenceRef(ep.conversationId, c.seq, c.time, 'tool', `${c.tool} ${typeof c.argumentsRaw === 'string' ? c.argumentsRaw : JSON.stringify(c.argumentsRaw ?? {})}`)),
        ...redoCalls.filter(c => !culprit.includes(c)).map(c => this._evidenceRef(ep.conversationId, c.seq, c.time, 'tool', `${c.tool} ${typeof c.argumentsRaw === 'string' ? c.argumentsRaw : JSON.stringify(c.argumentsRaw ?? {})}`)),
      ]
      // Same cohort + culprit tools + rule is not enough: each concrete complaint is its own
      // penalty. The canonical complaint is hashed with a stable pure-JS function, so the
      // signature stays finite and deterministic across restarts without growing with the quote.
      const complaintFingerprint = fnv1a64(normalizeRejectionComplaint(pb.quote))
      const signature = `user-rejection:${ep.cohortKey}:${culpritTools.join('+') || 'no-tool'}:${pb.matchedRule}:${complaintFingerprint}`
      const penalty = this._recordPenaltyOccurrence({
        signature,
        kind: 'user-rejection',
        title: `用户退回：${firstSentence(pb.quote, 30)}`,
        trigger: { toolNames: culpritTools, argPatterns: [] },
        safeguard,
        episode: ep,
        at: pb.time,
        // A pushback that opens a correction turn is feedback on the previous turn's delivery:
        // recurrence is attributed to the episode where the risky call was actually made.
        attributedEpisodeId: ep.work.inheritCohort && ep.work.inheritedFrom ? ep.work.inheritedFrom : ep.id,
        consequence,
        causedBy: { attemptIds: culprit.map(c => c.attemptId ?? `call:${c.callId}`), seqs: culprit.map(c => c.seq) },
        evidenceSeqs,
        evidenceRefs,
        summary: `用户退回后返工 ${formatDuration(reworkMs)}，重做 ${redoCalls.length} 次`,
        now,
      })
      pb.penaltyId = penalty.id
      trackInterval(penalty.id, pb.time, correctedAt)
    }

    // ---- 2. real tool failures → confirmed penalties when retried/remedied or turn failed
    const failedCalls = calls.filter(c => c.isError === true && isOwnToolName(c.tool) === false && c.error?.code !== RESTRICT_CODE && c.attempt?.decision?.kind !== 'deny')
    const groups = new Map()
    for (const call of failedCalls) {
      const signature = `tool-failure:${call.tool}:${normalizeErrorSignature(call.error?.message ?? '')}`
      if (!groups.has(signature)) groups.set(signature, [])
      groups.get(signature).push(call)
    }
    const userCancelled = ep.status === 'aborted' && ep.endReason?.cancelKind === 'user'
    const endFailure = ep.status === 'error' || (ep.status === 'aborted' && !userCancelled)
    for (const [signature, group] of groups) {
      const first = group[0]
      const laterAfterFirst = calls.filter(c => c.seq > first.seq)
      const retries = laterAfterFirst.filter(c => c.tool === first.tool)
      // RV-07: a failed chain is not its own remedy. Confirmation requires a real successful
      // retry of the same tool, a later successful modifying/delivering tool call (remedy), or
      // the turn ending in error / non-user abort. Another failed or unrelated read call alone
      // does not confirm a tool-failure penalty.
      const sameToolSuccess = laterAfterFirst.find(c => c.isError === false && c.tool === first.tool)
      const modifyingSuccess = laterAfterFirst.find(c => c.isError === false && isModifyingTool(c.tool))
      const successAfter = sameToolSuccess ?? modifyingSuccess
      const confirmed = Boolean(successAfter) || endFailure
      if (!confirmed) continue
      const firstFailTime = Math.min(...group.map(c => c.endedAt ?? c.time))
      // Recovery completes at the first real success of the failed tool; if the remedy never
      // retries that tool, at the first successful modifying delivery; otherwise at turn end.
      const recoveryEnd = successAfter ? (successAfter.endedAt ?? successAfter.time) : Math.max(ep.endedAt, firstFailTime)
      const recoverySeq = successAfter ? successAfter.seq : turnEndSeq
      const failDurations = group.reduce((sum, c) => sum + (Number.isFinite(c.durationMs) ? c.durationMs : 0), 0)
      const remedyInterval = Math.max(0, recoveryEnd - firstFailTime)
      const timeLostMs = failDurations + remedyInterval
      const windowCalls = calls.filter(c => c.seq > first.seq && c.seq <= recoverySeq)
      const redoCalls = windowCalls.filter(c => isModifyingTool(c.tool) || c.tool === first.tool)
      const redoTargets = [...new Set(redoCalls.map(c => c.target))]
      const retryCount = retries.length
      const safeguard = this._extractSafeguard({ culpritTools: [first.tool], windowCalls })
      const errorMessage = first.error?.message ?? 'tool error'
      const consequence = {
        reworkMs: remedyInterval,
        redoCount: redoCalls.length,
        redoTargets,
        retryCount,
        timeLostMs,
        failedAttemptIds: group.map(c => c.attemptId ?? `call:${c.callId}`),
        severityEvidence: [
          `工具真实报错：${truncateChars(errorMessage.replace(/\s+/g, ' '), 200).text}`,
          `同签名失败 ${group.length} 次；失败后同工具重试 ${retryCount} 次（seq ${retries.map(c => c.seq).join(',') || '无'}）`,
          `失败耗时合计 ${failDurations}ms，补救区间 ${remedyInterval}ms，损失合计 ${timeLostMs}ms`,
          ...(endFailure ? [`回合以 ${ep.status} 结束`] : []),
        ],
      }
      const evidenceSeqs = [...group.map(c => c.seq), ...retries.map(c => c.seq)]
      const evidenceRefs = [
        ...group.map(c => this._evidenceRef(ep.conversationId, c.seq, c.time, 'tool', `Error: ${c.error?.message ?? ''}`)),
        ...windowCalls.filter(c => c.isError === false).map(c => this._evidenceRef(ep.conversationId, c.seq, c.time, 'tool', `${c.tool} ${typeof c.argumentsRaw === 'string' ? c.argumentsRaw : JSON.stringify(c.argumentsRaw ?? {})}`)),
      ]
      reworkIntervals.push({ start: firstFailTime, end: Math.max(firstFailTime, recoveryEnd) })
      const failurePenalty = this._recordPenaltyOccurrence({
        signature,
        kind: 'tool-failure',
        title: `${first.tool} 失败：${firstSentence(errorMessage, 36)}`,
        trigger: { toolNames: [first.tool], argPatterns: [] },
        safeguard,
        episode: ep,
        at: group[0].time,
        attributedEpisodeId: ep.id,
        consequence,
        causedBy: { attemptIds: group.map(c => c.attemptId ?? `call:${c.callId}`), seqs: group.map(c => c.seq) },
        evidenceSeqs,
        evidenceRefs,
        summary: `工具失败后重试/补救 ${retryCount} 次，损失约 ${Math.round(timeLostMs / 1000)} 秒`,
        now,
      })
      if (failurePenalty) trackInterval(failurePenalty.id, firstFailTime, Math.max(firstFailTime, recoveryEnd))
    }

    // ---- 3. fixed metric definitions
    const merged = mergeRanges(reworkIntervals.filter(i => i.end > i.start))
    const reworkMs = merged.reduce((sum, i) => sum + (i.end - i.start), 0)
    // Overlapping rework intervals inside one penalty occurrence must not be double counted either.
    for (const [penaltyId, intervals] of penaltyIntervals) {
      const penalty = state.penalties.find(p => p.id === penaltyId)
      if (!penalty) continue
      const occ = penalty.occurrences.find(o => o.episodeId === ep.id)
      if (!occ) continue
      const mergedPenaltyMs = mergeRanges(intervals).reduce((sum, i) => sum + (i.end - i.start), 0)
      occ.consequence = { ...(occ.consequence ?? {}), reworkMs: mergedPenaltyMs }
      // User-rejection keeps its top-level consequence anchored to the first occurrence (the
      // title's quote). Tool-failure keeps the latest-occurrence behavior unchanged.
      const anchor = penalty.kind === 'user-rejection' ? penalty.occurrences[0] : penalty.occurrences[penalty.occurrences.length - 1]
      if (anchor === occ) penalty.consequence = { ...penalty.consequence, reworkMs: mergedPenaltyMs }
    }
    const episodePenalties = state.penalties.filter(p => p.occurrences.some(o => o.episodeId === ep.id))
    const redoTargets = new Set()
    let redoCount = 0
    for (const penalty of episodePenalties) {
      const occ = penalty.occurrences.find(o => o.episodeId === ep.id)
      redoCount += occ?.consequence?.redoCount ?? 0
      for (const t of occ?.consequence?.redoTargets ?? []) redoTargets.add(t)
    }
    let retryCount = 0
    for (let i = 0; i < calls.length; i += 1) {
      const earlierFail = calls.slice(0, i).some(p => p.isError === true && p.tool === calls[i].tool && p.error?.code !== RESTRICT_CODE)
      if (earlierFail) retryCount += 1
    }
    const problemCount = metrics.problemCountOfEpisode(state, ep.id)
    const pushbackCount = pushbacks.length
    const anyError = calls.some(c => c.isError === true)
    const anyDeny = state.attempts.some(a => a.episodeId === ep.id && a.decision?.kind === 'deny')
    const firstPassClean = ep.status === 'completed' && problemCount === 0 && pushbackCount === 0 && !anyError && !anyDeny
    ep.work.metrics = { reworkMs, redoCount, redoTargets: [...redoTargets], retryCount, problemCount, pushbackCount, firstPassClean, mergedReworkIntervals: merged }
    ep.hasSafeguard = Boolean(episodePenalties.find(p => p.occurrences.some(o => o.episodeId === ep.id))?.safeguard)

    // ---- 4. delivery outcomes, renewals and clean-pattern extraction
    this._evaluateEpisodeDeliveries(ep, calls, now, timeline)
    for (const d of state.deliveries.filter(x => x.episodeId === ep.id && x.status === 'adopted')) {
      const policy = state.policies.find(p => p.id === d.policyId)
      if (!policy || !policy.active) continue
      this._renewOnceForEpisode(policy, ep, now, '回执被真实采纳且本回合未再犯该签名', [d.deliveredSeq].filter(Number.isFinite))
    }
    for (const policy of state.policies.filter(p => p.active && p.kind === 'restriction')) {
      const dens = state.attempts.filter(a => a.nested !== true && a.episodeId === ep.id && a.decision?.kind === 'deny' && a.decision?.policyId === policy.id)
      if (dens.length === 0) continue
      const corrected = dens.filter(d => this.denialOutcomeForAttempt(d).corrected)
      if (corrected.length > 0) this._renewOnceForEpisode(policy, ep, now, '限制打回后模型按前提纠正并通过', corrected.flatMap(d => d.denySeqs ?? []).slice(0, 8))
    }
    const successfulMethodCalls = state.attempts.filter(a => a.episodeId === ep.id && a.ownTool === true && a.isError === false && typeof a.startedAt === 'number')
    for (const a of successfulMethodCalls) {
      const policy = state.policies.find(p => p.active && p.kind === 'method' && p.methodSpec?.registeredToolName === a.toolName)
      if (policy && ep.status === 'completed' && problemCount === 0) this._renewOnceForEpisode(policy, ep, now, '方法被成功调用且回合结果干净', a.toolSeqs ?? [])
    }
    if (firstPassClean && calls.length > 0) this._recordExperienceOccurrence(ep, calls, now)

    // ---- 5. finalize
    ep.analyzed = true
    ep.analyzedAt = now
    ep.work.timeline = []
    ep.updatedAt = now
    if (conv) this._recomputeConversation(conv, now)
    state.rev += 1
  }

  _recomputeConversation(conv, now) {
    const episodes = this.state.episodes.filter(ep => ep.conversationId === conv.id)
    let durationMs = 0
    let problemCount = 0
    let reworkMs = 0
    let redoScope = 0
    const cohortCounts = new Map()
    for (const ep of episodes) {
      if (ep.status !== 'open') durationMs += ep.durationMs ?? 0
      problemCount += ep.work?.metrics?.problemCount ?? 0
      reworkMs += ep.work?.metrics?.reworkMs ?? 0
      redoScope += ep.work?.metrics?.redoCount ?? 0
      if (ep.cohortKey) cohortCounts.set(ep.cohortKey, (cohortCounts.get(ep.cohortKey) ?? 0) + 1)
    }
    let dominant = null
    let best = 0
    for (const [key, count] of cohortCounts) if (count > best) { best = count; dominant = key }
    conv.taskAmount = episodes.length
    conv.taskAmountLabel = `${episodes.length} 个任务`
    conv.dominantCohortKey = dominant
    conv.aggregates = { durationMs, problemCount, pushbackCount: this.state.pushbacks.filter(pb => pb.conversationId === conv.id).length, reworkMs, redoScope }
    conv.updatedAt = now
  }

  // ------------------------------------------------------------------ autonomous tick
  /**
   * Autonomous sweep: closes stale open episodes, runs Bayesian policy evaluation, TTL expiry,
   * renewals and bounded meta-policy adjustment. No user input, no approval, no ask.
   */
  tick(now) {
    const state = this.state
    const before = state.evolutions.length
    const finalized = []
    try {
      const staleMs = this.config.staleEpisodeMs ?? DEFAULT_CONFIG.staleEpisodeMs
      for (const ep of state.episodes.filter(e => e.status === 'open')) {
        const last = ep.work?.lastEventTime ?? ep.startedAt
        if (now - last >= staleMs) {
          const conv = this._conversation(ep.conversationId)
          ep.work.turnEndSeq = ep.work.lastEventSeq ?? Number.MAX_SAFE_INTEGER
          this._finalizeEpisode(ep, { reason: { kind: 'aborted', reason: { kind: 'stale' } }, time: last, seq: ep.work.lastEventSeq ?? 0 }, now, conv)
          if (conv) conv.work.currentTurn = null
          finalized.push(ep.id)
        }
      }
      this._evaluatePenalties(now)
      this._handleExpiredPolicies(now)
      this._evaluateExperiences(now)
      this._evaluateMeta(now)
    } catch (error) {
      this.diagnostic(`tick failed: ${error?.message ?? error}`, now, String(error?.stack ?? ''))
    }
    if (state.evolutions.length !== before) state.rev += 1
    return { finalizedEpisodes: finalized, evolutionsAdded: state.evolutions.length - before }
  }

  /** Method policies whose real DSH tools should be registered right now. */
  activeMethodPolicies(now = 0) {
    return this.state.policies.filter(p => p.active && p.kind === 'method' && p.methodSpec && p.expiresAt > now &&
      (() => { const exp = this.state.experiences.find(e => e.id === p.artifactId); return exp && exp.status !== 'retired' })())
  }
}

// Governance (policy transitions, Bayesian evaluation, TTL, meta) and read-only views.
Object.assign(NeuroMemoryEngine.prototype, governanceMethods, viewMethods)

// Public helper re-exports for tests and Host wiring.
export {
  PUSHBACK_RULES_VERSION, TASK_KIND_RULES_VERSION, matchPushback, matchAntiRestriction,
  methodToolParameters, describeMethod, ttlForKey, buildPenaltyReminderBody, buildExperienceReminderBody,
  validateMethodArgs, bindArgsTemplate,
}

/** Convenience factory matching the pure-core contract. */
export function createEngine({ state, config } = {}) {
  return new NeuroMemoryEngine({ state, config })
}
