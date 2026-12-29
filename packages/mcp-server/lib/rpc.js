// lib/rpc.js — operator RPC client for the local FlashFetcher engine server
// (`/rpc/query/*`, `/rpc/command/*`, `/healthz`).
//
// Contract notes:
//   * Auth is ALWAYS `Authorization: Bearer <token>` (never in a URL/query).
//   * The token never appears in a log line or in an error message.
//   * Responses are wire objects (`DownloadTask`) / RPC results; callers
//     project them through lib/dl-view.js.

export const DEFAULT_QUERY_TIMEOUT_MS = 15000
export const DEFAULT_COMMAND_TIMEOUT_MS = 15000
export const CREATE_TASK_TIMEOUT_MS = 60000
export const HEALTH_TIMEOUT_MS = 3000

export class RpcError extends Error {
  constructor(code, message, info) {
    super(message || code)
    this.name = 'RpcError'
    this.code = code
    const opts = info || {}
    this.status = typeof opts.status === 'number' ? opts.status : 0
  }
}

export function createRpc(options) {
  const opts = options || {}
  const baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '')
  const getToken =
    typeof opts.getToken === 'function' ? opts.getToken : () => ''
  const fetchImpl = opts.fetchImpl || globalThis.fetch

  async function request(method, pathname, config) {
    const cfg = config || {}
    const timeoutMs =
      typeof cfg.timeoutMs === 'number'
        ? cfg.timeoutMs
        : DEFAULT_QUERY_TIMEOUT_MS
    const headers = { Accept: 'application/json' }
    if (cfg.auth !== false) {
      const token = getToken()
      if (token) headers.Authorization = `Bearer ${token}`
    }
    let body
    if (cfg.body !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(cfg.body)
    }
    let res
    try {
      res = await fetchImpl(baseUrl + pathname, {
        method,
        headers,
        body,
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      const timedOut =
        err && (err.name === 'TimeoutError' || err.name === 'AbortError')
      throw new RpcError(
        'server_unreachable',
        timedOut
          ? `engine request timed out after ${timeoutMs} ms`
          : `engine unreachable at ${baseUrl}`,
        { cause: err }
      )
    }
    let text = ''
    try {
      text = await res.text()
    } catch {
      text = ''
    }
    let data = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    if (res.ok) return data
    const issues =
      data && typeof data === 'object' && Array.isArray(data.issues)
        ? data.issues
            .filter(
              (issue) =>
                issue &&
                typeof issue === 'object' &&
                typeof issue.path === 'string' &&
                typeof issue.message === 'string'
            )
            .slice(0, 3)
            .map((issue) => `${issue.path}: ${issue.message}`)
        : []
    const detail =
      data && typeof data === 'object'
        ? (typeof data.detail === 'string' && data.detail) ||
          (typeof data.error === 'string' && data.error) ||
          (typeof data.message === 'string' && data.message) ||
          ''
        : ''
    const issueSummary = issues.join('; ')
    const baseMessage =
      detail && issueSummary
        ? `${detail} (${issueSummary})`
        : detail || issueSummary || `engine responded HTTP ${res.status}`
    // The engine adds a machine-readable `code` (AppError.code) to command
    // errors. Keep the 5-value public enum: surface TASK_NOT_RETRYABLE as a
    // message prefix so callers can match it without parsing English detail.
    const machineCode =
      data && typeof data === 'object' && typeof data.code === 'string'
        ? data.code
        : null
    const message =
      machineCode === 'TASK_NOT_RETRYABLE'
        ? `TASK_NOT_RETRYABLE: ${baseMessage}`
        : baseMessage
    if (res.status === 401 || res.status === 403)
      throw new RpcError('unauthorized', message, { status: res.status })
    if (res.status === 404)
      throw new RpcError('not_found', message, { status: res.status })
    if (res.status === 400 || res.status === 422)
      throw new RpcError('invalid_arguments', message, { status: res.status })
    throw new RpcError('server_error', message, { status: res.status })
  }

  function query(channel, args, config) {
    return request('POST', `/rpc/query/${encodeURIComponent(channel)}`, {
      timeoutMs: DEFAULT_QUERY_TIMEOUT_MS,
      ...(config || {}),
      body: { args: Array.isArray(args) ? args : [] },
    })
  }

  function command(channel, args, config) {
    return request('POST', `/rpc/command/${encodeURIComponent(channel)}`, {
      timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
      ...(config || {}),
      body: { args: Array.isArray(args) ? args : [] },
    })
  }

  return {
    baseUrl,
    query,
    command,
    health() {
      return request('GET', '/healthz', {
        auth: false,
        timeoutMs: HEALTH_TIMEOUT_MS,
      })
    },
    async listTasks() {
      const data = await query('query:listTasks', [])
      return Array.isArray(data) ? data : []
    },
    // -> DownloadTask | null (null = gone)
    async getTaskDetail(taskId) {
      const data = await query('query:getTaskDetail', [taskId])
      return data && typeof data === 'object' ? data : null
    },
    createTask(request) {
      return command('command:createTask', [request], {
        timeoutMs: CREATE_TASK_TIMEOUT_MS,
      })
    },
    pauseTask(taskId) {
      return command('command:pauseTask', [taskId])
    },
    resumeTask(taskId) {
      return command('command:resumeTask', [taskId])
    },
    cancelTask(taskId) {
      return command('command:cancelTask', [taskId])
    },
  }
}
