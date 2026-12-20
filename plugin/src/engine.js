// 经验定级台 — 客户端纯函数。
// 这里不计算指标、不推导级别：数字、标签、级别与原因都来自 core 的只读接口。
// 仅负责接口路径、快照校验、固定枚举到展示标签的映射，以及证据行的文本整理。

export const CONSOLE_PATH = '/api/neuro-memory/console'
export const EVIDENCE_PATH = '/api/neuro-memory/evidence'
export const POLL_INTERVAL_MS = 1000
export const SNAPSHOT_VERSION = 1
export const EVIDENCE_VERSION = 1

// 固定枚举 → 契约规定的展示标签。顺序与含义不随页面变化。
export const PENALTY_LEVEL_LABELS = { remember: '添加记忆级', restrict: '限制级' }
export const EXPERIENCE_LEVEL_LABELS = { prompt: '提示词级', method: '带参 TS 方法级', uncollected: '不收束' }
// 展示色语义：限制级暖红橙、记忆级蓝灰、提示词级绿、TS 方法级紫、不收束/未知中性灰。
export const PENALTY_LEVEL_TONES = { remember: 'remember', restrict: 'restrict' }
export const EXPERIENCE_LEVEL_TONES = { prompt: 'prompt', method: 'method', uncollected: 'neutral' }
export const UNKNOWN_LEVEL_LABEL = '未知级别'
export const ROLE_LABELS = { user: '用户', assistant: '助手', tool: '工具', system: '系统' }
// 进化记录里的状态与类型代码只做显示翻译；未列出的代码原样显示，不猜测含义。
export const RETIRED_STATE_LABEL = '已淘汰'
export const HISTORY_KIND_LABELS = {
  extract: '提取',
  restore: '恢复试用',
  renew: '续期',
  'trial-start': '开始试用',
  promote: '升级',
  upgrade: '升级',
  demote: '降级',
  retire: '淘汰',
  'method-generated': '生成方法',
  'method-retired': '方法退役',
  'method-expired': '方法到期',
  reminder: '提醒',
  restriction: '限制',
  method: '方法',
  'meta-adjust': '元策略调整',
}

// 界面文案。
export const EMPTY_LIST_TEXT = '尚无真实对话记录'
export const CONNECTING_TEXT = '正在读取真实会话记录…'
export const UNAVAILABLE_TEXT = '暂时无法读取真实会话记录'
export const RETRYING_TEXT = '连接中断，重试中'
export const NO_PENALTY_TEXT = '无'
export const NO_EXPERIENCE_TEXT = '—'
export const POLICY_PREFIX = '策略校准：'
export const DEFAULT_POLICY_SUMMARY = '策略校准：只在同任务、同规模间比较。看对话时间、问题量、反驳、返工，并补一次通过率、重试次数、再犯率、提醒采纳率、误报率、处理成本；样本稳定后才调级。'
export const EVIDENCE_LOADING_TEXT = '正在读取证据…'
export const EVIDENCE_ERROR_TEXT = '证据读取失败，收起后重新展开可重试'
export const EVIDENCE_MISSING_TEXT = '证据文档中暂无这一条目的记录'
export const EVIDENCE_KIND_PENALTY = '惩罚点证据'
export const EVIDENCE_KIND_EXPERIENCE = '经验点证据'
export const EVIDENCE_FACTS_HEADING = '原话事实'
export const EVIDENCE_INFERENCE_HEADING = '系统推断'
export const EVIDENCE_HISTORY_HEADING = '最近进化'

const KEY_SEPARATOR = '\u0000'

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function trimText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key)
}

// 右列摘要的选条规则（仅决定展示哪一条，不改动数据或级别）：
// 惩罚点优先最严重的已知级别「限制级」，否则取第一条；经验点取最靠前的一条。
// 返回原数组下标；没有可展示的记录时返回 -1。
export function primaryFindingIndex(points, kind) {
  if (!Array.isArray(points)) return -1
  let first = -1
  for (let index = 0; index < points.length; index++) {
    const point = points[index]
    if (!isRecord(point)) continue
    if (first < 0) first = index
    if (kind === 'penalty' && point.level === 'restrict') return index
  }
  return first
}

// 只接受契约版本、真实来源的 ConsoleSnapshot；其他来源一律不当作真实记录渲染。
export function isConsoleSnapshot(value) {
  if (!isRecord(value)) return false
  if (value.version !== SNAPSHOT_VERSION) return false
  if (value.source !== 'real') return false
  if (typeof value.rev !== 'number' || !Number.isFinite(value.rev)) return false
  if (!isRecord(value.status)) return false
  if (!Array.isArray(value.rows)) return false
  return true
}

export function isEvidenceDocument(value) {
  if (!isRecord(value)) return false
  if (value.version !== EVIDENCE_VERSION) return false
  if (typeof value.conversationId !== 'string' || value.conversationId.length === 0) return false
  if (!Array.isArray(value.penaltyPoints) || !Array.isArray(value.experiencePoints)) return false
  return true
}

export function clockText(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '--:--:--'
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '--:--:--'
  const pad = n => String(n).padStart(2, '0')
  return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
}

