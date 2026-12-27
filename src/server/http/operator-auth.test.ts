import { DeviceCodeService } from '@core/bridge/device-code-service'
import type { PairedClient, PairingService } from '@core/bridge/pairing-service'
import { BridgeCommands, BridgeQueries } from '@shared/protocol/bridge'
import { Commands } from '@shared/protocol/commands'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseRemoteExtensionConfig } from '../bridge/remote-extension-config'
import { createApp } from './app'

const TOKEN = 'machine-owner-token-xyz'

/** Pull the mtx_op cookie value out of a Set-Cookie header. */
function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const header = Array.isArray(raw) ? raw[0] : (raw as string)
  return header.split(';')[0] // "mtx_op=<id>"
}

describe('operator auth gate', () => {
  let app: FastifyInstance

  beforeEach(async () => {
    app = await createApp({
      commandHandlers: {
        [Commands.AddMagnetTask]: async () => ({ ok: true }),
      },
      queryHandlers: {},
      operatorAuth: { operatorToken: TOKEN },
    })
  })
  afterEach(async () => {
    await app.close()
  })

  const cmd = (over = {}) => ({
    method: 'POST' as const,
    url: `/rpc/command/${encodeURIComponent(Commands.AddMagnetTask)}`,
    payload: { args: [{}] },
    ...over,
  })

  it('rejects an anonymous /rpc/command with 401', async () => {
    expect((await app.inject(cmd())).statusCode).toBe(401)
  })

  it('rejects an anonymous /api/* route with 401 (gate is not /rpc-scoped)', async () => {
    // The onRequest gate runs before routing, so even an unregistered /api path
    // is denied rather than 404 — proving the deny-by-default coverage.
    const res = await app.inject({
      method: 'POST',
      url: '/api/tasks/pause-all',
    })
    expect(res.statusCode).toBe(401)
  })

  it('leaves /healthz and the unlock/status endpoints public', async () => {
    expect(
      (await app.inject({ method: 'GET', url: '/healthz' })).statusCode
    ).toBe(200)
    const status = await app.inject({ method: 'GET', url: '/rpc/auth/status' })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toEqual({
      authed: false,
      mode: 'unauthenticated',
      canLogout: false,
    })
  })

  it('rejects login with a wrong token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/rpc/auth/login',
      payload: { token: 'nope' },
    })
    expect(res.statusCode).toBe(401)
    expect(res.headers['set-cookie']).toBeUndefined()
  })

  it('login with the operator token issues an httpOnly SameSite=Strict cookie that authorizes /rpc', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/rpc/auth/login',
      payload: { token: TOKEN },
    })
    expect(login.statusCode).toBe(200)
    const setCookie = login.headers['set-cookie'] as string
    expect(setCookie).toContain('mtx_op=')
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')

    const cookie = sessionCookie(login)
    const res = await app.inject(cmd({ headers: { cookie } }))
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })

    const status = await app.inject({
      method: 'GET',
      url: '/rpc/auth/status',
      headers: { cookie },
    })
    expect(status.json()).toEqual({
      authed: true,
      mode: 'cookie',
      canLogout: true,
    })
  })

  it('accepts a Bearer operator token (host-script path)', async () => {
    const res = await app.inject(
      cmd({ headers: { authorization: `Bearer ${TOKEN}` } })
    )
    expect(res.statusCode).toBe(200)
  })

  it('logout invalidates the session', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/rpc/auth/login',
      payload: { token: TOKEN },
    })
    const cookie = sessionCookie(login)
    await app.inject({
      method: 'POST',
      url: '/rpc/auth/logout',
      headers: { cookie },
    })
    expect((await app.inject(cmd({ headers: { cookie } }))).statusCode).toBe(
      401
    )
  })

  it('rejects a cross-origin mutation even with a valid cookie (CSRF defense)', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/rpc/auth/login',
      payload: { token: TOKEN },
    })
    const cookie = sessionCookie(login)
    const res = await app.inject(
      cmd({
        headers: { cookie, origin: 'http://evil.example', host: 'nas.local' },
      })
    )
    expect(res.statusCode).toBe(403)
  })

  it('rate-limits repeated FAILED login attempts', async () => {
    let last = 0
    for (let i = 0; i < 21; i++) {
      last = (
        await app.inject({
          method: 'POST',
          url: '/rpc/auth/login',
          payload: { token: 'wrong' },
        })
      ).statusCode
    }
    expect(last).toBe(429)
  })

  it('throttles guesses before comparison without blocking a different client', async () => {
    for (let i = 0; i < 30; i++) {
      await app.inject({
        method: 'POST',
        url: '/rpc/auth/login',
        payload: { token: 'wrong' },
      })
    }
    const ok = await app.inject({
      method: 'POST',
      url: '/rpc/auth/login',
      payload: { token: TOKEN },
    })
    expect(ok.statusCode).toBe(429)
    const other = await app.inject({
      method: 'POST',
      url: '/rpc/auth/login',
      remoteAddress: '127.0.0.2',
      payload: { token: TOKEN },
    })
    expect(other.statusCode).toBe(200)
  })
})

