import { describe, expect, it } from 'vitest'
import {
  ApiError,
  createApi,
  describeError,
  formatErrorBrief,
  formatServerErrorToast,
  MAX_ERROR_ISSUES,
  MAX_ISSUE_MESSAGE_LENGTH,
  MAX_TOAST_TEXT_LENGTH,
  normalizeIssues,
  SERVER_ERROR_TOAST_BASE,
} from '../../packages/chrome-extension/lib/api.js'
import { TaskStore } from '../../packages/chrome-extension/lib/store.js'

const JSON_HEADERS = { 'content-type': 'application/json' }

function fakeApiError() {
  return new ApiError('Invalid task create request', {
    kind: 'server',
    status: 500,
    code: 'Invalid task create request',
    issues: [
      {
        path: 'uris',
        message: 'Invalid input: expected array, received undefined',
      },
    ],
  })
}

describe('extension API error parsing', () => {
  it('keeps the readable engine error in code/message and carries issues', async () => {
    const api = createApi({
      getPort: () => 8080,
      getToken: () => 'token',
      timeoutMs: 500,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: 'Invalid task create request',
            issues: [
              {
                path: 'uris',
                message: 'Invalid input: expected array, received undefined',
              },
            ],
          }),
          { status: 500, headers: JSON_HEADERS }
        ),
    })

    await expect(
      api.submitTask({ url: 'https://a/b', saveDir: '/d' })
    ).rejects.toMatchObject({
      kind: 'server',
      status: 500,
      code: 'Invalid task create request',
      message: 'Invalid task create request',
      issues: [
        {
          path: 'uris',
          message: 'Invalid input: expected array, received undefined',
        },
      ],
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
      code: 'Invalid download name',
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

  it('exposes issues and code through describeError', () => {
    expect(describeError(fakeApiError())).toMatchObject({
      kind: 'server',
      code: 'Invalid task create request',
      message: 'Invalid task create request',
      issues: [
        {
          path: 'uris',
          message: 'Invalid input: expected array, received undefined',
        },
      ],
    })
    expect(describeError(null).issues).toEqual([])
  })
})

describe('extension error text formatting', () => {
  it('builds a bounded 5xx toast with the first issue and full title', () => {
    const toast = formatServerErrorToast(fakeApiError())

    expect(toast.text.startsWith(SERVER_ERROR_TOAST_BASE + '：')).toBe(true)
    expect(toast.text).toContain('Invalid task create request')
    expect(toast.text).toContain('uris: Invalid input')
    expect(toast.text.length).toBeLessThanOrEqual(MAX_TOAST_TEXT_LENGTH)
    expect(toast.text.endsWith('…')).toBe(true)
    expect(toast.title).toContain(
      'uris: Invalid input: expected array, received undefined'
    )
  })

  it('falls back to the engine error sentence when there are no issues', () => {
    const toast = formatServerErrorToast({ code: 'Invalid download name' })

    expect(toast.text).toBe(SERVER_ERROR_TOAST_BASE + '：Invalid download name')
    expect(toast.title).toBe(toast.text)
  })

  it('keeps the base copy when no readable error text is available', () => {
    expect(formatServerErrorToast({}).text).toBe(SERVER_ERROR_TOAST_BASE)
    expect(
      formatServerErrorToast({ code: 'server_error', message: '服务错误' }).text
    ).toBe(SERVER_ERROR_TOAST_BASE)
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

describe('TaskStore 5xx toasts', () => {
  it('emits the error summary and full title from submit()', async () => {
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
    expect(store.toast?.text.startsWith(SERVER_ERROR_TOAST_BASE + '：')).toBe(
      true
    )
    expect(store.toast?.text).toContain('uris: Invalid input')
    expect(store.toast?.title).toContain(
      'uris: Invalid input: expected array, received undefined'
    )
  })

  it('emits the same shape from _handleFailure and _command', async () => {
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
        code: 'Invalid download name',
      })
    )
    expect(store.toast?.text).toBe(
      SERVER_ERROR_TOAST_BASE + '：Invalid download name'
    )
    expect(store.toast?.title).toBe(store.toast?.text)

    const result = await store._command('task-1', 'pause')
    expect(result.ok).toBe(false)
    expect(store.toast?.text).toContain('uris: Invalid input')
    expect(store.toast?.title).toContain(
      'uris: Invalid input: expected array, received undefined'
    )
  })
})
