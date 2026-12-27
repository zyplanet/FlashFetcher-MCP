import { EventBus } from '@core/events/event-bus'
import { Events } from '@shared/protocol/events'
import type { DownloadTask } from '@shared/types/task'
import { TaskStatus } from '@shared/types/task'
import { makeDownloadTask } from '@test-utils/task'
import { describe, expect, it } from 'vitest'
import { TaskManager } from './task-manager'
import { TaskUpdatePublisher } from './task-update-publisher'

/**
 * `event:taskEvent` is derived at the publisher entry,
 * immediately, never coalesced — a burst of five state transitions inside one
 * coalesce window must still produce five frames.
 */
describe('TaskUpdatePublisher taskEvent derivation', () => {
  function setup() {
    const taskManager = new TaskManager()
    const eventBus = new EventBus()
    const scheduled: Array<() => void> = []
    const publisher = new TaskUpdatePublisher(
      { taskManager, eventBus },
      {
        windowMs: 16,
        scheduler: {
          set: (fn) => {
            scheduled.push(fn)
            return scheduled.length
          },
          clear: () => {},
        },
      }
    )
    const events: Array<{ task_id: string; status: string }> = []
    eventBus.on(Events.TaskEvent, (payload: unknown) => {
      events.push(payload as { task_id: string; status: string })
    })
    const snapshots: DownloadTask[][] = []
    eventBus.on(Events.TaskUpdated, (tasks: unknown) => {
      snapshots.push(tasks as DownloadTask[])
    })
    return { taskManager, eventBus, publisher, events, snapshots, scheduled }
  }

  it('emits one immediate frame per transition even inside one coalesce window', () => {
    const { taskManager, publisher, events, snapshots, scheduled } = setup()
    let task = makeDownloadTask({
      id: 't1',
      engineTaskId: 'gid1',
      status: TaskStatus.Queued,
      routePhase: null,
    })
    taskManager.add(task)
    publisher.publish() // created
    for (const [status, routePhase] of [
      [TaskStatus.Queued, 'resolving'],
      [TaskStatus.Queued, 'probing'],
      [TaskStatus.Queued, 'routed'],
      [TaskStatus.Completed, 'routed'],
    ] as const) {
      task = { ...task, status, routePhase }
      taskManager.set(task.id, task)
      publisher.publish()
    }
    expect(events.map((e) => e.status)).toEqual([
      'created',
      'resolving',
      'probing',
      'running',
      'done',
    ])
    expect(snapshots).toHaveLength(0) // coalesced into one pending window
    expect(scheduled).toHaveLength(1)
    // Drain the trailing snapshot.
    scheduled[0]()
    expect(snapshots).toHaveLength(1)
  })

  it('dedups same-status rewrites and drops deleted tasks silently', () => {
    const { taskManager, publisher, events } = setup()
    const task = makeDownloadTask({
      id: 't2',
      engineTaskId: 'gid2',
      status: TaskStatus.Downloading,
    })
    taskManager.add(task)
    publisher.publish() // created? no: seeded empty, so first observation emits
    publisher.publish() // same status → no dup
    expect(events.map((e) => e.status)).toEqual(['running'])
    taskManager.remove('t2')
    publisher.publish()
    expect(events.map((e) => e.status)).toEqual(['running'])
  })

  it('pause → resume emits paused then running (no special-case merge)', () => {
    const { taskManager, publisher, events } = setup()
    let task = makeDownloadTask({
      id: 't3',
      engineTaskId: 'gid3',
      status: TaskStatus.Downloading,
      routePhase: 'routed',
    })
    taskManager.add(task)
    publisher.publish()
    task = { ...task, status: TaskStatus.Paused }
    taskManager.set(task.id, task)
    publisher.publish()
    task = { ...task, status: TaskStatus.Downloading }
    taskManager.set(task.id, task)
    publisher.publish()
    expect(events.map((e) => e.status)).toEqual([
      'running',
      'paused',
      'running',
    ])
  })

  it('seedAnnounced absorbs restored tasks without emitting', () => {
    const { taskManager, publisher, events } = setup()
    taskManager.add(
      makeDownloadTask({ id: 'r1', status: TaskStatus.Completed })
    )
    publisher.seedAnnounced()
    publisher.publish()
    expect(events).toHaveLength(0)
  })
})
