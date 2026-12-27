import { rm } from 'node:fs/promises'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus } from '@shared/types/task'
import { isTerminalTaskStatus } from '@shared/types/task-actions'
import type { EngineAdapter } from '../../engine/engine-adapter'
import type { EventBus } from '../../events/event-bus'
import type { Logger } from '../../logger'
import {
  applyTerminalTransition,
  type TerminalFields,
} from '../apply-terminal-transition'
import { isTempPath } from '../paths'
import type { TaskManager } from '../task-manager'
import { getTaskOrWarn } from './shared'

/**
 * Cancel a task by domain taskId.
 *
 * Motrix had no `canceled` status: `removeTask()` deletes the durable parent
 * row and `Removed` is aria2's `removed` mapping. dl needs a cancel that keeps
 * the row queryable, so this action:
 *   - sets the row to `TaskStatus.Canceled` with `finishedAt` (error* cleared)
 *   - removes the gid from the engine (`forceRemoveTask` + `removeDownloadResult`)
 *   - deletes the incomplete temp files (`<finalName>.motrix` + `.aria2`); the
 *     final name never existed for HTTP tasks (aria2 writes `.motrix`, finalize
 *     renames)
 *   - publishes one immediate TaskUpdated snapshot so subscribers see it
 *
 * Idempotent: a task already completed/error/canceled (or a missing id) is a
 * no-op. No terminal occurrence is written.
 */
export interface CancelTaskDeps {
  taskManager: Pick<TaskManager, 'getById' | 'set'>
  adapter: Pick<EngineAdapter, 'forceRemoveTask' | 'removeDownloadResult'>
  eventBus: Pick<EventBus, 'emit'>
  log: Pick<Logger, 'info' | 'warn'>
  persistTask?: (task: DownloadTask) => Promise<void>
  runTaskMutation: <T>(
    taskIds: readonly string[],
    operation: () => Promise<T>
  ) => Promise<T>
  publishTaskUpdateNow: () => void
}

function terminalFieldsOf(task: DownloadTask): TerminalFields {
  return {
    status: task.status,
    finishedAt: task.finishedAt,
    errorMessage: task.errorMessage,
    errorCode: task.errorCode,
    errorDetailKey: task.errorDetailKey,
    errorDetailParams: task.errorDetailParams,
    diagnosisRevision: task.diagnosisRevision,
  }
}

/** Delete the `.motrix` temp file and its aria2 control file (never the final name). */
async function cleanupTempFiles(
  task: DownloadTask,
  log: Pick<Logger, 'warn'>
): Promise<void> {
  if (!task.diskPath || !isTempPath(task.diskPath)) return
  for (const target of [task.diskPath, `${task.diskPath}.aria2`]) {
    try {
      await rm(target, { force: true })
    } catch (err) {
      log.warn(
        { err, taskId: task.id, path: target },
        'cancelTask: temp file cleanup failed'
      )
    }
  }
}

export async function cancelTask(
  taskId: string,
  deps: CancelTaskDeps
): Promise<void> {
  const cancel = async (): Promise<void> => {
    const task = getTaskOrWarn(deps, taskId, 'cancelTask')
    if (!task) return
    if (isTerminalTaskStatus(task.status) || task.status === TaskStatus.Removed)
      return

    if (task.engineTaskId) {
      try {
        await deps.adapter.forceRemoveTask(task.engineTaskId)
      } catch (err) {
        deps.log.warn(
          { err, taskId, gid: task.engineTaskId },
          'cancelTask: forceRemoveTask failed'
        )
      }
      try {
        await deps.adapter.removeDownloadResult(task.engineTaskId)
      } catch (err) {
        deps.log.warn(
          { err, taskId, gid: task.engineTaskId },
          'cancelTask: removeDownloadResult failed'
        )
      }
    }

    const now = Date.now()
    const next = applyTerminalTransition(
      terminalFieldsOf(task),
      TaskStatus.Canceled,
      {
        finishedAt: now,
        errorMessage: null,
        errorCode: null,
        errorDetailKey: null,
        errorDetailParams: null,
      },
      now
    )
    const canceled: DownloadTask = {
      ...task,
      ...next,
      updatedAt: now,
      downloadSpeed: 0,
      uploadSpeed: 0,
      etaSeconds: 0,
      instances: task.instances.map((instance) => ({
        ...instance,
        status: TaskStatus.Canceled,
        updatedAt: now,
      })),
    }

    if (deps.persistTask) await deps.persistTask(canceled)
    deps.taskManager.set(canceled.id, canceled)
    await cleanupTempFiles(canceled, deps.log)
    deps.publishTaskUpdateNow()
    deps.log.info({ taskId, gid: task.engineTaskId }, 'task canceled')
  }

  await deps.runTaskMutation([taskId], cancel)
}
