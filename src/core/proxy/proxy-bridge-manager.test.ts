import { DEFAULT_PROXY_SETTINGS } from '@shared/schemas/proxy-settings'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type LocalProxyServerFactory,
  ProxyBridgeManager,
} from './proxy-bridge-manager'

const { logInfo, logWarn } = vi.hoisted(() => ({
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}))
vi.mock('@core/logger', () => ({
  getLogger: () => ({
    info: logInfo,
    warn: logWarn,
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

const enabledProxy = {
  ...DEFAULT_PROXY_SETTINGS,
  enabled: true,
  host: 'proxy.example.com',
  port: 1080,
}

function makeServerFactory() {
  let getUpstreamProxyUrl = () => ''
  let authorize = (_username: string, _password: string) => false
  const server = {
    port: 43123,
    listen: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(true),
  }
  const factory: LocalProxyServerFactory = vi.fn(
    (getUpstream, isAuthorized) => {
      getUpstreamProxyUrl = getUpstream
      authorize = isAuthorized
      return server
    }
  )
  return {
    factory,
    server,
    getUpstream: () => getUpstreamProxyUrl(),
    isAuthorized: (username: string, password: string) =>
      authorize(username, password),
  }
}

function makeManager(factory: LocalProxyServerFactory) {
  let generation = 0
  return new ProxyBridgeManager(factory, () => {
    generation += 1
    return {
      username: `local-user-${generation}`,
      password: `local-password-${generation}`,
    }
  })
}

describe('ProxyBridgeManager', () => {
  it('passes HTTP download proxies directly to aria2', async () => {
    const { factory } = makeServerFactory()
    const manager = makeManager(factory)

    await expect(
      manager.resolveForDownload({
        ...enabledProxy,
        protocol: 'http',
        scopes: {
          download: true,
          updateApp: false,
          updateTrackers: false,
          plugins: false,
        },
      })
    ).resolves.toEqual({
      allProxy: 'http://proxy.example.com:1080',
      noProxy: '',
    })
    expect(factory).not.toHaveBeenCalled()
  })

  it('converts a SOCKS5 download proxy to a loopback HTTP endpoint', async () => {
    const { factory, server, getUpstream, isAuthorized } = makeServerFactory()
    const manager = makeManager(factory)

    await expect(
      manager.resolveForDownload({
        ...enabledProxy,
        protocol: 'socks5',
        user: 'a@b',
        password: 'p:s',
        bypass: ['localhost', '127.0.0.1'],
        scopes: {
          download: true,
          updateApp: false,
          updateTrackers: false,
          plugins: false,
        },
      })
    ).resolves.toEqual({
      allProxy: 'http://local-user-1:local-password-1@127.0.0.1:43123',
      noProxy: 'localhost,127.0.0.1',
    })
    expect(server.listen).toHaveBeenCalledOnce()
    expect(getUpstream()).toBe('socks5://a%40b:p%3As@proxy.example.com:1080')
    expect(isAuthorized('local-user-1', 'local-password-1')).toBe(true)
    expect(isAuthorized('', '')).toBe(false)
    expect(isAuthorized('local-user-1', 'wrong')).toBe(false)
  })

  it('reuses the listener and switches new requests to the latest upstream', async () => {
    const { factory, server, getUpstream } = makeServerFactory()
    const manager = makeManager(factory)
    const first = {
      ...enabledProxy,
      protocol: 'socks5' as const,
      scopes: {
        download: true,
        updateApp: false,
        updateTrackers: false,
        plugins: false,
      },
    }

    await manager.resolveForDownload(first)
    await manager.resolveForDownload({ ...first, host: 'new.example.com' })

    expect(factory).toHaveBeenCalledOnce()
    expect(server.listen).toHaveBeenCalledOnce()
    expect(getUpstream()).toBe('socks5://new.example.com:1080')
  })

  it('keeps the listener while another SOCKS5 bridge scope still needs it', async () => {
    const { factory, server } = makeServerFactory()
    const manager = makeManager(factory)

    await manager.resolveForDownload({
      ...enabledProxy,
      protocol: 'socks5',
      scopes: {
        download: true,
        updateApp: false,
        updateTrackers: false,
        plugins: false,
      },
    })
    await expect(
      manager.resolveForDownload({
        ...enabledProxy,
        protocol: 'socks5',
        scopes: {
          download: false,
          updateApp: false,
          updateTrackers: true,
          plugins: false,
        },
      })
    ).resolves.toBeNull()

    expect(factory).toHaveBeenCalledOnce()
    expect(server.close).not.toHaveBeenCalled()
  })

  it('uses the bridge for SOCKS5 tracker fetches', async () => {
    const { factory } = makeServerFactory()
    const manager = makeManager(factory)

    await expect(
      manager.resolveForFetch({
        ...enabledProxy,
        protocol: 'socks5',
        scopes: {
          download: false,
          updateApp: false,
          updateTrackers: true,
          plugins: false,
        },
      })
    ).resolves.toBe('http://local-user-1:local-password-1@127.0.0.1:43123')
  })

  it('does not start the bridge when the requested scope is off', async () => {
    const { factory } = makeServerFactory()
    const manager = makeManager(factory)

    await expect(
      manager.resolveForDownload({
        ...enabledProxy,
        protocol: 'socks5',
      })
    ).resolves.toBeNull()
    expect(factory).not.toHaveBeenCalled()
  })

  it('revokes credentials and clears the upstream before stopping an unused bridge', async () => {
    const { factory, server, getUpstream, isAuthorized } = makeServerFactory()
    let finishClose: ((value: boolean) => void) | undefined
    server.close.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finishClose = resolve
        })
    )
    const manager = makeManager(factory)
    await manager.resolveForDownload({
      ...enabledProxy,
      protocol: 'socks5',
      scopes: {
        download: true,
        updateApp: false,
        updateTrackers: false,
        plugins: false,
      },
    })

    const stopping = manager.reconcile({
      ...enabledProxy,
      protocol: 'http',
      scopes: {
        download: true,
        updateApp: false,
        updateTrackers: true,
        plugins: false,
      },
    })
    await vi.waitFor(() => expect(server.close).toHaveBeenCalledWith(true))

    expect(getUpstream()).toBe('')
    expect(isAuthorized('local-user-1', 'local-password-1')).toBe(false)
    finishClose?.(true)
    await stopping
  })

  it('closes a listener that finishes starting after close is requested', async () => {
    const { factory, server, isAuthorized } = makeServerFactory()
    let finishListen: (() => void) | undefined
    server.listen.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishListen = resolve
        })
    )
    const manager = makeManager(factory)

    const resolving = manager.resolveForDownload({
      ...enabledProxy,
      protocol: 'socks5',
      scopes: {
        download: true,
        updateApp: false,
        updateTrackers: false,
        plugins: false,
      },
    })
    await vi.waitFor(() => expect(server.listen).toHaveBeenCalledOnce())
    const closing = manager.close()

    finishListen?.()
    await resolving
    await closing

    expect(server.close).toHaveBeenCalledOnce()
    expect(server.close).toHaveBeenCalledWith(true)
    expect(isAuthorized('local-user-1', 'local-password-1')).toBe(false)
  })

  it('serializes concurrent resolves onto one listener', async () => {
    const { factory, server } = makeServerFactory()
    const manager = makeManager(factory)
    const settings = {
      ...enabledProxy,
      protocol: 'socks5' as const,
      scopes: {
        download: true,
        updateApp: false,
        updateTrackers: true,
        plugins: false,
      },
    }

    const [downloadProxy, fetchProxy] = await Promise.all([
      manager.resolveForDownload(settings),
      manager.resolveForFetch(settings),
    ])

    expect(downloadProxy?.allProxy).toBe(fetchProxy)
    expect(factory).toHaveBeenCalledOnce()
    expect(server.listen).toHaveBeenCalledOnce()
  })

  it('force-closes active bridge connections during shutdown', async () => {
    const { factory, server } = makeServerFactory()
    const manager = makeManager(factory)
    await manager.resolveForFetch({
      ...enabledProxy,
      protocol: 'socks5',
      scopes: {
        download: false,
        updateApp: false,
        updateTrackers: true,
        plugins: false,
      },
    })

    await manager.close()
    await manager.close()

    expect(server.close).toHaveBeenCalledOnce()
    expect(server.close).toHaveBeenCalledWith(true)
  })
})

