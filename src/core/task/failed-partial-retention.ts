import { AsyncLocalStorage } from 'node:async_hooks'
import { stat } from 'node:fs/promises'
import type { EngineAdapter } from '@core/engine/engine-adapter'
import type { Logger } from '@core/logger'
import { updateDirectReplayRetention } from '@core/task/direct-replay-recipe'
import type { FileCleanupService } from '@core/task/file-cleanup-service'
import type { TaskManager } from '@core/task/task-manager'
import { DownloadErrorCode } from '@shared/errors'
import { parseDirectReplayRecipe } from '@shared/schemas/direct-replay-recipe'
import {
  type DownloadTask,
  TaskInstancePhase,
  TaskStatus,
} from '@shared/types/task'
import { hasRetainedHttpRequestContext } from '@shared/types/task-actions'

/**
 * Retention bounds for partial output kept by failed direct HTTP tasks whose
 * engine continuation context was retained (see issue #2 / #3). A failed
 * transfer that can resume from byte N is only useful while its `<name>.motrix`
 * is still on disk, but keeping every failure forever silently grows disk
 * usage. These are product constants, not user settings: the UI contract for
 * "已保留 X MB" and any knobs are a separate design decision.
 *
 * - TTL: N days after the failure (`finishedAt`, falling back to `updatedAt`).
 *   Age out first; this is the main bound users experience.
 * - Budget: whenever more retained failures exist, the oldest ones are dropped
 *   until both the file count and total byte budget fit.
 * - The most recent failure is never dropped by the budget (only by TTL or
 *   explicit removal), so the transfer that just failed stays resumable even
 *   when a single partial exceeds the byte budget on its own.
 */
export const FAILED_PARTIAL_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const FAILED_PARTIAL_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
export const FAILED_PARTIAL_MAX_FILES = 20
/** Long-running shells re-check the TTL on this cadence (unref'd timer). */
export const FAILED_PARTIAL_SWEEP_INTERVAL_MS = 60 * 60 * 1000

export interface FailedPartialRetentionLimits {
  ttlMs: number
  maxTotalBytes: number
  maxFiles: number
}

const DEFAULT_LIMITS: FailedPartialRetentionLimits = {
  ttlMs: FAILED_PARTIAL_TTL_MS,
  maxTotalBytes: FAILED_PARTIAL_MAX_TOTAL_BYTES,
  maxFiles: FAILED_PARTIAL_MAX_FILES,
}

/**
 * Deployment override for the retention bounds. Unset/invalid values fall
 * back to the constants above (never disables retention). Read once when the
 * shell builds its sweeper.
 */
export function failedPartialRetentionLimitsFromEnv(
  env: Record<string, string | undefined> = process.env
): FailedPartialRetentionLimits {
  const read = (name: string, fallback: number, min: number, max: number) => {
    const raw = env[name]
    if (raw === undefined || raw.trim() === '') return fallback
    const value = Number(raw)
    if (!Number.isFinite(value)) return fallback
    return Math.min(max, Math.max(min, Math.floor(value)))
  }
  return {
    ttlMs:
      read(
        'FLASHFETCHER_FAILED_PARTIAL_TTL_HOURS',
        FAILED_PARTIAL_TTL_MS / 3_600_000,
        1,
        24 * 365
      ) * 3_600_000,
    maxFiles: read(
      'FLASHFETCHER_FAILED_PARTIAL_MAX_FILES',
      FAILED_PARTIAL_MAX_FILES,
      1,
      10_000
    ),
    maxTotalBytes: read(
      'FLASHFETCHER_FAILED_PARTIAL_MAX_BYTES',
      FAILED_PARTIAL_MAX_TOTAL_BYTES,
      0,
      Number.MAX_SAFE_INTEGER
    ),
  }
}

export interface RetainedFailedPartial {
  taskId: string
  engineTaskId: string
  diskPath: string
  bytes: number
  failedAt: number
}

export type FailedPartialDropReason = 'expired' | 'over-limit'

export interface FailedPartialRetentionPlan {
  drop: Array<RetainedFailedPartial & { reason: FailedPartialDropReason }>
  keep: RetainedFailedPartial[]
}

/**
 * Pure decision: which retained failed partials to drop and why. Entries are
 * never dropped for `bytes === 0` — a failure before the first body byte can
 * still carry a usable engine request context (cookies, proxy, headers).
 */
