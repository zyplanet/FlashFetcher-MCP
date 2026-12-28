import http from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  discoverProxyCandidates,
  fetchResourceMetadata,
  identityFromHeaders,
  identityStrength,
  probeDirect,
  RouteMetadataError,
  resumePolicyForStrength,
  selectRoute,
} from './index'
import type { ProbeEventPayload } from './types'

function serve(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const srv = http.createServer(handler)
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      })
    })
  })
}

describe('routing identity', () => {
  it('ranks digest > strong_etag > size_only > none', () => {
    expect(
      identityStrength({
        size: 10,
        digest: 'aa',
        strongEtag: '"x"',
        lastModified: null,
      })
    ).toBe('digest')
    expect(
      identityStrength({
        size: 10,
        digest: null,
        strongEtag: '"x"',
        lastModified: null,
      })
    ).toBe('strong_etag')
    expect(
      identityStrength({
        size: 10,
        digest: null,
        strongEtag: null,
        lastModified: 'x',
      })
    ).toBe('size_only')
    expect(
      identityStrength({
        size: null,
        digest: null,
        strongEtag: null,
        lastModified: null,
      })
    ).toBe('none')
  })

  it('treats weak etags as non-strong and maps strength to resume policy', () => {
    expect(identityFromHeaders({ etag: 'W/"v1"' }).strongEtag).toBeNull()
    expect(identityFromHeaders({ etag: '"v1"' }).strongEtag).toBe('"v1"')
    expect(
      identityFromHeaders({ 'content-range': 'bytes 0-0/512000' }).size
    ).toBe(512000)
    expect(resumePolicyForStrength('strong_etag')).toBe('checkpoint')
    expect(resumePolicyForStrength('digest')).toBe('checkpoint')
    expect(resumePolicyForStrength('size_only')).toBe('none')
    expect(resumePolicyForStrength('none')).toBe('none')
  })
})

describe('DirectFirstPolicy', () => {
  const probe = (over: Partial<ProbeEventPayload>): ProbeEventPayload => ({
    host: 'example.test',
    port: 80,
    transport_id: 'direct',
    ok: true,
    ttfb_ms: 5,
    bytes_read: 65536,
    throughput_bps: 20_000_000,
    range_supported: true,
    redirect_count: 0,
    reason: 'ok',
    cache_hit: false,
    ts_wall: 1,
    ts_mono: 1,
    ...over,
  })

  it('fast direct probe short-circuits to direct with slow=false', () => {
    expect(selectRoute(probe({}), ['127.0.0.1:8080'])).toEqual({
      route: 'direct',
      slow: false,
      reason: 'initial_select',
      transportId: 'direct',
    })
  })

  it('slow direct probe stays direct but flagged slow', () => {
    const decision = selectRoute(probe({ throughput_bps: 65_536 }), [])
    expect(decision.route).toBe('direct')
    expect(decision.slow).toBe(true)
  })

  it('failed probe falls back to a discovered candidate, else direct-slow', () => {
    const failed = probe({ ok: false, reason: 'ttfb_timeout' })
    expect(selectRoute(failed, ['127.0.0.1:8080']).route).toBe(
      'proxy:127.0.0.1:8080'
    )
    const none = selectRoute(failed, [])
    expect(none.route).toBe('direct')
    expect(none.slow).toBe(true)
    expect(none.reason).toBe('ttfb_timeout')
  })

  it('discovers http proxy candidates from env, skipping socks', () => {
    expect(
      discoverProxyCandidates({
        HTTP_PROXY: 'http://127.0.0.1:8888',
        ALL_PROXY: 'socks5://127.0.0.1:1080',
      })
    ).toEqual(['127.0.0.1:8888'])
  })

  it('orders environment candidates HTTPS_PROXY before HTTP_PROXY and ALL_PROXY', () => {
    expect(
      discoverProxyCandidates({
        ALL_PROXY: 'http://127.0.0.1:1080',
        HTTP_PROXY: 'http://127.0.0.1:8080',
        HTTPS_PROXY: 'http://127.0.0.1:3128',
      })
    ).toEqual(['127.0.0.1:3128', '127.0.0.1:8080', '127.0.0.1:1080'])
  })
})

describe('probeDirect / fetchResourceMetadata', () => {
  it('returns metadata identity and 404 → RouteMetadataError NotFound', async () => {
    const srv = await serve((req, res) => {
      if (req.url === '/ok.bin') {
        res.writeHead(206, {
          'content-range': 'bytes 0-0/8',
          etag: '"v1"',
        })
        res.end(Buffer.from([1]))
        return
      }
      res.writeHead(404)
      res.end('nope')
    })
    try {
      const meta = await fetchResourceMetadata(`${srv.url}/ok.bin`)
      expect(meta.identity.strongEtag).toBe('"v1"')
      expect(meta.identity.size).toBe(8)
      expect(meta.status).toBe(206)

      await expect(
        fetchResourceMetadata(`${srv.url}/missing.bin`)
      ).rejects.toMatchObject({ downloadErrorCode: 'DL_NOT_FOUND' })
      await expect(
        fetchResourceMetadata(`${srv.url}/missing.bin`)
      ).rejects.toBeInstanceOf(RouteMetadataError)

      const probe = await probeDirect(`${srv.url}/ok.bin`, {
        sampleBytes: 1,
      })
      expect(probe.payload.ok).toBe(true)
      expect(probe.payload.reason).toBe('ok')
      expect(probe.payload.range_supported).toBe(true)
      expect(probe.payload.transport_id).toBe('direct')
    } finally {
      await srv.close()
    }
  })
})
