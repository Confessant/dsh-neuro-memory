// Pure constants shared by the neuro-memory core and the host adapter.
// No Node built-ins, no clock, no environment reads.

export const SCHEMA_VERSION = 1
export const PUSHBACK_RULES_VERSION = 'pushback-v1'
export const TASK_KIND_RULES_VERSION = 'taskkind-v1'
// R-01 (F6): fixed bands for episodes without an explicit quantity; never recomputed retroactively.
export const SCALE_RULES_VERSION = 'fixed-tools-v1'
export const COST_ESTIMATOR = 'chars/4-ceil-v1'

export const PENALTY_LEVEL_LABELS = Object.freeze({
  remember: '添加记忆级',
  restrict: '限制级',
})

export const EXPERIENCE_LEVEL_LABELS = Object.freeze({
  prompt: '提示词级',
  method: '带参 TS 方法级',
  uncollected: '不收束',
})

export const POLICY_SUMMARY = '策略校准：只在同任务、同规模间比较。看对话时间、问题量、反驳、返工，并补一次通过率、重试次数、再犯率、提醒采纳率、误报率、处理成本；样本稳定后才调级。'

export const RESTRICT_CODE = 'NEURO_MEMORY_RESTRICTED'
export const RESTRICT_INFO_NAME = 'NeuroMemory'
export const RECEIPT_TAG_PREFIX = '【经验回执 NM-'
export const SELF_SOURCE_KIND = 'neuro-memory'

export const MAX_REMINDERS = 3
export const MAX_REMINDER_CHARS = 220

export const DEFAULT_CONFIG = Object.freeze({
  dataDir: null,
  sweepMs: 5000,
  evalDebounceMs: 250,
  staleEpisodeMs: 15 * 60 * 1000,
  maxReminders: MAX_REMINDERS,
  maxReminderChars: MAX_REMINDER_CHARS,
  persistDebounceMs: 60,
})

export const DAY_MS = 24 * 60 * 60 * 1000
export const HOUR_MS = 60 * 60 * 1000

// Initial priors of the meta policy. These are priors, not upgrade thresholds.
export const META_PRIOR = Object.freeze({
  confidence: 0.80,
  margin: 0.05,
  fpCeiling: 0.25,
  riskBaseline: 0.20,
  ttlBase: Object.freeze({
    remember: 7 * DAY_MS,
    restrictionTrial: 24 * HOUR_MS,
    restrictionFormal: 14 * DAY_MS,
    methodTrial: 3 * DAY_MS,
    method: 14 * DAY_MS,
  }),
  strictness: 1.0,
})

export const META_BOUNDS = Object.freeze({
  strictness: Object.freeze([0.6, 1.6]),
  confidence: Object.freeze([0.6, 0.98]),
  margin: Object.freeze([0.02, 0.25]),
  fpCeiling: Object.freeze([0.10, 0.40]),
  riskBaseline: Object.freeze([0.05, 0.40]),
  ttlMinMs: 6 * HOUR_MS,
  ttlMaxMs: 42 * DAY_MS,
  rememberTtlMaxMs: 21 * DAY_MS,
  methodTtlMaxMs: 28 * DAY_MS,
})

export const ID_PREFIXES = Object.freeze({
  episode: 'ep',
  penalty: 'pen',
  experience: 'exp',
  policy: 'pol',
  delivery: 'del',
  evolution: 'evo',
  conversation: 'conv',
  diagnostic: 'diag',
})
