// lib/api.js — operator RPC client for the local
// FlashFetcher engine server (`/rpc/query/*`, `/rpc/command/*`, `/healthz`).
//
// Contract notes:
//   * Auth is ALWAYS `Authorization: Bearer <token>` (never in a URL/query).
//   * Responses are engine wire objects (`DownloadTask`) / RPC results; the
//     store projects them through lib/dl-view.js::toDlTaskView.
//   * Filters are client-side predicates (query:listTasks is full, no paging).
//   * No 409: a same-name conflict becomes an `error` task.

export const DEFAULT_PORT = 8080

export const ALL_STATUSES = Object.freeze([
  'created',
  'resolving',
  'probing',
  'running',
  'paused',
  'done',
  'failed',
  'canceled',
])
export const TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'canceled'])

export const CHANNELS = Object.freeze({
  listTasks: 'query:listTasks',
  getTaskDetail: 'query:getTaskDetail',
  createTask: 'command:createTask',
  pauseTask: 'command:pauseTask',
  resumeTask: 'command:resumeTask',
  cancelTask: 'command:cancelTask',
})

// Filter tab -> derived dl statuses (client-side predicate; null = all).
export const FILTER_CSV = Object.freeze({
  all: null,
  active: 'created,resolving,probing,running,paused',
  done: 'done,canceled',
  failed: 'failed',
})
export const FILTER_LABELS = Object.freeze({
  all: '全部',
  active: '进行中',
  done: '已完成',
  failed: '失败',
})
export const FILTER_KEYS = Object.freeze(['all', 'active', 'done', 'failed'])

export function statusCsvFor(filter) {
  return Object.hasOwn(FILTER_CSV, filter) ? FILTER_CSV[filter] : null
}

export function filterStatuses(filter) {
  const csv = statusCsvFor(filter)
  if (!csv) return null
  return csv.split(',')
}

export function isFilterKey(filter) {
  return Object.hasOwn(FILTER_CSV, filter)
}

export function isTerminal(status) {
  return TERMINAL_STATUSES.indexOf(status) !== -1
}

export function normalizePort(value) {
  const n = Number(value)
  if (Number.isInteger(n) && n >= 1 && n <= 65535) return n
  return DEFAULT_PORT
}

// The subprotocol bearer accepts only this charset.
export const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{1,512}$/

export function isValidTokenShape(token) {
  return typeof token === 'string' && TOKEN_PATTERN.test(token)
}

// Engine error bodies are `{ error: '<readable text>', issues?: [...] }`.
// Bound what reaches the UI: at most 10 issues, each message 200 characters.
export const MAX_ERROR_ISSUES = 10
export const MAX_ISSUE_MESSAGE_LENGTH = 200
export const MAX_TOAST_TEXT_LENGTH = 80
export const SERVER_ERROR_TOAST_BASE = '服务内部错误（5xx），已保留当前列表'

function clipText(text, max) {
  const value = String(text || '')
  if (value.length <= max) return value
  return value.slice(0, max - 1) + '…'
}

export function normalizeIssues(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue
    const path = typeof raw.path === 'string' ? raw.path : ''
    const message = clipText(
      typeof raw.message === 'string' ? raw.message : '',
      MAX_ISSUE_MESSAGE_LENGTH
    )
    if (!path && !message) continue
    out.push({ path, message })
    if (out.length >= MAX_ERROR_ISSUES) break
  }
  return out
}

/** One line for one schema issue: `field.path: message`. */
export function formatIssue(issue) {
  if (!issue || typeof issue !== 'object') return ''
  const path = typeof issue.path === 'string' ? issue.path.trim() : ''
  const message = typeof issue.message === 'string' ? issue.message.trim() : ''
  if (path && message) return path + ': ' + message
  return path || message
}

/**
 * Readable failure sentence. The engine puts human text in top-level `error`
 * (stored as `code`), not a machine code; keep `detail`/`message` as fallbacks.
 */
