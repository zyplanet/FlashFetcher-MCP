// lib/ws.js — WebSocket client for /rpc/events.
//
// Transport rules:
//   * token is sent ONLY in the subprotocol handshake: new WebSocket(url,
//     ['bearer.' + token]). The URL carries at most `?last_event_id=<epoch>-<seq>`.
//   * Every connect/reconnect first probes: GET /healthz (public) then ONE
//     POST /rpc/query/query:listTasks with Bearer. 401 → `unauthorized`, and NO
//     WebSocket is opened (bad tokens must not burn LOGIN_MAX on handshakes).
//   * `unauthorized` stops all automatic retries; only retry() (user retries /
//     saves new options) restarts the probe.
//   * Backoff 1s → 2s → 4s → 8s (±20% jitter), reset after 30s stable.

export const LOGGED_CHANNELS = Object.freeze([
  'event:taskEvent',
  'event:probeEvent',
  'event:routeEvent',
])
export const BACKOFF_STEPS_MS = Object.freeze([1000, 2000, 4000, 8000])
export const STABLE_RESET_MS = 30000
export const WS_PATH = '/rpc/events'

function defaultWebSocket() {
  if (typeof WebSocket === 'function') return WebSocket
  return null
}

function isLogged(channel) {
  return LOGGED_CHANNELS.indexOf(channel) !== -1
}