// 数值 0（含 "0"、"0 分" 这类由 core 给出的零值标签）弱化显示；"0.3 小时" 不是 0。
export function isZeroValue(value) {
  if (typeof value === 'number') return value === 0
  if (typeof value === 'string') return /^0(?:$|\s|[^\d.])/.test(value.trim())
  return false
}

export function penaltyLevelLabel(level) {
  return hasOwn(PENALTY_LEVEL_LABELS, level) ? PENALTY_LEVEL_LABELS[level] : UNKNOWN_LEVEL_LABEL
}

export function experienceLevelLabel(level) {
  return hasOwn(EXPERIENCE_LEVEL_LABELS, level) ? EXPERIENCE_LEVEL_LABELS[level] : UNKNOWN_LEVEL_LABEL
}

export function penaltyTone(level) {
  return hasOwn(PENALTY_LEVEL_TONES, level) ? PENALTY_LEVEL_TONES[level] : 'neutral'
}

export function experienceTone(level) {
  return hasOwn(EXPERIENCE_LEVEL_TONES, level) ? EXPERIENCE_LEVEL_TONES[level] : 'neutral'
}

export function roleText(role) {
  return hasOwn(ROLE_LABELS, role) ? ROLE_LABELS[role] : (trimText(role) || '事件')
}

function enumText(value) {
  if (hasOwn(PENALTY_LEVEL_LABELS, value)) return PENALTY_LEVEL_LABELS[value]
  if (hasOwn(EXPERIENCE_LEVEL_LABELS, value)) return EXPERIENCE_LEVEL_LABELS[value]
  if (value === 'retired') return RETIRED_STATE_LABEL
  return trimText(value) || '—'
}

export function historyKindText(kind) {
  const code = trimText(kind)
  return hasOwn(HISTORY_KIND_LABELS, code) ? HISTORY_KIND_LABELS[code] : code
}

// 实时状态行：在线时给出真实计数与快照生成时刻；失败时只提示重连，不清掉已显示的数据。
export function consoleStatusLine(snapshot, phase, nowMs) {
  if (phase === 'error') return RETRYING_TEXT
  if (!snapshot) return phase === 'connecting' ? CONNECTING_TEXT : RETRYING_TEXT
  const status = isRecord(snapshot.status) ? snapshot.status : {}
  const conversations = Number.isFinite(status.conversationCount) ? status.conversationCount : snapshot.rows.length
  const events = Number.isFinite(status.eventCount) ? status.eventCount : '—'
  const updatedAt = Number.isFinite(snapshot.generatedAt) ? snapshot.generatedAt : nowMs
  const head = snapshot.live === false ? '已暂停' : '实时'
  return head + ' · 真实会话记录 · ' + conversations + ' 条对话 / ' + events + ' 条事件 · 更新于 ' + clockText(updatedAt)
}

export function policySummaryText(snapshot) {
  const raw = snapshot && isRecord(snapshot.status) ? trimText(snapshot.status.policySummary) : ''
  return raw || DEFAULT_POLICY_SUMMARY
}

export function policyBody(text) {
  const raw = trimText(text)
  if (!raw) return trimText(DEFAULT_POLICY_SUMMARY).replace(/^策略校准\s*[:：]\s*/, '')
  const stripped = raw.replace(/^策略校准\s*[:：]\s*/, '')
  return stripped || raw
}

export function rowTitleText(row) {
  return trimText(row && row.title) || '未命名对话'
}

export function rowMetaText(row) {
  if (!isRecord(row)) return ''
  const parts = []
  const source = trimText(row.sourceLabel)
  if (source) parts.push(source)
  const label = trimText(row.taskAmountLabel)
  const amount = label || (typeof row.taskAmount === 'number' && Number.isFinite(row.taskAmount) ? String(row.taskAmount) : '')
  if (amount) parts.push(amount)
  return parts.join(' · ')
}

export function durationText(row) {
  if (!isRecord(row)) return '—'
  const label = trimText(row.durationLabel)
  if (label) return label
  if (row.durationMs === 0) return '0'
  if (typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)) return row.durationMs + ' ms'
  return '—'
}

export function reworkText(row) {
  if (!isRecord(row)) return '—'
  const label = trimText(row.reworkLabel)
  if (label) return label
  if (row.reworkMs === 0) return '0'
  if (typeof row.reworkMs === 'number' && Number.isFinite(row.reworkMs)) return row.reworkMs + ' ms'
  return '—'
}

export function redoText(row) {
  return isRecord(row) ? trimText(row.redoLabel) : ''
}

export function countText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—'
}

export function repetitionText(count) {
  return typeof count === 'number' && Number.isFinite(count) ? '重复 ×' + count : ''
}

export function evidenceKey(conversationId, kind, id) {
  return [conversationId, kind, id].join(KEY_SEPARATOR)
}

export function parseEvidenceKey(key) {
  const parts = String(key).split(KEY_SEPARATOR)
  return { conversationId: parts[0] || '', kind: parts[1] || '', id: parts.slice(2).join(KEY_SEPARATOR) }
}

