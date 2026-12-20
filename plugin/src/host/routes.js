// Read-only HTTP handlers for the console. Mounted with ctx.webServer.register(auth:'required').
// Only GET/HEAD are accepted; non-owner peers are rejected; no write route exists anywhere.

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function writeJson(res, status, payload, method = 'GET', extra = {}) {
  const body = JSON.stringify(payload)
  const headers = { ...JSON_HEADERS, ...extra }
  try {
    if (typeof res.writeHead === 'function') {
      res.writeHead(status, headers)
    } else {
      res.statusCode = status
      for (const [k, v] of Object.entries(headers)) res.setHeader?.(k, v)
    }
  } catch { /* headers best effort on fake responses */ }
  try {
    if (method === 'HEAD') res.end()
    else res.end(body)
  } catch { /* response may already be closed */ }
}

function requestUrl(req) {
  try {
    if (req?.url && typeof req.url === 'object' && typeof req.url.searchParams?.get === 'function') return req.url
    return new URL(String(req?.url ?? '/'), 'http://localhost')
  } catch {
    return new URL('http://localhost/')
  }
}

function rejectMethod(res, req) {
  writeJson(res, 405, { error: 'method not allowed', code: 'METHOD_NOT_ALLOWED' }, req?.method === 'HEAD' ? 'HEAD' : 'GET', { allow: 'GET, HEAD', Allow: 'GET, HEAD' })
}

function checkOwner(res, req, peer) {
  const principal = peer?.principal
  if (!principal || !principal.kind) {
    writeJson(res, 401, { error: 'authentication required', code: 'UNAUTHORIZED' }, req?.method)
    return false
  }
  if (principal.kind !== 'owner') {
    writeJson(res, 403, { error: 'owner only', code: 'FORBIDDEN' }, req?.method)
    return false
  }
  return true
}

/**
 * @param runtime object with getConsoleSnapshot(): Promise<object> and getEvidence(id): Promise<object|null>
 */
export function createRouteHandlers(runtime) {
  async function consoleHandler(req, res, peer) {
    const method = String(req?.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return rejectMethod(res, req)
    if (!checkOwner(res, req, peer)) return
    let snapshot
    try {
      snapshot = await runtime.getConsoleSnapshot()
    } catch (error) {
      runtime.recordRouteError?.('console', error)
      return writeJson(res, 500, { error: 'internal error', code: 'INTERNAL_ERROR' }, method)
    }
    writeJson(res, 200, snapshot, method)
  }

  async function evidenceHandler(req, res, peer) {
    const method = String(req?.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return rejectMethod(res, req)
    if (!checkOwner(res, req, peer)) return
    const url = requestUrl(req)
    const id = url.searchParams.get('id')
    if (!id) return writeJson(res, 400, { error: 'missing id', code: 'MISSING_ID' }, method)
    let document
    try {
      document = await runtime.getEvidence(id)
    } catch (error) {
      runtime.recordRouteError?.('evidence', error)
      return writeJson(res, 500, { error: 'internal error', code: 'INTERNAL_ERROR' }, method)
    }
    if (!document) return writeJson(res, 404, { error: 'conversation not found', code: 'NOT_FOUND' }, method)
    writeJson(res, 200, document, method)
  }

  return { console: consoleHandler, evidence: evidenceHandler }
}

export const ROUTES = [
  { name: 'console', kind: 'exact', path: '/api/neuro-memory/console' },
  { name: 'evidence', kind: 'exact', path: '/api/neuro-memory/evidence' },
]

export { writeJson }
