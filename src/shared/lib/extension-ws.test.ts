import { describe, expect, it, vi } from 'vitest'
import {
  createWsClient,
  LOGGED_CHANNELS,
  WS_PATH,
} from '../../../packages/chrome-extension/lib/ws.js'

class FakeSocket {
  static instances: FakeSocket[] = []
  url: string
  protocols: string[]
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onerror: ((err: unknown) => void) | null = null
  closed = false
  constructor(url: string, protocols: string[]) {
    this.url = url
    this.protocols = protocols
    FakeSocket.instances.push(this)
  }
  close() {
    this.closed = true
  }
  open() {
    this.onopen?.()
  }
  emitFrame(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
  serverClose(code: number) {
    this.onclose?.({ code })
  }
}

function jsonRes(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body)
    },
  }
}

function makeFetch(plan: { healthOk?: boolean; listStatus?: number } = {}) {
  return vi.fn(async (url: string, init?: { method?: string }) => {
    if (url.endsWith('/healthz')) {
      if (plan.healthOk === false) throw new Error('offline')
      return jsonRes(200, { ok: true, status: 'ready', epoch: 'abcdef01' })
    }
    if (url.includes('/rpc/query/')) {
      return jsonRes(
        plan.listStatus ?? 200,
        plan.listStatus === 401 ? { error: 'unauthorized' } : []
      )
    }
    throw new Error('unexpected ' + url + ' ' + (init?.method ?? ''))
  })
}

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('extension lib/ws.js', () => {
  it('probes /healthz then query:listTasks, then opens a WS with the bearer subprotocol', async () => {
    FakeSocket.instances = []
    const states: string[] = []
    const frames: unknown[] = []
    const ids: string[] = []
    const fetchImpl = makeFetch()
    const client = createWsClient({
      baseUrl: () => 'http://127.0.0.1:9999',
      wsBaseUrl: () => 'ws://127.0.0.1:9999',
      getToken: () => 'tok-123',
      getLastEventId: () => null,
      fetchImpl,
      WebSocketImpl: FakeSocket as never,
      onState: (s: string) => states.push(s),
      onFrame: (f: unknown) => frames.push(f),
      onId: (id: string) => {
        ids.push(id)
      },
    })
    client.start()
    await tick()
    await tick()
    expect(FakeSocket.instances).toHaveLength(1)
    const sock = FakeSocket.instances[0]
    expect(sock.url).toBe(`ws://127.0.0.1:9999${WS_PATH}`)
    expect(sock.protocols).toEqual(['bearer.tok-123'])
    sock.open()
    expect(states).toContain('open')

    // logged frame advances the cursor, heartbeat ignored, non-logged no cursor
    sock.emitFrame({
      channel: 'event:taskEvent',
      args: [{ task_id: 't1', status: 'created' }],
      id: 'abcdef01-1',
      seq: 1,
      epoch: 'abcdef01',
    })
    sock.emitFrame({ type: 'heartbeat', version: 1 })
    sock.emitFrame({ channel: 'event:statsUpdated', args: [{}] })
    expect(ids).toEqual(['abcdef01-1'])
    expect(frames).toHaveLength(2)

    // resync is routed to onResync, not onFrame
    const resyncs: unknown[] = []
    const client2 = createWsClient({
      baseUrl: () => 'http://127.0.0.1:9999',
      wsBaseUrl: () => 'ws://127.0.0.1:9999',
      getToken: () => 'tok-123',
      fetchImpl: makeFetch(),
      WebSocketImpl: FakeSocket as never,
      onResync: (d: unknown) => resyncs.push(d),
    })
    client2.start()
    await tick()
    await tick()
    const sock2 = FakeSocket.instances[1]
    sock2.open()
    sock2.emitFrame({
      channel: 'event:resync',
      args: [{ reason: 'epoch_changed', epoch: 'bbbbbbbb' }],
    })
    expect(resyncs).toEqual([{ reason: 'epoch_changed', epoch: 'bbbbbbbb' }])
    client.close()
    client2.close()
  })

  it('carries the cursor in ?last_event_id only (never the token)', async () => {
    FakeSocket.instances = []
    const client = createWsClient({
      baseUrl: () => 'http://127.0.0.1:9999',
      wsBaseUrl: () => 'ws://127.0.0.1:9999',
      getToken: () => 'tok-123',
      getLastEventId: () => 'abcdef01-7',
      fetchImpl: makeFetch(),
      WebSocketImpl: FakeSocket as never,
    })
    client.start()
    await tick()
    await tick()
    const sock = FakeSocket.instances[0]
    expect(sock.url).toBe(
      `ws://127.0.0.1:9999${WS_PATH}?last_event_id=abcdef01-7`
    )
    expect(sock.url).not.toContain('tok-123')
    expect(sock.protocols).toEqual(['bearer.tok-123'])
    client.close()
  })

  it('401 from the probe enters unauthorized without opening any WebSocket', async () => {
    FakeSocket.instances = []
    const states: string[] = []
    const fetchImpl = makeFetch({ listStatus: 401 })
    const client = createWsClient({
      baseUrl: () => 'http://127.0.0.1:9999',
      wsBaseUrl: () => 'ws://127.0.0.1:9999',
      getToken: () => 'bad-token',
      fetchImpl,
      WebSocketImpl: FakeSocket as never,
      onState: (s: string) => states.push(s),
    })
    client.start()
    await tick()
    await tick()
    expect(states).toContain('unauthorized')
    expect(FakeSocket.instances).toHaveLength(0)
    // unauthorized stops automatic retries: no timers keep probing.
    const calls = fetchImpl.mock.calls.length
    await new Promise((r) => setTimeout(r, 50))
    expect(fetchImpl.mock.calls.length).toBe(calls)
    client.close()
  })

  it('a 4400 close is treated as unauthorized and never retried', async () => {
    FakeSocket.instances = []
    const states: string[] = []
    const client = createWsClient({
      baseUrl: () => 'http://127.0.0.1:9999',
      wsBaseUrl: () => 'ws://127.0.0.1:9999',
      getToken: () => 'tok-123',
      fetchImpl: makeFetch(),
      WebSocketImpl: FakeSocket as never,
      onState: (s: string) => states.push(s),
    })
    client.start()
    await tick()
    await tick()
    const sock = FakeSocket.instances[0]
    sock.open()
    sock.serverClose(4400)
    expect(states.at(-1)).toBe('unauthorized')
    await new Promise((r) => setTimeout(r, 50))
    expect(FakeSocket.instances).toHaveLength(1)
    client.close()
  })

  it('reconnect backoff starts at 1s (step 0, ±20% jitter around 1.0)', async () => {
    FakeSocket.instances = []
    const delays: number[] = []
    const realSetTimeout = globalThis.setTimeout
    ;(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout =
      ((fn: () => void, ms: number) => {
        if (ms < 1000) return realSetTimeout(fn, ms) as unknown as number
        delays.push(ms)
        return 0 as unknown as number
      }) as never
    try {
      const client = createWsClient({
        baseUrl: () => 'http://127.0.0.1:9999',
        wsBaseUrl: () => 'ws://127.0.0.1:9999',
        getToken: () => 'tok-123',
        fetchImpl: makeFetch(),
        WebSocketImpl: FakeSocket as never,
        random: () => 0.5, // jitter factor exactly 1.0
      })
      client.start()
      await tick()
      await tick()
      const sock = FakeSocket.instances[0]
      sock.open()
      sock.serverClose(1006)
      expect(delays).toContain(1000)
      client.close()
    } finally {
      globalThis.setTimeout = realSetTimeout
    }
  })

  it('exposes exactly the three logged channels', () => {
    expect([...LOGGED_CHANNELS]).toEqual([
      'event:taskEvent',
      'event:probeEvent',
      'event:routeEvent',
    ])
  })
})
