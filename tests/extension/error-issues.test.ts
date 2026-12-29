import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ApiError,
  createApi,
  describeError,
  formatErrorBrief,
  formatServerErrorForm,
  formatServerErrorToast,
  MAX_ERROR_ISSUES,
  MAX_ISSUE_MESSAGE_LENGTH,
  MAX_TOAST_TEXT_LENGTH,
  normalizeIssues,
  REJECTED_ERROR_PREFIX,
  SERVER_ERROR_TOAST_FALLBACK,
  VALIDATION_ERROR_PREFIX,
} from '../../packages/chrome-extension/lib/api.js'
import { TaskStore } from '../../packages/chrome-extension/lib/store.js'

const JSON_HEADERS = { 'content-type': 'application/json' }
const URIS_ISSUE = {
  path: 'uris',
  message: 'Invalid input: expected array, received undefined',
}
const FULL_SINGLE =
  'Invalid task create request；uris: Invalid input: expected array, received undefined'

function fakeApiError() {
  return new ApiError('Invalid task create request', {
    kind: 'server',
    status: 500,
    detail: 'Invalid task create request',
    issues: [URIS_ISSUE],
  })
}

describe('extension API error parsing', () => {
  it('keeps the readable engine error in detail/message and leaves code null without a machine code', async () => {
    const api = createApi({
      getPort: () => 8080,
      getToken: () => 'token',
      timeoutMs: 500,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: 'Invalid task create request',
            issues: [URIS_ISSUE],
          }),
          { status: 500, headers: JSON_HEADERS }
        ),
    })

    await expect(
      api.submitTask({ url: 'https://a/b', saveDir: '/d' })
    ).rejects.toMatchObject({
      kind: 'server',
      status: 500,
      code: null,
      detail: 'Invalid task create request',
      message: 'Invalid task create request',
      issues: [URIS_ISSUE],
    })
  })

  it('parses the engine machine code into ApiError.code and keeps the sentence in detail', async () => {
    const api = createApi({
      getPort: () => 8080,
      getToken: () => 'token',
      timeoutMs: 500,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error:
              'Task t-1 cannot be retried: required inputs are unavailable',
            code: 'TASK_NOT_RETRYABLE',
          }),
          { status: 500, headers: JSON_HEADERS }
        ),
    })

    await expect(api.resumeTask('t-1')).rejects.toMatchObject({
      kind: 'server',
      status: 500,
      code: 'TASK_NOT_RETRYABLE',
      detail: 'Task t-1 cannot be retried: required inputs are unavailable',
      message: 'Task t-1 cannot be retried: required inputs are unavailable',
    })
  })

  it('leaves issues empty for semantic errors without an issues array', async () => {
    const api = createApi({
      getPort: () => 8080,
      getToken: () => 'token',
      timeoutMs: 500,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: 'Invalid download name' }), {
          status: 500,
          headers: JSON_HEADERS,
        }),
    })

    await expect(
      api.submitTask({ url: 'https://a/b', saveDir: '/d' })
    ).rejects.toMatchObject({
      kind: 'server',
      code: null,
      detail: 'Invalid download name',
      issues: [],
    })
  })

  it('normalizes issues to at most 10 entries with 200-char messages', () => {
    const raw = Array.from({ length: 15 }, (_, index) => ({
      path: `headers.${index}.name`,
      message: 'x'.repeat(250),
    }))
    const issues = normalizeIssues(raw)

    expect(issues).toHaveLength(MAX_ERROR_ISSUES)
    expect(issues[0]?.message).toHaveLength(MAX_ISSUE_MESSAGE_LENGTH)
    expect(issues[0]?.message.endsWith('…')).toBe(true)
    expect(normalizeIssues([null, { path: 1, message: 2 }, {}])).toEqual([])
    expect(normalizeIssues(undefined)).toEqual([])
  })

  it('exposes issues, machine code and detail through describeError', () => {
    expect(describeError(fakeApiError())).toMatchObject({
      kind: 'server',
      code: null,
      detail: 'Invalid task create request',
      message: 'Invalid task create request',
      issues: [URIS_ISSUE],
    })
    expect(
      describeError(
        new ApiError('Task t cannot be retried', {
          kind: 'server',
          status: 500,
          code: 'TASK_NOT_RETRYABLE',
          detail: 'Task t cannot be retried',
        })
      )
    ).toMatchObject({ code: 'TASK_NOT_RETRYABLE' })
    expect(describeError(null).issues).toEqual([])
  })
})

