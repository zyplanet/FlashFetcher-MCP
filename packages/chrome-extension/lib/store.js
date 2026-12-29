// lib/store.js — local task map (keyed by task_id), epoch / cursor cache,
// settings persistence and the connection lifecycle (operator RPC).
//
// Lifecycle on view open:
//   GET /healthz
//     ├ offline  -> conn=offline + retry every 5s
//     └ online   -> healthz.epoch == cached epoch && cached lastEventId
//                     ? connect WS with ?last_event_id= (map restored from cache)
//                     : clear local map -> one query:listTasks -> WS without cursor
//   WS event:resync -> clear map -> full align -> keep streaming (cursor reset)
//   WS event:taskEvent -> 80ms per-task coalesced query:getTaskDetail reconcile
//   Cursor moves only on the three logged channels' frames carrying an id.
//
// Polling:
//   * query:listTasks every 2s while any non-terminal task exists
//   * query:getTaskDetail every 1s while a detail is open (stops at terminal)
//   * 60s safety reconcile while conn === LIVE (covers dropped frames)
//
// Storage: chrome.storage.local for {port, token, saveDir}; chrome.storage.session
// for the epoch / lastEventId / task view cache (18-key dl views).
// Falls back to localStorage / memory on plain pages so node tests can import.

import {
  createApi,
  DEFAULT_PORT,
  describeError,
  FILTER_KEYS,
  filterStatuses,
  formatServerErrorToast,
  isFilterKey,
  isTerminal,
  normalizePort,
} from './api.js'
import { isRemoved, toDlTaskView } from './dl-view.js'
import { commandErrorToast } from './ui.js'
import { createWsClient } from './ws.js'

export const CONN = Object.freeze({
  UNCONFIGURED: 'unconfigured',
  OFFLINE: 'offline',
  SYNCING: 'syncing',
  LIVE: 'live',
  UNAUTHORIZED: 'unauthorized',
})

export const POLL_LIST_MS = 2000
export const POLL_DETAIL_MS = 1000
export const HEALTH_RETRY_MS = 5000
export const POLL_SAFETY_MS = 60000 // 60s safety reconcile while conn === LIVE
export const TASK_RECONCILE_MS = 80 // taskEvent -> query:getTaskDetail coalescing
export const POLL_TIMEOUT_THRESHOLD = 3
export const POLL_TIMEOUT_COOLDOWN_MS = 60000
export const POLL_TIMEOUT_TOAST = '请求超时，请检查网络或代理'
export const COMMAND_TIMEOUT_TOAST = '操作超时，请稍后重试'
export const DEFAULT_SETTINGS = Object.freeze({
  port: DEFAULT_PORT,
  token: '',
  saveDir: '',
})
const EVENT_LOG_MAX = 200
const DETAIL_EVENT_LIMIT = 20
const CACHE_KEY = 'dl_cache_v1'
const PERSIST_DEBOUNCE_MS = 150
const LOCAL_PREFIX = 'dl.p1.'

// ---------------------------------------------------------------------------
// storage adapters
// ---------------------------------------------------------------------------
const memoryLocal = new Map()
const memorySession = new Map()
let localArea = null
let sessionArea = null

function makeArea(kind) {
  // 1) chrome.storage (primary path in the extension)
  try {
    if (typeof chrome !== 'undefined' && chrome.storage) {
      const area =
        kind === 'session'
          ? chrome.storage.session || chrome.storage.local
          : chrome.storage.local
      if (
        area &&
        typeof area.get === 'function' &&
        typeof area.set === 'function'
      ) {
        return {
          backend:
            'chrome.storage.' +
            (kind === 'session' && chrome.storage.session
              ? 'session'
              : 'local'),
          async get(keys) {
            const res = await area.get(keys)
            return res && typeof res === 'object' ? res : {}
          },
          async set(obj) {
            await area.set(obj)
          },
          async remove(keys) {
            if (typeof area.remove === 'function') await area.remove(keys)
            else {
              const patch = {}
              for (const k of keys) patch[k] = undefined
              await area.set(patch)
            }
          },
        }
      }
    }
  } catch (_) {
    /* fall through */
  }

  // 2) localStorage for settings on plain pages
  try {
    if (
      kind === 'local' &&
      typeof localStorage !== 'undefined' &&
      localStorage
    ) {
      return {
        backend: 'localStorage',
        async get(keys) {
          const out = {}
          for (const k of keys) {
            try {
              const raw = localStorage.getItem(LOCAL_PREFIX + k)
              if (raw !== null && raw !== undefined) out[k] = JSON.parse(raw)
            } catch (_) {}
          }
          return out
        },
        async set(obj) {
          for (const k of Object.keys(obj)) {
            try {
              localStorage.setItem(LOCAL_PREFIX + k, JSON.stringify(obj[k]))
            } catch (_) {}
          }
        },
        async remove(keys) {
          for (const k of keys) {
            try {
              localStorage.removeItem(LOCAL_PREFIX + k)
            } catch (_) {}
          }
        },
      }
    }
  } catch (_) {
    /* fall through */
  }

  // 3) in-memory fallback
  const mem = kind === 'session' ? memorySession : memoryLocal
  return {
    backend: 'memory',
    async get(keys) {
      const out = {}
      for (const k of keys) if (mem.has(k)) out[k] = mem.get(k)
      return out
    },
    async set(obj) {
      for (const k of Object.keys(obj)) mem.set(k, obj[k])
    },
    async remove(keys) {
      for (const k of keys) mem.delete(k)
    },
  }
}

