import { type DlStatus, toDlStatus } from '@shared/lib/dl-task-view'
import { Events } from '@shared/protocol/events'
import type { EventBus } from '../events/event-bus'
import type { TaskManager } from './task-manager'

/**
 * Trailing coalescing window for TaskUpdated broadcasts. One bulk action
 * commits hundreds of tasks within a few milliseconds; every commit inside
 * this window collapses into a single snapshot emit at its end. 16 ms is
 * below one animation frame and well below the 500 ms active poll
 * cadence; measured against 2 ms-latency engine RPCs it already collapses a
 * 200-task burst into one emit (see
 * docs/superpowers/specs/2026-08-07-task-updated-emit-coalescing-design.md).
 */
export const TASK_UPDATED_COALESCE_MS = 16

/**
 * Injectable timer so tests can drive the trailing window deterministically.
 * Defaults to setTimeout/clearTimeout.
 */
export interface TaskUpdateScheduler {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export interface TaskUpdatePublisherDeps {
  taskManager: Pick<TaskManager, 'getAll'>
  eventBus: Pick<EventBus, 'emit'>
}

export interface TaskUpdatePublisherOptions {
  windowMs?: number
  scheduler?: TaskUpdateScheduler
}

const defaultScheduler: TaskUpdateScheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

/**
 * Trailing, last-wins coalescer for `Events.TaskUpdated`.
 *
 * Takes no payload: the snapshot is built via `taskManager.getAll()` when the
 * window fires, so only intermediate snapshots are dropped — the newest state
 * is always the one delivered. Terminal transitions are sticky (a Completed
 * task stays Completed in every later snapshot) and deletions are absences
 * (a removed id is missing from every later snapshot), so the terminal /
 * removal invariants hold structurally. Callers that must not wait out the
 * window (terminal occurrences, shutdown) use `publishNow()` / `flush()`.
 *
 * Contrast with `MediaTaskCoordinator.emitUpdate`, a leading-edge
 * drop-throttle that discards in-window calls outright and therefore needs
 * its `force` escape hatch.
 */
export class TaskUpdatePublisher {
  private readonly windowMs: number
  private readonly scheduler: TaskUpdateScheduler
  private pendingHandle: unknown = null
  private hasPending = false
  /** Last announced dl status per task — the taskEvent dedup ledger. */
  private readonly lastAnnounced = new Map<string, DlStatus>()

  constructor(
    private readonly deps: TaskUpdatePublisherDeps,
    options: TaskUpdatePublisherOptions = {}
  ) {
    this.windowMs = options.windowMs ?? TASK_UPDATED_COALESCE_MS
    this.scheduler = options.scheduler ?? defaultScheduler
    // Seed the ledger from the tasks already present so a restart/recovery
    // never re-announces states that existed before the publisher was wired.
    for (const task of this.deps.taskManager.getAll()) {
      this.lastAnnounced.set(task.id, toDlStatus(task))
    }
  }

  /**
   * `event:taskEvent` is derived at the
   * publisher entry, immediately, and never coalesced — only the full
   * `event:taskUpdated` snapshot keeps the trailing window. One frame per
   * changed task per call, in getAll() order; deletions drop their ledger key
   * without emitting.
   */
  private announceStatusChanges(): void {
    const tasks = this.deps.taskManager.getAll()
    const seen = new Set<string>()
    for (const task of tasks) {
      seen.add(task.id)
      const next = toDlStatus(task)
      if (this.lastAnnounced.get(task.id) === next) continue
      this.lastAnnounced.set(task.id, next)
      this.deps.eventBus.emit(Events.TaskEvent, {
        task_id: task.id,
        status: next,
      })
    }
    for (const id of [...this.lastAnnounced.keys()]) {
      if (!seen.has(id)) this.lastAnnounced.delete(id)
    }
  }

  /** Re-seed the announced ledger after a restore (emits nothing). */
  seedAnnounced(): void {
    this.lastAnnounced.clear()
    for (const task of this.deps.taskManager.getAll()) {
      this.lastAnnounced.set(task.id, toDlStatus(task))
    }
  }

  /** Schedule a trailing flush; calls inside an open window coalesce. */
  publish(): void {
    this.announceStatusChanges()
    if (this.hasPending) return
    this.hasPending = true
    this.pendingHandle = this.scheduler.set(() => {
      this.hasPending = false
      this.pendingHandle = null
      this.emitSnapshot()
    }, this.windowMs)
  }

  /**
   * Emit immediately, absorbing any pending window. Used for terminal
   * commits so emit-before-occurrence-dispatch ordering is preserved.
   */
  publishNow(): void {
    this.announceStatusChanges()
    this.cancelPending()
    this.emitSnapshot()
  }

  /** Drain a pending snapshot, if any. For shutdown. */
  flush(): void {
    if (!this.hasPending) return
    this.announceStatusChanges()
    this.cancelPending()
    this.emitSnapshot()
  }

  private cancelPending(): void {
    if (!this.hasPending) return
    this.scheduler.clear(this.pendingHandle)
    this.hasPending = false
    this.pendingHandle = null
  }

  private emitSnapshot(): void {
    this.deps.eventBus.emit(Events.TaskUpdated, this.deps.taskManager.getAll())
  }
}
