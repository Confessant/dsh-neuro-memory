#!/usr/bin/env node
// Copies the live daemon's real-model artifacts into evidence/real-model/ and writes a
// human-readable summary. Run after at least one real cycle:  node scripts/collect-evidence.mjs
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig, derivePaths, ROOT_DIR } from '../src/config.mjs'
import { PlaybookStore } from '../src/playbook.mjs'
import { readJsonSafe, iso, sha256, atomicWriteJson } from '../src/util.mjs'

const cfg = loadConfig({ rootDir: ROOT_DIR, configPath: process.argv.includes('--config') ? process.argv[process.argv.indexOf('--config') + 1] : undefined })
const paths = derivePaths(cfg)
const outDir = path.join(ROOT_DIR, 'evidence', 'real-model')
const callsOut = path.join(outDir, 'model-calls')
fs.mkdirSync(callsOut, { recursive: true })

const journalPath = paths.journal
const allLines = fs.existsSync(journalPath) ? fs.readFileSync(journalPath, 'utf8').split('\n').filter(l => l.trim()) : []
const journal = allLines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
const typeCounts = {}
for (const j of journal) typeCounts[j.type] = (typeCounts[j.type] ?? 0) + 1
const hb = readJsonSafe(paths.heartbeat).value ?? null
const state = readJsonSafe(paths.state).value ?? null
const store = new PlaybookStore({ dir: paths.playbookDir, limits: cfg.playbook })
let playbook = null
try {
  const active = store.getActive()
  playbook = {
    activeVersion: active.pointer.version, activeHash: active.meta.sha256, activatedAt: active.pointer.activatedAt, source: active.pointer.source,
    versions: store.listVersionNumbers().map(n => {
      const v = store.formatVersion(n)
      try { const m = store.readMeta(v); return { version: v, sha256: m.sha256, createdAt: m.createdAt, source: m.source, reason: m.reason, bytes: m.bytes } } catch (error) { return { version: v, error: error.message } }
    }),
    activeContent: active.content,
  }
} catch (error) { playbook = { error: String(error.message) } }

const callFiles = fs.existsSync(paths.modelCallsDir) ? fs.readdirSync(paths.modelCallsDir).filter(n => n.endsWith('.json')) : []
const calls = []
for (const name of callFiles) {
  const src = path.join(paths.modelCallsDir, name)
  fs.copyFileSync(src, path.join(callsOut, name))
  const r = readJsonSafe(src).value ?? {}
  calls.push({
    callId: r.callId ?? name.replace(/\.json$/, ''), cycle: r.cycle ?? null, attempt: r.attempt ?? null, ok: Boolean(r.ok), error: r.error ?? null,
    elapsedMs: r.elapsedMs ?? null, exitCode: r.exitCode ?? null, timedOut: Boolean(r.timedOut), sessionId: r.sessionId ?? null, usage: r.usage ?? null,
    thinkingChars: r.thinkingChars ?? null, toolCalls: r.toolCalls ?? null, promptChars: r.prompt?.length ?? null, responseChars: r.responseText?.length ?? null, stderrTail: r.stderrTail ?? null,
  })
}
const reflections = journal.filter(j => j.type === 'reflection').map(j => ({ ts: j.ts, cycle: j.cycle, callId: j.callId, sessionId: j.sessionId, mode: j.mode, summary: j.summary, risks: j.risks, suggestions: j.suggestions, playbookUpdate: j.playbookUpdate, usage: j.usage ?? null }))
const keyJournal = journal.filter(j => ['agent_start', 'agent_stop', 'baseline_initialized', 'changes_collected', 'model_call_started', 'model_call_finished', 'model_call_failed', 'model_batch_failed', 'model_output_invalid', 'reflection', 'rule_digest', 'playbook_applied', 'playbook_update_rejected', 'playbook_update_deferred', 'playbook_integrity_failed', 'playbook_integrity_recovered', 'playbook_reseeded', 'playbook_rollback', 'evaluation_keep', 'evaluation_rollback', 'model_skipped', 'diagnostic', 'cycle_end'].includes(j.type))