function getLocalArea() {
  if (!localArea) localArea = makeArea('local')
  return localArea
}

function getSessionArea() {
  if (!sessionArea) sessionArea = makeArea('session')
  return sessionArea
}

export function settingsBackend() {
  try {
    return getLocalArea().backend
  } catch (_) {
    return 'memory'
  }
}

// ---------------------------------------------------------------------------
// settings {port, token}  (chrome.storage.local in the extension)
// ---------------------------------------------------------------------------
export async function loadSettings() {
  try {
    const area = getLocalArea()
    const res = await area.get(['port', 'token', 'saveDir'])
    const port = normalizePort(
      res && res.port !== undefined ? res.port : DEFAULT_PORT
    )
    const token = res && typeof res.token === 'string' ? res.token.trim() : ''
    const saveDir =
      res && typeof res.saveDir === 'string' ? res.saveDir.trim() : ''
    return { port, token, saveDir }
  } catch (_) {
    return { port: DEFAULT_PORT, token: '', saveDir: '' }
  }
}

export async function saveSettings(input) {
  const port = normalizePort(input && input.port)
  const token =
    input && typeof input.token === 'string' ? input.token.trim() : ''
  const saveDir =
    input && typeof input.saveDir === 'string' ? input.saveDir.trim() : ''
  const area = getLocalArea()
  try {
    await area.set({ port, token, saveDir })
  } catch (_) {}
  return { port, token, saveDir, backend: area.backend }
}

// ---------------------------------------------------------------------------
// session cache: {port, epoch, lastEventId, tasks[], ts}
// ---------------------------------------------------------------------------
export async function readCache() {
  try {
    const area = getSessionArea()
    const res = await area.get([CACHE_KEY])
    const cache = res && res[CACHE_KEY]
    return cache && typeof cache === 'object' ? cache : null
  } catch (_) {
    return null
  }
}

export async function writeCache(cache) {
  try {
    await getSessionArea().set({ [CACHE_KEY]: cache })
  } catch (_) {}
}

