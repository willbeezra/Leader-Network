import { isUnverifiedImportedLicense } from './license-entitlement.js'
import type { Bindings } from '../types/index.js'

export type PublicLicenseStatus = 'pending' | 'active' | 'expired' | 'suspended' | 'cancelled'

export interface LicenseSnapshot {
  plan_code: string
  status: PublicLicenseStatus
  starts_at: string | null
  expires_at: string | null
}

export interface PartnerAssertion {
  clientId: string
  jti: string
  expiresAt: number
}

export class FinstrategiaSSOError extends Error {
  constructor(
    public code: string,
    public status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 503,
    message: string,
    public retryable = false,
  ) {
    super(message)
  }
}

const textEncoder = new TextEncoder()
const jwksCache = new Map<string, { expiresAt: number, keys: JsonWebKey[] }>()

export function unixNow(): number {
  return Math.floor(Date.now() / 1000)
}

export function configuredNumber(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(value || '', 10)
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback
}

export function base64urlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function base64urlDecode(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid_base64url')
  let normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  while (normalized.length % 4) normalized += '='
  const binary = atob(normalized)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function generateOpaqueCode(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return base64urlEncode(bytes)
}

export function isValidOpaqueCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
}

export function isValidState(value: unknown): value is string {
  // state est créé et vérifié par FINSTRATEGIA. LEADER ne le génère pas et le renvoie inchangé.
  return typeof value === 'string' && /^[A-Za-z0-9_-]{4,256}$/.test(value)
}

function parseJwtJson<T>(part: string): T {
  return JSON.parse(new TextDecoder().decode(base64urlDecode(part))) as T
}

function audienceMatches(claim: unknown, expected: string): boolean {
  if (typeof claim === 'string') return claim === expected
  return Array.isArray(claim) && claim.length === 1 && claim[0] === expected
}

function assertJwksUrl(jwksUrl: string, issuer: string): URL {
  let url: URL
  let issuerUrl: URL
  try {
    url = new URL(jwksUrl)
    issuerUrl = new URL(issuer)
  } catch {
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }
  if (url.protocol !== 'https:' || issuerUrl.protocol !== 'https:' || url.hostname !== issuerUrl.hostname || url.username || url.password) {
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }
  return url
}

async function loadJwks(jwksUrl: string, issuer: string, forceRefresh = false): Promise<JsonWebKey[]> {
  const url = assertJwksUrl(jwksUrl, issuer)
  const cached = jwksCache.get(url.href)
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.keys

  let response: Response
  try {
    response = await fetch(url.href, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
    })
  } catch (error: any) {
    console.error('[FINSTRATEGIA SSO] JWKS fetch failed', String(error?.message || 'network_error').slice(0, 160))
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }
  if (response.status >= 300 && response.status < 400) {
    console.error('[FINSTRATEGIA SSO] JWKS redirect refused', response.status)
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }
  if (!response.ok) {
    console.error('[FINSTRATEGIA SSO] JWKS HTTP failure', response.status, response.headers.get('content-type') || 'unknown')
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }

  let payload: any
  try { payload = await response.json() } catch {
    console.error('[FINSTRATEGIA SSO] JWKS invalid JSON', response.headers.get('content-type') || 'unknown')
    payload = null
  }
  const keys = Array.isArray(payload?.keys)
    ? payload.keys.filter((key: any) => key?.kty === 'EC' && key?.crv === 'P-256' && key?.alg === 'ES256' && typeof key?.kid === 'string')
    : []
  if (!keys.length || keys.length > 10) {
    console.error('[FINSTRATEGIA SSO] JWKS contains no acceptable ES256 P-256 key', keys.length)
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }
  jwksCache.set(url.href, { expiresAt: Date.now() + 300_000, keys })
  return keys
}

async function findJwk(jwksUrl: string, issuer: string, kid: string): Promise<JsonWebKey | null> {
  let keys = await loadJwks(jwksUrl, issuer)
  let key = keys.find((candidate: any) => candidate.kid === kid) || null
  if (!key) {
    keys = await loadJwks(jwksUrl, issuer, true)
    key = keys.find((candidate: any) => candidate.kid === kid) || null
  }
  return key
}

