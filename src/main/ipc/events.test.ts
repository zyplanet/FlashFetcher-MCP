import { EventBus } from '@core/events/event-bus'
import { ReplayableEventLog } from '@core/events/replayable-event-log'
import { Events } from '@shared/protocol/events'
import {
  getHiddenNotificationKinds,
  NotificationKinds,
} from '@shared/types/notification'
import { describe, expect, it, vi } from 'vitest'
import type { WindowManager } from '../window/window-manager'
import { setupEventForwarding } from './events'

function createFakeWindow(isDestroyed = false, isLoading = false) {
  return {
    isDestroyed: vi.fn(() => isDestroyed),
    webContents: {
      send: vi.fn(),
      isLoading: vi.fn(() => isLoading),
      once: vi.fn(),
    },
  }
}

function createWindowManager(
  mainWin: ReturnType<typeof createFakeWindow> | null = null,
  addTaskWin: ReturnType<typeof createFakeWindow> | null = null
): WindowManager {
  return {
    get: vi.fn((id: string) => {
      if (id === 'main') return mainWin
      if (id === 'add-task') return addTaskWin
      return null
    }),
    broadcast: vi.fn(),
    open: vi.fn(),
    show: vi.fn(),
    close: vi.fn(),
    getAllWindows: vi.fn(() => []),
    getWindowIdBySender: vi.fn(),
    precreate: vi.fn(),
  } as unknown as WindowManager
}

describe('setupEventForwarding', () => {
  it('silences only hidden task events in renderers while preserving native subscribers and live preference changes', () => {
    const eventBus = new EventBus()
    const wm = createWindowManager()
    const preferences = {
      notifyInAppOnComplete: false,
      notifyInAppOnError: false,
    }
    setupEventForwarding(eventBus, wm, vi.fn(), () =>
      getHiddenNotificationKinds(preferences)
    )
    const nativeSubscriber = vi.fn()
    eventBus.on(Events.NotificationAdded, nativeSubscriber)
    for (const kind of [
      NotificationKinds.TaskComplete,
      NotificationKinds.TaskError,
    ]) {
      eventBus.emit(Events.NotificationAdded, { kind })
    }
    expect(wm.broadcast).not.toHaveBeenCalled()
    expect(nativeSubscriber).toHaveBeenCalledTimes(2)
    for (const kind of [
      NotificationKinds.EngineFailure,
      NotificationKinds.EngineCompatibility,
      'unknown-alert',
    ]) {
      eventBus.emit(Events.NotificationAdded, { kind })
      expect(wm.broadcast).toHaveBeenCalledWith(Events.NotificationAdded, {
        kind,
      })
    }
    eventBus.emit(Events.NotificationsChanged)
    expect(wm.broadcast).toHaveBeenCalledWith(Events.NotificationsChanged)
    preferences.notifyInAppOnError = true
    eventBus.emit(Events.NotificationAdded, {
      kind: NotificationKinds.TaskError,
    })
    expect(wm.broadcast).toHaveBeenLastCalledWith(Events.NotificationAdded, {
      kind: NotificationKinds.TaskError,
    })
  })

  it('broadcasts locale changes to every managed window', () => {
    const eventBus = new EventBus()
    const wm = createWindowManager()

    setupEventForwarding(eventBus, wm, vi.fn())
    eventBus.emit(Events.LocaleChanged, { language: 'zh-CN' })

    expect(wm.broadcast).toHaveBeenCalledWith(Events.LocaleChanged, {
      language: 'zh-CN',
    })
  })

  describe('NavigateTo', () => {
    it('shows main and forwards NavigateTo when its renderer is loaded', () => {
      vi.useFakeTimers()
      const eventBus = new EventBus()
      const mainWin = createFakeWindow(false, false)
      const wm = createWindowManager(mainWin)

      setupEventForwarding(eventBus, wm, vi.fn())
      eventBus.emit(
        Events.NavigateTo as Parameters<typeof eventBus.emit>[0],
        '/settings'
      )

      expect(wm.show).toHaveBeenCalledWith('main')
      vi.advanceTimersByTime(100)
      expect(mainWin.webContents.send).toHaveBeenCalledExactlyOnceWith(
        Events.NavigateTo,
        '/settings'
      )
      vi.useRealTimers()
    })

    it('shows main but tolerates a legal gate that leaves it unavailable', () => {
      const eventBus = new EventBus()
      const wm = createWindowManager(null)

      setupEventForwarding(eventBus, wm, vi.fn())

      expect(() => {
        eventBus.emit(
          Events.NavigateTo as Parameters<typeof eventBus.emit>[0],
          '/settings'
        )
      }).not.toThrow()
      expect(wm.show).toHaveBeenCalledWith('main')
    })

    it('does not send NavigateTo when main window is destroyed', () => {
      const eventBus = new EventBus()
      const mainWin = createFakeWindow(true)
      const wm = createWindowManager(mainWin)

      setupEventForwarding(eventBus, wm, vi.fn())
      eventBus.emit(
        Events.NavigateTo as Parameters<typeof eventBus.emit>[0],
        '/settings'
      )

      expect(wm.show).toHaveBeenCalledWith('main')
      expect(mainWin.webContents.send).not.toHaveBeenCalled()
    })

    it('delegates cold navigation to the consumer readiness coordinator', () => {
      const eventBus = new EventBus()
      const mainWin = createFakeWindow(false, true)
      const wm = createWindowManager(mainWin)
      const deliver = vi.fn()
      setupEventForwarding(eventBus, wm, vi.fn(), () => [], {
        deliver,
        settleMagnetSelection: vi.fn(),
      })
      eventBus.emit(Events.NavigateTo, '/downloads/all')
      expect(deliver).toHaveBeenCalledWith(
        'main',
        Events.NavigateTo,
        '/downloads/all'
      )
      expect(mainWin.webContents.send).not.toHaveBeenCalled()
    })
  })

  it('offers each valid metadata event to the desktop picker queue', () => {
    const eventBus = new EventBus()
    const offer = vi.fn()
    const windows = createWindowManager()
    setupEventForwarding(eventBus, windows, offer)
    const selection = {
      taskId: 'first',
      magnetUri: 'magnet:?xt=urn:btih:x',
      meta: { name: 'file', infoHash: 'a'.repeat(40), totalSize: 1, files: [] },
      torrentBase64: 'YQ==',
      saveDir: '/downloads',
    }
    eventBus.emit(Events.MagnetFileSelection, {})
    eventBus.emit(Events.MagnetFileSelection, selection)
    expect(offer).toHaveBeenCalledExactlyOnceWith(selection)
    expect(windows.broadcast).not.toHaveBeenCalled()
  })
})

