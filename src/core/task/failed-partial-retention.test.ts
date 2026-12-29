import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TaskManager } from '@core/task/task-manager'
import { DownloadErrorCode } from '@shared/errors'
import { type DownloadTask, TaskStatus, TaskType } from '@shared/types/task'
import { makeRetainedHttpTask } from '@test-utils/direct-retry'
import { makeDownloadTask } from '@test-utils/task'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFailedPartialRetentionScheduler,
  dropRetainedHttpRequestContext,
  FAILED_PARTIAL_MAX_FILES,
  FAILED_PARTIAL_MAX_TOTAL_BYTES,
  FAILED_PARTIAL_TTL_MS,
  failedPartialRetentionLimitsFromEnv,
  planFailedPartialRetention,
  sweepFailedPartialRetention,
} from './failed-partial-retention'

const DAY = 24 * 60 * 60 * 1000

describe('planFailedPartialRetention', () => {
  const entry = (
    taskId: string,
    bytes: number,
    ageDays: number,
    now = 100 * DAY
  ) => ({
    taskId,
    engineTaskId: `gid-${taskId}`,
    diskPath: `/downloads/${taskId}.motrix`,
    bytes,
    failedAt: now - ageDays * DAY,
  })

  it('expires partials older than the TTL and keeps fresh ones', () => {
    const plan = planFailedPartialRetention(
      [entry('old', 100, 8), entry('fresh', 100, 1)],
      { now: 100 * DAY }
    )
    expect(plan.drop.map((d) => [d.taskId, d.reason])).toEqual([
      ['old', 'expired'],
    ])
    expect(plan.keep.map((k) => k.taskId)).toEqual(['fresh'])
  })

  it('drops the oldest partials once the file-count budget is exceeded', () => {
    const plan = planFailedPartialRetention(
      [entry('a', 1, 3), entry('b', 1, 2), entry('c', 1, 1)],
      { now: 100 * DAY, maxFiles: 2, maxTotalBytes: Number.MAX_SAFE_INTEGER }
    )
    expect(plan.keep.map((k) => k.taskId)).toEqual(['c', 'b'])
    expect(plan.drop.map((d) => [d.taskId, d.reason])).toEqual([
      ['a', 'over-limit'],
    ])
  })

  it('drops the oldest partials once the byte budget is exceeded', () => {
    const plan = planFailedPartialRetention(
      [entry('a', 60, 3), entry('b', 60, 2), entry('c', 30, 1)],
      { now: 100 * DAY, maxFiles: 10, maxTotalBytes: 100 }
    )
    expect(plan.keep.map((k) => k.taskId)).toEqual(['c', 'b'])
    expect(plan.drop.map((d) => [d.taskId, d.reason, d.bytes])).toEqual([
      ['a', 'over-limit', 60],
    ])
  })

  it('keeps the newest failure even when it alone exceeds the byte budget', () => {
    const plan = planFailedPartialRetention(
      [entry('big', 5 * 1024 ** 3, 1), entry('small', 10, 2)],
      { now: 100 * DAY, maxTotalBytes: 1024 }
    )
    expect(plan.keep.map((k) => k.taskId)).toEqual(['big'])
    expect(plan.drop.map((d) => [d.taskId, d.reason])).toEqual([
      ['small', 'over-limit'],
    ])
  })

  it('keeps everything within bounds and never drops a zero-byte retained context', () => {
    const plan = planFailedPartialRetention(
      [entry('zero', 0, 1), entry('small', 5, 2)],
      { now: 100 * DAY }
    )
    expect(plan.drop).toEqual([])
    expect(plan.keep.map((k) => k.taskId)).toEqual(['zero', 'small'])
  })

  it('uses the exported defaults when no limits are supplied', () => {
    const plan = planFailedPartialRetention(
      [entry('very-old', 1, FAILED_PARTIAL_TTL_MS / DAY + 1)],
      { now: 100 * DAY }
    )
    expect(plan.drop.map((d) => d.reason)).toEqual(['expired'])
    expect(FAILED_PARTIAL_MAX_FILES).toBeGreaterThan(0)
  })
})

describe('dropRetainedHttpRequestContext', () => {
  it('clears only the engine context flag and keeps the replay recipe', () => {
    const task = makeRetainedHttpTask()
    const next = dropRetainedHttpRequestContext(task)
    expect(next).not.toBe(task)
    expect(next.downloadedBytes).toBe(0)
    expect(next.progress).toBe(0)
    expect(next.instances[0].downloadedBytes).toBe(0)
    expect(next.instances[0].progress).toBe(0)
    const recipe = next.instances[0].payload.directReplay as Record<
      string,
      unknown
    >
    expect(recipe.engineContextVersion).toBeUndefined()
    expect(recipe.replayability).toBe('requires-credentials')
    expect(recipe.requestModifiers).toEqual(['cookies'])
    // original untouched
    expect(
      (task.instances[0].payload.directReplay as Record<string, unknown>)
        .engineContextVersion
    ).toBe(1)
  })

  it('returns the same task when no HTTP continuation is retained', () => {
    const task = makeDownloadTask({
      id: 'plain',
      type: TaskType.Http,
      status: TaskStatus.Error,
    })
    expect(dropRetainedHttpRequestContext(task)).toBe(task)
  })
})

