import type { ArtifactIdentity, IdentityStrength } from './types'

/**
 * ArtifactIdentity strength ladder:
 * digest > strong_etag > size_only > none.
 */
export function identityStrength(identity: ArtifactIdentity): IdentityStrength {
  if (identity.digest) return 'digest'
  if (identity.strongEtag) return 'strong_etag'
  if (identity.size !== null) return 'size_only'
  return 'none'
}

/** Only digest / strong_etag justify aria2's checkpoint resume policy. */
export function allowsResume(strength: IdentityStrength): boolean {
  return strength === 'digest' || strength === 'strong_etag'
}

export function resumePolicyForStrength(
  strength: IdentityStrength
): 'checkpoint' | 'none' {
  return allowsResume(strength) ? 'checkpoint' : 'none'
}

/**
 * Strong ETag excludes the weak `W/` prefix; `Last-Modified` alone is a
 * weaker validator and never lifts the strength above size_only.
 */
export function identityFromHeaders(
  headers: Record<string, string | undefined>
): ArtifactIdentity {
  const rawEtag = headers.etag?.trim()
  const strongEtag = rawEtag && !rawEtag.startsWith('W/') ? rawEtag : null
  const digestHeader = headers['repdigest'] ?? headers.digest
  let digest: string | null = null
  if (digestHeader) {
    const m = /sha-256=([A-Za-z0-9+/=]+)/i.exec(digestHeader)
    if (m) {
      try {
        digest = Buffer.from(m[1], 'base64').toString('hex')
      } catch {
        digest = null
      }
    }
  }
  let size: number | null = null
  const cr = headers['content-range']
  if (cr) {
    const m = /\/\s*(\d+)\s*$/.exec(cr)
    if (m) size = Number(m[1])
  }
  if (size === null && headers['content-length']) {
    const n = Number(headers['content-length'])
    if (Number.isFinite(n)) size = n
  }
  return {
    size,
    digest,
    strongEtag,
    lastModified: headers['last-modified']?.trim() ?? null,
  }
}