describe('ProxyBridgeManager environment proxy fallback', () => {
  const ENV_KEYS = [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy',
  ] as const
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      if (process.env[key] !== undefined) saved[key] = process.env[key]
      delete process.env[key]
    }
    logInfo.mockClear()
    logWarn.mockClear()
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
      delete saved[key]
    }
  })

  it('uses HTTPS_PROXY when persisted proxy settings are disabled', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128'
    const { factory } = makeServerFactory()
    const manager = makeManager(factory)

    await expect(
      manager.resolveForDownload(DEFAULT_PROXY_SETTINGS)
    ).resolves.toEqual({
      allProxy: 'http://127.0.0.1:3128',
      noProxy: '',
    })
    expect(factory).not.toHaveBeenCalled()
    expect(logWarn).not.toHaveBeenCalled()
  })

  it('resolves only the highest-priority environment variable', async () => {
    process.env.HTTPS_PROXY = 'http://https.example:3128'
    process.env.HTTP_PROXY = 'http://http.example:8080'
    process.env.ALL_PROXY = 'http://all.example:1080'
    const manager = makeManager(makeServerFactory().factory)

    await expect(
      manager.resolveForDownload(DEFAULT_PROXY_SETTINGS)
    ).resolves.toEqual({
      allProxy: 'http://https.example:3128',
      noProxy: '',
    })
  })

  it('falls through to HTTP_PROXY and then ALL_PROXY', async () => {
    const manager = makeManager(makeServerFactory().factory)
    process.env.HTTP_PROXY = 'http://http.example:8080'
    process.env.ALL_PROXY = 'http://all.example:1080'
    await expect(
      manager.resolveForDownload(DEFAULT_PROXY_SETTINGS)
    ).resolves.toEqual({
      allProxy: 'http://http.example:8080',
      noProxy: '',
    })

    delete process.env.HTTP_PROXY
    await expect(
      manager.resolveForDownload(DEFAULT_PROXY_SETTINGS)
    ).resolves.toEqual({
      allProxy: 'http://all.example:1080',
      noProxy: '',
    })
  })

  it('imports credentials and NO_PROXY from the environment proxy', async () => {
    process.env.HTTPS_PROXY = 'http://alice:p%40ss@proxy.example:3128'
    process.env.NO_PROXY = 'localhost, 127.0.0.1'
    const manager = makeManager(makeServerFactory().factory)

    await expect(
      manager.resolveForDownload(DEFAULT_PROXY_SETTINGS)
    ).resolves.toEqual({
      allProxy: 'http://alice:p%40ss@proxy.example:3128',
      noProxy: 'localhost,127.0.0.1',
    })
  })

  it('keeps enabled persisted settings in control of the download scope', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128'
    const manager = makeManager(makeServerFactory().factory)

    await expect(
      manager.resolveForDownload({
        ...enabledProxy,
        protocol: 'http',
        scopes: {
          download: false,
          updateApp: false,
          updateTrackers: false,
          plugins: false,
        },
      })
    ).resolves.toBeNull()
  })

  it('routes a SOCKS5 environment proxy through the local bridge', async () => {
    process.env.ALL_PROXY = 'socks5://127.0.0.1:1080'
    const { factory, server } = makeServerFactory()
    const manager = makeManager(factory)

    await expect(
      manager.resolveForDownload(DEFAULT_PROXY_SETTINGS)
    ).resolves.toEqual({
      allProxy: 'http://local-user-1:local-password-1@127.0.0.1:43123',
      noProxy: '',
    })
    expect(server.listen).toHaveBeenCalledOnce()
  })

  it('returns null and warns once when no proxy is configured', async () => {
    const manager = makeManager(makeServerFactory().factory)

    await expect(
      manager.resolveForDownload(DEFAULT_PROXY_SETTINGS)
    ).resolves.toBeNull()
    await expect(
      manager.resolveForDownload(DEFAULT_PROXY_SETTINGS)
    ).resolves.toBeNull()

    expect(logWarn).toHaveBeenCalledOnce()
    expect(logWarn).toHaveBeenCalledWith(
      'no proxy configured; direct connections only'
    )
  })

  it('resolves the environment proxy for tracker fetches too', async () => {
    process.env.HTTPS_PROXY = 'http://127.0.0.1:3128'
    const manager = makeManager(makeServerFactory().factory)

    await expect(manager.resolveForFetch(DEFAULT_PROXY_SETTINGS)).resolves.toBe(
      'http://127.0.0.1:3128'
    )
  })
})
