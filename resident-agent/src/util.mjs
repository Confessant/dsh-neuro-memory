// Small dependency-free filesystem/time helpers shared by the resident agent.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

// Atomic replace with a short retry loop for transient Windows sharing violations.
export function atomicWrite(file, data, { encoding = 'utf8' } = {}) {
  ensureDir(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), encoding)
  let fd
  try {
    fd = fs.openSync(tmp, 'w')
    fs.writeFileSync(fd, buf)
    try { fs.fsyncSync(fd) } catch { /* best effort */ }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  for (let i = 0; i < 10; i += 1) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch (error) {
      if (i === 9) {
        try { fs.unlinkSync(tmp) } catch { /* ignore */ }
        throw error
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1))
    }
  }
}

export function atomicWriteJson(file, obj) {
  atomicWrite(file, `${JSON.stringify(obj, null, 2)}\n`)
}

export function readJsonSafe(file) {
  try {
    return { ok: true, value: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch (error) {
    return { ok: false, error, missing: error?.code === 'ENOENT' }
  }
}

export function appendJsonl(file, obj) {
  ensureDir(path.dirname(file))
  fs.appendFileSync(file, `${JSON.stringify(obj)}\n`, 'utf8')
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function iso(ts = Date.now()) {
  return new Date(ts).toISOString()
}

export function truncate(value, max) {
  const s = String(value ?? '')
  if (s.length <= max) return s
  if (max <= 1) return s.slice(0, Math.max(0, max))
  return `${s.slice(0, max - 1)}…`
}

export function hashObject(obj) {
  return sha256(JSON.stringify(obj)).slice(0, 16)
}

export function shortHash(value, len = 16) {
  return sha256(String(value)).slice(0, len)
}

export function readFileTailLines(file, maxBytes = 256 * 1024) {
  // Returns complete lines from the tail of a file; used only for tiny summaries.
  const st = fs.statSync(file)
  const start = Math.max(0, st.size - maxBytes)
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(st.size - start)
    fs.readSync(fd, buf, 0, buf.length, start)
    const text = buf.toString('utf8')
    const lines = text.split('\n')
    if (start > 0) lines.shift()
    return lines.filter(l => l.trim())
  } finally {
    fs.closeSync(fd)
  }
}
