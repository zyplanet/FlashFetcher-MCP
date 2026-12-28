import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ApiError,
  CREATE_TASK_TIMEOUT_MS,
  createApi,
  DEFAULT_TIMEOUT_MS,
} from '../../packages/chrome-extension/lib/api.js'
import {
  COMMAND_TIMEOUT_TOAST,
  CONN,
  POLL_TIMEOUT_COOLDOWN_MS,
  POLL_TIMEOUT_TOAST,
  TaskStore,
} from '../../packages/chrome-extension/lib/store.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function hangingFetch() {
  const calls: Array<{ url: string; signal?: AbortSignal }> = []
  const fetchImpl = (url: string, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      calls.push({ url, signal: init?.signal })
      const fail = () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      if (init?.signal?.aborted) fail()
      else init?.signal?.addEventListener('abort', fail)
    })
  return { fetchImpl, calls }
}

function timeoutError(message = 'request timed out') {
  return new ApiError(message, { kind: 'timeout', message: 'timeout' })
}

describe('api timeout classification', () => {
  it('maps AbortError to timeout and other fetch failures to offline', async () => {
    vi.useFakeTimers()
    const hanging = hangingFetch()
    const api = createApi({
      getPort: () => 8080,
      getToken: () => 'token',
      fetchImpl: hanging.fetchImpl,
    })

    const pending = api.listTasks()
    const assertion = expect(pending).rejects.toMatchObject({
      kind: 'timeout',
      message: 'request timed out',
    })
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS)
    await assertion

    const offlineApi = createApi({
      getPort: () => 8080,
      getToken: () => 'token',
      fetchImpl: async () => {
        throw new TypeError('fetch failed')
      },
    })
    await expect(offlineApi.listTasks()).rejects.toMatchObject({
      kind: 'offline',
    })
  })

  it('gives submitTask 60s while queries stay at 10s', async () => {
    vi.useFakeTimers()
    const hanging = hangingFetch()
    const api = createApi({
      getPort: () => 8080,
      getToken: () => 'token',
      fetchImpl: hanging.fetchImpl,
    })

    let settled = false
    const submit = api.submitTask({ url: 'https://a/b', saveDir: '/d' })
    submit.catch(() => {
      settled = true
    })

    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(
      CREATE_TASK_TIMEOUT_MS - DEFAULT_TIMEOUT_MS - 1
    )
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(submit).rejects.toMatchObject({ kind: 'timeout' })
  })
})

describe('store timeout handling', () => {
  function makeStore() {
    const store = new TaskStore({ view: 'popup' })
    store.conn = CONN.LIVE
    return store
  }

  it('keeps conn LIVE and toasts only after 3 consecutive poll timeouts with 60s cooldown', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'))
    const store = makeStore()

    store._handleFailure(timeoutError(), { countPollTimeout: true })
    expect(store.conn).toBe(CONN.LIVE)
    expect(store.lastError).toMatchObject({
      kind: 'timeout',
      message: 'timeout',
    })
    expect(store.toast).toBeNull()

    store._handleFailure(timeoutError(), { countPollTimeout: true })
    expect(store.toast).toBeNull()

    store._handleFailure(timeoutError(), { countPollTimeout: true })
    expect(store.conn).toBe(CONN.LIVE)
    expect(store.toast).toMatchObject({
      text: POLL_TIMEOUT_TOAST,
      tone: 'error',
    })
    const firstKey = store.toast.key

    store._handleFailure(timeoutError(), { countPollTimeout: true })
    expect(store.toast.key).toBe(firstKey)

    vi.setSystemTime(Date.now() + POLL_TIMEOUT_COOLDOWN_MS)
    store._handleFailure(timeoutError(), { countPollTimeout: true })
    expect(store.toast.key).toBeGreaterThan(firstKey)
  })

  it('schedules a retry when initial alignment times out without going offline', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'))
    const store = makeStore()
    store.conn = CONN.SYNCING
    store.settings = { ...store.settings, token: 'token' }
    store.api = {
      health: async () => ({ ok: true, status: 'ready', epoch: 'epoch-1' }),
      listTasks: async () => {
        throw timeoutError()
      },
    }
    try {
      await store._probe()
      expect(store.conn).toBe(CONN.SYNCING)
      expect(store.lastError).toMatchObject({ kind: 'timeout' })
      expect(store._healthTimer).not.toBeNull()
    } finally {
      store.stop()
      vi.useRealTimers()
    }
  })

  it('does not count non-poll timeouts', () => {
    const store = makeStore()
    for (let index = 0; index < 5; index += 1)
      store._handleFailure(timeoutError())
    expect(store.toast).toBeNull()
    expect(store.conn).toBe(CONN.LIVE)
  })

  it('resets the poll counter after a successful poll and counts detail polls too', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'))
    const store = makeStore()
    const running = { task_id: 't1', id: 't1', status: 'running', createdAt: 1 }
    store.tasks.set('t1', running)
    store.order = ['t1']
    store.api = {
      listTasks: async () => {
        throw timeoutError()
      },
      getTask: async () => {
        throw timeoutError()
      },
    }
    try {
      await store._pollList()
      await store._pollList()
      store.detailId = 't1'
      await store._pollDetail()
      expect(store.toast).toMatchObject({ text: POLL_TIMEOUT_TOAST })

      store.api = { listTasks: async () => [] }
      await store._pollList()
      expect(store._pollTimeoutCount).toBe(0)

      store.tasks.set('t1', running)
      store.order = ['t1']
      store.api = {
        listTasks: async () => {
          throw timeoutError()
        },
      }
      await store._pollList()
      await store._pollList()
      expect(store.toast.text).toBe(POLL_TIMEOUT_TOAST)
      expect(store._pollTimeoutCount).toBe(2)
    } finally {
      store.stop()
      vi.useRealTimers()
    }
  })

  it('submit timeout returns kind timeout without going offline or toasting', async () => {
    const store = makeStore()
    store.api = {
      submitTask: async () => {
        throw timeoutError()
      },
    }
    const result = await store.submit({ url: 'https://a/b', saveDir: '/d' })
    expect(result.ok).toBe(false)
    expect(result.error.kind).toBe('timeout')
    expect(store.conn).toBe(CONN.LIVE)
    expect(store.toast).toBeNull()
  })

  it('command timeout toasts 操作超时 with the raw message as title', async () => {
    const store = makeStore()
    store.api = {
      pauseTask: async () => {
        throw timeoutError()
      },
    }
    const result = await store._command('t1', 'pause')
    expect(result.ok).toBe(false)
    expect(store.conn).toBe(CONN.LIVE)
    expect(store.toast).toMatchObject({
      text: COMMAND_TIMEOUT_TOAST,
      tone: 'error',
      title: 'request timed out',
    })
  })
})

describe('popup timeout wiring', () => {
  it('keeps the timeout form message before the offline branch and toggles the button copy', () => {
    const popup = readFileSync(
      new URL('../../packages/chrome-extension/popup.js', import.meta.url),
      'utf8'
    )
    expect(popup).toContain('请求超时：任务可能已创建，请先查看任务列表。')
    expect(popup.indexOf("err.kind === 'timeout'")).toBeLessThan(
      popup.indexOf("err.kind === 'offline'")
    )
    expect(popup).toContain("dom.submitBtn.textContent = '提交中…'")
    expect(popup).toContain("dom.submitBtn.textContent = '下载'")
    expect(popup).toContain(
      "input.addEventListener('input', () => setFormMsg(''))"
    )
  })
})
