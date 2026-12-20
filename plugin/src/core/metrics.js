// Fixed-definition metrics computed only from real recorded events/observations.
// Shared by the console/evidence views and by the Bayesian policy evaluator.

import { COST_ESTIMATOR } from './constants.js'
import { betaSummary, betaQuantile, median } from './stats.js'
import { matchAntiRestriction } from './pushback.js'

export function episodesOfConversation(state, conversationId) {
  return state.episodes.filter(ep => ep.conversationId === conversationId)
}

export function closedEpisodes(state) {
  return state.episodes.filter(ep => ep.status !== 'open')
}

export function completedEpisodes(state) {
  return state.episodes.filter(ep => ep.status === 'completed')
}

export function penaltyOccurrencesInEpisode(penalty, episodeId) {
  return (penalty.occurrences ?? []).filter(o => o.episodeId === episodeId)
}

export function problemCountOfEpisode(state, episodeId) {
  let count = 0
  for (const penalty of state.penalties) count += penaltyOccurrencesInEpisode(penalty, episodeId).length
  return count
}

export function isCleanEpisode(state, episode) {
  return episode.status === 'completed' && episode.work?.metrics?.firstPassClean === true
}

export function tokenEstimate(text) {
  return Math.ceil(String(text ?? '').length / 4)
}

function stableArgShape(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'raw'
  return Object.keys(args).sort().map(key => {
    const value = args[key]
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    return `${key}:${type}`
  }).join('|')
}

function attemptArgs(attempt) {
  if (attempt.argumentsRaw && typeof attempt.argumentsRaw === 'object') return attempt.argumentsRaw
  try { return JSON.parse(attempt.argumentsRaw ?? '{}') } catch { return {} }
}

/**
 * Spec §8(b) control: a same-cohort completed clean episode AFTER the restriction policy was
 * created where the same tool + same argument shape succeeded without the rule constraining it
 * (no deny by this policy, and the required prerequisites were NOT yet satisfied at that call).
 * Such a success is observable evidence that the rule is broader than necessary.
 */
function findUnconstrainedControl(state, episode, policy, penalty, attempt) {
  if (!penalty || attempt.nested === true) return null
  const triggerNames = penalty.trigger?.toolNames ?? []
  if (!triggerNames.includes(attempt.toolName)) return null
  const priors = (penalty.safeguard?.requiresPrior ?? []).filter(prior => !prior.self)
  if (priors.length === 0) return null
  const denyShape = stableArgShape(attemptArgs(attempt))
  for (const other of state.episodes) {
    if (other.id === episode.id || other.cohortKey !== episode.cohortKey) continue
    if (other.status !== 'completed' || other.work?.metrics?.firstPassClean !== true) continue
    if (!Number.isFinite(other.startedAt) || other.startedAt < policy.createdAt) continue
    if (state.attempts.some(a => a.episodeId === other.id && a.decision?.kind === 'deny' && a.decision?.policyId === policy.id)) continue
    const lastUserAt = other.work?.lastRealUser?.time ?? other.startedAt
    const candidates = state.attempts.filter(a => a.episodeId === other.id && a.nested !== true && a.ownTool !== true &&
      a.isError === false && triggerNames.includes(a.toolName) && stableArgShape(attemptArgs(a)) === denyShape)
    for (const call of candidates) {
      const priorSatisfied = priors.some(prior => state.attempts.some(a => a.episodeId === other.id && a.nested !== true && a.ownTool !== true &&
        a.isError === false && a.startedAt >= lastUserAt && a.startedAt < call.startedAt &&
        (prior.toolNames ?? []).includes(a.toolName) && matchArgPatterns(attemptArgs(a), prior.argPatterns)))
      if (!priorSatisfied) return { episodeId: other.id, attemptId: call.id, toolName: call.toolName, shape: denyShape }
    }
  }
  return null
}

