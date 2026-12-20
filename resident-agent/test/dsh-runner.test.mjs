import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DshModelRunner, overlayText } from '../src/dsh-runner.mjs'
import { isAlive, sleep } from '../src/util.mjs'

const fixture = path.join(import.meta.dirname, 'fixtures', 'fake-dsh-child.mjs')

class FixtureRunner extends DshModelRunner {
  constructor(extraEnv = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-agent-runner-'))
    super({
      dsh: { exe: process.execPath, binJs: fixture },
      model: {
        profile: 'headless', homeDir: path.join(dir, 'home'), cwd: dir, overlayFile: path.join(dir, 'overlay.yml'),
        permissionMode: 'read-only', approvalPolicy: 'never', timeoutMs: 5000, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 64 * 1024,
      },
    })
    this.dir = dir
    this.extraEnv = { ...extraEnv, FAKE_CHILD_PIDFILE: path.join(dir, 'grandchild.pid') }
  }
  ensureHome() { this.homeEnsured = (this.homeEnsured ?? 0) + 1; return { ok: true } }
  buildSpawn(sessionId) {
    const args = [fixture, ...(sessionId ? ['--session-id', sessionId] : [])]
    return { exe: process.execPath, args, env: { ...process.env, ...this.extraEnv }, cwd: this.dir }
  }
}

test('dsh runner: parses real NDJSON contract, creates a session once and resumes with the fixed id', async () => {
  const runner = new FixtureRunner()
  try {
    const first = await runner.call({ prompt: 'MODE_OK', sessionId: null, timeoutMs: 5000 })
    assert.equal(first.ok, true)
    assert.equal(first.sessionId, 'session-new-fixture')
    assert.equal(first.text, '{"summary":"fixture ok","risks":[],"suggestions":[],"playbookUpdate":null}')
    assert.equal(first.usage.totalTokens, 18)
    assert.equal(first.thinkingChars, 'fixture reasoning'.length)
    assert.equal(first.toolCalls, 0)
    assert.equal(first.exitCode, 0)
    const second = await runner.call({ prompt: 'MODE_OK', sessionId: first.sessionId, timeoutMs: 5000 })
    assert.equal(second.ok, true)
    assert.equal(second.sessionId, first.sessionId, 'resume must reuse the same fixed session id')
    assert.ok(second.rawStdout.includes('"type":"session"'))
  } finally { fs.rmSync(runner.dir, { recursive: true, force: true }) }
})

test('dsh runner: unknown session is reported as sessionLost so the caller can start a fresh one', async () => {
  const runner = new FixtureRunner()
  try {
    const r = await runner.call({ prompt: 'MODE_SESSION_MISSING', sessionId: 'session-old', timeoutMs: 5000 })
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'session_missing')
    assert.equal(r.sessionLost, true)
    assert.match(r.error.message, /does not exist/)
  } finally { fs.rmSync(runner.dir, { recursive: true, force: true }) }
})

test('dsh runner: non-zero exit, missing final, empty final and incomplete turns are failures', async () => {
  const runner = new FixtureRunner()
  try {
    const nonzero = await runner.call({ prompt: 'MODE_EXIT_NONZERO', sessionId: null, timeoutMs: 5000 })
    assert.equal(nonzero.ok, false); assert.equal(nonzero.error.code, 'runner_exit'); assert.match(nonzero.error.message, /upstream exploded/)
    const noFinal = await runner.call({ prompt: 'MODE_NO_FINAL', sessionId: null, timeoutMs: 5000 })
    assert.equal(noFinal.ok, false); assert.equal(noFinal.error.code, 'no_final')
    const empty = await runner.call({ prompt: 'MODE_EMPTY_FINAL', sessionId: null, timeoutMs: 5000 })
    assert.equal(empty.ok, false); assert.equal(empty.error.code, 'empty_final')
    const incomplete = await runner.call({ prompt: 'MODE_INCOMPLETE', sessionId: null, timeoutMs: 5000 })
    assert.equal(incomplete.ok, false); assert.equal(incomplete.error.code, 'turn_incomplete')
  } finally { fs.rmSync(runner.dir, { recursive: true, force: true }) }
})

test('dsh runner: a hung model call times out, kills the whole child tree, and resolves within the deadline', async () => {
  const runner = new FixtureRunner()
  try {
    const started = Date.now()
    const r = await runner.call({ prompt: 'MODE_TIMEOUT', sessionId: null, timeoutMs: 400 })
    const elapsed = Date.now() - started
    assert.equal(r.ok, false)
    assert.equal(r.error.code, 'timeout')
    assert.equal(r.timedOut, true)
    assert.ok(elapsed >= 380 && elapsed < 8000, `timeout should resolve promptly, took ${elapsed}ms`)
    const pidFile = path.join(runner.dir, 'grandchild.pid')
    let grandchildPid = null
    for (let i = 0; i < 20 && !grandchildPid; i += 1) { try { grandchildPid = Number(fs.readFileSync(pidFile, 'utf8')) } catch { await sleep(50) } }
    assert.ok(grandchildPid > 0, 'fixture should have spawned a grandchild')
    let alive = true
    for (let i = 0; i < 30 && alive; i += 1) { alive = isAlive(grandchildPid); if (alive) await sleep(100) }
    assert.equal(alive, false, 'taskkill /T must also terminate the model-call child processes')
  } finally { fs.rmSync(runner.dir, { recursive: true, force: true }) }
})

test('dsh runner: overlay re-enables stored account auth and selects the configured provider/model', () => {
  const text = overlayText({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' })
  assert.match(text, /provider: deepseek-account/)
  assert.match(text, /model: deepseek-flash/)
  assert.match(text, /id: credentials\n  disabled: false/)
  assert.match(text, /id: authorization\n  disabled: false/)
  assert.match(text, /id: deepseek-account\n  disabled: false/)
})
