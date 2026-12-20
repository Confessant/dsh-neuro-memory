// Text normalization, task-kind inference, tool classification and small parsers.
// Everything here is deterministic and language-light: only explicit textual signals.

import { TASK_KIND_RULES_VERSION } from './constants.js'
import { isPlainObject, isScalar, truncateChars, firstLine, fnv1a } from './util.js'

export function isOwnToolName(name) {
  return typeof name === 'string' && name.startsWith('neuro_')
}

export function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

export function messageText(message) {
  if (!message || typeof message !== 'object') return ''
  return extractText(message.content)
}

export function messageToolCalls(message) {
  if (!message || !Array.isArray(message.content)) return []
  return message.content.filter(block => block && (block.type === 'tool-call' || block.type === 'tool_call'))
}

export function parseArgs(raw) {
  if (isPlainObject(raw)) return raw
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed
  } catch {
    return null
  }
}

/** Sum every finite numeric leaf of a usage object (input/output/reasoning/... tokens). */
export function sumUsage(usage) {
  if (!usage || typeof usage !== 'object') return 0
  let total = 0
  for (const value of Object.values(usage)) {
    if (typeof value === 'number' && Number.isFinite(value)) total += value
    else if (value && typeof value === 'object') total += sumUsage(value)
  }
  return total
}

const POLITE_PREFIX = /^(?:请(?:你|帮忙)?|麻烦(?:你)?|帮我|帮忙|能不能|能否|可以|劳驾|拜托)[\s，,、:：]*/u

/** Base task-kind text derived from the first real user message (inference, not a quote). */
export function deriveTaskKindBase(text) {
  let value = String(text ?? '').trim().toLowerCase()
  for (let i = 0; i < 3; i += 1) {
    const next = value.replace(POLITE_PREFIX, '')
    if (next === value) break
    value = next
  }
  // UUIDs, ISO dates, versions, long digit runs, numbers with units, plain numbers → '#'
  value = value.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '#')
  value = value.replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g, '#')
  value = value.replace(/\d{4}[-/年]\d{1,2}月?/g, '#')
  value = value.replace(/v?\d+(?:\.\d+)+/g, '#')
  value = value.replace(/\d+(?:\.\d+)?/g, '#')
  value = value.replace(/#+/g, '#')
  const sentence = value.split(/[。！？；!?;\n\r]/u).map(s => s.trim()).find(s => s.length > 0) ?? ''
  return Array.from(sentence).slice(0, 24).join('').trim()
}

export function deriveTaskKind(base, toolFeatures) {
  const features = Array.isArray(toolFeatures) ? toolFeatures.filter(Boolean) : []
  return `${base || '未分类任务'}|${features.join('+')}`
}

export function taskKindOfCohort(cohortKey) {
  if (typeof cohortKey !== 'string') return ''
  const at = cohortKey.lastIndexOf('|')
  return at >= 0 ? cohortKey.slice(0, at) : cohortKey
}

export function cohortKeyOf(taskKind, scaleBucket) {
  return `${taskKind}|${scaleBucket}`
}

/** Explicit quantity in the user message such as 「3 份」「4 次」「2 个文件」. */
export function extractUnits(text) {
  const value = String(text ?? '')
  const match = value.match(/(\d+|[一二两三四五六七八九十]+)\s*(份|次|个文件|个|篇|张|条|页|章|项|家|人|天|周|小时|封|套|段|组|轮|遍)/u)
  if (!match) return null
  return match[0].trim().replace(/\s+/g, ' ')
}

export function unitsNumber(units) {
  if (typeof units !== 'string') return null
  const m = units.match(/^(\d+)/)
  if (m) return Number(m[1])
  const zh = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
  const ch = units[0]
  return zh[ch] ?? null
}

const WRITE_TOOL = /(write|edit|patch|replace|create|delete|remove|move|rename|append|save|bash|pwsh|shell|exec|run|terminal|command|generate|build|export|apply)/i
const READ_TOOL = /(read|glob|grep|search|list|view|show|get|cat|find|stat|inspect|query)/i

/** Write / modify / delete / move / execute class tools are counted as redo actions. */
export function isModifyingTool(name) {
  if (typeof name !== 'string' || isOwnToolName(name)) return false
  if (WRITE_TOOL.test(name)) return true
  if (READ_TOOL.test(name)) return false
  return false
}