describe('extension 5xx toast copy', () => {
  it('renders a single issue with the validation prefix and no ellipsis', () => {
    const toast = formatServerErrorToast(fakeApiError())

    expect(toast.text).toBe(
      VALIDATION_ERROR_PREFIX + '：uris: ' + URIS_ISSUE.message
    )
    expect(toast.text.length).toBeLessThanOrEqual(MAX_TOAST_TEXT_LENGTH)
    expect(toast.text.endsWith('…')).toBe(false)
    expect(toast.title).toBe(FULL_SINGLE)
    expect(toast.fullText).toBe(FULL_SINGLE)
    expect(formatServerErrorForm(fakeApiError())).toBe(FULL_SINGLE)
  })

  it('shows the issue count for multiple issues without listing them', () => {
    const toast = formatServerErrorToast({
      error: 'Invalid task create request',
      issues: [URIS_ISSUE, { path: 'headers.0.name', message: 'bad header' }],
    })

    expect(toast.text).toBe(
      VALIDATION_ERROR_PREFIX + '（共 2 处）：uris: ' + URIS_ISSUE.message
    )
    expect(toast.title).toBe(
      'Invalid task create request；uris: ' +
        URIS_ISSUE.message +
        '；headers.0.name: bad header'
    )
    expect(toast.fullText).toBe(toast.title)
    expect(toast.title).not.toContain('+')
  })

  it('marks the count as 10+ when issues hit the engine cap', () => {
    const normalized = normalizeIssues(
      Array.from({ length: 12 }, (_, index) => ({
        path: `headers.${index}.name`,
        message: `bad header ${index}`,
      }))
    )
    expect(normalized).toHaveLength(MAX_ERROR_ISSUES)
    const toast = formatServerErrorToast({
      error: 'Invalid task create request',
      issues: normalized,
    })

    expect(
      toast.text.startsWith(VALIDATION_ERROR_PREFIX + '（共 10+ 处）：')
    ).toBe(true)
    expect(toast.text.length).toBeLessThanOrEqual(MAX_TOAST_TEXT_LENGTH)
    expect(toast.title).toContain('headers.9.name: bad header 9')
    expect(toast.title).not.toContain('10+')
    expect(toast.fullText).toBe(toast.title)
  })

  it('truncates a long first issue at 80 chars while keeping the prefix', () => {
    const toast = formatServerErrorToast({
      error: 'Invalid task create request',
      issues: [{ path: 'headers.0.name', message: 'x'.repeat(180) }],
    })

    expect(
      toast.text.startsWith(VALIDATION_ERROR_PREFIX + '：headers.0.name: ')
    ).toBe(true)
    expect(toast.text).toHaveLength(MAX_TOAST_TEXT_LENGTH)
    expect(toast.text.endsWith('…')).toBe(true)
    expect(toast.title).toContain('x'.repeat(180))
  })

  it('accepts the raw engine response shape ({ error, issues })', () => {
    const raw = {
      error: 'Invalid task create request',
      issues: [URIS_ISSUE],
    }
    const toast = formatServerErrorToast(raw)

    expect(toast.text).toBe(
      VALIDATION_ERROR_PREFIX + '：uris: ' + URIS_ISSUE.message
    )
    expect(toast.title).toBe(FULL_SINGLE)
    expect(toast.fullText).toBe(FULL_SINGLE)
  })

  it('uses 请求被拒绝 in the toast but keeps the raw error in title/form', () => {
    const toast = formatServerErrorToast({ error: 'Invalid download name' })

    expect(toast.text).toBe(REJECTED_ERROR_PREFIX + '：Invalid download name')
    expect(toast.title).toBe('Invalid download name')
    expect(toast.fullText).toBe('Invalid download name')
    expect(formatServerErrorForm({ error: 'Invalid download name' })).toBe(
      'Invalid download name'
    )
  })

  it('never turns a machine error code into the readable toast sentence', () => {
    const toast = formatServerErrorToast({
      code: 'TASK_NOT_RETRYABLE',
      error: 'Task t-1 cannot be retried: required inputs are unavailable',
    })

    expect(toast.text).toBe(
      REJECTED_ERROR_PREFIX +
        '：Task t-1 cannot be retried: required inputs are unavailable'
    )
    expect(toast.title).not.toContain('TASK_NOT_RETRYABLE')
    expect(formatServerErrorToast({ code: 'TASK_NOT_RETRYABLE' }).text).toBe(
      SERVER_ERROR_TOAST_FALLBACK
    )
  })

  it('clips a long semantic toast at 80 but keeps the full error in title/form', () => {
    const longError =
      'Save directory is outside MOTRIX_ALLOWED_SAVE_DIRS: ' +
      'C:/Users/operator/Desktop/' +
      'x'.repeat(120)
    const toast = formatServerErrorToast({ error: longError })

    expect(
      toast.text.startsWith(REJECTED_ERROR_PREFIX + '：Save directory')
    ).toBe(true)
    expect(toast.text).toHaveLength(MAX_TOAST_TEXT_LENGTH)
    expect(toast.text.endsWith('…')).toBe(true)
    expect(toast.title).toBe(longError)
    expect(toast.fullText).toBe(longError)
    expect(formatServerErrorForm({ error: longError })).toBe(longError)
  })

  it('normalizes raw unnormalized issues before formatting', () => {
    const rawIssues = Array.from({ length: 12 }, (_, index) => ({
      path: `f${index}`,
      message: `bad ${index}`,
    }))
    const toast = formatServerErrorToast({
      error: 'Invalid task create request',
      issues: rawIssues,
    })

    expect(
      toast.text.startsWith(VALIDATION_ERROR_PREFIX + '（共 10+ 处）：')
    ).toBe(true)
    expect(toast.title).toContain('f9: bad 9')
    expect(toast.title).not.toContain('f10')
    expect(toast.fullText).toBe(toast.title)
    expect(toast.title.split('；')).toHaveLength(1 + MAX_ERROR_ISSUES)
  })

  it('falls back to the base copy without empty colons when nothing is readable', () => {
    const toast = formatServerErrorToast({})

    expect(toast.text).toBe(SERVER_ERROR_TOAST_FALLBACK)
    expect(toast.title).toBe(SERVER_ERROR_TOAST_FALLBACK)
    expect(toast.fullText).toBe('')
    expect(formatServerErrorForm({})).toBe('')
    expect(
      formatServerErrorToast({ code: 'server_error', message: '服务错误' }).text
    ).toBe(SERVER_ERROR_TOAST_FALLBACK)
    expect(
      formatServerErrorToast(
        describeError(
          new ApiError('HTTP 500', {
            kind: 'server',
            status: 500,
          })
        )
      ).text
    ).toBe(SERVER_ERROR_TOAST_FALLBACK)
  })

  it('formats 4xx form briefs without empty text', () => {
    expect(formatErrorBrief(fakeApiError())).toBe(
      'Invalid task create request：uris: Invalid input: expected array, received undefined'
    )
    expect(formatErrorBrief({}, 'bad_request')).toBe('bad_request')
    expect(formatErrorBrief({ detail: 'fallback detail' })).toBe(
      'fallback detail'
    )
  })
})

