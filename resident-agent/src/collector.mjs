// Incremental collector for neuro-memory's snapshot.json, append-only raw session logs and
// evolution.jsonl. It keeps its own byte cursors + id fingerprints in state.json and never
// re-ingests the whole conversation history after the first baseline.
import fs from 'node:fs'
import path from 'node:path'
import { sha256, sleep, truncate, iso } from './util.mjs'

const EMPTY_METRICS = {
  conversations: 0, episodes: 0, completedEpisodes: 0, pushbacks: 0, penalties: 0,
  penaltyOccurrences: 0, experiences: 0, policies: 0, activePolicies: 0, evolutions: 0,
  adverseRate: 0, snapshotRev: null,
}
const SEEN_TYPES = ['conversations', 'penalties', 'experiences', 'policies', 'pushbacks', 'evolutions']
const MAX_SEEN_PER_TYPE = 5000

function readRange(file, offset, length) {
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(length)
    const n = fs.readSync(fd, buf, 0, length, offset)
    return buf.subarray(0, n)
  } finally {
    fs.closeSync(fd)
  }
}

function hashPrefix(file, len) {
  if (!len) return ''
  return sha256(readRange(file, 0, len))
}

function lastCompleteLineOffset(file, size) {
  if (size <= 0) return 0
  const tailLen = Math.min(size, 256 * 1024)
  const tail = readRange(file, size - tailLen, tailLen)
  if (tail.length && tail[tail.length - 1] === 0x0a) return size
  const idx = tail.lastIndexOf(0x0a)
  if (idx >= 0) return size - tailLen + idx + 1
  return size - tailLen > 0 ? size : 0 // a single giant partial line: don't replay from its middle
}

function countBy(items, keyFn) {
  const out = {}
  for (const item of items) {
    const k = keyFn(item)
    out[k] = (out[k] ?? 0) + 1
  }
  return out
}

export function computeMetrics(snapshot) {
  const episodes = Array.isArray(snapshot.episodes) ? snapshot.episodes : []
  const completedEpisodes = episodes.filter(e => e && e.status === 'completed').length
  const pushbacks = Array.isArray(snapshot.pushbacks) ? snapshot.pushbacks.length : 0
  const penalties = Array.isArray(snapshot.penalties) ? snapshot.penalties : []
  const penaltyOccurrences = penalties.reduce((sum, p) => sum + (Number(p?.occurrenceCount) || 1), 0)
  const policies = Array.isArray(snapshot.policies) ? snapshot.policies : []
  return {
    conversations: Array.isArray(snapshot.conversations) ? snapshot.conversations.length : 0,
    episodes: episodes.length,
    completedEpisodes,
    pushbacks,
    penalties: penalties.length,
    penaltyOccurrences,
    experiences: Array.isArray(snapshot.experiences) ? snapshot.experiences.length : 0,
    policies: policies.length,
    activePolicies: policies.filter(p => p && p.active === true).length,
    evolutions: Array.isArray(snapshot.evolutions) ? snapshot.evolutions.length : 0,
    adverseRate: (pushbacks + penalties.length) / Math.max(1, completedEpisodes),
    snapshotRev: snapshot.rev ?? null,
  }
}

export class Collector {
  constructor({ cfg, journal, diag, now = () => Date.now() }) {
    this.cfg = cfg
    this.sources = cfg.sources
    this.inbox = cfg.inbox
    this.journal = journal
    this.diag = diag
    this.now = now
  }

  trunc(v, n = this.inbox.maxFieldChars) {
    return truncate(v, n)
  }

