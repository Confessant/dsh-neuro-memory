// 经验定级台 — 界面契约、实时轮询、容错与行内证据测试（零依赖，不启动浏览器）。
// 数据夹具只存在于本测试文件；运行时与界面不内置任何示例行。
// 测试直接加载构建产物 client.js，用最小 React 钩子桩与假时钟驱动真实的 View 组件。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import * as engine from '../src/engine.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SOURCE = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const PLUGIN_ID = '@dsh-local/view-917599bf-ffa3-4485-9395-e8f3551ff7b7'
const FRAGMENT = Symbol.for('react.fragment')

const COLUMNS = ['对话 / 任务量', '对话时间', '问题量', '用户反驳', '返工量', '惩罚点 → 级别', '经验点 → 收束']

// ─────────────────────────── 夹具（仅测试） ───────────────────────────

const GENERATED_AT = new Date(2026, 11, 20, 9, 8, 7).getTime()

function rowMonthly() {
  return {
    conversationId: 'd0133bed-0001', title: '月报生成', taskAmount: 3, taskAmountLabel: '3 个任务', sourceLabel: '月报助手',
    durationMs: 2520000, durationLabel: '42 分', problemCount: 1, pushbackCount: 2,
    reworkMs: 11520000, reworkLabel: '3.2 小时', redoLabel: '6 个文件重做',
    penaltyPoints: [{ id: 'pen_monthly_1', title: '用户退回：沿用旧字段表', level: 'restrict', levelLabel: '限制级', status: 'active', trial: true }],
    experiencePoints: [{ id: 'exp_monthly_1', title: '核对字段表 → 生成月报', repetitionCount: 3, level: 'prompt', levelLabel: '提示词级', status: 'trial', methodToolName: null }],
    lastActivityAt: GENERATED_AT - 5000, running: false,
  }
}

function rowRelease() {
  return {
    conversationId: 'd0133bed-0002', title: '发布前检查', taskAmount: 4, taskAmountLabel: '4 次发布', sourceLabel: '发布助手',
    durationMs: 1080000, durationLabel: '18 分', problemCount: 0, pushbackCount: 0,
    reworkMs: 0, reworkLabel: '0', redoLabel: '',
    penaltyPoints: [],
    experiencePoints: [{ id: 'exp_release_1', title: '五步同序 → 发布前检查', repetitionCount: 4, level: 'method', levelLabel: '带参 TS 方法级', status: 'active', methodToolName: 'neuro_release_check' }],
    lastActivityAt: GENERATED_AT - 6000, running: false,
  }
}

function rowReadme() {
  return {
    conversationId: 'd0133bed-0003', title: 'README 标题修改', taskAmount: 1, taskAmountLabel: '1 份文档', sourceLabel: '文档助手',
    durationMs: 540000, durationLabel: '9 分', problemCount: 1, pushbackCount: 1,
    reworkMs: 1080000, reworkLabel: '0.3 小时', redoLabel: '',
    penaltyPoints: [{ id: 'pen_readme_1', title: '改标题没同步目录', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: false }],
    experiencePoints: [{ id: 'exp_readme_1', title: '超时后先等 30 秒再重试', repetitionCount: 2, level: 'uncollected', levelLabel: '不收束', status: 'retired', methodToolName: null }],
    lastActivityAt: GENERATED_AT - 7000, running: false,
  }
}

function makeSnapshot(overrides = {}) {
  const rows = overrides.rows !== undefined ? overrides.rows : [rowMonthly(), rowRelease(), rowReadme()]
  const base = {
    version: 1, rev: 1, generatedAt: GENERATED_AT, source: 'real', live: true,
    status: {
      state: 'recording', conversationCount: Array.isArray(rows) ? rows.length : 0, eventCount: 3456, lastEventAt: GENERATED_AT - 1000,
      policySummary: '策略校准：只在同任务、同规模间比较。看对话时间、问题量、反驳、返工。',
    },
    rows,
  }
  return Object.assign(base, overrides, { rows, status: overrides.status !== undefined ? overrides.status : base.status })
}

function makeEvidence(conversationId, overrides = {}) {
  const base = {
    version: 1, conversationId, generatedAt: GENERATED_AT,
    tasks: [{
      episodeId: 'ep_monthly_1', turn: 2, userQuote: '把 11 月月报重新出一版', startedAt: GENERATED_AT - 90000, endedAt: GENERATED_AT - 30000,
      durationMs: 60000, status: 'completed', taskKind: '生成月报', scaleBucket: '3 份', cohortKey: 'report:3', inference: true,
    }],
    penaltyPoints: [{
      id: 'pen_monthly_1', title: '用户退回：沿用旧字段表', level: 'restrict', levelLabel: '限制级',
      facts: { userQuote: '列名口径是旧版，已经完工的月报不能直接用，相关文件要重做。', pushbackSeq: 42, reworkMs: 11520000, redoCount: 6, redoLabel: '6 个文件重做', retryCount: 1 },
      inference: { whyLevel: '同队列稳定再犯，仅提醒不足。', safeguardBasis: '先读取字段表 v4，再生成月报。' },
      evidence: [
        { sessionId: conversationId, seq: 42, time: GENERATED_AT - 60000, role: 'user', text: '列名口径是旧版，已经完工的月报不能直接用，相关文件要重做。' },
        { sessionId: conversationId, seq: 45, time: GENERATED_AT - 50000, role: 'assistant', text: '收到，按字段表 v4 重做。' },
      ],
      history: [
        { id: 'evo_1', time: GENERATED_AT - 58000, kind: 'extract', from: null, to: 'remember', reason: '用户反驳并发生返工', evidenceSeqs: [42, 45] },
        { id: 'evo_2', time: GENERATED_AT - 40000, kind: 'upgrade', from: 'remember', to: 'restrict', reason: '证据稳定且前提可核验', evidenceSeqs: [42, 45, 47] },
      ],
    }],
    experiencePoints: [{
      id: 'exp_monthly_1', title: '核对字段表 → 生成月报', level: 'prompt', levelLabel: '提示词级', repetitionCount: 3,
      occurrences: [{ episodeId: 'ep_monthly_1', seqs: [11, 13, 15] }, { episodeId: 'ep_monthly_2', seqs: [21, 23, 25] }],
      steps: [{ tool: 'read_file', argTemplate: '字段表 v4' }, { tool: 'write_report', argTemplate: '11 月月报' }],
      method: {
        version: 2, tsFile: 'methods/exp_monthly_1/v2.ts', registeredToolName: 'neuro_report_check',
        params: [{ name: 'month', type: 'string', required: true }, { name: 'template', type: 'string', required: false }],
      },
      inference: { whyLevel: '同队列重复成功三次，先提示词级试用。' },
      evidence: [{ sessionId: conversationId, seq: 15, time: GENERATED_AT - 20000, role: 'tool', text: '字段表 v4 已读取' }],
      history: [{ id: 'evo_3', time: GENERATED_AT - 30000, kind: 'extract', from: null, to: 'prompt', reason: '重复成功模式', evidenceSeqs: [11, 13, 15] }],
    }],
    metrics: {
      durationMs: 2520000, problemCount: 1, pushbackCount: 2, reworkMs: 11520000,
      firstPassRate: { num: 0, den: 1, value: 0 }, retryCount: 1,
      recurrence: { n: 0, value: null, lo: null, hi: null }, adoption: { n: 0, value: null }, falsePositive: { n: 0, value: null },
      cost: { estimatedReminderTokens: 0, usageTotalTokens: 0, extraSteps: 0, extraMs: 0 },
    },
  }
  return Object.assign(base, overrides)
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

// ─────────────────────────── 极简 React 钩子桩 ───────────────────────────

function createDocumentStub(initialState) {
  const listeners = new Map()
  return {
    visibilityState: initialState,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type)
      if (set) set.delete(fn)
    },
    dispatch(type) {
      const set = listeners.get(type)
      if (set) for (const fn of Array.from(set)) fn({ type })
    },
    listenerCount(type) {
      const set = listeners.get(type)
      return set ? set.size : 0
    },
  }
}

function createUi(options = {}) {
  const documentStub = createDocumentStub(options.visibility || 'visible')
  const timers = new Map()
  let timerSerial = 0
  const calls = []
  let fetchImpl = options.fetch || (() => Promise.reject(new Error('unexpected fetch')))

  const hooks = { slots: [], effects: new Map(), cursor: 0, pending: [], dirty: false, unmounted: false, tree: null, Component: null }

  const React = {
    Fragment: FRAGMENT,
    createElement(type, props, ...children) {
      const next = Object.assign({}, props || {})
      next.children = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
      return { type, props: next }
    },
    useState(initial) {
      const index = hooks.cursor++
      if (!(index in hooks.slots)) hooks.slots[index] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = hooks.slots[index]
      const setState = action => {
        if (hooks.unmounted) return
        const value = typeof action === 'function' ? action(slot.value) : action
        if (Object.is(value, slot.value)) return
        slot.value = value
        hooks.dirty = true
      }
      return [slot.value, setState]
    },
    useRef(initial) {
      const index = hooks.cursor++
      if (!(index in hooks.slots)) hooks.slots[index] = { current: initial }
      return hooks.slots[index]
    },
    useEffect(effect, deps) {
      const index = hooks.cursor++
      hooks.pending.push({ index, effect, deps })
    },
  }

  function renderNow() {
    hooks.cursor = 0
    hooks.pending = []
    hooks.tree = hooks.Component({})
    hooks.dirty = false
    const queued = hooks.pending
    hooks.pending = []
    for (const item of queued) {
      const previous = hooks.effects.get(item.index)
      const deps = Array.isArray(item.deps) ? item.deps : null
      const changed = !previous || !deps || deps.length !== previous.deps.length || deps.some((dep, i) => !Object.is(dep, previous.deps[i]))
      if (!changed) continue
      if (previous && typeof previous.cleanup === 'function') previous.cleanup()
      const cleanup = item.effect()
      hooks.effects.set(item.index, { deps: deps || [], cleanup })
    }
  }

  async function settle() {
    for (let round = 0; round < 80; round++) {
      if (hooks.dirty) renderNow()
      for (let i = 0; i < 12; i++) await Promise.resolve()
      await new Promise(resolve => setImmediate(resolve))
      for (let i = 0; i < 12; i++) await Promise.resolve()
      if (!hooks.dirty) return hooks.tree
    }
    throw new Error('view did not settle')
  }

  function fakeSetTimeout(fn, delay) {
    const id = ++timerSerial
    timers.set(id, { fn, delay: delay || 0 })
    return id
  }
  function fakeClearTimeout(id) { timers.delete(id) }

  const fetchProxy = (url, init) => {
    calls.push({ url, init })
    return fetchImpl(url, init, calls)
  }

  let registration = null
  const windowStub = { __ModuleLoader__: { load(def) { registration = def } } }
  const factory = new Function('window', 'fetch', 'document', 'setTimeout', 'clearTimeout', 'AbortController',
    CLIENT_SOURCE + '\n//# sourceURL=generated-client.js')
  factory(windowStub, fetchProxy, documentStub, fakeSetTimeout, fakeClearTimeout, globalThis.AbortController)
  if (!registration) throw new Error('client bundle did not register with the module loader')
  const plugin = registration.factory(name => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })

  const dicts = {}
  const slots = []
  plugin.apply({
    effect(fn) { return fn() },
    locale: {
      register(namespace, dictionaries) { dicts[namespace] = dictionaries; return () => {} },
      bind(namespace) { return key => (dicts[namespace] && dicts[namespace].zh[key]) || key },
    },
    slots: {
      inject(name, callback) { callback() },
      register(meta, component) { slots.push({ meta, component }); return () => {} },
    },
  })
  const mainSlot = slots.find(slot => slot.meta.name === 'main')
  hooks.Component = mainSlot.component

  return {
    React, hooks, registration, plugin, dicts, slots, calls, timers, document: documentStub,
    get tree() { return hooks.tree },
    setFetch(next) { fetchImpl = next },
    async mount() { renderNow(); await settle() },
    async settle() { return settle() },
    async advance(ms = 1000) {
      const due = Array.from(timers.entries()).filter(([, timer]) => timer.delay <= ms)
      for (const [id, timer] of due) { timers.delete(id); timer.fn() }
      await settle()
    },
    async click(node, event = {}) { node.props.onClick(event); await settle() },
    async key(node, key) {
      let prevented = false
      node.props.onKeyDown({ key, preventDefault() { prevented = true } })
      await settle()
      return prevented
    },
    async unmount() {
      hooks.unmounted = true
      for (const state of Array.from(hooks.effects.values())) if (typeof state.cleanup === 'function') state.cleanup()
      hooks.effects.clear()
      await settle()
    },
    pendingTimers() { return Array.from(timers.values()) },
  }
}

