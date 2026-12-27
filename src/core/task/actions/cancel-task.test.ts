import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  type DownloadTask,
  TaskInstancePhase,
  TaskStatus,
  TransitionPhase,
} from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EngineAdapter } from '../../engine/engine-adapter'
import type { EventBus } from '../../events/event-bus'
import type { Logger } from '../../logger'
import type { TaskManager } from '../task-manager'
import { type CancelTaskDeps, cancelTask } from './cancel-task'

function makeDeps(
  task: Partial<DownloadTask> | undefined,
  extra: Partial<CancelTaskDeps> = {}
) {
  const full = task ? makeDownloadTask(task) : undefined
  const deps = {
    taskManager: {
      getById: vi.fn().mockReturnValue(full),
      set: vi.fn(),
    } as unknown as TaskManager,
    adapter: {
      forceRemoveTask: vi.fn().mockResolvedValue(undefined),
      removeDownloadResult: vi.fn().mockResolvedValue(undefined),
    } as unknown as EngineAdapter,
    eventBus: { emit: vi.fn() } as unknown as EventBus,
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Logger,
    persistTask: vi.fn().mockResolvedValue(undefined),
    runTaskMutation: vi.fn(
      async <T>(
        _ids: readonly string[],
        operation: () => Promise<T>
      ): Promise<T> => await operation()
    ),
    publishTaskUpdateNow: vi.fn(),
    ...extra,
  }
  return deps as CancelTaskDeps & {
    taskManager: {
      getById: ReturnType<typeof vi.fn>
      set: ReturnType<typeof vi.fn>
    }
    adapter: {
      forceRemoveTask: ReturnType<typeof vi.fn>
      removeDownloadResult: ReturnType<typeof vi.fn>
    }
    persistTask: ReturnType<typeof vi.fn>
    runTaskMutation: ReturnType<typeof vi.fn>
    publishTaskUpdateNow: ReturnType<typeof vi.fn>
    log: { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> }
  }
}

let dir = ''

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'cancel-task-'))
})

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
})

describe('cancelTask', () => {
  it('moves a downloading task to canceled, removes the gid and cleans temp files', async () => {
    await writeFile(path.join(dir, 'a.bin.motrix'), 'partial')
    await writeFile(path.join(dir, 'a.bin.motrix.aria2'), 'ctl')
    const deps = makeDeps({
      id: 't1',
      engineTaskId: 'gid-1',
      status: TaskStatus.Downloading,
      diskPath: path.join(dir, 'a.bin.motrix'),
      finalPath: path.join(dir, 'a.bin'),
      finalName: 'a.bin',
      instances: [
        {
          instanceId: 'primary:t1',
          motrixId: 't1',
          gid: 'gid-1',
          phase: TaskInstancePhase.HttpDownload,
          status: TaskStatus.Downloading,
          progress: 0.5,
          totalBytes: 10,
          downloadedBytes: 5,
          uploadedBytes: 0,
          diskPath: path.join(dir, 'a.bin.motrix'),
          transitionPhase: TransitionPhase.Idle,
          uris: [],
          uriHash: null,
          payload: {},
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    })

    await cancelTask('t1', deps)

    expect(deps.runTaskMutation).toHaveBeenCalledWith(
      ['t1'],
      expect.any(Function)
    )
    expect(deps.adapter.forceRemoveTask).toHaveBeenCalledWith('gid-1')
    expect(deps.adapter.removeDownloadResult).toHaveBeenCalledWith('gid-1')
    expect(deps.taskManager.set).toHaveBeenCalledWith(
      't1',
      expect.objectContaining({
        status: TaskStatus.Canceled,
        engineTaskId: 'gid-1',
        downloadSpeed: 0,
        uploadSpeed: 0,
        etaSeconds: 0,
        errorCode: null,
        errorMessage: null,
      })
    )
    const stored = deps.taskManager.set.mock.calls[0][1] as DownloadTask
    expect(stored.finishedAt).toBeGreaterThan(0)
    expect(stored.instances[0].status).toBe(TaskStatus.Canceled)
    expect(deps.persistTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1', status: TaskStatus.Canceled })
    )
    expect(deps.publishTaskUpdateNow).toHaveBeenCalledTimes(1)
    const { existsSync } = await import('node:fs')
    expect(existsSync(path.join(dir, 'a.bin.motrix'))).toBe(false)
    expect(existsSync(path.join(dir, 'a.bin.motrix.aria2'))).toBe(false)
  })

  it('cancels a paused task too and clears previous error metadata', async () => {
    const deps = makeDeps({
      id: 't2',
      engineTaskId: 'gid-2',
      status: TaskStatus.Paused,
      errorCode: 'DL_UNKNOWN' as DownloadTask['errorCode'],
      errorMessage: 'stale',
    })

    await cancelTask('t2', deps)

    const stored = deps.taskManager.set.mock.calls[0][1] as DownloadTask
    expect(stored.status).toBe(TaskStatus.Canceled)
    expect(stored.errorCode).toBeNull()
    expect(stored.errorMessage).toBeNull()
    expect(deps.adapter.forceRemoveTask).toHaveBeenCalledWith('gid-2')
    expect(deps.publishTaskUpdateNow).toHaveBeenCalledTimes(1)
  })

  it.each([TaskStatus.Completed, TaskStatus.Error, TaskStatus.Canceled])(
    'is a no-op when the task is already %s',
    async (status) => {
      const deps = makeDeps({ id: 't3', engineTaskId: 'gid-3', status })
      await cancelTask('t3', deps)
      expect(deps.adapter.forceRemoveTask).not.toHaveBeenCalled()
      expect(deps.adapter.removeDownloadResult).not.toHaveBeenCalled()
      expect(deps.persistTask).not.toHaveBeenCalled()
      expect(deps.taskManager.set).not.toHaveBeenCalled()
      expect(deps.publishTaskUpdateNow).not.toHaveBeenCalled()
    }
  )

  it('warns and does nothing when the task does not exist', async () => {
    const deps = makeDeps(undefined)
    await cancelTask('missing', deps)
    expect(deps.log.warn).toHaveBeenCalled()
    expect(deps.persistTask).not.toHaveBeenCalled()
    expect(deps.publishTaskUpdateNow).not.toHaveBeenCalled()
  })

  it('still cancels and publishes when the engine calls fail', async () => {
    const deps = makeDeps({ id: 't4', engineTaskId: 'gid-4' })
    deps.adapter.forceRemoveTask.mockRejectedValueOnce(new Error('rpc down'))
    deps.adapter.removeDownloadResult.mockRejectedValueOnce(
      new Error('rpc down')
    )

    await cancelTask('t4', deps)

    expect(deps.log.warn).toHaveBeenCalledTimes(2)
    expect(deps.taskManager.set).toHaveBeenCalledWith(
      't4',
      expect.objectContaining({ status: TaskStatus.Canceled })
    )
    expect(deps.publishTaskUpdateNow).toHaveBeenCalledTimes(1)
  })

  it('never deletes a final-named file (only .motrix temp files)', async () => {
    const finalPath = path.join(dir, 'keep.bin')
    await writeFile(finalPath, 'user data')
    const deps = makeDeps({
      id: 't5',
      engineTaskId: 'gid-5',
      diskPath: finalPath, // non-temp diskPath must be left alone
      finalPath,
    })

    await cancelTask('t5', deps)

    const { existsSync } = await import('node:fs')
    expect(existsSync(finalPath)).toBe(true)
  })
})

// silence unused import in some lint configs (mkdir used by future cases)
void mkdir