/** Resolve the real outcome of a plugin-denied call: corrected by a later success (root or nested), or a false-positive evidence proxy. */
export function denialOutcome(state, attempt) {
  const episode = state.episodes.find(ep => ep.id === attempt.episodeId)
  if (!episode) return { corrected: false, falsePositive: false }
  const policy = state.policies.find(p => p.id === attempt.decision?.policyId)
  const penalty = policy ? state.penalties.find(p => p.id === policy.artifactId) : undefined
  const triggerNames = new Set(penalty?.trigger?.toolNames ?? [])
  const denyAt = attempt.startedAt ?? 0
  const laterCalls = state.attempts.filter(a =>
    a.id !== attempt.id && a.episodeId === episode.id && a.ownTool !== true &&
    Number.isFinite(a.startedAt) && a.startedAt >= denyAt && typeof a.isError === 'boolean')
  // A later attempt at the triggering tool that really succeeds (root or a nested method step,
  // not another denial) = correction.
  const corrections = laterCalls.filter(a => !a.isError && (triggerNames.size === 0 || triggerNames.has(a.toolName)))
  const corrected = corrections.length > 0
  const correctedAt = corrected ? Math.min(...corrections.map(a => a.endedAt ?? a.startedAt ?? denyAt)) : undefined
  let falsePositive = false
  let fpReason = null
  let control = null
  // (a) An explicit real-user rejection of this restriction. In real DSH each user message opens
  // a new turn, so look at real user messages after the deny across the next turns of this
  // conversation (not only the same episode), and only when the wording is directed at the rule.
  const laterEpisodes = state.episodes
    .filter(ep => ep.conversationId === episode.conversationId && ((ep.startedAt ?? 0) >= denyAt || ep.id === episode.id))
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  let rejection = null
  for (const ep of laterEpisodes.slice(0, 4)) {
    for (const msg of ep.work?.userMessages ?? []) {
      if (!(msg.time >= denyAt)) continue
      const matched = matchAntiRestriction(msg.text, { toolName: attempt.toolName })
      if (matched) { rejection = { quote: msg.text, seq: msg.seq, episodeId: ep.id, matched }; break }
    }
    if (rejection) break
  }
  if (rejection) {
    falsePositive = true
    fpReason = `用户明确反驳限制（${rejection.matched}）：「${rejection.quote.slice(0, 60)}」`
  } else if (!corrected && policy) {
    // (b) Spec §8(b) unconstrained control rather than "not corrected but completed".
    control = findUnconstrainedControl(state, episode, policy, penalty, attempt)
    if (control) {
      falsePositive = true
      fpReason = `同队列同参数形态（${control.toolName}）在未受该规则约束的干净回合 ${control.episodeId} 成功且无错误/反驳/返工，且当时前提未满足：规则对该调用过宽`
    }
  }
  return {
    corrected, correctedAt, falsePositive, fpReason, deniedAt: denyAt, episodeId: episode.id, cohortKey: episode.cohortKey,
    policyId: attempt.decision?.policyId,
    ...(rejection ? { rejectionSeq: rejection.seq, rejectionEpisodeId: rejection.episodeId } : {}),
    ...(control ? { control } : {}),
  }
}

/**
 * Conversation-level metrics with fixed formulas.
 * - firstPassRate = clean completed episodes / completed episodes.
 * - recurrence = confirmed-problem episodes / completed episodes, Beta(1,1) posterior mean + 90% interval.
 * - adoption = adopted reminders / opportunity reminders that were really delivered.
 * - falsePositive = (unnecessary reminders + false-positive denials) / (determinate reminder exposures + denials).
 */
