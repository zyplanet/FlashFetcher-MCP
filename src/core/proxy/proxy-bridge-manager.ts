import { randomBytes } from 'node:crypto'
import { getLogger } from '@core/logger'
import type { ProxySettings } from '@shared/types/settings'
import { Server } from 'proxy-chain'
import {
  type Aria2ProxyOptions,
  proxyToAria2Options,
  proxyToFetchUrl,
  proxyToUrl,
} from './serializers'
import { parseProxyEnvironment } from './system-proxy'

const LOOPBACK_HOST = '127.0.0.1'

/**
 * Conventional process-environment proxy variables are a global fallback for
 * hosts without a configured proxy (headless server deployments). They apply
 * only when persisted proxy settings are disabled.
 */
function environmentProxySettings(): ProxySettings | null {
  const parsed = parseProxyEnvironment(process.env)
  if (!parsed) return null
  return {
    enabled: true,
    protocol: parsed.protocol,
    host: parsed.host,
    port: parsed.port,
    user: parsed.user ?? '',
    password: parsed.password ?? '',
    bypass: parsed.bypass ?? [],
    scopes: {
      download: true,
      updateApp: false,
      updateTrackers: true,
      plugins: false,
    },
  }
}

export interface LocalProxyServer {
  port: number
  listen(): Promise<void>
  close(destroyConnections?: boolean): Promise<unknown>
}

export type LocalProxyServerFactory = (
  getUpstreamProxyUrl: () => string,
  isAuthorized: (username: string, password: string) => boolean
) => LocalProxyServer

export interface LocalProxyCredentials {
  username: string
  password: string
}

export type LocalProxyCredentialsFactory = () => LocalProxyCredentials

export interface ProxyBridgeResolver {
  resolveForDownload(settings: ProxySettings): Promise<Aria2ProxyOptions | null>
  resolveForFetch(settings: ProxySettings): Promise<string | null>
  reconcile(settings: ProxySettings): Promise<void>
}

function createLocalProxyServer(
  getUpstreamProxyUrl: () => string,
  isAuthorized: (username: string, password: string) => boolean
): LocalProxyServer {
  return new Server({
    host: LOOPBACK_HOST,
    port: 0,
    prepareRequestFunction: ({ username, password }) =>
      isAuthorized(username, password)
        ? { upstreamProxyUrl: getUpstreamProxyUrl() }
        : { requestAuthentication: true },
  })
}

function createLocalProxyCredentials(): LocalProxyCredentials {
  return {
    username: randomBytes(24).toString('base64url'),
    password: randomBytes(24).toString('base64url'),
  }
}

export class ProxyBridgeManager implements ProxyBridgeResolver {
  private readonly log = getLogger('proxy-bridge')
  private server: LocalProxyServer | null = null
  private socks5ProxyUrl = ''
  private localProxyUsername = ''
  private localProxyPassword = ''
  private lifecycle: Promise<void> = Promise.resolve()
  private warnedNoProxy = false

  constructor(
    private readonly createServer: LocalProxyServerFactory = createLocalProxyServer,
    private readonly createCredentials: LocalProxyCredentialsFactory = createLocalProxyCredentials
  ) {}

  async resolveForDownload(
    settings: ProxySettings
  ): Promise<Aria2ProxyOptions | null> {
    return this.runExclusive(async () => {
      const effective = this.effectiveProxySettings(settings)
      if (!effective) {
        if (!this.warnedNoProxy) {
          this.warnedNoProxy = true
          this.log.warn('no proxy configured; direct connections only')
        }
        await this.reconcileLocked(settings)
        return null
      }
      await this.reconcileLocked(effective)
      if (effective.protocol !== 'socks5') {
        return proxyToAria2Options(effective)
      }
      if (!this.isUsable(effective, 'download')) return null

      const localProxyUrl = await this.resolveSocks5Locked(effective)
      return {
        allProxy: localProxyUrl,
        noProxy: effective.bypass.join(','),
      }
    })
  }