describe('device-code approval is gated by the operator (the Codex bypass)', () => {
  function fakePairing(): PairingService {
    let n = 0
    return {
      issueToken: async (identity: PairedClient['identity'], name: string) =>
        ({
          identity,
          token: `tok-${++n}`,
          name,
          pairedAt: 0,
          lastActiveAt: null,
        }) as PairedClient,
    } as unknown as PairingService
  }

  const resolveUrl = `/rpc/command/${encodeURIComponent(BridgeCommands.ResolvePair)}`

  it('an anonymous resolvePair cannot approve a device-code request; only the operator can', async () => {
    const dc = new DeviceCodeService(fakePairing())
    const app = await createApp({
      commandHandlers: {},
      queryHandlers: {},
      bridgeCommandHandlers: {
        [BridgeCommands.ResolvePair]: async (...args: unknown[]) => {
          const p = args[0] as {
            kind: string
            requestId: string
            decision: string
          }
          if (p.kind === 'cli' && p.decision === 'allow') {
            await dc.approve(p.requestId)
          }
        },
      },
      operatorAuth: { operatorToken: TOKEN },
    })
    const { requestId } = dc.request('Agent', '1')

    // Anonymous self-approval — the whole attack — is blocked before the handler.
    const anon = await app.inject({
      method: 'POST',
      url: resolveUrl,
      payload: { args: [{ kind: 'cli', requestId, decision: 'allow' }] },
    })
    expect(anon.statusCode).toBe(401)
    expect(dc.poll(requestId).status).toBe('pending') // NOT approved

    // The machine-owner operator can approve.
    const ok = await app.inject({
      method: 'POST',
      url: resolveUrl,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { args: [{ kind: 'cli', requestId, decision: 'allow' }] },
    })
    expect(ok.statusCode).toBe(200)
    expect(dc.poll(requestId).status).toBe('approved')
    await app.close()
  })

  it('keeps an Extension pairing code behind operator auth and same-origin CSRF checks', async () => {
    const extensionRequest = {
      kind: 'extension' as const,
      pairingNonce: 'n'.repeat(43),
      extensionId: 'a'.repeat(32),
      browser: 'chromium' as const,
      identity: 'official' as const,
      code: 'JKLM-NPQR',
      createdAt: 1,
      expiresAt: 2,
    }
    const app = await createApp({
      remoteExtensionConfig: parseRemoteExtensionConfig({
        MOTRIX_REMOTE_EXTENSION_ENABLED: 'true',
        MOTRIX_REMOTE_EXTENSION_PUBLIC_URL: 'wss://motrix.example',
        MOTRIX_PUBLIC_URL: 'https://motrix.example',
      }),
      commandHandlers: {},
      queryHandlers: {},
      bridgeQueryHandlers: {
        [BridgeQueries.ListPendingPairRequests]: async () => [extensionRequest],
      },
      bridgeCommandHandlers: {
        [BridgeCommands.ResolvePair]: async () => ({ ok: true }),
      },
      operatorAuth: { operatorToken: TOKEN },
    })
    const pendingUrl = `/rpc/query/${encodeURIComponent(
      BridgeQueries.ListPendingPairRequests
    )}`
    const dismissUrl = `/rpc/command/${encodeURIComponent(
      BridgeCommands.ResolvePair
    )}`

    const anonymous = await app.inject({ method: 'POST', url: pendingUrl })
    expect(anonymous.statusCode).toBe(401)
    expect(anonymous.body).not.toContain(extensionRequest.code)
    expect(anonymous.headers['cache-control']).toBe('no-store')

    const authorized = await app.inject({
      method: 'POST',
      url: pendingUrl,
      headers: { authorization: `Bearer ${TOKEN}` },
      payload: { args: [] },
    })
    expect(authorized.statusCode).toBe(200)
    expect(authorized.json()).toEqual([extensionRequest])
    expect(authorized.headers['cache-control']).toBe('no-store')
    expect(authorized.headers.pragma).toBe('no-cache')
    expect(pendingUrl).not.toContain(extensionRequest.code)

    const login = await app.inject({
      method: 'POST',
      url: '/rpc/auth/login',
      payload: { token: TOKEN },
    })
    const crossOriginDismiss = await app.inject({
      method: 'POST',
      url: dismissUrl,
      headers: {
        cookie: sessionCookie(login),
        origin: 'https://evil.example',
        host: 'motrix.example',
      },
      payload: {
        args: [
          {
            kind: 'extension',
            pairingNonce: extensionRequest.pairingNonce,
            extensionId: extensionRequest.extensionId,
            browser: extensionRequest.browser,
          },
        ],
      },
    })
    expect(crossOriginDismiss.statusCode).toBe(403)
    await app.close()
  })
})

