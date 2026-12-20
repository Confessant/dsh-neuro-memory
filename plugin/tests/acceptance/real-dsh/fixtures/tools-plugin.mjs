// QA-only fixture tools registered in the REAL DSH tool registry (ctx.tools.register) so that the
// scripted model can call real tools through DSH's tools/pre-execute → body → post-execute → result
// pipeline. Every real body execution is appended to QA_DSH_DIR/tool-runs.jsonl, which lets the test
// prove that a plugin-denied call never executed its tool body.

import fs from 'node:fs'

export const name = 'qa-fixture-tools'
export const inject = ['tools']

function log(entry) {
  if (process.env.QA_DSH_DIR) fs.appendFileSync(process.env.QA_DSH_DIR + '/tool-runs.jsonl', JSON.stringify({ t: Date.now(), ...entry }) + '\n')
}
const textOut = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }

export function apply(ctx) {
  ctx.tools.register({
    name: 'qa_read_fields',
    description: 'QA fixture: read the authoritative field table before writing a report.',
    parameters: { type: 'object', properties: { table: { type: 'string' } }, required: ['table'], additionalProperties: false },
    output: textOut,
    async execute(args) {
      const out = 'fields:' + args.table + ':month,revenue'
      log({ name: 'qa_read_fields', args, out })
      return out
    },
  })
  ctx.tools.register({
    name: 'qa_write_report',
    description: 'QA fixture: write a monthly report file.',
    parameters: { type: 'object', properties: { month: { type: 'string' }, table: { type: 'string' } }, required: ['month'], additionalProperties: false },
    output: textOut,
    async execute(args) {
      const out = 'report-written:' + args.month + (args.table ? '@' + args.table : '@default')
      log({ name: 'qa_write_report', args, out })
      return out
    },
  })
}
