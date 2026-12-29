import { describe, expect, it } from 'vitest'
import { createRpc, RpcError } from '../../packages/mcp-server/lib/rpc.js'

const JSON_HEADERS = { 'content-type': 'application/json' }

function rpcReturning(body: unknown) {
  return createRpc({
    baseUrl: 'http://127.0.0.1:8080',
    getToken: () => 'token',
    fetchImpl: async () =>
      new Response(JSON.stringify(body), {
        status: 500,
        headers: JSON_HEADERS,
      }),
  })
}

describe('MCP rpc command error codes', () => {
  it('prefixes TASK_NOT_RETRYABLE onto server_error messages and keeps the 5-value enum', async () => {
    const rpc = rpcReturning({
      error: 'Task t-1 cannot be retried: required inputs are unavailable',
      code: 'TASK_NOT_RETRYABLE',
    })

    const err = await rpc.resumeTask('t-1').catch((e: unknown) => e)

    expect(err).toBeInstanceOf(RpcError)
    expect((err as RpcError).code).toBe('server_error')
    expect((err as RpcError).message).toBe(
      'TASK_NOT_RETRYABLE: Task t-1 cannot be retried: required inputs are unavailable'
    )
  })

  it('leaves other command errors as their plain message', async () => {
    const rpc = rpcReturning({
      error: 'Invalid download name',
      code: 'TASK_SOURCE_INVALID',
    })

    const err = await rpc.resumeTask('t-1').catch((e: unknown) => e)

    expect((err as RpcError).code).toBe('server_error')
    expect((err as RpcError).message).toBe('Invalid download name')
  })

  it('keeps working when the engine sends no machine code at all', async () => {
    const rpc = rpcReturning({ error: 'engine exploded' })

    const err = await rpc.resumeTask('t-1').catch((e: unknown) => e)

    expect((err as RpcError).code).toBe('server_error')
    expect((err as RpcError).message).toBe('engine exploded')
  })
})