  specs() {
    const t = v => this.trunc(v)
    return [
      {
        name: 'conversations', newKind: 'new_conversation', changedKind: null,
        fp: c => `${c.lastEventAt ?? ''}|${c.taskAmount ?? ''}|${c.title ?? ''}`,
        title: c => `新会话：${t(c.title ?? c.id)}`,
        detail: c => ({ id: c.id, title: t(c.title), origin: c.origin ?? null, parentSession: c.parentSession ?? null, agentPreset: c.agentPreset ?? null, startedAt: c.startedAt ?? null, taskAmount: c.taskAmount ?? 0 }),
      },
      {
        name: 'penalties', newKind: 'new_penalty', changedKind: 'penalty_updated',
        fp: p => `${p.updatedAt ?? ''}|${p.status ?? ''}|${p.level ?? ''}|${p.occurrenceCount ?? ''}`,
        title: p => `新惩罚点：${t(p.title ?? p.id)}`,
        detail: p => ({ id: p.id, title: t(p.title), kind: p.kind ?? null, level: p.level ?? null, status: p.status ?? null, occurrenceCount: p.occurrenceCount ?? null, conversationId: p.conversationId ?? null, consequence: t(p.consequence) }),
      },
      {
        name: 'experiences', newKind: 'new_experience', changedKind: 'experience_updated',
        fp: e => `${e.updatedAt ?? ''}|${e.status ?? ''}|${e.level ?? ''}|${e.repetitionCount ?? ''}`,
        title: e => `新经验：${t(e.title ?? e.toolName ?? e.id)}`,
        detail: e => ({ id: e.id, title: t(e.title ?? e.toolName), toolName: e.toolName ?? null, level: e.level ?? null, status: e.status ?? null, repetitionCount: e.repetitionCount ?? null, repetition: e.repetition ?? null }),
      },
      {
        name: 'policies', newKind: 'new_policy', changedKind: 'policy_changed',
        fp: p => `${p.active ?? ''}|${p.version ?? ''}|${p.trial ?? ''}|${p.retiredAt ?? ''}|${p.kind ?? ''}`,
        title: p => `策略变化：${p.kind ?? 'policy'} ${p.artifactId ?? ''} v${p.version ?? '?'} active=${p.active}`,
        detail: p => ({ id: p.id, artifactId: p.artifactId ?? null, artifactKind: p.artifactKind ?? null, kind: p.kind ?? null, version: p.version ?? null, active: p.active ?? null, trial: p.trial ?? null, levelAtCreation: p.levelAtCreation ?? null, retiredAt: p.retiredAt ?? null }),
      },
      {
        name: 'pushbacks', newKind: 'new_pushback', changedKind: 'pushback_updated',
        fp: p => `${p.outcome ?? ''}|${p.penaltyId ?? ''}`,
        title: p => `新用户退回：${t(p.quote ?? p.id, 120)}`,
        detail: p => ({ id: p.id, conversationId: p.conversationId ?? null, episodeId: p.episodeId ?? null, quote: t(p.quote), matchedRule: p.matchedRule ?? null, outcome: p.outcome ?? null, penaltyId: p.penaltyId ?? null }),
      },
      {
        name: 'evolutions', newKind: 'new_evolution', changedKind: null,
        fp: () => 'v1',
        title: e => `进化事件：${e.kind ?? 'unknown'} ${e.artifactId ?? ''}`.trim(),
        detail: e => ({ id: e.id, kind: e.kind ?? null, artifactId: e.artifactId ?? null, from: e.from ?? null, to: e.to ?? null, trial: e.trial ?? null, reason: t(e.reason), time: e.time ?? null }),
      },
    ]
  }

  seedSeenFromSnapshot(state, snapshot) {
    for (const spec of this.specs()) {
      const seen = {}
      for (const item of Array.isArray(snapshot[spec.name]) ? snapshot[spec.name] : []) {
        if (item && item.id !== undefined) seen[String(item.id)] = spec.fp(item)
      }
      state.seen[spec.name] = seen
    }
    for (const type of SEEN_TYPES) if (!state.seen[type] || typeof state.seen[type] !== 'object') state.seen[type] = {}
  }

  diffSnapshot(state, snapshot, changes) {
    for (const spec of this.specs()) {
      const seen = state.seen[spec.name] ??= {}
      const items = Array.isArray(snapshot[spec.name]) ? snapshot[spec.name] : []
      for (const item of items) {
        if (!item || item.id === undefined) continue
        const id = String(item.id)
        const fp = spec.fp(item)
        const prev = seen[id]
        if (prev === undefined) {
          changes.push({ key: `snapshot:${spec.name}:${id}:${spec.newKind}:${fp}`, kind: spec.newKind, title: spec.title(item), detail: spec.detail(item) })
        } else if (spec.changedKind && prev !== fp) {
          changes.push({ key: `snapshot:${spec.name}:${id}:${spec.changedKind}:${fp}`, kind: spec.changedKind, title: spec.title(item), detail: spec.detail(item) })
        }
        seen[id] = fp
      }
      // Bound the ledger (drop oldest inserted ids) to keep state.json small.
      const keys = Object.keys(seen)
      if (keys.length > MAX_SEEN_PER_TYPE) {
        for (const k of keys.slice(0, keys.length - MAX_SEEN_PER_TYPE)) delete seen[k]
      }
    }
  }