  async resolveForFetch(settings: ProxySettings): Promise<string | null> {
    return this.runExclusive(async () => {
      const effective = this.effectiveProxySettings(settings)
      if (!effective) {
        await this.reconcileLocked(settings)
        return null
      }
      await this.reconcileLocked(effective)
      if (effective.protocol !== 'socks5') {
        return proxyToFetchUrl(effective)
      }
      if (!this.isUsable(effective, 'updateTrackers')) return null
      return this.resolveSocks5Locked(effective)
    })
  }

  /** Persisted settings win; environment variables only fill a disabled slot. */
  private effectiveProxySettings(
    settings: ProxySettings
  ): ProxySettings | null {
    if (settings.enabled) {
      this.warnedNoProxy = false
      return settings
    }
    const fromEnvironment = environmentProxySettings()
    if (fromEnvironment) this.warnedNoProxy = false
    return fromEnvironment
  }

  async reconcile(settings: ProxySettings): Promise<void> {
    await this.runExclusive(() => this.reconcileLocked(settings))
  }

  async close(): Promise<void> {
    await this.runExclusive(() => this.stopLocked())
  }

  private isUsable(
    settings: ProxySettings,
    scope: keyof ProxySettings['scopes']
  ): boolean {
    return (
      settings.enabled &&
      settings.scopes[scope] &&
      settings.host.length > 0 &&
      settings.port > 0
    )
  }

  private needsBridge(settings: ProxySettings): boolean {
    return (
      settings.protocol === 'socks5' &&
      (this.isUsable(settings, 'download') ||
        this.isUsable(settings, 'updateTrackers'))
    )
  }

  private async reconcileLocked(settings: ProxySettings): Promise<void> {
    if (!this.needsBridge(settings)) {
      await this.stopLocked()
      return
    }

    // Keep an existing listener stable while atomically switching new
    // connections to the latest SOCKS5 upstream.
    this.socks5ProxyUrl = proxyToUrl(settings)
  }

  private async resolveSocks5Locked(settings: ProxySettings): Promise<string> {
    // The callback passed to proxy-chain reads this value for every new
    // request. Updating it keeps the loopback endpoint stable while new
    // connections atomically switch to the latest SOCKS5 upstream.
    this.socks5ProxyUrl = proxyToUrl(settings)
    const server = await this.ensureServerLocked()
    const username = encodeURIComponent(this.localProxyUsername)
    const password = encodeURIComponent(this.localProxyPassword)
    return `http://${username}:${password}@${LOOPBACK_HOST}:${server.port}`
  }

  private async ensureServerLocked(): Promise<LocalProxyServer> {
    if (this.server) return this.server

    const credentials = this.createCredentials()
    this.localProxyUsername = credentials.username
    this.localProxyPassword = credentials.password
    const server = this.createServer(
      () => this.socks5ProxyUrl,
      (username, password) =>
        username.length > 0 &&
        username === this.localProxyUsername &&
        password === this.localProxyPassword
    )

    try {
      await server.listen()
      this.server = server
      this.log.info(
        { host: LOOPBACK_HOST, port: server.port },
        'local SOCKS5 bridge started'
      )
      return server
    } catch (error) {
      this.clearSensitiveState()
      throw error
    }
  }

  private async stopLocked(): Promise<void> {
    const server = this.server
    this.server = null
    // Revoke loopback authentication and remove the upstream URL before
    // waiting for active connections to close.
    this.clearSensitiveState()
    if (!server) return

    await server.close(true)
    this.log.info('local SOCKS5 bridge stopped')
  }

  private clearSensitiveState(): void {
    this.socks5ProxyUrl = ''
    this.localProxyUsername = ''
    this.localProxyPassword = ''
  }

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.lifecycle.then(operation, operation)
    this.lifecycle = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }
}
