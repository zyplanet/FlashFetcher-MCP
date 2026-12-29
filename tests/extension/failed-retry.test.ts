import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  ApiError,
  REJECTED_ERROR_PREFIX,
} from '../../packages/chrome-extension/lib/api.js'
import { TaskStore } from '../../packages/chrome-extension/lib/store.js'
import {
  COMMAND_ERROR_COPY,
  commandErrorToast,
  hasRetainedPartial,
  retainedNote,
  STATE_META,
} from '../../packages/chrome-extension/lib/ui.js'

function view(over = {}) {
  return {
    task_id: 't1',
    status: 'failed',
    url: 'https://a/b.bin',
    dest: '/d/b.bin',
    filename: 'b.bin',
    bytes_total: 8388608,
    bytes_payload: 1048576,
    error_code: 'network_error',
    error_message: 'Got EOF from the server.',
    exit_code: 3,
    route: 'direct',
    slow: false,
    verified: 'none',
    range_ignored: false,
    identity_strength: 'none',
    sha256_expected: null,
    created_at: 1,
    finished_at: 2,
    ...over,
  }
}

function makeStore() {
  const store = new TaskStore({ view: 'sidepanel' })
  store.tasks.set('t1', view())
  store.order = ['t1']
  return store
}

describe('failed-state retention contract (ui.js)', () => {
  it('exposes retry + copy_error with the static partial bar', () => {
    expect(STATE_META.failed.actions).toEqual(['retry', 'copy_error'])
    expect(STATE_META.failed.bar).toBe('partial')
    expect(STATE_META.failed.spinner).toBe(false)
  })

  it('hasRetainedPartial is driven only by failed status and bytes_payload > 0', () => {
    expect(hasRetainedPartial({ status: 'failed', bytes_payload: 1 })).toBe(
      true
    )
    expect(hasRetainedPartial({ status: 'failed', bytes_payload: 0 })).toBe(
      false
    )
    expect(
      hasRetainedPartial({ status: 'failed', bytes_payload: undefined })
    ).toBe(false)
    expect(hasRetainedPartial({ status: 'paused', bytes_payload: 100 })).toBe(
      false
    )
    expect(hasRetainedPartial(null)).toBe(false)
  })

  it('hasRetainedPartial reads only status and bytes_payload', () => {
    const touched: string[] = []
    const task = new Proxy(
      {
        status: 'failed',
        bytes_payload: 5,
        error_message: 'TASK_NOT_RETRYABLE',
      },
      {
        get(target, prop: string | symbol) {
          if (typeof prop === 'string') touched.push(prop)
          return (target as Record<string | symbol, unknown>)[prop]
        },
      }
    )
    expect(hasRetainedPartial(task)).toBe(true)
    expect([...new Set(touched)].sort()).toEqual(['bytes_payload', 'status'])
  })

  it('retainedNote formats the kept size or stays null', () => {
    expect(retainedNote(view({ bytes_payload: 1048576 }))).toBe('已保留 1.0 MB')
    expect(retainedNote(view({ bytes_payload: 0 }))).toBeNull()
  })

  it('commandErrorToast maps TASK_NOT_RETRYABLE and ignores unknown codes', () => {
    expect(COMMAND_ERROR_COPY.TASK_NOT_RETRYABLE).toBe(
      '该任务无法重试：缺少原始链接或临时文件已被清理，请重新提交下载'
    )
    expect(
      commandErrorToast({
        code: 'TASK_NOT_RETRYABLE',
        message: 'Task t failed',
      })
    ).toEqual({
      text: COMMAND_ERROR_COPY.TASK_NOT_RETRYABLE,
      tone: 'error',
      title: 'Task t failed',
    })
    expect(commandErrorToast({ code: 'TASK_NOT_FOUND' })).toBeNull()
    expect(commandErrorToast({ code: null })).toBeNull()
    expect(commandErrorToast(null)).toBeNull()
  })
})

