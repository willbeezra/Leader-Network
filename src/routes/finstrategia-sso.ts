import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { createJWT, verifyJWT } from '../lib/auth.js'
import type { Bindings } from '../types/index.js'
import {
  FinstrategiaSSOError,
  configuredNumber,
  generateOpaqueCode,
  isActiveFinstrategiaLicense,
  isValidOpaqueCode,
  isValidState,
  normalizeCountryCode,
  readMemberAndLicense,
  sha256Hex,
  unixNow,
  verifyPartnerAssertion,
  writeSsoAudit,
} from '../lib/finstrategia-sso.js'

const finstrategiaSSO = new Hono<{ Bindings: Bindings }>()

const SSO_SESSION_COOKIE = '__Host-leader_finstrategia_sso'
const SSO_RESUME_COOKIE = '__Host-leader_finstrategia_resume'
const SSO_SESSION_TTL = 12 * 60 * 60
const SSO_RESUME_TTL = 10 * 60
const SSO_RETURN_TTL = 10 * 60

const secureCookieOptions = (maxAge: number) => ({
  path: '/',
  secure: true,
  httpOnly: true,
  sameSite: 'Lax' as const,
  maxAge,
})

function isEnabled(env: Bindings): boolean {
  return String(env.FINSTRATEGIA_SSO_ENABLED || '').toLowerCase() === 'true'
}

function errorResponse(c: any, error: unknown, requestId: string) {
  const known = error instanceof FinstrategiaSSOError
    ? error
    : new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  return c.json({
    error: {
      code: known.code,
      message: known.message,
      request_id: requestId,
      retryable: known.retryable,
    },
  }, known.status)
}

async function requestFingerprint(c: any): Promise<string | null> {
  const ip = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For') || ''
  return ip ? sha256Hex(ip) : null
}

async function auditFailure(c: any, requestId: string, eventType: string, error: unknown, extra: Record<string, any> = {}) {
  const known = error instanceof FinstrategiaSSOError ? error : null
  try {
    await writeSsoAudit(c.env.DB, {
      requestId,
      eventType,
      outcome: 'failure',
      errorCode: known?.code || 'SSO_TEMPORARILY_UNAVAILABLE',
      sourceIpHash: await requestFingerprint(c),
      ...extra,
    })
  } catch { /* L'audit ne doit pas transformer une erreur contrôlée en fuite technique. */ }
}

function assertConfigured(env: Bindings) {
  if (!isEnabled(env)) {
    throw new FinstrategiaSSOError('FINSTRATEGIA_SSO_DISABLED', 503, 'Service SSO temporairement indisponible.')
  }
  if (!env.FINSTRATEGIA_SSO_CLIENT_ID || !env.FINSTRATEGIA_SSO_CALLBACK_URL ||
      !env.FINSTRATEGIA_SSO_START_URL || !env.FINSTRATEGIA_SSO_EXCHANGE_AUDIENCE ||
      !env.FINSTRATEGIA_LICENSE_STATUS_AUDIENCE || !env.FINSTRATEGIA_SSO_PLAN_CODE) {
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }
}

function assertFixedHttpsUrl(value: string, expectedHost = 'finstrategia.com'): URL {
  let url: URL
  try { url = new URL(value) } catch {
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }
  if (url.protocol !== 'https:' || url.hostname !== expectedHost || url.username || url.password) {
    throw new FinstrategiaSSOError('SSO_TEMPORARILY_UNAVAILABLE', 503, 'Service SSO temporairement indisponible.', true)
  }
  return url
}