export function findEvidenceEntry(doc, kind, id) {
  if (!isRecord(doc)) return null
  const list = kind === 'penalty' ? doc.penaltyPoints : kind === 'experience' ? doc.experiencePoints : null
  if (!Array.isArray(list)) return null
  for (const item of list) {
    if (isRecord(item) && item.id === id) return item
  }
  return null
}

// 演化记录的一行文字：时间 · 类型 · 从什么到什么 · 原因 · 证据序号。
export function historyText(item) {
  if (!isRecord(item)) return ''
  const parts = []
  const time = clockText(item.time)
  if (time !== '--:--:--') parts.push(time)
  const kind = historyKindText(item.kind)
  if (kind) parts.push(kind)
  if (item.from !== undefined || item.to !== undefined) {
    const from = item.from === null || item.from === undefined || item.from === '' ? '新提取' : enumText(item.from)
    const to = item.to === null || item.to === undefined || item.to === '' ? '—' : enumText(item.to)
    parts.push(from + ' → ' + to)
  }
  const reason = trimText(item.reason)
  if (reason) parts.push(reason)
  const seqs = Array.isArray(item.evidenceSeqs) ? item.evidenceSeqs.filter(seq => typeof seq === 'number' && Number.isFinite(seq)) : []
  if (seqs.length) parts.push('证据 #' + seqs.join('、#'))
  return parts.join(' · ')
}

// 证据 facts 只给返工毫秒原值；这里仅做显示单位换算，并保留毫秒原值以便回查。
export function factDurationText(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
  if (ms === 0) return '0'
  const abs = Math.abs(ms)
  if (abs < 1000) return ms + ' ms'
  const round1 = value => String(Math.round(value * 10) / 10)
  let shown
  if (abs >= 3600000) shown = round1(ms / 3600000) + ' 小时'
  else if (abs >= 60000) shown = round1(ms / 60000) + ' 分'
  else shown = round1(ms / 1000) + ' 秒'
  return shown + '（' + ms + ' ms）'
}

// 实测后果：只拼接证据 facts 中已有的原值，不推算任何指标。
export function consequenceText(facts) {
  if (!isRecord(facts)) return ''
  const parts = []
  const reworkLabel = trimText(facts.reworkLabel)
  if (reworkLabel) parts.push('返工 ' + reworkLabel)
  else if (typeof facts.reworkMs === 'number' && Number.isFinite(facts.reworkMs)) parts.push('返工 ' + factDurationText(facts.reworkMs))
  const redoLabel = trimText(facts.redoLabel)
  if (redoLabel) parts.push(redoLabel)
  else if (typeof facts.redoCount === 'number' && Number.isFinite(facts.redoCount)) parts.push('重做 ' + facts.redoCount + ' 次')
  if (typeof facts.retryCount === 'number' && Number.isFinite(facts.retryCount)) parts.push('重试 ' + facts.retryCount + ' 次')
  return parts.join(' · ')
}

export function taskLineText(task) {
  if (!isRecord(task)) return ''
  const parts = []
  if (typeof task.turn === 'number' && Number.isFinite(task.turn)) parts.push('回合 ' + task.turn)
  const taskKind = trimText(task.taskKind)
  if (taskKind) parts.push(taskKind)
  const scaleBucket = trimText(task.scaleBucket)
  if (scaleBucket) parts.push(scaleBucket)
  const cohortKey = trimText(task.cohortKey)
  if (cohortKey) parts.push(cohortKey)
  const status = trimText(task.status)
  if (status) parts.push(status)
  return parts.join(' · ')
}

export function occurrenceText(occurrence) {
  if (!isRecord(occurrence)) return ''
  const episode = trimText(occurrence.episodeId) || '—'
  const seqs = Array.isArray(occurrence.seqs) ? occurrence.seqs.filter(seq => typeof seq === 'number' && Number.isFinite(seq)) : []
  return '回合 ' + episode + '：事件 ' + (seqs.length ? seqs.map(seq => '#' + seq).join('、') : '—')
}

export function stepText(step) {
  if (!isRecord(step)) return ''
  const tool = trimText(step.tool) || '未命名工具'
  const argTemplate = trimText(step.argTemplate)
  return tool + (argTemplate ? ' · ' + argTemplate : '')
}

export function methodText(method) {
  if (!isRecord(method)) return ''
  const parts = []
  if (typeof method.version === 'number' && Number.isFinite(method.version)) parts.push('v' + method.version)
  const toolName = trimText(method.registeredToolName)
  if (toolName) parts.push('注册工具 ' + toolName)
  const tsFile = trimText(method.tsFile)
  if (tsFile) parts.push('源文件 ' + tsFile)
  return parts.join(' · ')
}

export function methodParamText(method) {
  if (!isRecord(method) || !Array.isArray(method.params)) return ''
  const parts = []
  for (const param of method.params) {
    if (!isRecord(param)) continue
    const name = trimText(param.name)
    if (!name) continue
    const type = trimText(param.type)
    parts.push(name + (type ? ': ' + type : '') + (param.required === true ? '（必填）' : '（可选）'))
  }
  return parts.join('；')
}