// ─────────────────────────── 渲染树读取助手 ───────────────────────────

function flatten(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { for (const item of node) flatten(item, out); return out }
  out.push(node)
  return out
}

function elementChildren(element) {
  const list = []
  for (const item of flatten(element.props ? element.props.children : undefined)) {
    if (typeof item === 'object' && item.type === FRAGMENT) { for (const child of elementChildren(item)) list.push(child) } else list.push(item)
  }
  return list
}

function walk(node, visit) {
  for (const item of flatten(node)) {
    if (typeof item === 'object') {
      if (item.type === FRAGMENT) { walk(item.props.children, visit); continue }
      if (typeof item.type === 'string') { visit(item); walk(item.props.children, visit) }
    }
  }
}

function findAll(root, predicate) {
  const result = []
  walk(root, element => { if (predicate(element)) result.push(element) })
  return result
}

function textOf(node) {
  let out = ''
  for (const item of flatten(node)) {
    if (typeof item === 'string') out += item
    else if (typeof item === 'number') out += String(item)
    else if (typeof item === 'object' && item.type === FRAGMENT) out += textOf(item.props.children)
    else if (typeof item === 'object' && item.props) out += textOf(item.props.children)
  }
  return out
}

function hasClass(element, name) {
  return typeof element.props.className === 'string' && element.props.className.split(/\s+/).includes(name)
}

function byClass(root, name) { return findAll(root, element => hasClass(element, name)) }
function byTag(root, tag) { return findAll(root, element => element.type === tag) }
function dataRows(tree) { return findAll(tree, element => element.type === 'tr' && element.props['data-conversation-id'] !== undefined) }
function cellsOf(row) { return elementChildren(row).filter(child => typeof child === 'object' && child.type === 'td') }
function evidenceRows(tree) { return findAll(tree, element => element.type === 'tr' && hasClass(element, 'mg-ledger-evidence-row')) }
function triggers(row, kind) { return findAll(row, element => element.props['data-evidence-trigger'] === kind) }
function localClock(ms) {
  const date = new Date(ms)
  const pad = n => String(n).padStart(2, '0')
  return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
}
function liveStatus(conversations, events, generatedAt = GENERATED_AT) {
  return `实时 · 真实会话记录 · ${conversations} 条对话 / ${events} 条事件 · 更新于 ${localClock(generatedAt)}`
}
function sectionByHeading(root, heading) {
  return findAll(root, element => element.type === 'section').find(section => {
    const first = elementChildren(section).find(child => typeof child === 'object')
    return first && first.type === 'h3' && textOf(first) === heading
  })
}

// ─────────────────────────── 纯函数 ───────────────────────────

test('固定枚举只映射到契约规定的标签', () => {
  assert.equal(engine.penaltyLevelLabel('remember'), '添加记忆级')
  assert.equal(engine.penaltyLevelLabel('restrict'), '限制级')
  assert.equal(engine.penaltyLevelLabel('anything-else'), '未知级别')
  assert.equal(engine.experienceLevelLabel('prompt'), '提示词级')
  assert.equal(engine.experienceLevelLabel('method'), '带参 TS 方法级')
  assert.equal(engine.experienceLevelLabel('uncollected'), '不收束')
  assert.equal(engine.experienceLevelLabel('collected'), '未知级别')
  assert.equal(engine.penaltyTone('remember'), 'remember')
  assert.equal(engine.penaltyTone('restrict'), 'restrict')
  assert.equal(engine.experienceTone('prompt'), 'prompt')
  assert.equal(engine.experienceTone('method'), 'method')
  assert.equal(engine.experienceTone('uncollected'), 'neutral')
  assert.equal(engine.penaltyTone('severe'), 'neutral')
  assert.equal(engine.experienceTone('auto'), 'neutral')
  // 摘要选条：惩罚点优先第一条限制级，否则第一条有效记录；经验点始终取第一条有效记录。
  const mixedPenalties = [{ id: 'a', level: 'remember' }, null, { id: 'b', level: 'restrict' }, { id: 'c', level: 'restrict' }]
  assert.equal(engine.primaryFindingIndex(mixedPenalties, 'penalty'), 2)
  assert.equal(engine.primaryFindingIndex(mixedPenalties, 'experience'), 0)
  assert.equal(engine.primaryFindingIndex([null, { id: 'x', level: 'remember' }, { id: 'y', level: 'remember' }], 'penalty'), 1)
  assert.equal(engine.primaryFindingIndex([{ level: 'severe' }, { level: 'restrict' }], 'penalty'), 1, '未知级别不禁用已知更高级别的摘要选择')
  assert.equal(engine.primaryFindingIndex([], 'penalty'), -1)
  assert.equal(engine.primaryFindingIndex(null, 'experience'), -1)
  assert.equal(engine.repetitionText(3), '重复 ×3')
  assert.equal(engine.repetitionText(undefined), '')
  assert.equal(engine.roleText('user'), '用户')
  assert.equal(engine.roleText('tool'), '工具')
})

test('数值 0 的弱化判断不会误伤 0.3 小时', () => {
  assert.equal(engine.isZeroValue(0), true)
  assert.equal(engine.isZeroValue('0'), true)
  assert.equal(engine.isZeroValue('0 分'), true)
  assert.equal(engine.isZeroValue('0.3 小时'), false)
  assert.equal(engine.isZeroValue('3.2 小时'), false)
  assert.equal(engine.isZeroValue('—'), false)
  assert.equal(engine.isZeroValue('10'), false)
  assert.equal(engine.isZeroValue(null), false)
})

test('只接受 version 1 且 source 为 real 的真实快照', () => {
  assert.equal(engine.isConsoleSnapshot(makeSnapshot()), true)
  assert.equal(engine.isConsoleSnapshot(makeSnapshot({ source: 'demo' })), false)
  assert.equal(engine.isConsoleSnapshot(makeSnapshot({ source: 'fixture' })), false)
  assert.equal(engine.isConsoleSnapshot(makeSnapshot({ version: 2 })), false)
  assert.equal(engine.isConsoleSnapshot(makeSnapshot({ rev: 'x' })), false)
  assert.equal(engine.isConsoleSnapshot(makeSnapshot({ rows: null })), false)
  assert.equal(engine.isConsoleSnapshot(makeSnapshot({ status: null })), false)
  assert.equal(engine.isConsoleSnapshot(null), false)
  assert.equal(engine.isConsoleSnapshot([]), false)
  assert.equal(engine.isEvidenceDocument(makeEvidence('c1')), true)
  assert.equal(engine.isEvidenceDocument(makeEvidence('c1', { version: 2 })), false)
  assert.equal(engine.isEvidenceDocument(makeEvidence('')), false)
  assert.equal(engine.isEvidenceDocument(makeEvidence('c1', { penaltyPoints: null })), false)
  assert.equal(engine.isEvidenceDocument(null), false)
})

test('状态行、时间格式与文案口径', () => {
  const snapshot = makeSnapshot()
  assert.equal(engine.consoleStatusLine(snapshot, 'live', Date.now()), liveStatus(3, 3456))
  assert.equal(engine.consoleStatusLine(snapshot, 'error', Date.now()), '连接中断，重试中')
  assert.equal(engine.consoleStatusLine(null, 'connecting', Date.now()), '正在读取真实会话记录…')
  assert.equal(engine.consoleStatusLine(null, 'error', Date.now()), '连接中断，重试中')
  assert.equal(engine.consoleStatusLine(makeSnapshot({ rows: [], status: { conversationCount: 0, eventCount: 0, policySummary: 'x' } }), 'live', Date.now()), liveStatus(0, 0))
  assert.ok(engine.consoleStatusLine(makeSnapshot({ live: false }), 'live', Date.now()).startsWith('已暂停 · 真实会话记录 · '))
  assert.equal(engine.consoleStatusLine(makeSnapshot({ generatedAt: undefined }), 'live', 1766000000000).endsWith('更新于 ' + localClock(1766000000000)), true)
  assert.match(engine.clockText(GENERATED_AT), /^\d{2}:\d{2}:\d{2}$/)
  assert.equal(engine.clockText(undefined), '--:--:--')
  assert.equal(engine.clockText('bad'), '--:--:--')
  assert.equal(engine.policyBody(engine.DEFAULT_POLICY_SUMMARY), engine.DEFAULT_POLICY_SUMMARY.replace(/^策略校准：/, ''))
  assert.equal(engine.policyBody('只在同任务间比较。'), '只在同任务间比较。')
  assert.equal(engine.policySummaryText(null), engine.DEFAULT_POLICY_SUMMARY)
  assert.equal(engine.policySummaryText(makeSnapshot()), '策略校准：只在同任务、同规模间比较。看对话时间、问题量、反驳、返工。')
})

