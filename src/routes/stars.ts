// ============================================================
// LEADER NETWORK × STARS — Intégration SSO & API
// ============================================================
// Ce fichier gère toute la communication entre LEADER et STARS :
//
// GET  /api/stars/sso          → Génère JWT SSO + sync membre + redirect_url
// GET  /api/stars/ping         → Test connectivité API STARS
// GET  /api/stars/widget-config → Config publique widget (sans auth)
//
// Sécurité : STARS_SSO_SECRET (Cloudflare secret) pour signer les JWT
//            STARS_API_KEY    (Cloudflare secret) pour les appels API sortants
// ============================================================

import { Hono } from 'hono'
import type { Bindings } from '../types/index.js'

export const starsRouter = new Hono<{ Bindings: Bindings }>()

// ── Helper : signer un JWT HS256 (Web Crypto — pas de librairie externe) ─────
async function signJWT(payload: Record<string, any>, secret: string): Promise<string> {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  const body   = btoa(JSON.stringify(payload)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  const toSign = `${header}.${body}`
  const key    = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  )
  const sig    = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(toSign))
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  return `${toSign}.${sigB64}`
}

// ── Helper : charger toutes les configs STARS depuis system_config ────────────
async function loadStarsConfigs(db: D1Database): Promise<Record<string, string>> {
  const keys = [
    'stars_enabled',
    'stars_widget_enabled',
    'stars_api_url',
    'stars_iframe_url',
  ]
  const defaults: Record<string, string> = {
    stars_enabled:        '0',
    stars_widget_enabled: '0',
    stars_api_url:        '',
    stars_iframe_url:     '',
  }
  try {
    const placeholders = keys.map(() => '?').join(',')
    const rows = await db.prepare(
      `SELECT key, value FROM system_config WHERE key IN (${placeholders})`
    ).bind(...keys).all()
    const cfg = { ...defaults }
    for (const row of (rows.results || []) as any[]) cfg[row.key] = row.value
    return cfg
  } catch {
    return defaults
  }
}

// ── Helper : vérifier le JWT LN du membre ────────────────────────────────────
async function verifyMemberJWT(token: string, jwtSecret: string): Promise<string> {
  const [h, p, sigB64] = token.split('.')
  if (!h || !p || !sigB64) throw new Error('JWT malformé')
  const claims = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/')))
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(jwtSecret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
  )
  const sig   = Uint8Array.from(atob(sigB64.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
  const valid = await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(`${h}.${p}`))
  if (!valid) throw new Error('Signature invalide')
  if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) throw new Error('Token expiré')
  const memberId = claims.sub || claims.id || claims.memberId
  if (!memberId) throw new Error('sub manquant')
  return memberId
}

// ── Helper : fire-and-forget sync membre vers STARS ──────────────────────────
async function syncMemberToStars(
  apiUrl: string,
  apiKey: string,
  payload: { leader_id: string; level: number; package: string }
): Promise<void> {
  if (!apiUrl || !apiKey) return
  const url = `${apiUrl.replace(/\/$/, '')}/member/sync`
  let attempt = 0
  const delays = [1000, 2000, 4000]
  while (attempt < 3) {
    try {
      const res = await fetch(url, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body:    JSON.stringify(payload)
      })
      if (res.ok) return
      if (res.status < 500) return // 4xx → pas de retry
    } catch { /* réseau — retry */ }
    await new Promise(r => setTimeout(r, delays[attempt]))
    attempt++
  }
}

// ════════════════════════════════════════════════════════════════════════════
// GET /api/stars/widget-config  — PUBLIC (sans auth)
// Retourne si le widget STARS est activé pour le dashboard membre
// ════════════════════════════════════════════════════════════════════════════
starsRouter.get('/stars/widget-config', async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database
  try {
    const row = await db.prepare(
      `SELECT value FROM system_config WHERE key = 'stars_widget_enabled' LIMIT 1`
    ).first() as any
    const enabled = row?.value === '1'
    return c.json({ stars_widget_enabled: enabled })
  } catch {
    return c.json({ stars_widget_enabled: false })
  }
})

