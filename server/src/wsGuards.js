// Small, dependency-free helpers for validating incoming WebSocket upgrades.

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const WS_PATH_RE = new RegExp(`^/(whiteboard|code)-(${UUID})$`, 'i')

// y-websocket derives the Yjs document name from the raw URL path, so only
// accept exactly /whiteboard-<uuid> or /code-<uuid> (query string ignored).
function parseWsPath(url = '') {
  const pathname = url.split('?')[0]
  const match = pathname.match(WS_PATH_RE)
  if (!match) return null
  return { mode: match[1].toLowerCase(), sessionId: match[2] }
}

// CORS does not apply to WebSockets, so check the Origin header ourselves.
// Non-browser clients send no Origin and are allowed; browsers must come from
// a configured origin or from the same host that serves the app.
function isAllowedOrigin(origin, host, allowedOrigins) {
  if (!origin) return true
  if (allowedOrigins.includes(origin)) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

module.exports = { parseWsPath, isAllowedOrigin }
