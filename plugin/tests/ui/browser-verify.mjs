// 经验定级台 — 真实浏览器自测（可选，不属于零依赖的 npm test）。
//
// 用本机 Chrome + React 18 UMD + 本插件构建产物 client.js 在真实 DOM 中渲染，
// 由脚本内的本地 HTTP 服务按 IMPLEMENTATION_SPEC 第 9 节契约提供夹具快照，
// 验证首屏结构、1000ms 实时更新、行内证据展开/缓存/键盘、滚动保持、诚实空态与断线重试。
// 夹具只存在于本测试脚本与内存中的临时服务，不写入插件运行时，也不进入界面。
//
// 依赖（仅自测时临时安装，不写入插件 package.json）：
//   npm install --prefix <临时目录> react@18.3.1 react-dom@18.3.1 playwright-core@1.49.1
// 运行：
//   $env:NEURO_UI_DEPS = '<临时目录>/node_modules'; $env:NEURO_UI_CHROME = '<chrome.exe 路径>'; node tests/ui/browser-verify.mjs
// 截图与结果写到 tests/evidence/ui/。

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..', '..')
const EVIDENCE_DIR = path.join(PLUGIN_ROOT, 'tests', 'evidence', 'ui')
fs.mkdirSync(EVIDENCE_DIR, { recursive: true })
const CLIENT_SOURCE = fs.readFileSync(path.join(PLUGIN_ROOT, 'client.js'), 'utf8')
const DEPS = process.env.NEURO_UI_DEPS || path.join(os.tmpdir(), 'neuro-ui-harness', 'node_modules')
const CHROME = process.env.NEURO_UI_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const playwright = await import(pathToFileURL(path.join(DEPS, 'playwright-core', 'index.js')).href)
const chromium = playwright.chromium || (playwright.default && playwright.default.chromium)
const REACT_JS = fs.readFileSync(path.join(DEPS, 'react', 'umd', 'react.development.js'), 'utf8')
const REACT_DOM_JS = fs.readFileSync(path.join(DEPS, 'react-dom', 'umd', 'react-dom.development.js'), 'utf8')

const COLUMNS = ['对话 / 任务量', '对话时间', '问题量', '用户反驳', '返工量', '惩罚点 → 级别', '经验点 → 收束']

// ─────────────── 真实形状夹具（仅本次自测的临时服务使用） ───────────────