describe('sweepFailedPartialRetention', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'ff-retention-'))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  async function retainedTask(
    id: string,
    bytes: number,
    finishedAt: number
  ): Promise<DownloadTask> {
    const diskPath = path.join(root, `${id}.motrix`)
    if (bytes > 0) await writeFile(diskPath, Buffer.alloc(bytes, 1))
    return makeRetainedHttpTask({
      id,
      engineTaskId: `gid-${id}`,
      diskPath,
      finalPath: path.join(root, id),
      finishedAt,
      updatedAt: finishedAt,
    })
  }

  function makeDeps(taskManager: TaskManager) {
    return {
      taskManager,
      adapter: { removeDownloadResult: vi.fn(async () => {}) },
      fileCleanup: { cleanup: vi.fn(async () => {}) },
      persistTask: vi.fn(async () => {}),
      publishTaskUpdate: vi.fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    }
  }

  it('drops expired partials, evicts their engine rows, and clears retention', async () => {
    const now = 100 * DAY
    const taskManager = new TaskManager()
    const expired = await retainedTask('expired', 16, now - 8 * DAY)
    const fresh = await retainedTask('fresh', 16, now - 1 * DAY)
    taskManager.set(expired.id, expired)
    taskManager.set(fresh.id, fresh)
    const deps = makeDeps(taskManager)

    const summary = await sweepFailedPartialRetention({
      ...deps,
      now: () => now,
    })

    expect(summary.dropped).toEqual([
      { taskId: 'expired', bytes: 16, reason: 'expired' },
    ])
    expect(summary.kept).toBe(1)
    expect(summary.keptBytes).toBe(16)
    expect(deps.fileCleanup.cleanup).toHaveBeenCalledExactlyOnceWith(
      expired.diskPath,
      TaskType.Http
    )
    expect(deps.adapter.removeDownloadResult).toHaveBeenCalledExactlyOnceWith(
      'gid-expired'
    )
    expect(deps.persistTask).toHaveBeenCalledTimes(1)
    const dropped = taskManager.getById('expired')
    expect(dropped?.status).toBe(TaskStatus.Error)
    expect(dropped?.downloadedBytes).toBe(0)
    expect(dropped?.progress).toBe(0)
    expect(
      (dropped?.instances[0].payload.directReplay as Record<string, unknown>)
        ?.engineContextVersion
    ).toBeUndefined()
    const freshAfter = taskManager.getById('fresh')
    expect(freshAfter).toBeDefined()
    if (!freshAfter) throw new Error('fresh task missing')
    expect(
      (freshAfter.instances[0].payload.directReplay as Record<string, unknown>)
        .engineContextVersion
    ).toBe(1)
    expect(deps.publishTaskUpdate).toHaveBeenCalledTimes(1)
  })

  it('never treats a checksum-mismatch failure as a retention candidate (E2c)', async () => {
    const now = 100 * DAY
    const taskManager = new TaskManager()
    const checksumFailed = await retainedTask('checksum', 16, now - 1 * DAY)
    checksumFailed.errorCode = DownloadErrorCode.ChecksumMismatch
    taskManager.set(checksumFailed.id, checksumFailed)
    const deps = makeDeps(taskManager)

    const summary = await sweepFailedPartialRetention({
      ...deps,
      now: () => now,
    })

    expect(summary.scanned).toBe(0)
    expect(summary.dropped).toEqual([])
    expect(deps.fileCleanup.cleanup).not.toHaveBeenCalled()
  })

  it('never touches paused, active, or non-retained error tasks', async () => {
    const now = 100 * DAY
    const taskManager = new TaskManager()
    const paused = makeRetainedHttpTask({
      id: 'paused',
      status: TaskStatus.Paused,
      finishedAt: now - 30 * DAY,
      updatedAt: now - 30 * DAY,
    })
    const plainError = makeDownloadTask({
      id: 'plain-error',
      type: TaskType.Http,
      status: TaskStatus.Error,
      finishedAt: now - 30 * DAY,
      updatedAt: now - 30 * DAY,
    })
    taskManager.set(paused.id, paused)
    taskManager.set(plainError.id, plainError)
    const deps = makeDeps(taskManager)

    const summary = await sweepFailedPartialRetention({
      ...deps,
      now: () => now,
    })

    expect(summary.scanned).toBe(0)
    expect(deps.fileCleanup.cleanup).not.toHaveBeenCalled()
    expect(deps.adapter.removeDownloadResult).not.toHaveBeenCalled()
  })

  it('skips a task that was resumed while the sweep waited for the mutation lane', async () => {
    const now = 100 * DAY
    const taskManager = new TaskManager()
    const expired = await retainedTask('resumed', 16, now - 9 * DAY)
    taskManager.set(expired.id, expired)
    const deps = makeDeps(taskManager)

    const summary = await sweepFailedPartialRetention({
      ...deps,
      now: () => now,
      runTaskMutation: async (_ids, operation) => {
        // simulate the user's resume winning the lock first
        const current = taskManager.getById('resumed')
        if (current) {
          taskManager.set(current.id, {
            ...current,
            status: TaskStatus.Downloading,
          })
        }
        return operation()
      },
    })

    expect(summary.skipped).toEqual(['resumed'])
    expect(summary.dropped).toEqual([])
    expect(deps.fileCleanup.cleanup).not.toHaveBeenCalled()
    expect(deps.adapter.removeDownloadResult).not.toHaveBeenCalled()
    expect(taskManager.getById('resumed')?.status).toBe(TaskStatus.Downloading)
  })

  it('serializes scheduled sweeps onto one chain', async () => {
    const now = 100 * DAY
    const taskManager = new TaskManager()
    const expired = await retainedTask('expired', 16, now - 9 * DAY)
    taskManager.set(expired.id, expired)
    const deps = makeDeps(taskManager)
    const scheduler = createFailedPartialRetentionScheduler({
      ...deps,
      now: () => now,
    })

    await Promise.all([scheduler.run(), scheduler.run()])

    // Only one of the two chained sweeps sees the task as retained; the
    // second observes the cleared context and does nothing.
    expect(deps.fileCleanup.cleanup).toHaveBeenCalledTimes(1)
    expect(deps.adapter.removeDownloadResult).toHaveBeenCalledTimes(1)
  })
})

