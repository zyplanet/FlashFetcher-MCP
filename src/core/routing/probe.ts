import { performance } from 'node:perf_hooks'
import { DownloadErrorCode } from '@shared/errors'
import { identityFromHeaders } from './identity'
import {
  type ArtifactIdentity,
  DIRECT_TRANSPORT_ID,
  PROBE_CACHE_TTL_MS,
  PROBE_FAIL_TTL_MS,
  PROBE_SAMPLE_BYTES,
  PROBE_TIMEOUT_MS,
  type ProbeEventPayload,
  type ProbeReason,
} from './types'

/** Metadata-stage failure carrying the dl error code to surface on the task. */
export class RouteMetadataError extends Error {
  constructor(
    public readonly downloadErrorCode: DownloadErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'RouteMetadataError'
  }
}

export interface ResourceMetadata {
  identity: ArtifactIdentity
  finalUrl: string
  status: number
  redirectCount: number
}

function reasonForTransportError(error: unknown): ProbeReason {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError')
      return 'ttfb_timeout'
    const cause = (error as { cause?: { code?: string; message?: string } })
      .cause
    const code = cause?.code ?? ''
    if (code === 'ECONNREFUSED') return 'connect_refused'
    if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT')
      return 'ttfb_timeout'
  }
  return 'error'
}

/**
 * Resolving stage: one ranged metadata request (bytes=0-0) that yields the
 * artifact identity and the HTTP status. 404/401/5xx map onto the dl error
 * codes so the task can fail during `resolving`.
 */
export async function fetchResourceMetadata(
  url: string,
  opts: { timeoutMs?: number } = {}
): Promise<ResourceMetadata> {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS
  let res: Response
  try {
    res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { range: 'bytes=0-0' },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const reason = reasonForTransportError(error)
    if (reason === 'ttfb_timeout')
      throw new RouteMetadataError(
        DownloadErrorCode.Timeout,
        'Resource timed out'
      )
    throw new RouteMetadataError(
      DownloadErrorCode.NetworkError,
      error instanceof Error ? error.message : 'network error'
    )
  }
  try {
    await res.body?.cancel()
  } catch {
    // body already drained/absent
  }
  const status = res.status
  if (status === 404)
    throw new RouteMetadataError(
      DownloadErrorCode.NotFound,
      'Resource not found'
    )
  if (status === 401 || status === 403)
    throw new RouteMetadataError(DownloadErrorCode.Unauthorized, 'Unauthorized')
  if (status >= 500)
    throw new RouteMetadataError(
      DownloadErrorCode.ServerError,
      `Server error ${status}`
    )
  if (status >= 400)
    throw new RouteMetadataError(
      DownloadErrorCode.Unknown,
      `Unexpected HTTP ${status}`
    )
  const headers: Record<string, string | undefined> = {}
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value
  })
  return {
    identity: identityFromHeaders(headers),
    finalUrl: res.url || url,
    status,
    redirectCount: res.redirected ? 1 : 0,
  }
}

export interface ProbeResult {
  payload: ProbeEventPayload
}

/**
 * Probing stage: one ranged GET (<= 64 KiB) against the direct transport,
 * measuring time-to-first-byte and throughput. Never routes through aria2 and
 * never honours ambient proxy env — direct-first means zero proxy traffic
 * until a candidate is actually selected.
 */
export async function probeDirect(
  url: string,
  opts: { timeoutMs?: number; sampleBytes?: number } = {}
): Promise<ProbeResult> {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS
  const sampleBytes = opts.sampleBytes ?? PROBE_SAMPLE_BYTES
  const parsed = new URL(url)
  const host = parsed.hostname
  const port =
    parsed.port !== ''
      ? Number(parsed.port)
      : parsed.protocol === 'https:'
        ? 443
        : 80
  const tsWall = Date.now()
  const tsMono = Math.round(performance.now())
  const base = {
    host,
    port,
    transport_id: DIRECT_TRANSPORT_ID,
    ts_wall: tsWall,
    ts_mono: tsMono,
    cache_hit: false,
  }
  const start = performance.now()
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { range: `bytes=0-${sampleBytes - 1}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const ttfbMs = Math.round(performance.now() - start)
    if (res.status >= 400) {
      try {
        await res.body?.cancel()
      } catch {
        // ignore
      }
      return {
        payload: {
          ...base,
          ok: false,
          ttfb_ms: ttfbMs,
          bytes_read: 0,
          throughput_bps: 0,
          range_supported: false,
          redirect_count: res.redirected ? 1 : 0,
          reason: res.status === 407 ? 'proxy_auth' : 'error',
        },
      }
    }
    let bytesRead = 0
    let firstByteAt: number | null = null
    let endAt = ttfbMs
    const reader = res.body?.getReader()
    if (reader) {
      while (bytesRead < sampleBytes) {
        const { done, value } = await reader.read()
        if (done) break
        if (firstByteAt === null) firstByteAt = performance.now()
        bytesRead += value.byteLength
      }
      try {
        await reader.cancel()
      } catch {
        // ignore
      }
      endAt = performance.now() - start
    }
    const elapsedS = Math.max(
      (endAt - (firstByteAt === null ? endAt : firstByteAt - start)) / 1000 ||
        0.001,
      0.001
    )
    const throughput = Math.round(bytesRead / elapsedS)
    return {
      payload: {
        ...base,
        ok: bytesRead > 0 || res.status === 206 || res.status === 200,
        ttfb_ms: ttfbMs,
        bytes_read: bytesRead,
        throughput_bps: throughput,
        range_supported: res.status === 206,
        redirect_count: res.redirected ? 1 : 0,
        reason: 'ok',
      },
    }
  } catch (error) {
    return {
      payload: {
        ...base,
        ok: false,
        ttfb_ms: Math.round(performance.now() - start),
        bytes_read: 0,
        throughput_bps: 0,
        range_supported: false,
        redirect_count: 0,
        reason: reasonForTransportError(error),
      },
    }
  }
}

/** Process-local probe cache with the 600s / 30s TTL split (design §1.2). */
export class ProbeCache {
  private readonly entries = new Map<
    string,
    { payload: ProbeEventPayload; at: number }
  >()

  get(key: string): ProbeEventPayload | null {
    const entry = this.entries.get(key)
    if (!entry) return null
    const ttl = entry.payload.ok ? PROBE_CACHE_TTL_MS : PROBE_FAIL_TTL_MS
    if (Date.now() - entry.at > ttl) {
      this.entries.delete(key)
      return null
    }
    return entry.payload
  }

  put(key: string, payload: ProbeEventPayload): void {
    this.entries.set(key, { payload, at: Date.now() })
  }
}
