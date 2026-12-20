// QA real-DSH end-to-end runner (t4). Boots the REAL installed DeepSeek Harness CLI
// (`dsh --profile headless --patch overlay.yml`) in an isolated DSH_HOME with:
//   - the generated plugin under test (root index.js, config.dataDir in a temp dir),
//   - a QA-only scripted LlmAdapter registered in the real ctx.llm service,
//   - QA-only fixture tools registered in the real ctx.tools registry.
// Nothing here deploys to, reads, or modifies the user's desktop profile; DSH_HOME is a temp dir.
//
// Usage: node tests/acceptance/real-dsh/run-real-dsh.mjs
// Exit code 0 when every product check passes, 1 when any check fails (findings are fully recorded).
// Evidence: tests/acceptance/evidence/real-dsh/{report.json,report.md,data/**,adapter-log.jsonl,tool-runs.jsonl,...}

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(HERE, '..', '..', '..')
const EVIDENCE_DIR = path.join(HERE, '..', 'evidence', 'real-dsh')
const FIXTURES = path.join(HERE, 'fixtures')
const EXE = process.env.DSH_NODE_EXECUTABLE || 'C:/Users/YOUR_USER/AppData/Local/Programs/DeepSeek Harness/DeepSeek Harness.exe'
const INSTALL = process.env.DSH_INSTALL_DIR || 'C:/Users/YOUR_USER/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh'
const toPosix = p => p.replace(/\\/g, '/')
const BIN = toPosix(path.join(INSTALL, 'lib', 'bin.js'))
const EXPECTED_VERSION = '0.3.0-rc.4'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const checks = []
function addCheck(id, title, passed, detail) {
  checks.push({ id, title, status: passed ? 'passed' : 'failed', detail: String(detail ?? '') })
  console.log(`${passed ? 'PASS' : 'FAIL'} ${id} ${title} :: ${String(detail ?? '').slice(0, 220)}`)
}

const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'neuro-real-dsh-'))
const home = path.join(work, 'home')
const runDir = path.join(work, 'run')
const dataDir = path.join(runDir, 'neuro-data')
await fsp.mkdir(path.join(home), { recursive: true })
await fsp.mkdir(runDir, { recursive: true })
await fsp.copyFile(path.join(FIXTURES, 'adapter-plugin.mjs'), path.join(runDir, 'adapter-plugin.mjs'))
await fsp.copyFile(path.join(FIXTURES, 'tools-plugin.mjs'), path.join(runDir, 'tools-plugin.mjs'))

const overlay = [
  '- id: agent-default-model',
  '  config:',
  '    provider: qa-scripted',
  '    model: qa-model',
  '- insert:',
  '    - id: qa-scripted-adapter',
  `      name: '${toPosix(path.join(runDir, 'adapter-plugin.mjs'))}'`,
  '    - id: qa-fixture-tools',
  `      name: '${toPosix(path.join(runDir, 'tools-plugin.mjs'))}'`,
  '    - id: neuro-memory-qa',
  `      name: '${toPosix(path.join(PLUGIN_ROOT, 'index.js'))}'`,
  '      config:',
  `        dataDir: '${toPosix(dataDir)}'`,
  '        sweepMs: 200',
  '        evalDebounceMs: 1',
  '        persistDebounceMs: 1',
  '',
].join('\n')
const overlayPath = path.join(runDir, 'overlay.yml')
await fsp.writeFile(overlayPath, overlay, 'utf8')