const PATH_KEYS = ['path', 'file', 'filePath', 'file_path', 'filename', 'target', 'targetPath', 'destination', 'dest', 'source', 'src', 'dir', 'directory']
const COMMAND_KEYS = ['command', 'cmd', 'script', 'query', 'pattern']

/** A stable, safe target identity of a tool call: path / command / parameter slot. */
export function targetOfCall(toolName, args) {
  if (isPlainObject(args)) {
    for (const key of PATH_KEYS) {
      if (typeof args[key] === 'string' && args[key].trim()) return `${args[key].trim()}`
    }
    for (const key of COMMAND_KEYS) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        const normalized = args[key].trim().replace(/\s+/g, ' ')
        return `${key}:${normalized.length > 80 ? normalized.slice(0, 80) : normalized}`
      }
    }
    const keys = Object.keys(args).sort()
    if (keys.length > 0) {
      const compact = JSON.stringify(args)
      return `${toolName}(${compact.length > 120 ? `${compact.slice(0, 120)}…` : compact})`
    }
  }
  return toolName
}

/** Normalized error text used only for signature clustering; the original stays in evidence. */
export function normalizeErrorSignature(message) {
  const line = firstLine(message).toLowerCase()
  return line
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .slice(0, 80)
}

/**
 * Canonical form of a user complaint, used ONLY to decide whether two pushbacks are the same
 * complaint for penalty clustering. The original quote is always kept in title/consequence/evidence.
 * NFKC folds full-width/half-width and compatibility forms, lowercase folds Latin case, and
 * punctuation, separators and control/invisible characters are dropped. Repetition adverbs
 * ("又/还是/仍然/…") mark a repeat of the same complaint rather than a new complaint, so they are
 * dropped too; content words, numbers, negations and quoted values are never removed or reordered.
 */
export function normalizeRejectionComplaint(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\p{C}]+/gu, '')
    .replace(/还是|仍然|依然|再次|一再|又/gu, '')
}

export function firstSentence(text, maxChars = 30) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim()
  const sentence = line.split(/[。！？!?；;\n\r]/u).map(s => s.trim()).find(Boolean) ?? line
  const truncated = truncateChars(sentence, maxChars)
  return truncated.truncated ? `${Array.from(sentence).slice(0, maxChars).join('')}…` : truncated.text
}

export function sanitizeIdentifier(text, maxLen = 40) {
  const cleaned = String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  if (!cleaned) return 'method'
  const clipped = cleaned.slice(0, maxLen).replace(/_+$/g, '')
  return /^[a-z]/.test(clipped) ? clipped : `m_${clipped}`
}

export function toPascal(identifier) {
  return String(identifier ?? '')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

export function toCamel(key) {
  const pascal = toPascal(key)
  return pascal ? pascal.charAt(0).toLowerCase() + pascal.slice(1) : 'param'
}

/** Stable hash of a request used for receipt ids. */
export function shortHash(text, length = 8) {
  return fnv1a(text).slice(0, length)
}

/** Tool argument keys that can safely form machine-checkable argument patterns. */
export const SAFE_ARG_KEYS = new Set([
  'path', 'file', 'filePath', 'file_path', 'filename', 'target', 'targetPath', 'directory', 'dir',
  'command', 'cmd', 'query', 'pattern', 'template', 'format', 'ext', 'extension', 'name', 'title',
  'field', 'fields', 'sheet', 'table', 'key', 'id', 'action', 'mode',
])

export function extractSafeArgPatterns(args, limit = 3) {
  const patterns = []
  if (!isPlainObject(args)) return patterns
  for (const key of Object.keys(args)) {
    if (patterns.length >= limit) break
    if (!SAFE_ARG_KEYS.has(key)) continue
    const value = args[key]
    if (!isScalar(value)) continue
    const str = String(value).trim()
    if (str.length === 0 || str.length > 80) continue
    patterns.push({ path: key, op: str.length <= 48 ? 'equals' : 'contains', value: str })
  }
  return patterns
}

export function matchArgPatterns(args, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return true
  if (!isPlainObject(args)) return false
  for (const pattern of patterns) {
    const value = args[pattern?.path]
    if (value === undefined || value === null) return false
    const str = String(value)
    if (pattern.op === 'equals' && str !== String(pattern.value)) return false
    if (pattern.op === 'contains' && !str.includes(String(pattern.value))) return false
  }
  return true
}

export function textMatchesAll(patterns, args) {
  return matchArgPatterns(args, patterns)
}