test('证据文本只整理已有事实，不推算指标', () => {
  assert.equal(engine.rowMetaText(rowMonthly()), '月报助手 · 3 个任务')
  assert.equal(engine.rowMetaText({ title: 'x', taskAmount: 2 }), '2')
  assert.equal(engine.rowTitleText({}), '未命名对话')
  assert.equal(engine.durationText(rowMonthly()), '42 分')
  assert.equal(engine.durationText({ durationMs: 0 }), '0')
  assert.equal(engine.reworkText(rowRelease()), '0')
  assert.equal(engine.consequenceText({ reworkLabel: '3.2 小时', redoCount: 6, redoLabel: '6 个文件重做', retryCount: 1 }), '返工 3.2 小时 · 6 个文件重做 · 重试 1 次')
  assert.equal(engine.consequenceText({ reworkMs: 500, redoCount: 2 }), '返工 500 ms · 重做 2 次')
  assert.equal(engine.consequenceText({ reworkMs: 11520000, redoCount: 6, redoLabel: '6 个文件重做', retryCount: 1 }), '返工 3.2 小时（11520000 ms） · 6 个文件重做 · 重试 1 次')
  assert.equal(engine.consequenceText({ reworkMs: 2520000 }), '返工 42 分（2520000 ms）')
  assert.equal(engine.consequenceText({ reworkMs: 90000 }), '返工 1.5 分（90000 ms）')
  assert.equal(engine.consequenceText({ reworkMs: 0 }), '返工 0')
  assert.equal(engine.factDurationText(undefined), '')
  assert.equal(engine.consequenceText(null), '')
  assert.equal(engine.historyText({ time: GENERATED_AT, kind: 'extract', from: null, to: 'remember', reason: 'x', evidenceSeqs: [42, 45] }), localClock(GENERATED_AT) + ' · 提取 · 新提取 → 添加记忆级 · x · 证据 #42、#45')
  assert.equal(engine.historyText({ kind: 'retire', from: 'method', to: 'uncollected', reason: 'y' }), '淘汰 · 带参 TS 方法级 → 不收束 · y')
  assert.equal(engine.historyText({ kind: 'restore', from: 'retired', to: 'remember', reason: '同类证据再次出现', evidenceSeqs: [9] }), '恢复试用 · 已淘汰 → 添加记忆级 · 同类证据再次出现 · 证据 #9')
  assert.equal(engine.historyText({ kind: 'demote', from: 'restrict', to: 'remember', reason: '误报偏高' }), '降级 · 限制级 → 添加记忆级 · 误报偏高')
  assert.equal(engine.historyText({ kind: 'renew', from: 'prompt', to: 'prompt', reason: '提醒被采纳' }), '续期 · 提示词级 → 提示词级 · 提醒被采纳')
  assert.equal(engine.historyText({ kind: 'future-kind', from: 'remember', to: 'retired', reason: 'z' }), 'future-kind · 添加记忆级 → 已淘汰 · z')
  assert.equal(engine.historyKindText('extract'), '提取')
  assert.equal(engine.historyKindText('x-custom'), 'x-custom')
  assert.equal(engine.historyKindText(''), '')
  assert.equal(engine.taskLineText({ turn: 2, taskKind: '生成月报', scaleBucket: '3 份', cohortKey: 'report:3', status: 'completed' }), '回合 2 · 生成月报 · 3 份 · report:3 · completed')
  assert.equal(engine.occurrenceText({ episodeId: 'ep_1', seqs: [11, 13] }), '回合 ep_1：事件 #11、#13')
  assert.equal(engine.stepText({ tool: 'read_file', argTemplate: 'x' }), 'read_file · x')
  assert.equal(engine.methodText({ version: 2, tsFile: 'a/v2.ts', registeredToolName: 'neuro_a' }), 'v2 · 注册工具 neuro_a · 源文件 a/v2.ts')
  assert.equal(engine.methodParamText({ params: [{ name: 'month', type: 'string', required: true }, { name: 'template', type: 'string' }] }), 'month: string（必填）；template: string（可选）')
  assert.equal(engine.methodText(null), '')
  const doc = makeEvidence('c1')
  assert.equal(engine.findEvidenceEntry(doc, 'penalty', 'pen_monthly_1').id, 'pen_monthly_1')
  assert.equal(engine.findEvidenceEntry(doc, 'experience', 'exp_monthly_1').id, 'exp_monthly_1')
  assert.equal(engine.findEvidenceEntry(doc, 'penalty', 'missing'), null)
  const key = engine.evidenceKey('c1', 'penalty', 'p1')
  assert.deepEqual(engine.parseEvidenceKey(key), { conversationId: 'c1', kind: 'penalty', id: 'p1' })
})

// ─────────────────────────── 构建与静态口径 ───────────────────────────

test('构建产物与源码同步且语法检查通过', () => {
  const result = spawnSync(process.execPath, ['scripts/build.mjs', '--check'], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /Build artifacts are current\./)
  assert.match(result.stdout, /Runtime entry syntax checks passed\./)
})

test('源码与产物中不再有演示数据或静态样稿字样', () => {
  const files = ['src/view.js', 'src/engine.js', 'src/strings.js', 'src/styles.css', 'client.js', 'locale/zh.json', 'locale/en.json']
  const forbidden = [/DEMO_DATA/, /静态样稿/, /演示数据/, /静态演示/, /demo data/i, /static sample/i, /模拟数据/, /等待审批/, /人工审批/]
  for (const relative of files) {
    const source = fs.readFileSync(path.join(ROOT, relative), 'utf8')
    for (const pattern of forbidden) assert.equal(pattern.test(source), false, `${relative} still matches ${pattern}`)
  }
  assert.equal(/'模拟'|"模拟"/.test(CLIENT_SOURCE), false)
  assert.equal(CLIENT_SOURCE.includes(engine.CONSOLE_PATH), true)
  assert.equal(CLIENT_SOURCE.includes(engine.EVIDENCE_PATH), true)
})

test('客户端注册既有面板、稳定标识与导航标签', () => {
  const ui = createUi()
  assert.equal(ui.registration.id, PKG.name)
  assert.equal(PKG.name, PLUGIN_ID)
  assert.deepEqual(ui.plugin.inject, ['slots', 'locale'])
  const sidebar = ui.slots.find(slot => slot.meta.name === 'sidebar.panellist')
  const main = ui.slots.find(slot => slot.meta.name === 'main')
  assert.equal(sidebar.meta.id, 'memory-evolution-console')
  assert.equal(sidebar.meta.label(), '经验定级')
  assert.equal(main.meta.key, 'memory-evolution-console')
  assert.equal(typeof main.component, 'function')
  const icon = sidebar.component({ size: 16 })
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.width, 16)
  assert.equal(icon.props['aria-hidden'], 'true')
  assert.equal(Object.keys(ui.dicts).length, 1)
})

// ─────────────────────────── 第一屏渲染契约 ───────────────────────────

test('第一屏只有标题、副标题、一张七列真实对话表、策略口径与实时状态', async () => {
  const ui = createUi({ fetch: async () => jsonResponse(makeSnapshot()) })
  await ui.mount()
  const tree = ui.tree

  assert.equal(tree.type, 'div')
  assert.equal(hasClass(tree, 'mg-console'), true)
  const rootChildren = elementChildren(tree)
  assert.equal(rootChildren[0].type, 'style')
  const css = textOf(rootChildren[0])
  assert.equal(css.includes('.mg-ledger-table'), true)
  assert.equal(css.includes('--dsw-alias-'), true)
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'CSS 颜色只能取宿主主题 token')
  const shell = rootChildren[1]
  assert.equal(hasClass(shell, 'mg-shell'), true)
  assert.deepEqual(elementChildren(shell).map(child => child.type), ['header', 'main', 'footer'])

  const header = elementChildren(shell)[0]
  assert.deepEqual(elementChildren(header).map(child => child.type), ['h1', 'p'])
  assert.equal(textOf(elementChildren(header)[0]), '经验定级台')
  assert.ok(textOf(elementChildren(header)[1]).length > 0)
  assert.equal(byTag(tree, 'h1').length, 1)

  const main = elementChildren(shell)[1]
  const mainChildren = elementChildren(main)
  assert.equal(mainChildren.length, 2)
  assert.equal(hasClass(mainChildren[0], 'mg-ledger-card'), true)
  assert.equal(mainChildren[1].type, 'p')
  assert.equal(hasClass(mainChildren[1], 'mg-ledger-rule'), true)
  assert.equal(textOf(mainChildren[1]), '策略校准：只在同任务、同规模间比较。看对话时间、问题量、反驳、返工。')

  assert.equal(byTag(tree, 'table').length, 1)
  assert.equal(byTag(tree, 'thead').length, 1)
  assert.equal(byTag(tree, 'tbody').length, 1)
  const headers = byTag(tree, 'th')
  assert.deepEqual(headers.map(th => textOf(th)), COLUMNS)
  assert.ok(headers.every(th => th.props.scope === 'col'))
  assert.equal(byTag(tree, 'table')[0].props['aria-label'], '对话列表')

  const footer = elementChildren(shell)[2]
  assert.equal(hasClass(footer, 'mg-ledger-foot'), true)
  assert.equal(textOf(footer), liveStatus(3, 3456))
  assert.equal(footer.props['data-phase'], 'live')

  const allowed = new Set(['div', 'style', 'header', 'h1', 'p', 'main', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'footer', 'span', 'strong'])
  const all = findAll(tree, () => true)
  assert.deepEqual(Array.from(new Set(all.map(element => element.type))).filter(tag => !allowed.has(tag)), [])
  assert.equal(all.some(element => element.props.role !== undefined), false)
  // 除只读证据标题外，唯一允许的键盘/点击入口是多项摘要的「另 N 项」文字触发。
  assert.equal(all.some(element => element.props.onKeyDown !== undefined && element.props['data-evidence-trigger'] === undefined && element.props['data-finding-toggle'] === undefined), false)
  assert.equal(all.some(element => element.props.onClick !== undefined && element.props['data-evidence-trigger'] === undefined && element.props['data-finding-toggle'] === undefined), false)

  const visible = textOf(shell)
  for (const banned of ['演示', '样稿', '模拟', 'DEMO', '审批', '待办', '打分', '筛选', '搜索']) {
    assert.equal(visible.includes(banned), false, `首屏不应出现：${banned}`)
  }
  assert.equal(ui.calls.length, 1)
  await ui.unmount()
})