describe('setupEventForwarding (replay envelope)', () => {
  function harness(withLog: boolean) {
    const eventBus = new EventBus()
    const wm = createWindowManager()
    const log = new ReplayableEventLog('abcdef01')
    setupEventForwarding(
      eventBus,
      wm,
      vi.fn(),
      () => [],
      undefined,
      withLog ? log : undefined
    )
    return { eventBus, wm, log }
  }

  it('stamps logged channels with a trailing {id,seq,epoch} and contiguous seq', () => {
    const { eventBus, wm, log } = harness(true)
    eventBus.emit(Events.TaskEvent, { task_id: 't1', status: 'created' })
    eventBus.emit(Events.ProbeEvent, { ok: true })
    eventBus.emit(Events.RouteEvent, { reason: 'initial_select' })
    const broadcast = wm.broadcast as unknown as ReturnType<typeof vi.fn>
    expect(broadcast).toHaveBeenCalledTimes(3)
    const calls = broadcast.mock.calls as unknown[][]
    expect(calls[0][0]).toBe(Events.TaskEvent)
    expect(calls[0][1]).toEqual({ task_id: 't1', status: 'created' })
    expect(calls[0][2]).toEqual({ id: 'abcdef01-1', seq: 1, epoch: 'abcdef01' })
    expect((calls[1][2] as { seq: number }).seq).toBe(2)
    expect((calls[2][2] as { id: string; seq: number }).id).toBe('abcdef01-3')
    expect((calls[2][2] as { seq: number }).seq).toBe(3)
    expect(log.latestSeq).toBe(3)
  })

  it('leaves non-logged channels untouched (same arity, no envelope, no seq)', () => {
    const { eventBus, wm, log } = harness(true)
    eventBus.emit(Events.TaskUpdated, [{ id: 'a' }])
    eventBus.emit(Events.StatsUpdated, { downloadSpeed: 1 })
    const broadcast = wm.broadcast as unknown as ReturnType<typeof vi.fn>
    const calls = broadcast.mock.calls as unknown[][]
    expect(calls[0]).toEqual([Events.TaskUpdated, [{ id: 'a' }]])
    expect(calls[1]).toEqual([Events.StatsUpdated, { downloadSpeed: 1 }])
    expect(log.latestSeq).toBe(0)
    eventBus.emit(Events.TaskEvent, { task_id: 't2', status: 'running' })
    const last = broadcast.mock.calls.at(-1) as unknown[]
    expect((last[2] as { seq: number }).seq).toBe(1)
  })

  it('without a replay log the behaviour is unchanged', () => {
    const { eventBus, wm } = harness(false)
    eventBus.emit(Events.TaskEvent, { task_id: 't1', status: 'created' })
    eventBus.emit(Events.TaskUpdated, [])
    const calls = (wm.broadcast as unknown as ReturnType<typeof vi.fn>).mock
      .calls as unknown[][]
    expect(calls[0]).toEqual([
      Events.TaskEvent,
      { task_id: 't1', status: 'created' },
    ])
    expect(calls[1]).toEqual([Events.TaskUpdated, []])
  })

  it('magnet selection and notification filters still short-circuit', () => {
    const eventBus = new EventBus()
    const wm = createWindowManager()
    const log = new ReplayableEventLog('abcdef01')
    setupEventForwarding(
      eventBus,
      wm,
      vi.fn(),
      () => [NotificationKinds.TaskComplete],
      undefined,
      log
    )
    eventBus.emit(Events.MagnetFileSelection, { taskId: 't1' })
    eventBus.emit(Events.NotificationAdded, {
      kind: NotificationKinds.TaskComplete,
    })
    expect(wm.broadcast).not.toHaveBeenCalled()
    expect(log.latestSeq).toBe(0)
  })
})
