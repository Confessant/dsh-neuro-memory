// Versioned, hash-verified playbook store. Only this directory is writable by the agent's
// self-modification logic; DSH source/plugins and neuro-memory data are never touched here.
import fs from 'node:fs'
import path from 'node:path'
import { atomicWrite, atomicWriteJson, ensureDir, readJsonSafe, sha256, iso, truncate } from './util.mjs'

export const SEED_PLAYBOOK = `# 常驻 Agent 工作手册

## 角色
我是一个独立于 DSH 桌面窗口运行的常驻复盘 Agent。我只观察神经记忆插件暴露的增量事件，提炼风险与建议，并维护这份只属于我自己的工作手册。

## 观察
1. 只依据本轮提供的新事件与统计，不臆造未提供的事实。
2. 区分一次性工具失败与反复出现的教训，优先关注造成返工、限制或误判的模式。
3. 没有新事件时，只做轻量自检，不重复旧结论。

## 风险与建议
1. 每条风险都应能对应到具体事件 id 或统计指标。
2. 建议要可执行、可验证，优先防止同类问题复发。
3. 证据不足时明确写“不确定”，不夸大结论。

## 自我改写
1. 只有当新证据表明当前手册的某条规则缺失或失效时，才在 playbookUpdate 中提出改写。
2. 改写须保留 Markdown 标题与至少三个二级分节，内容简短、可执行。
3. 没有足够证据时 playbookUpdate 用 null。

## 边界
- 我只可改写自己的工作手册；绝不修改 DSH 源码、插件代码、用户文件或神经记忆数据。
`

export class PlaybookError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'PlaybookError'
    this.code = code
    this.details = details
  }
}