test('七列逐项渲染 core 快照的标签与数值，固定枚举映射正确', async () => {
  const ui = createUi({ fetch: async () => jsonResponse(makeSnapshot()) })
  await ui.mount()
  const rows = dataRows(ui.tree)
  assert.deepEqual(rows.map(row => row.props['data-conversation-id']), ['d0133bed-0001', 'd0133bed-0002', 'd0133bed-0003'])

  // 第 1 行：月报生成
  const cells1 = cellsOf(rows[0])
  assert.equal(cells1.length, 7)
  assert.equal(textOf(byClass(cells1[0], 'mg-ledger-name')[0]), '月报生成')
  assert.equal(textOf(byClass(cells1[0], 'mg-ledger-meta')[0]), '月报助手 · 3 个任务')
  assert.equal(textOf(byClass(cells1[1], 'mg-ledger-num')[0]), '42 分')
  assert.equal(textOf(byClass(cells1[2], 'mg-ledger-num')[0]), '1')
  assert.equal(textOf(byClass(cells1[3], 'mg-ledger-num')[0]), '2')
  assert.equal(textOf(byClass(cells1[4], 'mg-ledger-num')[0]), '3.2 小时')
  assert.equal(textOf(byClass(cells1[4], 'mg-ledger-redo')[0]), '6 个文件重做')
  const penalty1 = findAll(cells1[5], element => element.props['data-finding-kind'] === 'penalty')
  assert.equal(penalty1.length, 1)
  assert.equal(penalty1[0].props['data-level'], 'restrict')
  assert.equal(textOf(triggers(penalty1[0], 'penalty')[0]), '用户退回：沿用旧字段表')
  assert.equal(textOf(byClass(penalty1[0], 'mg-chip')[0]), '限制级')
  assert.equal(hasClass(byClass(penalty1[0], 'mg-chip')[0], 'mg-tone-restrict'), true)
  const exp1 = findAll(cells1[6], element => element.props['data-finding-kind'] === 'experience')
  assert.equal(exp1.length, 1)
  assert.equal(exp1[0].props['data-level'], 'prompt')
  assert.equal(textOf(triggers(exp1[0], 'experience')[0]), '核对字段表 → 生成月报')
  assert.equal(textOf(byClass(exp1[0], 'mg-repeat')[0]), '重复 ×3')
  assert.equal(textOf(byClass(exp1[0], 'mg-chip')[0]), '提示词级')
  assert.equal(hasClass(byClass(exp1[0], 'mg-chip')[0], 'mg-tone-prompt'), true)
  assert.equal(triggers(cells1[5], 'penalty')[0].type, 'span')
  assert.equal(triggers(cells1[5], 'penalty')[0].props.tabIndex, 0)
  assert.equal(triggers(cells1[5], 'penalty')[0].props['aria-expanded'], 'false')
  assert.equal(typeof triggers(cells1[5], 'penalty')[0].props.onClick, 'function')

  // 第 2 行：发布前检查（三个 0 弱化显示）
  const cells2 = cellsOf(rows[1])
  assert.equal(textOf(byClass(cells2[0], 'mg-ledger-name')[0]), '发布前检查')
  assert.equal(textOf(byClass(cells2[0], 'mg-ledger-meta')[0]), '发布助手 · 4 次发布')
  assert.equal(textOf(byClass(cells2[1], 'mg-ledger-num')[0]), '18 分')
  for (const index of [2, 3]) {
    assert.equal(textOf(byClass(cells2[index], 'mg-ledger-zero')[0]), '0')
    assert.equal(byClass(cells2[index], 'mg-ledger-num').length, 0)
  }
  assert.equal(textOf(byClass(cells2[4], 'mg-ledger-zero')[0]), '0')
  assert.equal(byClass(cells2[4], 'mg-ledger-redo').length, 0)
  assert.equal(textOf(cells2[5]), '无')
  assert.equal(byClass(cells2[5], 'mg-chip').length, 0)
  const exp2 = findAll(cells2[6], element => element.props['data-finding-kind'] === 'experience')
  assert.equal(exp2.length, 1)
  assert.equal(exp2[0].props['data-level'], 'method')
  assert.equal(textOf(triggers(exp2[0], 'experience')[0]), '五步同序 → 发布前检查')
  assert.equal(textOf(byClass(exp2[0], 'mg-repeat')[0]), '重复 ×4')
  assert.equal(textOf(byClass(exp2[0], 'mg-chip')[0]), '带参 TS 方法级')
  assert.equal(hasClass(byClass(exp2[0], 'mg-chip')[0], 'mg-tone-method'), true)

  // 第 3 行：README 标题修改（0.3 小时不是 0；添加记忆级；不收束）
  const cells3 = cellsOf(rows[2])
  assert.equal(textOf(byClass(cells3[4], 'mg-ledger-num')[0]), '0.3 小时')
  assert.equal(byClass(cells3[4], 'mg-ledger-zero').length, 0)
  const penalty3 = findAll(cells3[5], element => element.props['data-finding-kind'] === 'penalty')
  assert.equal(penalty3[0].props['data-level'], 'remember')
  assert.equal(textOf(byClass(penalty3[0], 'mg-chip')[0]), '添加记忆级')
  assert.equal(hasClass(byClass(penalty3[0], 'mg-chip')[0], 'mg-tone-remember'), true)
  const exp3 = findAll(cells3[6], element => element.props['data-finding-kind'] === 'experience')
  assert.equal(exp3[0].props['data-level'], 'uncollected')
  assert.equal(textOf(triggers(exp3[0], 'experience')[0]), '超时后先等 30 秒再重试')
  assert.equal(textOf(byClass(exp3[0], 'mg-repeat')[0]), '重复 ×2')
  assert.equal(textOf(byClass(exp3[0], 'mg-chip')[0]), '不收束')
  assert.equal(hasClass(byClass(exp3[0], 'mg-chip')[0], 'mg-tone-neutral'), true)

  // 行顺序与快照一致，默认没有展开的证据行
  assert.equal(evidenceRows(ui.tree).length, 0)
  await ui.unmount()
})

test('同一会话有多项时右列默认只显示首要一项；点击/键盘展开完整列表，每项仍可打开原证据；未知枚举不冒充已知级别', async () => {
  const row = rowMonthly()
  // 惩罚点故意把记忆级排在限制级前面：摘要应取最严重的已知级别（第一条限制级），不是盲取数组第 0 个。
  row.penaltyPoints = [
    { id: 'pen_remember_first', title: '先出现的记忆级', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: false },
    { id: 'pen_restrict_second', title: '后出现的限制级', level: 'restrict', levelLabel: '限制级', status: 'active', trial: true },
    { id: 'pen_restrict_third', title: '第三条限制级', level: 'restrict', levelLabel: '限制级', status: 'active', trial: true },
  ]
  row.experiencePoints = [
    { id: 'exp_monthly_1', title: '核对字段表 → 生成月报', repetitionCount: 3, level: 'prompt', levelLabel: '提示词级', status: 'trial', methodToolName: null },
    { id: 'exp_secondary', title: '第二条经验点', repetitionCount: 5, level: 'uncollected', levelLabel: '不收束', status: 'trial', methodToolName: null },
  ]
  const evidenceDoc = makeEvidence(row.conversationId)
  evidenceDoc.penaltyPoints = row.penaltyPoints.map(point => Object.assign({}, evidenceDoc.penaltyPoints[0], {
    id: point.id, title: point.title, level: point.level, levelLabel: point.levelLabel,
  }))
  evidenceDoc.experiencePoints = row.experiencePoints.map(point => Object.assign({}, evidenceDoc.experiencePoints[0], {
    id: point.id, title: point.title, level: point.level, levelLabel: point.levelLabel, repetitionCount: point.repetitionCount,
  }))
  const ui = createUi({
    fetch: url => {
      if (url === engine.CONSOLE_PATH) return Promise.resolve(jsonResponse(makeSnapshot({ rows: [row], status: { conversationCount: 1, eventCount: 9, policySummary: '策略校准：测试口径。' } })))
      return Promise.resolve(jsonResponse(evidenceDoc))
    },
  })
  await ui.mount()
  let cells = cellsOf(dataRows(ui.tree)[0])
  // 折叠态：两列各自只渲染首要一条，其余项连标题都不出现（不是只做视觉隐藏）。
  let penalties = findAll(cells[5], element => element.props['data-finding-kind'] === 'penalty')
  let experiences = findAll(cells[6], element => element.props['data-finding-kind'] === 'experience')
  assert.deepEqual(penalties.map(item => item.props['data-finding-id']), ['pen_restrict_second'])
  assert.deepEqual(penalties.map(item => textOf(byClass(item, 'mg-chip')[0])), ['限制级'])
  assert.deepEqual(experiences.map(item => item.props['data-finding-id']), ['exp_monthly_1'])
  assert.deepEqual(experiences.map(item => textOf(byClass(item, 'mg-chip')[0])), ['提示词级'])
  assert.equal(triggers(cells[5], 'penalty').length, 1)
  assert.equal(triggers(cells[6], 'experience').length, 1)
  let penaltyToggle = findAll(cells[5], element => element.props['data-finding-toggle'] === 'penalty')
  let expToggle = findAll(cells[6], element => element.props['data-finding-toggle'] === 'experience')
  assert.equal(penaltyToggle.length, 1)
  assert.equal(expToggle.length, 1)
  for (const toggle of [penaltyToggle[0], expToggle[0]]) {
    assert.equal(toggle.type, 'span')
    assert.equal(toggle.props.tabIndex, 0)
    assert.equal(toggle.props['aria-expanded'], 'false')
    assert.equal(typeof toggle.props.onClick, 'function')
    assert.equal(typeof toggle.props.onKeyDown, 'function')
  }
  assert.equal(textOf(penaltyToggle[0]), '另 2 项')
  assert.equal(textOf(expToggle[0]), '另 1 项')
  assert.equal(byTag(dataRows(ui.tree)[0], 'button').length, 0)

  // 点击「另 2 项」：首要项原样留在最前，其余项按原顺序完整列出，级别仍是各自真实级别。
  await ui.click(penaltyToggle[0])
  cells = cellsOf(dataRows(ui.tree)[0])
  penalties = findAll(cells[5], element => element.props['data-finding-kind'] === 'penalty')
  assert.deepEqual(penalties.map(item => item.props['data-finding-id']), ['pen_restrict_second', 'pen_remember_first', 'pen_restrict_third'])
  assert.deepEqual(penalties.map(item => textOf(byClass(item, 'mg-chip')[0])), ['限制级', '添加记忆级', '限制级'])
  assert.deepEqual(penalties.map(item => byClass(item, 'mg-chip')[0].props.className.includes('mg-tone-restrict')), [true, false, true])
  assert.deepEqual(penalties.map(item => byClass(item, 'mg-chip')[0].props.className.includes('mg-tone-remember')), [false, true, false])
  penaltyToggle = findAll(cells[5], element => element.props['data-finding-toggle'] === 'penalty')
  assert.equal(textOf(penaltyToggle[0]), '收起')
  assert.equal(penaltyToggle[0].props['aria-expanded'], 'true')
  assert.equal(triggers(cells[6], 'experience').length, 1, '展开惩罚点列不影响经验点列的折叠摘要')

  // 展开后的非首要项同样可点开原有只读证据，列表保持展开。
  const secondaryPenalty = penalties.find(item => item.props['data-finding-id'] === 'pen_remember_first')
  const secondaryTrigger = triggers(secondaryPenalty, 'penalty')[0]
  assert.equal(secondaryTrigger.props.tabIndex, 0)
  assert.equal(secondaryTrigger.props['aria-expanded'], 'false')
  await ui.click(secondaryTrigger)
  assert.equal(ui.calls.filter(call => call.url === engine.EVIDENCE_PATH + '?id=' + row.conversationId).length, 1)
  let evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 1)
  for (const text of ['惩罚点证据', '先出现的记忆级', '原话事实', '系统推断', '最近进化', '列名口径是旧版']) assert.equal(textOf(evidence[0]).includes(text), true, `非首要项证据缺少：${text}`)
  assert.equal(triggers(dataRows(ui.tree)[0], 'penalty').find(item => textOf(item) === '先出现的记忆级').props['aria-expanded'], 'true')
  assert.equal(findAll(cellsOf(dataRows(ui.tree)[0])[5], element => element.props['data-finding-toggle'] === 'penalty')[0].props['aria-expanded'], 'true')

  // Enter 收起惩罚点完整列表：摘要回到一条，已请求的证据仍保留在所属行下。
  penaltyToggle = findAll(cellsOf(dataRows(ui.tree)[0])[5], element => element.props['data-finding-toggle'] === 'penalty')
  assert.equal(await ui.key(penaltyToggle[0], 'Enter'), true)
  cells = cellsOf(dataRows(ui.tree)[0])
  assert.deepEqual(findAll(cells[5], element => element.props['data-finding-kind'] === 'penalty').map(item => item.props['data-finding-id']), ['pen_restrict_second'])
  penaltyToggle = findAll(cells[5], element => element.props['data-finding-toggle'] === 'penalty')
  assert.equal(textOf(penaltyToggle[0]), '另 2 项')
  assert.equal(penaltyToggle[0].props['aria-expanded'], 'false')
  assert.equal(evidenceRows(ui.tree).length, 1, '收起摘要列表不丢弃已打开的证据')

  // 空格展开经验点完整列表；其他按键不触发。展开项各自带重复次数和级别，非首要项也能打开对应证据（同会话复用缓存）。
  expToggle = findAll(cells[6], element => element.props['data-finding-toggle'] === 'experience')
  assert.equal(await ui.key(expToggle[0], 'a'), false)
  assert.equal(triggers(cellsOf(dataRows(ui.tree)[0])[6], 'experience').length, 1)
  expToggle = findAll(cellsOf(dataRows(ui.tree)[0])[6], element => element.props['data-finding-toggle'] === 'experience')
  assert.equal(await ui.key(expToggle[0], ' '), true)
  cells = cellsOf(dataRows(ui.tree)[0])
  experiences = findAll(cells[6], element => element.props['data-finding-kind'] === 'experience')
  assert.deepEqual(experiences.map(item => item.props['data-finding-id']), ['exp_monthly_1', 'exp_secondary'])
  assert.deepEqual(experiences.map(item => textOf(byClass(item, 'mg-chip')[0])), ['提示词级', '不收束'])
  assert.deepEqual(experiences.map(item => textOf(byClass(item, 'mg-repeat')[0])), ['重复 ×3', '重复 ×5'])
  assert.equal(findAll(cells[6], element => element.props['data-finding-toggle'] === 'experience')[0].props['aria-expanded'], 'true')
  const secondaryExperience = experiences.find(item => item.props['data-finding-id'] === 'exp_secondary')
  await ui.click(triggers(secondaryExperience, 'experience')[0])
  assert.equal(ui.calls.filter(call => call.url === engine.EVIDENCE_PATH + '?id=' + row.conversationId).length, 1, '同会话共用一次证据请求，不因展开项增多重复拉取')
  evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 2)
  assert.equal(textOf(evidence[1]).includes('经验点证据'), true)
  assert.equal(textOf(evidence[1]).includes('第二条经验点'), true)
  assert.equal(textOf(evidence[1]).includes('原话事实'), true)
  assert.equal(textOf(evidence[1]).includes('重复 ×5'), true)
  // 先展开的惩罚点证据仍排在经验点证据之前，不被后续操作清掉。
  assert.equal(textOf(evidence[0]).includes('先出现的记忆级'), true)
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-rule')[0]), '策略校准：测试口径。')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(1, 9))

  const odd = rowMonthly()
  odd.penaltyPoints = [{ id: 'p_odd', title: '未知枚举', level: 'severe', levelLabel: '自定义', status: 'active' }]
  odd.experiencePoints = [{ id: 'e_odd', title: '未知枚举', level: 'auto', levelLabel: '自定义', status: 'active' }]
  const ui2 = createUi({ fetch: async () => jsonResponse(makeSnapshot({ rows: [odd] })) })
  await ui2.mount()
  const oddCells = cellsOf(dataRows(ui2.tree)[0])
  assert.deepEqual(byClass(oddCells[5], 'mg-chip').map(chip => textOf(chip)), ['未知级别'])
  assert.deepEqual(byClass(oddCells[6], 'mg-chip').map(chip => textOf(chip)), ['未知级别'])
  assert.equal(hasClass(byClass(oddCells[5], 'mg-chip')[0], 'mg-tone-neutral'), true)
  await ui.unmount()
  await ui2.unmount()
})

