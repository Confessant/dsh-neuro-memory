// QA real-browser end-to-end check (t4): final built client.js + React 18 in real Chrome, wired to the
// REAL generated Host plugin (root index.js) through its registered read-only HTTP route handlers.
// No mock snapshot/evidence payloads are used: every number rendered comes from the live engine.
//
// Requirements (test-only, not plugin dependencies):
//   NEURO_UI_DEPS or %TEMP%/neuro-ui-harness/node_modules with react@18, react-dom@18, playwright-core
//   NEURO_UI_CHROME or C:/Program Files/Google/Chrome/Application/chrome.exe
// Run: node tests/acceptance/browser-e2e.mjs
// Evidence: tests/acceptance/evidence/ui/*.png and ui-e2e-result.json

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { apply } from '../../index.js'
import { createQaCtx, HostTrace } from './_host.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..', '..')
const EVIDENCE_DIR = path.join(HERE, 'evidence', 'ui')
await fsp.mkdir(EVIDENCE_DIR, { recursive: true })
const DEPS = process.env.NEURO_UI_DEPS || path.join(os.tmpdir(), 'neuro-ui-harness', 'node_modules')
const CHROME = process.env.NEURO_UI_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const playwright = await import(pathToFileURL(path.join(DEPS, 'playwright-core', 'index.js')).href)
const chromium = playwright.chromium || playwright.default?.chromium
const REACT_JS = await fsp.readFile(path.join(DEPS, 'react', 'umd', 'react.development.js'), 'utf8')
const REACT_DOM_JS = await fsp.readFile(path.join(DEPS, 'react-dom', 'umd', 'react-dom.development.js'), 'utf8')
const CLIENT_JS = await fsp.readFile(path.join(PLUGIN_ROOT, 'client.js'), 'utf8')

const COLUMNS = ['对话 / 任务量', '对话时间', '问题量', '用户反驳', '返工量', '惩罚点 → 级别', '经验点 → 收束']
const checks = []
const timings = {}
function check(name, fn) {
  try { fn(); checks.push({ name, status: 'passed' }) } catch (error) { checks.push({ name, status: 'failed', error: String(error?.message ?? error) }); throw error }
}

const tmpDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'neuro-qa-ui-data-'))
const ctx = createQaCtx()
const runtime = apply(ctx, { dataDir: tmpDataDir, sweepMs: 600000, evalDebounceMs: 3, persistDebounceMs: 3 })
await runtime.ready
const h = new HostTrace(ctx, runtime, { start: 1_960_000_000_000 })
const readTool = { name: 'read_fields', args: { table: 'v4' } }
const writeTool = month => ({ name: 'write_report', args: { month, table: 'v4', path: 'reports/monthly.md' } })