async function readEligibleMember(db: D1Database, memberId: string) {
  const member = await db.prepare(
    `SELECT id,email,first_name,account_status,auth_version FROM members WHERE id=?`
  ).bind(memberId).first() as any
  if (!member || typeof member.id !== 'string' || !member.id || member.id.length > 128) {
    throw new FinstrategiaSSOError('MEMBER_ID_INVALID', 422, 'Compte membre indisponible.')
  }
  const accountStatus = String(member.account_status || 'active').toLowerCase()
  if (accountStatus === 'suspended') throw new FinstrategiaSSOError('MEMBER_ACCOUNT_SUSPENDED', 403, 'Compte membre indisponible.')
  if (accountStatus !== 'active') throw new FinstrategiaSSOError('MEMBER_ACCOUNT_INACTIVE', 403, 'Compte membre indisponible.')
  if (!member.email) throw new FinstrategiaSSOError('MEMBER_EMAIL_MISSING', 422, 'Compte membre incomplet.')
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(member.email))) {
    throw new FinstrategiaSSOError('MEMBER_EMAIL_INVALID', 422, 'Compte membre incomplet.')
  }
  return member
}

async function issueSsoAuthorization(c: any, memberId: string, state: string, requestId: string, authVersion: number) {
  if (!isValidState(state)) throw new FinstrategiaSSOError('SSO_STATE_INVALID', 400, 'État SSO invalide.')
  const eligible = await readEligibleMember(c.env.DB, memberId)
  if(Number(eligible.auth_version || 0)!==Number(authVersion || 0)) throw new FinstrategiaSSOError('MEMBER_AUTH_INVALID',401,'Session membre invalide.')
  const snapshot = await readMemberAndLicense(c.env.DB, memberId, c.env.FINSTRATEGIA_SSO_PLAN_CODE)
  if (!isActiveFinstrategiaLicense(snapshot.license, c.env.FINSTRATEGIA_SSO_PLAN_CODE)) {
    throw new FinstrategiaSSOError('FINSTRATEGIA_LICENSE_REQUIRED', 403, 'Licence FINSTRATEGIA requise')
  }

  const now = unixNow()
  await Promise.all([
    c.env.DB.prepare(`DELETE FROM finstrategia_sso_assertion_nonces WHERE expires_at<?`).bind(now).run(),
    c.env.DB.prepare(`DELETE FROM finstrategia_sso_codes WHERE expires_at<?`).bind(now - 86_400).run(),
    c.env.DB.prepare(`DELETE FROM finstrategia_sso_browser_sessions WHERE expires_at<?`).bind(now).run(),
    c.env.DB.prepare(`DELETE FROM finstrategia_sso_pending_authorizations WHERE expires_at<?`).bind(now).run(),
  ]).catch(() => {})

  const recent = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count FROM finstrategia_sso_audit_events
     WHERE member_id=? AND event_type='authorization_issued' AND outcome='success' AND created_at>=?`
  ).bind(memberId, now - 60).first() as any
  if (Number(recent?.count || 0) >= 5) {
    throw new FinstrategiaSSOError('RATE_LIMITED', 429, 'Trop de tentatives. Réessayez ultérieurement.', true)
  }

  const live = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count FROM finstrategia_sso_codes WHERE member_id=? AND consumed_at IS NULL AND expires_at>?`
  ).bind(memberId, now).first() as any
  if (Number(live?.count || 0) >= 3) {
    await c.env.DB.prepare(
      `UPDATE finstrategia_sso_codes SET expires_at=? WHERE member_id=? AND consumed_at IS NULL AND expires_at>?`
    ).bind(now, memberId, now).run()
  }

  const ttl = configuredNumber(c.env.FINSTRATEGIA_SSO_CODE_TTL_SECONDS, 90, 60, 120)
  const code = generateOpaqueCode()
  const codeHash = await sha256Hex(code)
  const stateHash = await sha256Hex(state)
  const userAgent = c.req.header('User-Agent') || ''
  const ipHash = await requestFingerprint(c)
  const codeId = crypto.randomUUID()
  const expiresAt = now + ttl

  await c.env.DB.prepare(`
    INSERT INTO finstrategia_sso_codes
      (id,code_hash,member_id,client_id,state_hash,issued_at,expires_at,request_id,created_ip_hash,created_user_agent_hash,auth_version)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).bind(
    codeId, codeHash, memberId, c.env.FINSTRATEGIA_SSO_CLIENT_ID,
    stateHash, now, expiresAt, requestId, ipHash, userAgent ? await sha256Hex(userAgent) : null, authVersion,
  ).run()

  await writeSsoAudit(c.env.DB, {
    requestId,
    eventType: 'authorization_issued',
    outcome: 'success',
    clientId: c.env.FINSTRATEGIA_SSO_CLIENT_ID,
    codeId,
    memberId,
    sourceIpHash: ipHash,
  })

  const callback = assertFixedHttpsUrl(c.env.FINSTRATEGIA_SSO_CALLBACK_URL)
  callback.search = ''
  callback.hash = ''
  callback.searchParams.set('code', code)
  callback.searchParams.set('state', state)
  return { callbackUrl: callback.href, ttl, expiresAt }
}

async function readBrowserSession(c: any) {
  const raw = getCookie(c, SSO_SESSION_COOKIE)
  if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null
  const now = unixNow()
  const session = await c.env.DB.prepare(`
    SELECT s.id,s.member_id,s.impersonated_by,s.return_path,s.expires_at,s.auth_version
    FROM finstrategia_sso_browser_sessions s JOIN members m ON m.id=s.member_id
    WHERE s.session_hash=? AND s.expires_at>? AND s.auth_version=m.auth_version AND m.account_status='active'
  `).bind(await sha256Hex(raw), now).first() as any
  if (!session) {
    deleteCookie(c, SSO_SESSION_COOKIE, { path: '/', secure: true })
    return null
  }
  await c.env.DB.prepare(
    `UPDATE finstrategia_sso_browser_sessions SET last_used_at=? WHERE id=?`
  ).bind(now, session.id).run()
  return session
}

async function createPendingAuthorization(c: any, state: string, requestId: string) {
  const now = unixNow()
  const resumeToken = generateOpaqueCode()
  const resumeHash = await sha256Hex(resumeToken)
  const id = crypto.randomUUID()
  await c.env.DB.prepare(`
    INSERT INTO finstrategia_sso_pending_authorizations
      (id,resume_hash,state,issued_at,expires_at,request_id,created_ip_hash)
    VALUES (?,?,?,?,?,?,?)
  `).bind(id, resumeHash, state, now, now + SSO_RESUME_TTL, requestId, await requestFingerprint(c)).run()
  setCookie(c, SSO_RESUME_COOKIE, resumeToken, secureCookieOptions(SSO_RESUME_TTL))
}

async function readPendingAuthorization(c: any) {
  const raw = getCookie(c, SSO_RESUME_COOKIE)
  if (!raw || !/^[A-Za-z0-9_-]{43}$/.test(raw)) return null
  return c.env.DB.prepare(`
    SELECT id,state,member_id,browser_session_id,impersonated_by,expires_at
    FROM finstrategia_sso_pending_authorizations
    WHERE resume_hash=? AND consumed_at IS NULL AND expires_at>?
  `).bind(await sha256Hex(raw), unixNow()).first() as Promise<any>
}

function normalizeReturnPath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 256) return '/member-view'
  try {
    const parsed = new URL(value, 'https://willbeleader.com')
    if (parsed.origin !== 'https://willbeleader.com') return '/member-view'
    // Le token d'impersonation ne doit jamais être persisté ni renvoyé dans une URL.
    if (parsed.pathname !== '/member-view') return '/member-view'
    return '/member-view'
  } catch {
    return '/member-view'
  }
}

async function createReturnContext(c: any, browserSession: any, requestId: string) {
  const now = unixNow()
  await c.env.DB.prepare(`DELETE FROM finstrategia_sso_return_contexts WHERE expires_at<?`).bind(now).run().catch(() => {})
  await c.env.DB.prepare(`
    INSERT INTO finstrategia_sso_return_contexts
      (id,browser_session_id,member_id,impersonated_by,return_path,request_id,issued_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?)
  `).bind(
    crypto.randomUUID(), browserSession.id, browserSession.member_id,
    browserSession.impersonated_by || null, normalizeReturnPath(browserSession.return_path),
    requestId, now, now + SSO_RETURN_TTL,
  ).run()
}

function licenseRequiredPage(c: any) {
  return c.html(`<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Licence FINSTRATEGIA requise — LEADER</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f7fa;font-family:system-ui,sans-serif;color:#15324a}
    main{width:min(560px,calc(100% - 40px));background:#fff;border:1px solid #dce5ec;border-radius:16px;padding:36px;box-shadow:0 12px 34px rgba(15,45,68,.09);text-align:center}
    h1{font-size:24px;margin:0 0 14px}p{line-height:1.6;color:#5a6d7c}.status{background:#fff7e8;border-radius:10px;padding:14px;margin:22px 0;color:#7a4b00}
    a{display:inline-block;background:#123c5a;color:#fff;text-decoration:none;font-weight:700;padding:13px 22px;border-radius:8px}
  </style>
</head>
<body><main>
  <h1>Licence FINSTRATEGIA requise</h1>
  <p class="status">Votre compte LEADER ne dispose pas actuellement d’une licence FINSTRATEGIA active et valide.</p>
  <p>Aucune licence n’a été créée ou modifiée automatiquement.</p>
  <a href="/member-view">Retourner à LEADER</a>
</main></body></html>`, 403)
}

finstrategiaSSO.post('/sso/session', async (c) => {
  const requestId = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  try {
    assertConfigured(c.env)
    const auth = c.req.header('Authorization')
    if (!auth?.startsWith('Bearer ')) throw new FinstrategiaSSOError('MEMBER_AUTH_REQUIRED', 401, 'Authentification membre requise.')
    const payload = await verifyJWT(auth.slice(7), c.env.JWT_SECRET) as any
    if (!payload || payload.role !== 'member') throw new FinstrategiaSSOError('MEMBER_AUTH_INVALID', 401, 'Session membre invalide.')
    await readEligibleMember(c.env.DB, payload.sub)

    let body: any
    try { body = await c.req.json() } catch { body = {} }
    const returnPath = normalizeReturnPath(body?.return_path)
    const now = unixNow()
    const expiresAt = Math.min(now + SSO_SESSION_TTL, Number(payload.exp || now))
    if (expiresAt <= now) throw new FinstrategiaSSOError('MEMBER_AUTH_INVALID', 401, 'Session membre invalide.')
    const rawSession = generateOpaqueCode()
    const sessionId = crypto.randomUUID()
    const impersonatedBy = typeof payload.impersonated_by === 'string' ? payload.impersonated_by : null
    const userAgent = c.req.header('User-Agent') || ''

    await c.env.DB.prepare(`
      INSERT INTO finstrategia_sso_browser_sessions
        (id,session_hash,member_id,impersonated_by,issued_at,expires_at,last_used_at,created_ip_hash,user_agent_hash,return_path,auth_version)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
    `).bind(
      sessionId, await sha256Hex(rawSession), payload.sub, impersonatedBy,
      now, expiresAt, now, await requestFingerprint(c), userAgent ? await sha256Hex(userAgent) : null,
      returnPath, Number(payload.auth_version || 0),
    ).run()
    setCookie(c, SSO_SESSION_COOKIE, rawSession, secureCookieOptions(expiresAt - now))

    const pending = await readPendingAuthorization(c)
    if (pending) {
      await c.env.DB.prepare(`
        UPDATE finstrategia_sso_pending_authorizations
        SET member_id=?,browser_session_id=?,impersonated_by=?
        WHERE id=? AND consumed_at IS NULL AND expires_at>?
      `).bind(payload.sub, sessionId, impersonatedBy, pending.id, now).run()
    }
    return c.json({ success: true, resume_pending: !!pending, impersonating: !!impersonatedBy })
  } catch (error) {
    await auditFailure(c, requestId, 'browser_session_failed', error)
    return errorResponse(c, error, requestId)
  }
})

finstrategiaSSO.get('/sso/complete', async (c) => {
  const requestId = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  let memberId: string | null = null
  try {
    assertConfigured(c.env)
    const browserSession = await readBrowserSession(c)
    let returnPath = '/member-view'
    if (browserSession) {
      memberId = browserSession.member_id
      returnPath = normalizeReturnPath(browserSession.return_path)
      const now = unixNow()
      const completed = await c.env.DB.prepare(`
        UPDATE finstrategia_sso_return_contexts
        SET completed_at=?
        WHERE id=(
          SELECT id FROM finstrategia_sso_return_contexts
          WHERE browser_session_id=? AND member_id=?
            AND completed_at IS NULL AND expires_at>?
          ORDER BY issued_at DESC LIMIT 1
        )
        RETURNING id,return_path
      `).bind(now, browserSession.id, browserSession.member_id, now).first() as any
      if (completed) returnPath = normalizeReturnPath(completed.return_path)
      await writeSsoAudit(c.env.DB, {
        requestId,
        eventType: completed ? 'sso_return_completed' : 'sso_return_context_missing',
        outcome: 'success',
        memberId,
        sourceIpHash: await requestFingerprint(c),
      })
    }
    const target = new URL(returnPath, c.req.url)
    target.search = ''
    target.hash = ''
    target.searchParams.set('finstrategia_sso_complete', '1')
    return c.redirect(target.pathname + target.search, 302)
  } catch (error) {
    await auditFailure(c, requestId, 'sso_return_failed', error, { memberId })
    return c.redirect('/member-view?finstrategia_sso_complete=1', 302)
  }
})

finstrategiaSSO.post('/sso/return-session', async (c) => {
  const requestId = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  try {
    assertConfigured(c.env)
    const browserSession = await readBrowserSession(c)
    if (!browserSession) throw new FinstrategiaSSOError('MEMBER_AUTH_REQUIRED', 401, 'Authentification membre requise.')
    const now = unixNow()
    const context = await c.env.DB.prepare(`
      UPDATE finstrategia_sso_return_contexts
      SET delivered_at=?
      WHERE id=(
        SELECT id FROM finstrategia_sso_return_contexts
        WHERE browser_session_id=? AND member_id=?
          AND completed_at IS NOT NULL AND delivered_at IS NULL AND expires_at>?
        ORDER BY completed_at DESC LIMIT 1
      )
      RETURNING member_id,impersonated_by
    `).bind(now, browserSession.id, browserSession.member_id, now).first() as any
    if (!context) return c.json({ restored: false })

    const member = await readEligibleMember(c.env.DB, context.member_id)
    if(Number(member.auth_version || 0)!==Number(browserSession.auth_version || 0)) throw new FinstrategiaSSOError('MEMBER_AUTH_INVALID',401,'Session membre invalide.')
    const impersonatedBy = typeof context.impersonated_by === 'string' ? context.impersonated_by : null
    const payload: any = {
      sub: member.id,
      email: String(member.email).toLowerCase().trim(),
      role: 'member',
      auth_version: Number(member.auth_version || 0),
    }
    if (impersonatedBy) payload.impersonated_by = impersonatedBy
    const token = await createJWT(payload, c.env.JWT_SECRET, impersonatedBy ? 0.083 : 0.5)
    return c.json({ restored: true, token, impersonating: !!impersonatedBy })
  } catch (error) {
    await auditFailure(c, requestId, 'sso_return_session_failed', error)
    return errorResponse(c, error, requestId)
  }
})

finstrategiaSSO.post('/sso/logout', async (c) => {
  c.header('Cache-Control', 'no-store')
  const raw = getCookie(c, SSO_SESSION_COOKIE)
  if (raw && /^[A-Za-z0-9_-]{43}$/.test(raw)) {
    await c.env.DB.prepare(
      `DELETE FROM finstrategia_sso_browser_sessions WHERE session_hash=?`
    ).bind(await sha256Hex(raw)).run().catch(() => {})
  }
  deleteCookie(c, SSO_SESSION_COOKIE, { path: '/', secure: true })
  deleteCookie(c, SSO_RESUME_COOKIE, { path: '/', secure: true })
  return c.json({ success: true })
})

finstrategiaSSO.get('/sso/authorize', async (c) => {
  const requestId = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  let memberId: string | null = null
  try {
    assertConfigured(c.env)
    const state = c.req.query('finstrategia_sso_state') || ''
    if (!isValidState(state)) throw new FinstrategiaSSOError('SSO_STATE_INVALID', 400, 'État SSO invalide.')
    const browserSession = await readBrowserSession(c)
    if (!browserSession) {
      await createPendingAuthorization(c, state, requestId)
      return c.redirect('/login?finstrategia_sso_resume=1', 302)
    }
    memberId = browserSession.member_id
    const authorization = await issueSsoAuthorization(c, memberId, state, requestId, Number(browserSession.auth_version || 0))
    await createReturnContext(c, browserSession, requestId)
    return c.redirect(authorization.callbackUrl, 302)
  } catch (error) {
    await auditFailure(c, requestId, 'authorization_failed', error, { memberId })
    if (error instanceof FinstrategiaSSOError && error.code === 'FINSTRATEGIA_LICENSE_REQUIRED') {
      return licenseRequiredPage(c)
    }
    return errorResponse(c, error, requestId)
  }
})

finstrategiaSSO.get('/sso/resume', async (c) => {
  const requestId = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  let memberId: string | null = null
  try {
    assertConfigured(c.env)
    const pending = await readPendingAuthorization(c)
    if (!pending) return c.redirect('/member-view', 302)
    const browserSession = await readBrowserSession(c)
    if (!browserSession) return c.redirect('/login?finstrategia_sso_resume=1', 302)
    memberId = browserSession.member_id
    if (pending.member_id && pending.member_id !== memberId) {
      deleteCookie(c, SSO_RESUME_COOKIE, { path: '/', secure: true })
      throw new FinstrategiaSSOError('MEMBER_AUTH_INVALID', 401, 'Session membre invalide.')
    }

    const consumed = await c.env.DB.prepare(`
      UPDATE finstrategia_sso_pending_authorizations
      SET consumed_at=?,member_id=?,browser_session_id=?,impersonated_by=?
      WHERE id=? AND consumed_at IS NULL AND expires_at>?
      RETURNING id,state
    `).bind(
      unixNow(), memberId, browserSession.id, browserSession.impersonated_by || null,
      pending.id, unixNow(),
    ).first() as any
    if (!consumed) throw new FinstrategiaSSOError('SSO_STATE_INVALID', 400, 'État SSO invalide.')
    deleteCookie(c, SSO_RESUME_COOKIE, { path: '/', secure: true })
    const authorization = await issueSsoAuthorization(c, memberId, consumed.state, requestId, Number(browserSession.auth_version || 0))
    await createReturnContext(c, browserSession, requestId)
    return c.redirect(authorization.callbackUrl, 302)
  } catch (error) {
    await auditFailure(c, requestId, 'authorization_resume_failed', error, { memberId })
    if (error instanceof FinstrategiaSSOError && error.code === 'FINSTRATEGIA_LICENSE_REQUIRED') {
      return licenseRequiredPage(c)
    }
    return errorResponse(c, error, requestId)
  }
})

finstrategiaSSO.post('/sso/authorize', async (c) => {
  const requestId = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  let memberId: string | null = null
  try {
    assertConfigured(c.env)
    const auth = c.req.header('Authorization')
    if (!auth?.startsWith('Bearer ')) throw new FinstrategiaSSOError('MEMBER_AUTH_REQUIRED', 401, 'Authentification membre requise.')
    const payload = await verifyJWT(auth.slice(7), c.env.JWT_SECRET) as any
    if (!payload || payload.role !== 'member') throw new FinstrategiaSSOError('MEMBER_AUTH_INVALID', 401, 'Session membre invalide.')
    memberId = payload.sub
    let body: any
    try { body = await c.req.json() } catch { body = null }
    const authorization = await issueSsoAuthorization(c, memberId, body?.state || '', requestId, Number(payload.auth_version || 0))
    return c.json({
      redirect_url: authorization.callbackUrl,
      expires_in: authorization.ttl,
      expires_at: authorization.expiresAt,
    })
  } catch (error) {
    await auditFailure(c, requestId, 'authorization_failed', error, { memberId })
    return errorResponse(c, error, requestId)
  }
})

finstrategiaSSO.post('/sso/exchange', async (c) => {
  const requestId = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  let clientId: string | null = null
  let codeId: string | null = null
  let memberId: string | null = null

  try {
    assertConfigured(c.env)
    const sourceIpHash = await requestFingerprint(c)
    if (sourceIpHash) {
      const failedByIp = await c.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM finstrategia_sso_audit_events
         WHERE source_ip_hash=? AND outcome='failure'
           AND event_type IN ('exchange_failed','license_status_failed') AND created_at>=?`
      ).bind(sourceIpHash, unixNow() - 60).first() as any
      if (Number(failedByIp?.count || 0) >= 10) {
        throw new FinstrategiaSSOError('RATE_LIMITED', 429, 'Trop de requêtes. Réessayez ultérieurement.', true)
      }
    }
    const partner = await verifyPartnerAssertion(
      c.env.DB,
      c.env,
      c.req.header('Authorization'),
      c.env.FINSTRATEGIA_SSO_EXCHANGE_AUDIENCE,
    )
    clientId = partner.clientId

    const now = unixNow()
    const recent = await c.env.DB.prepare(
      `SELECT COUNT(*) AS count FROM finstrategia_sso_audit_events
       WHERE client_id=? AND event_type IN ('exchange_succeeded','exchange_failed') AND created_at>=?`
    ).bind(clientId, now - 60).first() as any
    if (Number(recent?.count || 0) >= 60) {
      throw new FinstrategiaSSOError('RATE_LIMITED', 429, 'Trop de requêtes. Réessayez ultérieurement.', true)
    }

    let body: any
    try { body = await c.req.json() } catch { body = null }
    if (body?.code == null) throw new FinstrategiaSSOError('SSO_CODE_MISSING', 400, 'Autorisation SSO invalide ou expirée.')
    if (!isValidOpaqueCode(body.code)) throw new FinstrategiaSSOError('SSO_CODE_INVALID', 400, 'Autorisation SSO invalide ou expirée.')
    const codeHash = await sha256Hex(body.code)

    // UPDATE conditionnel + RETURNING : une seule requête concurrente peut consommer le code.
    const consumed = await c.env.DB.prepare(`
      UPDATE finstrategia_sso_codes
      SET consumed_at=?, consumed_by_client_id=?
      WHERE code_hash=? AND client_id=? AND consumed_at IS NULL AND expires_at>?
      RETURNING id,member_id,request_id,auth_version
    `).bind(now, clientId, codeHash, clientId, now).first() as any

    if (!consumed) {
      const existing = await c.env.DB.prepare(
        `SELECT consumed_at,expires_at FROM finstrategia_sso_codes WHERE code_hash=? AND client_id=?`
      ).bind(codeHash, clientId).first() as any
      if (existing?.consumed_at != null) throw new FinstrategiaSSOError('SSO_CODE_ALREADY_USED', 409, 'Autorisation SSO invalide ou expirée.')
      if (existing && Number(existing.expires_at) <= now) throw new FinstrategiaSSOError('SSO_CODE_EXPIRED', 400, 'Autorisation SSO invalide ou expirée.')
      throw new FinstrategiaSSOError('SSO_CODE_INVALID', 400, 'Autorisation SSO invalide ou expirée.')
    }

    codeId = consumed.id
    memberId = consumed.member_id
    const snapshot = await readMemberAndLicense(c.env.DB, memberId, c.env.FINSTRATEGIA_SSO_PLAN_CODE)
    if (snapshot.accountStatus === 'suspended') throw new FinstrategiaSSOError('MEMBER_ACCOUNT_SUSPENDED', 403, 'Compte membre indisponible.')
    if (snapshot.accountStatus !== 'active') throw new FinstrategiaSSOError('MEMBER_ACCOUNT_INACTIVE', 403, 'Compte membre indisponible.')
    if (!isActiveFinstrategiaLicense(snapshot.license, c.env.FINSTRATEGIA_SSO_PLAN_CODE)) {
      throw new FinstrategiaSSOError('FINSTRATEGIA_LICENSE_REQUIRED', 403, 'Licence FINSTRATEGIA requise')
    }

    const member = snapshot.member
    if(Number(member.auth_version || 0)!==Number(consumed.auth_version || 0)) throw new FinstrategiaSSOError('MEMBER_AUTH_INVALID',401,'Autorisation expirée.')
    if (!member.email) throw new FinstrategiaSSOError('MEMBER_EMAIL_MISSING', 422, 'Compte membre incomplet.')
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(member.email))) {
      throw new FinstrategiaSSOError('MEMBER_EMAIL_INVALID', 422, 'Compte membre incomplet.')
    }

    await writeSsoAudit(c.env.DB, {
      requestId,
      eventType: 'exchange_succeeded',
      outcome: 'success',
      clientId,
      codeId,
      memberId,
      sourceIpHash: await requestFingerprint(c),
    })

    return c.json({
      schema_version: '1.0',
      leader_user_id: member.id,
      email: String(member.email).toLowerCase().trim(),
      email_verified: snapshot.emailVerified,
      first_name: member.first_name,
      last_name: member.last_name,
      country_code: normalizeCountryCode(member.country),
      account_status: snapshot.accountStatus,
      license: snapshot.license,
    })
  } catch (error) {
    await auditFailure(c, requestId, 'exchange_failed', error, { clientId, codeId, memberId })
    return errorResponse(c, error, requestId)
  }
})