test('真实空数据时显示诚实空态，不填任何示例行', async () => {
  const empty = makeSnapshot({ rows: [], status: { state: 'recording', conversationCount: 0, eventCount: 0, lastEventAt: null, policySummary: '策略校准：尚无数据时的口径。' } })
  const ui = createUi({ fetch: async () => jsonResponse(empty) })
  await ui.mount()
  const tree = ui.tree
  assert.equal(dataRows(tree).length, 0)
  assert.equal(evidenceRows(tree).length, 0)
  assert.equal(byClass(tree, 'mg-finding').length, 0)
  const body = byTag(tree, 'tbody')[0]
  const stateRows = elementChildren(body)
  assert.equal(stateRows.length, 1)
  const stateCell = elementChildren(stateRows[0])[0]
  assert.equal(stateCell.type, 'td')
  assert.equal(stateCell.props.colSpan, 7)
  assert.equal(textOf(stateCell), '尚无真实对话记录')
  assert.deepEqual(byTag(tree, 'th').map(th => textOf(th)), COLUMNS)
  assert.equal(textOf(byClass(tree, 'mg-ledger-foot')[0]), liveStatus(0, 0))
  assert.equal(byClass(tree, 'mg-ledger-foot')[0].props['data-phase'], 'live')
  await ui.unmount()
})

// ─────────────────────────── 首次拉取、轮询与实时更新 ───────────────────────────

test('首次立即拉取 console；成功后每 1000ms 轮询且上一轮未结束不发下一轮', async () => {
  const first = deferred()
  const second = deferred()
  const third = deferred()
  const queue = [first, second, third]
  const ui = createUi({ fetch: () => queue.shift().promise })
  await ui.mount()

  assert.equal(ui.calls.length, 1)
  const [firstCall] = ui.calls
  assert.equal(firstCall.url, '/api/neuro-memory/console')
  assert.equal(firstCall.init.method, 'GET')
  assert.equal(firstCall.init.cache, 'no-store')
  assert.deepEqual(firstCall.init.headers, { accept: 'application/json' })
  assert.ok(firstCall.init.signal instanceof AbortSignal)

  // 首轮未返回：显示读取中，不编造行。
  assert.equal(dataRows(ui.tree).length, 0)
  assert.equal(textOf(byTag(ui.tree, 'tbody')[0]), '正在读取真实会话记录…')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), '正在读取真实会话记录…')
  assert.equal(ui.timers.size, 0, '上一轮结束前不应排下一轮')

  first.resolve(jsonResponse(makeSnapshot({ rev: 1, rows: [rowMonthly(), rowRelease()], status: { conversationCount: 2, eventCount: 3456, policySummary: '策略校准：测试口径。' } })))
  await ui.settle()
  assert.equal(dataRows(ui.tree).length, 2)
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(2, 3456))
  assert.equal(ui.timers.size, 1)
  assert.deepEqual(Array.from(ui.timers.values()).map(timer => timer.delay), [1000])

  // 到点发起第二轮，但第二轮保持未决。
  await ui.advance(1000)
  assert.equal(ui.calls.length, 2)
  assert.equal(dataRows(ui.tree).length, 2, '等待新快照期间保留已显示的行')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(2, 3456))
  assert.equal(ui.timers.size, 0)
  // 再推进时间也不会重叠发请求。
  await ui.advance(1000)
  await ui.advance(1000)
  assert.equal(ui.calls.length, 2)

  // 第二轮返回：新会话与更新后的数字自动出现，仍保留旧行（不整表清空）。
  const monthlyUpdated = rowMonthly()
  monthlyUpdated.title = '月报生成 · 已更新'
  monthlyUpdated.durationLabel = '45 分'
  monthlyUpdated.problemCount = 2
  monthlyUpdated.penaltyPoints[0].level = 'remember'
  const fourth = deferred()
  queue.push(fourth)
  second.resolve(jsonResponse(makeSnapshot({ rev: 2, generatedAt: GENERATED_AT + 1000, rows: [monthlyUpdated, rowRelease(), rowReadme()], status: { conversationCount: 3, eventCount: 4001, policySummary: '策略校准：更新后的口径。' } })))
  await ui.settle()
  const rows = dataRows(ui.tree)
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map(row => row.props['data-conversation-id']), ['d0133bed-0001', 'd0133bed-0002', 'd0133bed-0003'])
  const cells = cellsOf(rows[0])
  assert.equal(textOf(byClass(cells[0], 'mg-ledger-name')[0]), '月报生成 · 已更新')
  assert.equal(textOf(byClass(cells[1], 'mg-ledger-num')[0]), '45 分')
  assert.equal(textOf(byClass(cells[2], 'mg-ledger-num')[0]), '2')
  assert.equal(textOf(byClass(cells[5], 'mg-chip')[0]), '添加记忆级', '级别变化按最新快照渲染')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-rule')[0]), '策略校准：更新后的口径。')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(3, 4001, GENERATED_AT + 1000))
  assert.equal(ui.calls.length, 2)
  assert.equal(ui.timers.size, 1)

  await ui.advance(1000)
  assert.equal(ui.calls.length, 3)
  third.resolve(jsonResponse(makeSnapshot({ rev: 3, rows: [rowRelease(), rowReadme()], status: { conversationCount: 2, eventCount: 4002, policySummary: '策略校准：更新后的口径。' } })))
  await ui.settle()
  assert.deepEqual(dataRows(ui.tree).map(row => row.props['data-conversation-id']), ['d0133bed-0002', 'd0133bed-0003'])
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(2, 4002))
  await ui.unmount()
})