  async readSnapshot() {
    const file = this.sources.snapshot
    const retries = Math.max(1, this.sources.maxReadRetries ?? 3)
    let lastError = null
    for (let i = 0; i < retries; i += 1) {
      try {
        const raw = fs.readFileSync(file, 'utf8')
        const snap = JSON.parse(raw)
        if (!snap || typeof snap !== 'object' || !Array.isArray(snap.conversations) || !Array.isArray(snap.penalties)) {
          throw new Error('snapshot shape invalid (missing conversations/penalties arrays)')
        }
        return { ok: true, snapshot: snap }
      } catch (error) {
        lastError = error
        if (i < retries - 1) await sleep(this.sources.retryDelayMs ?? 120)
      }
    }
    return { ok: false, error: lastError, missing: lastError?.code === 'ENOENT' }
  }

  ensureBaseline(state) {
    return Boolean(state.cursor && state.cursor.baselineAt)
  }

  async collect(state) {
    const now = this.now()
    const changes = []
    let baseline = false
    let snapshotOk = false
    let snapshotError = null
    let rawBacklog = false
    let rawOversizedSkipped = 0

    state.cursor ??= {}
    state.seen ??= {}
    for (const t of SEEN_TYPES) state.seen[t] ??= {}

    // ---- snapshot.json (tolerates missing/corrupt/rewritten files) ----
    const snapResult = await this.readSnapshot()
    let snapshot = null
    if (snapResult.ok) {
      snapshot = snapResult.snapshot
      snapshotOk = true
      if (!this.ensureBaseline(state)) {
        // First successful read: record the baseline, emit nothing, don't replay history.
        baseline = true
        this.seedSeenFromSnapshot(state, snapshot)
        state.cursor.snapshotRev = snapshot.rev ?? null
        state.cursor.baselineAt = iso(now)
        state.cursor.baselineAtMs = now
        state.cursor.rawSeenSeq = {}
        const rawCursor = snapshot.rawCursor?.sessions ?? {}
        for (const [sid, value] of Object.entries(rawCursor)) {
          const seq = typeof value === 'number' ? value : Number(value?.seq ?? 0)
          if (Number.isFinite(seq)) state.cursor.rawSeenSeq[sid] = seq
        }
        this.baselineFiles(state, now)
        state.metrics = computeMetrics(snapshot)
        if (this.journal) this.journal('baseline_initialized', { snapshotRev: state.cursor.snapshotRev, metrics: state.metrics, rawFiles: Object.keys(state.cursor.raw ?? {}).length, evolutionOffset: state.cursor.evolution?.offset ?? 0 })
        return { changes, metrics: state.metrics, info: { baseline: true, snapshotOk: true, snapshotRev: state.cursor.snapshotRev, rawBacklog: false } }
      }
      const prevRev = state.cursor.snapshotRev
      if (typeof snapshot.rev === 'number' && typeof prevRev === 'number' && snapshot.rev < prevRev) {
        if (this.journal) this.journal('snapshot_rebuild_observed', { previousRev: prevRev, newRev: snapshot.rev, note: 'ledger dedupe is kept; only unseen ids / changed fingerprints are reported' })
      }
      this.diffSnapshot(state, snapshot, changes)
      state.cursor.snapshotRev = snapshot.rev ?? prevRev ?? null
      state.metrics = computeMetrics(snapshot)
    } else {
      snapshotError = snapResult
      if (this.diag) {
        if (snapResult.missing) this.diag('warn', 'snapshot_missing', `snapshot.json not found: ${this.sources.snapshot}`)
        else this.diag('warn', 'snapshot_corrupt', `snapshot.json unreadable after ${Math.max(1, this.sources.maxReadRetries ?? 3)} tries: ${String(snapResult.error?.message ?? snapResult.error)}`)
      }
    }

    // Without a baseline yet we cannot safely skip old raw events, so wait for a readable snapshot.
    if (!this.ensureBaseline(state)) {
      return { changes, metrics: state.metrics ?? EMPTY_METRICS, info: { baseline: false, snapshotOk, snapshotRev: state.cursor.snapshotRev ?? null, rawBacklog: false, error: snapshotError ? String(snapshotError.error?.message ?? snapshotError.error) : null } }
    }

    // ---- evolution/evolution.jsonl (incremental) ----
    const evoResult = this.collectEvolution(state, changes)
    state.cursor.evolution = evoResult.cursor
    rawBacklog ||= evoResult.backlog

    // ---- raw/session-events-*.jsonl (incremental) ----
    const rawResult = this.collectRaw(state, changes)
    rawBacklog ||= rawResult.backlog
    rawOversizedSkipped = rawResult.oversizedSkipped
    if (rawResult.readError && this.diag) this.diag('warn', 'raw_read_failed', rawResult.readError)

    // A recovered source clears the "source error active" latch on the engine side.
    return {
      changes,
      metrics: state.metrics ?? EMPTY_METRICS,
      info: {
        baseline: false, snapshotOk, snapshotRev: state.cursor.snapshotRev ?? null, rawBacklog,
        rawOversizedSkipped,
        error: snapshotError ? String(snapshotError.error?.message ?? snapshotError.error) : null,
        evolutionKinds: countBy(changes.filter(c => c.key.startsWith('evolution:')), c => c.kind),
      },
    }
  }