function monthlyRow() {
  return {
    conversationId: 'd0133bed-0001', title: '月报生成', taskAmount: 3, taskAmountLabel: '3 个任务', sourceLabel: '月报助手',
    durationMs: 2520000, durationLabel: '42 分', problemCount: 1, pushbackCount: 2,
    reworkMs: 11520000, reworkLabel: '3.2 小时', redoLabel: '6 个文件重做',
    penaltyPoints: [{ id: 'pen_monthly_1', title: '用户退回：沿用旧字段表', level: 'restrict', levelLabel: '限制级', status: 'active', trial: true }],
    experiencePoints: [{ id: 'exp_monthly_1', title: '核对字段表 → 生成月报', repetitionCount: 3, level: 'prompt', levelLabel: '提示词级', status: 'trial', methodToolName: null }],
    lastActivityAt: Date.now() - 5000, running: false,
  }
}
function releaseRow() {
  return {
    conversationId: 'd0133bed-0002', title: '发布前检查', taskAmount: 4, taskAmountLabel: '4 次发布', sourceLabel: '发布助手',
    durationMs: 1080000, durationLabel: '18 分', problemCount: 0, pushbackCount: 0,
    reworkMs: 0, reworkLabel: '0', redoLabel: '',
    penaltyPoints: [],
    experiencePoints: [{ id: 'exp_release_1', title: '五步同序 → 发布前检查', repetitionCount: 4, level: 'method', levelLabel: '带参 TS 方法级', status: 'active', methodToolName: 'neuro_release_check' }],
    lastActivityAt: Date.now() - 6000, running: false,
  }
}
function readmeRow() {
  return {
    conversationId: 'd0133bed-0003', title: 'README 标题修改', taskAmount: 1, taskAmountLabel: '1 份文档', sourceLabel: '文档助手',
    durationMs: 540000, durationLabel: '9 分', problemCount: 1, pushbackCount: 1,
    reworkMs: 1080000, reworkLabel: '0.3 小时', redoLabel: '',
    penaltyPoints: [{ id: 'pen_readme_1', title: '改标题没同步目录', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: false }],
    experiencePoints: [{ id: 'exp_readme_1', title: '超时后先等 30 秒再重试', repetitionCount: 2, level: 'uncollected', levelLabel: '不收束', status: 'retired', methodToolName: null }],
    lastActivityAt: Date.now() - 7000, running: false,
  }
}
function release290Row() {
  return {
    conversationId: 'd0133bed-0004', title: '发布前检查 · 2.9.0', taskAmount: 5, taskAmountLabel: '5 次发布', sourceLabel: '发布助手',
    durationMs: 1200000, durationLabel: '20 分', problemCount: 0, pushbackCount: 0,
    reworkMs: 0, reworkLabel: '0', redoLabel: '',
    penaltyPoints: [],
    experiencePoints: [{ id: 'exp_release_2', title: '五步同序 → 发布前检查', repetitionCount: 5, level: 'method', levelLabel: '带参 TS 方法级', status: 'active', methodToolName: 'neuro_release_check' }],
    lastActivityAt: Date.now(), running: false,
  }
}
function tallRows(count) {
  const rows = []
  for (let i = 0; i < count; i++) {
    const n = String(i + 1).padStart(2, '0')
    rows.push({
      conversationId: 'tall-' + n, title: '历史会话 ' + n, taskAmount: (i % 4) + 1, taskAmountLabel: ((i % 4) + 1) + ' 个任务', sourceLabel: i % 2 === 0 ? '月报助手' : '文档助手',
      durationMs: 600000 + i * 1000, durationLabel: (10 + i) + ' 分', problemCount: i % 3 === 0 ? 1 : 0, pushbackCount: i % 5 === 0 ? 1 : 0,
      reworkMs: i % 3 === 0 ? 120000 : 0, reworkLabel: i % 3 === 0 ? '2 分' : '0', redoLabel: i % 3 === 0 ? '1 个文件重做' : '',
      penaltyPoints: i % 3 === 0 ? [{ id: 'pen_tall_' + n, title: '会话 ' + n + ' 的惩罚点', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: false }] : [],
      experiencePoints: i % 2 === 0 ? [{ id: 'exp_tall_' + n, title: '会话 ' + n + ' 的重复做法', repetitionCount: 2 + (i % 3), level: 'prompt', levelLabel: '提示词级', status: 'trial', methodToolName: null }] : [],
      lastActivityAt: Date.now() - i * 60000, running: false,
    })
  }
  return rows
}
function evidenceDoc(conversationId) {
  const now = Date.now()
  return {
    version: 1, conversationId, generatedAt: now,
    tasks: [{ episodeId: 'ep_monthly_1', turn: 2, userQuote: '把 11 月月报重新出一版', startedAt: now - 90000, endedAt: now - 30000, durationMs: 60000, status: 'completed', taskKind: '生成月报', scaleBucket: '3 份', cohortKey: 'report:3', inference: true }],
    penaltyPoints: [{
      id: 'pen_monthly_1', title: '用户退回：沿用旧字段表', level: 'restrict', levelLabel: '限制级',
      facts: { userQuote: '列名口径是旧版，已经完工的月报不能直接用，相关文件要重做。', pushbackSeq: 42, reworkMs: 11520000, redoCount: 6, redoLabel: '6 个文件重做', retryCount: 1 },
      inference: { whyLevel: '同队列稳定再犯，仅提醒不足。', safeguardBasis: '先读取字段表 v4，再生成月报。' },
      evidence: [
        { sessionId: conversationId, seq: 42, time: now - 60000, role: 'user', text: '列名口径是旧版，已经完工的月报不能直接用，相关文件要重做。' },
        { sessionId: conversationId, seq: 45, time: now - 50000, role: 'assistant', text: '收到，按字段表 v4 重做。' },
      ],
      history: [
        { id: 'evo_1', time: now - 58000, kind: 'extract', from: null, to: 'remember', reason: '用户反驳并发生返工', evidenceSeqs: [42, 45] },
        { id: 'evo_2', time: now - 40000, kind: 'upgrade', from: 'remember', to: 'restrict', reason: '证据稳定且前提可核验', evidenceSeqs: [42, 45, 47] },
      ],
    }],
    experiencePoints: [{
      id: 'exp_monthly_1', title: '核对字段表 → 生成月报', level: 'prompt', levelLabel: '提示词级', repetitionCount: 3,
      occurrences: [{ episodeId: 'ep_monthly_1', seqs: [11, 13, 15] }, { episodeId: 'ep_monthly_2', seqs: [21, 23, 25] }],
      steps: [{ tool: 'read_file', argTemplate: '字段表 v4' }, { tool: 'write_report', argTemplate: '11 月月报' }],
      method: { version: 2, tsFile: 'methods/exp_monthly_1/v2.ts', registeredToolName: 'neuro_report_check', params: [{ name: 'month', type: 'string', required: true }, { name: 'template', type: 'string', required: false }] },
      inference: { whyLevel: '同队列重复成功三次，先提示词级试用。' },
      evidence: [{ sessionId: conversationId, seq: 15, time: now - 20000, role: 'tool', text: '字段表 v4 已读取' }],
      history: [{ id: 'evo_3', time: now - 30000, kind: 'extract', from: null, to: 'prompt', reason: '重复成功模式', evidenceSeqs: [11, 13, 15] }],
    }],
    metrics: { durationMs: 2520000, problemCount: 1, pushbackCount: 2, reworkMs: 11520000, firstPassRate: { num: 0, den: 1, value: 0 }, retryCount: 1, recurrence: { n: 0, value: null, lo: null, hi: null }, adoption: { n: 0, value: null }, falsePositive: { n: 0, value: null }, cost: { estimatedReminderTokens: 0, usageTotalTokens: 0, extraSteps: 0, extraMs: 0 } },
  }
}