test('接口失败、非 2xx 或非真实快照时保留最近一次成功数据并显示重试，恢复后继续更新', async () => {
  const responses = [
    () => Promise.resolve(jsonResponse(makeSnapshot())),
    () => Promise.reject(new Error('network down')),
    () => Promise.resolve(jsonResponse({ error: 'internal', code: 'E500' }, 500)),
    () => Promise.resolve(jsonResponse(makeSnapshot({ rev: 2, source: 'demo', rows: [rowReadme()] }))),
    () => Promise.resolve({ ok: true, status: 200, json: async () => { throw new Error('bad json') } }),
    () => Promise.resolve(jsonResponse(makeSnapshot({ rev: 3, generatedAt: GENERATED_AT + 2000, rows: [rowRelease()], status: { conversationCount: 1, eventCount: 5000, policySummary: '策略校准：恢复后的口径。' } }))),
  ]
  let index = 0
  const ui = createUi({ fetch: () => responses[Math.min(index++, responses.length - 1)]() })
  await ui.mount()
  assert.equal(dataRows(ui.tree).length, 3)
  assert.equal(ui.tree.props.children[1].props.children[2].props['data-phase'], 'live')

  for (let attempt = 0; attempt < 4; attempt++) {
    await ui.advance(1000)
    assert.equal(ui.calls.length, 2 + attempt)
    assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), '连接中断，重试中')
    assert.equal(byClass(ui.tree, 'mg-ledger-foot')[0].props['data-phase'], 'error')
    assert.equal(dataRows(ui.tree).length, 3, '失败期间不得清空最近一次成功的行')
    assert.equal(textOf(byClass(cellsOf(dataRows(ui.tree)[0])[0], 'mg-ledger-name')[0]), '月报生成')
    assert.equal(textOf(byClass(ui.tree, 'mg-ledger-rule')[0]), '策略校准：只在同任务、同规模间比较。看对话时间、问题量、反驳、返工。')
    assert.equal(ui.timers.size, 1, '失败后仍应安排下一次重试')
  }

  await ui.advance(1000)
  assert.equal(ui.calls.length, 6)
  assert.equal(dataRows(ui.tree).length, 1)
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(1, 5000, GENERATED_AT + 2000))
  assert.equal(byClass(ui.tree, 'mg-ledger-foot')[0].props['data-phase'], 'live')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-rule')[0]), '策略校准：恢复后的口径。')
  await ui.unmount()
})

test('多项摘要列表在断线重试与快照更新期间保持展开，并按最新快照重选首要项', async () => {
  const row = rowMonthly()
  row.penaltyPoints = [
    { id: 'pen_remember_first', title: '先出现的记忆级', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: false },
    { id: 'pen_restrict_second', title: '后出现的限制级', level: 'restrict', levelLabel: '限制级', status: 'active', trial: true },
    { id: 'pen_remember_third', title: '第三条记忆级', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: false },
  ]
  row.experiencePoints = [
    { id: 'exp_monthly_1', title: '核对字段表 → 生成月报', repetitionCount: 3, level: 'prompt', levelLabel: '提示词级', status: 'trial', methodToolName: null },
    { id: 'exp_secondary', title: '第二条经验点', repetitionCount: 5, level: 'uncollected', levelLabel: '不收束', status: 'trial', methodToolName: null },
  ]
  const updated = rowMonthly()
  updated.title = '月报生成 · 最新快照'
  updated.penaltyPoints = [
    { id: 'pen_remember_first', title: '先出现的记忆级', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: false },
    { id: 'pen_remember_third', title: '第三条记忆级', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: false },
  ]
  updated.experiencePoints = row.experiencePoints.slice()
  const responses = [
    () => Promise.resolve(jsonResponse(makeSnapshot({ rev: 1, rows: [row], status: { conversationCount: 1, eventCount: 100, policySummary: '策略校准：修正前。' } }))),
    () => Promise.reject(new Error('network down')),
    () => Promise.resolve(jsonResponse(makeSnapshot({ rev: 2, generatedAt: GENERATED_AT + 1000, rows: [updated], status: { conversationCount: 1, eventCount: 101, policySummary: '策略校准：修正后。' } }))),
  ]
  let index = 0
  const ui = createUi({ fetch: () => responses[Math.min(index++, responses.length - 1)]() })
  await ui.mount()
  let cells = cellsOf(dataRows(ui.tree)[0])
  await ui.click(findAll(cells[5], element => element.props['data-finding-toggle'] === 'penalty')[0])
  await ui.click(findAll(cells[6], element => element.props['data-finding-toggle'] === 'experience')[0])
  cells = cellsOf(dataRows(ui.tree)[0])
  assert.deepEqual(findAll(cells[5], element => element.props['data-finding-kind'] === 'penalty').map(item => item.props['data-finding-id']), ['pen_restrict_second', 'pen_remember_first', 'pen_remember_third'])
  assert.deepEqual(findAll(cells[6], element => element.props['data-finding-kind'] === 'experience').map(item => item.props['data-finding-id']), ['exp_monthly_1', 'exp_secondary'])

  // 断线：仍显示最近一次成功快照与已展开的完整列表，状态行改为重试中。
  await ui.advance(1000)
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), '连接中断，重试中')
  assert.equal(dataRows(ui.tree).length, 1)
  cells = cellsOf(dataRows(ui.tree)[0])
  assert.equal(textOf(byClass(cells[0], 'mg-ledger-name')[0]), '月报生成')
  assert.equal(findAll(cells[5], element => element.props['data-finding-kind'] === 'penalty').length, 3)
  assert.equal(findAll(cells[6], element => element.props['data-finding-kind'] === 'experience').length, 2)
  assert.equal(findAll(cells[5], element => element.props['data-finding-toggle'] === 'penalty')[0].props['aria-expanded'], 'true')
  assert.equal(findAll(cells[6], element => element.props['data-finding-toggle'] === 'experience')[0].props['aria-expanded'], 'true')

  // 恢复后 rev 变化：展开状态保留，首要惩罚点按新快照重新选为第一条记忆级，旧限制级不再残留。
  await ui.advance(1000)
  assert.equal(byClass(ui.tree, 'mg-ledger-foot')[0].props['data-phase'], 'live')
  assert.equal(byClass(ui.tree, 'mg-ledger-foot')[0].props['data-rev'], '2')
  cells = cellsOf(dataRows(ui.tree)[0])
  assert.equal(textOf(byClass(cells[0], 'mg-ledger-name')[0]), '月报生成 · 最新快照')
  assert.deepEqual(findAll(cells[5], element => element.props['data-finding-kind'] === 'penalty').map(item => item.props['data-finding-id']), ['pen_remember_first', 'pen_remember_third'])
  assert.deepEqual(findAll(cells[5], element => element.props['data-finding-kind'] === 'penalty').map(item => textOf(byClass(item, 'mg-chip')[0])), ['添加记忆级', '添加记忆级'])
  assert.deepEqual(findAll(cells[6], element => element.props['data-finding-kind'] === 'experience').map(item => item.props['data-finding-id']), ['exp_monthly_1', 'exp_secondary'])
  assert.equal(findAll(cells[5], element => element.props['data-finding-toggle'] === 'penalty')[0].props['aria-expanded'], 'true')
  assert.equal(findAll(cells[6], element => element.props['data-finding-toggle'] === 'experience')[0].props['aria-expanded'], 'true')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-rule')[0]), '策略校准：修正后。')
  assert.equal(ui.calls.filter(call => call.url.includes('/evidence')).length, 0, '仅展开摘要列表不应预取证据')
  await ui.unmount()
})

test('首次就失败时不显示任何伪造行；只显示暂不可读与重试中，稍后成功即恢复', async () => {
  const responses = [
    () => Promise.reject(new Error('offline')),
    () => Promise.resolve(jsonResponse(makeSnapshot({ source: 'fixture' }))),
    () => Promise.resolve(jsonResponse(makeSnapshot({ version: 99 }))),
    () => Promise.resolve(jsonResponse(makeSnapshot({ rows: [rowMonthly()], status: { conversationCount: 1, eventCount: 10, policySummary: '策略校准：恢复。' } }))),
  ]
  let index = 0
  const ui = createUi({ fetch: () => responses[Math.min(index++, responses.length - 1)]() })
  await ui.mount()
  assert.equal(dataRows(ui.tree).length, 0)
  assert.equal(textOf(byTag(ui.tree, 'tbody')[0]), '暂时无法读取真实会话记录')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), '连接中断，重试中')
  assert.equal(byClass(ui.tree, 'mg-finding').length, 0)

  await ui.advance(1000)
  assert.equal(dataRows(ui.tree).length, 0)
  assert.equal(textOf(byTag(ui.tree, 'tbody')[0]), '暂时无法读取真实会话记录')
  await ui.advance(1000)
  assert.equal(dataRows(ui.tree).length, 0)
  assert.equal(textOf(byTag(ui.tree, 'tbody')[0]), '暂时无法读取真实会话记录')

  await ui.advance(1000)
  assert.equal(dataRows(ui.tree).length, 1)
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(1, 10))
  assert.equal(byClass(ui.tree, 'mg-ledger-foot')[0].props['data-phase'], 'live')
  await ui.unmount()
})

test('页面隐藏时暂停轮询，重新可见立即拉取一次，之后恢复每 1000ms', async () => {
  const snapshots = [makeSnapshot(), makeSnapshot({ rev: 2, rows: [rowMonthly()], status: { conversationCount: 1, eventCount: 3500, policySummary: '策略校准：可见后更新。' } }), makeSnapshot({ rev: 3, rows: [rowReadme()], status: { conversationCount: 1, eventCount: 3600, policySummary: '策略校准：恢复轮询。' } })]
  let index = 0
  const ui = createUi({ fetch: () => Promise.resolve(jsonResponse(snapshots[Math.min(index++, snapshots.length - 1)])) })
  await ui.mount()
  assert.equal(ui.calls.length, 1)
  assert.equal(ui.timers.size, 1)
  assert.equal(ui.document.listenerCount('visibilitychange'), 1)

  ui.document.visibilityState = 'hidden'
  ui.document.dispatch('visibilitychange')
  assert.equal(ui.timers.size, 0, '隐藏时应清掉待触发的轮询')
  await ui.advance(1000)
  await ui.advance(5000)
  assert.equal(ui.calls.length, 1, '隐藏期间不得发请求')
  assert.equal(dataRows(ui.tree).length, 3, '隐藏期间保留已显示内容')

  ui.document.visibilityState = 'visible'
  ui.document.dispatch('visibilitychange')
  assert.equal(ui.calls.length, 2, '重新可见应立即拉取')
  await ui.settle()
  assert.equal(dataRows(ui.tree).length, 1)
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(1, 3500))
  assert.equal(ui.timers.size, 1)
  await ui.advance(1000)
  assert.equal(ui.calls.length, 3)
  assert.equal(dataRows(ui.tree).length, 1)
  assert.equal(textOf(byClass(cellsOf(dataRows(ui.tree)[0])[0], 'mg-ledger-name')[0]), 'README 标题修改')
  await ui.unmount()
})

test('页面初始隐藏时不发请求，变为可见才首次拉取', async () => {
  let calls = 0
  const ui = createUi({ visibility: 'hidden', fetch: () => { calls++; return Promise.resolve(jsonResponse(makeSnapshot())) } })
  await ui.mount()
  assert.equal(calls, 0)
  assert.equal(ui.timers.size, 0)
  assert.equal(textOf(byTag(ui.tree, 'tbody')[0]), '正在读取真实会话记录…')
  ui.document.visibilityState = 'visible'
  ui.document.dispatch('visibilitychange')
  await ui.settle()
  assert.equal(calls, 1)
  assert.equal(dataRows(ui.tree).length, 3)
  await ui.unmount()
})