describe('TaskStore resume toasts', () => {
  it('toasts the resumed percentage when the failed task had a retained partial', async () => {
    const store = makeStore()
    store.api = {
      resumeTask: async () => ({ ok: true }),
      getTask: async () => ({
        id: 't1',
        status: 'downloading',
        totalBytes: 8388608,
        downloadedBytes: 1048576,
      }),
    }
    const result = await store.resumeTask('t1')
    expect(result.ok).toBe(true)
    expect(store.toast).toMatchObject({
      text: '已从断点继续下载（13%）',
      tone: 'info',
    })
  })

  it('omits the percentage when the total size is unknown', async () => {
    const store = makeStore()
    store.tasks.set('t1', view({ bytes_total: 0 }))
    store.api = {
      resumeTask: async () => ({ ok: true }),
      getTask: async () => ({ id: 't1', status: 'downloading' }),
    }
    await store.resumeTask('t1')
    expect(store.toast).toMatchObject({
      text: '已从断点继续下载',
      tone: 'info',
    })
  })

  it('toasts the re-add copy when the failed task had no bytes on disk', async () => {
    const store = makeStore()
    store.tasks.set('t1', view({ bytes_payload: 0 }))
    store.api = {
      resumeTask: async () => ({ ok: true }),
      getTask: async () => ({ id: 't1', status: 'downloading' }),
    }
    await store.resumeTask('t1')
    expect(store.toast).toMatchObject({
      text: '未找到可续传的进度，已重新开始下载',
      tone: 'info',
    })
  })

  it('uses the command-error copy for TASK_NOT_RETRYABLE and refreshes the row', async () => {
    const store = makeStore()
    const getTask = vi
      .fn()
      .mockResolvedValue({ id: 't1', status: 'error', totalBytes: 8388608 })
    store.api = {
      resumeTask: async () => {
        throw new ApiError('Task t1 cannot be retried', {
          kind: 'server',
          status: 500,
          code: 'TASK_NOT_RETRYABLE',
          detail: 'Task t1 cannot be retried',
        })
      },
      getTask,
    }
    const result = await store.resumeTask('t1')
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
    expect(store.toast).toMatchObject({
      text: COMMAND_ERROR_COPY.TASK_NOT_RETRYABLE,
      tone: 'error',
      title: 'Task t1 cannot be retried',
    })
    expect(getTask).toHaveBeenCalledWith('t1')
    expect(store.tasks.get('t1')?.bytes_payload).toBe(0)
  })

  it('keeps the generic 5xx toast for other machine codes', async () => {
    const store = makeStore()
    store.api = {
      resumeTask: async () => {
        throw new ApiError('Task t1 is busy', {
          kind: 'server',
          status: 500,
          code: 'TASK_BUSY',
          detail: 'Task t1 is busy',
        })
      },
    }
    await store.resumeTask('t1')
    expect(store.toast).toMatchObject({
      text: `${REJECTED_ERROR_PREFIX}：Task t1 is busy`,
      tone: 'error',
    })
  })
})

describe('extended failed-row wiring', () => {
  const read = (rel: string) =>
    readFileSync(
      new URL(`../../packages/chrome-extension/${rel}`, import.meta.url),
      'utf8'
    )

  it('sidepanel renders the retry button and static bar only for retained partials', () => {
    const sidepanel = read('sidepanel.js')
    expect(sidepanel).toContain('hasRetainedPartial')
    expect(sidepanel).toContain("meta.actions.indexOf('retry') !== -1")
    expect(sidepanel).toContain(
      "meta.bar === 'partial' && hasRetainedPartial(task)"
    )
    expect(sidepanel).toContain("'从已下载的 '")
    expect(sidepanel).toContain('store.resumeTask(task.task_id)')
  })

  it('popup appends the retained note to failed rows', () => {
    const popup = read('popup.js')
    expect(popup).toContain('retainedNote')
    expect(popup).toContain("if (note) extra.push(h('span'")
  })

  it('the error-tone progress fill reuses the frozen --error token', () => {
    const css = read('styles.css')
    expect(css).toContain(
      '.progress-fill.tone-error {\n  background: var(--error);\n}'
    )
  })
})