fs.copyFileSync(journalPath, path.join(outDir, 'journal.jsonl'))
if (hb) fs.copyFileSync(paths.heartbeat, path.join(outDir, 'heartbeat.json'))
fs.writeFileSync(path.join(outDir, 'key-journal.jsonl'), keyJournal.map(j => JSON.stringify(j)).join('\n') + '\n', 'utf8')
fs.writeFileSync(path.join(outDir, 'reflections.jsonl'), reflections.map(j => JSON.stringify(j)).join('\n') + '\n', 'utf8')

const summary = {
  generatedAt: iso(), dataDir: paths.data,
  engine: { pid: hb?.pid ?? state?.pid ?? null, startedAt: hb?.startedAt ?? null, cycle: hb?.cycle ?? state?.cycle ?? null, status: hb?.status ?? state?.status ?? null, lastWakeAt: hb?.lastWakeAt ?? null, lastBeatAt: hb?.lastBeatAt ?? null },
  heartbeatCursor: hb?.cursor ?? null,
  heartbeatDiagnostics: hb?.diagnostics ?? [],
  stats: state?.stats ?? null,
  callLogSummary: { attempts: state?.model?.calls?.length ?? 0, ok: (state?.model?.calls ?? []).filter(c => c.ok).length, failed: (state?.model?.calls ?? []).filter(c => !c.ok).length },
  pendingEvents: state?.pending?.length ?? null,
  model: { enabled: cfg.model.enabled, provider: cfg.model.provider, model: cfg.model.model, profile: cfg.model.profile, timeoutMs: cfg.model.timeoutMs, limits: hb?.model?.limits ?? null, sessionId: state?.model?.sessionId ?? null, last: state?.model?.last ?? null, breaker: state?.model?.breaker ?? null, callLog: state?.model?.calls ?? [] },
  playbook: { activeVersion: playbook?.activeVersion ?? null, activeHash: playbook?.activeHash ?? null, activatedAt: playbook?.activatedAt ?? null, source: playbook?.source ?? null, versions: playbook?.versions ?? [], experiment: state?.playbook?.experiment ?? null, history: state?.playbook?.history ?? [] },
  journal: { path: paths.journal, records: journal.length, sha256: sha256(fs.readFileSync(journalPath)), typeCounts },
  realModelCalls: calls,
  reflections,
  artifactNote: 'model-calls/*.json contain the exact prompt, final response, raw stdout/stderr tail, usage and stderr for each real DSH headless call. journal.jsonl is the append-only agent journal. They may contain excerpts of observed events; keep local.',
}
atomicWriteJson(path.join(outDir, 'summary.json'), summary)

