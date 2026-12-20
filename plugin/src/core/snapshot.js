// Read-only view builders: ConsoleSnapshot (first screen) and EvidenceDocument (row expansion/audit).
// Every number is derived from the real recorded state; no placeholder rows or demo values.

import {
  POLICY_SUMMARY, PENALTY_LEVEL_LABELS, EXPERIENCE_LEVEL_LABELS, SCHEMA_VERSION,
} from './constants.js'
import {
  formatDuration, formatTaskAmount, formatRedoLabel, formatReworkLabel,
} from './format.js'
import { computeConversationMetrics, problemCountOfEpisode, denialOutcome } from './metrics.js'
import { summarizeArgTemplate } from './methods.js'

function historyOf(state, artifactId) {
  return state.evolutions
    .filter(e => e.artifactId === artifactId)
    .map(e => ({
      id: e.id, time: e.time, kind: e.kind, from: e.from ?? null, to: e.to ?? null,
      reason: e.reason ?? '', evidenceSeqs: e.evidenceSeqs ?? [],
      ...(e.trial !== undefined ? { trial: e.trial } : {}),
      // RV-06: the audit snapshot (incl. R-01 M1 basis/proxy metrics, TTL/meta snapshots) is
      // readable through the read-only evidence API, not only from the on-disk state.
      ...(e.metricsSnapshot !== undefined ? { metricsSnapshot: e.metricsSnapshot } : {}),
      ...(e.metaBefore !== undefined ? { metaBefore: e.metaBefore, metaAfter: e.metaAfter } : {}),
    }))
}

function latestReason(state, artifactId) {
  const list = state.evolutions.filter(e => e.artifactId === artifactId)
  return list.length ? list[list.length - 1].reason : ''
}