finstrategiaSSO.post('/license/status', async (c) => {
  const requestId = crypto.randomUUID()
  c.header('Cache-Control', 'no-store')
  c.header('X-Request-ID', requestId)
  let clientId: string | null = null
  let memberId: string | null = null

  try {
    assertConfigured(c.env)
    const sourceIpHash = await requestFingerprint(c)
    if (sourceIpHash) {
      const failedByIp = await c.env.DB.prepare(
        `SELECT COUNT(*) AS count FROM finstrategia_sso_audit_events
         WHERE source_ip_hash=? AND outcome='failure'
           AND event_type IN ('exchange_failed','license_status_failed') AND created_at>=?`
      ).bind(sourceIpHash, unixNow() - 60).first() as any
      if (Number(failedByIp?.count || 0) >= 10) {
        throw new FinstrategiaSSOError('RATE_LIMITED', 429, 'Trop de requêtes. Réessayez ultérieurement.', true)
      }
    }
    const partner = await verifyPartnerAssertion(
      c.env.DB,
      c.env,
      c.req.header('Authorization'),
      c.env.FINSTRATEGIA_LICENSE_STATUS_AUDIENCE,
    )
    clientId = partner.clientId

    let body: any
    try { body = await c.req.json() } catch { body = null }
    if (typeof body?.leader_user_id !== 'string' || !body.leader_user_id || body.leader_user_id.length > 128) {
      throw new FinstrategiaSSOError('MEMBER_ID_INVALID', 422, 'Identifiant membre invalide.')
    }
    memberId = body.leader_user_id

    const snapshot = await readMemberAndLicense(c.env.DB, memberId, c.env.FINSTRATEGIA_SSO_PLAN_CODE)
    const now = unixNow()
    await writeSsoAudit(c.env.DB, {
      requestId,
      eventType: 'license_status_checked',
      outcome: 'success',
      clientId,
      memberId,
      sourceIpHash: await requestFingerprint(c),
    })

    return c.json({
      schema_version: '1.0',
      leader_user_id: memberId,
      account_status: snapshot.accountStatus,
      email_verified: snapshot.emailVerified,
      license: snapshot.license,
      checked_at: now,
    })
  } catch (error) {
    await auditFailure(c, requestId, 'license_status_failed', error, { clientId, memberId })
    return errorResponse(c, error, requestId)
  }
})

export { finstrategiaSSO }