describe('failedPartialRetentionLimitsFromEnv', () => {
  it('uses the built-in bounds when nothing is configured', () => {
    expect(failedPartialRetentionLimitsFromEnv({})).toEqual({
      ttlMs: FAILED_PARTIAL_TTL_MS,
      maxFiles: FAILED_PARTIAL_MAX_FILES,
      maxTotalBytes: FAILED_PARTIAL_MAX_TOTAL_BYTES,
    })
  })

  it('reads deployment overrides and clamps invalid values', () => {
    expect(
      failedPartialRetentionLimitsFromEnv({
        FLASHFETCHER_FAILED_PARTIAL_TTL_HOURS: '2',
        FLASHFETCHER_FAILED_PARTIAL_MAX_FILES: '5',
        FLASHFETCHER_FAILED_PARTIAL_MAX_BYTES: '1024',
      })
    ).toEqual({ ttlMs: 2 * 3_600_000, maxFiles: 5, maxTotalBytes: 1024 })
    expect(
      failedPartialRetentionLimitsFromEnv({
        FLASHFETCHER_FAILED_PARTIAL_TTL_HOURS: '0',
        FLASHFETCHER_FAILED_PARTIAL_MAX_FILES: 'nope',
      })
    ).toEqual({
      ttlMs: 3_600_000,
      maxFiles: FAILED_PARTIAL_MAX_FILES,
      maxTotalBytes: FAILED_PARTIAL_MAX_TOTAL_BYTES,
    })
  })
})

describe('scheduler async-context escape', () => {
  it('does not inherit a caller mutation context when it takes its own lane', async () => {
    const now = 100 * DAY
    const taskManager = new TaskManager()
    const expired = makeRetainedHttpTask({
      id: 'ctx',
      engineTaskId: 'gid-ctx',
      diskPath: '/downloads/ctx.motrix',
      finishedAt: now - 9 * DAY,
      updatedAt: now - 9 * DAY,
    })
    taskManager.set(expired.id, expired)
    const callerContext = new AsyncLocalStorage<Set<string>>()
    const observed: Array<Set<string> | undefined> = []
    const scheduler = createFailedPartialRetentionScheduler({
      taskManager,
      adapter: { removeDownloadResult: vi.fn(async () => {}) },
      fileCleanup: { cleanup: vi.fn(async () => {}) },
      persistTask: vi.fn(async () => {}),
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
      runTaskMutation: async (_ids, operation) => {
        observed.push(callerContext.getStore())
        return operation()
      },
    })

    await callerContext.run(new Set(['failing-task']), () => scheduler.run())

    expect(observed).toEqual([undefined])
  })
})
