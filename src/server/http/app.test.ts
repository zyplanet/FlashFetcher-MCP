import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Commands } from '@shared/protocol/commands'
import { describe, expect, it } from 'vitest'
import { createApp, RPC_BODY_LIMIT_BYTES } from './app'
import { ServiceUnavailableError } from './service-unavailable-error'

describe('createApp', () => {
  it('serves renderer assets and SPA routes without exposing dotfiles', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'motrix-static-'))
    const index = '<html>Motrix renderer</html>'
    await mkdir(path.join(root, 'assets'))
    await mkdir(path.join(root, '.private'))
    await writeFile(path.join(root, 'index.html'), index)
    await writeFile(path.join(root, 'assets/app.js'), 'window.motrix = true')
    await writeFile(path.join(root, '.env'), 'private-token')
    await writeFile(path.join(root, '.private/config.json'), 'private-config')
    const app = await createApp({ rendererDir: root })
    try {
      for (const url of ['/', '/settings/general']) {
        const response = await app.inject({ method: 'GET', url })
        expect(response.statusCode).toBe(200)
        expect(response.body).toBe(index)
      }
      const asset = await app.inject({ method: 'GET', url: '/assets/app.js' })
      expect(asset.statusCode).toBe(200)
      expect(asset.body).toBe('window.motrix = true')
      for (const url of ['/.env', '/.private/config.json']) {
        const response = await app.inject({ method: 'GET', url })
        expect(response.body).not.toContain('private-token')
        expect(response.body).not.toContain('private-config')
      }
      expect(
        (await app.inject({ method: 'GET', url: '/api/missing' })).statusCode
      ).toBe(404)
      expect(
        (await app.inject({ method: 'GET', url: '/rpc/missing' })).statusCode
      ).toBe(404)
    } finally {
      await app.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('responds to GET /healthz', async () => {
    const app = await createApp()
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
    await app.close()
  })

  it('returns 503 when the runtime health callback is not ready', async () => {
    const app = await createApp({
      healthCheck: () => ({
        ok: false,
        status: 'degraded',
        engine: { state: 'failed' },
      }),
    })
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({
      ok: false,
      status: 'degraded',
      engine: { state: 'failed' },
    })
    await app.close()
  })

  it('maps a registered but unavailable service handler to 503', async () => {
    const app = await createApp({
      bridgeQueryHandlers: {
        'bridge:getStatus': async () => {
          throw new ServiceUnavailableError('Bridge is unavailable')
        },
      },
    })
    const res = await app.inject({
      method: 'POST',
      url: '/rpc/query/bridge:getStatus',
      payload: { args: [] },
    })

    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({ error: 'Bridge is unavailable' })
    await app.close()
  })

  it('accepts RPC bodies above Fastify default and rejects bodies above 2 MiB', async () => {
    const app = await createApp({
      commandHandlers: {
        [Commands.CreateTask]: async (value: string) => value.length,
      },
    })
    const accepted = await app.inject({
      method: 'POST',
      url: `/rpc/command/${Commands.CreateTask}`,
      payload: { args: ['x'.repeat(1024 * 1024)] },
    })
    const rejected = await app.inject({
      method: 'POST',
      url: `/rpc/command/${Commands.CreateTask}`,
      payload: { args: ['x'.repeat(RPC_BODY_LIMIT_BYTES)] },
    })

    expect(accepted.statusCode).toBe(200)
    expect(accepted.json()).toBe(1024 * 1024)
    expect(rejected.statusCode).toBe(413)
    await app.close()
  })
})

// ── 101 without echoed subprotocol → close(4400) ──
import { EventBus } from '@core/events/event-bus'
import { ReplayableEventLog } from '@core/events/replayable-event-log'
import WebSocket from 'ws'

describe('createApp /rpc/events subprotocol guard', () => {
  it('closes a 101 whose offered subprotocol could not be echoed and registers nothing', async () => {
    const replayLog = new ReplayableEventLog()
    const app = await createApp({
      eventBus: new EventBus(),
      replayLog,
      operatorAuth: { operatorToken: 'guard-token' },
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const addr = app.server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    try {
      const outcome = await new Promise<{
        protocol: string
        code: number
        failed: string | null
      }>((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/rpc/events`,
          ['bearer.not-the-real-token'],
          { headers: { authorization: 'Bearer guard-token' } }
        )
        let failed: string | null = null
        ws.on('error', (err) => {
          failed = err.message
        })
        ws.on('close', (code) =>
          resolve({ protocol: ws.protocol, code, failed })
        )
      })
      // The ws client itself rejects an un-echoed subprotocol (no open event);
      // the important server-side fact is that the 101 path registered no
      // replay listener and never subscribed the socket.
      expect(outcome.protocol).toBe('')
      expect(outcome.code === 4400 || outcome.code === 1006).toBe(true)
      expect(replayLog.countListeners()).toBe(0)
      expect(replayLog.latestSeq).toBe(0)
    } finally {
      await app.close()
    }
  })
})