test('隐藏发生时有请求在途：完成后不排下一轮，重新可见立即补拉；不重叠', async () => {
  const first = deferred()
  const second = deferred()
  const third = deferred()
  const queue = [first, second, third]
  const ui = createUi({ fetch: () => queue.shift().promise })
  await ui.mount()
  first.resolve(jsonResponse(makeSnapshot()))
  await ui.settle()
  await ui.advance(1000) // 第二轮在途
  assert.equal(ui.calls.length, 2)
  ui.document.visibilityState = 'hidden'
  ui.document.dispatch('visibilitychange')
  // 第二轮在隐藏后返回：允许显示，但不再排定时器。
  second.resolve(jsonResponse(makeSnapshot({ rev: 2, rows: [rowRelease()], status: { conversationCount: 1, eventCount: 4000, policySummary: '策略校准：隐藏时返回。' } })))
  await ui.settle()
  assert.equal(ui.timers.size, 0)
  assert.equal(dataRows(ui.tree).length, 1)
  await ui.advance(1000)
  assert.equal(ui.calls.length, 2)
  // 重新可见：立即第三轮。
  ui.document.visibilityState = 'visible'
  ui.document.dispatch('visibilitychange')
  assert.equal(ui.calls.length, 3)
  third.resolve(jsonResponse(makeSnapshot({ rev: 3, rows: [rowReadme()], status: { conversationCount: 1, eventCount: 4100, policySummary: '策略校准：恢复。' } })))
  await ui.settle()
  assert.equal(dataRows(ui.tree).length, 1)
  assert.equal(textOf(byClass(cellsOf(dataRows(ui.tree)[0])[0], 'mg-ledger-name')[0]), 'README 标题修改')
  assert.equal(ui.timers.size, 1)
  await ui.unmount()
})

test('卸载清理轮询计时器、可见性监听与在途请求的 AbortController', async () => {
  // 场景 1：请求在途时卸载。
  const first = deferred()
  let firstSignal = null
  const ui = createUi({ fetch: (url, init) => { firstSignal = init.signal; return first.promise } })
  await ui.mount()
  assert.equal(ui.calls.length, 1)
  assert.equal(firstSignal.aborted, false)
  assert.equal(ui.document.listenerCount('visibilitychange'), 1)
  await ui.unmount()
  assert.equal(firstSignal.aborted, true)
  assert.equal(ui.document.listenerCount('visibilitychange'), 0)
  assert.equal(ui.timers.size, 0)
  first.resolve(jsonResponse(makeSnapshot()))
  await ui.settle()

  // 场景 2：成功后已有待触发的轮询计时器时卸载。
  let calls = 0
  const ui2 = createUi({ fetch: () => { calls++; return Promise.resolve(jsonResponse(makeSnapshot())) } })
  await ui2.mount()
  assert.equal(calls, 1)
  assert.equal(ui2.timers.size, 1)
  await ui2.unmount()
  assert.equal(ui2.timers.size, 0)
  assert.equal(ui2.document.listenerCount('visibilitychange'), 0)
  await ui2.advance(1000)
  await ui2.advance(5000)
  assert.equal(calls, 1, '卸载后不得继续轮询或更新界面')

  // 场景 3：卸载发生在等待下一次重试期间。
  let failures = 0
  const ui3 = createUi({ fetch: () => { failures++; return Promise.reject(new Error('down')) } })
  await ui3.mount()
  assert.equal(failures, 1)
  assert.equal(ui3.timers.size, 1)
  await ui3.unmount()
  assert.equal(ui3.timers.size, 0)
  await ui3.advance(1000)
  assert.equal(failures, 1)
})

// ─────────────────────────── 行内证据（唯一交互） ───────────────────────────

test('点击惩罚点标题就地展开只读证据行：原话事实、实际后果、当前级别理由与最近进化分开展示', async () => {
  const evidenceDeferred = deferred()
  const evidenceCalls = []
  const ui = createUi({
    fetch: (url) => {
      if (url === '/api/neuro-memory/console') return Promise.resolve(jsonResponse(makeSnapshot()))
      evidenceCalls.push(url)
      return evidenceDeferred.promise
    },
  })
  await ui.mount()
  assert.equal(ui.calls.length, 1, '首屏不预取证据')
  let rows = dataRows(ui.tree)
  let trigger = triggers(rows[0], 'penalty')[0]
  assert.equal(trigger.props['aria-expanded'], 'false')
  await ui.click(trigger)

  // 请求按需发出，等待期间显示加载提示。
  assert.equal(evidenceCalls.length, 1)
  assert.equal(evidenceCalls[0], '/api/neuro-memory/evidence?id=d0133bed-0001')
  const evidenceCall = ui.calls[1]
  assert.equal(evidenceCall.init.method, 'GET')
  assert.equal(evidenceCall.init.cache, 'no-store')
  assert.deepEqual(evidenceCall.init.headers, { accept: 'application/json' })
  assert.ok(evidenceCall.init.signal instanceof AbortSignal)

  let evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 1)
  // 证据行紧跟所属会话行下方，且与表格同宽（colSpan 7）。
  const tbody = byTag(ui.tree, 'tbody')[0]
  const bodyChildren = elementChildren(tbody)
  const mainIndex = bodyChildren.indexOf(dataRows(ui.tree)[0])
  assert.ok(mainIndex >= 0)
  assert.equal(bodyChildren[mainIndex + 1], evidence[0])
  const evidenceCell = elementChildren(evidence[0])[0]
  assert.equal(evidenceCell.type, 'td')
  assert.equal(evidenceCell.props.colSpan, 7)
  assert.equal(textOf(evidence[0]).includes('正在读取证据…'), true)
  assert.equal(textOf(evidence[0]).includes('惩罚点证据'), true)
  assert.equal(textOf(evidence[0]).includes('用户退回：沿用旧字段表'), true)
  assert.equal(dataRows(ui.tree).length, 3, '展开证据不改变对话行数')

  rows = dataRows(ui.tree)
  trigger = triggers(rows[0], 'penalty')[0]
  assert.equal(trigger.props['aria-expanded'], 'true')
  assert.equal(hasClass(trigger, 'is-open'), true)

  evidenceDeferred.resolve(jsonResponse(makeEvidence('d0133bed-0001')))
  await ui.settle()
  evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 1)
  const panelText = textOf(evidence[0])
  assert.equal(panelText.includes('正在读取证据…'), false)
  for (const heading of ['原话事实', '系统推断', '最近进化']) assert.equal(panelText.includes(heading), true, `缺少分区：${heading}`)

  const factsSection = sectionByHeading(evidence[0], '原话事实')
  const inferenceSection = sectionByHeading(evidence[0], '系统推断')
  const historySection = sectionByHeading(evidence[0], '最近进化')
  assert.ok(factsSection && inferenceSection && historySection)
  const factsText = textOf(factsSection)
  assert.equal(factsText.includes('用户原话'), true)
  assert.equal(factsText.includes('列名口径是旧版，已经完工的月报不能直接用，相关文件要重做。'), true)
  assert.equal(factsText.includes('反驳事件'), true)
  assert.equal(factsText.includes('#42'), true)
  assert.equal(factsText.includes('实际后果'), true)
  assert.equal(factsText.includes('返工 3.2 小时（11520000 ms） · 6 个文件重做 · 重试 1 次'), true)
  assert.equal(factsText.includes(`会话 d0133bed-0001 · 事件 #42 · 用户 · ${localClock(GENERATED_AT - 60000)}`), true)
  assert.equal(factsText.includes(`会话 d0133bed-0001 · 事件 #45 · 助手 · ${localClock(GENERATED_AT - 50000)}`), true)
  assert.equal(factsText.includes('收到，按字段表 v4 重做。'), true)
  assert.equal(factsText.includes('级别理由'), false, '事实区不得混入系统推断')

  const inferenceText = textOf(inferenceSection)
  assert.equal(inferenceText.includes('级别理由'), true)
  assert.equal(inferenceText.includes('同队列稳定再犯，仅提醒不足。'), true)
  assert.equal(inferenceText.includes('可核验前提'), true)
  assert.equal(inferenceText.includes('先读取字段表 v4，再生成月报。'), true)
  assert.equal(inferenceText.includes('任务归类'), true)
  assert.equal(inferenceText.includes('回合 2 · 生成月报 · 3 份 · report:3 · completed'), true)
  assert.equal(inferenceText.includes('列名口径是旧版'), false, '系统推断区不得混入原始引文')

  const historyText = textOf(historySection)
  assert.equal(historyText.includes('提取'), true)
  assert.equal(historyText.includes('新提取 → 添加记忆级'), true)
  assert.equal(historyText.includes('用户反驳并发生返工'), true)
  assert.equal(historyText.includes('证据 #42、#45'), true)
  assert.equal(historyText.includes('升级'), true)
  assert.equal(historyText.includes('extract'), false)
  assert.equal(historyText.includes('添加记忆级 → 限制级'), true)
  assert.equal(historyText.includes('证据稳定且前提可核验'), true)
  assert.equal(historyText.includes(`证据 #42、#45、#47`), true)
  assert.equal(textOf(evidence[0]).includes('限制级'), true)
  assert.equal(byTag(evidence[0], 'button').length, 0)
  assert.equal(findAll(evidence[0], element => element.props.onClick !== undefined).length, 0, '证据展开区内没有其他可点击控件')

  // 再次点击收起；同一 rev 内重新展开走缓存，不再请求。
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.equal(evidenceRows(ui.tree).length, 0)
  assert.equal(evidenceCalls.length, 1)
  assert.equal(triggers(dataRows(ui.tree)[0], 'penalty')[0].props['aria-expanded'], 'false')
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.equal(evidenceRows(ui.tree).length, 1)
  assert.equal(textOf(evidenceRows(ui.tree)[0]).includes('列名口径是旧版'), true)
  assert.equal(evidenceCalls.length, 1, '同一 rev 的证据应复用缓存')
  await ui.unmount()
})