export function createWsClient(options) {
  const opts = options || {}
  const getToken =
    typeof opts.getToken === 'function' ? opts.getToken : () => ''
  const getLastEventId =
    typeof opts.getLastEventId === 'function' ? opts.getLastEventId : () => null
  const onFrame = typeof opts.onFrame === 'function' ? opts.onFrame : () => {}
  const onId = typeof opts.onId === 'function' ? opts.onId : () => {}
  const onResync =
    typeof opts.onResync === 'function' ? opts.onResync : () => {}
  const onState = typeof opts.onState === 'function' ? opts.onState : () => {}
  const fetchImpl =
    opts.fetchImpl ||
    (typeof fetch === 'function' ? (...a) => fetch(...a) : null)
  const WebSocketImpl = opts.WebSocketImpl || defaultWebSocket()
  const baseUrl =
    typeof opts.baseUrl === 'function'
      ? opts.baseUrl
      : () => 'http://127.0.0.1:8080'
  const wsBaseUrl =
    typeof opts.wsBaseUrl === 'function'
      ? opts.wsBaseUrl
      : () => String(baseUrl()).replace(/^http/, 'ws')
  const random = typeof opts.random === 'function' ? opts.random : Math.random

  let ws = null
  let stopped = false
  let attempt = 0
  let reconnectTimer = null
  let stableTimer = null
  let probing = false
  let state = 'idle'

  function setState(next) {
    state = next
    try {
      onState(next, { attempt })
    } catch (_) {}
  }

  function clearTimers() {
    if (reconnectTimer != null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (stableTimer != null) {
      clearTimeout(stableTimer)
      stableTimer = null
    }
  }

  function teardownSocket() {
    const sock = ws
    ws = null
    if (!sock) return
    try {
      sock.onopen = null
      sock.onmessage = null
      sock.onclose = null
      sock.onerror = null
    } catch (_) {}
    try {
      sock.close()
    } catch (_) {}
  }

  function backoffDelay(step) {
    const base = BACKOFF_STEPS_MS[Math.min(step, BACKOFF_STEPS_MS.length - 1)]
    const jitter = 1 + (random() * 0.4 - 0.2)
    return Math.round(base * jitter)
  }

  function scheduleReconnect() {
    if (stopped || state === 'unauthorized') return
    clearTimers()
    const delay = backoffDelay(attempt)
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
  }

  function buildUrl() {
    const cursor = getLastEventId()
    const base = String(wsBaseUrl()) + WS_PATH
    if (typeof cursor === 'string' && cursor) {
      return base + '?last_event_id=' + encodeURIComponent(cursor)
    }
    return base
  }

  function parseFrame(raw) {
    let msg
    try {
      msg = JSON.parse(String(raw))
    } catch (_) {
      return null
    }
    if (!msg || typeof msg !== 'object') return null
    if (msg.type === 'heartbeat') return null
    if (typeof msg.channel !== 'string') return null
    return msg
  }

  function openSocket() {
    if (!WebSocketImpl) {
      setState('unauthorized')
      return
    }
    const token = String(getToken() || '')
    if (!token) {
      setState('unauthorized')
      return
    }
    let sock
    try {
      sock = new WebSocketImpl(buildUrl(), ['bearer.' + token])
    } catch (_) {
      setState('reconnecting')
      scheduleReconnect()
      return
    }
    ws = sock
    sock.onopen = () => {
      if (stopped) return
      setState('open')
      if (stableTimer != null) clearTimeout(stableTimer)
      stableTimer = setTimeout(() => {
        stableTimer = null
        attempt = 0
      }, STABLE_RESET_MS)
    }
    sock.onmessage = (event) => {
      if (stopped) return
      const msg = parseFrame(
        event && event.data !== undefined ? event.data : event
      )
      if (!msg) return
      if (msg.channel === 'event:resync') {
        const data =
          Array.isArray(msg.args) && msg.args.length > 0 ? msg.args[0] : {}
        try {
          onResync(data || {})
        } catch (_) {}
        return
      }
      if (isLogged(msg.channel) && typeof msg.id === 'string' && msg.id) {
        try {
          onId(msg.id)
        } catch (_) {}
      }
      try {
        onFrame(msg)
      } catch (_) {}
    }
    sock.onerror = () => {
      // onclose follows and owns the retry decision.
    }
    sock.onclose = (event) => {
      if (ws !== sock) return
      ws = null
      if (stableTimer != null) {
        clearTimeout(stableTimer)
        stableTimer = null
      }
      const code = event && typeof event.code === 'number' ? event.code : 0
      if (stopped) return
      if (code === 4400) {
        // subprotocol not echoed — treat like an auth failure, never retry.
        stopAndUnauthorized()
        return
      }
      setState('reconnecting')
      scheduleReconnect()
    }
  }

  function stopAndUnauthorized() {
    clearTimers()
    teardownSocket()
    setState('unauthorized')
  }

  async function probeThenConnect() {
    if (stopped || probing) return
    const token = String(getToken() || '')
    if (!token) {
      setState('unauthorized')
      return
    }
    if (!fetchImpl) {
      openSocket()
      return
    }
    probing = true
    try {
      let healthRes
      try {
        healthRes = await fetchImpl(String(baseUrl()) + '/healthz', {
          method: 'GET',
          cache: 'no-store',
        })
      } catch (_) {
        probing = false
        setState('reconnecting')
        scheduleReconnect()
        return
      }
      if (
        !healthRes ||
        healthRes.ok !== true ||
        (healthRes.status && healthRes.status >= 500)
      ) {
        probing = false
        setState('reconnecting')
        scheduleReconnect()
        return
      }
      let listRes
      try {
        listRes = await fetchImpl(
          String(baseUrl()) +
            '/rpc/query/' +
            encodeURIComponent('query:listTasks'),
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + token,
            },
            body: JSON.stringify({ args: [] }),
            cache: 'no-store',
          }
        )
      } catch (_) {
        probing = false
        setState('reconnecting')
        scheduleReconnect()
        return
      }
      probing = false
      if (stopped) return
      if (
        listRes &&
        (listRes.status === 401 ||
          listRes.status === 403 ||
          listRes.status === 429)
      ) {
        stopAndUnauthorized()
        return
      }
      if (!listRes || listRes.ok === false) {
        setState('reconnecting')
        scheduleReconnect()
        return
      }
      openSocket()
    } catch (_) {
      probing = false
      if (!stopped) {
        setState('reconnecting')
        scheduleReconnect()
      }
    }
  }

  function connect() {
    if (stopped) return
    if (state === 'unauthorized') return
    if (state !== 'open')
      setState(attempt === 0 ? 'connecting' : 'reconnecting')
    probeThenConnect()
  }

  return {
    start() {
      stopped = false
      attempt = 0
      clearTimers()
      teardownSocket()
      probeThenConnect()
    },
    // Manual retry (user saved new options / clicked the banner retry).
    retry() {
      stopped = false
      attempt = 0
      clearTimers()
      teardownSocket()
      state = 'idle'
      probeThenConnect()
    },
    close() {
      stopped = true
      clearTimers()
      teardownSocket()
      state = 'closed'
      onState('closed', {})
    },
    getState() {
      return state
    },
    getAttempt() {
      return attempt
    },
  }
}
