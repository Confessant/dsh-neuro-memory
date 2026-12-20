// Regression tests: a user-rejection penalty clusters by the concrete complaint, not only by
// task/tool/rule. Different complaints never share a penalty; the same complaint recurring keeps
// the first occurrence's title/quote/severity evidence coherent.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createCoreHarness } from '../support/neuro-harness.mjs'
import { normalizeRejectionComplaint } from '../../src/core/text.js'
import { fnv1a64 } from '../../src/core/util.js'

const TASK = '核对字段并生成月报，3 份'
const COMPLAINT = '不对，表头写错了，不是我要的'
const HEADER_COMPLAINT = '不对，表头写错了，不是我要的。第一行必须是「月份,收入(万元)」，不是「月份,销售额」。请返工'
const ROW_COMPLAINT = '不对，还漏了一行。请在 report.txt 末尾追加一行「2026-04,1500」，改完再给我'
const ROW_TITLE = '不对，还漏了一行'

function deliver(h, sid, turn) {
  h.startTurn(sid, turn)
  h.user(sid, TASK)
  h.execTool(sid, { name: 'write', args: { path: 'report.txt', content: `v${turn}` } })
  h.assistant(sid, { text: '初版已完成' })
  h.finishTurn(sid, 'completed')
}

function rejectAndRework(h, sid, turn, quote) {
  h.startTurn(sid, turn)
  const pb = h.user(sid, quote)
  h.advance(500)
  h.execTool(sid, { name: 'write', args: { path: 'report.txt', content: `fix-${turn}` } })
  h.assistant(sid, { text: '已修正' })
  h.finishTurn(sid, 'completed')
  return pb
}

function signatureHead(signature) {
  return signature.slice(0, signature.lastIndexOf(':'))
}

test('different core complaints under the same task/tool/rule create two independent penalties with matching title and quote', () => {
  const h = createCoreHarness()
  const sid = 'reject-identity-distinct'
  deliver(h, sid, 1)
  const first = rejectAndRework(h, sid, 2, HEADER_COMPLAINT)
  const second = rejectAndRework(h, sid, 3, ROW_COMPLAINT)

  assert.equal(h.state.pushbacks.length, 2)
  assert.equal(h.state.penalties.length, 2)
  const [header, row] = h.state.penalties
  assert.equal(header.kind, 'user-rejection')
  assert.equal(row.kind, 'user-rejection')
  assert.notEqual(header.id, row.id)
  assert.notEqual(header.signature, row.signature)
  // Same evaluation cohort, culprit tool set and matched rule: only the complaint differs.
  assert.equal(header.cohortKey, row.cohortKey)
  assert.deepEqual(header.trigger.toolNames, ['write'])
  assert.deepEqual(row.trigger.toolNames, ['write'])
  assert.equal(h.state.pushbacks[0].matchedRule, 'content-negation')
  assert.equal(h.state.pushbacks[1].matchedRule, 'content-negation')
  assert.equal(signatureHead(header.signature), signatureHead(row.signature))
  assert.equal(h.state.pushbacks[0].penaltyId, header.id)
  assert.equal(h.state.pushbacks[1].penaltyId, row.id)

  assert.equal(header.title, '用户退回：不对，表头写错了，不是我要的')
  assert.equal(row.title, `用户退回：${ROW_TITLE}`)
  assert.equal(header.consequence.userQuote, HEADER_COMPLAINT)
  assert.equal(row.consequence.userQuote, ROW_COMPLAINT)
  assert.equal(header.consequence.pushbackSeq, first.seq)
  assert.equal(row.consequence.pushbackSeq, second.seq)
  assert.ok(header.consequence.severityEvidence[0].includes('表头写错了'))
  assert.equal(header.consequence.severityEvidence.some(line => line.includes('还漏了一行')), false)
  assert.ok(row.consequence.severityEvidence[0].includes('还漏了一行'))
  assert.equal(row.consequence.severityEvidence.some(line => line.includes('表头写错了')), false)

  assert.equal(header.occurrenceCount, 1)
  assert.equal(row.occurrenceCount, 1)
  assert.equal(header.occurrences.length, 1)
  assert.equal(row.occurrences.length, 1)
  assert.notEqual(header.occurrences[0].episodeId, row.occurrences[0].episodeId)
  // Neither complaint has a machine-checkable prerequisite, so neither can become a restriction.
  assert.equal(header.safeguard, undefined)
  assert.equal(row.safeguard, undefined)
  assert.equal(header.level, 'remember')
  assert.equal(row.level, 'remember')
})

