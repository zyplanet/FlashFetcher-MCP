import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { assertLegacyTaskNotActivated } from '@core/legacy-import/legacy-task-policy'
import { fetchResourceMetadata } from '@core/routing'
import { Events } from '@shared/protocol/events'
import { TaskStatus, TaskType } from '@shared/types/task'
import {
  commitTaskUpdate,
  getTaskOrWarn,
  reconcileTask,
  type TaskActionDeps,
} from './shared'

/**
 * Resume a paused task by its domain taskId.
 *
 * After the engine accepts the unpause, an optimistic local-state
 * update sets status to Downloading and emits TaskUpdated so the
 * renderer reflects the change immediately. Without this, the UI
 * waits for the next poll (up to 10 s in idle mode), and the user —
 * seeing no feedback — typically clicks Resume again, which the
 * engine then rejects with "GID#... cannot be unpaused now" because
 * the task is already active. The next poll authoritatively
 * overwrites this entry (e.g., to Queued if max-concurrent is full).
 */
export async function resumeTask(
  taskId: string,
  deps: TaskActionDeps
): Promise<void> {
  const task = getTaskOrWarn(deps, taskId, 'resumeTask')
  if (!task) return
  assertLegacyTaskNotActivated(task)
  await deps.authorizeTaskWrite?.(task)
  // re-validate the artifact
  // identity before unpausing a paused HTTP task. The v14 `identity_snapshot`
  // and the freshly resolved ArtifactIdentity must match on ALL FOUR fields
  // ({size, digest, strongEtag, lastModified} — same_as semantics); any
  // difference means the checkpoint cannot be continued — emit
  // `route_event identity_changed`, drop the partial file and restart with
  // resumePolicy `none`. Tasks without a snapshot (pre-v14 rows) fall back to
  // the size comparison against `totalBytes`.
  if (
    task.type === TaskType.Http &&
    task.status === TaskStatus.Paused &&
    task.uris.length > 0 &&
    !task.uris[0].startsWith('ftp:')
  ) {
    try {
      const meta = await fetchResourceMetadata(task.uris[0])
      const snapshot = task.identitySnapshot ?? null
      const changed = snapshot
        ? !sameArtifactIdentity(snapshot, meta.identity)
        : task.totalBytes > 0 &&
          meta.identity.size !== null &&
          meta.identity.size !== task.totalBytes
      if (changed) {
        await restartWithFreshDownload(task, deps, meta.identity)
        return
      }
    } catch {
      // Source unreachable for the metadata re-check: fall through to the
      // ordinary resume and let the engine surface the real failure.
    }
  }
  deps.onResumeRequested?.(taskId)
  const optimistic = {
    ...task,
    status: TaskStatus.Downloading,
    updatedAt: Date.now(),
  }

  // Coordinator-managed media task (engineTaskId '') — resume the real segment
  // gids. Unpausing them lets each segment complete and the coordinator's
  // awaiting pipeline continues. Never call the engine with '' (Invalid GID).
  if (!task.engineTaskId) {
    const gids = deps.getMediaSegmentGids?.(taskId) ?? []
    if (gids.length === 0) {
      // Nothing in flight to resume (mux phase / transient window). No-op
      // rather than a spurious error — see the same guard in pauseTask.
      deps.log.debug(
        { taskId },
        'resumeTask: media task has no active segments'
      )
      return
    }
    await Promise.all(gids.map((gid) => deps.adapter.resumeTask(gid)))
    await commitTaskUpdate(task, optimistic, deps)
    return
  }

  try {
    await deps.adapter.resumeTask(task.engineTaskId)
  } catch (err) {
    const reconciled = await reconcileTask(task, deps, {
      emitFallback: false,
      ignoreErrorStatus: true,
    })
    if (
      reconciled &&
      reconciled.status !== TaskStatus.Paused &&
      reconciled.status !== TaskStatus.Error
    ) {
      return
    }
    throw err
  }
  await reconcileTask(optimistic, deps, {
    ignoreErrorStatus: true,
    accuracy: 'exact',
    transitionFromStatus: task.status,
  })
}

function sameArtifactIdentity(
  a: import('@shared/types/task').TaskIdentitySnapshot,
  b: import('@shared/types/task').TaskIdentitySnapshot
): boolean {
  return (
    a.size === b.size &&
    a.digest === b.digest &&
    a.strongEtag === b.strongEtag &&
    a.lastModified === b.lastModified
  )
}

async function restartWithFreshDownload(
  task: import('@shared/types/task').DownloadTask,
  deps: TaskActionDeps,
  nextIdentity: import('@shared/types/task').TaskIdentitySnapshot
): Promise<void> {
  const newSize = nextIdentity.size ?? 0
  const route = task.route ?? 'direct'
  deps.eventBus.emit(Events.RouteEvent, {
    task_id: task.id,
    segment_idx: null,
    from_transport: route,
    to_transport: route,
    reason: 'identity_changed',
    ttfb_ms: 0,
    redirect_count: 0,
    bytes_at_switch: task.downloadedBytes ?? 0,
    ts_wall: Date.now(),
    ts_mono: Math.round(performance.now()),
  })
  const oldGid = task.engineTaskId
  if (oldGid) {
    try {
      await deps.adapter.forceRemoveTask(oldGid)
    } catch {
      // already gone
    }
    try {
      await deps.adapter.removeDownloadResult(oldGid)
    } catch {
      // already gone
    }
  }
  try {
    await rm(task.diskPath, { force: true })
  } catch {
    // nothing to remove
  }
  const newGid = randomBytes(8).toString('hex')
  const proxy = route.startsWith('proxy:')
    ? `http://${route.slice('proxy:'.length)}`
    : ''
  const createdGid = await deps.adapter.createDownload({
    uris: task.uris,
    saveDir: task.saveDir,
    filename: path.basename(task.diskPath),
    gid: newGid,
    proxy,
    resumePolicy: 'none',
    ...(task.sha256Expected ? { sha256Expected: task.sha256Expected } : {}),
  })
  const now = Date.now()
  const next: import('@shared/types/task').DownloadTask = {
    ...task,
    engineTaskId: createdGid,
    status: TaskStatus.Downloading,
    progress: 0,
    downloadedBytes: 0,
    totalBytes: newSize,
    routePhase: 'routed',
    identitySnapshot: nextIdentity,
    verified: 'none',
    updatedAt: now,
    instances: task.instances.map((inst, index) =>
      index === 0
        ? {
            ...inst,
            gid: createdGid,
            status: TaskStatus.Downloading,
            updatedAt: now,
          }
        : inst
    ),
  }
  await deps.persistTask?.(next)
  deps.taskManager.set(task.id, next)
  deps.publishTaskUpdate()
  deps.onResumeRequested?.(task.id)
}