export async function clearSessionCache() {
  try {
    await getSessionArea().remove([CACHE_KEY])
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// TaskStore
// ---------------------------------------------------------------------------
export class TaskStore {
  constructor(options) {
    const opts = options || {}
    this.view = opts.view === 'sidepanel' ? 'sidepanel' : 'popup'
    this.fetchImpl = opts.fetchImpl || null
    this.listeners = new Set()

    this.settings = { port: DEFAULT_PORT, token: '', saveDir: '' }
    this.WebSocketImpl = opts.WebSocketImpl || null
    this.api = null

    this.conn = 'idle' // idle (before init) | unconfigured | offline | syncing | live | unauthorized
    this.stream = 'idle' // idle | connecting | open | reconnecting | closed | unauthorized
    this.health = null
    this.epoch = null
    this.lastEventId = null

    this.tasks = new Map()
    this.order = []
    this.filter = 'all'
    this.detailId = null
    this.events = []
    this.lastError = null
    this.toast = null

    this.ws = null

    this._cache = { epoch: null, lastEventId: null }
    this._toastSeq = 0
    this._pollTimeoutCount = 0
    this._lastTimeoutToastAt = 0
    this._alignGen = 0
    this._started = false
    this._stopped = false
    this._healthTimer = null
    this._listTimer = null
    this._detailTimer = null
    this._persistTimer = null
    // 60s safety reconcile (cleared in _clearPollTimers) and per-task
    // reconcile timers for taskEvent (80ms coalescing).
    this._safetyTimer = null
    this._taskReconTimers = new Map()
  }

  // ---- subscription --------------------------------------------------------
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {}
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  emit() {
    for (const fn of Array.from(this.listeners)) {
      try {
        fn(this)
      } catch (_) {}
    }
  }

  // ---- lifecycle -----------------------------------------------------------
  async init() {
    if (this._started) return
    this._started = true
    this._stopped = false
    this.settings = await loadSettings()
    this._makeApi()
    await this._restoreCache()
    this.emit()
    await this._begin()
  }

  // Reload settings (options changed) and reconnect from scratch.
  async refresh() {
    this._stopped = false
    this._started = true
    this.settings = await loadSettings()
    this._makeApi()
    this.events = []
    this.toast = null
    this.lastError = null
    await this._restoreCache()
    this.emit()
    await this._begin()
  }

  stop() {
    this._stopped = true
    this._started = false
    for (const timer of this._taskReconTimers.values()) clearTimeout(timer)
    this._taskReconTimers.clear()
    this._clearTimers()
    this._closeSse()
    if (this._persistTimer != null) {
      clearTimeout(this._persistTimer)
      this._persistTimer = null
    }
    this._writeCacheNow()
  }

  _makeApi() {
    this.api = createApi({
      getPort: () => this.settings.port,
      getToken: () => this.settings.token,
      fetchImpl: this.fetchImpl,
    })
  }

  async _restoreCache() {
    const cache = await readCache()
    const port = this.settings.port
    if (cache && cache.port === port && Array.isArray(cache.tasks)) {
      this.tasks.clear()
      this.order = []
      for (const raw of cache.tasks) {
        if (
          !raw ||
          typeof raw !== 'object' ||
          typeof raw.task_id !== 'string' ||
          !raw.task_id
        )
          continue
        if (isRemoved(raw)) continue
        if (!this.tasks.has(raw.task_id)) {
          this.tasks.set(raw.task_id, raw)
          this.order.push(raw.task_id)
        }
      }
      this._cache = {
        epoch:
          typeof cache.epoch === 'string' && cache.epoch ? cache.epoch : null,
        lastEventId:
          typeof cache.lastEventId === 'string' && cache.lastEventId
            ? cache.lastEventId
            : null,
      }
      this.epoch = this._cache.epoch
      this.lastEventId = this._cache.lastEventId
      return
    }
    this.tasks.clear()
    this.order = []
    this._cache = { epoch: null, lastEventId: null }
    this.epoch = null
    this.lastEventId = null
  }

  async _begin() {
    this._clearTimers()
    this._closeSse()
    this.detailId = null
    this._alignGen++
    if (!this.settings.token) {
      this._setConn(CONN.UNCONFIGURED)
      return
    }
    this._setConn(CONN.SYNCING)
    await this._probe()
  }

  // GET /healthz -> online? -> resume or full align -> WS
  async _probe() {
    if (this._stopped) return
    const gen = this._alignGen
    let health = null
    try {
      health = await this.api.health()
    } catch (_) {
      if (gen !== this._alignGen || this._stopped) return
      this.lastError = { kind: 'offline', message: 'daemon 未运行' }
      this._setConn(CONN.OFFLINE)
      this._scheduleHealthRetry()
      return
    }
    if (gen !== this._alignGen || this._stopped) return
    if (!health || health.ok !== true) {
      this.lastError = { kind: 'offline', message: 'daemon 未运行' }
      this._setConn(CONN.OFFLINE)
      this._scheduleHealthRetry()
      return
    }
    this.health = health
    const epoch =
      typeof health.epoch === 'string' && health.epoch ? health.epoch : null
    // /healthz.status === 'ready' is the online signal.
    const canResume =
      !!epoch && this._cache.epoch === epoch && !!this._cache.lastEventId
    this._setConn(CONN.SYNCING)

    if (canResume) {
      // same daemon epoch and we hold a cursor: keep the local map, resume SSE
      this.epoch = epoch
      this.lastEventId = this._cache.lastEventId
      this.emit()
      await this._openSse()
      if (gen !== this._alignGen || this._stopped) return
      this._setConn(CONN.LIVE)
      this._startPolling()
      return
    }

    // epoch unknown/changed or no cursor: clear map, align from GET /tasks, connect without id
    try {
      await this._fullAlign()
    } catch (err) {
      if (gen !== this._alignGen || this._stopped) return
      this._handleFailure(err)
      // A timeout keeps the live connection state; retry alignment rather
      // than freezing in syncing.
      if (err && err.kind === 'timeout') this._scheduleHealthRetry()
      return
    }
    if (gen !== this._alignGen || this._stopped) return
    this.epoch = epoch
    this.lastEventId = null
    this._cache = { epoch, lastEventId: null }
    this._persistCache()
    this.emit()
    await this._openSse()
    if (gen !== this._alignGen || this._stopped) return
    this._setConn(CONN.LIVE)
    this._startPolling()
  }

  _scheduleHealthRetry() {
    if (this._healthTimer != null) return
    this._healthTimer = setTimeout(() => {
      this._healthTimer = null
      if (this._stopped) return
      if (!this.settings.token) {
        this._setConn(CONN.UNCONFIGURED)
        return
      }
      this._alignGen++
      this._probe()
    }, HEALTH_RETRY_MS)
  }

  // Clear local map, then one full query:listTasks (no paging on the wire).
  async _fullAlign() {
    this.tasks.clear()
    this.order = []
    this.emit()
    const tasks = await this.api.listTasks()
    this._applyPage(tasks, 'append')
    this._resort()
    this.emit()
  }

  _resort() {
    const byId = this.tasks
    this.order = this.order.slice().sort((a, b) => {
      const ta = byId.get(a)
      const tb = byId.get(b)
      const ca = ta && typeof ta.created_at === 'number' ? ta.created_at : 0
      const cb = tb && typeof tb.created_at === 'number' ? tb.created_at : 0
      return cb - ca
    })
  }

  // mode 'prefix': page is the newest slice (poll) -> becomes the front of the order
  // mode 'append': full align / filtered refresh -> new ids appended, existing updated in place
  _applyPage(tasks, mode) {
    const list = Array.isArray(tasks) ? tasks : []
    const ids = []
    for (const raw of list) {
      const t = toView(raw)
      if (!t) continue
      this.tasks.set(t.task_id, t)
      if (ids.indexOf(t.task_id) === -1) ids.push(t.task_id)
    }
    if (mode === 'prefix') {
      const inPrefix = new Set(ids)
      const rest = this.order.filter((id) => !inPrefix.has(id))
      this.order = ids.concat(rest)
    } else {
      for (const id of ids)
        if (this.order.indexOf(id) === -1) this.order.push(id)
    }
  }

  _upsert(task, mode) {
    if (!task || !task.task_id) return
    const existed = this.tasks.has(task.task_id)
    this.tasks.set(task.task_id, task)
    if (!existed) {
      if (mode === 'back') this.order.push(task.task_id)
      else this.order.unshift(task.task_id)
    }
  }

  _removeTask(id) {
    this.tasks.delete(id)
    this.order = this.order.filter((x) => x !== id)
  }

  // ---- WebSocket event stream ----------------------------------------------
  _closeSse() {
    const client = this.ws
    this.ws = null
    if (client) {
      try {
        client.close()
      } catch (_) {}
    }
    this.stream = 'idle'
  }

  async _openSse() {
    this._closeSse()
    this.stream = 'connecting'
    this.ws = createWsClient({
      baseUrl: () => this.api.baseUrl(),
      wsBaseUrl: () =>
        typeof this.api.wsBaseUrl === 'function'
          ? this.api.wsBaseUrl()
          : this.api.baseUrl().replace(/^http/, 'ws'),
      getToken: () => this.settings.token,
      getLastEventId: () => this.lastEventId,
      fetchImpl: this.fetchImpl || undefined,
      WebSocketImpl: this.WebSocketImpl || undefined,
      onId: (id) => {
        if (!id) return
        this.lastEventId = id
        this._cache.lastEventId = id
        this._persistCache()
      },
      onFrame: (frame) => this._onFrame(frame),
      onResync: (data) => {
        this._handleResync(data || {})
      },
      onState: (state, info) => this._onSseState(state, info),
    })
    this.ws.start()
    this.emit()
  }

  // Manual retry for the unauthorized banner (banner "重试").
  retryStream() {
    if (this.ws) {
      this.ws.retry()
      return
    }
    this.refresh()
  }

  _onSseState(state, info) {
    if (this._stopped) return
    if (state === 'closed') {
      if (this.stream !== 'closed') {
        this.stream = 'closed'
        this.emit()
      }
      return
    }
    if (state === 'unauthorized') {
      this.lastError = { kind: 'unauthorized', message: 'token 失效' }
      this._clearTimers()
      this._closeSse()
      this.stream = 'unauthorized'
      this._setConn(CONN.UNAUTHORIZED)
      return
    }
    this.stream = state // connecting | open | reconnecting
    this.emit()
  }

  _onFrame(frame) {
    if (!frame || typeof frame.channel !== 'string') return
    const channel = frame.channel
    const args = Array.isArray(frame.args) ? frame.args : []
    const data =
      args.length > 0 && args[0] && typeof args[0] === 'object' ? args[0] : {}

    if (channel === 'event:taskEvent') {
      // Invalidation notice only — re-fetch via query:getTaskDetail.
      if (data.task_id) this._queueTaskReconcile(data.task_id)
      return
    }

    if (channel === 'event:probeEvent' || channel === 'event:routeEvent') {
      const event =
        channel === 'event:routeEvent' ? 'route_event' : 'probe_event'
      const entry = {
        id: frame.id || null,
        channel,
        event,
        data,
        ts: Date.now(),
      }
      this.events.push(entry)
      if (this.events.length > EVENT_LOG_MAX)
        this.events.splice(0, this.events.length - EVENT_LOG_MAX)
      if (
        event === 'route_event' &&
        data.task_id &&
        typeof data.to_transport === 'string'
      ) {
        const t = this.tasks.get(data.task_id)
        if (t && !isTerminal(t.status) && t.route !== data.to_transport) {
          this.tasks.set(
            t.task_id,
            Object.assign({}, t, { route: data.to_transport })
          )
        }
      }
      this.emit()
    }
  }

  async _handleResync(data) {
    if (this._stopped) return
    const gen = ++this._alignGen
    this.lastEventId = null
    this._cache.lastEventId = null
    if (typeof data.epoch === 'string' && data.epoch) {
      this.epoch = data.epoch
      this._cache.epoch = data.epoch
    }
    this._setConn(CONN.SYNCING)
    try {
      await this._fullAlign()
    } catch (err) {
      if (gen !== this._alignGen || this._stopped) return
      this._handleFailure(err)
      if (err && err.kind === 'timeout') this._scheduleHealthRetry()
      return
    }
    if (gen !== this._alignGen || this._stopped) return
    this._persistCache()
    this._writeCacheNow()
    this._setConn(CONN.LIVE)
    this._startPolling()
  }

  // ---- connection / failure ------------------------------------------------
  _setConn(next) {
    if (this.conn === next) return
    this.conn = next
    if (next !== CONN.LIVE) this._clearPollTimers()
    else this._startSafetyTimer() // only while LIVE; cleaned up in _clearPollTimers()
    this.emit()
  }

  _handleFailure(err, options) {
    const kind = err && err.kind ? err.kind : 'unknown'
    if (kind === 'unauthorized') {
      this.lastError = { kind, message: 'token 失效' }
      this._clearTimers()
      this._closeSse()
      this.stream = 'unauthorized'
      this._setConn(CONN.UNAUTHORIZED)
      return
    }
    if (kind === 'offline') {
      this.lastError = { kind, message: 'daemon 未运行' }
      this._clearTimers()
      this._closeSse()
      this._setConn(CONN.OFFLINE)
      this._scheduleHealthRetry()
      return
    }
    if (kind === 'timeout') {
      // A slow request is not a dead server: keep conn/stream/timers intact.
      this.lastError = { kind, message: 'timeout' }
      if (options && options.countPollTimeout) this._notePollTimeout()
      return
    }
    if (kind === 'server') {
      this.lastError = { kind, message: err.message || '服务错误' }
      this._emitServerErrorToast(err)
      return
    }
    if (kind === 'not_found') {
      this.emitToast('任务已不存在', 'error')
      return
    }
    this.lastError = {
      kind,
      message: err && err.message ? err.message : '请求失败',
    }
    this.emitToast(this.lastError.message, 'error')
  }

  _notePollTimeout() {
    this._pollTimeoutCount += 1
    if (this._pollTimeoutCount < POLL_TIMEOUT_THRESHOLD) return
    const now = Date.now()
    if (
      this._lastTimeoutToastAt > 0 &&
      now - this._lastTimeoutToastAt < POLL_TIMEOUT_COOLDOWN_MS
    )
      return
    this._lastTimeoutToastAt = now
    this.emitToast(POLL_TIMEOUT_TOAST, 'error')
  }

  _resetPollTimeout() {
    this._pollTimeoutCount = 0
  }

  _emitServerErrorToast(err) {
    const toast = formatServerErrorToast(err)
    this.emitToast(toast.text, 'error', toast.title)
  }

  emitToast(text, tone, title) {
    this._toastSeq++
    this.toast = {
      key: this._toastSeq,
      text: String(text || ''),
      tone: tone || 'error',
      title: typeof title === 'string' ? title : '',
    }
    this.emit()
  }

  // ---- polling -------------------------------------------------------------
  _startPolling() {
    if (this.conn !== CONN.LIVE) return
    this._scheduleListPoll(0)
    this._scheduleDetailPoll(0)
  }

  _maybeScheduleListPoll() {
    if (this.conn !== CONN.LIVE) return
    this._scheduleListPoll(0)
  }

  _wantListPoll() {
    if (this._stopped || this.conn !== CONN.LIVE) return false
    for (const t of this.tasks.values()) if (!isTerminal(t.status)) return true
    return false
  }

  _scheduleListPoll(delay) {
    if (this._listTimer != null) return
    if (!this._wantListPoll()) return
    const wait = typeof delay === 'number' ? delay : POLL_LIST_MS
    this._listTimer = setTimeout(() => {
      this._listTimer = null
      this._pollList()
    }, wait)
  }

  async _pollList() {
    if (this._stopped || this.conn !== CONN.LIVE) return
    if (!this._wantListPoll()) return
    try {
      const tasks = await this.api.listTasks()
      this._resetPollTimeout()
      this._applyPage(tasks, 'prefix')
      this._resort()
      this._persistCache()
      this.emit()
    } catch (err) {
      this._handleFailure(err, { countPollTimeout: true })
      if (this._stopped || this.conn !== CONN.LIVE) return
    }
    if (this._wantListPoll()) this._scheduleListPoll(POLL_LIST_MS)
  }

  _wantDetailPoll() {
    if (this._stopped || this.conn !== CONN.LIVE || !this.detailId) return false
    const t = this.tasks.get(this.detailId)
    if (t && isTerminal(t.status)) return false
    return true
  }

  _scheduleDetailPoll(delay) {
    if (this._detailTimer != null) return
    if (!this._wantDetailPoll()) return
    const wait = typeof delay === 'number' ? delay : POLL_DETAIL_MS
    this._detailTimer = setTimeout(() => {
      this._detailTimer = null
      this._pollDetail()
    }, wait)
  }

  async _pollDetail() {
    const id = this.detailId
    if (!id || this._stopped || this.conn !== CONN.LIVE) return
    if (!this._wantDetailPoll()) return
    let reachedTerminal = false
    try {
      const snap = await this.api.getTask(id)
      this._resetPollTimeout()
      if (this.detailId !== id) return
      if (snap === null) {
        // null detail == the old 404: the row is gone.
        this._removeTask(id)
        if (this.detailId === id) this.detailId = null
        this._persistCache()
        this.emitToast('任务已不存在，已从列表移除', 'error')
        this.emit()
        return
      }
      const t = toView(snap)
      if (t) {
        this._upsert(t, 'keep')
        this._persistCache()
        this.emit()
        if (isTerminal(t.status)) reachedTerminal = true
      }
    } catch (err) {
      if (err && err.kind === 'not_found') {
        // 404: task is gone -> drop it from the local map
        this._removeTask(id)
        if (this.detailId === id) this.detailId = null
        this._persistCache()
        this.emitToast('任务已不存在，已从列表移除', 'error')
        this.emit()
        return
      }
      this._handleFailure(err, { countPollTimeout: true })
      if (this._stopped || this.conn !== CONN.LIVE) return
    }
    if (this.detailId !== id || reachedTerminal) return
    this._scheduleDetailPoll(POLL_DETAIL_MS)
  }

  _clearPollTimers() {
    if (this._listTimer != null) {
      clearTimeout(this._listTimer)
      this._listTimer = null
    }
    if (this._detailTimer != null) {
      clearTimeout(this._detailTimer)
      this._detailTimer = null
    }
    if (this._safetyTimer != null) {
      clearTimeout(this._safetyTimer)
      this._safetyTimer = null
    }
  }

  _clearTimers() {
    this._clearPollTimers()
    if (this._healthTimer != null) {
      clearTimeout(this._healthTimer)
      this._healthTimer = null
    }
  }

  // ---- task_event reconcile (80ms coalescing per task id) -------------------
  _queueTaskReconcile(taskId) {
    if (!taskId || this._stopped) return
    if (this._taskReconTimers.has(taskId)) return
    const timer = setTimeout(() => {
      this._taskReconTimers.delete(taskId)
      this._reconcileTask(taskId)
    }, TASK_RECONCILE_MS)
    this._taskReconTimers.set(taskId, timer)
  }

  async _reconcileTask(taskId) {
    if (this._stopped) return
    try {
      const snap = await this.api.getTask(taskId)
      if (this._stopped) return
      if (snap === null) {
        this._removeTask(taskId)
        if (this.detailId === taskId) this.detailId = null
        this._persistCache()
        this.emitToast('任务已不存在，已从列表移除', 'error')
        this.emit()
        return
      }
      const t = toView(snap)
      if (!t) return
      this._upsert(t, 'keep')
      this._persistCache()
      this.emit()
      // Terminal status: no timer surgery here (detail poll stops by itself via
      // _wantDetailPoll; calling _clearPollTimers would kill the list poll of other tasks).
      if (!isTerminal(t.status)) this._maybeScheduleListPoll()
    } catch (err) {
      if (this._stopped) return
      if (err && err.kind === 'not_found') {
        // Mirror of _pollDetail's 404 branch: _handleFailure only toasts, it never removes.
        this._removeTask(taskId)
        if (this.detailId === taskId) this.detailId = null
        this._persistCache()
        this.emitToast('任务已不存在，已从列表移除', 'error')
        this.emit()
        return
      }
      this._handleFailure(err)
    }
  }

  // ---- 60s safety reconcile while LIVE (old daemon / dropped frames / shared) --------
  _startSafetyTimer() {
    if (this._stopped || this.conn !== CONN.LIVE || this._safetyTimer != null)
      return
    this._safetyTimer = setTimeout(() => {
      this._safetyTimer = null
      this._safetyReconcile()
    }, POLL_SAFETY_MS)
  }

  async _safetyReconcile() {
    if (this._stopped || this.conn !== CONN.LIVE) return
    try {
      const tasks = await this.api.listTasks()
      if (this._stopped || this.conn !== CONN.LIVE) return
      this._applyPage(tasks, 'prefix')
      this._resort()
      this._persistCache()
      this.emit()
      this._maybeScheduleListPoll()
    } catch (err) {
      if (this._stopped || this.conn !== CONN.LIVE) return
      this._handleFailure(err)
    }
    if (!this._stopped && this.conn === CONN.LIVE) this._startSafetyTimer()
  }

  // ---- cache persistence ---------------------------------------------------
  _persistCache() {
    if (this._persistTimer != null) return
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null
      this._writeCacheNow()
    }, PERSIST_DEBOUNCE_MS)
  }

  _writeCacheNow() {
    const payload = {
      port: this.settings.port,
      epoch: this._cache.epoch,
      lastEventId: this._cache.lastEventId,
      tasks: this.order.map((id) => this.tasks.get(id)).filter(Boolean),
      ts: Date.now(),
    }
    writeCache(payload)
  }

  // ---- UI actions ----------------------------------------------------------
  async setFilter(key) {
    const next = isFilterKey(key) ? key : 'all'
    if (this.filter === next) return
    this.filter = next
    this.emit()
  }

  openDetail(id) {
    if (!id || this.detailId === id) return
    this.detailId = id
    this.emit()
    this._scheduleDetailPoll(0)
  }

  closeDetail() {
    if (!this.detailId) return
    this.detailId = null
    if (this._detailTimer != null) {
      clearTimeout(this._detailTimer)
      this._detailTimer = null
    }
    this.emit()
  }

  async submit(input) {
    const src = input || {}
    const url = String(src.url || '').trim()
    let saveDir =
      String(src.saveDir || '').trim() ||
      String(this.settings.saveDir || '').trim()
    let filename = ''
    const dest = String(src.dest || '').trim()
    if (dest) {
      const idx = Math.max(dest.lastIndexOf('/'), dest.lastIndexOf('\\'))
      if (idx >= 0) {
        saveDir = dest.slice(0, idx)
        filename = dest.slice(idx + 1)
      } else {
        filename = dest
      }
    }
    if (!url)
      return {
        ok: false,
        error: { kind: 'bad_request', message: '请填写下载链接' },
      }
    if (!saveDir) {
      return {
        ok: false,
        error: {
          kind: 'bad_request',
          message: '请先在设置里填写保存目录（saveDir）',
        },
      }
    }
    try {
      const res = await this.api.submitTask({
        url,
        saveDir,
        filename: filename || undefined,
      })
      if (res && res.outcome === 'invalid-source') {
        const msg =
          res.failure && res.failure.message ? res.failure.message : '链接无效'
        return { ok: false, error: { kind: 'bad_request', message: msg } }
      }
      const taskId = res && typeof res.taskId === 'string' ? res.taskId : ''
      let t = null
      if (taskId) {
        try {
          const snap = await this.api.getTask(taskId)
          t = toView(snap)
        } catch (_) {
          t = null
        }
        if (t) {
          this._upsert(t, 'front')
          this._persistCache()
          this.emit()
        }
      }
      this._scheduleListPoll(0)
      this._scheduleDetailPoll(0)
      return { ok: true, taskId, task: t, outcome: res && res.outcome }
    } catch (err) {
      const error = describeError(err)
      if (error.kind === 'unauthorized' || error.kind === 'offline')
        this._handleFailure(err)
      else if (error.kind === 'server') this._emitServerErrorToast(error)
      return { ok: false, error }
    }
  }

  pauseTask(id) {
    return this._command(id, 'pause')
  }

  resumeTask(id) {
    return this._command(id, 'resume')
  }

  cancelTask(id) {
    return this._command(id, 'cancel')
  }

  async _command(id, action) {
    // Pre-click snapshot decides the resume toast: retrying a failed task
    // continues from the partial when it had bytes on disk, otherwise the
    // engine re-adds from scratch.
    const before = action === 'resume' ? this.tasks.get(id) : null
    try {
      if (action === 'pause') await this.api.pauseTask(id)
      else if (action === 'resume') await this.api.resumeTask(id)
      else await this.api.cancelTask(id)
      let t = null
      try {
        const snap = await this.api.getTask(id)
        t = toView(snap)
      } catch (_) {
        t = null
      }
      if (t) {
        this._upsert(t, 'keep')
        this._persistCache()
        this.emit()
      }
      if (before && before.status === 'failed') {
        const retained =
          typeof before.bytes_payload === 'number' && before.bytes_payload > 0
        if (retained) {
          const total =
            typeof before.bytes_total === 'number' && before.bytes_total > 0
              ? before.bytes_total
              : null
          const pct =
            total === null
              ? null
              : Math.max(
                  0,
                  Math.min(
                    100,
                    Math.round((before.bytes_payload / total) * 100)
                  )
                )
          this.emitToast(
            pct === null
              ? '已从断点继续下载'
              : '已从断点继续下载（' + pct + '%）',
            'info'
          )
        } else {
          this.emitToast('未找到可续传的进度，已重新开始下载', 'info')
        }
      }
      this._scheduleListPoll(0)
      this._scheduleDetailPoll(0)
      return { ok: true, task: t }
    } catch (err) {
      // Command error codes (AppError.code, E3) are mapped before the generic
      // server branch so TASK_NOT_RETRYABLE gets one dedicated toast and the
      // row is refreshed (bytes_payload 0 → the retry button disappears).
      const commandToast = commandErrorToast(err)
      if (commandToast) {
        this.emitToast(commandToast.text, 'error', commandToast.title)
        try {
          const snap = await this.api.getTask(id)
          const t = toView(snap)
          if (t) {
            this._upsert(t, 'keep')
            this._persistCache()
            this.emit()
          }
        } catch (_) {
          /* row refresh is best-effort; the next poll reconciles */
        }
        this._scheduleListPoll(0)
        this._scheduleDetailPoll(0)
        return { ok: false, error: describeError(err) }
      }
      if (err && err.kind === 'not_found') {
        this._removeTask(id)
        if (this.detailId === id) this.detailId = null
        this.emitToast('任务已不存在，已从列表移除', 'error')
        this.emit()
      } else if (err && err.kind === 'server') {
        this._emitServerErrorToast(err)
      } else if (err && err.kind === 'timeout') {
        this.emitToast(
          COMMAND_TIMEOUT_TOAST,
          'error',
          err.message ? String(err.message) : ''
        )
      } else if (
        err &&
        (err.kind === 'unauthorized' || err.kind === 'offline')
      ) {
        this._handleFailure(err)
      }
      return { ok: false, error: describeError(err) }
    }
  }

  // ---- read models ---------------------------------------------------------
  get baseUrl() {
    return this.api
      ? this.api.baseUrl()
      : 'http://127.0.0.1:' + this.settings.port
  }

  allTasks() {
    const out = []
    for (const id of this.order) {
      const t = this.tasks.get(id)
      if (t) out.push(t)
    }
    return out
  }

  visibleTasks() {
    const all = this.allTasks()
    const allowed = filterStatuses(this.filter)
    if (!allowed) return all
    const set = new Set(allowed)
    return all.filter((t) => set.has(t.status))
  }

  counts() {
    const out = { all: this.tasks.size }
    for (const key of FILTER_KEYS) {
      if (key === 'all') continue
      const allowed = filterStatuses(key) || []
      const set = new Set(allowed)
      let n = 0
      for (const t of this.tasks.values()) if (set.has(t.status)) n++
      out[key] = n
    }
    return out
  }

  detailTask() {
    return this.detailId ? this.tasks.get(this.detailId) || null : null
  }

  detailEvents(limit) {
    const capped = Math.max(
      1,
      Math.min(Number(limit) || DETAIL_EVENT_LIMIT, 100)
    )
    const id = this.detailId
    const out = []
    for (let i = this.events.length - 1; i >= 0 && out.length < capped; i--) {
      const e = this.events[i]
      if (!e) continue
      if (e.event === 'route_event') {
        if (!id || (e.data && e.data.task_id === id)) out.push(e)
      } else {
        out.push(e) // probe_event is host-level and relevant to routing
      }
    }
    return out.reverse()
  }
}

// Project a wire DownloadTask onto the dl 18-key view; removed rows never
// enter the local map (removed rows never do).
function toView(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (isRemoved(raw)) return null
  const v = toDlTaskView(raw)
  return v.task_id ? v : null
}
