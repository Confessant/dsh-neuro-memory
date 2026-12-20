// Governance mixin for the core engine: executable policies, Bayesian promotion/demotion,
// TTL / renewal / retirement / restore and bounded meta-policy learning. Pure sync functions
// installed on Engine.prototype in engine.js; they only use `this.state` and `this._*` helpers.

import {
  META_BOUNDS, META_PRIOR, PENALTY_LEVEL_LABELS, EXPERIENCE_LEVEL_LABELS,
  MAX_REMINDER_CHARS, DAY_MS,
} from './constants.js'
import { cloneJson, roundTo, clamp, uniquePush, truncateChars, deepEqual } from './util.js'
import { formatDuration } from './format.js'
import { betaSummary, betaTail, betaCdf, median } from './stats.js'
import { taskKindOfCohort } from './text.js'
import { buildMethodCandidate, generateTypeScript } from './methods.js'

export function createMetaPolicy() {
  return {
    version: 1,
    confidence: META_PRIOR.confidence,
    margin: META_PRIOR.margin,
    fpCeiling: META_PRIOR.fpCeiling,
    riskBaseline: META_PRIOR.riskBaseline,
    ttlBase: { ...META_PRIOR.ttlBase },
    strictness: META_PRIOR.strictness,
    bounds: cloneJson(META_BOUNDS),
    errorTarget: 0.2,
    errorStats: {
      misPromote: { alpha: 1, beta: 9 },
      prematureRetire: { alpha: 1, beta: 9 },
      badRestore: { alpha: 1, beta: 9 },
      pendingMisPromote: 0,
      pendingPrematureRetire: 0,
      pendingBadRestore: 0,
      renewalsSinceAdjust: 0,
    },
    adjustments: 0,
    lastAdjustAt: null,
  }
}

export function emptyPolicyStats() {
  return {
    opportunities: 0, recurred: 0, delivered: 0, adopted: 0, unnecessary: 0,
    denied: 0, corrected: 0, falsePositives: 0, calls: 0, successes: 0, failures: 0, renewals: 0,
  }
}

/** Accurate name/label of the structural proxy accepted by ruling R-01 (M1). Not a measured cost comparison. */
export const METHOD_PROXY_BASIS = 'structural-visible-tool-rounds-proxy'
export const METHOD_PROXY_LABEL = '结构性轮次压缩代理（同队列试用前平均根工具调用数 → 1 次方法调用；非实测耗时/token 对比）'

/**
 * Pure Bayesian decision for a method trial, shared by the engine and tests (R-01 M1).
 * Algorithm unchanged from t2: promote when the success-rate posterior is better than baseline,
 * OR when the structural visible-tool-rounds proxy is large enough while success is not worse.
 */
export function methodEvidenceDecision({ successes, failures, baselineRate, baselineAvgSteps, margin, confidence }) {
  const s = Number.isFinite(successes) ? Math.max(0, successes) : 0
  const f = Number.isFinite(failures) ? Math.max(0, failures) : 0
  const posterior = betaSummary(s, f)
  const tail = betaTail(Math.min(0.99, baselineRate + margin), s + 1, f + 1)
  const worse = betaCdf(Math.max(0.01, baselineRate - margin), s + 1, f + 1)
  const notWorseTail = betaTail(Math.max(0.01, baselineRate - margin), s + 1, f + 1)
  // Structural proxy only: N visible root tool calls in pre-trial same-cohort episodes → 1 method call.
  const costSaving = baselineAvgSteps > 1 ? 1 - 1 / baselineAvgSteps : 0
  const costBetter = baselineAvgSteps > 1 && costSaving >= margin && notWorseTail >= confidence && s > 0
  const rateBetter = tail >= confidence && notWorseTail >= confidence && s > 0
  return {
    posterior, tail, worse, notWorseTail, costSaving: roundTo(costSaving, 4), costBetter, rateBetter,
    promote: rateBetter || costBetter, basis: METHOD_PROXY_BASIS, baselineAvgSteps,
  }
}

export function ttlForKey(meta, key) {
  const t = meta.ttlBase
  switch (key) {
    case 'restrictionTrial': return t.restrictionTrial
    case 'restrictionFormal': return t.restrictionFormal
    case 'methodTrial': return t.methodTrial
    case 'method': return t.method
    default: return t.remember
  }
}

function fitBody(header, body, maxChars) {
  const budget = Math.max(40, maxChars - header.length - 12)
  const chars = Array.from(body)
  if (chars.length <= budget) return body
  return `${chars.slice(0, budget - 1).join('')}…`
}

export function describePriorCondition(prior) {
  const names = (prior.toolNames ?? []).join('/') || '前置工具'
  const pats = (prior.argPatterns ?? []).map(p => `${p.path}${p.op === 'equals' ? '=' : '含'}${p.value}`).join('、')
  if (prior.self) return `重提 ${names} 时参数须满足 ${pats || '改正后的取值'}`
  return `先成功完成 ${names}${pats ? `（${pats}）` : ''}`
}

export function consequenceSummary(penalty) {
  const c = penalty.consequence ?? {}
  const parts = []
  const loss = (c.reworkMs ?? 0) + (c.timeLostMs ?? 0)
  if (loss > 0) parts.push(`耗时/返工约 ${formatDuration(loss)}`)
  if (c.redoCount > 0) parts.push(`重做 ${c.redoCount} 次`)
  if (c.retryCount > 0) parts.push(`重试 ${c.retryCount} 次`)
  if (parts.length === 0) parts.push('已确认同类问题')
  return `上次后果：${parts.join('、')}`
}

export function buildPenaltyReminderBody(penalty, kind) {
  const headerBudget = 28
  const trigger = (penalty.trigger?.toolNames ?? []).join('/')
  const priors = penalty.safeguard?.requiresPrior ?? []
  let body
  if (kind === 'restriction') {
    const priorText = priors.map(describePriorCondition).join('；') || '先满足已核验的前提'
    body = `【限制级】${penalty.title}。${consequenceSummary(penalty)}。调用${trigger ? ` ${trigger} ` : '相关工具'}前须先满足：${priorText}；未满足的本次调用会被打回并附原因，满足后重提即通过。`
  } else {
    const advice = priors.length > 0 ? `应先：${priors.map(describePriorCondition).join('；')}。` : '请先核对关键前提再动手。'
    body = `【添加记忆级】${penalty.title}。${consequenceSummary(penalty)}。${advice}`
  }
  return fitBody('【经验回执 NM-xxxxxxxx】', body, MAX_REMINDER_CHARS - headerBudget)
}

