import type { DownloadErrorCode } from '@shared/errors'
import type { DownloadTask, TaskStatus } from '@shared/types/task'
import { TaskStatus as TS } from '@shared/types/task'

/**
 * dl view. The eight dl statuses are a pure
 * projection of `TaskStatus` + the persisted `routePhase` column — never a
 * stored column, so `event:taskEvent.args.status`, `toDlTaskView().status`
 * and `getTaskDetail`回查 all derive from this single function.
 */
export type DlStatus =
  | 'created'
  | 'resolving'
  | 'probing'
  | 'running'
  | 'paused'
  | 'done'
  | 'failed'
  | 'canceled'

export const DL_STATUSES: readonly DlStatus[] = [
  'created',
  'resolving',
  'probing',
  'running',
  'paused',
  'done',
  'failed',
  'canceled',
]

export type RoutePhase = 'resolving' | 'probing' | 'routed' | null

export function toDlStatus(task: {
  status: TaskStatus
  routePhase?: RoutePhase | null
}): DlStatus {
  const routePhase = task.routePhase ?? null
  switch (task.status) {
    case TS.Queued:
      if (routePhase === 'resolving') return 'resolving'
      if (routePhase === 'probing') return 'probing'
      if (routePhase === 'routed') return 'running'
      return 'created'
    case TS.FetchingMetadata:
    case TS.MetadataReady:
      return 'resolving'
    case TS.Downloading:
    case TS.Finalizing:
    case TS.Seeding:
      return 'running'
    case TS.Paused:
      return 'paused'
    case TS.Completed:
      return 'done'
    case TS.Error:
    case TS.Removed:
      // `removed` is a fallback only: removed rows are filtered from dl
      // listings and never emit taskEvent.
      return 'failed'
    case TS.Canceled:
      return 'canceled'
    default:
      return 'failed'
  }
}

/** 12-value closed dl error enum → engine DownloadErrorCode mapping. */
export type DlErrorCode =
  | 'unknown'
  | 'not_found'
  | 'unauthorized'
  | 'network_error'
  | 'timeout'
  | 'disk_full'
  | 'file_write_error'
  | 'path_too_long'
  | 'checksum_mismatch'
  | 'too_many_redirects'
  | 'server_error'
  | 'bt_metadata_failed'

const DL_ERROR_MAP: Record<string, DlErrorCode> = {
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
}

export function toDlErrorCode(
  code: DownloadErrorCode | string | null | undefined
): DlErrorCode | null {
  if (!code) return null
  return DL_ERROR_MAP[String(code)] ?? 'unknown'
}

/**
 * Single converged legacy-boundary fold: the public MdxpTaskStatus and
 * PluginTaskSnapshotV1 enums have no `canceled` member, so canceled tasks are
 * reported as `error` at those two boundaries (a later phase may upgrade the upstream
 * enums). All other statuses pass through unchanged.
 */
export function toLegacyPublicStatus(status: TaskStatus): string {
  return status === TS.Canceled ? 'error' : status
}

/** dl 18-key task view. */
export function toDlTaskView(task: DownloadTask) {
  return {
    task_id: task.id,
    status: toDlStatus(task),
    url: task.uris[0] ?? '',
    dest: task.finalPath,
    filename: task.finalName,
    bytes_total: task.totalBytes,
    bytes_payload: task.downloadedBytes,
    error_code: toDlErrorCode(task.errorCode),
    error_message: task.errorMessage,
    exit_code: toDlExitCode(toDlStatus(task)),
    route: task.route ?? null,
    slow: task.slow ?? false,
    verified: task.verified ?? 'none',
    range_ignored: task.rangeIgnored ?? false,
    identity_strength: task.identityStrength ?? 'none',
    sha256_expected: task.sha256Expected ?? null,
    created_at: task.createdAt,
    finished_at: task.finishedAt,
  }
}

/**
 * dl exit-code table — done 0, canceled 6,
 * failed 3, every in-flight state 1. Value 2 is reserved for a future
 * `dest_conflict` error code and is unreachable today. Derived on demand,
 * never persisted and never put on the wire.
 */
export function toDlExitCode(status: DlStatus): number {
  switch (status) {
    case 'done':
      return 0
    case 'canceled':
      return 6
    case 'failed':
      return 3
    case 'created':
    case 'resolving':
    case 'probing':
    case 'running':
    case 'paused':
      return 1
    default:
      return 1
  }
}

/** Fill the dl fields with their defaults for API responses. */
export function withDlTaskDefaults(task: DownloadTask): DownloadTask {
  return {
    ...task,
    identityStrength: task.identityStrength ?? 'none',
    sha256Expected: task.sha256Expected ?? null,
    verified: task.verified ?? 'none',
    slow: task.slow ?? false,
    rangeIgnored: task.rangeIgnored ?? false,
    route: task.route ?? null,
    routePhase: task.routePhase ?? null,
  }
}
