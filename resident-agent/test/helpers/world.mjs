// Test world builder: a throw-away directory with fixture neuro-memory sources and an
// isolated resident-agent config. Nothing here touches the real ~/.dsh data.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defaultConfig, deepMerge, derivePaths } from '../../src/config.mjs'

export function makeWorld(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-agent-test-'))
  const neuro = path.join(dir, 'neuro')
  const snapshot = path.join(neuro, 'state', 'snapshot.json')
  const rawDir = path.join(neuro, 'raw')
  const evolution = path.join(neuro, 'evolution', 'evolution.jsonl')
  fs.mkdirSync(path.dirname(snapshot), { recursive: true })
  fs.mkdirSync(rawDir, { recursive: true })
  fs.mkdirSync(path.dirname(evolution), { recursive: true })
  const base = deepMerge(defaultConfig(), {
    cycleMs: 60000,
    heartbeatMs: 1000,
    commandPollMs: 50,
    commandWaitMs: 5000,
    dataDir: path.join(dir, 'data'),
    sources: { snapshot, rawDir, evolution, maxRawBytesPerCycle: 1024 * 1024, maxReadRetries: 2, retryDelayMs: 5 },
    inbox: { maxPending: 200, maxEventsPerBatch: 30, maxFieldChars: 420, promptCharBudget: 16000 },
    model: {
      enabled: true,
      homeDir: path.join(dir, 'data', 'dsh-home'),
      cwd: path.join(dir, 'data', 'model-cwd'),
      overlayFile: path.join(dir, 'data', 'dsh-overlay.yml'),
      credentialsSource: path.join(dir, 'does-not-exist-credentials.yaml'),
      timeoutMs: 2000, maxRetries: 0, retryDelayMs: 5, maxCallsPerHour: 50, maxCallsPerDay: 100, minIntervalMs: 0,
      failureBackoffMs: 10, maxFailureBackoffMs: 40, maxBatchAttempts: 2, keepRawOutput: false,
    },
    playbook: { evaluateAfterCycles: 100, minNewEpisodes: 2, maxWaitMs: 100000000, rateTolerance: 0 },
  })
  const cfg = deepMerge(base, overrides)
  // Resolve all path-like fields to absolute (deepMerge above keeps user overrides on top).
  cfg.rootDir = dir
  const abs = p => path.isAbsolute(p) ? p : path.resolve(dir, p)
  cfg.dataDir = abs(cfg.dataDir)
  cfg.sources.snapshot = abs(cfg.sources.snapshot)
  cfg.sources.rawDir = abs(cfg.sources.rawDir)
  cfg.sources.evolution = abs(cfg.sources.evolution)
  cfg.model.homeDir = abs(cfg.model.homeDir)
  cfg.model.cwd = abs(cfg.model.cwd)
  cfg.model.overlayFile = abs(cfg.model.overlayFile)
  cfg.model.credentialsSource = abs(cfg.model.credentialsSource)
  const world = { dir, cfg, paths: derivePaths(cfg), snapshot, rawDir, evolution }
  world.writeSnapshot = snap => fs.writeFileSync(snapshot, JSON.stringify(snap, null, 2), 'utf8')
  world.readSnapshot = () => JSON.parse(fs.readFileSync(snapshot, 'utf8'))
  world.appendRaw = (file, objs) => fs.appendFileSync(path.join(rawDir, file), objs.map(o => typeof o === 'string' ? o : JSON.stringify(o)).join('\n') + (objs.length ? '\n' : ''), 'utf8')
  world.appendEvolution = objs => fs.appendFileSync(evolution, objs.map(o => typeof o === 'string' ? o : JSON.stringify(o)).join('\n') + (objs.length ? '\n' : ''), 'utf8')
  world.cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
  return world
}

