// Durable, append-only JSONL + atomic snapshot persistence owned by the Host adapter.
// Raw evidence is never rewritten or deleted; snapshots only advance derived progress.

import { promises as fs, existsSync } from 'node:fs'
import path from 'node:path'
import { createState, normalizeLoadedState } from '../core/engine.js'
import { generateTypeScript } from '../core/methods.js'

const DAY_MS = 24 * 60 * 60 * 1000
// RV-09: bounded in-memory raw queue / bounded snapshot payloads. Raw logs keep full content.
export const MAX_RAW_QUEUE = 20000
export const SNAPSHOT_FIELD_MAX_CHARS = 1500
export const SNAPSHOT_ARG_STRING_MAX_CHARS = 400

function boundValue(value, maxChars = SNAPSHOT_FIELD_MAX_CHARS) {
  if (value === undefined) return undefined
  let size
  try { size = JSON.stringify(value).length } catch { return { omitted: true, reason: 'unserializable' } }
  if (size <= maxChars) return value
  let preview = ''
  try { preview = JSON.stringify(value).slice(0, Math.min(300, maxChars)) } catch { preview = '' }
  return { omitted: true, bytes: size, preview, note: 'full payload remains in raw/tool-attempts-*.jsonl' }
}

function boundArgs(value, depth = 0) {
  if (typeof value === 'string') return value.length > SNAPSHOT_ARG_STRING_MAX_CHARS ? `${value.slice(0, SNAPSHOT_ARG_STRING_MAX_CHARS)}…[truncated ${value.length - SNAPSHOT_ARG_STRING_MAX_CHARS} chars; full raw args remain in raw logs]` : value
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const head = value.slice(0, 20).map(item => boundArgs(item, depth + 1))
    if (value.length > 20) head.push(`…[${value.length - 20} more items]`)
    return head
  }
  const out = {}
  const keys = Object.keys(value)
  for (const key of keys.slice(0, 40)) out[key] = boundArgs(value[key], depth + 1)
  if (keys.length > 40) out.__truncatedKeys = keys.length - 40
  return out
}

/** Derived snapshot state: heavy tool payloads are bounded; full evidence stays in raw JSONL. */
export function compactSnapshotState(state) {
  const attempts = (state.attempts ?? []).map(a => {
    const copy = { ...a }
    if (copy.value !== undefined) copy.value = boundValue(copy.value)
    if (copy.content !== undefined) copy.content = boundValue(copy.content)
    if (copy.meta !== undefined) copy.meta = boundValue(copy.meta)
    if (copy.argumentsRaw !== undefined) copy.argumentsRaw = boundArgs(copy.argumentsRaw)
    return copy
  })
  const episodes = (state.episodes ?? []).map(ep => {
    if (ep.status === 'open' || ep.analyzed !== true) return ep // open episodes need full data to finalize after restart
    const work = ep.work ?? {}
    return {
      ...ep,
      work: {
        ...work,
        timeline: [],
        rootCalls: (work.rootCalls ?? []).map(call => ({ ...call, argumentsRaw: boundArgs(call.argumentsRaw), argsParsed: boundArgs(call.argsParsed) })),
        toolResults: (work.toolResults ?? []).map(r => ({ ...r, errorMessage: typeof r.errorMessage === 'string' && r.errorMessage.length > 600 ? `${r.errorMessage.slice(0, 600)}…` : r.errorMessage })),
      },
    }
  })
  return { ...state, attempts, episodes }
}

function utcDate(ms) {
  const date = new Date(Number.isFinite(ms) ? ms : 0)
  return date.toISOString().slice(0, 10)
}