  baselineFiles(state, now) {
    const cursor = { raw: {}, evolution: null }
    try {
      const names = fs.readdirSync(this.sources.rawDir).filter(n => /^session-events-.*\.jsonl$/.test(n))
      for (const name of names) {
        const file = path.join(this.sources.rawDir, name)
        const st = fs.statSync(file)
        const offset = lastCompleteLineOffset(file, st.size)
        const prefixLen = Math.min(4096, st.size)
        cursor.raw[name] = { offset, prefixLen, prefixHash: hashPrefix(file, prefixLen) }
      }
    } catch { /* raw dir may not exist yet */ }
    try {
      const st = fs.statSync(this.sources.evolution)
      const offset = lastCompleteLineOffset(this.sources.evolution, st.size)
      const prefixLen = Math.min(4096, st.size)
      cursor.evolution = { offset, prefixLen, prefixHash: hashPrefix(this.sources.evolution, prefixLen) }
    } catch { cursor.evolution = { offset: 0, prefixLen: 0, prefixHash: '' } }
    state.cursor.raw = cursor.raw
    state.cursor.evolution = cursor.evolution
  }

  // Reads complete appended lines from file starting at cur.offset, resetting to 0 when the
  // file was truncated or its prefix was rewritten. Advances cur.offset only past complete lines.
  readIncremental(file, cur, maxBytes) {
    let reset = false
    const st = fs.statSync(file)
    let prefixLen = cur.prefixLen ?? 0
    if (prefixLen > 0) {
      if (st.size < prefixLen) {
        reset = true
      } else {
        const prefixHash = hashPrefix(file, prefixLen)
        if (cur.prefixHash && prefixHash !== cur.prefixHash) reset = true
      }
    }
    if (st.size < cur.offset) reset = true
    if (reset) {
      cur.offset = 0
      prefixLen = Math.min(4096, st.size)
      cur.prefixLen = prefixLen
      cur.prefixHash = hashPrefix(file, prefixLen)
    } else if (!cur.prefixHash) {
      prefixLen = Math.min(4096, st.size)
      cur.prefixLen = prefixLen
      cur.prefixHash = hashPrefix(file, prefixLen)
    }
    if (st.size <= cur.offset) return { lines: [], backlog: false, reset, consumed: 0 }
    let want = Math.min(st.size - cur.offset, maxBytes)
    let buf = readRange(file, cur.offset, want)
    while (buf.lastIndexOf(0x0a) < 0 && cur.offset + buf.length < st.size && buf.length < 64 * 1024 * 1024) {
      want = Math.min(st.size - cur.offset, Math.max(buf.length * 2, 1024 * 1024))
      buf = readRange(file, cur.offset, want)
    }
    const lastNl = buf.lastIndexOf(0x0a)
    if (lastNl < 0) {
      if (cur.offset + buf.length >= st.size) return { lines: [], backlog: false, reset, consumed: 0 } // wait for newline
      cur.offset += buf.length // pathological oversized line: skip it rather than stall forever
      return { lines: [], backlog: true, reset, oversizedSkipped: 1, consumed: buf.length }
    }
    const text = buf.subarray(0, lastNl + 1).toString('utf8')
    cur.offset += lastNl + 1
    return { lines: text.split('\n').filter(l => l.trim()), backlog: cur.offset < st.size, reset, consumed: lastNl + 1 }
  }

  evolutionDetail(e) {
    return { id: e.id, kind: e.kind ?? null, artifactId: e.artifactId ?? null, from: e.from ?? null, to: e.to ?? null, trial: e.trial ?? null, reason: this.trunc(e.reason), time: e.time ?? null }
  }

