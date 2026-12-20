import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PlaybookStore, SEED_PLAYBOOK, PlaybookError, validatePlaybook } from '../src/playbook.mjs'
import { sha256 } from '../src/util.mjs'
import { validPlaybook } from './helpers/world.mjs'

function store() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-agent-playbook-'))
  let t = 1_800_000_000_000
  const s = new PlaybookStore({ dir, now: () => (t += 1000) })
  return { s, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

test('playbook: seeded v0001 is hash-verified and every rewrite is an immutable new snapshot', () => {
  const { s, dir, cleanup } = store()
  try {
    const active = s.init()
    assert.equal(active.pointer.version, 'v0001')
    assert.equal(active.meta.sha256, sha256(SEED_PLAYBOOK))
    assert.equal(fs.readFileSync(path.join(dir, 'versions', 'v0001.md'), 'utf8'), SEED_PLAYBOOK)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'active.json'), 'utf8')).version, 'v0001')

    const v2text = validPlaybook('常驻 Agent 工作手册（v2）')
    const r2 = s.apply({ content: v2text, reason: '补充前置条件复核', source: 'model' })
    assert.equal(r2.meta.version, 'v0002')
    assert.equal(r2.previousVersion, 'v0001')
    assert.equal(r2.meta.parentVersion, 'v0001')
    assert.equal(s.getActive().pointer.version, 'v0002')
    assert.equal(s.getActive().meta.sha256, sha256(v2text.trim() + '\n'))
    assert.equal(s.getVersion('v0001').content, SEED_PLAYBOOK, 'old snapshot remains intact')

    const v3text = validPlaybook('常驻 Agent 工作手册（v3）')
    const r3 = s.apply({ content: v3text, reason: '再增加一条观测规则', source: 'model' })
    assert.equal(r3.meta.version, 'v0003')
    assert.equal(s.getVersion('v0002').content, v2text.trim() + '\n', 'v0002 is never overwritten')

    // Roll back by switching the pointer; no snapshots are deleted or rewritten.
    const rb = s.rollbackTo('v0002', { reason: 'test rollback', source: 'manual' })
    assert.equal(rb.pointer.version, 'v0002')
    assert.equal(s.getActive().pointer.version, 'v0002')
    assert.equal(s.getActive().meta.sha256, sha256(v2text.trim() + '\n'))
    assert.ok(fs.existsSync(path.join(dir, 'versions', 'v0003.md')))
  } finally { cleanup() }
})

test('playbook: invalid content is rejected with reasons and never becomes active', () => {
  const { s, cleanup } = store()
  try {
    s.init()
    const cases = [
      ['too short', ['too_short']],
      ['no title and tiny', ['too_short', 'missing_markdown_title', 'need_at_least_two_sections']],
      [validPlaybook() + '\n```js\nconsole.log(1)\n```', ['code_fences_not_allowed']],
      [validPlaybook() + '\n<script>alert(1)</script>', ['html_not_allowed']],
      [validPlaybook() + '\u0000bad', ['control_characters']],
      [validPlaybook() + '\n' + 'x'.repeat(7000), ['too_long']],
    ]
    for (const [content, expected] of cases) {
      const reasons = validatePlaybook(content)
      for (const r of expected) assert.ok(reasons.includes(r), `expected ${r} got ${reasons.join(',')}`)
      assert.throws(() => s.apply({ content, reason: 'bad proposal' }), (error) => error instanceof PlaybookError && error.code === 'invalid_playbook')
    }
    assert.equal(s.getActive().pointer.version, 'v0001')
    assert.deepEqual(s.listVersionNumbers(), [1], 'rejected rewrites must not create versions')
  } finally { cleanup() }
})

test('playbook: tampering with an active snapshot or active.json is detected; fallback never moves forward', () => {
  const { s, dir, cleanup } = store()
  try {
    s.init()
    const r2 = s.apply({ content: validPlaybook('v2'), reason: 'second', source: 'model' })
    const r3 = s.apply({ content: validPlaybook('v3'), reason: 'third', source: 'model' })
    assert.equal(r2.meta.version, 'v0002'); assert.equal(r3.meta.version, 'v0003')
    s.rollbackTo('v0002', { reason: 'rolled back to v2', source: 'evaluation' })

    // Tamper with the content of the active version on disk.
    fs.appendFileSync(path.join(dir, 'versions', 'v0002.md'), '\n手动注入的违规内容\n')
    assert.throws(() => s.getActive(), error => error instanceof PlaybookError && error.code === 'version_hash_mismatch')
    const fb = s.findValidFallback('v0002')
    assert.equal(fb.meta.version, 'v0001', 'must fall back to an older good snapshot, not forward to abandoned v0003')
    s.rollbackTo(fb.meta.version, { reason: 'integrity recovery', source: 'integrity-recovery' })
    assert.equal(s.getActive().pointer.version, 'v0001')

    // Corrupt the pointer itself: active.json unreadable, but snapshots are still there.
    s.apply({ content: validPlaybook('v4'), reason: 'fourth', source: 'model' })
    const v4 = s.getActive().pointer.version
    fs.writeFileSync(path.join(dir, 'active.json'), '{broken', 'utf8')
    assert.throws(() => s.getActive(), error => error instanceof PlaybookError && error.code === 'active_pointer_unreadable')
    const fb2 = s.findValidFallback(v4)
    assert.ok(fb2, 'a valid fallback should exist after pointer corruption')
    s.rollbackTo(fb2.meta.version, { reason: 'pointer corruption', source: 'integrity-recovery' })
    assert.equal(s.getActive().pointer.version, v4)
  } finally { cleanup() }
})
