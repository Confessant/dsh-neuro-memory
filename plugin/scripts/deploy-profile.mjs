#!/usr/bin/env node
// Deploy the workspace plugin (single source of truth) to the active profile's REAL directory copy.
// Usage (from the plugin root):
//   node scripts/deploy-profile.mjs                 # sync to %DSH_PROFILE_DIR%/created-plugins/<id>
//   node scripts/deploy-profile.mjs --check         # verify only, exit 1 on any difference/stale build
//   node scripts/deploy-profile.mjs --target <dir>  # explicit deployment copy (must not be the source)
// The profile copy is a plain directory (the profile links to it with link:), not a symlink to the
// workspace, so copying is required. This script only writes files; reload the plugin afterwards
// with plugin_manager set_plugin({ target: <entry>, enabled: true }).

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXPECTED_NAME = '@dsh-local/view-917599bf-ffa3-4485-9395-e8f3551ff7b7'
const MANAGED_FILES = ['index.js', 'client.js', 'package.json', 'cordis.patch.yml', 'icon.svg', 'README.md']
const MANAGED_DIRS = ['src', 'locale', 'scripts', 'tests']
const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

function fail(message) {
  console.error(`deploy-profile: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const out = { check: false, target: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check' || arg === '--dry-run') out.check = true
    else if (arg === '--target') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) fail('--target requires a directory')
      out.target = value
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/deploy-profile.mjs [--check] [--target <profile-plugin-copy>]')
      process.exit(0)
    } else fail(`unknown argument: ${arg}`)
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
if (pkg.name !== EXPECTED_NAME) fail(`unexpected package name in ${ROOT}: ${pkg.name}`)

function resolveTarget() {
  let target
  if (args.target) target = path.resolve(args.target)
  else if (process.env.DSH_PROFILE_DIR) target = path.join(path.resolve(process.env.DSH_PROFILE_DIR), 'created-plugins', path.basename(ROOT))
  else fail('no target: pass --target <dir> or set DSH_PROFILE_DIR to the active profile directory')
  if (target === ROOT) fail('refusing to deploy onto the source directory itself')
  const rel = path.relative(ROOT, target)
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) fail('refusing to deploy into a subdirectory of the source')
  const relBack = path.relative(target, ROOT)
  if (relBack && !relBack.startsWith('..') && !path.isAbsolute(relBack)) fail('refusing to deploy onto an ancestor of the source')
  return target
}

const TARGET = resolveTarget()

/** Relative POSIX paths of every file the workspace copy owns under the managed set. */
function listManaged(rootDir) {
  const result = []
  for (const file of MANAGED_FILES) {
    const abs = path.join(rootDir, file)
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) result.push(file)
  }
  const walk = (relDir) => {
    const absDir = path.join(rootDir, relDir)
    if (!fs.existsSync(absDir)) return
    const stat = fs.statSync(absDir)
    if (!stat.isDirectory()) { result.push(relDir); return }
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (IGNORED_NAMES.has(entry.name) || entry.name.endsWith('.tmp')) continue
      const rel = `${relDir}/${entry.name}`
      if (entry.isSymbolicLink()) fail(`refusing to follow symlink inside the plugin: ${rel}`)
      if (entry.isDirectory()) walk(rel)
      else if (entry.isFile()) result.push(rel)
    }
  }
  for (const dir of MANAGED_DIRS) walk(dir)
  return result.sort()
}

function sha256(abs) {
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
}

function checkBuild() {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs'), '--check'], { cwd: ROOT, encoding: 'utf8' })
  if (r.status !== 0) {
    process.stderr.write(r.stdout || '')
    process.stderr.write(r.stderr || '')
    fail('generated artifacts (index.js/client.js) are stale: run npm run build first')
  }
}

function diff() {
  const source = listManaged(ROOT)
  const target = fs.existsSync(TARGET) ? listManaged(TARGET) : []
  const targetSet = new Set(target)
  const sourceSet = new Set(source)
  const missing = source.filter(rel => !targetSet.has(rel))
  const extra = target.filter(rel => !sourceSet.has(rel))
  const different = source.filter(rel => targetSet.has(rel) && sha256(path.join(ROOT, rel)) !== sha256(path.join(TARGET, rel)))
  return { source, missing, extra, different }
}

if (fs.existsSync(TARGET) && fs.lstatSync(TARGET).isSymbolicLink()) fail(`target is a symlink, not a real profile copy: ${TARGET}`)
if (args.check && !fs.existsSync(TARGET)) fail(`target does not exist: ${TARGET}`)

checkBuild()

if (args.check) {
  const { source, missing, extra, different } = diff()
  if (missing.length || extra.length || different.length) {
    if (missing.length) console.error(`missing in profile (${missing.length}): ${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ' …' : ''}`)
    if (extra.length) console.error(`stale in profile (${extra.length}): ${extra.slice(0, 12).join(', ')}${extra.length > 12 ? ' …' : ''}`)
    if (different.length) console.error(`different (${different.length}): ${different.slice(0, 12).join(', ')}${different.length > 12 ? ' …' : ''}`)
    fail(`profile copy is out of sync with ${ROOT}`)
  }
  console.log(`Profile copy is in sync: ${source.length} files, SHA-256 identical.`)
  console.log(`source: ${ROOT}`)
  console.log(`target: ${TARGET}`)
  process.exit(0)
}

fs.mkdirSync(TARGET, { recursive: true })
const before = diff()
// Remove files that the workspace no longer owns inside the managed set (never touches the profile's own files).
for (const rel of before.extra) {
  const abs = path.join(TARGET, rel)
  const resolved = path.resolve(abs)
  if (!resolved.startsWith(path.resolve(TARGET) + path.sep)) fail(`refusing to remove path outside target: ${rel}`)
  fs.rmSync(resolved, { force: true })
}
let copied = 0
for (const rel of before.source) {
  const from = path.join(ROOT, rel)
  const to = path.join(TARGET, rel)
  fs.mkdirSync(path.dirname(to), { recursive: true })
  const tmp = `${to}.deploy-${process.pid}.tmp`
  fs.copyFileSync(from, tmp)
  fs.renameSync(tmp, to)
  copied += 1
}
// Drop directories that became empty after stale-file removal (only inside target managed dirs).
const pruneEmpty = (absDir) => {
  if (!fs.existsSync(absDir)) return
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmpty(path.join(absDir, entry.name))
  }
  try { if (fs.readdirSync(absDir).length === 0) fs.rmdirSync(absDir) } catch { /* not empty */ }
}
for (const dir of MANAGED_DIRS) pruneEmpty(path.join(TARGET, dir))

const after = diff()
if (after.missing.length || after.extra.length || after.different.length) {
  fail(`post-copy verification failed: missing=${after.missing.length} extra=${after.extra.length} different=${after.different.length}`)
}
console.log(`Deployed ${copied} files to the profile copy; SHA-256 verified for all ${after.source.length} files.`)
console.log(`source: ${ROOT}`)
console.log(`target: ${TARGET}`)
console.log('Next: reload the plugin with plugin_manager set_plugin({ target: <this plugin entry>, enabled: true }) and verify the real desktop panel.')
