// Test-only stand-in for the DSH headless process. It speaks the same NDJSON event contract
// so DshModelRunner's parsing/timeout/session-loss paths can be tested without a real model.
import fs from 'node:fs'
import { spawn } from 'node:child_process'

let input = ''
process.stdin.on('data', chunk => { input += String(chunk) })
process.stdin.on('end', () => {
  const idx = process.argv.indexOf('--session-id')
  const sidArg = idx >= 0 ? process.argv[idx + 1] : null
  const emit = obj => process.stdout.write(JSON.stringify(obj) + '\n')
  if (input.includes('MODE_TIMEOUT')) {
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
    if (process.env.FAKE_CHILD_PIDFILE) fs.writeFileSync(process.env.FAKE_CHILD_PIDFILE, String(grandchild.pid))
    setTimeout(() => {}, 60000)
    return
  }
  if (input.includes('MODE_SESSION_MISSING')) {
    emit({ type: 'error', message: 'session "session-old" does not exist; omit --session-id to start a new Session' })
    process.stderr.write('dsh: session "session-old" does not exist; omit --session-id to start a new Session\n')
    process.exit(1)
  }
  if (input.includes('MODE_EXIT_NONZERO')) {
    emit({ type: 'status', phase: 'turn_start' })
    process.stderr.write('dsh: upstream exploded\n')
    process.exit(1)
  }
  if (input.includes('MODE_NO_FINAL')) {
    emit({ type: 'status', phase: 'turn_start' })
    process.exit(0)
  }
  if (input.includes('MODE_EMPTY_FINAL')) {
    emit({ type: 'final', sessionId: sidArg || 'session-new-fixture', reason: { kind: 'completed' }, text: '   ' })
    process.exit(0)
  }
  if (input.includes('MODE_INCOMPLETE')) {
    emit({ type: 'final', sessionId: sidArg || 'session-new-fixture', reason: { kind: 'error', message: 'quota' }, text: 'partial' })
    process.exit(0)
  }
  const sid = sidArg || 'session-new-fixture'
  emit({ type: 'session', sessionId: sid })
  emit({ type: 'status', phase: 'step_start', turn: 1, step: 1 })
  emit({ type: 'thinking', text: 'fixture reasoning' })
  emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 18 } })
  emit({ type: 'text', text: '{"summary":"fixture ok","risks":[],"suggestions":[],"playbookUpdate":null}' })
  emit({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: '{"summary":"fixture ok","risks":[],"suggestions":[],"playbookUpdate":null}' })
  process.exit(0)
})