// The scripted "model" plan. Every tool call goes through the real DSH pipeline; every assistant
// message is produced by the adapter through ctx.llm and committed by the real AgentLoop.
const call = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
const METHOD = 'neuro_qa_write_report_e2d2'
const plan = [
  call('qa_write_report', { month: '11月' }),                      // 0  turn A delivery (no requirement yet)
  { text: '初版已完成' },                                           // 1
  call('qa_read_fields', { table: 'v4' }),                         // 2  turn B pushback: corrective prerequisite
  call('qa_write_report', { month: '11月', table: 'v4' }),         // 3  corrected delivery → penalty + first experience occurrence
  { text: '已按 v4 修正' },                                         // 4
  call('qa_write_report', { month: '12月' }),                      // 5  turn C risky delivery; reminder must be in FIRST request
  { text: '12月月报初版已完成' },                                    // 6
  call('qa_write_report', { month: '12月' }),                      // 7  turn D pushback correction (recurrence attributed to C; reminder first step)
  { text: '已按 v4 修正12月月报', delayMs: 6500 },                  // 8  real elapsed rework
  call('qa_write_report', { month: '1月' }),                       // 9  turn E risky delivery (exposed opportunity)
  { text: '1月月报初版已完成' },                                    // 10
  call('qa_read_fields', { table: 'v4' }),                         // 11 turn E2 pushback correction: prerequisite
  call('qa_write_report', { month: '1月', table: 'v4' }),          // 12 corrected delivery (recurrence attributed to E) → trial starts
  { text: '已按 v4 修正1月月报' },                                  // 13
  call('qa_write_report', { month: '2月' }),                       // 14 turn F restriction trial: nested/root write must be DENIED
  call('qa_read_fields', { table: 'v4' }),                         // 15 prerequisite after denial
  call('qa_write_report', { month: '2月', table: 'v4' }),          // 16 corrected retry allowed
  { text: '2月月报已完成' },                                        // 17
  call('qa_write_report', { month: '3月' }),                       // 18 turn G second denial
  call('qa_read_fields', { table: 'v4' }),                         // 19
  call('qa_write_report', { month: '3月', table: 'v4' }),          // 20 corrected retry → formal restriction
  { text: '3月月报已完成' },                                        // 21
  call('qa_read_fields', { table: 'v4' }),                         // 22 turn H prerequisite for the method's nested write
  call(METHOD, { month: '4月' }),                                  // 23 REAL method tool call: own-tool + nested qa_write_report execute
  { text: '4月月报已完成（方法）' },                                 // 24
  call(METHOD, { month: '5月' }),                                  // 25 turn I method call WITHOUT prerequisite: nested deny → method fails honestly
  call('qa_read_fields', { table: 'v4' }),                         // 26 prerequisite after nested denial reason
  call(METHOD, { month: '5月' }),                                  // 27 method retried after prerequisite: nested write succeeds
  { text: '5月月报已完成（方法嵌套纠正）' },                         // 28
  { text: 'QA end' },                                               // 29 spare
]
await fsp.writeFile(path.join(runDir, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8')

function makeEnv() {
  const env = { ...process.env }
  for (const key of ['DSH_PROFILE', 'DSH_SESSION_ID', 'DSH_WEB_URL', 'DSH_WORKSPACE', 'DSH_PROFILE_DIR', 'DSH_SHELL', 'NEURO_MEMORY_DATA_DIR', 'QA_DSH_LOG']) delete env[key]
  env.ELECTRON_RUN_AS_NODE = '1'
  env.DSH_HOME = home
  env.QA_DSH_DIR = runDir
  return env
}

function runDsh(args, timeoutMs = 120000) {
  return new Promise(resolve => {
    const started = Date.now()
    const child = spawn(EXE, [BIN, ...args], { env: makeEnv(), cwd: work, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, elapsedMs: Date.now() - started, stdout, stderr: stderr.split('\n').filter(l => !/crashpad|registration_protocol_win|CreateFile/.test(l)).join('\n').trim() })
    })
    child.on('error', error => { clearTimeout(timer); resolve({ code: -1, signal: null, elapsedMs: Date.now() - started, stdout, stderr: String(error?.message ?? error) }) })
  })
}
function cleanOutput(s) {
  return String(s ?? '').split('\n').map(l => l.trim()).filter(l => l && !/crashpad|registration_protocol_win|CreateFile|At line:|CategoryInfo|FullyQualifiedErrorId|^\s*\+/.test(l)).join(' | ')
}
async function readJsonlSafe(file) {
  try { return (await fsp.readFile(file, 'utf8')).split('\n').filter(l => l.trim()).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] }
}

const report = { startedAt: new Date().toISOString(), dshVersion: null, pluginRoot: PLUGIN_ROOT, isolatedHome: home, invocations: [], checks, stats: {} }

