// Hand-written declarations for TS-side tests importing lib/ws.js.
export const LOGGED_CHANNELS: readonly string[]
export const BACKOFF_STEPS_MS: readonly number[]
export const STABLE_RESET_MS: number
export const WS_PATH: string
export interface WsClientOptions {
  baseUrl?: () => string
  wsBaseUrl?: () => string
  getToken: () => string
  getLastEventId?: () => string | null
  onFrame?: (frame: unknown) => void
  onId?: (id: string) => void
  onResync?: (data: unknown) => void
  onState?: (state: string, info?: unknown) => void
  fetchImpl?: unknown
  WebSocketImpl?: unknown
  random?: () => number
}
export interface WsClient {
  start(): void
  retry(): void
  close(): void
  getState(): string
  getAttempt(): number
}
export function createWsClient(options: WsClientOptions): WsClient
