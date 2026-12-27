// lib/dl-view.d.ts — hand-written declarations so the TS parity test can
// import the JS module with types.

export type DlStatus =
  | 'created'
  | 'resolving'
  | 'probing'
  | 'running'
  | 'paused'
  | 'done'
  | 'failed'
  | 'canceled'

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

export const DL_STATUSES: readonly DlStatus[]

export function toDlStatus(task: {
  status?: string | null
  routePhase?: string | null
}): DlStatus

export function toDlErrorCode(
  code: string | null | undefined
): DlErrorCode | null

export function toDlExitCode(status: DlStatus): number

export interface DlTaskView {
  task_id: string
  status: DlStatus
  url: string
  dest: string
  filename: string
  bytes_total: number
  bytes_payload: number
  error_code: DlErrorCode | null
  error_message: string | null
  exit_code: number
  route: string | null
  slow: boolean
  verified: string
  range_ignored: boolean
  identity_strength: string
  sha256_expected: string | null
  created_at: number
  finished_at: number | null
}

export function toDlTaskView(task: Record<string, unknown>): DlTaskView

export function isRemoved(task: { status?: string | null } | null): boolean
