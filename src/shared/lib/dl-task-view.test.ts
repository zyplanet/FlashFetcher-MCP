import { DownloadErrorCode } from '@shared/errors'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it } from 'vitest'
import {
  toDlErrorCode,
  toDlExitCode,
  toDlStatus,
  toDlTaskView,
  toLegacyPublicStatus,
} from './dl-task-view'

describe('toDlStatus', () => {
  const dl = (status: TaskStatus, routePhase: DownloadTask['routePhase']) =>
    toDlStatus({ status, routePhase })

  it('queued projects through routePhase', () => {
    expect(dl(TaskStatus.Queued, null)).toBe('created')
    expect(dl(TaskStatus.Queued, 'resolving')).toBe('resolving')
    expect(dl(TaskStatus.Queued, 'probing')).toBe('probing')
    expect(dl(TaskStatus.Queued, 'routed')).toBe('running')
  })

  it('maps the remaining engine statuses', () => {
    expect(dl(TaskStatus.Downloading, null)).toBe('running')
    expect(dl(TaskStatus.Finalizing, null)).toBe('running')
    expect(dl(TaskStatus.Seeding, null)).toBe('running')
    expect(dl(TaskStatus.Paused, 'routed')).toBe('paused')
    expect(dl(TaskStatus.Completed, 'routed')).toBe('done')
    expect(dl(TaskStatus.Error, 'resolving')).toBe('failed')
    expect(dl(TaskStatus.Canceled, 'routed')).toBe('canceled')
    expect(dl(TaskStatus.FetchingMetadata, null)).toBe('resolving')
    expect(dl(TaskStatus.MetadataReady, null)).toBe('resolving')
    // removed is a fallback only — filtered out of dl listings upstream.
    expect(dl(TaskStatus.Removed, null)).toBe('failed')
  })
})

describe('legacy boundaries', () => {
  it('folds canceled → error and passes other statuses through', () => {
    expect(toLegacyPublicStatus(TaskStatus.Canceled)).toBe('error')
    expect(toLegacyPublicStatus(TaskStatus.Completed)).toBe('completed')
    expect(toLegacyPublicStatus(TaskStatus.Paused)).toBe('paused')
  })

  it('maps error codes to the 12-value dl enum', () => {
    expect(toDlErrorCode(DownloadErrorCode.ChecksumMismatch)).toBe(
      'checksum_mismatch'
    )
    expect(toDlErrorCode(DownloadErrorCode.NotFound)).toBe('not_found')
    expect(toDlErrorCode(null)).toBeNull()
  })

  it('maps the dl exit-code table (0/6/3/1) for every status', () => {
    expect(toDlExitCode('done')).toBe(0)
    expect(toDlExitCode('canceled')).toBe(6)
    expect(toDlExitCode('failed')).toBe(3)
    for (const status of [
      'created',
      'resolving',
      'probing',
      'running',
      'paused',
    ] as const) {
      expect(toDlExitCode(status)).toBe(1)
    }
  })

  it('exposes the 18-key dl view with derived fields', () => {
    const task = makeDownloadTask({
      id: 't1',
      status: TaskStatus.Completed,
      route: 'direct',
      slow: false,
      verified: 'sha256',
      identityStrength: 'strong_etag',
      sha256Expected: 'a'.repeat(64),
      routePhase: 'routed',
    })
    const view = toDlTaskView(task)
    expect(Object.keys(view)).toHaveLength(18)
    expect(view.task_id).toBe('t1')
    expect(view.status).toBe('done')
    expect(view.verified).toBe('sha256')
    expect(view.route).toBe('direct')
    expect(view.sha256_expected).toBe('a'.repeat(64))
    expect(view.exit_code).toBe(0)
  })
})