export function computeConversationMetrics(state, conversation, now = 0) {
  const episodes = episodesOfConversation(state, conversation.id)
  const completed = episodes.filter(ep => ep.status === 'completed')
  const clean = completed.filter(ep => isCleanEpisode(state, ep))
  let durationMs = 0
  let reworkMs = 0
  let retryCount = 0
  let usageTotalTokens = 0
  let usageKnown = false
  for (const ep of episodes) {
    if (ep.status === 'open') durationMs += Math.max(0, now - ep.startedAt)
    else durationMs += Math.max(0, ep.durationMs ?? 0)
    reworkMs += ep.work?.metrics?.reworkMs ?? 0
    retryCount += ep.work?.metrics?.retryCount ?? 0
    if (ep.usage && ep.usage.known) {
      usageTotalTokens += ep.usage.totalTokens ?? 0
      usageKnown = true
    }
  }
  let problemCount = 0
  for (const ep of episodes) problemCount += problemCountOfEpisode(state, ep.id)
  const pushbackCount = state.pushbacks.filter(pb => pb.conversationId === conversation.id).length

  let recurredEpisodes = 0
  for (const ep of completed) if (problemCountOfEpisode(state, ep.id) > 0) recurredEpisodes += 1
  const recurrenceSummary = betaSummary(recurredEpisodes, completed.length)

  const episodeIds = new Set(episodes.map(ep => ep.id))
  const deliveries = state.deliveries.filter(d => d.episodeId && episodeIds.has(d.episodeId))
  const opportunity = deliveries.filter(d => d.deliveredSeq !== undefined && d.deliveredSeq !== null && d.opportunity === true)
  const adopted = opportunity.filter(d => d.status === 'adopted').length
  const determinate = deliveries.filter(d => typeof d.deliveredSeq === 'number' && ['adopted', 'unnecessary', 'recurred'].includes(d.status))
  const unnecessary = state.deliveries.filter(d => d.episodeId && episodeIds.has(d.episodeId) && d.status === 'unnecessary').length
  const noticeDelivered = deliveries.filter(d => d.channel === 'post-tool-notice' && typeof d.deliveredSeq === 'number').length
  const denies = state.attempts.filter(a => a.nested !== true && a.episodeId && episodeIds.has(a.episodeId) && a.decision?.kind === 'deny')
  let denyFalsePositive = 0
  let denyExtraMs = 0
  for (const deny of denies) {
    const outcome = denialOutcome(state, deny)
    if (outcome.falsePositive) denyFalsePositive += 1
    if (outcome.correctedAt !== undefined) denyExtraMs += Math.max(0, outcome.correctedAt - (deny.startedAt ?? 0))
  }
  const fpNumerator = unnecessary + denyFalsePositive
  const fpDenominator = determinate.length + denies.length
  const estimatedReminderTokens = deliveries.reduce((sum, d) => sum + tokenEstimate(d.text), 0)
  let extraMs = denyExtraMs
  for (const ep of episodes) extraMs += ep.work?.extraMs ?? 0

  return {
    durationMs,
    problemCount,
    pushbackCount,
    reworkMs,
    firstPassRate: {
      num: clean.length,
      den: completed.length,
      value: completed.length > 0 ? clean.length / completed.length : 0,
    },
    retryCount,
    recurrence: {
      n: completed.length,
      value: completed.length > 0 ? recurrenceSummary.value : null,
      lo: completed.length > 0 ? recurrenceSummary.lo : null,
      hi: completed.length > 0 ? recurrenceSummary.hi : null,
      recurred: recurredEpisodes,
    },
    adoption: {
      n: opportunity.length,
      adopted,
      value: opportunity.length > 0 ? adopted / opportunity.length : null,
    },
    falsePositive: {
      n: fpDenominator,
      falsePositives: fpNumerator,
      value: fpDenominator > 0 ? fpNumerator / fpDenominator : null,
    },
    cost: {
      estimator: COST_ESTIMATOR,
      estimatedReminderTokens,
      usageTotalTokens,
      usageKnown,
      extraSteps: denies.length + noticeDelivered,
      extraMs,
    },
  }
}

/** Same-cohort baseline helpers. Only episodes with the exact same cohortKey are ever pooled. */
export function episodesInCohort(state, cohortKey, { before = Infinity, completedOnly = false } = {}) {
  return state.episodes.filter(ep =>
    ep.cohortKey === cohortKey && ep.status !== 'open' &&
    (completedOnly ? ep.status === 'completed' : true) &&
    (ep.endedAt ?? ep.startedAt) <= before)
}

export function cohortBaselineSuccess(state, cohortKey, before) {
  const completed = episodesInCohort(state, cohortKey, { before, completedOnly: true })
  const clean = completed.filter(ep => isCleanEpisode(state, ep))
  const summary = betaSummary(clean.length, completed.length)
  return { n: completed.length, clean: clean.length, rate: summary.value, lo: summary.lo, hi: summary.hi }
}

export function trendOf(series) {
  if (!Array.isArray(series) || series.length < 2) return 0
  const mid = Math.floor(series.length / 2)
  const earlier = series.slice(0, mid)
  const recent = series.slice(mid)
  const mean = list => list.reduce((a, b) => a + b, 0) / Math.max(1, list.length)
  return mean(recent) - mean(earlier)
}

export function costProxyMs(tokens) {
  // Conservative fixed proxy: 20 ms per estimated reminder token. Stored alongside raw components.
  return tokens * 20
}

export function medianMs(values) {
  return median(values)
}

export { betaQuantile }
