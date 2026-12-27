/**
 * dl routing types.
 */

export type ProbeReason =
  | 'ok'
  | 'ttfb_timeout'
  | 'connect_refused'
  | 'proxy_auth'
  | 'unsupported_socks'
  | 'error'

export const PROBE_REASONS: readonly ProbeReason[] = [
  'ok',
  'ttfb_timeout',
  'connect_refused',
  'proxy_auth',
  'unsupported_socks',
  'error',
]

export type RouteReason =
  | 'initial_select'
  | 'ttfb_timeout'
  | 'fail_streak'
  | 'slow_ratio'
  | 'identity_changed'
  | 'resolve_fallback'
  | 'range_ignored'
  | 'user_proxy'

export const ROUTE_REASONS: readonly RouteReason[] = [
  'initial_select',
  'ttfb_timeout',
  'fail_streak',
  'slow_ratio',
  'identity_changed',
  'resolve_fallback',
  'range_ignored',
  'user_proxy',
]

/** 13 fields. */
export interface ProbeEventPayload {
  host: string
  port: number
  transport_id: string
  ok: boolean
  ttfb_ms: number
  bytes_read: number
  throughput_bps: number
  range_supported: boolean
  redirect_count: number
  reason: ProbeReason
  cache_hit: boolean
  ts_wall: number
  ts_mono: number
}

/** 10 fields. */
export interface RouteEventPayload {
  task_id: string
  segment_idx: number | null
  from_transport: string
  to_transport: string
  reason: RouteReason
  ttfb_ms: number
  redirect_count: number
  bytes_at_switch: number
  ts_wall: number
  ts_mono: number
}

export type IdentityStrength = 'digest' | 'strong_etag' | 'size_only' | 'none'

export interface ArtifactIdentity {
  size: number | null
  digest: string | null
  strongEtag: string | null
  lastModified: string | null
}

export const DIRECT_TRANSPORT_ID = 'direct'
export const directFastEnoughBps = 4_194_304
export const PROBE_CACHE_TTL_MS = 600_000
export const PROBE_FAIL_TTL_MS = 30_000
export const PROBE_SAMPLE_BYTES = 65_536
export const PROBE_TIMEOUT_MS = 8_000