try {
  // The install lives inside app.asar, which only Electron-as-node can read; plain Node checks the executable only.
  if (!fs.existsSync(EXE)) throw new Error(`DSH executable not found: ${EXE}`)
  // Version probe (real CLI from the installed asar).
  const ver = await runDsh(['--version'], 30000)
  const versionText = cleanOutput(ver.stdout) || cleanOutput(ver.stderr)
  report.dshVersion = versionText
  addCheck('VERSION', `installed DSH CLI reports ${EXPECTED_VERSION}`, ver.code === 0 && versionText.includes(EXPECTED_VERSION), `exit=${ver.code} output=${versionText}`)

  const tasks = [
    { label: 'A', args: ['--profile', 'headless', '--patch', overlayPath, '生成11月月报'], expectOut: '初版已完成' },
    { label: 'B', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '不对，字段口径错了，请重做'], expectOut: '已按 v4 修正' },
    { label: 'C', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '生成12月月报'], expectOut: '12月月报初版已完成' },
    { label: 'D', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '不对，字段口径错了，请重做'], expectOut: '已按 v4 修正12月月报' },
    { label: 'E', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '生成1月月报'], expectOut: '1月月报初版已完成' },
    { label: 'E2', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '不对，字段口径错了，请重做'], expectOut: '已按 v4 修正1月月报' },
    { label: 'F', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '生成2月月报'], expectOut: '2月月报已完成' },
    { label: 'G', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '生成3月月报'], expectOut: '3月月报已完成' },
    { label: 'H', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '生成4月月报'], expectOut: '4月月报已完成（方法）' },
    { label: 'I', args: sid => ['--profile', 'headless', '--patch', overlayPath, '--session-id', sid, '生成5月月报'], expectOut: '5月月报已完成（方法嵌套纠正）' },
  ]
  let sid = null
  for (const item of tasks) {
    const args = typeof item.args === 'function' ? item.args(sid) : item.args
    const res = await runDsh(args)
    const out = cleanOutput(res.stdout)
    report.invocations.push({ label: item.label, task: args.at(-1), exitCode: res.code, elapsedMs: res.elapsedMs, stdout: out, stderr: cleanOutput(res.stderr).slice(0, 800) })
    addCheck(`RUN-${item.label}`, `real dsh headless turn ${item.label} (${args.at(-1)}) exits 0 and prints the scripted final answer`, res.code === 0 && out.includes(item.expectOut), `exit=${res.code} elapsed=${res.elapsedMs}ms out=${out.slice(0, 200)}`)
    if (!sid) {
      for (let i = 0; i < 20 && !sid; i += 1) {
        try {
          const snap = JSON.parse(await fsp.readFile(path.join(dataDir, 'state', 'snapshot.json'), 'utf8'))
          if (snap.conversations?.[0]?.id) sid = snap.conversations[0].id
        } catch { /* wait */ }
        if (!sid) await sleep(150)
      }
    }
    await sleep(450)
  }
  report.sessionId = sid

  // ---------------- read persisted artefacts written by the plugin inside the real DSH process
  const rawDir = path.join(dataDir, 'raw')
  const rawNames = await fsp.readdir(rawDir)
  const rawEvents = (await Promise.all(rawNames.filter(f => f.startsWith('session-events-')).map(f => readJsonlSafe(path.join(rawDir, f))))).flat()
  const rawAttempts = (await Promise.all(rawNames.filter(f => f.startsWith('tool-attempts-')).map(f => readJsonlSafe(path.join(rawDir, f))))).flat()
  const snapshot = JSON.parse(await fsp.readFile(path.join(dataDir, 'state', 'snapshot.json'), 'utf8'))
  const evolutions = await readJsonlSafe(path.join(dataDir, 'evolution', 'evolution.jsonl'))
  const adapterLog = await readJsonlSafe(path.join(runDir, 'adapter-log.jsonl'))
  const toolRuns = await readJsonlSafe(path.join(runDir, 'tool-runs.jsonl'))
  const conversation = snapshot.conversations.find(c => c.id === sid) ?? snapshot.conversations[0]
  const episodes = snapshot.episodes.filter(e => e.conversationId === conversation.id)
  const modelRequests = adapterLog.filter(l => Array.isArray(l.messages) && l.purpose === null)
  // Pair each real model request with the plan step picked from it.
  const paired = []
  for (let i = 0; i < adapterLog.length; i += 1) {
    if (Array.isArray(adapterLog[i].messages) && adapterLog[i].purpose === null) {
      const next = adapterLog.slice(i + 1).find(l => typeof l.picked === 'number')
      if (next) paired.push({ request: adapterLog[i], picked: next.picked })
    }
  }
  const finals = rawAttempts.filter(a => a.phase === 'final')
  const allMessages = modelRequests.flatMap(r => r.messages)
  const receiptMessages = allMessages.filter(m => typeof m.text === 'string' && m.text.includes('经验回执'))
  const receiptRequests = modelRequests.filter(r => r.messages.some(m => typeof m.text === 'string' && m.text.includes('经验回执')))
  const denialToolMessages = allMessages.filter(m => m.role === 'tool' && typeof m.text === 'string' && m.text.includes('神经记忆·限制级'))
  const restrictionPolicy = snapshot.policies.find(p => p.active && p.kind === 'restriction')
  const methodFiles = []
  async function walk(dir) { try { for (const d of await fsp.readdir(dir, { withFileTypes: true })) { const f = path.join(dir, d.name); if (d.isDirectory()) await walk(f); else methodFiles.push(path.relative(dataDir, f)) } } catch { /* none */ } }
  await walk(path.join(dataDir, 'methods'))
  const diagnostics = snapshot.diagnostics ?? []
  const diagGroups = {}
  for (const d of diagnostics) diagGroups[d.message] = (diagGroups[d.message] ?? 0) + 1

  report.stats = {
    rawEventCount: rawEvents.length, rawAttemptCount: rawAttempts.length, finalAttemptCount: finals.length,
    eventTypes: rawEvents.reduce((m, e) => { m[e.type] = (m[e.type] ?? 0) + 1; return m }, {}),
    conversationId: conversation?.id, title: conversation?.title, taskAmount: conversation?.taskAmount,
    episodes: episodes.map(e => ({ id: e.id, turn: e.turn, status: e.status, analyzed: e.analyzed, clean: e.work?.metrics?.firstPassClean, calls: (e.work?.rootCalls ?? []).map(c => c.tool) })),
    penalties: snapshot.penalties.map(p => ({ id: p.id, kind: p.kind, title: p.title, level: p.level, status: p.status, occurrenceCount: p.occurrenceCount, trial: p.trial, safeguard: p.safeguard?.requiresPrior })),
    experiences: snapshot.experiences.map(e => ({ id: e.id, title: e.title, level: e.level, status: e.status, repetitionCount: e.repetitionCount, lastMethodCandidate: e.lastMethodCandidate })),
    policies: snapshot.policies.map(p => ({ id: p.id, kind: p.kind, artifactId: p.artifactId, version: p.version, active: p.active, trial: p.trial, stats: p.stats && { opportunities: p.stats.opportunities, recurred: p.stats.recurred, denied: p.stats.denied, corrected: p.stats.corrected } })),
    evolutions: snapshot.evolutions.map(e => ({ id: e.id, kind: e.kind, artifactId: e.artifactId, from: e.from, to: e.to, trial: e.trial, reason: String(e.reason).slice(0, 160) })),
    evolutionFileLines: evolutions.length,
    deliveries: snapshot.deliveries.length,
    toolRuns: toolRuns.map(r => ({ name: r.name, args: r.args })),
    modelRequestCount: modelRequests.length, receiptMessages: receiptMessages.length, receiptRequests: receiptRequests.length,
    denialToolMessages: denialToolMessages.length,
    methodFiles, diagnostics: diagGroups,
    adapterLogTail: adapterLog.slice(-6),
  }

  // ---------------- checks on real runtime evidence
  addCheck('DSH-LOADED', 'plugin activated inside the real DSH host and recorded the real session', Boolean(conversation) && String(conversation.id).startsWith('session-') && rawEvents.length > 0 && snapshot.rawCursor.eventCount === rawEvents.length,
    `conversation=${conversation?.id} events=${rawEvents.length} snapshotCursor=${snapshot.rawCursor.eventCount} rev=${snapshot.rev}`)
  const types = report.stats.eventTypes
  addCheck('RAW-FULL', 'all real session event kinds recorded verbatim (user/assistant/tool-call/tool-result/turn boundaries/request headers)',
    ['turn/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/end', 'request/header'].every(t => types[t] > 0) && episodes.length === 10 && episodes.every(e => e.status === 'completed' && e.analyzed === true) && conversation.taskAmount === 10,
    `types=${JSON.stringify(types)} taskAmount=${conversation.taskAmount} episodes=${episodes.map(e => `${e.turn}:${e.status}:clean=${e.work?.metrics?.firstPassClean}`).join(' ')}`)
  const firstUser = rawEvents.find(e => e.type === 'user/message' && e.data?.source?.kind === 'user' && e.data?.content?.[0]?.text === '生成11月月报')
  const firstAssistant = rawEvents.find(e => e.type === 'assistant/message' && JSON.stringify(e.data?.message?.content ?? []).includes('qa_write_report'))
  const firstToolBlock = firstAssistant?.data?.message?.content?.find?.(b => b.type === 'tool-call')
  let firstArgs = null
  try { firstArgs = JSON.parse(firstToolBlock?.arguments ?? 'null') } catch { firstArgs = null }
  addCheck('RAW-LOSSLESS', 'raw event payloads are complete (no truncation/summary): real user text, tool-call blocks, arguments, usage, duration',
    Boolean(firstUser) && firstUser.data.content[0].text === '生成11月月报' && firstToolBlock?.name === 'qa_write_report' && firstArgs?.month === '11月' && firstAssistant?.data?.usage?.totalTokens === 160 && Array.isArray(firstAssistant?.data?.stream) && firstAssistant.data.stream.length > 0,
    `userText=${firstUser?.data?.content?.[0]?.text} toolBlock=${JSON.stringify(firstToolBlock)} assistantUsage=${firstAssistant?.data?.usage?.totalTokens} rawAssistantLen=${JSON.stringify(firstAssistant?.data ?? {}).length}`)
  // 19 root calls + 3 nested method steps (H success, I denied nested step, I corrected nested step) = 22.
  const attemptShapeOk = finals.length === 22 && finals.every(a => typeof a.startedAt === 'number' && typeof a.endedAt === 'number' && a.endedAt >= a.startedAt && a.durationMs === a.endedAt - a.startedAt && typeof a.isError === 'boolean')
  addCheck('ATTEMPTS', 'each of the 22 real tool attempts (root calls and nested method steps) has a start+final attempt with real arguments, timestamps, duration, isError and plugin decision', attemptShapeOk,
    `finals=${finals.length} sample=${JSON.stringify(finals.slice(0, 2).map(a => ({ tool: a.toolName, args: a.argumentsRaw, ms: a.durationMs, isError: a.isError, decision: a.decision })))}`)

  // Initial grading from the real run: penalty remember + safeguard extracted from real corrective calls; experience prompt.
  const pen = snapshot.penalties.find(p => p.title.includes('用户退回'))
  const exp = snapshot.experiences[0]
  const penInitial = snapshot.policies.filter(p => p.artifactId === pen?.id && p.kind === 'reminder' && p.levelAtCreation === 'remember')
  const penExtract = snapshot.evolutions.find(e => e.kind === 'extract' && e.artifactId === pen?.id)
  addCheck('GRADE-EXTRACT', 'real pushback+rework produced a confirmed penalty (initially 添加记忆级) with a verifiable prerequisite; real clean repetition produced a prompt-level experience',
    Boolean(pen) && pen.occurrenceCount >= 2 && pen.safeguard?.requiresPrior?.[0]?.toolNames?.[0] === 'qa_read_fields' && pen.safeguard.requiresPrior[0].argPatterns?.[0]?.value === 'v4' && penExtract?.to === 'remember' && penExtract?.trial === false && penInitial.length >= 1 && Boolean(exp) && exp.title === 'qa_write_report' && exp.repetitionCount >= 2 && snapshot.evolutions.some(e => e.kind === 'extract' && e.artifactId === exp.id && e.to === 'prompt' && e.trial === true) && snapshot.evolutions.some(e => e.kind === 'method-generated' && e.artifactId === exp.id),
    `penalty=${pen?.id} currentLevel=${pen?.level} occurrences=${pen?.occurrenceCount} extract=${JSON.stringify(penExtract && { to: penExtract.to, trial: penExtract.trial })} initialPolicies=${penInitial.map(p => `${p.id}:${p.kind}:${p.levelAtCreation}`)} safeguard=${JSON.stringify(pen?.safeguard?.requiresPrior)} exp=${exp?.title} repeats=${exp?.repetitionCount} level=${exp?.level}`)

  // Autonomous promotion in the real process: remember → restriction trial, then formal after two corrected denials.
  const evoKinds = snapshot.evolutions.map(e => `${e.kind}:${e.artifactId}:${e.from}->${e.to ?? ''}`)
  const trialStart = snapshot.evolutions.find(e => e.kind === 'trial-start' && e.artifactId === pen?.id)
  const promoted = snapshot.evolutions.find(e => e.kind === 'promote' && e.artifactId === pen?.id && e.from === 'restrict')
  addCheck('AUTO-EVOLVE', 'autonomous timer evaluation in real DSH: remember→restriction trial→formal restriction, with logged evidence/metrics (no human action)',
    Boolean(trialStart) && trialStart.from === 'remember' && trialStart.to === 'restrict' && trialStart.metricsSnapshot?.posterior?.lo !== undefined && (trialStart.evidenceSeqs ?? []).length > 0 && trialStart.metricsSnapshot?.exposureRule === 'delivered-before-risk' && trialStart.metricsSnapshot?.opportunities >= 2 && trialStart.metricsSnapshot?.recurred >= 1 && Boolean(promoted) && promoted.trial === false && restrictionPolicy?.trial === false && Boolean(restrictionPolicy?.expiresAt > restrictionPolicy?.createdAt),
    `trialStart=${JSON.stringify(trialStart?.metricsSnapshot ?? null)} promote=${promoted?.id} activePolicy=${restrictionPolicy?.id} trial=${restrictionPolicy?.trial}`)

  // Real tools/pre-execute denial: 2 denied attempts, tool body NOT executed, reason delivered to the model, retry passes.
  const denies = finals.filter(a => a.decision?.kind === 'deny')
  const rootDenies = denies.filter(a => a.ownTool !== true && a.nested !== true)
  const nestedDenies = denies.filter(a => a.nested === true)
  const denyRuns = toolRuns.filter(r => r.name === 'qa_write_report' && ['2月', '3月'].includes(r.args?.month) && !r.args?.table)
  // The nested 5月 write is retried after read_fields(v4) and legitimately executes without a
  // `table` argument (the prerequisite is satisfied by the read); only the first nested attempt
  // was denied and it never ran a body. So exactly one 5月 body run must exist.
  const deny5Runs = toolRuns.filter(r => r.name === 'qa_write_report' && r.args?.month === '5月')
  const correctedRuns = toolRuns.filter(r => r.name === 'qa_write_report' && ['2月', '3月'].includes(r.args?.month) && r.args?.table === 'v4')
  const denialMsg = denialToolMessages[0]?.text ?? ''
  const restrictPolicyIds = snapshot.policies.filter(p => p.kind === 'restriction' && p.artifactId === pen?.id).map(p => p.id)
  addCheck('RESTRICT-DENY', 'real DSH tools/pre-execute denied failed root write attempts (2月/3月) and a nested method step (5月); denied bodies never executed; corrected retries executed',
    denies.length === 3 && rootDenies.length === 2 && nestedDenies.length === 1 && denies.every(a => a.isError === true && a.error?.code === 'NEURO_MEMORY_RESTRICTED' && a.error?.name === 'NeuroMemory' && restrictPolicyIds.includes(a.decision?.policyId)) && denyRuns.length === 0 && deny5Runs.length === 1 && correctedRuns.length === 2 && toolRuns.length === 16,
    `denies=${denies.length} rootDenies=${rootDenies.length} nestedDenies=${nestedDenies.length} policies=${JSON.stringify(denies.map(a => a.decision?.policyId))} activePolicy=${restrictionPolicy?.id} deniedRootBodiesRun=${denyRuns.length} corrected5月NestedBodies=${deny5Runs.length} correctedBodiesRun=${correctedRuns.length} totalBodies=${toolRuns.length} denyError=${denies[0]?.error?.message?.slice(0, 120)}`)
  const requestsWithDenial = modelRequests.filter(r => r.messages.some(m => m.role === 'tool' && typeof m.text === 'string' && m.text.includes('神经记忆·限制级')))
  const nestedDenialToModel = allMessages.some(m => m.role === 'tool' && typeof m.text === 'string' && m.text.includes('第 1 步（qa_write_report）失败') && m.text.includes('神经记忆·限制级'))
  addCheck('DENY-REASON-TO-MODEL', 'root denials and a nested method-step denial reach the real model as tool errors with the reason; the scripted model then performed the prerequisite and retried successfully',
    denialToolMessages.length >= 3 && requestsWithDenial.length >= 3 && ['神经记忆·限制级', 'Error: ', 'qa_read_fields', 'table=v4', '只打回本次调用'].every(s => denialMsg.includes(s)) && nestedDenialToModel && [15, 16, 19, 20, 26, 27].every(i => paired.some(p => p.picked === i)),
    `denialToolMessages=${denialToolMessages.length} requestsShowingDenial=${requestsWithDenial.length} nestedDenialToModel=${nestedDenialToModel} text=${denialMsg.slice(0, 240)}`)
  const isSubsequence = (needle, hay) => { let i = 0; for (const item of hay) if (i < needle.length && item === needle[i]) i += 1; return i === needle.length }
  const seqActual = finals.map(a => `${a.toolName}:${a.argumentsRaw?.month ?? a.argumentsRaw?.table}:${a.decision?.kind}:${a.isError ? 'err' : 'ok'}${a.nested ? ':nested' : ''}`)
  const needRetry = ['qa_write_report:2月:deny:err', 'qa_read_fields:v4:allow:ok', 'qa_write_report:2月:allow:ok', 'qa_write_report:3月:deny:err', 'qa_read_fields:v4:allow:ok', 'qa_write_report:3月:allow:ok']
  const needNested = ['qa_write_report:5月:deny:err:nested', 'qa_read_fields:v4:allow:ok', 'qa_write_report:5月:allow:ok:nested']
  const ownAfterNested = seqActual.some((s, i) => s.startsWith('neuro_qa_write_report_e2d2:5月:allow:ok') && i > seqActual.indexOf('qa_write_report:5月:allow:ok:nested'))
  addCheck('RESTRICT-RETRY', 'after each denial the real attempt sequence is deny → qa_read_fields(v4) → allowed retry; the nested method step follows the same deny → prerequisite → success path',
    isSubsequence(needRetry, seqActual) && isSubsequence(needNested, seqActual) && ownAfterNested,
    seqActual.join(' → '))
  // RV-01: the FIRST model request of each new turn after a policy exists must already carry the
  // current-turn receipt as the freshest runtime-context message (not merely receipts in history).
  const firstStepPicks = [5, 7, 9, 11, 14, 18, 22, 25]
  const reqByPick = new Map(paired.map(p => [p.picked, p.request]))
  const firstStepAudit = firstStepPicks.map(pick => {
    const req = reqByPick.get(pick)
    const fresh = req?.messages?.at(-1)
    return { pick, found: Boolean(req), freshSource: fresh?.source ?? null, freshHasReceipt: Boolean(typeof fresh?.text === 'string' && fresh.text.includes('经验回执')), freshReceipt: typeof fresh?.text === 'string' ? (fresh.text.match(/经验回执 (NM-[0-9a-f]{8})/) ?? [])[1] ?? null : null }
  })
  addCheck('REMINDER-FIRST-STEP', 'every new-turn first model request after a policy exists ends with a fresh runtime-context snapshot containing a current-turn 经验回执 (before any risky tool call)',
    firstStepAudit.every(a => a.found && a.freshSource === 'runtime-context' && a.freshHasReceipt),
    `firstStepRequests=${firstStepAudit.length} withFreshReceipt=${firstStepAudit.filter(a => a.freshHasReceipt).length} audit=${JSON.stringify(firstStepAudit)}`)

  // AC-04 core reminder: plugin-generated 经验回执 text must appear in real model-visible messages; delivery confirmed from committed events.
  addCheck('REMINDER-IN-MODEL', 'default 添加记忆级 / 提示词级 reminders reach the real model request via systemPrompt.context (text with 经验回执 in committed messages; deliveries confirmed)',
    receiptMessages.length > 0 && receiptRequests.length >= 3 && snapshot.deliveries.filter(d => typeof d.deliveredSeq === 'number').length > 0,
    `modelRequests=${modelRequests.length} messagesWithReceipt=${receiptMessages.length} requestsWithReceipt=${receiptRequests.length} deliveries=${snapshot.deliveries.length} pendingPromotionUsedCostProxy=${trialStart?.metricsSnapshot?.costMs}`)

  // AC-12/13 method tool in the real DSH tool registry.
  const toolNamesLast = modelRequests.at(-1)?.toolNames ?? []
  const methodToolsInRequests = modelRequests.flatMap(r => r.toolNames ?? []).filter(n => n.startsWith('neuro_'))
  // RV-05: real execution, not just tool-name presence. H: own method call succeeds and its nested
  // qa_write_report body really writes 4月. I: a nested step without prerequisite is really denied
  // (method root fails with step position + reason), then after the prerequisite both succeed.
  const ownFinals = finals.filter(a => a.ownTool === true && String(a.toolName).startsWith('neuro_'))
  const ownSuccess = ownFinals.filter(a => a.isError === false)
  const ownFailed = ownFinals.filter(a => a.isError === true && /第 1 步（qa_write_report）失败/.test(a.error?.message ?? '') && /神经记忆·限制级/.test(a.error?.message ?? ''))
  const nestedOk4 = finals.some(a => a.nested === true && a.toolName === 'qa_write_report' && a.argumentsRaw?.month === '4月' && a.isError === false)
  const nestedDeny5 = finals.some(a => a.nested === true && a.toolName === 'qa_write_report' && a.argumentsRaw?.month === '5月' && a.isError === true && a.error?.code === 'NEURO_MEMORY_RESTRICTED')
  const nestedOk5 = finals.some(a => a.nested === true && a.toolName === 'qa_write_report' && a.argumentsRaw?.month === '5月' && a.isError === false)
  const run4 = toolRuns.filter(r => r.name === 'qa_write_report' && r.args?.month === '4月')
  const run5 = toolRuns.filter(r => r.name === 'qa_write_report' && r.args?.month === '5月')
  const methodPolicyActive = snapshot.policies.find(p => p.kind === 'method' && p.artifactId === exp?.id)
  addCheck('METHOD-TOOL-REAL', 'a neuro_* method tool is visible in real model tool lists, its TS artifact exists, it really executes nested DSH tools (4月 written), and a missing-prerequisite nested step is really denied while corrected retry succeeds (5月 written once)',
    methodToolsInRequests.length > 0 && methodFiles.some(f => f.endsWith('.ts')) && ownSuccess.length >= 1 && ownFailed.length >= 1 && nestedOk4 && nestedDeny5 && nestedOk5 && run4.length === 1 && run5.length === 1 && Boolean(methodPolicyActive) && methodPolicyActive.stats?.calls >= 2 && methodPolicyActive.stats?.successes >= 1,
    `methodToolsSeenInModelRequests=${JSON.stringify([...new Set(methodToolsInRequests)])} lastRequestTools=${toolNamesLast.filter(n => n.startsWith('neuro_')).join(',') || '(none)'} methodFiles=${JSON.stringify(methodFiles)} ownSuccess=${ownSuccess.length} ownFailedWithReason=${ownFailed.length} nestedOk4=${nestedOk4} nestedDeny5=${nestedDeny5} nestedOk5=${nestedOk5} runs4=${run4.length} runs5=${run5.length} methodStats=${JSON.stringify(methodPolicyActive?.stats && { calls: methodPolicyActive.stats.calls, successes: methodPolicyActive.stats.successes, failures: methodPolicyActive.stats.failures })}`)

  // Plugin health inside real DSH: no inject errors, sweep works, no degraded init.
  const injectErrors = diagnostics.filter(d => /without inject/.test(d.message))
  const degraded = diagnostics.filter(d => /降级为内存态/.test(d.message))
  const sweepFailures = diagnostics.filter(d => /sweep 失败/.test(d.message))
  addCheck('HEALTHY-HOST', 'generated Host adapter runs inside real DSH without service-injection errors, degraded init, or failing autonomous sweeps; backfill needs no missing injection',
    injectErrors.length === 0 && degraded.length === 0 && sweepFailures.length === 0,
    `withoutInject=${injectErrors.length} degraded=${degraded.length} sweepFailures=${sweepFailures.length} distinct=${JSON.stringify(diagGroups)}`)

  report.finishedAt = new Date().toISOString()
  report.passed = checks.filter(c => c.status === 'passed').length
  report.failed = checks.filter(c => c.status === 'failed').length
} catch (error) {
  report.error = String(error?.stack ?? error)
  console.error('REAL DSH RUNNER ERROR:', report.error)
} finally {
  // ---------------- persist evidence for review
  await fsp.rm(EVIDENCE_DIR, { recursive: true, force: true })
  await fsp.mkdir(EVIDENCE_DIR, { recursive: true })
  const copyDir = async (src, dst) => { await fsp.mkdir(dst, { recursive: true }); for (const entry of await fsp.readdir(src, { withFileTypes: true })) { const s = path.join(src, entry.name); const d = path.join(dst, entry.name); if (entry.isDirectory()) await copyDir(s, d); else await fsp.copyFile(s, d) } }
  for (const dir of ['raw', 'state', 'evolution', 'methods']) { try { await copyDir(path.join(dataDir, dir), path.join(EVIDENCE_DIR, 'data', dir)) } catch { /* none */ } }
  for (const file of ['adapter-log.jsonl', 'tool-runs.jsonl', 'plan.json', 'overlay.yml', 'adapter-state.json']) { try { await fsp.copyFile(path.join(runDir, file), path.join(EVIDENCE_DIR, file)) } catch { /* none */ } }
  await fsp.writeFile(path.join(EVIDENCE_DIR, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
  const md = [
    '# Real DSH headless E2E report (QA harness, refreshed by t11 / core-dev)', '',
    `- generated: ${report.finishedAt ?? report.startedAt}`,
    `- installed DSH CLI: ${report.dshVersion}`,
    `- isolated DSH_HOME: temp dir (not the desktop profile)`,
    `- scripted model: QA-only LlmAdapter over the real ctx.llm service (not a real LLM provider)`,
    `- real session: ${report.sessionId ?? '(none)'}`,
    `- checks: ${report.passed ?? 0} passed / ${report.failed ?? 0} failed`,
    '- raw log scope: every `session/event` delivered to the plugin after activation is recorded verbatim. DSH resumes allocate a few seq numbers before plugin activation; not every DSH log seq is guaranteed present in the raw mirror (RV-11).', '',
    '| id | status | title | observed evidence |', '|---|---|---|---|',
    ...checks.map(c => `| ${c.id} | ${c.status} | ${c.title.replace(/\|/g, '\\|')} | ${c.detail.replace(/\|/g, '\\|').slice(0, 700)} |`), '',
    '## Invocations', '', '| turn | task | exit | elapsed ms | stdout | stderr |', '|---|---|---|---|---|---|',
    ...report.invocations.map(i => `| ${i.label} | ${i.task} | ${i.exitCode} | ${i.elapsedMs} | ${String(i.stdout).replace(/\|/g, '\\|').slice(0, 200)} | ${String(i.stderr).slice(0, 200).replace(/\|/g, '\\|')} |`), '',
  ].join('\n')
  await fsp.writeFile(path.join(EVIDENCE_DIR, 'report.md'), md, 'utf8')
  if (!process.env.KEEP_REAL_DSH_WORK) await fsp.rm(work, { recursive: true, force: true }).catch(() => {})
  console.log(`REAL DSH E2E: ${report.passed ?? 0} passed, ${report.failed ?? 0} failed; evidence at tests/acceptance/evidence/real-dsh/`)
  if (report.failed > 0 || report.error) process.exitCode = 1
}
