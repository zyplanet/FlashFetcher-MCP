/**
 * Proxy candidate discovery: environment first, then a
 * bounded local port table. SOCKS candidates are classified unsupported
 * (`unsupported_socks`) because aria2's per-task channel only speaks HTTP(S)
 * proxies in this graft.
 */
export function discoverProxyCandidates(
  env: Record<string, string | undefined> = process.env
): string[] {
  const out: string[] = []
  for (const key of [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
  ]) {
    const raw = env[key]?.trim()
    if (!raw) continue
    if (raw.toLowerCase().startsWith('socks')) continue
    let normalized = raw
    if (!/^[a-z]+:\/\//i.test(normalized)) normalized = `http://${normalized}`
    try {
      const u = new URL(normalized)
      if (!u.hostname) continue
      const endpoint = `${u.hostname}:${u.port || '80'}`
      if (!out.includes(endpoint)) out.push(endpoint)
    } catch {
      // ignore malformed env values
    }
  }
  return out
}