export class NeuroMemoryPersistence {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.rawDir = path.join(dataDir, 'raw')
    this.stateDir = path.join(dataDir, 'state')
    this.evolutionDir = path.join(dataDir, 'evolution')
    this.methodsDir = path.join(dataDir, 'methods')
    this.snapshotPath = path.join(this.stateDir, 'snapshot.json')
    this.prevPath = path.join(this.stateDir, 'snapshot.prev.json')
    this.tmpPath = path.join(this.stateDir, 'snapshot.json.tmp')
    this.evolutionPath = path.join(this.evolutionDir, 'evolution.jsonl')
    this.engine = null
    this.rawQueue = []
    this.draining = null
    this.snapshotChain = Promise.resolve()
    // Every flush/snapshot/artifact sync is serialized through this single queue. Without it a
    // real session/flush overlapping the debounced persist could append the same evolution
    // several times. Evolution ids already on disk are tracked so appends are idempotent too.
    this.queue = Promise.resolve()
    this.writtenEvolutionIds = new Set()
    this.evoWritten = 0
    this.evoLoaded = false
    this.lastRawErrorAt = 0
    this.lastSnapshotErrorAt = 0
    this.artifactsWritten = new Map()
    this.lastSavedRev = null
    this.skippedSnapshots = 0
    this.rawDropped = 0
    this.lastRawDropDiagAt = 0
  }

  attach(engine) {
    this.engine = engine
    this.evoWritten = engine.state.evolutions.length
  }

  _diag(message, now = Date.now(), detail) {
    try {
      this.engine?.diagnostic(message, now, detail)
    } catch { /* diagnostics must never throw */ }
  }

  async ensureDirs() {
    for (const dir of [this.dataDir, this.rawDir, this.stateDir, this.evolutionDir, this.methodsDir]) {
      await fs.mkdir(dir, { recursive: true })
    }
  }

  /** Load snapshot, falling back to the previous snapshot, then to an empty state with diagnostics. */
  async loadSnapshot(now = Date.now()) {
    const errors = []
    for (const [file, isPrimary] of [[this.snapshotPath, true], [this.prevPath, false]]) {
      let text
      try {
        text = await fs.readFile(file, 'utf8')
      } catch (error) {
        if (error?.code !== 'ENOENT') errors.push(`${path.basename(file)}: ${error.message}`)
        continue
      }
      try {
        const state = normalizeLoadedState(JSON.parse(text))
        return { state, source: path.basename(file), errors, primaryFailed: !isPrimary && errors.length > 0 }
      } catch (error) {
        errors.push(`${path.basename(file)}: ${error.message}`)
      }
    }
    return { state: null, source: 'empty', errors, primaryFailed: false }
  }

  async _readJsonl(file, onRecord, onCorrupt) {
    let text
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return 0
      throw error
    }
    const lines = text.split('\n')
    let count = 0
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const record = JSON.parse(line)
        await onRecord(record)
        count += 1
      } catch (error) {
        onCorrupt(i + 1, error)
      }
    }
    return count
  }

  /**
   * Replay raw logs after the snapshot cursor. Attempts are replayed before events so episode
   * finalization sees complete tool observations. Truncated/corrupt lines are skipped with diagnostics.
   */
  async replayTail(engine, now = () => Date.now()) {
    this.attach(engine)
    const result = { attempts: 0, events: 0, corruptLines: 0, duplicates: 0, files: [] }
    let rawFiles = []
    try {
      rawFiles = (await fs.readdir(this.rawDir)).filter(name => name.endsWith('.jsonl')).sort()
    } catch { rawFiles = [] }
    const attemptFiles = rawFiles.filter(name => name.startsWith('tool-attempts-'))
    const eventFiles = rawFiles.filter(name => name.startsWith('session-events-'))
    result.files = [...attemptFiles, ...eventFiles]
    const onCorrupt = (kind, name) => (lineNo, error) => {
      result.corruptLines += 1
      this._diag(`原始日志${kind}损坏行已跳过并保留其余记录：${name} 第 ${lineNo} 行（${String(error?.message ?? error).slice(0, 160)}）`, now())
    }
    for (const name of attemptFiles) {
      try {
        await this._readJsonl(path.join(this.rawDir, name), async record => {
          if (!record || record.kind !== 'tool-attempt' || typeof record.id !== 'string') return
          if (engine.state.rawCursor.attempts[record.id] === 'final') { result.duplicates += 1; return }
          // Use the original observation time so a rebuild reproduces the same policy/occurrence timeline.
          const stamp = [record.observedAt, record.endedAt, record.startedAt].find(Number.isFinite)
          const accepted = engine.ingestAttempt(record, Number.isFinite(stamp) ? stamp : now())
          if (accepted?.accepted) result.attempts += 1
        }, onCorrupt('工具观测', name))
      } catch (error) {
        this._diag(`读取原始工具观测日志失败：${name}（${error.message}）`, now())
      }
    }
    for (const name of eventFiles) {
      try {
        await this._readJsonl(path.join(this.rawDir, name), async record => {
          if (!record || record.kind !== 'session-event') return
          const stamp = [record.observedAt, record.time].find(Number.isFinite)
          const res = engine.ingestEvent(record, Number.isFinite(stamp) ? stamp : now())
          if (res.duplicate) result.duplicates += 1
          else if (res.accepted) result.events += 1
        }, onCorrupt('会话事件', name))
      } catch (error) {
        this._diag(`读取原始会话事件日志失败：${name}（${error.message}）`, now())
      }
    }
    // Align with the evolution ids already on disk so a rebuilt/replayed state never duplicates
    // audit lines, while genuinely new evolutions are still appended exactly once.
    this.writtenEvolutionIds = await this._readEvolutionIds()
    let prefix = 0
    while (prefix < engine.state.evolutions.length && this.writtenEvolutionIds.has(engine.state.evolutions[prefix].id)) prefix += 1
    this.evoWritten = prefix
    return result
  }

  async _readEvolutionIds() {
    const ids = new Set()
    try {
      const text = await fs.readFile(this.evolutionPath, 'utf8')
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          if (parsed && typeof parsed.id === 'string') ids.add(parsed.id)
        } catch { /* a corrupted audit line is ignored for dedupe; disk content is never rewritten */ }
      }
    } catch { /* file does not exist yet */ }
    return ids
  }

  appendRawEvent(record) {
    if (!record || record.kind !== 'session-event') return
    let line
    try {
      line = JSON.stringify(record)
    } catch (error) {
      this._diag(`原始事件序列化失败：${error.message}`)
      return
    }
    const file = path.join(this.rawDir, `session-events-${utcDate(record.observedAt ?? record.time)}.jsonl`)
    this.rawQueue.push({ file, line: `${line}\n` })
    this._boundRawQueue()
    this._kickDrain()
  }

  /** RV-09: a persistently failing disk must not grow the in-memory queue without bound. */
  _boundRawQueue() {
    while (this.rawQueue.length > MAX_RAW_QUEUE) {
      this.rawQueue.shift()
      this.rawDropped += 1
    }
    if (this.rawDropped > 0) {
      const now = Date.now()
      if (now - this.lastRawDropDiagAt > 30000) {
        this.lastRawDropDiagAt = now
        this._diag(`原始日志写盘持续失败：内存队列已达上限 ${MAX_RAW_QUEUE}，累计丢弃最旧的 ${this.rawDropped} 条待写记录（诊断计数保留；恢复写盘后新记录继续落盘）`, now)
      }
    }
  }

  appendRawAttempt(record) {
    if (!record || record.kind !== 'tool-attempt') return
    let line
    try {
      line = JSON.stringify(record)
    } catch (error) {
      this._diag(`工具观测序列化失败：${error.message}`)
      return
    }
    const file = path.join(this.rawDir, `tool-attempts-${utcDate(record.observedAt ?? record.startedAt ?? record.endedAt)}.jsonl`)
    this.rawQueue.push({ file, line: `${line}\n` })
    this._boundRawQueue()
    this._kickDrain()
  }

  _kickDrain() {
    if (this.draining) return this.draining
    this.draining = this._drainLoop().finally(() => { this.draining = null })
    return this.draining
  }

  async _drainLoop() {
    try {
      await fs.mkdir(this.rawDir, { recursive: true })
    } catch (error) {
      this._diag(`创建原始日志目录失败：${error.message}`)
      return
    }
    while (this.rawQueue.length > 0) {
      const item = this.rawQueue[0]
      try {
        await fs.appendFile(item.file, item.line, 'utf8')
        this.rawQueue.shift()
      } catch (error) {
        const now = Date.now()
        if (now - this.lastRawErrorAt > 30000) {
          this.lastRawErrorAt = now
          this._diag(`原始日志追加失败（保留内存队列待下次 flush/巡检重试）：${error.message}`, now)
        }
        break
      }
    }
  }

  /** Wait until currently queued raw lines are on disk (or a write error was recorded). */
  async drainRaw() {
    if (this.draining) await this.draining.catch(() => {})
    if (this.rawQueue.length > 0) await this._kickDrain().catch(() => {})
    return this.rawQueue.length === 0
  }

  async _appendEvolutions() {
    if (!this.engine) return
    const evolutions = this.engine.state.evolutions
    let pending = evolutions.filter(e => !this.writtenEvolutionIds.has(e.id))
    if (pending.length === 0) {
      this.evoWritten = evolutions.length
      return
    }
    try {
      await fs.mkdir(this.evolutionDir, { recursive: true })
      // Re-read ids on disk right before appending: even an uncertain earlier partial append
      // or an out-of-band writer can never cause the same EvolutionEvent id to be written twice.
      const diskIds = await this._readEvolutionIds()
      for (const id of diskIds) this.writtenEvolutionIds.add(id)
      pending = evolutions.filter(e => !this.writtenEvolutionIds.has(e.id))
      if (pending.length > 0) {
        const text = pending.map(e => JSON.stringify(e)).join('\n') + '\n'
        await fs.appendFile(this.evolutionPath, text, 'utf8')
        for (const e of pending) this.writtenEvolutionIds.add(e.id)
      }
      let prefix = 0
      while (prefix < evolutions.length && this.writtenEvolutionIds.has(evolutions[prefix].id)) prefix += 1
      this.evoWritten = prefix
    } catch (error) {
      if (Date.now() - (this.lastEvoErrorAt ?? 0) > 30000) {
        this.lastEvoErrorAt = Date.now()
        this._diag(`进化日志追加失败（下次 flush/巡检重试）：${error.message}`)
      }
    }
  }

  async _writeSnapshot(now) {
    if (!this.engine) return false
    const state = this.engine.state
    try {
      await fs.mkdir(this.stateDir, { recursive: true })
      // RV-09: derived snapshot only — bulky tool values/content/args are bounded; raw JSONL holds full evidence.
      const json = JSON.stringify(compactSnapshotState(state))
      if (existsSync(this.snapshotPath)) {
        try { await fs.copyFile(this.snapshotPath, this.prevPath) } catch { /* prev is best effort */ }
      }
      const handle = await fs.open(this.tmpPath, 'w')
      try {
        await handle.writeFile(json, 'utf8')
        await handle.sync()
      } finally {
        await handle.close()
      }
      await fs.rename(this.tmpPath, this.snapshotPath)
      this.lastSnapshotRev = state.rev
      this.lastSavedRev = state.rev
      this.snapshotWrites = (this.snapshotWrites ?? 0) + 1
      return true
    } catch (error) {
      if (Date.now() - this.lastSnapshotErrorAt > 30000) {
        this.lastSnapshotErrorAt = Date.now()
        this._diag(`快照写入失败（保留内存态，下次 flush/巡检重试）：${error.message}`, now)
      }
      return false
    }
  }

  /** Enqueue a persistence task on the single serial queue; never rejects. */
  _enqueue(task, label = 'persistence') {
    const run = this.queue.then(task, task).catch(error => {
      this._diag(`${label} 队列任务失败：${error?.message ?? error}`)
      return undefined
    })
    this.queue = run
    return run
  }

  /** Serialize snapshot writes through the shared queue; resolves when the snapshot is written. */
  snapshot(now = Date.now()) {
    return this._enqueue(() => this._writeSnapshot(now), 'snapshot')
  }

  /** Public serialized artifact sync (safe to call concurrently with flush). */
  syncMethodArtifacts() {
    return this._enqueue(() => this._syncMethodArtifactsOnce(), 'syncMethodArtifacts')
  }

  /** Persist generated TS artifacts for every method policy that has a MethodSpec. */
  async _syncMethodArtifactsOnce() {
    if (!this.engine) return
    for (const policy of this.engine.state.policies) {
      if (policy.kind !== 'method' || !policy.methodSpec) continue
      const spec = policy.methodSpec
      const key = `${spec.experienceId}:v${spec.version}:${spec.tsHash}`
      if (this.artifactsWritten.get(key)) continue
      try {
        const ts = generateTypeScript(spec)
        const tsPath = path.join(this.dataDir, spec.tsFile)
        await fs.mkdir(path.dirname(tsPath), { recursive: true })
        let existing = null
        try { existing = await fs.readFile(tsPath, 'utf8') } catch { existing = null }
        if (existing !== ts) await fs.writeFile(tsPath, ts, 'utf8')
        const metaPath = tsPath.replace(/\.ts$/, '.json')
        const metadata = {
          id: spec.id, experienceId: spec.experienceId, name: spec.name, exportName: spec.exportName,
          version: spec.version, tsFile: spec.tsFile, tsHash: spec.tsHash, registeredToolName: spec.registeredToolName,
          params: spec.params, steps: spec.steps, sourceOccurrenceIds: spec.sourceOccurrenceIds,
          policyId: policy.id, policyVersion: policy.version, createdAt: policy.createdAt, trial: policy.trial,
        }
        await fs.writeFile(metaPath, JSON.stringify(metadata, null, 2), 'utf8')
        this.artifactsWritten.set(key, true)
      } catch (error) {
        this._diag(`方法 TS 产物写入失败：${spec.tsFile}（${error.message}）`)
      }
    }
  }

  /** Flush everything that can be persisted. Concurrent callers are queued, never interleaved. */
  flush(now = Date.now()) {
    return this._enqueue(async () => {
      try {
        await this.drainRaw()
        await this._appendEvolutions()
        await this._syncMethodArtifactsOnce()
        // RV-09 dirty check: idle sweeps with unchanged rev do not rewrite the whole snapshot.
        if (this.lastSavedRev === this.engine?.state?.rev && existsSync(this.snapshotPath)) {
          this.skippedSnapshots += 1
          // Keep snapshot.prev.json available as a recovery copy without re-serializing state.
          if (!existsSync(this.prevPath)) { try { await fs.copyFile(this.snapshotPath, this.prevPath) } catch { /* best effort */ } }
        } else {
          await this._writeSnapshot(now)
        }
      } catch (error) {
        this._diag(`flush 失败：${error?.message ?? error}`, now)
      }
    }, 'flush')
  }
}

/** Resolve the data directory from config/env exactly as the spec defines. */
export function resolveDataDir(config, env = process.env, homedir = () => '') {
  if (config && typeof config.dataDir === 'string' && config.dataDir.trim()) return path.resolve(config.dataDir)
  if (env.NEURO_MEMORY_DATA_DIR && env.NEURO_MEMORY_DATA_DIR.trim()) return path.resolve(env.NEURO_MEMORY_DATA_DIR)
  const home = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME : path.join(homedir(), '.dsh')
  return path.join(home, 'neuro-memory')
}

export { createState, DAY_MS }