// ------------------------------------------------------------------ HTTP server (real handlers + static harness)
const requestLog = []
let failApi = false
const HARNESS_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>qa-ui-harness</title>
<style>html,body{margin:0;padding:0;background:#101114;color:#e6e7ea;font-family:"Segoe UI","Microsoft YaHei",sans-serif;--dsw-alias-bg-0:#17181c;--dsw-alias-bg-1:#1d1f24;--dsw-alias-bg-2:#252830;--dsw-alias-border-1:#333742;--dsw-alias-text-1:#e6e7ea;--dsw-alias-text-2:#a9adba;--dsw-alias-text-3:#7d8190;--dsw-alias-brand-1:#6b8cff;--dsw-alias-brand-2:#8ba6ff;--dsw-alias-warn-1:#ffb454;--dsw-alias-good-1:#5fd39a;}</style></head>
<body><div id="root"></div>
<script src="/assets/react.js"></script><script src="/assets/react-dom.js"></script>
<script>window.__qaBootMarker = 'boot-' + Math.random().toString(36).slice(2); window.__clientDef = null; window.__ModuleLoader__ = { load(def) { window.__clientDef = def; } };</script>
<script src="/assets/client.js"></script>
<script>
(function () {
  const React = window.React, ReactDOM = window.ReactDOM;
  const def = window.__clientDef;
  if (!def || typeof def.factory !== 'function') throw new Error('client factory was not registered with the DSH module loader');
  const mod = def.factory(function (name) { if (name === 'react') return React; throw new Error('unexpected browser require: ' + name); });
  const slots = [];
  const dicts = {};
  const ctx = {
    effect(fn) { const d = fn(); if (typeof d === 'function') window.addEventListener('beforeunload', d); },
    locale: {
      register(ns, dict) { dicts[ns] = dict; return function () {}; },
      bind(ns) { return function (key) { const d = dicts[ns] || {}; const zh = d.zh || d; return zh[key] || key; }; },
    },
    slots: {
      inject(name, fn) { return fn(); },
      register(meta, comp) { slots.push({ meta: meta, comp: comp }); return function () {}; },
    },
  };
  mod.apply(ctx);
  window.__qa = { slots: slots.map(function (s) { return { name: s.meta.name, id: s.meta.id || null, key: s.meta.key || null }; }), dicts: Object.keys(dicts), boot: window.__qaBootMarker };
  const main = slots.find(function (s) { return s.meta.name === 'main'; });
  if (!main) throw new Error('main slot component not registered');
  const root = ReactDOM.createRoot(document.getElementById('root'));
  root.render(React.createElement(main.comp, {}));
  window.__qaRoot = root;
})();
</script></body></html>`

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  requestLog.push({ t: Date.now(), method: req.method, path: url.pathname })
  try {
    if (url.pathname === '/harness') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(HARNESS_HTML); return }
    if (url.pathname === '/assets/react.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(REACT_JS); return }
    if (url.pathname === '/assets/react-dom.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(REACT_DOM_JS); return }
    if (url.pathname === '/assets/client.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(CLIENT_JS); return }
    if (url.pathname === '/__qa/fail') { failApi = url.searchParams.get('on') === '1'; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ failApi })); return }
    if (url.pathname.startsWith('/api/neuro-memory/')) {
      if (failApi) { res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error: 'qa injected outage', code: 'QA_OUTAGE' })); return }
      const route = ctx._routes.find(r => r.path === url.pathname)
      if (!route) { res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: 'not found', code: 'NOT_FOUND' })); return }
      await route.handler(req, res, { principal: { kind: 'owner' } })
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found')
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(error?.message ?? error) }))
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-gpu', '--no-sandbox'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
const pageErrors = []
const consoleErrors = []
page.on('pageerror', error => pageErrors.push(String(error?.message ?? error)))
page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })

const rowSelector = id => `tr.mg-ledger-row[data-conversation-id="${id}"]`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

try {
  // 1) Load the final client bundle in real Chrome, backed by the real Host plugin routes.
  await page.goto(base + '/harness', { waitUntil: 'load' })
  await page.waitForSelector('h1')
  await page.waitForSelector('.mg-ledger-empty')
  const bootMarker = await page.evaluate(() => window.__qaBootMarker)
  timings.pageLoadedAt = Date.now()

  const qa = await page.evaluate(() => window.__qa)
  assert.equal(qa.boot, bootMarker)
  assert.deepEqual(qa.slots.find(s => s.name === 'sidebar.panellist'), { name: 'sidebar.panellist', id: 'memory-evolution-console', key: null })
  assert.deepEqual(qa.slots.find(s => s.name === 'main'), { name: 'main', id: null, key: 'memory-evolution-console' })
  checks.push({ name: 'slots sidebar.panellist id + main key', status: 'passed' })

  // 2) First-screen minimal structure with REAL empty state (no demo rows).
  const structure = await page.evaluate(() => {
    const q = s => Array.from(document.querySelectorAll(s))
    return {
      h1: q('h1').map(e => e.textContent),
      headerPs: q('header p').map(e => e.textContent),
      headers: q('table thead th').map(e => e.textContent),
      tables: q('table').length,
      headers_landmarks: q('header').length, mains: q('main').length, footers: q('footer').length,
      buttons: q('button').length, inputs: q('input,select,textarea').length, links: q('a').length, imgs: q('img').length, svgs: q('svg').length,
      tabs: q('[role="tab"],[role="tablist"],[role="dialog"]').length,
      rule: q('.mg-ledger-rule').map(e => e.textContent),
      status: q('.mg-ledger-status').map(e => e.textContent),
      phase: document.querySelector('footer')?.getAttribute('data-phase'),
      empty: q('.mg-ledger-empty').map(e => e.textContent),
      rows: q('tr.mg-ledger-row').length,
      evidenceRows: q('.mg-ledger-evidence-row').length,
      bodyText: document.body.innerText,
      sections: q('section').length, articles: q('article').length,
      focusables: q('[tabindex]').length,
    }
  })
  assert.deepEqual(structure.h1, ['经验定级台'])
  assert.equal(structure.headerPs.length, 1)
  assert.deepEqual(structure.headers, COLUMNS)
  assert.equal(structure.tables, 1)
  assert.equal(structure.headers_landmarks, 1)
  assert.equal(structure.mains, 1)
  assert.equal(structure.footers, 1)
  for (const k of ['buttons', 'inputs', 'links', 'imgs', 'svgs', 'tabs', 'sections', 'articles', 'focusables']) assert.equal(structure[k], 0, `${k} must not exist on the first screen`)
  assert.match(structure.rule[0], /^策略校准：只在同任务、同规模间比较。/)
  assert.match(structure.status[0], /^实时 · 真实会话记录 · 0 条对话 \/ 0 条事件 · 更新于 \d{2}:\d{2}:\d{2}$/)
  assert.equal(structure.phase, 'live')
  assert.deepEqual(structure.empty, ['尚无真实对话记录'])
  assert.equal(structure.rows, 0)
  assert.equal(structure.evidenceRows, 0)
  assert.ok(!/演示|样稿|DEMO_DATA|模拟数据/.test(structure.bodyText), 'no demo wording in the real rendered page')
  checks.push({ name: 'first screen minimal structure + honest empty state', status: 'passed' })
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '01-empty-real.png'), fullPage: true })

  // 3) Drive real tool/penalty/experience events through the real Host hooks; the page must update by polling (no reload).
  const sid = 'qa-ui-live'
  const sid2 = 'qa-ui-second'
  const driveStart = Date.now()
  await h.cleanTurn(sid, 1, '生成11月月报', [{ name: 'write_report', args: { month: '11月', path: 'reports/11月.md' } }], { finalText: '初版完成', finalUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } })
  await h.cleanTurn(sid, 2, '生成12月月报', [{ name: 'write_report', args: { month: '12月', path: 'reports/12月.md' } }], { finalText: '12月完成', finalUsage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } })
  await h.rejectedThenCorrected(sid, 3, 4, {
    taskText: '生成1月月报',
    firstTools: [{ name: 'write_report', args: { month: '1月', path: 'reports/1月.md' } }],
    secondTools: [readTool, { name: 'write_report', args: { month: '1月', table: 'v4', path: 'reports/1月.md' } }],
    correctionDelayMs: 2500,
  })
  // rejectedThenCorrected already ended the correction turn; the autonomous tick evaluates the new penalty/experience.
  await h.tick()
  const drivenAt = Date.now()
  await page.waitForSelector(rowSelector(sid), { timeout: 3500 })
  const firstRowSeenAt = Date.now()
  timings.driveStartToFirstRowMs = firstRowSeenAt - driveStart
  timings.afterDriveToDomMs = firstRowSeenAt - drivenAt
  assert.ok(firstRowSeenAt - drivenAt <= 2000, `new real row appeared within 2s of the change (took ${firstRowSeenAt - drivenAt}ms)`)

  const snap1 = await runtime.getConsoleSnapshot()
  const row1 = snap1.rows.find(r => r.conversationId === sid)
  assert.ok(row1)
  assert.equal(row1.taskAmount, 4)
  assert.equal(row1.pushbackCount, 1)
  assert.equal(row1.problemCount, 1)
  assert.equal(row1.penaltyPoints.length, 1)
  assert.equal(row1.penaltyPoints[0].level, 'remember')
  assert.equal(row1.penaltyPoints[0].levelLabel, '添加记忆级')
  assert.equal(row1.experiencePoints.length, 1)
  assert.equal(row1.experiencePoints[0].level, 'method', 'third clean repeat with varying params unlocked the method trial')
  assert.equal(row1.experiencePoints[0].levelLabel, '带参 TS 方法级')
  assert.equal(row1.experiencePoints[0].repetitionCount, 3)
  assert.ok(row1.experiencePoints[0].methodToolName?.startsWith('neuro_'), 'real registered method tool name shown in snapshot')
  assert.ok(ctx._tools.has(row1.experiencePoints[0].methodToolName), 'that method tool is actually registered in the Host registry')
  assert.ok(row1.reworkMs > 0)

  // Compare the real DOM cells with the real snapshot.
  const domRow = await page.evaluate(id => {
    const tr = document.querySelector(`tr.mg-ledger-row[data-conversation-id="${id}"]`)
    const tds = Array.from(tr.querySelectorAll(':scope > td'))
    return {
      nonce: window.__qaBootMarker,
      name: tr.querySelector('.mg-ledger-name')?.textContent,
      meta: tr.querySelector('.mg-ledger-meta')?.textContent,
      cells: tds.map(td => td.innerText.replace(/\s+/g, ' ').trim()),
      penaltyTitle: tr.querySelector('[data-evidence-trigger="penalty"]')?.textContent,
      penaltyLevel: tr.querySelector('[data-finding-kind="penalty"] .mg-finding-chip')?.textContent,
      expTitle: tr.querySelector('[data-evidence-trigger="experience"]')?.textContent,
      expRepeat: tr.querySelector('.mg-repeat')?.textContent,
      expLevel: tr.querySelector('[data-finding-kind="experience"] .mg-finding-chip')?.textContent,
      status: document.querySelector('.mg-ledger-status')?.textContent,
      phase: document.querySelector('footer')?.dataset.phase,
      rev: document.querySelector('footer')?.dataset.rev,
      focusables: document.querySelectorAll('[tabindex]').length,
      buttons: document.querySelectorAll('button').length,
    }
  }, sid)
  assert.equal(domRow.nonce, bootMarker, 'page was never reloaded')
  assert.equal(domRow.name, row1.title)
  assert.equal(domRow.meta, `${row1.sourceLabel} · ${row1.taskAmountLabel}`)
  assert.equal(domRow.cells.length, 7)
  assert.equal(domRow.cells[1], row1.durationLabel)
  assert.equal(domRow.cells[2], String(row1.problemCount))
  assert.equal(domRow.cells[3], String(row1.pushbackCount))
  assert.ok(domRow.cells[4].startsWith(row1.reworkLabel))
  assert.equal(domRow.penaltyTitle, row1.penaltyPoints[0].title)
  assert.equal(domRow.penaltyLevel, '添加记忆级')
  assert.equal(domRow.expTitle, row1.experiencePoints[0].title)
  assert.equal(domRow.expRepeat, '重复 ×3')
  assert.equal(domRow.expLevel, '带参 TS 方法级')
  assert.ok(domRow.cells[5].includes(row1.penaltyPoints[0].title) && domRow.cells[5].includes('添加记忆级'), domRow.cells[5])
  assert.ok(domRow.cells[6].includes(row1.experiencePoints[0].title) && domRow.cells[6].includes('重复 ×3') && domRow.cells[6].includes('带参 TS 方法级'), domRow.cells[6])
  assert.equal(domRow.phase, 'live')
  assert.equal(domRow.rev, String(snap1.rev))
  assert.match(domRow.status, new RegExp(`^实时 · 真实会话记录 · 1 条对话 / ${snap1.status.eventCount} 条事件 · 更新于 \\d{2}:\\d{2}:\\d{2}$`))
  assert.equal(domRow.buttons, 0)
  assert.equal(domRow.focusables, 2, 'only penalty + experience titles are focusable evidence triggers')
  checks.push({ name: 'live polling: new real row/cells/status equal the real snapshot within 2s without reload', status: 'passed' })
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '02-live-real-row.png'), fullPage: true })

  // 4) Second conversation row appears and ordering follows lastActivityAt desc; updates keep already shown data.
  await h.cleanTurn(sid2, 1, '整理会议纪要', [{ name: 'write_report', args: { month: '无', path: 'notes/meeting.md' } }], { finalText: '会议纪要已整理' })
  await h.flush(sid)
  const secondDrivenAt = Date.now()
  await page.waitForSelector(rowSelector(sid2), { timeout: 3000 })
  timings.secondRowAfterDriveMs = Date.now() - secondDrivenAt
  assert.ok(timings.secondRowAfterDriveMs <= 2000)
  const snap2 = await runtime.getConsoleSnapshot()
  const order = await page.evaluate(() => Array.from(document.querySelectorAll('tr.mg-ledger-row')).map(tr => tr.dataset.conversationId))
  assert.deepEqual(order, snap2.rows.map(r => r.conversationId))
  assert.equal(order[0], sid2, 'latest active conversation first')
  assert.equal(order[1], sid, 'previously shown row remains')
  // Update the older row in place with a new clean turn → its repeat count and task count change without clearing the page.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  const scrollBefore = await page.evaluate(() => window.scrollY)
  await h.cleanTurn(sid, 5, '生成2月月报', [{ name: 'write_report', args: { month: '2月', path: 'reports/2月.md' } }], { finalText: '2月完成' })
  await h.flush(sid)
  await page.waitForFunction(id => document.querySelector(`tr[data-conversation-id="${id}"] .mg-repeat`)?.textContent === '重复 ×4', sid, { timeout: 3000 })
  const afterUpdate = await page.evaluate(id => ({
    nonce: window.__qaBootMarker,
    rows: document.querySelectorAll('tr.mg-ledger-row').length,
    order: Array.from(document.querySelectorAll('tr.mg-ledger-row')).map(tr => tr.dataset.conversationId),
    repeat: document.querySelector(`tr[data-conversation-id="${id}"] .mg-repeat`)?.textContent,
    meta: document.querySelector(`tr[data-conversation-id="${id}"] .mg-ledger-meta`)?.textContent,
    scrollY: window.scrollY,
  }), sid)
  assert.equal(afterUpdate.nonce, bootMarker, 'still no reload')
  assert.equal(afterUpdate.rows, 2, 'existing rows were not cleared during the update')
  assert.deepEqual(afterUpdate.order, [sid, sid2], 'rows re-sort by last activity while both remain visible')
  assert.equal(afterUpdate.repeat, '重复 ×4')
  assert.ok(afterUpdate.meta.includes('5 个任务'), `updated task count reflected (meta=${afterUpdate.meta})`)
  const snap3 = await runtime.getConsoleSnapshot()
  assert.equal(snap3.rows.find(r => r.conversationId === sid).experiencePoints[0].repetitionCount, 4)
  assert.equal(snap3.rows.find(r => r.conversationId === sid).taskAmount, 5)
  // The page must not jump when content above changes height: allow tiny layout rounding only.
  assert.ok(Math.abs(afterUpdate.scrollY - scrollBefore) <= 2, `scroll position retained (before=${scrollBefore}, after=${afterUpdate.scrollY})`)
  checks.push({ name: 'second real row + in-place live update without clearing rows or resetting scroll', status: 'passed' })
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '03-two-real-rows-updated.png'), fullPage: true })

  // 5) Inline evidence expansion (click + keyboard), backed by the real /evidence handler; restores minimal first screen when collapsed.
  const penTrigger = page.locator(`${rowSelector(sid)} [data-evidence-trigger="penalty"]`)
  await penTrigger.click()
  const evRow = page.locator(`${rowSelector(sid)} + tr.mg-ledger-evidence-row`)
  await evRow.waitFor({ state: 'visible', timeout: 2500 })
  const evText = (await evRow.innerText()).replace(/\s+/g, ' ')
  const realEvidence = await runtime.getEvidence(sid)
  assert.ok(evText.includes('惩罚点证据'))
  assert.ok(evText.includes('原话事实') && evText.includes('系统推断') && evText.includes('最近进化'))
  assert.ok(evText.includes('用户原话') && evText.includes('不对，字段口径错了，请重做'))
  assert.ok(evText.includes(`事件 #${realEvidence.penaltyPoints[0].facts.pushbackSeq}`), 'evidence shows the raw event seq')
  assert.ok(evText.includes('可核验前提') && evText.includes('read_fields'), 'safeguard basis from real inference is shown')
  assert.ok(evText.includes('级别理由'), 'why-level inference is shown')
  const evCells = await evRow.locator(':scope > td').evaluate(td => ({ colSpan: td.getAttribute('colspan'), sections: td.querySelectorAll('section').length }))
  assert.equal(evCells.colSpan, '7', 'evidence row is in-place, same table width, colSpan 7')
  const evDom = await page.evaluate(id => {
    const tr = document.querySelector(`tr.mg-ledger-row[data-conversation-id="${id}"] + tr.mg-ledger-evidence-row`)
    return {
      headings: Array.from(tr.querySelectorAll('.mg-evidence-heading')).map(e => e.textContent),
      triggersExpanded: Array.from(document.querySelectorAll('[data-evidence-trigger]')).filter(e => e.getAttribute('aria-expanded') === 'true').length,
      buttons: document.querySelectorAll('button').length,
      panels: document.querySelectorAll('.mg-evidence').length,
    }
  }, sid)
  assert.deepEqual(evDom.headings, ['原话事实', '系统推断', '最近进化'])
  assert.equal(evDom.triggersExpanded, 1)
  assert.equal(evDom.buttons, 0)
  assert.equal(evDom.panels, 1)
  checks.push({ name: 'row-inline evidence expansion returns real quote + seq + inference + history', status: 'passed' })
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '04-penalty-evidence.png'), fullPage: true })
  // Collapse via click; evidence row disappears and first screen is minimal again.
  await penTrigger.click()
  await page.waitForFunction(id => !document.querySelector(`tr.mg-ledger-row[data-conversation-id="${id}"] + tr.mg-ledger-evidence-row`), sid, { timeout: 2000 })
  // Keyboard: focus + Enter toggles the penalty evidence open and closed.
  const expTrigger = page.locator(`${rowSelector(sid)} [data-evidence-trigger="experience"]`)
  await penTrigger.focus()
  await page.keyboard.press('Enter')
  await page.waitForSelector(`${rowSelector(sid)} + tr.mg-ledger-evidence-row`, { timeout: 2000 })
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.querySelectorAll('.mg-ledger-evidence-row').length === 0, null, { timeout: 2000 })
  // Keyboard: focus + Space opens the experience evidence (real /evidence document), Space closes it.
  await expTrigger.focus()
  await page.keyboard.press(' ')
  await page.waitForFunction(() => {
    const rows = document.querySelectorAll('tr.mg-ledger-evidence-row')
    return rows.length === 1 && rows[0].textContent.includes('经验点证据')
  }, null, { timeout: 2500 })
  const expEvText = (await page.locator(`${rowSelector(sid)} + tr.mg-ledger-evidence-row`).innerText()).replace(/\s+/g, ' ')
  const realExpEv = realEvidence.experiencePoints.find(e => e.title === 'write_report')
  assert.ok(realExpEv, 'real evidence document contains the experience point')
  assert.ok(expEvText.includes('重复发生') && expEvText.includes('方法步骤') && expEvText.includes('write_report'))
  assert.ok(expEvText.includes('方法登记') && expEvText.includes(realExpEv.method.registeredToolName), 'active method registration is shown from real evidence')
  assert.ok(expEvText.includes('系统推断') && expEvText.includes('最近进化'))
  assert.ok(expEvText.includes(`事件 #${realExpEv.occurrences[0].seqs[0]}`), 'experience evidence shows real occurrence seqs')
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '04b-experience-evidence.png'), fullPage: true })
  await page.keyboard.press(' ')
  await page.waitForFunction(() => document.querySelectorAll('.mg-ledger-evidence-row').length === 0, null, { timeout: 2000 })
  checks.push({ name: 'evidence toggle by click and keyboard (Enter/Space), no leftover panels', status: 'passed' })

  // 6) API failure: status line says reconnecting and the last successful rows stay visible; recovery resumes polling.
  await page.evaluate(() => fetch('/__qa/fail?on=1'))
  const failAt = Date.now()
  await page.waitForFunction(() => document.querySelector('footer')?.dataset.phase === 'error', null, { timeout: 3000 })
  timings.failureDetectedMs = Date.now() - failAt
  const duringOutage = await page.evaluate(id => ({
    status: document.querySelector('.mg-ledger-status')?.textContent,
    rows: Array.from(document.querySelectorAll('tr.mg-ledger-row')).map(tr => tr.dataset.conversationId),
    rowText: document.querySelector(`tr[data-conversation-id="${id}"]`)?.innerText,
    nonce: window.__qaBootMarker,
  }), sid)
  assert.equal(duringOutage.status, '连接中断，重试中')
  assert.deepEqual(duringOutage.rows, [sid, sid2], 'last successful rows are kept during the outage')
  assert.ok(duringOutage.rowText.includes('重复 ×4'))
  assert.equal(duringOutage.nonce, bootMarker)
  await page.screenshot({ path: path.join(EVIDENCE_DIR, '05-reconnecting-keeps-data.png'), fullPage: true })
  await page.evaluate(() => fetch('/__qa/fail?on=0'))
  const recoverAt = Date.now()
  await page.waitForFunction(() => document.querySelector('footer')?.dataset.phase === 'live', null, { timeout: 3500 })
  timings.recoveryDetectedMs = Date.now() - recoverAt
  assert.ok(timings.recoveryDetectedMs <= 2000, 'recovery within 2s')
  const afterRecovery = await page.evaluate(id => ({
    status: document.querySelector('.mg-ledger-status')?.textContent,
    rows: document.querySelectorAll('tr.mg-ledger-row').length,
    nonce: window.__qaBootMarker,
    repeat: document.querySelector(`tr[data-conversation-id="${id}"] .mg-repeat`)?.textContent,
  }), sid)
  assert.match(afterRecovery.status, /^实时 · 真实会话记录 · 2 条对话 \/ \d+ 条事件 · 更新于 /)
  assert.equal(afterRecovery.rows, 2)
  assert.equal(afterRecovery.repeat, '重复 ×4')
  assert.equal(afterRecovery.nonce, bootMarker)
  checks.push({ name: 'API failure shows retrying status, keeps last good rows; recovery resumes live polling', status: 'passed' })

  // 7) Read-only traffic: the page only issues GET console/evidence (real handlers) and never POSTs.
  const apiLog = requestLog.filter(r => r.path.startsWith('/api/neuro-memory/'))
  assert.ok(apiLog.length >= 5)
  assert.ok(apiLog.every(r => r.method === 'GET'), 'the console only issues GET requests')
  assert.ok(apiLog.every(r => r.path === '/api/neuro-memory/console' || r.path === '/api/neuro-memory/evidence'), 'only the two read-only resources are used')
  const consoleTimes = requestLog.filter(r => r.path === '/api/neuro-memory/console').map(r => r.t)
  const gaps = consoleTimes.slice(1).map((t, i) => t - consoleTimes[i]).filter(g => g > 0)
  const within = gaps.filter(g => g >= 850 && g <= 1600).length
  assert.ok(within / Math.max(1, gaps.length) >= 0.5, `polling cadence is ~1000ms (gaps: ${gaps.slice(0, 12).join(',')})`)
  checks.push({ name: 'only GET /console and /evidence are requested (~1s polling)', status: 'passed' })

  // 8) No browser errors, no demo text anywhere in the final rendered page.
  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(' | ')}`)
  const realConsoleErrors = consoleErrors.filter(e => !/503|Failed to load resource/.test(e))
  assert.deepEqual(realConsoleErrors, [], `console errors: ${realConsoleErrors.join(' | ')}`)
  const finalText = await page.evaluate(() => document.body.innerText)
  assert.ok(!/演示数据|静态样稿|DEMO_DATA/.test(finalText))
  checks.push({ name: 'no page errors and no demo/legacy wording in final UI', status: 'passed' })

  const result = {
    ok: true, generatedAt: new Date().toISOString(), chrome: CHROME,
    browserVersion: browser.version(), timings,
    snapshot: { rev: snap3.rev, conversationCount: snap3.status.conversationCount, eventCount: snap3.status.eventCount, rows: snap3.rows.map(r => ({ conversationId: r.conversationId, title: r.title, taskAmount: r.taskAmount, problemCount: r.problemCount, pushbackCount: r.pushbackCount, reworkMs: r.reworkMs, penaltyLevels: r.penaltyPoints.map(p => p.levelLabel), experience: r.experiencePoints.map(e => `${e.title}:${e.levelLabel}:x${e.repetitionCount}`) })) },
    polling: { apiRequests: apiLog.length, consoleGapsSample: gaps.slice(0, 20) },
    checks,
  }
  await fsp.writeFile(path.join(EVIDENCE_DIR, 'ui-e2e-result.json'), JSON.stringify(result, null, 2), 'utf8')
  console.log('UI E2E PASSED', JSON.stringify({ timings, checks: checks.length, pollingRequests: apiLog.length }))
} catch (error) {
  await fsp.writeFile(path.join(EVIDENCE_DIR, 'ui-e2e-result.json'), JSON.stringify({ ok: false, generatedAt: new Date().toISOString(), error: String(error?.stack ?? error), checks, timings, pageErrors, consoleErrors }, null, 2), 'utf8').catch(() => {})
  try { await page.screenshot({ path: path.join(EVIDENCE_DIR, 'failure.png'), fullPage: true }) } catch { /* ignore */ }
  console.error('UI E2E FAILED:', error?.stack ?? error)
  process.exitCode = 1
} finally {
  ctx._unload()
  await browser.close().catch(() => {})
  await new Promise(resolve => server.close(resolve))
  await fsp.rm(tmpDataDir, { recursive: true, force: true }).catch(() => {})
}
