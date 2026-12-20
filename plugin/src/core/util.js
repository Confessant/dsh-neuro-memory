// Small deterministic helpers used across the pure core.

/** FNV-1a 32-bit hash rendered as 8 lowercase hex chars. Deterministic, no crypto dependency. */
export function fnv1a(text) {
  const input = String(text)
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/**
 * FNV-1a 64-bit hash rendered as 16 lowercase hex chars. Pure JS (BigInt), deterministic and
 * independent of time, randomness or host APIs. Iterates Unicode code points so CJK text and
 * astral characters hash consistently; the canonical input is normalized by the caller.
 */
export function fnv1a64(text) {
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (const char of String(text)) {
    hash ^= BigInt(char.codePointAt(0))
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

/** JSON deep clone for JSON-shaped data only (drops undefined). */
export function cloneJson(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isScalar(value) {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

export function deepEqual(a, b) {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) if (!deepEqual(a[i], b[i])) return false
    return true
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a).sort()
    const kb = Object.keys(b).sort()
    if (ka.length !== kb.length) return false
    for (let i = 0; i < ka.length; i += 1) {
      if (ka[i] !== kb[i]) return false
      if (!deepEqual(a[ka[i]], b[ka[i]])) return false
    }
    return true
  }
  return false
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function roundTo(value, digits = 6) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

export function pickDefined(object) {
  const out = {}
  if (!isPlainObject(object)) return out
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

/** Truncate by Unicode code points so Chinese text never splits a surrogate pair. */
export function truncateChars(text, maxChars) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= maxChars) return { text: chars.join(''), truncated: false }
  return { text: `${chars.slice(0, maxChars).join('')}…`, truncated: true }
}

export function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).map(line => line.trim()).find(line => line.length > 0) ?? ''
}

/** Truncate a preview from head and tail, marking truncation, keeping original seq outside. */
export function previewText(text, head = 320, tail = 80) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length <= head + tail + 1) return { text: chars.join(''), truncated: false }
  return {
    text: `${chars.slice(0, head).join('')}…${chars.slice(chars.length - tail).join('')}`,
    truncated: true,
  }
}

export function safeStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function uniquePush(list, value) {
  if (!list.includes(value)) list.push(value)
  return list
}
