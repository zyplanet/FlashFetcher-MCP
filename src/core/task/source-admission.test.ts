import { AppError, ErrorCode } from '@shared/errors'
import { describe, expect, it } from 'vitest'
import { admitTaskCreateRequest } from './source-admission'

function rejection(input: unknown): AppError {
  try {
    admitTaskCreateRequest(input)
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('expected admitTaskCreateRequest to reject')
}

describe('admitTaskCreateRequest', () => {
  it('accepts an http request that omits saveDir', () => {
    const request = admitTaskCreateRequest({
      type: 'http',
      uris: ['https://example.com/f.zip'],
    })
    expect(request.type).toBe('http')
    expect(request.saveDir).toBeUndefined()
  })

  it('reports field-level issues for a missing field', () => {
    const error = rejection({ type: 'http' })

    expect(error.code).toBe(ErrorCode.IpcInvalidPayload)
    expect(error.message).toBe('Invalid task create request')
    expect(error.issues).toEqual([
      expect.objectContaining({ path: 'uris', message: expect.any(String) }),
    ])
    expect(error.issues?.[0]?.message.length).toBeGreaterThan(0)
  })

  it('reports a path for a nested invalid field', () => {
    const error = rejection({
      type: 'http',
      uris: ['https://example.com/f.zip'],
      headers: [{ name: 'bad header', value: 'ok' }],
    })

    expect(error.issues?.map((issue) => issue.path)).toEqual(['headers.0.name'])
  })

  it('still rejects an empty saveDir with a saveDir issue', () => {
    const error = rejection({
      type: 'http',
      uris: ['https://example.com/f.zip'],
      saveDir: '',
    })

    expect(error.issues?.map((issue) => issue.path)).toEqual(['saveDir'])
  })

  it('keeps filename validation behavior', () => {
    expect(() =>
      admitTaskCreateRequest({
        type: 'http',
        uris: ['https://example.com/f.zip'],
        filename: 'folder/file',
      })
    ).toThrow('Invalid download name')
  })

  it('keeps sha256 validation behavior', () => {
    const error = rejection({
      type: 'http',
      uris: ['https://example.com/f.zip'],
      sha256Expected: 'abc123',
    })

    expect(error.code).toBe(ErrorCode.IpcInvalidPayload)
    expect(error.issues?.map((issue) => issue.path)).toEqual(['sha256Expected'])
  })

  it('bounds the number and length of reported issues', () => {
    const error = rejection({
      type: 'http',
      uris: ['https://example.com/f.zip'],
      headers: Array.from({ length: 15 }, (_, index) => ({
        name: `bad header ${index}`,
        value: 'ok',
      })),
    })

    expect(error.issues).toHaveLength(10)
    for (const issue of error.issues ?? []) {
      expect(issue.message.length).toBeLessThanOrEqual(200)
    }
  })
})