export function planFailedPartialRetention(
  entries: readonly RetainedFailedPartial[],
  options: { now: number } & Partial<FailedPartialRetentionLimits>
): FailedPartialRetentionPlan {
  const limits: FailedPartialRetentionLimits = {
    ...DEFAULT_LIMITS,
    ...options,
  }
  const drop: FailedPartialRetentionPlan['drop'] = []
  const live: RetainedFailedPartial[] = []
  for (const entry of entries) {
    if (options.now - entry.failedAt > limits.ttlMs) {
      drop.push({ ...entry, reason: 'expired' })
    } else {
      live.push(entry)
    }
  }
  // Newest failure first; ties break on taskId for determinism.
  live.sort(
    (a, b) =>
      b.failedAt - a.failedAt ||
      (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0)
  )
  const keep: RetainedFailedPartial[] = []
  let count = 0
  let totalBytes = 0
  for (let index = 0; index < live.length; index++) {
    const entry = live[index]
    const newest = index === 0
    if (
      newest ||
      (count + 1 <= limits.maxFiles &&
        totalBytes + entry.bytes <= limits.maxTotalBytes)
    ) {
      keep.push(entry)
      count += 1
      totalBytes += entry.bytes
    } else {
      drop.push({ ...entry, reason: 'over-limit' })
    }
  }
  return { drop, keep }
}

/**
 * E2c: a checksum mismatch means every byte on disk is wrong. Such a failure
 * is never a retention candidate — no resumable partial, no retry continuation.
 */
export function isChecksumMismatchFailure(task: DownloadTask): boolean {
  return (
    task.status === TaskStatus.Error &&
    task.errorCode === DownloadErrorCode.ChecksumMismatch
  )
}

/**
 * Mirror invariant (E2/E2b): a failed task whose partial output was deleted —
 * or whose engine continuation was dropped — must stop advertising bytes that
 * no longer exist on disk. The task view's `bytes_payload`/`progress` are a
 * projection of these fields, so zeroing them here is what makes
 * `bytes_payload > 0` strictly equivalent to "a resumable partial is on disk".
 */
export function clearFailedPartialProgress(task: DownloadTask): DownloadTask {
  const dirty =
    task.downloadedBytes !== 0 ||
    task.progress !== 0 ||
    task.instances.some(
      (instance) => instance.downloadedBytes !== 0 || instance.progress !== 0
    )
  if (!dirty) return task
  return {
    ...task,
    downloadedBytes: 0,
    progress: 0,
    instances: task.instances.map((instance) =>
      instance.downloadedBytes === 0 && instance.progress === 0
        ? instance
        : { ...instance, downloadedBytes: 0, progress: 0 }
    ),
  }
}

/**
 * Forget the engine's durable HTTP continuation for a task: the partial output
 * (and control file) is gone, so the task must not keep advertising a
 * resumable engine context or resumable bytes. The public task row stays as
 * failed history; a later resume rebuilds a fresh download or fails with
 * TASK_NOT_RETRYABLE.
 */
export function dropRetainedHttpRequestContext(
  task: DownloadTask
): DownloadTask {
  let changed = false
  const instances = task.instances.map((instance) => {
    if (instance.phase !== TaskInstancePhase.HttpDownload) return instance
    if (parseDirectReplayRecipe(instance.payload)?.engineContextVersion !== 1)
      return instance
    changed = true
    return {
      ...instance,
      payload: updateDirectReplayRetention(instance.payload, false),
    }
  })
  if (!changed) return task
  return clearFailedPartialProgress({ ...task, instances })
}

export interface FailedPartialSweepDeps {
  taskManager: Pick<TaskManager, 'getAll' | 'getById' | 'set'>
  adapter: Pick<EngineAdapter, 'removeDownloadResult'>
  fileCleanup: Pick<FileCleanupService, 'cleanup'>
  persistTask: (task: DownloadTask) => Promise<void>
  publishTaskUpdate?: () => void
  runTaskMutation?: <T>(
    taskIds: readonly string[],
    operation: () => Promise<T>
  ) => Promise<T>
  log: Pick<Logger, 'info' | 'warn'>
  now?: () => number
  limits?: Partial<FailedPartialRetentionLimits>
}

export interface FailedPartialSweepSummary {
  scanned: number
  dropped: Array<{
    taskId: string
    bytes: number
    reason: FailedPartialDropReason
  }>
  skipped: string[]
  kept: number
  keptBytes: number
  errors: number
}

async function retainedEntries(
  deps: FailedPartialSweepDeps
): Promise<RetainedFailedPartial[]> {
  const entries: RetainedFailedPartial[] = []
  for (const task of deps.taskManager.getAll()) {
    if (task.status !== TaskStatus.Error) continue
    if (!task.engineTaskId || !task.diskPath) continue
    if (!hasRetainedHttpRequestContext(task)) continue
    let bytes = 0
    try {
      bytes = (await stat(task.diskPath)).size
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        deps.log.warn(
          { err, taskId: task.id, diskPath: task.diskPath },
          'failed partial stat failed'
        )
      }
    }
    entries.push({
      taskId: task.id,
      engineTaskId: task.engineTaskId,
      diskPath: task.diskPath,
      bytes,
      failedAt: task.finishedAt ?? task.updatedAt,
    })
  }
  return entries
}