export function buildExperienceReminderBody(experience, policy) {
  const base = taskKindOfCohort(experience.cohortKey).split('|')[0]
  if (policy.kind === 'method' && policy.methodSpec) {
    const p = policy.methodSpec.params.map(x => `${x.name}: ${x.type}`).join(', ')
    return fitBody('【经验回执 NM-xxxxxxxx】', `同类任务可直接调用 ${policy.methodSpec.registeredToolName}(${p}) 执行已验证步骤；结果会如实计入方法评估。`, MAX_REMINDER_CHARS - 28)
  }
  const steps = (experience.stepPattern ?? []).map(s => s.tool).join(' → ')
  return fitBody('【经验回执 NM-xxxxxxxx】', `同类任务「${base}」重复成功的步骤：${steps}（已真实成功 ${experience.repetitionCount} 次）。可优先按此顺序执行。`, MAX_REMINDER_CHARS - 28)
}

export const governanceMethods = {
  // ---------- policy records & evolutions ----------
  _deactivatePolicy(policy, now, reason) {
    if (!policy || !policy.active) return
    policy.active = false
    policy.retiredAt = now
    policy.retiredReason = reason
  },

  _activePolicyOf(artifactId) {
    return this.state.policies.find(p => p.artifactId === artifactId && p.active) ?? null
  },

  _nextPolicyVersion(artifactId) {
    let max = 0
    for (const p of this.state.policies) if (p.artifactId === artifactId && p.version > max) max = p.version
    return max + 1
  },

  _createPenaltyPolicy(penalty, level, opts) {
    const now = opts.now
    for (const p of this.state.policies) {
      if (p.artifactId === penalty.id && p.active) this._deactivatePolicy(p, now, 'superseded')
    }
    const kind = opts.kind ?? (level === 'restrict' ? 'restriction' : 'reminder')
    const trial = opts.trial === true
    const ttlKey = kind === 'restriction' ? (trial ? 'restrictionTrial' : 'restrictionFormal') : 'remember'
    const ttl = ttlForKey(this.state.meta, ttlKey)
    const policy = {
      id: this._newId('pol'),
      artifactId: penalty.id,
      artifactKind: 'penalty',
      kind,
      version: this._nextPolicyVersion(penalty.id),
      levelAtCreation: level,
      cohortKey: penalty.cohortKey,
      textTemplate: buildPenaltyReminderBody(penalty, kind === 'restriction' ? 'restriction' : 'reminder'),
      matcher: kind === 'restriction' ? { trigger: cloneJson(penalty.trigger), requiresPrior: cloneJson(penalty.safeguard?.requiresPrior ?? []) } : undefined,
      active: true,
      trial,
      createdAt: now,
      expiresAt: now + ttl,
      renewedCount: 0,
      lastRenewedAt: null,
      retiredAt: null,
      retiredReason: null,
      renewedEpisodeIds: [],
      stats: emptyPolicyStats(),
    }
    this.state.policies.push(policy)
    penalty.policyId = policy.id
    penalty.level = level
    penalty.updatedAt = now
    if (kind === 'restriction') {
      penalty.trial = trial ? 'restrict-trial' : undefined
      if (trial) {
        penalty.trialStartedAt = now
        penalty.trialPolicyId = policy.id
      } else {
        penalty.formalAt = now
      }
    } else {
      penalty.trial = undefined
    }
    this._evolve({
      kind: opts.evolutionKind ?? 'extract',
      artifactId: penalty.id,
      from: opts.from ?? null,
      to: level,
      trial,
      reason: opts.reason ?? '',
      evidenceSeqs: opts.evidenceSeqs ?? [],
      metricsSnapshot: opts.metricsSnapshot ?? {},
      at: now,
    })
    return policy
  },

  _createExperiencePolicy(experience, level, opts) {
    const now = opts.now
    for (const p of this.state.policies) {
      if (p.artifactId === experience.id && p.active) this._deactivatePolicy(p, now, 'superseded')
    }
    const kind = opts.kind ?? 'reminder'
    const trial = opts.trial === true
    const ttlKey = kind === 'method' ? (trial ? 'methodTrial' : 'method') : 'remember'
    const ttl = ttlForKey(this.state.meta, ttlKey)
    const placeholderPolicy = { kind, methodSpec: opts.methodSpec }
    const policy = {
      id: this._newId('pol'),
      artifactId: experience.id,
      artifactKind: 'experience',
      kind,
      version: this._nextPolicyVersion(experience.id),
      levelAtCreation: level,
      cohortKey: experience.cohortKey,
      textTemplate: buildExperienceReminderBody(experience, placeholderPolicy),
      matcher: undefined,
      methodSpec: opts.methodSpec ? cloneJson(opts.methodSpec) : undefined,
      active: true,
      trial,
      createdAt: now,
      expiresAt: now + ttl,
      renewedCount: 0,
      lastRenewedAt: null,
      retiredAt: null,
      retiredReason: null,
      renewedEpisodeIds: [],
      stats: emptyPolicyStats(),
    }
    this.state.policies.push(policy)
    experience.policyId = policy.id
    experience.level = level
    experience.status = opts.status ?? (trial ? 'trial' : 'active')
    experience.updatedAt = now
    if (opts.methodSpec) experience.methodId = opts.methodSpec.id
    this._evolve({
      kind: opts.evolutionKind,
      artifactId: experience.id,
      from: opts.from ?? null,
      to: level,
      trial,
      reason: opts.reason ?? '',
      evidenceSeqs: opts.evidenceSeqs ?? [],
      metricsSnapshot: opts.metricsSnapshot ?? {},
      at: now,
    })
    return policy
  },

  restrictPolicy(penalty, level, opts) {
    if (level === 'restrict') {
      const wasTrial = penalty.trial === 'restrict-trial'
      if (wasTrial && opts.from === 'restrict' && opts.evolutionKind === 'promote') {
        // handled by _evaluateRestrictionPolicy; this branch is for restore safety
      }
      if (!wasTrial && (opts.trial === true || opts.evolutionKind === 'trial-start')) {
        penalty.promotion = { at: opts.now, fromPolicyId: penalty.policyId, trialPolicyId: null, trialEndsAt: opts.now + ttlForKey(this.state.meta, 'restrictionTrial'), outcome: 'pending' }
      }
    }
    return this._createPenaltyPolicy(penalty, level, opts)
  },

  restorePenalty(penalty, episode, now, pushbackTime) {
    const meta = this.state.meta
    const retiredAt = penalty.retiredAt
    const priorPolicy = this.state.policies.find(p => p.id === penalty.policyId)
    const retiredPolicy = priorPolicy?.retiredAt ? priorPolicy : this.state.policies.filter(p => p.artifactId === penalty.id && p.retiredAt).slice(-1)[0]
    if (retiredPolicy?.retiredAt && now - retiredPolicy.retiredAt <= 14 * DAY_MS) {
      meta.errorStats.prematureRetire.alpha += 1
      meta.errorStats.pendingPrematureRetire += 1
    }
    penalty.status = 'active'
    penalty.retiredAt = undefined
    penalty.restoredAt = now
    penalty.restoreCount = (penalty.restoreCount ?? 0) + 1
    const policy = this._createPenaltyPolicy(penalty, 'remember', {
      trial: true,
      kind: 'reminder',
      evolutionKind: 'restore',
      from: 'retired',
      to: 'remember',
      reason: `退役后同一任务队列再次确认同类惩罚（原退役于 ${retiredAt ?? '未知时间'}），恢复为添加记忆级试用，引用旧证据与新证据`,
      evidenceSeqs: this._penaltyEvidenceSeqs(penalty, episode.id),
      metricsSnapshot: { restoredFromRetiredAt: retiredAt ?? null, occurrenceCount: penalty.occurrenceCount, cohortKey: penalty.cohortKey },
      now,
    })
    policy.stats = { ...policy.stats }
    return policy
  },

  restoreExperience(experience, episode, now) {
    const meta = this.state.meta
    const lastRetired = this.state.policies.filter(p => p.artifactId === experience.id && p.retiredAt).slice(-1)[0]
    if (lastRetired && now - lastRetired.retiredAt <= 14 * DAY_MS) {
      meta.errorStats.prematureRetire.alpha += 1
      meta.errorStats.pendingPrematureRetire += 1
    }
    experience.restoredAt = now
    experience.restoreCount = (experience.restoreCount ?? 0) + 1
    return this._createExperiencePolicy(experience, 'prompt', {
      kind: 'reminder',
      trial: true,
      status: 'trial',
      evolutionKind: 'restore',
      from: 'retired',
      to: 'prompt',
      reason: `不收束后同一任务队列再次出现干净的成功重复（第 ${experience.repetitionCount} 次），恢复提示词级试用`,
      evidenceSeqs: experience.evidenceSeqs.slice(-8),
      metricsSnapshot: { repetitionCount: experience.repetitionCount, restoredAt: now },
      now,
    })
  },

  _penaltyEvidenceSeqs(penalty, episodeId) {
    const seqs = []
    for (const occ of penalty.occurrences ?? []) {
      if (!episodeId || occ.episodeId === episodeId) for (const s of occ.seqs ?? []) uniquePush(seqs, s)
    }
    return seqs.slice(-12)
  },

  renewPolicy(policy, now, reason, evidenceSeqs = []) {
    if (!policy || !policy.active) return false
    const meta = this.state.meta
    const key = policy.kind === 'method' ? (policy.trial ? 'methodTrial' : 'method')
      : policy.kind === 'restriction' ? (policy.trial ? 'restrictionTrial' : 'restrictionFormal') : 'remember'
    const base = ttlForKey(meta, key)
    const count = policy.renewedCount + 1
    const factor = Math.min(4, 1 + 0.25 * Math.min(count, 12))
    const extension = clamp(Math.round(base * factor), META_BOUNDS.ttlMinMs, META_BOUNDS.ttlMaxMs)
    policy.renewedCount = count
    policy.lastRenewedAt = now
    policy.expiresAt = now + extension
    meta.errorStats.renewalsSinceAdjust += 1
    this._evolve({
      kind: 'renew',
      artifactId: policy.artifactId,
      from: policy.kind,
      to: policy.kind,
      reason: `${reason}（有效使用触发第 ${count} 次续期，新到期时间延长 ${Math.round(extension / 60000)} 分钟）`,
      evidenceSeqs,
      metricsSnapshot: { policyId: policy.id, version: policy.version, expiresAt: policy.expiresAt, renewedCount: count, ttlBaseMs: base },
      at: now,
    })
    return true
  },

  /** Renew at most once per episode per policy for a real effective use. */
  _renewOnceForEpisode(policy, episode, now, reason, evidenceSeqs = []) {
    if (!policy || !policy.active) return false
    policy.renewedEpisodeIds = policy.renewedEpisodeIds ?? []
    if (policy.renewedEpisodeIds.includes(episode.id)) return false
    if (policy.trial && policy.renewedCount >= 1) return false
    policy.renewedEpisodeIds.push(episode.id)
    return this.renewPolicy(policy, now, reason, evidenceSeqs)
  },

  // ---------- statistics helpers ----------
  _denialsOfPolicy(policy) {
    // Nested denials only happen inside a method body and are accounted to method failure, not to the rule's false-positive/correction stats.
    return this.state.attempts.filter(a => a.nested !== true && a.decision?.kind === 'deny' && a.decision?.policyId === policy.id)
  },

  _deliveriesOfPolicy(policy) {
    return this.state.deliveries.filter(d => d.policyId === policy.id)
  },

  _penaltyOpportunityStats(penalty, policy) {
    const episodes = this.state.episodes
      // Correction turns (pushback continuations) are rework of the previous original turn, not
      // independent risk opportunities: recurrence is attributed to the original episode, so
      // counting both would double count and create artificial alternating trends.
      .filter(ep => ep.status !== 'open' && ep.cohortKey === penalty.cohortKey && ep.startedAt >= policy.createdAt && ep.work?.inheritCohort !== true)
      .sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt))
    const triggerNames = new Set(penalty.trigger?.toolNames ?? [])
    const riskEpisodes = []
    const series = []
    const recurredSeqs = []
    const deliveries = this._deliveriesOfPolicy(policy)
    for (const ep of episodes) {
      const calls = ep.work?.rootCalls ?? []
      const riskCalls = triggerNames.size === 0 ? calls : calls.filter(c => triggerNames.has(c.tool))
      if (riskCalls.length === 0) continue
      // RV-01: only opportunities where this policy's reminder was really admitted to the
      // model BEFORE the first risk-triggering call are exposed evidence. Unexposed episodes
      // are not counted in the denominator or numerator of escalation/demotion statistics.
      const riskCall = riskCalls[0]
      const delivery = deliveries.find(d => d.episodeId === ep.id && typeof d.deliveredSeq === 'number')
      if (!delivery) continue
      if (Number.isFinite(riskCall.seq) && !(delivery.deliveredSeq < riskCall.seq)) continue
      // Recurrence is attributed to the episode where the risky action happened (for a pushback
      // raised in the next correction turn: the rejected-delivery episode), and only when the
      // penalty was confirmed under this policy version.
      const occ = (penalty.occurrences ?? []).filter(o => (o.attributedEpisodeId ?? o.episodeId) === ep.id && o.at >= policy.createdAt)
      const recurred = occ.length > 0
      riskEpisodes.push(ep.id)
      series.push(recurred ? 1 : 0)
      if (recurred) for (const o of occ) for (const s of o.seqs ?? []) uniquePush(recurredSeqs, s)
    }
    const n = series.length
    const recurred = series.reduce((a, b) => a + b, 0)
    const posterior = betaSummary(recurred, n)
    const mid = Math.floor(n / 2)
    const mean = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0
    const trend = n >= 2 ? mean(series.slice(mid)) - mean(series.slice(0, mid)) : 0
    const losses = []
    for (const occ of penalty.occurrences ?? []) {
      // Strictly after policy creation: the initial occurrence is confirmed in the same
      // millisecond the policy is created and is not a post-reminder loss.
      if (!(occ.at > policy.createdAt)) continue
      losses.push((occ.consequence?.reworkMs ?? 0) + (occ.consequence?.timeLostMs ?? 0))
    }
    return { n, recurred, series, trend, posterior, riskEpisodes, recurredSeqs, medianLossMs: median(losses) }
  },

  _statsForPolicy(policy, penalty, experience) {
    const stats = emptyPolicyStats()
    const deliveries = this._deliveriesOfPolicy(policy)
    stats.delivered = deliveries.filter(d => typeof d.deliveredSeq === 'number').length
    stats.adopted = deliveries.filter(d => d.status === 'adopted').length
    stats.unnecessary = deliveries.filter(d => d.status === 'unnecessary').length
    stats.renewals = policy.renewedCount
    if (penalty) {
      const op = this._penaltyOpportunityStats(penalty, policy)
      stats.opportunities = op.n
      stats.recurred = op.recurred
      stats.trend = roundTo(op.trend, 4)
      stats.posterior = { mean: roundTo(op.posterior.value, 4), lo: roundTo(op.posterior.lo, 4), hi: roundTo(op.posterior.hi, 4), n: op.n }
      stats.medianLossMs = op.medianLossMs
    } else if (experience) {
      const occ = (experience.occurrences ?? []).filter(o => o.at >= policy.createdAt)
      stats.opportunities = occ.length
    }
    const dens = this._denialsOfPolicy(policy)
    if (dens.length > 0) {
      // Safety statistics are counted by ACTUAL exposure: every real denial of this policy,
      // including same-taskBase episodes in other scale/feature cohorts. denialsByCohort keeps
      // the exposed episode's own cohortKey for audit/evidence lookup.
      stats.denied = dens.length
      let corrected = 0
      let fp = 0
      const denialsByCohort = {}
      for (const d of dens) {
        const outcome = this.denialOutcomeForAttempt(d)
        const cohortKey = outcome.cohortKey ?? 'unknown'
        const bucket = denialsByCohort[cohortKey] ?? (denialsByCohort[cohortKey] = {
          cohortKey, denied: 0, corrected: 0, falsePositives: 0, episodeIds: [], attemptIds: [], reasons: [],
        })
        bucket.denied += 1
        if (outcome.episodeId && !bucket.episodeIds.includes(outcome.episodeId)) bucket.episodeIds.push(outcome.episodeId)
        if (d.id && !bucket.attemptIds.includes(d.id)) bucket.attemptIds.push(d.id)
        if (outcome.corrected) { corrected += 1; bucket.corrected += 1 }
        if (outcome.falsePositive) {
          fp += 1
          bucket.falsePositives += 1
          if (outcome.fpReason && !bucket.reasons.includes(outcome.fpReason)) bucket.reasons.push(outcome.fpReason)
        }
      }
      stats.corrected = corrected
      stats.falsePositives = fp
      stats.denialsByCohort = denialsByCohort
    }
    if (policy.kind === 'method' && policy.methodSpec) {
      const calls = this._methodCalls(policy)
      stats.calls = calls.length
      stats.successes = calls.filter(a => a.isError === false).length
      stats.failures = calls.filter(a => a.isError === true).length
    } else if (experience && policy.kind === 'reminder') {
      stats.opportunities = deliveries.filter(d => typeof d.deliveredSeq === 'number' && d.opportunity === true).length
      stats.adopted = deliveries.filter(d => d.status === 'adopted').length
    }
    policy.stats = stats
    return stats
  },

  _methodCalls(policy) {
    if (!policy?.methodSpec) return []
    return this.state.attempts.filter(a =>
      a.ownTool === true && a.toolName === policy.methodSpec.registeredToolName &&
      typeof a.isError === 'boolean' && Number.isFinite(a.startedAt) && a.startedAt >= policy.createdAt)
  },

  // ---------- penalty evaluation ----------
  _evaluatePenalties(now) {
    const meta = this.state.meta
    for (const penalty of this.state.penalties) {
      if (penalty.status !== 'active') continue
      const policy = this._activePolicyOf(penalty.id)
      if (!policy) continue
      if (policy.expiresAt <= now) continue // TTL handled by expiry pass
      const stats = this._statsForPolicy(policy, penalty, null)
      if (policy.kind === 'reminder') {
        if (penalty.level !== 'remember') continue
        if (!penalty.safeguard || !(penalty.safeguard.requiresPrior ?? []).length) continue
        const op = this._penaltyOpportunityStats(penalty, policy)
        if (op.n < 2) continue
        const threshold = clamp(meta.riskBaseline + meta.margin, 0.01, 0.99)
        const tail = betaTail(threshold, op.recurred + 1, op.n - op.recurred + 1)
        if (tail < meta.confidence) continue
        if (op.trend < -0.05) continue
        const deliveries = this._deliveriesOfPolicy(policy)
        const estimatedTokens = deliveries.reduce((sum, d) => sum + Math.ceil(String(d.text ?? '').length / 4), 0)
        const dens = this._denialsOfPolicy(policy)
        let extraMs = 0
        for (const d of dens) {
          const o = this.denialOutcomeForAttempt(d)
          if (o.correctedAt !== undefined) extraMs += Math.max(0, o.correctedAt - (d.startedAt ?? 0))
        }
        const costMs = estimatedTokens * 20 + extraMs
        if (!(op.medianLossMs > costMs)) continue
        const evidenceSeqs = op.recurredSeqs.slice(-12)
        const oldPolicyId = policy.id
        this.restrictPolicy(penalty, 'restrict', {
          trial: true,
          kind: 'restriction',
          evolutionKind: 'trial-start',
          from: 'remember',
          reason: `同队列同规模 ${op.n} 个有风险机会回合中再犯 ${op.recurred} 次；再犯率后验 P(rate>${roundTo(threshold, 3)})=${roundTo(tail, 4)} ≥ 置信要求 ${roundTo(meta.confidence, 3)}，时间窗趋势 ${roundTo(op.trend, 3)} 未下降；后果中位数 ${Math.round(op.medianLossMs)}ms 高于处理成本代理 ${Math.round(costMs)}ms；且存在可核验前提，进入限制级试用`,
          evidenceSeqs,
          metricsSnapshot: { opportunities: op.n, recurred: op.recurred, posterior: { mean: roundTo(op.posterior.value, 4), lo: roundTo(op.posterior.lo, 4), hi: roundTo(op.posterior.hi, 4) }, tail: roundTo(tail, 4), trend: roundTo(op.trend, 4), medianLossMs: op.medianLossMs, costMs, fromPolicyId: oldPolicyId, cohortKey: penalty.cohortKey, exposureRule: 'delivered-before-risk', opportunityEpisodes: op.riskEpisodes },
          now,
        })
        penalty.promotion = { ...(penalty.promotion ?? {}), at: now, fromPolicyId: oldPolicyId, trialPolicyId: penalty.policyId, trialEndsAt: now + ttlForKey(meta, 'restrictionTrial'), outcome: 'pending' }
        const newPolicy = this._activePolicyOf(penalty.id)
        if (newPolicy) this._statsForPolicy(newPolicy, penalty, null)
      } else if (policy.kind === 'restriction') {
        this._evaluateRestrictionPolicy(policy, penalty, stats, now)
      }
    }
  },

  denialOutcomeForAttempt(attempt) {
    // Deferred import avoids a cycle in module initialization order.
    return this._metrics.denialOutcome(this.state, attempt)
  },

  _evaluateRestrictionPolicy(policy, penalty, stats, now) {
    const meta = this.state.meta
    const d = stats.denied ?? 0
    const c = stats.corrected ?? 0
    const f = stats.falsePositives ?? 0
    if (d < 2) return
    const fpTail = betaTail(meta.fpCeiling, f + 1, d - f + 1)
    const lowCorr = betaCdf(0.5 - meta.margin, c + 1, d - c + 1)
    const denialsByCohort = stats.denialsByCohort ?? {}
    if (fpTail >= meta.confidence) {
      this._demoteRestriction(policy, penalty, now, `限制试用/生效期内 ${d} 次打回中误报代理 ${f} 次；误报率后验 P(fp>${roundTo(meta.fpCeiling, 3)})=${roundTo(fpTail, 4)} ≥ 置信要求 ${roundTo(meta.confidence, 3)}，自动降回添加记忆级提醒`, { denied: d, corrected: c, falsePositives: f, fpTail: roundTo(fpTail, 4), denialsByCohort })
      return
    }
    if (lowCorr >= meta.confidence) {
      this._demoteRestriction(policy, penalty, now, `限制期 ${d} 次打回中仅 ${c} 次纠正；纠正率后验 P(rate<${roundTo(0.5 - meta.margin, 3)})=${roundTo(lowCorr, 4)} ≥ 置信要求 ${roundTo(meta.confidence, 3)}，额外轮次成本高于收益，自动降回添加记忆级提醒`, { denied: d, corrected: c, falsePositives: f, lowCorr: roundTo(lowCorr, 4), denialsByCohort })
      return
    }
    if (policy.trial) {
      const good = betaTail(0.5 + meta.margin, c + 1, d - c + 1)
      if (good >= meta.confidence && fpTail < meta.confidence) {
        const evidenceSeqs = []
        for (const deny of this._denialsOfPolicy(policy)) for (const s of deny.denySeqs ?? []) uniquePush(evidenceSeqs, s)
        const newPolicy = this.restrictPolicy(penalty, 'restrict', {
          trial: false,
          kind: 'restriction',
          evolutionKind: 'promote',
          from: 'restrict',
          to: 'restrict',
          reason: `限制试用期 ${d} 次打回中 ${c} 次被模型纠正后通过；纠正率后验 P(rate>${roundTo(0.5 + meta.margin, 3)})=${roundTo(good, 4)} ≥ 置信要求 ${roundTo(meta.confidence, 3)}，误报后验未超容忍上限，转为正式限制并延长 TTL`,
          evidenceSeqs: evidenceSeqs.slice(-12),
          metricsSnapshot: { denied: d, corrected: c, falsePositives: f, good: roundTo(good, 4), fpTail: roundTo(fpTail, 4), denialsByCohort },
          now,
        })
        if (penalty.promotion) {
          penalty.promotion.outcome = 'confirmed'
          penalty.promotion.confirmedAt = now
        }
        meta.errorStats.misPromote.beta += 1
        this._statsForPolicy(newPolicy, penalty, null)
      }
    }
  },

  _demoteRestriction(policy, penalty, now, reason, metricsSnapshot = {}) {
    const meta = this.state.meta
    const wasTrial = policy.trial === true
    const evidenceSeqs = []
    for (const deny of this._denialsOfPolicy(policy)) for (const s of deny.denySeqs ?? []) uniquePush(evidenceSeqs, s)
    this._createPenaltyPolicy(penalty, 'remember', {
      trial: false,
      kind: 'reminder',
      evolutionKind: 'demote',
      from: 'restrict',
      to: 'remember',
      reason,
      evidenceSeqs: evidenceSeqs.slice(-12),
      metricsSnapshot: { ...metricsSnapshot, wasTrial, cohortKey: penalty.cohortKey },
      now,
    })
    if (wasTrial) {
      if (penalty.promotion) {
        penalty.promotion.outcome = 'mis-promoted'
        penalty.promotion.demotedAt = now
      }
      meta.errorStats.misPromote.alpha += 1
      meta.errorStats.pendingMisPromote += 1
    }
  },

  _retireRememberPenalty(policy, penalty, now, reason, kind = 'retire', extra = {}) {
    const evidenceSeqs = this._penaltyEvidenceSeqs(penalty).slice(-12)
    this._deactivatePolicy(policy, now, 'ttl-expired')
    penalty.status = 'retired'
    penalty.level = 'remember'
    penalty.trial = undefined
    penalty.retiredAt = now
    penalty.updatedAt = now
    this._evolve({ kind, artifactId: penalty.id, from: 'remember', to: 'retired', reason, evidenceSeqs, metricsSnapshot: { expiresAt: policy.expiresAt, renewedCount: policy.renewedCount, cohortKey: penalty.cohortKey, ...extra }, at: now })
  },

  // ---------- experience evaluation ----------
  maybeStartMethodTrial(experience, now) {
    if (!experience || experience.status === 'retired') return null
    if (experience.level !== 'prompt') return null
    const policy = this._activePolicyOf(experience.id)
    if (!policy || policy.kind !== 'reminder') return null
    if ((experience.repetitionCount ?? 0) < 2) return null
    const deliveries = this._deliveriesOfPolicy(policy)
    const adopted = deliveries.filter(d => d.status === 'adopted').length
    const opportunities = deliveries.filter(d => typeof d.deliveredSeq === 'number' && d.opportunity === true).length
    // Default is the prompt-level trial reminder; only a pattern that kept repeating after the
    // reminder existed (or was observably adopted) is tried as a parameterized method.
    const repeatedAfterReminder = (experience.occurrences ?? []).some(o => o.at > policy.createdAt) || adopted > 0
    if (!repeatedAfterReminder) return null
    if (adopted === 0 && opportunities > 0 && opportunities >= 2) return null // reminders were ignored: do not escalate
    const version = this.state.policies.filter(p => p.artifactId === experience.id && p.kind === 'method').length + 1
    const candidate = buildMethodCandidate(experience, version)
    if (!candidate.ok) {
      experience.lastMethodCandidate = { ok: false, reason: candidate.reason, checkedAt: now }
      return null
    }
    const spec = candidate.spec
    generateTypeScript(spec) // fills spec.tsHash from the real generated source
    experience.lastMethodCandidate = { ok: true, checkedAt: now, registeredToolName: spec.registeredToolName }
    const methodPolicy = this._createExperiencePolicy(experience, 'method', {
      kind: 'method',
      trial: true,
      status: 'trial',
      methodSpec: spec,
      evolutionKind: 'method-generated',
      from: 'prompt',
      to: 'method',
      reason: `步骤结构在 ${experience.repetitionCount} 次真实干净出现中完全一致，提取到 ${spec.params.length} 个带类型参数（${spec.params.map(p => `${p.name}:${p.type}`).join(', ')}），生成真实 TS 方法 ${spec.tsFile} 并注册 ${spec.registeredToolName}，进入方法试用`,
      evidenceSeqs: experience.evidenceSeqs.slice(-12),
      metricsSnapshot: { repetitionCount: experience.repetitionCount, params: spec.params.map(p => ({ name: p.name, type: p.type, argPath: p.argPath })), tsFile: spec.tsFile, tsHash: spec.tsHash, registeredToolName: spec.registeredToolName, cohortKey: experience.cohortKey },
      now,
    })
    this._statsForPolicy(methodPolicy, null, experience)
    return methodPolicy
  },

  _methodBaseline(experience, policy) {
    const completed = this.state.episodes.filter(ep => ep.status === 'completed' && ep.cohortKey === experience.cohortKey && (ep.endedAt ?? ep.startedAt) <= policy.createdAt)
    const clean = completed.filter(ep => ep.work?.metrics?.firstPassClean === true)
    const summary = betaSummary(clean.length, completed.length)
    const steps = completed.map(ep => ep.work?.rootCalls?.length ?? 0).filter(n => n > 0)
    const avgSteps = steps.length > 0 ? steps.reduce((a, b) => a + b, 0) / steps.length : 0
    return { n: completed.length, clean: clean.length, rate: summary.value, lo: summary.lo, hi: summary.hi, avgSteps: roundTo(avgSteps, 4) }
  },

  _evaluateMethodPolicy(policy, experience, now) {
    const meta = this.state.meta
    const calls = this._methodCalls(policy)
    const s = calls.filter(a => a.isError === false).length
    const f = calls.length - s
    const baseline = this._methodBaseline(experience, policy)
    // R-01 (M1): `costBetter` is a structural visible-tool-rounds proxy (N root calls → 1 method
    // call), never a measured time/token saving. The decision algorithm itself is unchanged.
    const decision = methodEvidenceDecision({
      successes: s, failures: f, baselineRate: baseline.rate, baselineAvgSteps: baseline.avgSteps,
      margin: meta.margin, confidence: meta.confidence,
    })
    const { posterior, tail, worse, notWorseTail, costSaving, costBetter, rateBetter } = decision
    const stats = this._statsForPolicy(policy, null, experience)
    stats.baseline = { rate: roundTo(baseline.rate, 4), n: baseline.n, clean: baseline.clean, avgSteps: baseline.avgSteps }
    stats.pBetter = roundTo(tail, 4)
    stats.pWorse = roundTo(worse, 4)
    stats.costSaving = roundTo(costSaving, 4)
    stats.baselineAvgSteps = baseline.avgSteps
    stats.methodBasis = METHOD_PROXY_BASIS
    stats.pNotWorse = roundTo(notWorseTail, 4)
    stats.methodPosterior = { mean: roundTo(posterior.value, 4), lo: roundTo(posterior.lo, 4), hi: roundTo(posterior.hi, 4) }
    const evidenceSeqs = []
    for (const a of calls) for (const seq of a.toolSeqs ?? []) uniquePush(evidenceSeqs, seq)
    if (calls.length < 2) return
    const snapshot = {
      calls: calls.length, successes: s, failures: f, baseline: roundTo(baseline.rate, 4), baselineN: baseline.n,
      baselineAvgSteps: baseline.avgSteps, costSaving: roundTo(costSaving, 4), basis: METHOD_PROXY_BASIS,
      proxyName: METHOD_PROXY_LABEL,
      pBetter: roundTo(tail, 4), pWorse: roundTo(worse, 4), pNotWorse: roundTo(notWorseTail, 4), cohortKey: experience.cohortKey,
    }
    if (policy.trial) {
      if (worse >= meta.confidence && s === 0) {
        this._retireExperience(experience, 'uncollected', now, 'method-retired', `方法试用中 ${calls.length} 次真实调用全部失败；失败率后验 P(rate<基线-余量)=${roundTo(worse, 4)} ≥ 置信要求，判定方法无用，不收束并注销工具`, evidenceSeqs.slice(-12), snapshot)
        return
      }
      if (rateBetter || costBetter) {
        const why = rateBetter
          ? `成功率后验 P(rate>同队列基线${roundTo(baseline.rate, 3)}+余量)=${roundTo(tail, 4)} ≥ 置信要求 ${roundTo(meta.confidence, 3)}`
          : `结构性轮次压缩代理：同队列试用前平均 ${baseline.avgSteps} 个根工具调用 → 1 次方法调用（代理值 ${roundTo(costSaving * 100, 1)}% ≥ 余量；非实测耗时/token 对比），且成功率后验 P(rate>基线-余量)=${roundTo(notWorseTail, 4)} ≥ 置信要求 ${roundTo(meta.confidence, 3)}`
        const newPolicy = this._createExperiencePolicy(experience, 'method', {
          kind: 'method', trial: false, status: 'active', methodSpec: policy.methodSpec,
          evolutionKind: 'promote', from: 'method', to: 'method',
          reason: `方法试用中 ${calls.length} 次真实调用成功 ${s} 次；${why}，失败率后验未显著高于基线，转为正式带参 TS 方法`,
          evidenceSeqs: evidenceSeqs.slice(-12), metricsSnapshot: snapshot, now,
        })
        this._statsForPolicy(newPolicy, null, experience)
      }
    } else if (worse >= meta.confidence && s === 0) {
      this._retireExperience(experience, 'uncollected', now, 'method-retired', `正式方法 ${calls.length} 次真实调用全部失败；失败率后验 P(rate<基线-余量)=${roundTo(worse, 4)} ≥ 置信要求，降为不收束并注销工具`, evidenceSeqs.slice(-12), snapshot)
    }
  },

  _retireExperience(experience, toLevel, now, kind, reason, evidenceSeqs, metricsSnapshot) {
    const fromLevel = experience.level
    for (const p of this.state.policies) {
      if (p.artifactId === experience.id && p.active) this._deactivatePolicy(p, now, kind)
    }
    const methodPolicy = this.state.policies.filter(p => p.artifactId === experience.id && p.kind === 'method').slice(-1)[0]
    if (methodPolicy?.methodSpec) experience.lastMethodSpec = methodPolicy.methodSpec
    experience.level = toLevel
    experience.status = 'retired'
    experience.retiredAt = now
    experience.policyId = null
    experience.updatedAt = now
    this._evolve({ kind, artifactId: experience.id, from: fromLevel, to: toLevel, reason, evidenceSeqs, metricsSnapshot: { ...metricsSnapshot, retiredAt: now, cohortKey: experience.cohortKey }, at: now })
  },

  _demoteMethodToPrompt(experience, policy, now, reason, metricsSnapshot) {
    experience.lastMethodSpec = policy.methodSpec
    const evidenceSeqs = experience.evidenceSeqs.slice(-12)
    const newPolicy = this._createExperiencePolicy(experience, 'prompt', {
      kind: 'reminder', trial: true, status: 'trial',
      evolutionKind: 'demote', from: 'method', to: 'prompt', reason, evidenceSeqs,
      metricsSnapshot: { ...metricsSnapshot, methodToolName: policy.methodSpec?.registeredToolName, methodVersion: policy.methodSpec?.version, cohortKey: experience.cohortKey }, now,
    })
    this._statsForPolicy(newPolicy, null, experience)
    return newPolicy
  },

  _evaluateExperiences(now) {
    const meta = this.state.meta
    for (const experience of this.state.experiences) {
      if (experience.status === 'retired') continue
      const policy = this._activePolicyOf(experience.id)
      if (!policy) continue
      if (policy.expiresAt <= now) continue
      const stats = this._statsForPolicy(policy, null, experience)
      if (policy.kind === 'method') {
        this._evaluateMethodPolicy(policy, experience, now)
        continue
      }
      const delivered = stats.delivered ?? 0
      const opportunity = stats.opportunities ?? 0
      const adopted = stats.adopted ?? 0
      if (experience.level === 'prompt' && opportunity >= 2) {
        const low = betaCdf(0.5 - meta.margin, adopted + 1, opportunity - adopted + 1)
        if (low >= meta.confidence) {
          this._retireExperience(experience, 'uncollected', now, 'retire', `提示词级试用期 ${opportunity} 个机会回合中仅 ${adopted} 次可观测采纳；采纳率后验 P(rate<${roundTo(0.5 - meta.margin, 3)})=${roundTo(low, 4)} ≥ 置信要求，提醒无效，不收束并退役提醒`, stats.recurredSeqs ?? [], { opportunity, adopted, delivered, low: roundTo(low, 4) })
          continue
        }
      }
      if (experience.status === 'trial' && opportunity >= 2) {
        const good = betaTail(0.5 + meta.margin, adopted + 1, opportunity - adopted + 1)
        if (good >= meta.confidence) {
          const newPolicy = this._createExperiencePolicy(experience, 'prompt', {
            kind: 'reminder', trial: false, status: 'active',
            evolutionKind: 'promote', from: 'prompt', to: 'prompt',
            reason: `提示词级提醒在 ${opportunity} 个机会回合中被采纳 ${adopted} 次；采纳率后验 P(rate>${roundTo(0.5 + meta.margin, 3)})=${roundTo(good, 4)} ≥ 置信要求，提示词级转为正式`,
            evidenceSeqs: experience.evidenceSeqs.slice(-12), metricsSnapshot: { opportunity, adopted, good: roundTo(good, 4), cohortKey: experience.cohortKey }, now,
          })
          this._statsForPolicy(newPolicy, null, experience)
          continue
        }
      }
      this.maybeStartMethodTrial(experience, now)
    }
  },

  // ---------- TTL / expiry ----------
  _handleExpiredPolicies(now) {
    const meta = this.state.meta
    for (const policy of this.state.policies) {
      if (!policy.active || policy.expiresAt > now) continue
      if (policy.artifactKind === 'penalty') {
        const penalty = this.state.penalties.find(p => p.id === policy.artifactId)
        if (!penalty || penalty.status !== 'active') { this._deactivatePolicy(policy, now, 'artifact-inactive'); continue }
        const stats = this._statsForPolicy(policy, penalty, null)
        if (policy.kind === 'restriction') {
          if (policy.trial) {
            this._demoteRestriction(policy, penalty, now, `限制级试用 TTL 到期（${new Date(policy.expiresAt).toISOString()}）且未续期，自动降回添加记忆级提醒`, { denied: stats.denied ?? 0, corrected: stats.corrected ?? 0, falsePositives: stats.falsePositives ?? 0, expired: true })
          } else {
            this._createPenaltyPolicy(penalty, 'remember', {
              trial: false, kind: 'reminder', evolutionKind: 'demote', from: 'restrict', to: 'remember',
              reason: `正式限制 TTL 到期且无有效使用续期，降回添加记忆级提醒（保留提醒，不删除证据）`,
              evidenceSeqs: this._penaltyEvidenceSeqs(penalty).slice(-12),
              metricsSnapshot: { denied: stats.denied ?? 0, corrected: stats.corrected ?? 0, falsePositives: stats.falsePositives ?? 0, expired: true, expiresAt: policy.expiresAt },
              now,
            })
          }
          continue
        }
        // reminder (remember level)
        const op = this._penaltyOpportunityStats(penalty, policy)
        const deliveries = this._deliveriesOfPolicy(policy)
        const adopted = deliveries.filter(d => d.status === 'adopted').length
        if (op.recurred > 0 || adopted > 0) {
          this.renewPolicy(policy, now, op.recurred > 0 ? 'TTL 到期但窗口内仍有同签名再犯证据，暂不淘汰' : 'TTL 到期但存在被采纳的有效使用', [...op.recurredSeqs.slice(-8), ...deliveries.filter(d => d.status === 'adopted').map(d => d.deliveredSeq)])
          continue
        }
        this._retireRememberPenalty(policy, penalty, now, `添加记忆级 TTL 到期；观察窗内 ${op.n} 个机会回合无同签名再犯且无被采纳的有效使用，判定提醒为噪声，自动淘汰；原始证据永久保留`, 'retire', { opportunities: op.n, recurred: op.recurred, adopted, deliveries: deliveries.length })
        if (penalty.restoredAt) {
          meta.errorStats.badRestore.alpha += 1
          meta.errorStats.pendingBadRestore += 1
        }
        continue
      }
      // experience policies
      const experience = this.state.experiences.find(e => e.id === policy.artifactId)
      if (!experience || experience.status === 'retired') { this._deactivatePolicy(policy, now, 'artifact-inactive'); continue }
      const stats = this._statsForPolicy(policy, null, experience)
      if (policy.kind === 'method') {
        const calls = this._methodCalls(policy)
        const s = calls.filter(a => a.isError === false).length
        const f = calls.length - s
        if (calls.length === 0) {
          if (policy.trial) {
            this._demoteMethodToPrompt(experience, policy, now, `方法试用 TTL 到期且零调用；未证明优于提示词级提醒，退回提示词级继续试用`, { calls: 0, expired: true, expiresAt: policy.expiresAt })
          } else {
            this._retireExperience(experience, 'uncollected', now, 'method-retired', `正式方法 TTL 到期且零调用；长期无采纳，不收束并注销方法工具（保留 TS 旧版本与证据）`, experience.evidenceSeqs.slice(-12), { calls: 0, expired: true, expiresAt: policy.expiresAt })
          }
          continue
        }
        const baseline = this._methodBaseline(experience, policy)
        const worse = betaCdf(Math.max(0.01, baseline.rate - meta.margin), s + 1, f + 1)
        if (worse >= meta.confidence || (calls.length >= 2 && s === 0)) {
          this._retireExperience(experience, 'uncollected', now, 'method-retired', `方法 TTL 到期且 ${calls.length} 次真实调用仅成功 ${s} 次；失败率后验 P(rate<基线-余量)=${roundTo(worse, 4)}，降为不收束并注销工具`, experience.evidenceSeqs.slice(-12), { calls: calls.length, successes: s, failures: f, worse: roundTo(worse, 4), expired: true })
        } else {
          this._demoteMethodToPrompt(experience, policy, now, `方法 TTL 到期且无有效使用续期（${calls.length} 次调用成功 ${s} 次，未达转正置信）；降回提示词级试用`, { calls: calls.length, successes: s, failures: f, expired: true, expiresAt: policy.expiresAt })
        }
        continue
      }
      // prompt reminder policy
      const adopted = stats.adopted ?? 0
      const opportunity = stats.opportunities ?? 0
      if (adopted > 0) {
        this.renewPolicy(policy, now, '提示词级提醒 TTL 到期但存在被采纳的有效使用', experience.evidenceSeqs.slice(-8))
        continue
      }
      this._retireExperience(experience, 'uncollected', now, 'retire', `提示词级提醒 TTL 到期；${opportunity} 个机会回合中无可观测采纳且无新成功证据，不收束并退役提醒（原始记录与历史保留）`, experience.evidenceSeqs.slice(-12), { opportunity, adopted, expired: true, expiresAt: policy.expiresAt })
      if (experience.restoredAt) {
        meta.errorStats.badRestore.alpha += 1
        meta.errorStats.pendingBadRestore += 1
      }
    }
  },

  // ---------- meta policy learning (bounded, logged) ----------
  _evaluateMeta(now) {
    const meta = this.state.meta
    const es = meta.errorStats
    const target = meta.errorTarget
    if (es.pendingMisPromote > 0) {
      const tail = betaTail(target, es.misPromote.alpha, es.misPromote.beta)
      if (tail >= 0.7) { this._adjustMeta(now, 'tighten', `升级后试用期内被降回（误升）累计 ${es.misPromote.alpha - 1} 次，其余 ${es.misPromote.beta - 9} 次转正成功；错误率后验 P(rate>${target})=${roundTo(tail, 4)} ≥ 0.7，自动收紧：提高置信/余量、缩短限制试用 TTL`, { misPromote: cloneJson(es.misPromote), tail: roundTo(tail, 4) }); es.pendingMisPromote = 0; es.renewalsSinceAdjust = 0; return }
    }
    if (es.pendingPrematureRetire > 0) {
      const tail = betaTail(target, es.prematureRetire.alpha, es.prematureRetire.beta)
      if (tail >= 0.7) { this._adjustMeta(now, 'loosen', `淘汰后短窗内再次出现同类证据并恢复累计 ${es.prematureRetire.alpha - 1} 次（过早淘汰）；错误率后验 P(rate>${target})=${roundTo(tail, 4)} ≥ 0.7，自动放宽：降低置信/余量、延长记忆 TTL`, { prematureRetire: cloneJson(es.prematureRetire), tail: roundTo(tail, 4) }); es.pendingPrematureRetire = 0; es.renewalsSinceAdjust = 0; return }
    }
    if (es.pendingBadRestore > 0) {
      const tail = betaTail(target, es.badRestore.alpha, es.badRestore.beta)
      if (tail >= 0.7) { this._adjustMeta(now, 'tighten', `恢复试用后再次无效累计 ${es.badRestore.alpha - 1} 次；错误率后验 P(rate>${target})=${roundTo(tail, 4)} ≥ 0.7，自动收紧恢复后的试用门槛`, { badRestore: cloneJson(es.badRestore), tail: roundTo(tail, 4) }); es.pendingBadRestore = 0; es.renewalsSinceAdjust = 0; return }
    }
    if (es.renewalsSinceAdjust >= 2) {
      this._adjustMeta(now, 'extend', `近期有效使用续期 ${es.renewalsSinceAdjust} 次且无误升证据，允许在界限内延长正式 TTL 先验`, { renewals: es.renewalsSinceAdjust })
      es.renewalsSinceAdjust = 0
    }
  },

  _adjustMeta(now, mode, reason, observation) {
    const meta = this.state.meta
    const before = cloneJson(meta)
    const b = META_BOUNDS
    if (mode === 'tighten') {
      meta.strictness = roundTo(clamp(meta.strictness * 1.08, b.strictness[0], b.strictness[1]), 4)
      meta.confidence = roundTo(clamp(meta.confidence + 0.02, b.confidence[0], b.confidence[1]), 4)
      meta.margin = roundTo(clamp(meta.margin + 0.01, b.margin[0], b.margin[1]), 4)
      meta.riskBaseline = roundTo(clamp(meta.riskBaseline + 0.01, b.riskBaseline[0], b.riskBaseline[1]), 4)
      meta.ttlBase.restrictionTrial = Math.round(clamp(meta.ttlBase.restrictionTrial * 0.92, b.ttlMinMs, meta.ttlBase.remember))
    } else if (mode === 'loosen') {
      meta.strictness = roundTo(clamp(meta.strictness / 1.08, b.strictness[0], b.strictness[1]), 4)
      meta.confidence = roundTo(clamp(meta.confidence - 0.02, b.confidence[0], b.confidence[1]), 4)
      meta.margin = roundTo(clamp(meta.margin - 0.01, b.margin[0], b.margin[1]), 4)
      meta.riskBaseline = roundTo(clamp(meta.riskBaseline - 0.01, b.riskBaseline[0], b.riskBaseline[1]), 4)
      meta.ttlBase.remember = Math.round(clamp(meta.ttlBase.remember * 1.08, b.ttlMinMs, b.rememberTtlMaxMs))
      meta.ttlBase.restrictionTrial = Math.round(clamp(meta.ttlBase.restrictionTrial * 1.05, b.ttlMinMs, meta.ttlBase.remember))
    } else if (mode === 'extend') {
      meta.ttlBase.method = Math.round(clamp(meta.ttlBase.method * 1.04, b.ttlMinMs, b.methodTtlMaxMs))
      meta.ttlBase.remember = Math.round(clamp(meta.ttlBase.remember * 1.03, b.ttlMinMs, b.rememberTtlMaxMs))
    }
    meta.version += 1
    meta.adjustments += 1
    meta.lastAdjustAt = now
    const after = cloneJson(meta)
    this._evolve({ kind: 'meta-adjust', artifactId: null, from: roundTo(before.strictness, 4), to: roundTo(after.strictness, 4), reason, evidenceSeqs: [], metricsSnapshot: { mode, observation }, metaBefore: before, metaAfter: after, at: now })
  },
}