// ─────────────── 临时只读 mock 服务（按第 9 节契约） ───────────────

const state = {
  mode: 'normal', // normal | error
  rev: 1,
  eventCount: 3456,
  rows: [monthlyRow(), releaseRow(), readmeRow()],
  policySummary: '策略校准：只在同任务、同规模间比较。看对话时间、问题量、反驳、返工，并补一次通过率、重试次数、再犯率、提醒采纳率、误报率、处理成本；样本稳定后才调级。',
  evidenceFail: false,
}
const log = { consoleHits: 0, evidenceHits: [], consoleTimes: [] }

function snapshotPayload() {
  const rows = state.rows
  return {
    version: 1, rev: state.rev, generatedAt: Date.now(), source: 'real', live: true,
    status: { state: 'recording', conversationCount: rows.length, eventCount: state.eventCount, lastEventAt: Date.now(), policySummary: state.policySummary },
    rows,
  }
}

function readBody(req) { return new Promise(resolve => { let body = ''; req.on('data', chunk => { body += chunk }); req.on('end', () => resolve(body)) }) }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { 'content-type': 'application/json' }); res.end('{}'); return }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(harnessHtml()); return
  }
  if (url.pathname === '/vendor/react.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(REACT_JS); return }
  if (url.pathname === '/vendor/react-dom.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(REACT_DOM_JS); return }
  if (url.pathname === '/client.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }); res.end(CLIENT_SOURCE); return }
  if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return }
  if (url.pathname === '/api/neuro-memory/console') {
    log.consoleHits++; log.consoleTimes.push(Date.now())
    if (state.mode === 'error') { res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error: 'service unavailable', code: 'E503' })); return }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(snapshotPayload())); return
  }
  if (url.pathname === '/api/neuro-memory/evidence') {
    const id = url.searchParams.get('id') || ''
    log.evidenceHits.push(id)
    if (state.evidenceFail) { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error: 'internal', code: 'E500' })); return }
    // 夹具文档只含月报会话的条目；其他会话返回同 id 的文档但没有对应条目，用于验证界面的诚实缺失提示。
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(evidenceDoc(id))); return
  }
  await readBody(req).catch(() => '')
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: 'not found', code: 'E404' }))
})

function harnessHtml() {
  const theme = [
    ':root { color-scheme: light;',
    '  --dsw-alias-label-primary: #1f2328; --dsw-alias-label-secondary: #667085;',
    '  --dsw-alias-border-l1: #e4e7ec; --dsw-alias-border-l2: #cfd4dc;',
    '  --dsw-alias-bg-base: #f7f7f5; --dsw-alias-bg-layer-1: #ffffff; --dsw-alias-bg-layer-2: #f4f5f6;',
    '  --dsw-alias-brand-primary: #2f6fed; --dsw-alias-state-success-primary: #16803c;',
    '  --dsw-alias-state-warn-primary: #b54708; --dsw-alias-state-error-primary: #b42318;',
    '  --dsw-alias-state-idle-primary: #98a2b3; }',
    'html, body, #root { height: 100%; margin: 0; }',
    'body { font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif; background: var(--dsw-alias-bg-base); }',
  ].join('\n')
  const boot = [
    '(function () {',
    '  var plugin = window.__pluginModule.factory(function (name) { if (name === "react") return React; throw new Error("unexpected " + name); });',
    '  var View = null;',
    '  var noop = function () { return function () {}; };',
    '  plugin.apply({',
    '    effect: function (fn) { return fn(); },',
    '    locale: { register: function () { return noop(); }, bind: function () { return function (key) { return key === "nav.label" ? "经验定级" : key; }; } },',
    '    slots: { inject: function (name, cb) { cb(); }, register: function (meta, comp) { if (meta.name === "main") View = comp; return noop(); } },',
    '  });',
    '  window.__mountView = function () { var root = ReactDOM.createRoot(document.getElementById("root")); root.render(React.createElement(View)); window.__root = root; };',
    '})();',
  ].join('\n')
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>经验定级台 · 浏览器自测</title><style>' + theme + '</style></head>',
    '<body><div id="root"></div>',
    '<script src="/vendor/react.js"></script><script src="/vendor/react-dom.js"></script>',
    '<script>window.__pluginModule = null; window.__ModuleLoader__ = { load: function (def) { window.__pluginModule = def; } };</script>',
    '<script src="/client.js"></script>',
    '<script>' + boot + '</script>',
    '</body></html>',
  ].join('\n')
}

