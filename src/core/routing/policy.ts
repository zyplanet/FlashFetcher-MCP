import {
  directFastEnoughBps,
  type ProbeEventPayload,
  type RouteReason,
} from './types'

export interface RouteDecision {
  /** `'direct'` or a proxy transport id `proxy:<host>:<port>`. */
  route: string
  slow: boolean
  reason: RouteReason
  transportId: string
}

/**
 * DirectFirstPolicy: a passing direct probe short-circuits
 * to direct with zero proxy traffic. A slow-but-passing probe still picks
 * direct, flagged `slow`. Only a failing probe falls back to a discovered
 * proxy candidate; with no candidates the task proceeds direct-flagged-slow
 * and the engine surfaces the real failure.
 */
export function selectRoute(
  probe: ProbeEventPayload,
  candidates: readonly string[]
): RouteDecision {
  if (probe.ok) {
    const slow = probe.throughput_bps < directFastEnoughBps
    return {
      route: 'direct',
      slow,
      reason: 'initial_select',
      transportId: probe.transport_id,
    }
  }
  const candidate = candidates[0]
  if (candidate) {
    const transportId = `proxy:${candidate}`
    return {
      route: transportId,
      slow: false,
      reason:
        probe.reason === 'ttfb_timeout' ? 'ttfb_timeout' : 'initial_select',
      transportId,
    }
  }
  return {
    route: 'direct',
    slow: true,
    reason: probe.reason === 'ttfb_timeout' ? 'ttfb_timeout' : 'initial_select',
    transportId: probe.transport_id,
  }
}