export const viewMethods = {
  snapshot(now) {
    const state = this.state
    // A session placeholder created by DSH before any real user task exists is not a conversation
    // row. Raw events are still recorded; only the visible projection hides zero-episode shells.
    const rows = state.conversations
      .map(conv => this._conversationRow(conv, now))
      .filter(row => row.taskAmount > 0 || row.penaltyPoints.length > 0 || row.experiencePoints.length > 0)
    rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt || (a.conversationId < b.conversationId ? -1 : 1))
    let lastEventAt = null
    for (const row of rows) if (lastEventAt === null || row.lastActivityAt > lastEventAt) lastEventAt = row.lastActivityAt
    return {
      version: 1,
      rev: state.rev,
      generatedAt: now,
      source: 'real',
      live: true,
      status: {
        state: 'recording',
        conversationCount: rows.length,
        eventCount: state.rawCursor?.eventCount ?? 0,
        lastEventAt,
        policySummary: POLICY_SUMMARY,
      },
      rows,
    }
  },

  _conversationRow(conv, now) {
    const state = this.state
    const episodes = state.episodes.filter(ep => ep.conversationId === conv.id)
    const episodeIds = new Set(episodes.map(ep => ep.id))
    const metrics = computeConversationMetrics(state, conv, now)
    let redoCount = 0
    const redoTargets = new Set()
    for (const ep of episodes) {
      redoCount += ep.work?.metrics?.redoCount ?? 0
      for (const t of ep.work?.metrics?.redoTargets ?? []) redoTargets.add(t)
    }
    const penaltyPoints = []
    for (const penalty of state.penalties) {
      const inConv = (penalty.occurrences ?? []).some(o => episodeIds.has(o.episodeId))
      if (!inConv) continue
      penaltyPoints.push({
        id: penalty.id,
        title: penalty.title,
        level: penalty.level,
        levelLabel: PENALTY_LEVEL_LABELS[penalty.level] ?? penalty.level,
        status: penalty.status,
        trial: penalty.trial === 'restrict-trial',
      })
    }
    const experiencePoints = []
    for (const exp of state.experiences) {
      const inConv = (exp.occurrences ?? []).some(o => episodeIds.has(o.episodeId))
      if (!inConv) continue
      const activeMethod = state.policies.find(p => p.artifactId === exp.id && p.active && p.kind === 'method')
      experiencePoints.push({
        id: exp.id,
        title: exp.title,
        repetitionCount: exp.repetitionCount,
        level: exp.level,
        levelLabel: EXPERIENCE_LEVEL_LABELS[exp.level] ?? exp.level,
        status: exp.status,
        methodToolName: exp.level === 'method' && exp.status !== 'retired' && activeMethod?.methodSpec ? activeMethod.methodSpec.registeredToolName : null,
      })
    }
    return {
      conversationId: conv.id,
      title: conv.title,
      taskAmount: episodes.length,
      taskAmountLabel: formatTaskAmount(episodes.length),
      sourceLabel: conv.sourceLabel ?? 'DeepSeek Harness',
      durationMs: metrics.durationMs,
      durationLabel: formatDuration(metrics.durationMs),
      problemCount: metrics.problemCount,
      pushbackCount: metrics.pushbackCount,
      reworkMs: metrics.reworkMs,
      reworkLabel: formatDuration(metrics.reworkMs),
      redoLabel: formatRedoLabel(redoCount, [...redoTargets]),
      penaltyPoints,
      experiencePoints,
      lastActivityAt: conv.lastEventAt,
      running: episodes.some(ep => ep.status === 'open'),
    }
  },

  evidence(conversationId, now) {
    const state = this.state
    const conv = state.conversations.find(c => c.id === conversationId)
    if (!conv) return null
    const episodes = state.episodes.filter(ep => ep.conversationId === conv.id)
    const episodeIds = new Set(episodes.map(ep => ep.id))
    const tasks = episodes.map(ep => ({
      episodeId: ep.id,
      turn: ep.turn,
      userQuote: ep.userQuote ?? '',
      startedAt: ep.startedAt,
      endedAt: ep.endedAt ?? null,
      durationMs: ep.status === 'open' ? Math.max(0, now - ep.startedAt) : (ep.durationMs ?? 0),
      status: ep.status,
      taskKind: ep.taskKind,
      taskKindBasis: ep.taskKindBasis ?? null,
      scale: ep.scale ?? null,
      scaleBucket: ep.scaleBucket,
      cohortKey: ep.cohortKey,
      inference: true,
    }))
    const penaltyPoints = []
    for (const penalty of state.penalties) {
      if (!(penalty.occurrences ?? []).some(o => episodeIds.has(o.episodeId))) continue
      const c = penalty.consequence ?? {}
      penaltyPoints.push({
        id: penalty.id,
        title: penalty.title,
        level: penalty.level,
        levelLabel: PENALTY_LEVEL_LABELS[penalty.level] ?? penalty.level,
        status: penalty.status,
        trial: penalty.trial === 'restrict-trial',
        occurrenceCount: penalty.occurrenceCount,
        facts: {
          userQuote: c.userQuote ?? null,
          pushbackSeq: c.pushbackSeq ?? null,
          reworkMs: c.reworkMs ?? 0,
          redoCount: c.redoCount ?? 0,
          redoLabel: formatRedoLabel(c.redoCount ?? 0, c.redoTargets ?? []),
          retryCount: c.retryCount ?? 0,
          timeLostMs: c.timeLostMs ?? 0,
          failedAttemptIds: c.failedAttemptIds ?? [],
          severityEvidence: c.severityEvidence ?? [],
        },
        inference: {
          whyLevel: latestReason(state, penalty.id),
          safeguardBasis: penalty.safeguard?.basis ?? '未提取到可核验前提：该惩罚点永不升限制级，只做提醒',
          triggerToolNames: penalty.trigger?.toolNames ?? [],
          signature: penalty.signature,
          cohortKey: penalty.cohortKey,
        },
        evidence: penalty.evidence ?? [],
        history: historyOf(state, penalty.id),
      })
    }
    const experiencePoints = []
    for (const exp of state.experiences) {
      const occInConv = (exp.occurrences ?? []).filter(o => episodeIds.has(o.episodeId))
      if (occInConv.length === 0) continue
      const methodPolicies = state.policies.filter(p => p.artifactId === exp.id && p.kind === 'method')
      const lastMethod = methodPolicies.slice(-1)[0]
      const activeMethod = methodPolicies.find(p => p.active)
      const methodSpec = activeMethod?.methodSpec ?? exp.lastMethodSpec ?? lastMethod?.methodSpec ?? null
      const lastOcc = exp.occurrences[exp.occurrences.length - 1]
      const steps = (exp.stepPattern ?? []).map((s, index) => ({
        tool: s.tool,
        argTemplate: summarizeArgTemplate(lastOcc?.parameters?.steps?.[index]?.arguments ?? null),
      }))
      const seqSet = new Set(occInConv.flatMap(o => o.seqs ?? []))
      experiencePoints.push({
        id: exp.id,
        title: exp.title,
        level: exp.level,
        levelLabel: EXPERIENCE_LEVEL_LABELS[exp.level] ?? exp.level,
        status: exp.status,
        repetitionCount: exp.repetitionCount,
        occurrences: (exp.occurrences ?? []).map(o => ({ episodeId: o.episodeId, seqs: o.seqs ?? [], at: o.at, durationMs: o.durationMs ?? null })),
        steps,
        method: methodSpec ? {
          version: methodSpec.version,
          tsFile: methodSpec.tsFile,
          tsHash: methodSpec.tsHash,
          registeredToolName: methodSpec.registeredToolName,
          active: Boolean(activeMethod),
          params: methodSpec.params.map(p => ({ name: p.name, type: p.type, required: p.required, description: p.description, argPath: p.argPath })),
        } : null,
        inference: {
          whyLevel: latestReason(state, exp.id),
          signature: exp.signature,
          cohortKey: exp.cohortKey,
          lastMethodCandidate: exp.lastMethodCandidate ?? null,
        },
        evidence: (exp.evidence ?? []).filter(e => e.sessionId === conv.id && seqSet.has(e.seq)),
        history: historyOf(state, exp.id),
      })
    }
    // Actual policy exposures in this conversation (R-01 F7). Application domain is the same
    // taskBase, so an episode here may have a different cohortKey than the policy's evaluation
    // cohort; each exposure records the episode's own cohortKey so cross-scale reminders/denials
    // can be audited and are never hidden from safety statistics.
    const exposures = []
    for (const policy of state.policies) {
      const episodeExposures = []
      for (const ep of episodes) {
        const deliveries = state.deliveries.filter(d => d.policyId === policy.id && d.episodeId === ep.id)
        const denies = state.attempts.filter(a => a.nested !== true && a.episodeId === ep.id && a.decision?.kind === 'deny' && a.decision?.policyId === policy.id)
        if (deliveries.length === 0 && denies.length === 0) continue
        episodeExposures.push({
          episodeId: ep.id,
          cohortKey: ep.cohortKey,
          policyCohortKey: policy.cohortKey,
          sameCohort: ep.cohortKey === policy.cohortKey,
          deliveries: deliveries.map(d => ({ id: d.id, channel: d.channel, status: d.status, opportunity: d.opportunity ?? null, deliveredSeq: d.deliveredSeq ?? null })),
          denials: denies.map(a => {
            const outcome = denialOutcome(state, a)
            return {
              attemptId: a.id, callId: a.callId, toolName: a.toolName, denyAt: a.startedAt ?? null,
              // The exposed episode's final cohortKey is authoritative (provisional features at
              // call time may be incomplete); decision.cohortKey keeps the deny-time snapshot.
              cohortKey: outcome.cohortKey ?? ep.cohortKey ?? a.decision?.cohortKey,
              denyTimeCohortKey: a.decision?.cohortKey ?? null,
              policyCohortKey: policy.cohortKey,
              corrected: outcome.corrected === true, correctionAt: outcome.correctedAt ?? null,
              falsePositive: outcome.falsePositive === true, falsePositiveReason: outcome.fpReason ?? null,
            }
          }),
        })
      }
      if (episodeExposures.length > 0) {
        exposures.push({
          policyId: policy.id, artifactId: policy.artifactId, artifactKind: policy.artifactKind, kind: policy.kind,
          policyCohortKey: policy.cohortKey, active: policy.active === true, trial: policy.trial === true,
          denialsByCohort: policy.stats?.denialsByCohort ?? null,
          episodes: episodeExposures,
        })
      }
    }
    return {
      version: SCHEMA_VERSION,
      conversationId: conv.id,
      generatedAt: now,
      tasks,
      penaltyPoints,
      experiencePoints,
      metrics: computeConversationMetrics(state, conv, now),
      exposures,
    }
  },
}