// ─────────────── 真实浏览器验证流程 ───────────────

const results = []
const consoleMessages = []
const pageErrors = []
function check(condition, message) { assert.ok(condition, message) }
function record(name, detail) { results.push({ name, status: 'passed', detail }); process.stdout.write('PASS ' + name + (detail ? ' — ' + detail : '') + '\n') }

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-gpu', '--force-color-profile=srgb'] })
let exitCode = 0
try {
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' })
  const page = await context.newPage()
  page.on('console', message => { if (message.type() === 'warning' || message.type() === 'error') consoleMessages.push({ type: message.type(), text: message.text() }) })
  page.on('pageerror', error => pageErrors.push(String(error)))
  const shot = async name => { await page.screenshot({ path: path.join(EVIDENCE_DIR, name) }); return name }
  const footerPhase = () => page.evaluate(() => document.querySelector('.mg-ledger-foot').getAttribute('data-phase'))
  const footerRev = () => page.evaluate(() => document.querySelector('.mg-ledger-foot').getAttribute('data-rev'))

  await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' })
  await page.evaluate(() => window.__mountView())
  await page.waitForFunction(() => document.querySelector('.mg-ledger-foot') && document.querySelector('.mg-ledger-foot').getAttribute('data-phase') === 'live')
  await shot('01-live-list.png')

  // 1. 首屏结构与真实数据渲染
  const first = await page.evaluate(() => {
    const shell = document.querySelector('.mg-shell')
    const consoleEl = document.querySelector('.mg-console')
    return {
      shellChildren: Array.from(shell.children).map(el => el.tagName.toLowerCase()),
      headerChildren: Array.from(document.querySelector('header').children).map(el => el.tagName.toLowerCase() + ':' + el.textContent),
      columns: Array.from(document.querySelectorAll('thead th')).map(th => th.textContent),
      tables: document.querySelectorAll('table').length,
      rows: Array.from(document.querySelectorAll('tr[data-conversation-id]')).map(tr => Array.from(tr.children).map(td => td.textContent)),
      buttons: document.querySelectorAll('button').length,
      inputs: document.querySelectorAll('input,select,textarea,form,a').length,
      triggers: Array.from(document.querySelectorAll('.mg-evidence-trigger')).map(el => el.tagName.toLowerCase() + ':' + el.getAttribute('data-evidence-trigger')),
      rule: document.querySelector('.mg-ledger-rule').textContent,
      footer: document.querySelector('.mg-ledger-foot').textContent,
      mainChildren: Array.from(document.querySelector('main').children).map(el => el.tagName.toLowerCase()),
      bg: getComputedStyle(consoleEl).backgroundColor,
      color: getComputedStyle(document.querySelector('.mg-ledger-title')).color,
      overflowY: getComputedStyle(consoleEl).overflowY,
      bodyText: document.body.innerText,
    }
  })
  assert.deepEqual(first.shellChildren, ['header', 'main', 'footer'])
  assert.deepEqual(first.mainChildren, ['div', 'p'])
  assert.equal(first.tables, 1)
  assert.deepEqual(first.columns, COLUMNS)
  assert.equal(first.rows.length, 3)
  assert.equal(first.buttons, 0)
  assert.equal(first.inputs, 0)
  assert.equal(first.triggers.length, 5)
  assert.ok(first.triggers.every(item => item.startsWith('span:')))
  assert.equal(first.headerChildren[0], 'h1:经验定级台')
  assert.ok(first.headerChildren[1].startsWith('p:') && first.headerChildren[1].length > 8)
  assert.equal(first.rows[0][0].includes('月报生成') && first.rows[0][0].includes('月报助手 · 3 个任务'), true)
  assert.equal(first.rows[0][1], '42 分')
  assert.equal(first.rows[0][2], '1')
  assert.equal(first.rows[0][3], '2')
  assert.equal(first.rows[0][4], '3.2 小时6 个文件重做')
  assert.equal(first.rows[0][5], '用户退回：沿用旧字段表限制级')
  assert.equal(first.rows[0][6], '核对字段表 → 生成月报重复 ×3提示词级')
  assert.equal(first.rows[1][5], '无')
  assert.equal(first.rows[1][6], '五步同序 → 发布前检查重复 ×4带参 TS 方法级')
  assert.equal(first.rows[2][5], '改标题没同步目录添加记忆级')
  assert.equal(first.rows[2][6], '超时后先等 30 秒再重试重复 ×2不收束')
  assert.match(first.rule, /^策略校准：只在同任务、同规模间比较。/)
  assert.match(first.footer, /^实时 · 真实会话记录 · 3 条对话 \/ 3456 条事件 · 更新于 \d{2}:\d{2}:\d{2}$/)
  for (const banned of ['演示', '样稿', '模拟', 'DEMO', '审批', '待办']) assert.equal(first.bodyText.includes(banned), false, '首屏不应出现：' + banned)
  assert.notEqual(first.bg, 'rgba(0, 0, 0, 0)')
  assert.equal(first.overflowY, 'auto')
  record('首屏结构与样式', '1 个 h1 + 1 句副标题 + 1 张七列表格 + 策略口径 + 状态行；无 button/input；5 个证据标题为 span')

  // 2. 不刷新，1000ms 轮询自动更新
  state.rev = 2
  state.eventCount = 4002
  const monthly2 = monthlyRow()
  monthly2.title = '月报生成 · 二次核对'
  monthly2.durationLabel = '45 分'
  monthly2.problemCount = 2
  monthly2.penaltyPoints = [{ id: 'pen_monthly_1', title: '用户退回：沿用旧字段表', level: 'remember', levelLabel: '添加记忆级', status: 'active', trial: true }]
  state.rows = [release290Row(), monthly2, releaseRow(), readmeRow()]
  const updateStart = Date.now()
  await page.waitForFunction(() => document.querySelector('.mg-ledger-foot').getAttribute('data-rev') === '2', null, { timeout: 3000, polling: 25 })
  const updateElapsed = Date.now() - updateStart
  await page.waitForFunction(() => document.querySelectorAll('tr[data-conversation-id]').length === 4, null, { timeout: 2000 })
  const second = await page.evaluate(() => ({
    rows: Array.from(document.querySelectorAll('tr[data-conversation-id]')).map(tr => Array.from(tr.children).map(td => td.textContent)),
    footer: document.querySelector('.mg-ledger-foot').textContent,
    navigationEntries: performance.getEntriesByType('navigation').length,
  }))
  assert.ok(updateElapsed <= 2000, '实时更新耗时 ' + updateElapsed + 'ms 超过 2000ms')
  assert.equal(second.navigationEntries, 1)
  assert.equal(second.rows.length, 4)
  assert.equal(second.rows[0][0].includes('发布前检查 · 2.9.0'), true)
  assert.equal(second.rows[1][0].includes('月报生成 · 二次核对'), true)
  assert.equal(second.rows[1][1], '45 分')
  assert.equal(second.rows[1][2], '2')
  assert.equal(second.rows[1][5], '用户退回：沿用旧字段表添加记忆级')
  assert.equal(second.rows[2][0].includes('发布前检查'), true, '旧行仍保留')
  assert.match(second.footer, /^实时 · 真实会话记录 · 4 条对话 \/ 4002 条事件 · 更新于 \d{2}:\d{2}:\d{2}$/)
  await shot('02-live-updated.png')
  record('1000ms 实时更新', '状态变更后 ' + updateElapsed + 'ms 内新行与更新数字自动出现，无需刷新，旧行保留')

  // 3. 点击惩罚点标题：按需拉取并就地展开证据；再次点击收起；同一 rev 复用缓存
  const evidenceBefore = log.evidenceHits.length
  const penaltyTrigger = page.locator('tr[data-conversation-id="d0133bed-0001"] .mg-evidence-trigger[data-evidence-trigger="penalty"]')
  await penaltyTrigger.click()
  await page.waitForSelector('.mg-ledger-evidence-row .mg-evidence-body')
  const penaltyView = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('tbody > tr'))
    const main = document.querySelector('tr[data-conversation-id="d0133bed-0001"]')
    const evidence = main.nextElementSibling
    const sectionTexts = {}
    for (const section of evidence.querySelectorAll('.mg-evidence-section')) {
      const heading = section.querySelector('.mg-evidence-heading').textContent
      sectionTexts[heading] = section.innerText
    }
    return {
      nextIsEvidence: evidence.classList.contains('mg-ledger-evidence-row'),
      colSpan: evidence.querySelector('td').getAttribute('colspan'),
      text: evidence.innerText,
      sectionTexts,
      rowsCount: document.querySelectorAll('tr[data-conversation-id]').length,
      expanded: main.querySelector('[data-evidence-trigger="penalty"]').getAttribute('aria-expanded'),
      buttonsInside: evidence.querySelectorAll('button,a,input').length,
      clicksInside: evidence.querySelectorAll('[onclick]').length,
      topRowCount: rows.length,
    }
  })
  assert.equal(penaltyView.nextIsEvidence, true)
  assert.equal(penaltyView.colSpan, '7')
  assert.equal(penaltyView.rowsCount, 4)
  assert.equal(penaltyView.expanded, 'true')
  assert.equal(penaltyView.buttonsInside, 0)
  assert.ok(penaltyView.text.includes('惩罚点证据') && penaltyView.text.includes('用户退回：沿用旧字段表'))
  for (const heading of ['原话事实', '系统推断', '最近进化']) assert.ok(penaltyView.sectionTexts[heading], '缺少分区：' + heading)
  assert.ok(penaltyView.sectionTexts['原话事实'].includes('用户原话') && penaltyView.sectionTexts['原话事实'].includes('列名口径是旧版'))
  assert.ok(penaltyView.sectionTexts['原话事实'].includes('会话 d0133bed-0001 · 事件 #42 · 用户'))
  assert.ok(penaltyView.sectionTexts['原话事实'].includes('返工 3.2 小时（11520000 ms） · 6 个文件重做 · 重试 1 次'))
  assert.equal(penaltyView.sectionTexts['原话事实'].includes('级别理由'), false)
  assert.ok(penaltyView.sectionTexts['系统推断'].includes('同队列稳定再犯，仅提醒不足。'))
  assert.ok(penaltyView.sectionTexts['系统推断'].includes('任务归类') && penaltyView.sectionTexts['系统推断'].includes('回合 2 · 生成月报 · 3 份 · report:3 · completed'))
  assert.equal(penaltyView.sectionTexts['系统推断'].includes('列名口径是旧版'), false)
  assert.ok(penaltyView.sectionTexts['最近进化'].includes('提取 · 新提取 → 添加记忆级') && penaltyView.sectionTexts['最近进化'].includes('证据 #42、#45'))
  assert.ok(penaltyView.sectionTexts['最近进化'].includes('升级 · 添加记忆级 → 限制级') && penaltyView.sectionTexts['最近进化'].includes('证据 #42、#45、#47'))
  await shot('03-penalty-evidence.png')

  await penaltyTrigger.click()
  await page.waitForFunction(() => document.querySelectorAll('.mg-ledger-evidence-row').length === 0)

  // 4. 经验点标题：真实点击展开；与惩罚点共用同一会话的证据缓存
  const experienceTrigger = page.locator('tr[data-conversation-id="d0133bed-0001"] .mg-evidence-trigger[data-evidence-trigger="experience"]')
  await experienceTrigger.click()
  await page.waitForSelector('.mg-ledger-evidence-row .mg-evidence-body')
  const experienceView = await page.evaluate(() => {
    const evidence = document.querySelector('.mg-ledger-evidence-row')
    return { text: evidence.innerText, count: document.querySelectorAll('.mg-ledger-evidence-row').length, expanded: document.querySelector('tr[data-conversation-id="d0133bed-0001"] [data-evidence-trigger="experience"]').getAttribute('aria-expanded') }
  })
  assert.equal(experienceView.count, 1)
  assert.equal(experienceView.expanded, 'true')
  for (const needle of ['经验点证据', '核对字段表 → 生成月报', '重复 ×3', '提示词级', '重复发生', '回合 ep_monthly_1：事件 #11、#13、#15', '方法步骤', 'read_file · 字段表 v4', 'write_report · 11 月月报', '方法登记', 'v2 · 注册工具 neuro_report_check · 源文件 methods/exp_monthly_1/v2.ts', 'month: string（必填）；template: string（可选）', '字段表 v4 已读取', '收束理由', '同队列重复成功三次，先提示词级试用。', '新提取 → 提示词级']) {
    assert.ok(experienceView.text.includes(needle), '证据缺少：' + needle)
  }
  await shot('04-experience-evidence.png')
  await experienceTrigger.click()
  await page.waitForFunction(() => document.querySelectorAll('.mg-ledger-evidence-row').length === 0)
  assert.deepEqual(log.evidenceHits.slice(evidenceBefore), ['d0133bed-0001'], '同一 rev 内惩罚点与经验点共用一次证据请求')
  record('行内证据展开', '惩罚点/经验点标题点击后就地展开同宽证据行；原话事实、系统推断、最近进化分区展示；共用一次 /evidence 请求')

  // 5. 键盘 Enter 切换（真实键盘事件）
  const beforeKeyboard = log.evidenceHits.length
  await penaltyTrigger.focus()
  await page.keyboard.press('Enter')
  await page.waitForSelector('.mg-ledger-evidence-row .mg-evidence-body')
  const keyboardOpened = await page.evaluate(() => document.querySelector('tr[data-conversation-id="d0133bed-0001"] .mg-evidence-trigger[data-evidence-trigger="penalty"]').getAttribute('aria-expanded'))
  assert.equal(keyboardOpened, 'true')
  assert.ok(penaltyTrigger)
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.mg-ledger-evidence-row').length === 0)
  assert.equal(log.evidenceHits.length, beforeKeyboard, '重新展开走同一 rev 缓存')
  record('键盘可操作与缓存', 'Enter 可展开/收起，同一 rev 内复用缓存不重复请求')

  // 6. 长列表更新不重置滚动位置
  state.rev = 3
  state.eventCount = 4100
  state.rows = tallRows(24)
  await page.waitForFunction(() => document.querySelector('.mg-ledger-foot').getAttribute('data-rev') === '3', null, { timeout: 3000 })
  await page.waitForFunction(() => document.querySelectorAll('tr[data-conversation-id]').length === 24, null, { timeout: 2000 })
  const scrollInfo = await page.evaluate(async () => {
    const consoleEl = document.querySelector('.mg-console')
    consoleEl.scrollTop = consoleEl.scrollHeight
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return { scrollTop: consoleEl.scrollTop, scrollHeight: consoleEl.scrollHeight, clientHeight: consoleEl.clientHeight }
  })
  assert.ok(scrollInfo.scrollHeight > scrollInfo.clientHeight, '长列表应可滚动')
  assert.ok(scrollInfo.scrollTop > 300, '应能滚动到下方')
  state.rev = 4
  state.rows = tallRows(24)
  state.rows[1].title = '历史会话 02 · 实时更新'
  state.rows[1].durationLabel = '77 分'
  await page.waitForFunction(() => document.querySelector('.mg-ledger-foot').getAttribute('data-rev') === '4', null, { timeout: 3000 })
  await page.waitForFunction(() => document.body.innerText.includes('历史会话 02 · 实时更新'), null, { timeout: 2000 })
  const afterScroll = await page.evaluate(() => {
    const consoleEl = document.querySelector('.mg-console')
    return { scrollTop: consoleEl.scrollTop, scrollHeight: consoleEl.scrollHeight, clientHeight: consoleEl.clientHeight }
  })
  assert.ok(Math.abs(afterScroll.scrollTop - scrollInfo.scrollTop) <= 1, '更新后滚动位置应保持：' + scrollInfo.scrollTop + ' -> ' + afterScroll.scrollTop)
  record('更新不重置滚动', '24 行列表滚到 scrollTop=' + scrollInfo.scrollTop + '，更新到 rev 4 后仍为 ' + afterScroll.scrollTop)

  // 7. 诚实空态
  state.rev = 5
  state.rows = []
  state.eventCount = 0
  await page.waitForFunction(() => document.querySelector('.mg-ledger-foot').getAttribute('data-rev') === '5', null, { timeout: 3000 })
  await page.waitForFunction(() => document.querySelector('tbody').innerText.includes('尚无真实对话记录'), null, { timeout: 2000 })
  const emptyView = await page.evaluate(() => ({
    rows: document.querySelectorAll('tr[data-conversation-id]').length,
    findings: document.querySelectorAll('.mg-finding').length,
    body: document.querySelector('tbody').innerText,
    footer: document.querySelector('.mg-ledger-foot').textContent,
    columns: document.querySelectorAll('thead th').length,
  }))
  assert.equal(emptyView.rows, 0)
  assert.equal(emptyView.findings, 0)
  assert.equal(emptyView.body, '尚无真实对话记录')
  assert.equal(emptyView.columns, 7)
  assert.match(emptyView.footer, /^实时 · 真实会话记录 · 0 条对话 \/ 0 条事件 · 更新于 \d{2}:\d{2}:\d{2}$/)
  await shot('05-empty-honest.png')
  record('诚实空态', 'rows=[] 时表体只显示「尚无真实对话记录」，无任何占位行')

  // 8. 接口失败：状态行提示重试，保留最近成功数据；恢复后自动继续
  state.rev = 6
  state.rows = [monthlyRow(), releaseRow(), readmeRow()]
  state.eventCount = 4200
  await page.waitForFunction(() => document.querySelector('.mg-ledger-foot').getAttribute('data-rev') === '6', null, { timeout: 3000 })
  await page.waitForFunction(() => document.querySelectorAll('tr[data-conversation-id]').length === 3, null, { timeout: 2000 })
  state.mode = 'error'
  const failStart = Date.now()
  await page.waitForFunction(() => document.querySelector('.mg-ledger-foot').getAttribute('data-phase') === 'error', null, { timeout: 3000, polling: 25 })
  const failElapsed = Date.now() - failStart
  const failing = await page.evaluate(() => ({
    footer: document.querySelector('.mg-ledger-foot').textContent,
    rows: document.querySelectorAll('tr[data-conversation-id]').length,
    firstTitle: document.querySelector('tr[data-conversation-id] .mg-ledger-name').textContent,
    rule: document.querySelector('.mg-ledger-rule').textContent,
  }))
  assert.equal(failing.footer, '连接中断，重试中')
  assert.equal(failing.rows, 3)
  assert.equal(failing.firstTitle, '月报生成')
  assert.ok(failing.rule.startsWith('策略校准：'))
  await shot('06-retrying-keeps-data.png')
  state.mode = 'normal'
  state.rev = 7
  state.rows = [release290Row(), monthlyRow(), releaseRow(), readmeRow()]
  state.eventCount = 4300
  await page.waitForFunction(() => document.querySelector('.mg-ledger-foot').getAttribute('data-rev') === '7', null, { timeout: 4000 })
  await page.waitForFunction(() => document.querySelectorAll('tr[data-conversation-id]').length === 4, null, { timeout: 2000 })
  const recovered = await page.evaluate(() => ({ footer: document.querySelector('.mg-ledger-foot').textContent, phase: document.querySelector('.mg-ledger-foot').getAttribute('data-phase') }))
  assert.equal(recovered.phase, 'live')
  assert.match(recovered.footer, /^实时 · 真实会话记录 · 4 条对话 \/ 4300 条事件 · 更新于 \d{2}:\d{2}:\d{2}$/)
  record('失败保留与恢复', 'console 返回 503 后 ' + failElapsed + 'ms 状态行变为「连接中断，重试中」且保留 3 行；恢复后自动回到实时')

  // 9. 证据接口失败只在行内提示，不破坏对话列表；随后重试成功
  state.evidenceFail = true
  const failEvidenceBefore = log.evidenceHits.length
  const readmeTrigger = page.locator('tr[data-conversation-id="d0133bed-0003"] .mg-evidence-trigger[data-evidence-trigger="penalty"]')
  await readmeTrigger.click()
  await page.waitForFunction(() => document.querySelector('.mg-ledger-evidence-row .mg-evidence-note.is-error') !== null, null, { timeout: 3000 })
  const evidenceFailView = await page.evaluate(() => ({
    note: document.querySelector('.mg-ledger-evidence-row .mg-evidence-note').textContent,
    rows: document.querySelectorAll('tr[data-conversation-id]').length,
    footer: document.querySelector('.mg-ledger-foot').textContent,
    phase: document.querySelector('.mg-ledger-foot').getAttribute('data-phase'),
  }))
  assert.equal(evidenceFailView.note, '证据读取失败，收起后重新展开可重试')
  assert.equal(evidenceFailView.rows, 4)
  assert.equal(evidenceFailView.phase, 'live')
  state.evidenceFail = false
  await readmeTrigger.click()
  await page.waitForFunction(() => document.querySelectorAll('.mg-ledger-evidence-row').length === 0)
  await readmeTrigger.click()
  await page.waitForFunction(() => {
    const row = document.querySelector('.mg-ledger-evidence-row')
    return row !== null && row.innerText.includes('证据文档中暂无这一条目的记录')
  }, null, { timeout: 3000 })
  const readmeEvidenceText = await page.evaluate(() => document.querySelector('.mg-ledger-evidence-row').innerText)
  assert.equal(readmeEvidenceText.includes('证据读取失败'), false)
  assert.equal(log.evidenceHits.length - failEvidenceBefore, 2)
  record('证据失败隔离', '证据接口 500 时只在行内提示，对话行与实时状态不受影响；重开后重新请求')

  // 汇总
  // 失败阶段故意触发 503/500，浏览器会为它们各记一条资源错误；其余 warning/error 都算意外。
  const expectedNetworkNoise = /^Failed to load resource: the server responded with a status of (503 \(Service Unavailable\)|500 \(Internal Server Error\))$/
  const unexpectedConsole = consoleMessages.filter(item => !/Download the React DevTools/.test(item.text) && !expectedNetworkNoise.test(item.text))
  const summary = {
    verifiedAt: new Date().toISOString(),
    chrome: CHROME,
    react: '18.3.1 (development UMD)',
    viewport: '1366x900',
    results,
    timings: { liveUpdateMs: updateElapsed, failureDetectedMs: failElapsed },
    mockRequests: { consoleHits: log.consoleHits, evidenceHits: log.evidenceHits },
    consoleMessages: unexpectedConsole,
    pageErrors,
    screenshots: fs.readdirSync(EVIDENCE_DIR).filter(name => name.endsWith('.png')).sort(),
  }
  fs.writeFileSync(path.join(EVIDENCE_DIR, 'browser-verify-result.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8')
  if (unexpectedConsole.length || pageErrors.length) {
    process.stdout.write('CONSOLE_MESSAGES ' + JSON.stringify(unexpectedConsole) + '\n')
    process.stdout.write('PAGE_ERRORS ' + JSON.stringify(pageErrors) + '\n')
  }
  process.stdout.write('SUMMARY liveUpdateMs=' + updateElapsed + ' failureDetectedMs=' + failElapsed + ' consoleHits=' + log.consoleHits + '\n')
} catch (error) {
  exitCode = 1
  process.stderr.write('BROWSER VERIFY FAILED: ' + (error && error.stack ? error.stack : String(error)) + '\n')
  if (consoleMessages.length) process.stderr.write('CONSOLE ' + JSON.stringify(consoleMessages.slice(-10)) + '\n')
  if (pageErrors.length) process.stderr.write('PAGEERRORS ' + JSON.stringify(pageErrors) + '\n')
} finally {
  await browser.close().catch(() => {})
  await new Promise(resolve => server.close(resolve))
}
process.exit(exitCode)
