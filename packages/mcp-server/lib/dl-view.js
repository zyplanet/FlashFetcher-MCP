// lib/dl-view.js — pure-function dl view over the engine wire shape
// (DownloadTask + routePhase). Semantics are identical to
// src/shared/lib/dl-task-view.ts; the shared parity fixture
// (src/shared/lib/__fixtures__/dl-view-parity.json) is the single source of
// truth — change it together with the implementations.

export const DL_STATUSES = Object.freeze([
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

const STATUS_MAP = Object.freeze({
  queued: (routePhase) => {
    if (routePhase === 'resolving') return 'resolving'
    if (routePhase === 'probing') return 'probing'
    if (routePhase === 'routed') return 'running'
    return 'created'
  },
  fetching_metadata: () => 'resolving',
  metadata_ready: () => 'resolving',
  downloading: () => 'running',
  finalizing: () => 'running',
  seeding: () => 'running',
  paused: () => 'paused',
  completed: () => 'done',
  error: () => 'failed',
  removed: () => 'failed', // fallback only; removed rows are filtered upstream
  canceled: () => 'canceled',
})

export function toDlStatus(task) {
  if (!task || typeof task !== 'object') return 'failed'
  const fn = STATUS_MAP[task.status]
  if (!fn) return 'failed'
  return fn(task.routePhase == null ? null : task.routePhase)
}

const DL_ERROR_MAP = Object.freeze({
  DL_UNKNOWN: 'unknown',
  DL_NOT_FOUND: 'not_found',
  DL_UNAUTHORIZED: 'unauthorized',
  DL_NETWORK_ERROR: 'network_error',
  DL_TIMEOUT: 'timeout',
  DL_DISK_FULL: 'disk_full',
  DL_FILE_WRITE_ERROR: 'file_write_error',
  DL_PATH_TOO_LONG: 'path_too_long',
  DL_CHECKSUM_MISMATCH: 'checksum_mismatch',
  DL_TOO_MANY_REDIRECTS: 'too_many_redirects',
  DL_SERVER_ERROR: 'server_error',
  DL_BT_METADATA_FAILED: 'bt_metadata_failed',
  DL_BT_PORT_BIND_FAILED: 'network_error',
  DL_BT_TRACKER_ERROR: 'bt_metadata_failed',
})

export function toDlErrorCode(code) {
  if (code === null || code === undefined || code === '') return null
  return DL_ERROR_MAP[String(code)] || 'unknown'
}

const EXIT_CODES = Object.freeze({
  done: 0,
  canceled: 6,
  failed: 3,
  created: 1,
  resolving: 1,
  probing: 1,
  running: 1,
  paused: 1,
})

export function toDlExitCode(status) {
  return Object.hasOwn(EXIT_CODES, status) ? EXIT_CODES[status] : 1
}

function num(value) {
  if (value === null || value === undefined || value === '') return 0
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

export function toDlTaskView(task) {
  const t = task && typeof task === 'object' ? task : {}
  const status = toDlStatus(t)
  const uris = Array.isArray(t.uris) ? t.uris : []
  return {
    task_id:
      typeof t.id === 'string'
        ? t.id
        : typeof t.task_id === 'string'
          ? t.task_id
          : '',
    status,
    url: uris[0] || '',
    dest: typeof t.finalPath === 'string' ? t.finalPath : '',
    filename: typeof t.finalName === 'string' ? t.finalName : '',
    bytes_total: num(t.totalBytes),
    bytes_payload: num(t.downloadedBytes),
    error_code: toDlErrorCode(t.errorCode),
    error_message: typeof t.errorMessage === 'string' ? t.errorMessage : null,
    exit_code: toDlExitCode(status),
    route: typeof t.route === 'string' ? t.route : null,
    slow: t.slow === true,
    verified: typeof t.verified === 'string' ? t.verified : 'none',
    range_ignored: t.rangeIgnored === true,
    identity_strength:
      typeof t.identityStrength === 'string' ? t.identityStrength : 'none',
    sha256_expected:
      typeof t.sha256Expected === 'string' ? t.sha256Expected : null,
    created_at: num(t.createdAt),
    finished_at:
      t.finishedAt === null || t.finishedAt === undefined
        ? null
        : num(t.finishedAt),
  }
}

/** Fill the dl extension fields with their defaults for API responses. */
export function withDlTaskDefaults(task) {
  const t = task && typeof task === 'object' ? task : {}
  return {
    ...t,
    identityStrength: t.identityStrength ?? 'none',
    sha256Expected: t.sha256Expected ?? null,
    verified: t.verified ?? 'none',
    slow: t.slow ?? false,
    rangeIgnored: t.rangeIgnored ?? false,
    route: t.route ?? null,
    routePhase: t.routePhase ?? null,
  }
}

export function isTerminal(status) {
  return TERMINAL_STATUSES.indexOf(status) !== -1
}