export async function verifyPartnerAssertion(
  db: D1Database,
  env: Bindings,
  authorization: string | undefined,
  expectedAudience: string,
): Promise<PartnerAssertion> {
  if (!authorization?.startsWith('Bearer ')) {
    throw new FinstrategiaSSOError('PARTNER_AUTH_REQUIRED', 401, 'Authentification partenaire requise.')
  }

  const token = authorization.slice(7).trim()
  const parts = token.split('.')
  if (parts.length !== 3) throw new FinstrategiaSSOError('PARTNER_ASSERTION_INVALID', 401, 'Authentification partenaire invalide.')

  let header: any
  let claims: any
  try {
    header = parseJwtJson(parts[0])
    claims = parseJwtJson(parts[1])
  } catch {
    throw new FinstrategiaSSOError('PARTNER_ASSERTION_INVALID', 401, 'Authentification partenaire invalide.')
  }

  if (header?.alg !== 'ES256' || header?.typ !== 'JWT' || typeof header?.kid !== 'string' || !header.kid) {
    throw new FinstrategiaSSOError('PARTNER_ASSERTION_INVALID', 401, 'Authentification partenaire invalide.')
  }

  const issuer = env.FINSTRATEGIA_SSO_EXPECTED_ISSUER
  const clientId = env.FINSTRATEGIA_SSO_CLIENT_ID
  const jwksUrl = env.FINSTRATEGIA_SSO_JWKS_URL
  if (!issuer || !clientId || !jwksUrl || !expectedAudience) {
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }

  const now = unixNow()
  const maxTtl = configuredNumber(env.FINSTRATEGIA_SSO_ASSERTION_MAX_TTL_SECONDS, 60, 15, 120)
  const skew = configuredNumber(env.FINSTRATEGIA_SSO_CLOCK_SKEW_SECONDS, 30, 0, 60)
  const validIntegers = ['iat', 'nbf', 'exp'].every((name) => Number.isInteger(claims?.[name]))
  if (!validIntegers || typeof claims?.jti !== 'string' || !/^[A-Za-z0-9._:-]{8,200}$/.test(claims.jti)) {
    throw new FinstrategiaSSOError('PARTNER_ASSERTION_INVALID', 401, 'Authentification partenaire invalide.')
  }
  if (claims.iss !== issuer || claims.sub !== clientId || !audienceMatches(claims.aud, expectedAudience)) {
    throw new FinstrategiaSSOError('PARTNER_ASSERTION_INVALID', 401, 'Authentification partenaire invalide.')
  }
  if (claims.exp - claims.iat > maxTtl || claims.exp <= claims.iat || claims.iat > now + skew || claims.nbf > now + skew) {
    throw new FinstrategiaSSOError('PARTNER_ASSERTION_INVALID', 401, 'Authentification partenaire invalide.')
  }
  if (claims.exp < now - skew) {
    throw new FinstrategiaSSOError('PARTNER_ASSERTION_EXPIRED', 401, 'Authentification partenaire expirée.', true)
  }
  if (claims.iat < now - maxTtl - skew) {
    throw new FinstrategiaSSOError('PARTNER_ASSERTION_EXPIRED', 401, 'Authentification partenaire expirée.', true)
  }

  const jwk = await findJwk(jwksUrl, issuer, header.kid)
  if (!jwk) throw new FinstrategiaSSOError('PARTNER_ASSERTION_INVALID', 401, 'Authentification partenaire invalide.')

  let verified = false
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    verified = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      base64urlDecode(parts[2]),
      textEncoder.encode(`${parts[0]}.${parts[1]}`),
    )
  } catch { verified = false }
  if (!verified) throw new FinstrategiaSSOError('PARTNER_ASSERTION_INVALID', 401, 'Authentification partenaire invalide.')

  try {
    await db.prepare(
      `INSERT INTO finstrategia_sso_assertion_nonces (jti,client_id,expires_at,created_at) VALUES (?,?,?,?)`
    ).bind(claims.jti, clientId, claims.exp + skew, now).run()
  } catch (error: any) {
    if (/unique|primary key/i.test(String(error?.message || error))) {
      throw new FinstrategiaSSOError('PARTNER_ASSERTION_REPLAYED', 401, 'Authentification partenaire invalide.')
    }
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }

  return { clientId, jti: claims.jti, expiresAt: claims.exp }
}

function sqlTimestampToUnix(value: unknown): number | null {
  if (value == null || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value)
  const normalized = String(value).trim().replace(' ', 'T')
  const parsed = Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(normalized) ? normalized : `${normalized}Z`)
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null
}

function sqlTimestampToIso(value: unknown): string | null {
  const timestamp = sqlTimestampToUnix(value)
  return timestamp === null ? null : new Date(timestamp * 1000).toISOString()
}

function mapLicenseStatus(row: any, accountStatus: string, memberLicenseActive: number, now: number): PublicLicenseStatus {
  if (accountStatus === 'suspended') return 'suspended'
  if (accountStatus !== 'active') return 'cancelled'
  const startsAt = sqlTimestampToUnix(row?.starts_at)
  const expiresAt = sqlTimestampToUnix(row?.expires_at)
  if (expiresAt !== null && expiresAt <= now) return 'expired'
  switch (row?.status) {
    case 'active':
      // L'accès SSO exige une période explicite, déjà commencée et non expirée.
      if (memberLicenseActive !== 1) return 'suspended'
      if (startsAt === null || startsAt > now || expiresAt === null) return 'pending'
      return 'active'
    case 'expired': return 'expired'
    case 'suspended': return 'suspended'
    case 'cancelled':
    case 'rejected': return 'cancelled'
    case 'pending':
    case 'proof_submitted':
    case 'validated':
    default: return 'pending'
  }
}