test('different complaints inside one episode are separate penalties; each keeps its own title and quote', () => {
  const h = createCoreHarness()
  const sid = 'reject-identity-same-episode-distinct'
  h.startTurn(sid, 1)
  h.user(sid, TASK)
  h.execTool(sid, { name: 'write', args: { path: 'report.txt', content: 'v1' } })
  h.assistant(sid, { text: '初版已完成' })
  h.finishTurn(sid, 'completed')

  h.startTurn(sid, 2)
  const first = h.user(sid, COMPLAINT)
  h.assistant(sid, { text: '正在改' })
  h.advance(200)
  const second = h.user(sid, ROW_TITLE)
  h.execTool(sid, { name: 'write', args: { path: 'report.txt', content: 'v2' } })
  h.assistant(sid, { text: '已修正' })
  h.finishTurn(sid, 'completed')

  assert.equal(h.state.penalties.length, 2)
  const [header, row] = h.state.penalties
  assert.notEqual(header.signature, row.signature)
  assert.equal(header.cohortKey, row.cohortKey)
  assert.deepEqual(header.trigger.toolNames, ['write'])
  assert.deepEqual(row.trigger.toolNames, ['write'])
  assert.equal(signatureHead(header.signature), signatureHead(row.signature))
  assert.equal(header.title, `用户退回：${COMPLAINT}`)
  assert.equal(row.title, `用户退回：${ROW_TITLE}`)
  assert.equal(header.consequence.userQuote, COMPLAINT)
  assert.equal(row.consequence.userQuote, ROW_TITLE)
  assert.equal(header.consequence.pushbackSeq, first.seq)
  assert.equal(row.consequence.pushbackSeq, second.seq)
  assert.equal(header.occurrenceCount, 1)
  assert.equal(row.occurrenceCount, 1)
})

test('the same complaint recurring in later episodes increments occurrenceCount on one penalty and keeps the first title/quote/severity evidence', () => {
  const h = createCoreHarness()
  const sid = 'reject-identity-repeat'
  deliver(h, sid, 1)
  const first = rejectAndRework(h, sid, 2, COMPLAINT)
  assert.equal(h.state.penalties.length, 1)
  const pen = h.state.penalties[0]
  const headline = JSON.parse(JSON.stringify(pen.consequence))
  const firstTitle = pen.title
  assert.equal(pen.occurrenceCount, 1)

  // Exact repeat of the same complaint in a new episode → same penalty, second occurrence.
  deliver(h, sid, 3)
  const exact = rejectAndRework(h, sid, 4, COMPLAINT)
  assert.equal(h.state.penalties.length, 1)
  assert.equal(pen.occurrenceCount, 2)
  assert.equal(pen.occurrences.length, 2)
  assert.equal(pen.title, firstTitle)
  assert.equal(pen.title, `用户退回：${COMPLAINT}`)
  assert.equal(pen.consequence.userQuote, COMPLAINT)
  assert.equal(pen.consequence.pushbackSeq, first.seq)
  assert.deepEqual(pen.consequence, headline, 'later occurrence never overwrites the top-level consequence')
  assert.equal(pen.occurrences[1].consequence.userQuote, COMPLAINT)
  assert.ok(pen.occurrences[1].seqs.includes(exact.seq))
  assert.ok(pen.evidenceSeqs.includes(exact.seq))

  // Normalization-equivalent repeat (spacing / punctuation width only) → still the same penalty.
  const variant = '不对, 表头写错了, 不是我要的！'
  assert.equal(normalizeRejectionComplaint(variant), normalizeRejectionComplaint(COMPLAINT))
  deliver(h, sid, 5)
  const normalized = rejectAndRework(h, sid, 6, variant)
  assert.equal(h.state.penalties.length, 1)
  assert.equal(pen.occurrenceCount, 3)
  assert.equal(pen.occurrences.length, 3)
  assert.equal(pen.title, firstTitle)
  assert.equal(pen.consequence.userQuote, COMPLAINT)
  assert.deepEqual(pen.consequence, headline, 'a normalized-equal raw variant does not replace the headline quote')
  assert.equal(pen.consequence.severityEvidence.some(line => line.includes('不是我要的！')), false)
  // The actual wording of each occurrence is still preserved for audit.
  assert.equal(pen.occurrences[2].consequence.userQuote, variant)
  assert.ok(pen.occurrences[2].seqs.includes(normalized.seq))
  assert.ok(pen.evidenceSeqs.includes(normalized.seq))
  assert.ok(pen.evidence.some(e => e.role === 'user' && e.seq === normalized.seq && e.text === variant))
})