export function readableErrorText(err) {
  const e = err || {}
  const code = typeof e.code === 'string' ? e.code.trim() : ''
  if (code && code !== 'server_error') return code
  const detail = typeof e.detail === 'string' ? e.detail.trim() : ''
  if (detail) return detail
  const message = typeof e.message === 'string' ? e.message.trim() : ''
  if (
    message &&
    message !== 'server_error' &&
    message !== '请求失败' &&
    message !== '服务错误'
  )
    return message
  return ''
}

/** `<error>` plus the first field-level issue, or a non-empty fallback. */
export function formatErrorBrief(err, fallback) {
  const readable = readableErrorText(err)
  const issues = err && Array.isArray(err.issues) ? err.issues : []
  const first = formatIssue(issues[0])
  const parts = [readable, first].filter(Boolean)
  if (parts.length > 0) return parts.join('：')
  return fallback || ''
}

/** 5xx toast: short visible summary (<= 80 chars) + full text for `title`. */
export function formatServerErrorToast(err) {
  const base = SERVER_ERROR_TOAST_BASE
  const readable = readableErrorText(err)
  const issues = err && Array.isArray(err.issues) ? err.issues : []
  const issueLines = issues.map(formatIssue).filter(Boolean)
  const brief = [readable, issueLines[0]].filter(Boolean).join('：')
  const fullParts = []
  if (readable) fullParts.push(readable)
  for (const line of issueLines) fullParts.push(line)
  const full = fullParts.length ? base + '：' + fullParts.join('；') : base
  const text = clipText(
    brief ? base + '：' + brief : base,
    MAX_TOAST_TEXT_LENGTH
  )
  return { text, title: full }
}

export class ApiError extends Error {
  constructor(message, info) {
    super(message || 'request failed')
    this.name = 'ApiError'
    const opts = info || {}
    this.kind = opts.kind || 'unknown'
    this.status = typeof opts.status === 'number' ? opts.status : 0
    this.code = opts.code || null
    this.detail = typeof opts.detail === 'string' ? opts.detail : ''
    this.issues = normalizeIssues(opts.issues)
  }
}

export function describeError(err) {
  if (!err)
    return {
      kind: 'unknown',
      message: '未知错误',
      status: 0,
      code: null,
      detail: '',
      issues: [],
    }
  if (err instanceof ApiError) {
    return {
      kind: err.kind,
      message: err.message,
      status: err.status,
      code: err.code,
      detail: err.detail,
      issues: err.issues,
    }
  }
  return {
    kind: 'unknown',
    message: String(err.message || err),
    status: 0,
    code: null,
    detail: '',
    issues: [],
  }
}