export function validatePlaybook(content, { minChars = 120, maxChars = 6000 } = {}) {
  const reasons = []
  if (typeof content !== 'string') return ['not_a_string']
  const text = content.trim()
  if (text.length < minChars) reasons.push('too_short')
  if (text.length > maxChars) reasons.push('too_long')
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) reasons.push('control_characters')
  if (!/^# \S/m.test(text)) reasons.push('missing_markdown_title')
  const sections = (text.match(/^## \S/gm) || []).length
  if (sections < 2) reasons.push('need_at_least_two_sections')
  if (text.includes('```')) reasons.push('code_fences_not_allowed')
  if (/<\/?(?:script|iframe|object|embed)\b/i.test(text)) reasons.push('html_not_allowed')
  return reasons
}

export class PlaybookStore {
  constructor({ dir, now = () => Date.now(), limits = {} }) {
    this.dir = dir
    this.versionsDir = path.join(dir, 'versions')
    this.activeFile = path.join(dir, 'active.json')
    this.now = now
    this.limits = { minChars: limits.minChars ?? 120, maxChars: limits.maxChars ?? 6000 }
  }

  versionFile(version) {
    return path.join(this.versionsDir, `${version}.md`)
  }

  metaFile(version) {
    return path.join(this.versionsDir, `${version}.json`)
  }

  listVersionNumbers() {
    if (!fs.existsSync(this.versionsDir)) return []
    return fs.readdirSync(this.versionsDir)
      .map(name => /^v(\d+)\.md$/.exec(name))
      .filter(Boolean)
      .map(match => Number(match[1]))
      .sort((a, b) => a - b)
  }

  formatVersion(n) {
    return `v${String(n).padStart(4, '0')}`
  }

  readMeta(version) {
    const r = readJsonSafe(this.metaFile(version))
    if (!r.ok) throw new PlaybookError('version_meta_missing', `metadata for ${version} is unreadable: ${r.error?.message ?? 'error'}`)
    return r.value
  }

  // Turns the seed/manual text into v0001 and activates it. If an active pointer already exists
  // this validates and returns it (throwing PlaybookError when integrity is broken).
  init(seed = SEED_PLAYBOOK) {
    ensureDir(this.versionsDir)
    ensureDir(this.dir)
    if (fs.existsSync(this.activeFile)) return this.getActive()
    const reasons = validatePlaybook(seed, this.limits)
    if (reasons.length) throw new PlaybookError('invalid_seed', `seed playbook invalid: ${reasons.join(',')}`, { reasons })
    const meta = this.createVersion({ content: seed, reason: 'initial seed playbook', source: 'seed', parentVersion: null })
    this.activate(meta)
    return this.getActive()
  }

  normalize(content) {
    return `${String(content).trim()}\n`
  }

  createVersion({ content, reason, source = 'model', parentVersion = null }) {
    const normalized = this.normalize(content)
    const reasons = validatePlaybook(normalized, this.limits)
    if (reasons.length) throw new PlaybookError('invalid_playbook', `playbook validation failed: ${reasons.join(',')}`, { reasons })
    ensureDir(this.versionsDir)
    const nums = this.listVersionNumbers()
    const next = (nums.length ? nums[nums.length - 1] : 0) + 1
    const version = this.formatVersion(next)
    const hash = sha256(normalized)
    const meta = {
      version,
      file: `versions/${version}.md`,
      sha256: hash,
      bytes: Buffer.byteLength(normalized, 'utf8'),
      chars: normalized.trim().length,
      createdAt: iso(this.now()),
      createdAtMs: this.now(),
      source,
      reason: truncate(reason ?? '', 600),
      parentVersion,
    }
    // 'wx' guarantees an existing version snapshot can never be overwritten.
    fs.writeFileSync(this.versionFile(version), normalized, { encoding: 'utf8', flag: 'wx' })
    atomicWriteJson(this.metaFile(version), meta)
    return meta
  }

  activate(meta, { reason, source } = {}) {
    const pointer = {
      version: meta.version,
      file: `versions/${meta.version}.md`,
      sha256: meta.sha256,
      activatedAt: iso(this.now()),
      activatedAtMs: this.now(),
      reason: truncate(reason ?? meta.reason ?? '', 600),
      source: source ?? meta.source ?? 'unknown',
    }
    atomicWriteJson(this.activeFile, pointer)
    return pointer
  }

  getVersion(version) {
    const meta = this.readMeta(version)
    const file = this.versionFile(version)
    let content
    try {
      content = fs.readFileSync(file, 'utf8')
    } catch (error) {
      throw new PlaybookError('version_missing', `${version} content is unreadable: ${error.message}`)
    }
    const actual = sha256(content)
    if (actual !== meta.sha256) {
      throw new PlaybookError('version_hash_mismatch', `${version} content sha256 ${actual.slice(0, 12)} != recorded ${String(meta.sha256).slice(0, 12)}`)
    }
    const reasons = validatePlaybook(content, this.limits)
    if (reasons.length) throw new PlaybookError('version_invalid', `${version} fails validation: ${reasons.join(',')}`, { reasons })
    return { meta, content }
  }

  getActive() {
    const r = readJsonSafe(this.activeFile)
    if (!r.ok) throw new PlaybookError('active_pointer_unreadable', `active.json unreadable: ${r.error?.message ?? 'error'}`)
    const pointer = r.value
    if (!pointer || typeof pointer.version !== 'string') throw new PlaybookError('active_pointer_invalid', 'active.json has no version')
    const { meta, content } = this.getVersion(pointer.version)
    if (pointer.sha256 !== meta.sha256) throw new PlaybookError('active_pointer_hash_mismatch', `active.json sha256 differs from ${pointer.version} metadata`)
    // Also compare the raw active file on disk so manual edits to active.json are noticed.
    const actual = sha256(content)
    if (pointer.sha256 !== actual) throw new PlaybookError('active_hash_mismatch', `active.json sha256 differs from content of ${pointer.version}`)
    return { pointer, meta, content }
  }

  // Apply a full replacement (model or manual). Returns metadata + old/new hashes.
  apply({ content, reason, source = 'model' }) {
    let previous = null
    try { previous = this.getActive() } catch { previous = null }
    const meta = this.createVersion({
      content,
      reason,
      source,
      parentVersion: previous?.meta?.version ?? null,
    })
    const pointer = this.activate(meta, { reason, source })
    return {
      meta,
      pointer,
      previousVersion: previous?.meta?.version ?? null,
      previousHash: previous?.meta?.sha256 ?? null,
    }
  }

  // Roll back by switching the active pointer to an existing, hash-valid snapshot. No version
  // is deleted and no file is rewritten, so the rollback itself is auditable in the journal.
  rollbackTo(version, { reason = 'manual rollback', source = 'manual' } = {}) {
    const { meta, content } = this.getVersion(version)
    const pointer = this.activate(meta, { reason, source })
    return { meta, pointer, content }
  }

  findValidFallback(preferredVersion = null) {
    const nums = this.listVersionNumbers().reverse()
    const order = []
    if (preferredVersion) {
      // Never fall forward to a version that a previous evaluation already rolled back:
      // only the preferred (last known good) snapshot and strictly older ones are eligible.
      order.push(preferredVersion)
      const matched = /^v(\d+)$/.exec(preferredVersion)
      const preferredNum = matched ? Number(matched[1]) : -1
      for (const n of nums) if (n < preferredNum) order.push(this.formatVersion(n))
    } else {
      for (const n of nums) order.push(this.formatVersion(n))
    }
    for (const version of order) {
      try {
        const { meta, content } = this.getVersion(version)
        return { meta, content }
      } catch { /* try next older snapshot */ }
    }
    return null
  }
}