export async function readMemberAndLicense(db: D1Database, memberId: string, planCode: string) {
  const [member, license] = await Promise.all([
    db.prepare(`SELECT id,email,first_name,last_name,country,account_status,license_active,license_expires_at,auth_version FROM members WHERE id=?`).bind(memberId).first() as Promise<any>,
    // Une commande de renouvellement pending ne masque jamais une licence active existante,
    // quelle que soit sa source (Stripe, PayPal, wallet ou activation manuelle).
    db.prepare(`SELECT id,status,starts_at,expires_at,payment_method,created_at
      FROM finstrategia_licenses WHERE member_id=?
      ORDER BY CASE WHEN status='active' AND (expires_at IS NULL OR datetime(expires_at)>datetime('now'))
        THEN CASE WHEN EXISTS(SELECT 1 FROM legacy_license_import_reviews r
          WHERE r.license_id=finstrategia_licenses.id AND r.review_status='pending') THEN 1 ELSE 0 END
        ELSE 2 END,
               created_at DESC,id DESC LIMIT 1`).bind(memberId).first() as Promise<any>,
  ])
  if (!member) throw new FinstrategiaSSOError('MEMBER_NOT_FOUND', 404, 'Autorisation SSO invalide ou expirée.')

  // Generated historical pack rows are not proof of a multi-year license.
  // Preserve the member entitlement already recorded, bounded by its own expiry.
  if (license && await isUnverifiedImportedLicense(db, license.id)) {
    license.expires_at = member.license_expires_at || null
    if (!member.license_active || !member.license_expires_at) license.status = 'expired'
  }

  const accountStatus = String(member.account_status || 'active').toLowerCase()
  const licenseSnapshot: LicenseSnapshot | null = license ? {
    plan_code: planCode,
    status: mapLicenseStatus(license, accountStatus, Number(member.license_active || 0), unixNow()),
    starts_at: sqlTimestampToIso(license.starts_at),
    expires_at: sqlTimestampToIso(license.expires_at),
  } : null

  return {
    member,
    accountStatus,
    // Dans ce SSO fédéré, LEADER est l'IdP signé : une identité de compte actif
    // avec une adresse syntaxiquement valide est considérée fiable par LEADER.
    emailVerified: accountStatus === 'active' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(member.email || '')),
    license: licenseSnapshot,
  }
}

export function isActiveFinstrategiaLicense(
  license: LicenseSnapshot | null,
  expectedPlanCode: string,
  now = unixNow(),
): license is LicenseSnapshot {
  if (!license || license.plan_code !== expectedPlanCode || license.status !== 'active') return false
  const startsAt = sqlTimestampToUnix(license.starts_at)
  const expiresAt = sqlTimestampToUnix(license.expires_at)
  return startsAt !== null && startsAt <= now && expiresAt !== null && expiresAt > now
}

export function normalizeCountryCode(country: unknown): string | null {
  if (typeof country !== 'string') return null
  const value = country.trim()
  if (/^[A-Za-z]{2}$/.test(value)) return value.toUpperCase()
  const aliases: Record<string, string> = {
    france: 'FR', belgique: 'BE', belgium: 'BE', suisse: 'CH', switzerland: 'CH',
    canada: 'CA', maroc: 'MA', morocco: 'MA', tunisie: 'TN', tunisia: 'TN',
    maurice: 'MU', mauritius: 'MU', 'royaume-uni': 'GB', 'united kingdom': 'GB',
    espagne: 'ES', spain: 'ES', portugal: 'PT', allemagne: 'DE', germany: 'DE',
    italie: 'IT', italy: 'IT', luxembourg: 'LU', sénégal: 'SN', senegal: 'SN',
    guadeloupe: 'FR', martinique: 'FR', guyane: 'FR', 'la réunion': 'FR', reunion: 'FR', mayotte: 'FR',
    cameroun: 'CM', cameroon: 'CM', 'côte d’ivoire': 'CI', "côte d'ivoire": 'CI',
  }
  return aliases[value.toLocaleLowerCase('fr-FR')] || null
}

export async function writeSsoAudit(
  db: D1Database,
  event: {
    requestId: string
    eventType: string
    outcome: 'success' | 'failure'
    clientId?: string | null
    codeId?: string | null
    memberId?: string | null
    errorCode?: string | null
    sourceIpHash?: string | null
  },
): Promise<void> {
  await db.prepare(`
    INSERT INTO finstrategia_sso_audit_events
      (id,request_id,event_type,outcome,client_id,code_id,member_id,error_code,source_ip_hash,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)
  `).bind(
    crypto.randomUUID(), event.requestId, event.eventType, event.outcome,
    event.clientId || null, event.codeId || null, event.memberId || null,
    event.errorCode || null, event.sourceIpHash || null, unixNow(),
  ).run()
}