export function createApi(options) {
  const opts = options || {}
  const getPort =
    typeof opts.getPort === 'function' ? opts.getPort : () => DEFAULT_PORT
  const getToken =
    typeof opts.getToken === 'function' ? opts.getToken : () => ''
  const fetchImpl = opts.fetchImpl || null
  const defaultTimeoutMs =
    typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 10000
  const doFetch =
    fetchImpl ||
    (typeof fetch === 'function' ? (...args) => fetch(...args) : null)

  function baseUrl() {
    return 'http://127.0.0.1:' + normalizePort(getPort())
  }
  function wsBaseUrl() {
    return 'ws://127.0.0.1:' + normalizePort(getPort())
  }

  async function request(method, path, config) {
    const cfg = config || {}
    if (!doFetch) throw new ApiError('fetch unavailable', { kind: 'offline' })
    const useAuth = cfg.auth !== false
    const headers = Object.assign(
      { Accept: 'application/json' },
      cfg.headers || {}
    )
    const token = useAuth ? String(getToken() || '') : ''
    if (useAuth && token) headers.Authorization = 'Bearer ' + token
    let payload
    if (cfg.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(cfg.body)
    }
    const timeoutMs =
      typeof cfg.timeoutMs === 'number' ? cfg.timeoutMs : defaultTimeoutMs
    const controller =
      typeof AbortController === 'function' ? new AbortController() : null
    const timer = controller
      ? setTimeout(() => controller.abort(), timeoutMs)
      : null
    let res
    try {
      res = await doFetch(baseUrl() + path, {
        method,
        headers,
        body: payload,
        cache: 'no-store',
        signal: controller ? controller.signal : undefined,
      })
    } catch (err) {
      if (timer) clearTimeout(timer)
      const aborted = err && err.name === 'AbortError'
      throw new ApiError(aborted ? 'request timed out' : 'daemon unreachable', {
        kind: 'offline',
        message: aborted ? 'timeout' : 'daemon_unreachable',
      })
    }
    if (timer) clearTimeout(timer)
    let text = ''
    try {
      text = await res.text()
    } catch (_) {
      text = ''
    }
    let data = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch (_) {
        data = null
      }
    }
    if (res.ok) return data
    const code = data && typeof data.error === 'string' ? data.error : null
    const detail =
      data && typeof data.detail === 'string'
        ? data.detail
        : data && typeof data.message === 'string'
          ? data.message
          : ''
    const issues = normalizeIssues(data && data.issues)
    let kind = 'unexpected'
    if (res.status === 401 || res.status === 403) kind = 'unauthorized'
    else if (res.status === 404) kind = 'not_found'
    else if (res.status === 429) kind = 'unauthorized'
    else if (res.status === 400 || res.status === 422) kind = 'bad_request'
    else if (res.status >= 500) kind = 'server'
    throw new ApiError(detail || code || 'HTTP ' + res.status, {
      kind,
      status: res.status,
      code,
      detail,
      issues,
    })
  }

  function query(channel, args, config) {
    return request('POST', '/rpc/query/' + encodeURIComponent(channel), {
      ...(config || {}),
      body: { args: Array.isArray(args) ? args : [] },
    })
  }

  function command(channel, args, config) {
    return request('POST', '/rpc/command/' + encodeURIComponent(channel), {
      ...(config || {}),
      body: { args: Array.isArray(args) ? args : [] },
    })
  }

  return {
    baseUrl,
    wsBaseUrl,
    query,
    command,

    health() {
      return request('GET', '/healthz', { auth: false, timeoutMs: 4000 })
    },

    // query:listTasks {args:[]} -> DownloadTask[] (full list, no paging)
    async listTasks(params) {
      const p = params || {}
      const data = await query(CHANNELS.listTasks, [], {
        timeoutMs: p.timeoutMs,
      })
      return Array.isArray(data) ? data : []
    },

    // query:getTaskDetail {args:[id]} -> DownloadTask | null (null = gone)
    async getTask(id) {
      const data = await query(CHANNELS.getTaskDetail, [id])
      return data && typeof data === 'object' ? data : null
    },

    // command:createTask -> {outcome, gid, taskId} | {outcome:'invalid-source',...}
    async submitTask(req) {
      const r = req || {}
      const body = {
        type: 'http',
        uris: [String(r.url || '')],
        saveDir: String(r.saveDir || ''),
      }
      if (r.filename) body.filename = String(r.filename)
      return command(CHANNELS.createTask, [body])
    },

    async pauseTask(id) {
      return command(CHANNELS.pauseTask, [id])
    },

    async resumeTask(id) {
      return command(CHANNELS.resumeTask, [id])
    },

    async cancelTask(id) {
      return command(CHANNELS.cancelTask, [id])
    },

    // Options page "测试连接": /healthz (public) → query:listTasks (Bearer).
    async testConnection() {
      let health
      try {
        health = await request('GET', '/healthz', {
          auth: false,
          timeoutMs: 4000,
        })
      } catch (_) {
        return {
          result: 'daemon_offline',
          message: 'server 未运行',
          health: null,
        }
      }
      if (!health || health.ok !== true)
        return { result: 'daemon_offline', message: 'server 未就绪', health }
      try {
        await query(CHANNELS.listTasks, [], { timeoutMs: 4000 })
      } catch (err) {
        if (err && err.kind === 'unauthorized')
          return { result: 'token_invalid', message: 'token 无效', health }
        return {
          result: 'error',
          message: err && err.message ? err.message : '测试失败',
          health,
        }
      }
      return { result: 'ok', message: 'OK', health }
    },
  }
}