describe('operator auth disabled (no operatorAuth option)', () => {
  it('leaves /rpc open when not configured (back-compat for unit tests)', async () => {
    const app = await createApp({
      commandHandlers: { [Commands.AddMagnetTask]: async () => ({ ok: true }) },
      queryHandlers: {},
    })
    const res = await app.inject({
      method: 'POST',
      url: `/rpc/command/${encodeURIComponent(Commands.AddMagnetTask)}`,
      payload: { args: [{}] },
    })
    expect(res.statusCode).toBe(200)
    await app.close()
  })
})

// ──────────────────────────────────────────────────────────────────────────
import { EventBus } from '@core/events/event-bus'
import { ReplayableEventLog } from '@core/events/replayable-event-log'
import { Events } from '@shared/protocol/events'
import WebSocket from 'ws'

interface WsOutcome {
  statusCode?: number
  headers: Record<string, string | string[] | undefined>
  protocol?: string
  messages: string[]
  closed?: { code: number; reason: string }
  error?: Error
}

function openWs(
  url: string,
  options: {
    protocols?: string[]
    headers?: Record<string, string>
    onFrame?: (msg: string) => void
  } = {}
): { ws: WebSocket; outcome: Promise<WsOutcome> } {
  const messages: string[] = []
  const ws = new WebSocket(url, options.protocols ?? [], {
    headers: options.headers,
    handshakeTimeout: 5000,
  })
  let resolveOutcome: (o: WsOutcome) => void = () => {}
  const outcome = new Promise<WsOutcome>((resolve) => {
    resolveOutcome = resolve
  })
  const settled: WsOutcome = { headers: {}, messages }
  ws.on('open', () => {
    settled.protocol = ws.protocol
    resolveOutcome({ ...settled, protocol: ws.protocol })
  })
  ws.on('message', (data) => {
    const s = String(data)
    messages.push(s)
    options.onFrame?.(s)
  })
  ws.on('close', (code, reason) => {
    settled.closed = { code, reason: String(reason) }
  })
  ws.on('unexpected-response', (_req, res) => {
    res.resume()
    resolveOutcome({
      ...settled,
      statusCode: res.statusCode,
      headers: res.headers as Record<string, string | string[] | undefined>,
    })
  })
  ws.on('error', (err) => {
    settled.error = err
    resolveOutcome({ ...settled, error: err })
  })
  return { ws, outcome }
}