describe('popup/sidepanel wiring', () => {
  const read = (rel: string) =>
    readFileSync(
      new URL(`../../packages/chrome-extension/${rel}`, import.meta.url),
      'utf8'
    )

  it('keeps the full 5xx text in the popup form and the toast title', () => {
    const popup = read('popup.js')
    const sidepanel = read('sidepanel.js')

    expect(popup).toContain('setFormMsg(formatServerErrorForm(err))')
    expect(popup).toContain(
      'showToast(s.toast.text, s.toast.tone, s.toast.title)'
    )
    expect(sidepanel).toContain(
      'showToast(s.toast.text, s.toast.tone, s.toast.title)'
    )
  })
})

describe('TaskStore 5xx toasts', () => {
  it('emits the validation copy and full title from submit()', async () => {
    const store = new TaskStore({ view: 'popup' })
    store.api = {
      submitTask: async () => {
        throw fakeApiError()
      },
    }

    const result = await store.submit({ url: 'https://a/b', saveDir: '/d' })

    expect(result.ok).toBe(false)
    expect(result.error.kind).toBe('server')
    expect(store.toast?.tone).toBe('error')
    expect(store.toast?.text).toBe(
      VALIDATION_ERROR_PREFIX + '：uris: ' + URIS_ISSUE.message
    )
    expect(store.toast?.title).toBe(FULL_SINGLE)
  })

  it('emits the same copy from _handleFailure and _command', async () => {
    const store = new TaskStore({ view: 'popup' })
    store.api = {
      pauseTask: async () => {
        throw fakeApiError()
      },
    }

    store._handleFailure(
      new ApiError('Invalid download name', {
        kind: 'server',
        status: 500,
        detail: 'Invalid download name',
      })
    )
    expect(store.toast?.text).toBe(
      REJECTED_ERROR_PREFIX + '：Invalid download name'
    )
    expect(store.toast?.title).toBe('Invalid download name')

    const result = await store._command('task-1', 'pause')
    expect(result.ok).toBe(false)
    expect(store.toast?.text).toBe(
      VALIDATION_ERROR_PREFIX + '：uris: ' + URIS_ISSUE.message
    )
    expect(store.toast?.title).toBe(FULL_SINGLE)
  })
})