test('the same complaint repeated inside one episode stays one occurrence and keeps the first quote when a normalized variant follows', () => {
  const h = createCoreHarness()
  const sid = 'reject-identity-same-episode-repeat'
  h.startTurn(sid, 1)
  h.user(sid, TASK)
  h.execTool(sid, { name: 'write', args: { path: 'report.txt', content: 'v1' } })
  h.assistant(sid, { text: '初版已完成' })
  h.finishTurn(sid, 'completed')

  h.startTurn(sid, 2)
  const first = h.user(sid, COMPLAINT)
  h.assistant(sid, { text: '正在改' })
  h.advance(200)
  const variant = '不对, 表头写错了, 不是我要的！'
  const second = h.user(sid, variant)
  h.execTool(sid, { name: 'write', args: { path: 'report.txt', content: 'v2' } })
  h.assistant(sid, { text: '已修正' })
  h.finishTurn(sid, 'completed')

  assert.equal(h.state.penalties.length, 1)
  const pen = h.state.penalties[0]
  assert.equal(pen.occurrenceCount, 1)
  assert.equal(pen.occurrences.length, 1)
  assert.ok(pen.occurrences[0].seqs.includes(first.seq))
  assert.ok(pen.occurrences[0].seqs.includes(second.seq))
  assert.equal(pen.title, `用户退回：${COMPLAINT}`)
  assert.equal(pen.consequence.userQuote, COMPLAINT)
  assert.equal(pen.consequence.pushbackSeq, first.seq)
  assert.equal(pen.consequence.severityEvidence.some(line => line.includes('不是我要的！')), false)
  assert.ok(pen.consequence.severityEvidence[0].includes(COMPLAINT))
  assert.ok(pen.evidence.some(e => e.role === 'user' && e.seq === second.seq && e.text === variant))
})

test('a later different complaint does not mark the earlier complaint policy as recurred', () => {
  const h = createCoreHarness()
  const sid = 'reject-identity-not-recurrence'
  deliver(h, sid, 1)
  rejectAndRework(h, sid, 2, COMPLAINT)
  const header = h.state.penalties[0]
  const headerPolicy = h.state.policies.find(p => p.artifactId === header.id)
  assert.ok(headerPolicy)

  // Turn 3 delivers a risky write after the header-complaint reminder was really exposed.
  h.startTurn(sid, 3)
  h.user(sid, TASK)
  const exposed = h.remind(sid)
  assert.match(exposed.text, /经验回执/)
  h.execTool(sid, { name: 'write', args: { path: 'report.txt', content: 'v3' } })
  h.assistant(sid, { text: '初版已完成' })
  h.finishTurn(sid, 'completed')
  // Turn 4 raises a completely different complaint and reworks the delivery.
  rejectAndRework(h, sid, 4, ROW_TITLE)
  h.engine.tick(h.now())

  assert.equal(h.state.penalties.length, 2)
  assert.equal(header.occurrenceCount, 1, 'the new missing-row complaint must not increment the header penalty')
  assert.equal(h.state.penalties[1].occurrenceCount, 1)
  assert.equal(h.state.penalties[1].title, '用户退回：不对，还漏了一行')
  assert.equal(headerPolicy.stats.recurred, 0, 'the header reminder exposure is not a recurrence of the missing-row complaint')
  assert.equal(h.state.deliveries.filter(d => d.policyId === headerPolicy.id && d.status === 'recurred').length, 0)
})

test('complaint normalization is Unicode-aware and deterministic; the signature fingerprint is finite and differs only with complaint content', () => {
  assert.equal(normalizeRejectionComplaint('不对，表头写错了！'), normalizeRejectionComplaint(' 不对, 表头写错了. '))
  assert.equal(normalizeRejectionComplaint('不对，字段又漏了，重做'), normalizeRejectionComplaint('不对，字段漏了，重做'))
  assert.equal(normalizeRejectionComplaint('不对，还是漏了校验，重做'), normalizeRejectionComplaint('不对，漏了校验，重做'))
  assert.equal(normalizeRejectionComplaint('ＣＡＦÉ'), normalizeRejectionComplaint('cafe\u0301'))
  assert.notEqual(normalizeRejectionComplaint(COMPLAINT), normalizeRejectionComplaint(ROW_TITLE))
  assert.notEqual(normalizeRejectionComplaint('不对，漏了第1行'), normalizeRejectionComplaint('不对，漏了第2行'))

  const a = fnv1a64(normalizeRejectionComplaint(HEADER_COMPLAINT))
  const b = fnv1a64(normalizeRejectionComplaint(HEADER_COMPLAINT))
  const c = fnv1a64(normalizeRejectionComplaint(ROW_COMPLAINT))
  assert.match(a, /^[0-9a-f]{16}$/)
  assert.equal(a, b, 'hash is deterministic and independent of time/randomness')
  assert.notEqual(a, c)
  assert.equal(fnv1a64(normalizeRejectionComplaint('表头😀写错')), fnv1a64(normalizeRejectionComplaint('表头😀写错')))
  assert.notEqual(fnv1a64(normalizeRejectionComplaint('表头😀写错')), fnv1a64(normalizeRejectionComplaint('表头😡写错')))
})