export async function sweepFailedPartialRetention(
  deps: FailedPartialSweepDeps
): Promise<FailedPartialSweepSummary> {
  const now = deps.now?.() ?? Date.now()
  const entries = await retainedEntries(deps)
  const plan = planFailedPartialRetention(entries, {
    ...deps.limits,
    now,
  })
  const summary: FailedPartialSweepSummary = {
    scanned: entries.length,
    dropped: [],
    skipped: [],
    kept: 0,
    keptBytes: 0,
    errors: 0,
  }
  for (const kept of plan.keep) {
    summary.kept += 1
    summary.keptBytes += kept.bytes
  }
  for (const entry of plan.drop) {
    const apply = async (): Promise<void> => {
      const current = deps.taskManager.getById(entry.taskId)
      // A retry/resume may have taken over while this sweep was in flight:
      // only touch a task that is still the same failed, retained transfer.
      if (
        !current ||
        current.status !== TaskStatus.Error ||
        current.engineTaskId !== entry.engineTaskId ||
        !hasRetainedHttpRequestContext(current)
      ) {
        summary.skipped.push(entry.taskId)
        return
      }
      try {
        await deps.fileCleanup.cleanup(current.diskPath, current.type)
      } catch (err) {
        summary.errors += 1
        deps.log.warn(
          { err, taskId: current.id, diskPath: current.diskPath },
          'failed partial cleanup failed'
        )
        return
      }
      try {
        await deps.adapter.removeDownloadResult(entry.engineTaskId)
      } catch (err) {
        deps.log.warn(
          { err, taskId: current.id, gid: entry.engineTaskId },
          'failed partial engine eviction failed'
        )
      }
      const next = dropRetainedHttpRequestContext(current)
      if (next !== current) {
        try {
          await deps.persistTask(next)
          deps.taskManager.set(next.id, next)
          deps.publishTaskUpdate?.()
        } catch (err) {
          summary.errors += 1
          deps.log.warn(
            { err, taskId: current.id },
            'failed partial context clear failed to persist'
          )
        }
      }
      summary.dropped.push({
        taskId: current.id,
        bytes: entry.bytes,
        reason: entry.reason,
      })
      deps.log.info(
        {
          taskId: current.id,
          diskPath: current.diskPath,
          bytes: entry.bytes,
          reason: entry.reason,
          ageMs: now - entry.failedAt,
        },
        'failed partial dropped'
      )
    }
    await (deps.runTaskMutation
      ? deps.runTaskMutation([entry.taskId], apply)
      : apply())
  }
  if (summary.scanned > 0 || summary.dropped.length > 0) {
    deps.log.info(
      {
        scanned: summary.scanned,
        dropped: summary.dropped.length,
        kept: summary.kept,
        keptBytes: summary.keptBytes,
        errors: summary.errors,
      },
      'failed partial retention sweep done'
    )
  }
  return summary
}

export interface FailedPartialRetentionScheduler {
  run(): Promise<FailedPartialSweepSummary>
  schedule(): void
  /** Hourly TTL re-check for shells that stay up for days; unref'd. */
  start(intervalMs?: number): void
}

/**
 * Serialized trigger for the sweep: startup sweeps and post-failure sweeps
 * share one chain so two runs can never plan against the same stale snapshot.
 */
export function createFailedPartialRetentionScheduler(
  deps: FailedPartialSweepDeps
): FailedPartialRetentionScheduler {
  // Shells schedule the post-failure sweep from inside their per-task mutation
  // lock. Capture the caller-free async context at construction so the sweep
  // acquires its own mutation lane instead of tripping "cannot extend a nested
  // task mutation lock set" once the failing task's lock is still held.
  const outsideMutationContext = AsyncLocalStorage.snapshot()
  let chain: Promise<unknown> = Promise.resolve()
  const run = (): Promise<FailedPartialSweepSummary> =>
    outsideMutationContext(() => {
      const next = chain.then(() => sweepFailedPartialRetention(deps))
      chain = next.catch(() => {})
      return next
    })
  const schedule = (): void => {
    void run().catch((err: unknown) => {
      deps.log.warn({ err }, 'failed partial retention sweep failed')
    })
  }
  const start = (intervalMs = FAILED_PARTIAL_SWEEP_INTERVAL_MS): void => {
    const timer = setInterval(schedule, intervalMs)
    timer.unref?.()
  }
  return { run, schedule, start }
}
