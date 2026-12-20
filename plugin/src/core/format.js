// Display formatting. Storage always keeps raw milliseconds; labels are derived only here.

export function formatDuration(ms) {
  const value = Number.isFinite(ms) ? Math.max(0, ms) : 0
  if (value < 1000) return '0 秒'
  if (value < 60_000) return `${Math.round(value / 1000)} 秒`
  if (value < 3_600_000) return `${Math.round(value / 60_000)} 分`
  const hours = value / 3_600_000
  return `${hours >= 100 ? Math.round(hours) : hours.toFixed(1)} 小时`
}

export function formatTaskAmount(count) {
  return `${Number.isFinite(count) ? count : 0} 个任务`
}

export function formatReworkLabel(reworkMs, redoCount, redoTargets) {
  const targets = Array.isArray(redoTargets) ? redoTargets.length : 0
  if (!redoCount && !targets) return ''
  return `${redoCount} 次重做${targets ? ` · ${targets} 个目标` : ''}`
}

export function formatRedoLabel(redoCount, redoTargets) {
  return formatReworkLabel(0, redoCount ?? 0, redoTargets ?? [])
}

export function penaltyLevelLabel(level) {
  return { remember: '添加记忆级', restrict: '限制级' }[level] ?? String(level ?? '')
}

export function experienceLevelLabel(level) {
  return { prompt: '提示词级', method: '带参 TS 方法级', uncollected: '不收束' }[level] ?? String(level ?? '')
}

export function formatClock(ms) {
  const date = new Date(Number.isFinite(ms) ? ms : 0)
  const pad = n => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