// ════════════════════════════════════════════════════════════════════════════
// GET /api/stars/sso
// Génère un JWT SSO HS256 pour connecter automatiquement le membre sur STARS
// Flow : auth LN → lire membre + package_slug → level → JWT → sync → redirect_url
// ════════════════════════════════════════════════════════════════════════════
starsRouter.get('/stars/sso', async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  // ── 1. Authentifier le membre LN ─────────────────────────────────────────
  const authHeader = c.req.header('Authorization') || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  if (!token) return c.json({ error: 'Authorization Bearer requis', code: 'MISSING_AUTH' }, 401)

  let memberId: string
  try {
    memberId = await verifyMemberJWT(token, env.JWT_SECRET as string)
  } catch (e: any) {
    return c.json({ error: 'Token LN invalide', code: 'INVALID_TOKEN', detail: e?.message }, 401)
  }

  // ── 2. Charger le membre + son package actif ──────────────────────────────
  const member = await db.prepare(
    `SELECT m.id, m.email, m.first_name, m.last_name, m.unique_id, m.member_status, m.current_rank,
            (SELECT p.slug FROM package_orders po
             JOIN packages p ON p.id = po.package_id
             WHERE po.member_id = m.id AND po.status = 'validated' AND p.slug != 'licence'
               AND (po.package_id NOT LIKE 'pkg-wbc-%' OR
                 (po.activation_done=1 AND datetime(po.activated_at)<=datetime('now')
                  AND datetime(po.package_expires_at)>datetime('now')))
             ORDER BY po.created_at DESC LIMIT 1) as package_slug
     FROM members m WHERE m.id = ? LIMIT 1`
  ).bind(memberId).first() as any
  if (!member) return c.json({ error: 'Membre introuvable', code: 'MEMBER_NOT_FOUND' }, 404)

  // ── 3. Charger la config STARS ───────────────────────────────────────────
  const cfg       = await loadStarsConfigs(db)
  const ssoSecret = env.STARS_SSO_SECRET as string | undefined
  const apiKey    = env.STARS_API_KEY    as string | undefined
  const apiUrl    = cfg.stars_api_url    || ''
  const iframeUrl = cfg.stars_iframe_url || apiUrl

  // ── 4. Déterminer le level STARS selon le package ────────────────────────
  let level = 0
  if (member.package_slug) {
    const levelKey = `stars_level_pack_${member.package_slug}`
    const levelRow = await db.prepare(
      `SELECT value FROM system_config WHERE key = ? LIMIT 1`
    ).bind(levelKey).first() as any
    level = levelRow?.value ? (parseInt(levelRow.value) || 0) : 0
  }

  // ── 5. Mode dégradé si secret absent ─────────────────────────────────────
  if (!ssoSecret) {
    console.warn('[STARS SSO] STARS_SSO_SECRET non configuré — mode dégradé')
    return c.json({
      success:      true,
      degraded:     true,
      member_id:    member.id,
      email:        member.email,
      package:      member.package_slug || 'none',
      level,
      iframe_url:   iframeUrl,
      message:      'STARS_SSO_SECRET non configuré — token SSO non généré'
    })
  }

  // ── 6. Générer le JWT SSO (exp 5 min) ────────────────────────────────────
  const now = Math.floor(Date.now() / 1000)
  const ssoPayload = {
    sub:            member.id,
    leader_id:      member.unique_id || String(member.id),
    email:          member.email,
    first_name:     member.first_name || '',
    last_name:      member.last_name  || '',
    package:        member.package_slug || 'none',
    level,
    member_status:  member.member_status || '',
    current_rank:   member.current_rank  || 'none',
    iat:            now,
    exp:            now + 300 // 5 minutes
  }

  const ssoToken = await signJWT(ssoPayload, ssoSecret)

  // ── 7. Construire l'URL de redirect ──────────────────────────────────────
  if (!iframeUrl) {
    return c.json({ error: 'stars_iframe_url non configurée', code: 'MISSING_CONFIG' }, 503)
  }
  const separator  = iframeUrl.includes('?') ? '&' : '?'
  const redirectUrl = `${iframeUrl}${separator}token=${ssoToken}`

  // ── 8. Sync membre vers STARS (fire-and-forget) ──────────────────────────
  if (apiUrl && apiKey) {
    c.executionCtx?.waitUntil(
      syncMemberToStars(apiUrl, apiKey, {
        leader_id: member.unique_id || String(member.id),
        level,
        package:   member.package_slug || 'none'
      })
    )
  }

  console.log(`[STARS SSO] ✅ Token généré — member=${member.email} package=${member.package_slug || 'none'} level=${level}`)

  return c.json({
    success:      true,
    redirect_url: redirectUrl,
    sso_token:    ssoToken,
    member_id:    member.id,
    email:        member.email,
    package:      member.package_slug || 'none',
    level,
    expires_in:   300
  })
})

// ════════════════════════════════════════════════════════════════════════════
// GET /api/stars/ping  (auth membre requis)
// Test de connectivité vers l'API STARS — utilisé depuis le bouton admin
// ════════════════════════════════════════════════════════════════════════════
starsRouter.get('/stars/ping', async (c) => {
  const env    = c.env as any
  const db     = env.DB as D1Database
  const apiKey = env.STARS_API_KEY as string | undefined

  const cfg    = await loadStarsConfigs(db)
  const apiUrl = cfg.stars_api_url

  if (!apiUrl) return c.json({ success: false, error: 'stars_api_url non configurée' }, 503)
  if (!apiKey) return c.json({ success: false, error: 'STARS_API_KEY non configurée' }, 503)

  try {
    const res = await fetch(`${apiUrl.replace(/\/$/, '')}/ping`, {
      method:  'GET',
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal:  AbortSignal.timeout(5000)
    })
    const body = await res.json().catch(() => ({}))
    return c.json({ success: res.ok, status: res.status, response: body })
  } catch (e: any) {
    return c.json({ success: false, error: e?.message || 'Erreur réseau' }, 503)
  }
})