export function baseSnapshot(overrides = {}) {
  return {
    schemaVersion: 1, rev: 1,
    rawCursor: { sessions: { 'sess-a': 100 }, attempts: {} },
    conversations: [{ id: 'conv-a', title: '测试会话', origin: 'user', startedAt: 1000, lastEventAt: 2000, taskAmount: 1 }],
    episodes: [
      { id: 'ep_1', conversationId: 'conv-a', status: 'completed', turn: 1 },
      { id: 'ep_2', conversationId: 'conv-a', status: 'completed', turn: 2 },
      { id: 'ep_3', conversationId: 'conv-a', status: 'completed', turn: 3 },
      { id: 'ep_4', conversationId: 'conv-a', status: 'completed', turn: 4 },
    ],
    pushbacks: [], penalties: [], experiences: [], policies: [], evolutions: [], deliveries: [],
    ...overrides,
  }
}

export function penalty(id, extra = {}) {
  return { id, title: `惩罚 ${id}`, kind: 'tool-failure', level: 'remember', status: 'active', occurrenceCount: 1, updatedAt: 5000, conversationId: 'conv-a', consequence: '返工一次', ...extra }
}
export function experience(id, extra = {}) {
  return { id, title: `经验 ${id}`, toolName: 'pwsh', level: 'prompt', status: 'active', repetitionCount: 2, updatedAt: 6000, ...extra }
}
export function policy(id, extra = {}) {
  return { id, artifactId: 'pen_x', artifactKind: 'penalty', kind: 'reminder', version: 1, active: true, trial: false, levelAtCreation: 'remember', retiredAt: null, ...extra }
}
export function evolution(id, extra = {}) {
  return { id, time: 7000, kind: 'extract', artifactId: 'pen_x', from: null, to: 'remember', trial: false, reason: '确认惩罚点', ...extra }
}
export function pushback(id, extra = {}) {
  return { id, conversationId: 'conv-a', episodeId: 'ep_1', quote: '不对，请重做', matchedRule: 'content-negation', outcome: 'rework', penaltyId: null, ...extra }
}

export function makeClock(start = 1_800_000_000_000) {
  const state = { t: start }
  return {
    now: () => state.t,
    advance(ms) { state.t += ms; return state.t },
    set(ms) { state.t = ms },
    get t() { return state.t },
  }
}

export class FakeRunner {
  constructor(handler, { sessionId = 'session-fake-fixed' } = {}) {
    this.handler = handler
    this.defaultSessionId = sessionId
    this.calls = []
  }
  async call({ prompt, sessionId = null, timeoutMs }) {
    const index = this.calls.length
    this.calls.push({ prompt, sessionId, timeoutMs, at: Date.now() })
    const out = typeof this.handler === 'function' ? await this.handler({ prompt, sessionId, timeoutMs, index, calls: this.calls }) : this.handler
    if (out instanceof Error) throw out
    return { ok: true, text: '', elapsedMs: 15, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, sessionId: sessionId ?? this.defaultSessionId, exitCode: 0, ...out }
  }
}

export function reflection(overrides = {}) {
  return JSON.stringify({ summary: '本轮复盘：观察到新的惩罚点，需要更谨慎地复核前置条件。', risks: ['同类工具失败可能重复出现'], suggestions: ['在调用前先核对前置条件'], playbookUpdate: null, ...overrides })
}

export function validPlaybook(title = '常驻 Agent 工作手册（修订）') {
  return `# ${title}\n\n## 角色\n我是独立常驻的复盘 Agent，只依据增量事件改进自己的工作手册。\n\n## 观察\n1. 只处理程序提供的新事件与统计，不臆造事实。\n2. 对证据不足的结论明确标注不确定。\n\n## 风险与建议\n1. 风险必须引用事件 id 或统计指标。\n2. 建议必须可执行、可验证。\n\n## 自我改写\n1. 仅在证据充分时提出完整替换稿。\n2. 改写保持简短、可执行、可回滚。\n\n## 边界\n只允许维护本手册，绝不修改 DSH 源码、插件代码或用户数据。\n`
}
