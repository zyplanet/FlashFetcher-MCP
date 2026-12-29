import { DownloadErrorCode } from '@shared/errors'
import { TaskType } from '@shared/types/task'
import { makeRetainedHttpTask } from '@test-utils/direct-retry'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it, vi } from 'vitest'
import {
  cleanupFailedDirectOutput,
  FileCleanupServiceImpl,
} from './file-cleanup-service'

function makeFs() {
  return {
    removePathRecursive: vi.fn(async () => {}),
  }
}

describe('FileCleanupService.cleanup', () => {
  it('removes a direct single-file BT output and its adjacent control file', async () => {
    const fs = makeFs()
    await new FileCleanupServiceImpl(fs).cleanup(
      '/d/movie.iso',
      TaskType.Bt,
      true
    )
    expect(fs.removePathRecursive.mock.calls).toEqual([
      ['/d/movie.iso'],
      ['/d/movie.iso.aria2'],
    ])
  })
  it('HTTP: removes diskPath and .aria2 sidecar', async () => {
    const fs = makeFs()
    const svc = new FileCleanupServiceImpl(fs)
    await svc.cleanup('/d/foo.mp4.motrix', TaskType.Http)

    expect(fs.removePathRecursive).toHaveBeenCalledWith('/d/foo.mp4.motrix')
    expect(fs.removePathRecursive).toHaveBeenCalledWith(
      '/d/foo.mp4.motrix.aria2'
    )
  })

  it('BT: removes container directory (no sidecar path passed)', async () => {
    const fs = makeFs()
    const svc = new FileCleanupServiceImpl(fs)
    await svc.cleanup('/d/name.motrix', TaskType.Bt)

    expect(fs.removePathRecursive).toHaveBeenCalledWith('/d/name.motrix')
    expect(fs.removePathRecursive).not.toHaveBeenCalledWith(
      '/d/name.motrix.aria2'
    )
  })

  it('completed HTTP task (no .motrix suffix): removes file + no sidecar', async () => {
    const fs = makeFs()
    const svc = new FileCleanupServiceImpl(fs)
    await svc.cleanup('/d/foo.mp4', TaskType.Http)

    expect(fs.removePathRecursive).toHaveBeenCalledWith('/d/foo.mp4')
  })
})

describe('cleanupFailedDirectOutput', () => {
  it('keeps the partial output + control file of a retained HTTP task so retry can continue', async () => {
    const cleanup = { cleanup: vi.fn(async () => {}) }
    const task = makeRetainedHttpTask()

    await cleanupFailedDirectOutput(task, cleanup)

    expect(cleanup.cleanup).not.toHaveBeenCalled()
  })

  it('removes the failed partial when no native HTTP continuation was retained', async () => {
    const cleanup = { cleanup: vi.fn(async () => {}) }
    const task = makeDownloadTask({
      id: 'failed-http',
      type: TaskType.Http,
      diskPath: '/downloads/failed-http.motrix',
    })

    await cleanupFailedDirectOutput(task, cleanup)

    expect(cleanup.cleanup).toHaveBeenCalledExactlyOnceWith(
      '/downloads/failed-http.motrix',
      TaskType.Http
    )
  })
})

describe('cleanupFailedDirectOutput checksum mismatch (E2c)', () => {
  it('deletes the partial of a checksum failure even though a context flag is present', async () => {
    const cleanup = { cleanup: vi.fn(async () => {}) }
    const task = makeRetainedHttpTask({
      errorCode: DownloadErrorCode.ChecksumMismatch,
    })

    await cleanupFailedDirectOutput(task, cleanup)

    expect(cleanup.cleanup).toHaveBeenCalledExactlyOnceWith(
      task.diskPath,
      TaskType.Http
    )
  })

  it('is not a retention candidate once the error code says checksum mismatch', async () => {
    const { hasRetainedHttpRequestContext } = await import(
      '@shared/types/task-actions'
    )
    const task = makeRetainedHttpTask({
      errorCode: DownloadErrorCode.ChecksumMismatch,
    })
    expect(hasRetainedHttpRequestContext(task)).toBe(false)
  })
})