test('经验点证据展示重复发生、步骤、方法登记与参数、收束理由及历史', async () => {
  const ui = createUi({
    fetch: (url) => {
      if (url === '/api/neuro-memory/console') return Promise.resolve(jsonResponse(makeSnapshot()))
      return Promise.resolve(jsonResponse(makeEvidence('d0133bed-0001')))
    },
  })
  await ui.mount()
  const experienceTrigger = triggers(dataRows(ui.tree)[0], 'experience')[0]
  await ui.click(experienceTrigger)
  const evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 1)
  assert.equal(dataRows(ui.tree).length, 3)
  const panelText = textOf(evidence[0])
  assert.equal(panelText.includes('经验点证据'), true)
  assert.equal(panelText.includes('核对字段表 → 生成月报'), true)
  assert.equal(panelText.includes('重复 ×3'), true)
  assert.equal(panelText.includes('提示词级'), true)

  const factsSection = sectionByHeading(evidence[0], '原话事实')
  const inferenceSection = sectionByHeading(evidence[0], '系统推断')
  const historySection = sectionByHeading(evidence[0], '最近进化')
  assert.ok(factsSection && inferenceSection && historySection)
  const factsText = textOf(factsSection)
  assert.equal(factsText.includes('重复发生'), true)
  assert.equal(factsText.includes('回合 ep_monthly_1：事件 #11、#13、#15'), true)
  assert.equal(factsText.includes('回合 ep_monthly_2：事件 #21、#23、#25'), true)
  assert.equal(factsText.includes('方法步骤'), true)
  assert.equal(factsText.includes('read_file · 字段表 v4'), true)
  assert.equal(factsText.includes('write_report · 11 月月报'), true)
  assert.equal(factsText.includes('方法登记'), true)
  assert.equal(factsText.includes('v2 · 注册工具 neuro_report_check · 源文件 methods/exp_monthly_1/v2.ts'), true)
  assert.equal(factsText.includes('方法参数'), true)
  assert.equal(factsText.includes('month: string（必填）；template: string（可选）'), true)
  assert.equal(factsText.includes(`会话 d0133bed-0001 · 事件 #15 · 工具 · ${localClock(GENERATED_AT - 20000)}`), true)
  assert.equal(factsText.includes('字段表 v4 已读取'), true)

  const inferenceText = textOf(inferenceSection)
  assert.equal(inferenceText.includes('收束理由'), true)
  assert.equal(inferenceText.includes('同队列重复成功三次，先提示词级试用。'), true)
  assert.equal(inferenceText.includes('回合 2 · 生成月报 · 3 份 · report:3 · completed'), true)

  const historyText = textOf(historySection)
  assert.equal(historyText.includes('提取'), true)
  assert.equal(historyText.includes('extract'), false)
  assert.equal(historyText.includes('新提取 → 提示词级'), true)
  assert.equal(historyText.includes('重复成功模式'), true)
  assert.equal(historyText.includes('证据 #11、#13、#15'), true)

  await ui.click(triggers(dataRows(ui.tree)[0], 'experience')[0])
  assert.equal(evidenceRows(ui.tree).length, 0)
  await ui.unmount()
})

test('同一会话的惩罚点与经验点共用一次证据请求；不同会话分别按需请求', async () => {
  const evidenceUrls = []
  const docs = {
    'd0133bed-0001': makeEvidence('d0133bed-0001'),
    'd0133bed-0002': makeEvidence('d0133bed-0002', { penaltyPoints: [], experiencePoints: [], tasks: [] }),
  }
  const ui = createUi({
    fetch: (url) => {
      if (url === '/api/neuro-memory/console') return Promise.resolve(jsonResponse(makeSnapshot()))
      const id = decodeURIComponent(url.split('id=')[1] || '')
      evidenceUrls.push(id)
      return Promise.resolve(jsonResponse(docs[id]))
    },
  })
  await ui.mount()
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  await ui.click(triggers(dataRows(ui.tree)[0], 'experience')[0])
  assert.deepEqual(evidenceUrls, ['d0133bed-0001'])
  let evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 2)
  assert.equal(textOf(evidence[0]).includes('惩罚点证据'), true)
  assert.equal(textOf(evidence[1]).includes('经验点证据'), true)
  assert.equal(textOf(evidence[0]).includes('列名口径是旧版'), true)
  assert.equal(textOf(evidence[1]).includes('方法登记'), true)

  // 展开另一会话的证据，单独请求并只在其自身行下方出现。
  const secondRow = dataRows(ui.tree)[1]
  await ui.click(findAll(secondRow, element => element.props['data-evidence-trigger'] === 'experience')[0])
  assert.deepEqual(evidenceUrls, ['d0133bed-0001', 'd0133bed-0002'])
  evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 3)
  const bodyChildren = elementChildren(byTag(ui.tree, 'tbody')[0])
  const row2 = dataRows(ui.tree)[1]
  assert.equal(bodyChildren[bodyChildren.indexOf(row2) + 1].props['data-evidence-for'].startsWith('d0133bed-0002'), true)
  assert.equal(textOf(evidence[2]).includes('证据文档中暂无这一条目的记录'), true)

  // 只收起第一条会话的惩罚点证据，其余保持展开。
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.equal(evidenceRows(ui.tree).length, 2)
  assert.equal(evidenceRows(ui.tree).some(row => row.props['data-evidence-for'].includes('pen_monthly_1')), false)
  await ui.unmount()
})

test('证据区支持键盘 Enter / 空格切换，其他按键不触发', async () => {
  const ui = createUi({
    fetch: (url) => {
      if (url === '/api/neuro-memory/console') return Promise.resolve(jsonResponse(makeSnapshot()))
      return Promise.resolve(jsonResponse(makeEvidence('d0133bed-0001')))
    },
  })
  await ui.mount()
  let trigger = triggers(dataRows(ui.tree)[0], 'penalty')[0]
  assert.equal(typeof trigger.props.onKeyDown, 'function')
  assert.equal(await ui.key(trigger, 'a'), false)
  assert.equal(evidenceRows(ui.tree).length, 0)
  trigger = triggers(dataRows(ui.tree)[0], 'penalty')[0]
  assert.equal(await ui.key(trigger, 'Enter'), true)
  assert.equal(evidenceRows(ui.tree).length, 1)
  trigger = triggers(dataRows(ui.tree)[0], 'penalty')[0]
  assert.equal(await ui.key(trigger, ' '), true)
  assert.equal(evidenceRows(ui.tree).length, 0)
  await ui.unmount()
})

test('证据请求失败时只在行内提示，保留真实对话行；重新展开可重试成功', async () => {
  let evidenceAttempt = 0
  const ui = createUi({
    fetch: (url) => {
      if (url === '/api/neuro-memory/console') return Promise.resolve(jsonResponse(makeSnapshot()))
      evidenceAttempt++
      if (evidenceAttempt === 1) return Promise.resolve(jsonResponse({ error: 'internal', code: 'E500' }, 500))
      if (evidenceAttempt === 2) return Promise.resolve(jsonResponse({ error: 'not found', code: 'E404' }, 404))
      if (evidenceAttempt === 3) return Promise.resolve(jsonResponse(makeEvidence('someone-else')))
      return Promise.resolve(jsonResponse(makeEvidence('d0133bed-0001')))
    },
  })
  await ui.mount()
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.equal(ui.calls.length, 2)
  let evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 1)
  assert.equal(textOf(evidence[0]).includes('证据读取失败，收起后重新展开可重试'), true)
  assert.equal(dataRows(ui.tree).length, 3, '证据失败不影响对话列表')
  assert.equal(textOf(byClass(ui.tree, 'mg-ledger-foot')[0]), liveStatus(3, 3456), '证据失败不把 console 状态改为断线')

  // 收起再展开：重试；404 仍失败。
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.equal(evidenceAttempt, 2)
  assert.equal(textOf(evidenceRows(ui.tree)[0]).includes('证据读取失败'), true)

  // 文档身份不匹配（不是本会话的证据）同样拒绝渲染。
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.equal(evidenceAttempt, 3)
  assert.equal(textOf(evidenceRows(ui.tree)[0]).includes('证据读取失败'), true)
  assert.equal(textOf(evidenceRows(ui.tree)[0]).includes('列名口径是旧版'), false)

  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.equal(evidenceAttempt, 4)
  evidence = evidenceRows(ui.tree)
  assert.equal(textOf(evidence[0]).includes('列名口径是旧版'), true)
  assert.equal(textOf(evidence[0]).includes('证据读取失败'), false)
  await ui.unmount()
})

test('快照 rev 变化时刷新展开中的证据并保留展开状态；过期的证据响应不覆盖新证据', async () => {
  const slowOld = deferred()
  const fastNew = deferred()
  const evidenceDocs = [slowOld, fastNew]
  let evidenceCalls = 0
  let consoleCalls = 0
  const consoleSnapshots = [
    makeSnapshot(),
    makeSnapshot({ rev: 2, generatedAt: GENERATED_AT + 1000, rows: [(() => { const row = rowMonthly(); row.title = '月报生成 · rev2'; return row })(), rowRelease(), rowReadme()], status: { conversationCount: 3, eventCount: 3500, policySummary: '策略校准：rev2 口径。' } }),
  ]
  const ui = createUi({
    fetch: (url) => {
      if (url === '/api/neuro-memory/console') return Promise.resolve(jsonResponse(consoleSnapshots[Math.min(consoleCalls++, 1)]))
      evidenceCalls++
      return evidenceDocs[Math.min(evidenceCalls - 1, 1)].promise
    },
  })
  await ui.mount()
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.equal(evidenceCalls, 1)
  assert.equal(textOf(evidenceRows(ui.tree)[0]).includes('正在读取证据…'), true)

  // rev 2 到达：同一展开项自动为 rev 2 重新请求证据。
  await ui.advance(1000)
  assert.equal(consoleCalls, 2)
  assert.equal(evidenceCalls, 2)
  let evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 1, '刷新期间展开状态保持')
  assert.equal(textOf(evidence[0]).includes('正在读取证据…'), true)
  assert.equal(textOf(byClass(cellsOf(dataRows(ui.tree)[0])[0], 'mg-ledger-name')[0]), '月报生成 · rev2')
  assert.equal(triggers(dataRows(ui.tree)[0], 'penalty')[0].props['aria-expanded'], 'true')
  assert.equal(byClass(ui.tree, 'mg-ledger-foot')[0].props['data-rev'], '2')

  const newer = makeEvidence('d0133bed-0001', { penaltyPoints: [Object.assign({}, makeEvidence('d0133bed-0001').penaltyPoints[0], { inference: { whyLevel: 'rev2 的新理由。', safeguardBasis: 'rev2 的新前提。' } })] })
  fastNew.resolve(jsonResponse(newer))
  await ui.settle()
  evidence = evidenceRows(ui.tree)
  assert.equal(evidence.length, 1)
  assert.equal(textOf(evidence[0]).includes('rev2 的新理由。'), true)
  assert.equal(textOf(evidence[0]).includes('同队列稳定再犯，仅提醒不足。'), false)

  // rev 1 的慢响应此刻才回来：必须被丢弃，不得把新证据盖回旧内容。
  slowOld.resolve(jsonResponse(makeEvidence('d0133bed-0001')))
  await ui.settle()
  evidence = evidenceRows(ui.tree)
  assert.equal(textOf(evidence[0]).includes('rev2 的新理由。'), true)
  assert.equal(textOf(evidence[0]).includes('同队列稳定再犯，仅提醒不足。'), false)
  assert.equal(evidenceCalls, 2)
  await ui.unmount()
})

test('卸载时中止在途的证据请求并忽略迟到响应', async () => {
  let evidenceSignal = null
  const pending = deferred()
  const ui = createUi({
    fetch: (url, init) => {
      if (url === '/api/neuro-memory/console') return Promise.resolve(jsonResponse(makeSnapshot()))
      evidenceSignal = init.signal
      return pending.promise
    },
  })
  await ui.mount()
  await ui.click(triggers(dataRows(ui.tree)[0], 'penalty')[0])
  assert.ok(evidenceSignal)
  assert.equal(evidenceSignal.aborted, false)
  await ui.unmount()
  assert.equal(evidenceSignal.aborted, true)
  pending.resolve(jsonResponse(makeEvidence('d0133bed-0001')))
  await ui.settle()
})