const esc = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\n+/g, ' ')
const md = [
  '# 真实模型周期证据（resident-agent）', '',
  `- 生成时间: ${summary.generatedAt}`,
  `- 引擎: pid=${summary.engine.pid} cycle=${summary.engine.cycle} status=${summary.engine.status}`,
  `- 心跳: lastWakeAt=${summary.engine.lastWakeAt} lastBeatAt=${summary.engine.lastBeatAt}`,
  `- 真实模型: provider=${cfg.model.provider} model=${cfg.model.model} profile=${cfg.model.profile}（经已安装 DSH CLI headless，Electron-as-node）`,
  `- 固定模型会话: ${summary.model.sessionId ?? '(尚未建立)'}`,
  `- 工作手册: active=${summary.playbook.activeVersion} sha256=${summary.playbook.activeHash} 版本数=${summary.playbook.versions.length}`,
  `- 状态统计: modelCalls=${state?.stats?.modelCalls} modelSuccesses=${state?.stats?.modelSuccesses} modelFailures=${state?.stats?.modelFailures} invalidOutputs=${state?.stats?.invalidOutputs} ruleDigests=${state?.stats?.ruleDigests} playbookApplied=${state?.stats?.playbookApplied} rollbacks=${state?.stats?.rollbacks}`,
  `- 模型调用记录（state.model.calls）: attempts=${summary.callLogSummary.attempts} ok=${summary.callLogSummary.ok} failed=${summary.callLogSummary.failed}（首次 dsh_bin_missing 发生在 modelFailures 计数修补之前，因此 stats.modelFailures=0，但调用记录如实记为 failed=1）`,
  `- journal 记录数: ${summary.journal.records}（sha256=${summary.journal.sha256.slice(0, 16)}…）`, '',
  '## 真实模型调用（由本机 DSH headless + 已登录账号产生，不是 FakeRunner）', '',
  '| callId | cycle | attempt | ok | elapsedMs | exit | sessionId | usage.totalTokens | error |', '|---|---|---|---|---|---|---|---|---|',
  ...calls.map(c => `| ${c.callId} | ${c.cycle} | ${c.attempt} | ${c.ok} | ${c.elapsedMs} | ${c.exitCode} | ${c.sessionId ?? ''} | ${c.usage?.totalTokens ?? ''} | ${esc(c.error ? `${c.error.code}: ${c.error.message}` : '')} |`), '',
  '> 说明：`c2-...` 是首次启动时 runner 用普通 Node 的 `fs.existsSync` 预检 app.asar 内 `bin.js` 导致的 `dsh_bin_missing` 失败；该预检已移除。之后 `c4-...` 与 `c7-...` 是真实成功的模型周期，且 `c7` 日志里 `sessionId=session-063697fa-...` 证明复用了同一固定会话。保留失败记录以如实反映调试过程。', '',
  '## 周期记录（journal.type=cycle_end）', '',
  '| ts | cycle | trigger | changes | pending | thoughtMode | status |', '|---|---|---|---|---|---|---|',
  ...journal.filter(j => j.type === 'cycle_end').map(j => `| ${j.ts} | ${j.cycle} | ${j.trigger} | ${j.changes} | ${j.pending} | ${j.thoughtMode ?? '(none)'} | ${j.status} |`), '',
  '> 其中 cycle=6 是重启后 5 分钟自动到点（2026-12-20T02:07:36Z）的调度周期：采集到 0 条新变化 → trigger=idle、未调用模型；cycle=4/7 为手动唤醒点（wake），各产生一次真实模型调用。基线周期 cycle=1 只建立游标，不调用模型。', '',
  '## 模型复盘（journal.type=reflection）', '',
  ...(reflections.length ? reflections.flatMap(r => [
    `### cycle=${r.cycle} callId=${r.callId} sessionId=${r.sessionId} (${r.ts})`, '',
    `**摘要**：${r.summary}`, '',
    ...(r.risks ?? []).map(x => `- 风险：${x}`), ...(r.suggestions ?? []).map(x => `- 建议：${x}`),
    `- playbookUpdate：${r.playbookUpdate ? JSON.stringify(r.playbookUpdate) : 'null（证据不足，本轮不改写）'}`, '',
  ]) : ['（尚无真实 reflection；请先手动唤醒并等待模型返回。）', '']),
  '## 工作手册版本', '',
  ...(summary.playbook.versions.length ? summary.playbook.versions.map(v => `- ${v.version} sha256=${v.sha256} source=${v.source} createdAt=${v.createdAt} reason=${esc(v.reason)}`) : ['（无）']), '',
  '## 文件', '',
  '- `summary.json` / `README.md`：本摘要',
  '- `model-calls/*.json`：每次真实模型调用的完整 prompt、最终文本、usage、stderr 尾部与原始 NDJSON 尾部',
  '- `journal.jsonl` / `key-journal.jsonl`：完整与精简后的只追加日志',
  '- `reflections.jsonl`：模型复盘记录',
  '- `heartbeat.json`：采集时心跳快照',
  '',
  '复现采集：`node scripts/collect-evidence.mjs`。测试证据见 `evidence/test-report.txt`。自动测试使用 FakeRunner，真实模型调用只出现在本目录（来自运行的常驻进程）。', '',
].join('\n')
fs.writeFileSync(path.join(outDir, 'README.md'), md, 'utf8')
console.log(JSON.stringify({ ok: true, outDir, calls: calls.length, reflections: reflections.length, activeVersion: playbook?.activeVersion ?? null, journalRecords: journal.length }, null, 2))