describe('WS subprotocol bearer + CSRF Origin gate', () => {
  let app: FastifyInstance
  let eventBus: EventBus
  let base: string
  const rejected: Array<Record<string, unknown>> = []

  beforeEach(async () => {
    eventBus = new EventBus()
    rejected.length = 0
    app = await createApp({
      eventBus,
      replayLog: new ReplayableEventLog(),
      queryHandlers: { 'query:listTasks': async () => [] },
      operatorAuth: {
        operatorToken: TOKEN,
        onEventSocketRejected: (d) => rejected.push({ ...d }),
      },
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const addr = app.server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    base = `127.0.0.1:${port}`
  })
  afterEach(async () => {
    await app.close()
  })

  it('echoes the verified bearer subprotocol on 101 and streams logged frames', async () => {
    const { ws, outcome } = openWs(`ws://${base}/rpc/events`, {
      protocols: [`bearer.${TOKEN}`],
    })
    const res = await outcome
    expect(res.statusCode).toBeUndefined()
    expect(res.protocol).toBe(`bearer.${TOKEN}`)
    const got = new Promise<string>((resolve) =>
      ws.on('message', (d) => resolve(String(d)))
    )
    eventBus.emit(Events.TaskEvent, { task_id: 't1', status: 'created' })
    const frame = JSON.parse(await got) as Record<string, unknown>
    expect(frame.channel).toBe(Events.TaskEvent)
    expect(typeof frame.id).toBe('string')
    expect(typeof frame.seq).toBe('number')
    ws.close()
  })

  it('rejects a wrong subprotocol bearer with 401, no echo, and no token in rejection detail', async () => {
    const { outcome } = openWs(`ws://${base}/rpc/events`, {
      protocols: ['bearer.wrong-token-value'],
    })
    const res = await outcome
    expect(res.statusCode).toBe(401)
    expect(res.headers['sec-websocket-protocol']).toBeUndefined()
    expect(rejected.length).toBe(1)
    expect(Object.keys(rejected[0]).sort()).toEqual([
      'expectedOrigin',
      'presentedOrigin',
      'reason',
    ])
    expect(JSON.stringify(rejected)).not.toContain('wrong-token-value')
    expect(JSON.stringify(rejected)).not.toContain(TOKEN)
  })

  it('rejects a bare WS without subprotocol, Authorization or cookie with 401', async () => {
    const { outcome } = openWs(`ws://${base}/rpc/events`)
    const res = await outcome
    expect(res.statusCode).toBe(401)
    expect(res.headers['sec-websocket-protocol']).toBeUndefined()
  })

  it('keeps the Authorization-header path working with no subprotocol echo', async () => {
    const { ws, outcome } = openWs(`ws://${base}/rpc/events`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    const res = await outcome
    expect(res.statusCode).toBeUndefined()
    expect(res.protocol).toBeFalsy()
    const got = new Promise<string>((resolve) =>
      ws.on('message', (d) => resolve(String(d)))
    )
    eventBus.emit(Events.TaskEvent, { task_id: 't2', status: 'running' })
    const frame = JSON.parse(await got) as { channel: string }
    expect(frame.channel).toBe(Events.TaskEvent)
    ws.close()
  })

  it('counts a wrong subprotocol token exactly +1 per handshake (LOGIN_MAX=20 → 429 on the 20th)', async () => {
    // attempts 1..19 → 401 (counts 1..19); attempt 20 pushes count to 20 and
    // the same request is denied 429. Double counting would trip 429 at #10.
    for (let i = 0; i < 19; i++) {
      const { outcome } = openWs(`ws://${base}/rpc/events`, {
        protocols: ['bearer.bad-shape-ok-but-wrong'],
      })
      const res = await outcome
      expect(res.statusCode).toBe(401)
    }
    const { outcome } = openWs(`ws://${base}/rpc/events`, {
      protocols: ['bearer.bad-shape-ok-but-wrong'],
    })
    expect((await outcome).statusCode).toBe(429)
  })

  it('narrowed CSRF Origin gate: bearer + any Origin passes, anonymous → 401, cookie → 403/200', async () => {
    const url = `/rpc/query/${encodeURIComponent('query:listTasks')}`
    const post = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url, payload: { args: [] }, headers })

    // bearer (header) + chrome-extension:// origin → 200
    expect(
      (
        await post({
          authorization: `Bearer ${TOKEN}`,
          origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        })
      ).statusCode
    ).toBe(200)
    // bearer + arbitrary cross-origin → 200 (CLI note: ambient-free credential)
    expect(
      (
        await post({
          authorization: `Bearer ${TOKEN}`,
          origin: 'http://evil.example',
        })
      ).statusCode
    ).toBe(200)
    // no credential + cross-origin → 401 (deny 401 precedes any Origin ruling)
    expect((await post({ origin: 'http://evil.example' })).statusCode).toBe(401)

    const login = await app.inject({
      method: 'POST',
      url: '/rpc/auth/login',
      payload: { token: TOKEN },
    })
    const cookie = sessionCookie(login as never)
    // cookie + cross-origin → 403 (unchanged)
    expect(
      (
        await post({
          cookie,
          origin: 'http://evil.example',
          host: base,
        })
      ).statusCode
    ).toBe(403)
    // cookie + same-origin → 200
    expect(
      (
        await post({
          cookie,
          origin: `http://${base}`,
          host: base,
        })
      ).statusCode
    ).toBe(200)
  })
})
