// QA-only scripted model adapter. Loaded into the REAL DSH 0.3.0-rc.4 host (headless profile) so that
// AgentLoop, session events, tools/pre|post-execute, tools/result, systemPrompt.context and the tool
// registry are all genuine DSH code paths. The "model" is deterministic: it reads the next step from
// QA_DSH_DIR/plan.json and streams real DSH StreamChunk objects through ctx.llm.registerAdapter().
// This file is never loaded by production; it only exists under tests/acceptance/.

import fs from 'node:fs'
import path from 'node:path'

export const name = 'qa-scripted-adapter'
export const inject = ['llm']

const DIR = process.env.QA_DSH_DIR || ''
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value), 'utf8')
}
function logLine(entry) {
  if (!DIR) return
  fs.appendFileSync(path.join(DIR, 'adapter-log.jsonl'), JSON.stringify(entry) + '\n')
}

function blocksFor(step, seq) {
  const out = []
  let index = 0
  if (step.text) {
    out.push({ type: 'block-start', index, blockType: 'text' }, { type: 'text-delta', index, text: step.text }, { type: 'block-end', index, block: { type: 'text', text: step.text } })
    index += 1
  }
  for (const [i, tc] of (step.toolCalls || []).entries()) {
    const id = tc.id || `qa_call_${seq}_${i}`
    const args = JSON.stringify(tc.arguments ?? {})
    out.push({ type: 'block-start', index, blockType: 'tool-call' }, { type: 'tool-call-delta', index, id, name: tc.name, argumentsDelta: args }, { type: 'block-end', index, block: { type: 'tool-call', id, name: tc.name, arguments: args } })
    index += 1
  }
  out.push({ type: 'usage', usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 } })
  out.push({ type: 'finish', reason: { kind: (step.toolCalls || []).length > 0 ? 'tool-calls' : 'stop' } })
  return out
}

const adapter = {
  providerInfo(provider) { return { id: provider, name: 'QA Scripted Model' } },
  providerRetryPolicy() { return undefined },
  async listModels() { return [{ id: 'qa-model', name: 'QA Scripted Model' }] },
  async resolveModel(provider, model) { return { provider, id: model, name: model } },
  async prepareCall(provider, model, signal) {
    return { model: await this.resolveModel(provider, model, signal), stream: options => this.stream(options) }
  },
  async *stream(options) {
    logLine({
      t: Date.now(), purpose: options.purpose ?? null, model: options.model,
      toolNames: (options.tools || []).map(t => t.name),
      messages: options.messages.map(m => ({
        role: m.role, source: m.source?.kind ?? null, toolCallId: m.toolCallId ?? null, isError: m.isError ?? null,
        text: (m.content ?? []).map(b => b.type === 'text' ? b.text : '[' + b.type + (b.name ? ':' + b.name : '') + ']').join(''),
      })),
    })
    if (options.purpose) {
      // Auxiliary calls (e.g. session-title generation) do not consume the scenario plan.
      const text = 'QA auxiliary response'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const statePath = path.join(DIR, 'adapter-state.json')
    const state = readJson(statePath, { seq: 0 })
    const plan = readJson(path.join(DIR, 'plan.json'), [])
    const step = plan[state.seq] ?? { text: 'QA plan exhausted' }
    const seq = state.seq
    state.seq += 1
    writeJson(statePath, state)
    logLine({ t: Date.now(), picked: seq, step })
    if (step.delayMs) await sleep(step.delayMs)
    for (const chunk of blocksFor(step, seq)) yield chunk
  },
}

export function apply(ctx) {
  ctx.llm.registerAdapter(['qa-scripted'], adapter)
}