  collectEvolution(state, changes) {
    const file = this.sources.evolution
    state.cursor.evolution ??= { offset: 0, prefixLen: 0, prefixHash: '' }
    const cur = state.cursor.evolution
    if (!fs.existsSync(file)) return { cursor: cur, backlog: false }
    try {
      const { lines, backlog, reset } = this.readIncremental(file, cur, 2 * 1024 * 1024)
      if (reset && this.journal) this.journal('evolution_file_reset', { file, note: 'offset reset to 0; seen ids prevent duplicate events' })
      for (const line of lines) {
        let e
        try { e = JSON.parse(line) } catch { continue }
        if (!e || e.id === undefined) continue
        const id = String(e.id)
        if (state.seen.evolutions[id] !== undefined) continue
        state.seen.evolutions[id] = 'v1'
        changes.push({ key: `evolution:${id}`, kind: 'new_evolution', title: `进化事件：${e.kind ?? 'unknown'} ${e.artifactId ?? ''}`.trim(), detail: this.evolutionDetail(e) })
      }
      return { cursor: cur, backlog }
    } catch { return { cursor: cur, backlog: false } }
  }

  collectRaw(state, changes) {
    const dir = this.sources.rawDir
    const rawCursors = state.cursor.raw ??= {}
    const rawSeenSeq = state.cursor.rawSeenSeq ??= {}
    let names
    try { names = fs.readdirSync(dir).filter(n => /^session-events-.*\.jsonl$/.test(n)).sort() } catch { return { backlog: false, oversizedSkipped: 0 } }
    const maxBytes = this.sources.maxRawBytesPerCycle ?? 8 * 1024 * 1024
    let budget = maxBytes
    let backlog = false
    let oversizedSkipped = 0
    let filesProcessed = 0
    let readError = null
    // Oldest cursors first so a backlog doesn't starve older files.
    for (const name of names) {
      if (filesProcessed >= (this.sources.maxRawFilesPerCycle ?? 30)) { backlog = true; break }
      const file = path.join(dir, name)
      let cur = rawCursors[name]
      if (!cur) {
        cur = { offset: 0, prefixLen: 0, prefixHash: '' }
        rawCursors[name] = cur
      }
      if (budget <= 0) { backlog = true; break }
      try {
        const { lines, backlog: more, reset, oversizedSkipped: skipped, consumed } = this.readIncremental(file, cur, budget)
        filesProcessed += 1
        budget -= Math.min(budget, consumed ?? 0)
        if (skipped) oversizedSkipped += skipped
        if (more) backlog = true
        if (reset && this.journal) this.journal('raw_file_reset', { file: name, note: 'size shrank or prefix changed; offset reset to 0, seq high-water marks suppress duplicates' })
        for (const line of lines) {
          if (!line.includes('"type":"user/message"') && !line.includes('"type":"turn/end"')) continue
          let e
          try { e = JSON.parse(line) } catch { continue }
          if (!e || e.kind !== 'session-event') continue
          const sid = String(e.sessionId ?? '')
          const seq = Number(e.seq)
          if (!sid || !Number.isFinite(seq)) continue
          if (seq <= (rawSeenSeq[sid] ?? 0)) continue
          rawSeenSeq[sid] = seq
          if (e.type === 'user/message') {
            const sourceKind = e.data?.source?.kind
            if (sourceKind !== 'user') continue
            const content = Array.isArray(e.data?.content) ? e.data.content : []
            const text = content.filter(b => b && b.type === 'text').map(b => b.text).join('')
            if (!text.trim()) continue
            changes.push({ key: `raw:${sid}:${seq}`, kind: 'raw_user_message', title: `新用户消息：${this.trunc(text, 90)}`, detail: { sessionId: sid, seq, time: e.time ?? null, text: this.trunc(text), sourceKind } })
          } else if (e.type === 'turn/end') {
            const reasonKind = e.data?.reason?.kind
            if (!reasonKind || reasonKind === 'completed') continue
            changes.push({ key: `raw:${sid}:${seq}`, kind: 'raw_turn_abnormal', title: `回合异常结束：${reasonKind}`, detail: { sessionId: sid, seq, time: e.time ?? null, turn: e.data?.turn ?? null, reasonKind, message: this.trunc(e.data?.reason?.message ?? '') } })
          }
        }
      } catch (error) {
        readError = `${name}: ${error.message}`
        backlog = false
      }
    }
    // Keep the oldest 500 sessions high-water marks; drop sessions that vanished from rawCursor.
    const sids = Object.keys(rawSeenSeq)
    if (sids.length > 500) for (const sid of sids.slice(0, sids.length - 500)) delete rawSeenSeq[sid]
    return { backlog, oversizedSkipped, readError }
  }
}

export { EMPTY_METRICS }
