// ─────────────────────────────────────────────────────────────
// Routes Admin — Système Email
// ─────────────────────────────────────────────────────────────
import { Hono } from 'hono'
import { verifyJWT } from '../lib/auth.js'
import { sendEmail, sendCustomEmail } from '../lib/mailer.js'
import { getAdminPermissions, requirePermission } from '../middleware/permissions.js'

type Bindings = { DB: D1Database; JWT_SECRET: string; RESEND_WEBHOOK_SECRET?: string }

export const emailAdmin = new Hono<{ Bindings: Bindings }>()
export const emailPublic = new Hono<{ Bindings: Bindings }>()

function decodeBase64(value: string) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4)
  return Uint8Array.from(atob(padded), char => char.charCodeAt(0))
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array) {
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index++) diff |= left[index] ^ right[index]
  return diff === 0
}

async function verifyResendWebhook(rawBody: string, headers: Headers, secret: string) {
  const eventId = headers.get('svix-id') || ''
  const timestamp = headers.get('svix-timestamp') || ''
  const signatures = (headers.get('svix-signature') || '').split(' ').filter(Boolean)
  const seconds = Number(timestamp)
  if (!eventId || !Number.isFinite(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300 || !signatures.length) return ''
  let key: Uint8Array
  try { key = decodeBase64(secret.replace(/^whsec_/, '')) } catch { return '' }
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(`${eventId}.${timestamp}.${rawBody}`)))
  for (const signature of signatures) {
    const [version, encoded] = signature.split(',')
    if (version !== 'v1' || !encoded) continue
    try { if (constantTimeEqual(digest, decodeBase64(encoded))) return eventId } catch {}
  }
  return ''
}

// Webhook Resend public mais signé. Sans secret Cloudflare, la route reste fermée.
emailPublic.post('/webhooks/resend', async c => {
  const secret = c.env.RESEND_WEBHOOK_SECRET
  if (!secret) return c.json({ error: 'Webhook non configuré' }, 503)
  const rawBody = await c.req.text()
  const eventId = await verifyResendWebhook(rawBody, c.req.raw.headers, secret)
  if (!eventId) return c.json({ error: 'Signature invalide' }, 401)
  let event: any
  try { event = JSON.parse(rawBody) } catch { return c.json({ error: 'JSON invalide' }, 400) }
  const type = String(event?.type || '')
  const data = event?.data || {}
  const resendId = String(data.email_id || '')
  const email = String(Array.isArray(data.to) ? data.to[0] || '' : data.to || '').trim().toLowerCase()
  const occurredAt = String(event?.created_at || data.created_at || new Date().toISOString())
  const allowed = new Set(['email.sent','email.delivered','email.delivery_delayed','email.bounced','email.complained','email.failed'])
  if (!allowed.has(type) || !resendId) return c.json({ received: true, ignored: true })
  const deliveryStatus: Record<string,string> = {
    'email.sent':'accepted','email.delivered':'delivered','email.delivery_delayed':'delayed',
    'email.bounced':'bounced','email.complained':'complained','email.failed':'failed',
  }
  const timestampColumn: Record<string,string> = {
    'email.delivered':'delivered_at','email.bounced':'bounced_at',
    'email.complained':'complained_at','email.failed':'failed_at',
  }
  const column = timestampColumn[type]
  const statements = [
    c.env.DB.prepare(`INSERT OR IGNORE INTO resend_webhook_events(event_id,event_type,resend_id,recipient_email,event_created_at) VALUES(?,?,?,?,?)`).bind(eventId,type,resendId,email,occurredAt),
    c.env.DB.prepare(`UPDATE member_security_events SET delivery_status=?,delivery_updated_at=? WHERE provider_message_id=? AND (delivery_updated_at IS NULL OR datetime(?)>=datetime(delivery_updated_at))`).bind(deliveryStatus[type],occurredAt,resendId,occurredAt),
    c.env.DB.prepare(`UPDATE mass_email_recipients SET delivery_status=?,last_event_type=?,last_event_at=?${column ? `,${column}=?` : ''} WHERE resend_id=? AND (last_event_at IS NULL OR datetime(?)>=datetime(last_event_at))`).bind(deliveryStatus[type],type,occurredAt,...(column ? [occurredAt] : []),resendId,occurredAt),
  ]
  if ((type === 'email.bounced' || type === 'email.complained') && email) {
    statements.push(c.env.DB.prepare(`INSERT INTO email_suppressions(email,reason,source) VALUES(?,?,?) ON CONFLICT(email) DO UPDATE SET reason=excluded.reason,source=excluded.source,updated_at=datetime('now')`).bind(email,type === 'email.bounced' ? 'hard_bounce' : 'complaint','resend_webhook'))
  }
  await c.env.DB.batch(statements)
  return c.json({ received: true })
})

// Désabonnement public par jeton opaque propre au destinataire. Le GET ne
// modifie rien afin qu'un scanner de liens ne désabonne pas automatiquement.
emailPublic.get('/unsubscribe/:token', async c => {
  const token = c.req.param('token')
  if (!/^[a-f0-9]{48}$/.test(token)) return c.html('<h1>Lien invalide</h1>',400)
  const recipient = await c.env.DB.prepare(`SELECT 1 ok FROM mass_email_recipients WHERE unsubscribe_token=?`).bind(token).first()
  if (!recipient) return c.html('<h1>Lien invalide ou expiré</h1>',404)
  return c.html(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Désabonnement LEADER</title><body style="font-family:system-ui;background:#080b24;color:#fff;display:grid;place-items:center;min-height:100vh"><main style="max-width:560px;padding:32px;text-align:center"><h1>Se désabonner</h1><p style="color:#aab1cc">Confirmez pour ne plus recevoir les campagnes administratives LEADER.</p><form method="post"><button style="padding:12px 20px;border:0;border-radius:10px;background:#dc2626;color:#fff;font-weight:700">Confirmer le désabonnement</button></form></main></body></html>`)
})
emailPublic.post('/unsubscribe/:token', async c => {
  const token = c.req.param('token')
  if (!/^[a-f0-9]{48}$/.test(token)) return c.html('<h1>Lien invalide</h1>',400)
  const recipient = await c.env.DB.prepare(`SELECT email FROM mass_email_recipients WHERE unsubscribe_token=?`).bind(token).first() as any
  if (!recipient) return c.html('<h1>Lien invalide ou expiré</h1>',404)
  await c.env.DB.prepare(`INSERT INTO email_suppressions(email,reason,source) VALUES(lower(trim(?)),'unsubscribe','mass_email') ON CONFLICT(email) DO UPDATE SET reason='unsubscribe',source='mass_email',updated_at=datetime('now')`).bind(recipient.email).run()
  return c.html('<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Désabonnement LEADER</title><body style="font-family:system-ui;background:#080b24;color:#fff;display:grid;place-items:center;min-height:100vh"><main style="max-width:560px;padding:32px;text-align:center"><h1>Désabonnement confirmé</h1><p style="color:#aab1cc">Vous ne recevrez plus les campagnes administratives LEADER.</p></main></body></html>')
})

// ── Middleware auth admin (même logique que admin.ts) ─────────
emailAdmin.use('/*', async (c, next) => {
  const auth = c.req.header('Authorization')
  if (!auth?.startsWith('Bearer ')) return c.json({ error: 'Non autorisé' }, 401)
  const token = auth.slice(7)
  const payload = await verifyJWT(token, c.env.JWT_SECRET)
  if (!payload || payload.role !== 'admin') return c.json({ error: 'Accès refusé' }, 403)
  const adminRow = await c.env.DB.prepare(
    `SELECT id FROM admin_users WHERE id = ?`
  ).bind(payload.sub).first() as any
  if (!adminRow) return c.json({ error: 'Session invalide', code: 'INVALID_ADMIN_SESSION' }, 401)
  c.set('adminId' as any, adminRow.id as string)
  await next()
})

// ── GET /admin/emails/config ──────────────────────────────────
// Retourne config sous forme d'objet clé→valeur pour le frontend
emailAdmin.get('/config', requirePermission('emails.config'), async (c) => {
  const db = c.env.DB
  const rows = await db.prepare(`SELECT key, value FROM email_config ORDER BY key`).all()
  const config: Record<string, string> = {}
  for (const r of (rows.results as any[])) config[r.key] = r.key === 'resend_api_key' ? (r.value ? '••••••••' : '') : r.value
  return c.json({ config })
})

// ── PATCH /admin/emails/config ────────────────────────────────
emailAdmin.patch('/config', requirePermission('emails.config'), async (c) => {
  const db = c.env.DB
  const { key, value } = await c.req.json()
  if (!key) return c.json({ error: 'key requis' }, 400)
  if (key === 'resend_api_key' && value === '••••••••') return c.json({ success: true, unchanged: true })
  await db.prepare(`UPDATE email_config SET value=? WHERE key=?`).bind(String(value ?? ''), key).run()
  return c.json({ success: true })
})

// ── POST /admin/emails/config/test ───────────────────────────
emailAdmin.post('/config/test', requirePermission('emails.config'), async (c) => {
  const db = c.env.DB
  const body = await c.req.json()
  const to = body.to || body.test_email
  const templateId = body.templateId || 'welcome'
  if (!to) return c.json({ error: 'to (email de test) requis' }, 400)

  const result = await sendEmail(db, {
    to,
    toName: 'Admin Test',
    templateId,
    variables: {
      prenom: 'Admin',
      nom: 'Test',
      email: to,
      membre_id: 'TEST-001',
      pin: '****',
      parrain: 'N/A',
      login_url: 'https://willbeleader.com',
      dashboard_url: 'https://willbeleader.com',
    }
  })

  if (result.success) {
    return c.json({ success: true, resendId: result.resendId })
  } else {
    // Retourner 200 avec success:false pour que le frontend affiche l'erreur proprement
    // (axios throw sur 5xx, ce qui masque le message d'erreur Resend)
    return c.json({ success: false, error: result.error || 'Échec envoi Resend' })
  }
})

// ── GET /admin/emails/templates ───────────────────────────────
// Retourne les templates avec les champs normalisés pour le frontend
emailAdmin.get('/templates', requirePermission('emails.config'), async (c) => {
  const db = c.env.DB
  const rows = await db.prepare(
    `SELECT id, name, description, subject, body_html AS body,
            cta_label AS cta_text, cta_url, is_active AS is_enabled,
            variables, updated_at
     FROM email_templates ORDER BY id`
  ).all()

  // Parser les variables JSON + dériver la catégorie depuis l'id
  const templates = (rows.results as any[]).map(t => {
    let variables: string[] = []
    try { variables = JSON.parse(t.variables || '[]') } catch {}

    // Catégorie dérivée du préfixe de l'id
    let category = 'system'
    if (t.id.startsWith('kyc_'))        category = 'kyc'
    else if (t.id.startsWith('withdrawal_')) category = 'withdrawal'
    else if (t.id === 'welcome' || t.id.startsWith('password_') || t.id.startsWith('login_')) category = 'auth'
    else if (t.id.startsWith('commission_') || t.id.startsWith('package_')) category = 'commission'

    return { ...t, variables, category }
  })

  return c.json({ templates })
})

// ── GET /admin/emails/templates/:id ──────────────────────────
emailAdmin.get('/templates/:id', requirePermission('emails.config'), async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  const tpl = await db.prepare(
    `SELECT id, name, description, subject, body_html AS body,
            cta_label AS cta_text, cta_url, is_active AS is_enabled,
            variables, updated_at
     FROM email_templates WHERE id=?`
  ).bind(id).first() as any
  if (!tpl) return c.json({ error: 'Template introuvable' }, 404)

  let variables: string[] = []
  try { variables = JSON.parse(tpl.variables || '[]') } catch {}

  let category = 'system'
  if (tpl.id.startsWith('kyc_'))           category = 'kyc'
  else if (tpl.id.startsWith('withdrawal_')) category = 'withdrawal'
  else if (tpl.id === 'welcome' || tpl.id.startsWith('password_')) category = 'auth'
  else if (tpl.id.startsWith('commission_') || tpl.id.startsWith('package_')) category = 'commission'

  return c.json({ template: { ...tpl, variables, category } })
})

// ── PATCH /admin/emails/templates/:id ────────────────────────
// Accepte body (= body_html), cta_text (= cta_label), is_enabled (= is_active)
emailAdmin.patch('/templates/:id', requirePermission('emails.config'), async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  const { subject, body, cta_text, cta_url, is_enabled, description } = await c.req.json()

  await db.prepare(
    `UPDATE email_templates SET
       subject   = COALESCE(?, subject),
       body_html = COALESCE(?, body_html),
       cta_label = COALESCE(?, cta_label),
       cta_url   = COALESCE(?, cta_url),
       is_active = COALESCE(?, is_active),
       description = COALESCE(?, description),
       updated_at  = datetime('now')
     WHERE id=?`
  ).bind(
    subject    ?? null,
    body       ?? null,
    cta_text   ?? null,
    cta_url    ?? null,
    is_enabled !== undefined ? (is_enabled ? 1 : 0) : null,
    description ?? null,
    id
  ).run()

  return c.json({ success: true })
})

// ── POST /admin/emails/templates/:id/preview ─────────────────
// Retourne le HTML rendu avec des données de démo
emailAdmin.post('/templates/:id/preview', requirePermission('emails.config'), async (c) => {
  const db = c.env.DB
  const id = c.req.param('id')
  const bodyReq = await c.req.json().catch(() => ({}))

  // Config
  const cfgRows = await db.prepare(`SELECT key, value FROM email_config`).all()
  const cfgMap: Record<string, string> = {}
  for (const r of (cfgRows.results as any[])) cfgMap[r.key] = r.value

  // Template (depuis DB ou depuis le body de la requête pour aperçu live)
  const tpl = await db.prepare(`SELECT * FROM email_templates WHERE id=?`).bind(id).first() as any
  if (!tpl) return c.json({ error: 'Template introuvable' }, 404)

  // Priorité: corps envoyé dans la requête (édition live) sinon DB
  const subjectStr  = bodyReq.subject   || tpl.subject   || ''
  const bodyHtmlStr = bodyReq.body      || tpl.body_html || ''
  const ctaLabel    = bodyReq.cta_text  || tpl.cta_label || ''
  const ctaUrl      = tpl.cta_url || 'https://willbeleader.com'

  // Variables de démo
  const demoVars: Record<string, string> = {
    prenom: 'Jean', nom: 'Dupont', email: 'jean.dupont@exemple.com',
    membre_id: 'MBR-20260001', pin: '7291', parrain: 'Marie Martin',
    login_url: 'https://willbeleader.com',
    dashboard_url: 'https://willbeleader.com',
    reset_url: 'https://willbeleader.com/reset',
    niveau: '1', niveau_nom: 'Identité vérifiée', ancien_niveau: '0', nouveau_niveau: '1',
    date_approbation: new Date().toLocaleDateString('fr-FR'),
    date_expiration: new Date(Date.now() + 365*86400000).toLocaleDateString('fr-FR'),
    date_soumission: new Date().toLocaleDateString('fr-FR'),
    date_demande: new Date().toLocaleDateString('fr-FR'),
    date_traitement: new Date().toLocaleDateString('fr-FR'),
    date: new Date().toLocaleDateString('fr-FR'),
    raison_rejet: 'Document illisible — veuillez soumettre une photo plus nette.',
    montant: '500.00', devise: 'USDT', wallet: 'TQn5x8...mK7pL',
    reseau: 'TRC-20', txid: '0xabc123...def456',
    package_nom: 'Pack Premium',
    date_activation: new Date().toLocaleDateString('fr-FR'),
    jours_restants: '7', type_commission: 'Commission directe',
    source: 'Marie Martin', sla_heures: '48', expire_dans: '24 heures',
    ip: '85.123.45.67', device: 'Chrome / macOS',
    brand_name: cfgMap['brand_name'] || 'LEADER',
    support_email: cfgMap['support_email'] || 'support@entrepreneur0a1.com',
  }

  function replaceVars(text: string, vars: Record<string, string>) {
    return text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`)
  }

  const brandColor   = cfgMap['brand_color']    || '#7C3AED'
  const brandLogoUrl = cfgMap['brand_logo_url'] || ''
  const brandName    = cfgMap['brand_name']     || 'LEADER'
  const supportEmail = cfgMap['support_email']  || ''
  const footerAddr   = cfgMap['footer_address'] || ''

  const subjectR  = replaceVars(subjectStr,  demoVars)
  const bodyR     = replaceVars(bodyHtmlStr, demoVars)
  const ctaLabelR = replaceVars(ctaLabel,    demoVars)
  const ctaUrlR   = replaceVars(ctaUrl,      demoVars)

  const cta = ctaLabelR && ctaUrlR
    ? `<div style="text-align:center;margin:32px 0;">
        <a href="${ctaUrlR}" style="display:inline-block;background:${brandColor};color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:14px 32px;border-radius:10px;">${ctaLabelR}</a>
       </div>`
    : ''

  const logo = brandLogoUrl
    ? `<img src="${brandLogoUrl}" alt="${brandName}" style="height:40px;max-width:160px;object-fit:contain;">`
    : `<span style="font-size:22px;font-weight:800;color:#ffffff;">${brandName}</span>`

  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><title>${subjectR}</title></head>
<body style="margin:0;padding:0;background:#f4f4f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f7;padding:32px 16px;"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;">
<tr><td style="background:${brandColor};border-radius:16px 16px 0 0;padding:28px 40px;text-align:center;">${logo}</td></tr>
<tr><td style="background:#ffffff;padding:40px;border-left:1px solid #e8e8ed;border-right:1px solid #e8e8ed;">
<div style="font-size:15px;line-height:1.7;color:#374151;">${bodyR}</div>${cta}
</td></tr>
<tr><td style="background:#ffffff;padding:0 40px;border-left:1px solid #e8e8ed;border-right:1px solid #e8e8ed;"><hr style="border:none;border-top:1px solid #e8e8ed;margin:0;"></td></tr>
<tr><td style="background:#ffffff;border-radius:0 0 16px 16px;padding:24px 40px;border:1px solid #e8e8ed;border-top:none;">
<p style="margin:0 0 6px;font-size:12px;color:#9ca3af;">Vous recevez cet email car vous êtes membre de <strong>${brandName}</strong>.</p>
${supportEmail ? `<p style="margin:0;font-size:12px;color:#9ca3af;">Support : <a href="mailto:${supportEmail}" style="color:${brandColor};">${supportEmail}</a></p>` : ''}
${footerAddr ? `<p style="margin:4px 0 0;font-size:12px;color:#9ca3af;">${footerAddr}</p>` : ''}
</td></tr>
</table></td></tr></table></body></html>`

  return c.json({ html })
})

// ── GET /admin/emails/logs ────────────────────────────────────
// Retourne les logs avec champs normalisés pour le frontend
emailAdmin.get('/logs', requirePermission('emails.view'), async (c) => {
  const db = c.env.DB
  const status     = c.req.query('status')   || ''
  const templateId = c.req.query('template') || ''
  const page       = Math.max(1, parseInt(c.req.query('page') || '1'))
  const perPage    = 50

  let query = `SELECT id, template_id, recipient_email AS to_email,
                      subject, status, resend_id, error_message, sent_at
               FROM email_logs WHERE 1=1`
  const params: any[] = []
  if (status)     { query += ` AND status=?`;      params.push(status) }
  if (templateId) { query += ` AND template_id=?`; params.push(templateId) }
  query += ` ORDER BY sent_at DESC LIMIT ? OFFSET ?`
  params.push(perPage, (page - 1) * perPage)

  let countQ = `SELECT COUNT(*) as total FROM email_logs WHERE 1=1`
  const countParams: any[] = []
  if (status)     { countQ += ` AND status=?`;      countParams.push(status) }
  if (templateId) { countQ += ` AND template_id=?`; countParams.push(templateId) }

  const [logs, countRow] = await Promise.all([
    db.prepare(query).bind(...params).all(),
    db.prepare(countQ).bind(...(countParams.length ? countParams : [])).first() as any,
  ])

  return c.json({ logs: logs.results, total: countRow?.total || 0, page, per_page: perPage })
})

// ── DELETE /admin/emails/logs ─────────────────────────────────
emailAdmin.delete('/logs', requirePermission('emails.config'), async (c) => {
  const db = c.env.DB
  const result = await db.prepare(
    `DELETE FROM email_logs WHERE sent_at < datetime('now', '-30 days')`
  ).run()
  return c.json({ success: true, deleted: result.meta?.changes || 0 })
})

// ── MAILING DE MASSE ──────────────────────────────────────────
type Audience = { mode?: string; package_ids?: string[]; selected_member_ids?: string[]; excluded_member_ids?: string[]; search?: string }
function audienceSql(audience: Audience) {
  const mode = String(audience.mode || 'all')
  const clauses = [`m.email IS NOT NULL`, `trim(m.email)!=''`, `m.unique_id!='ROOT'`, `trim(m.email) NOT LIKE '% %'`, `trim(m.email) LIKE '%_@_%._%'`, `NOT EXISTS(SELECT 1 FROM email_suppressions es WHERE es.email=lower(trim(m.email)))`]
  const params: any[] = []
  const activeLicense = `(m.license_active=1 AND (m.license_expires_at IS NULL OR datetime(m.license_expires_at)>=datetime('now')))`
  const activePackage = `EXISTS(SELECT 1 FROM package_orders po WHERE po.member_id=m.id AND po.status='validated' AND po.activation_done=1 AND (po.package_expires_at IS NULL OR datetime(po.package_expires_at)>=datetime('now')))`
  if (mode === 'license_active') clauses.push(activeLicense)
  else if (mode === 'license_inactive') clauses.push(`NOT ${activeLicense}`)
  else if (mode === 'has_package') clauses.push(activePackage)
  else if (mode === 'no_package') clauses.push(`NOT ${activePackage}`)
  else if (mode === 'package_ids') {
    const ids = [...new Set((audience.package_ids || []).filter(x => typeof x === 'string' && x.length <= 100))].slice(0, 50)
    if (!ids.length) clauses.push('0=1')
    else { clauses.push(`EXISTS(SELECT 1 FROM package_orders po WHERE po.member_id=m.id AND po.status='validated' AND po.activation_done=1 AND (po.package_expires_at IS NULL OR datetime(po.package_expires_at)>=datetime('now')) AND po.package_id IN (${ids.map(() => '?').join(',')}))`); params.push(...ids) }
  } else if (mode === 'selected') {
    const ids = [...new Set((audience.selected_member_ids || []).filter(x => typeof x === 'string'))].slice(0, 500)
    if (!ids.length) clauses.push('0=1')
    else { clauses.push(`m.id IN (${ids.map(() => '?').join(',')})`); params.push(...ids) }
  }
  const excluded = [...new Set((audience.excluded_member_ids || []).filter(x => typeof x === 'string'))].slice(0, 500)
  if (excluded.length) { clauses.push(`m.id NOT IN (${excluded.map(() => '?').join(',')})`); params.push(...excluded) }
  if (audience.search?.trim()) { clauses.push(`(m.first_name LIKE ? OR m.last_name LIKE ? OR m.email LIKE ? OR m.unique_id LIKE ?)`); const q=`%${audience.search.trim().slice(0,80)}%`; params.push(q,q,q,q) }
  return { where: clauses.join(' AND '), params, mode }
}
function textToEmailHtml(value: string) {
  const escaped = value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
  return escaped.split(/\n{2,}/).map(p => `<p>${p.replace(/\n/g,'<br>')}</p>`).join('')
}
async function auditMassEmail(db: D1Database, adminId: string, action: string, campaignId: string, description: string, metadata: any = {}) {
  const admin = await db.prepare(`SELECT email FROM admin_users WHERE id=?`).bind(adminId).first() as any
  await db.prepare(`INSERT INTO admin_audit_log(id,admin_id,admin_email,action,description,metadata) VALUES(?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(),adminId,admin?.email || '',action,description,JSON.stringify({ campaign_id:campaignId,...metadata })).run()
}

emailAdmin.get('/mass/capabilities', requirePermission('emails.view'), async c => {
  const { perms, isSuperAdmin } = await getAdminPermissions(c.get('adminId' as any) as string,c.env.DB)
  return c.json({
    can_view: isSuperAdmin || perms.has('emails.view'),
    can_send: isSuperAdmin || perms.has('emails.send'),
    can_config: isSuperAdmin || perms.has('emails.config'),
    webhook_configured: Boolean(c.env.RESEND_WEBHOOK_SECRET),
  })
})

emailAdmin.get('/mass/packages', requirePermission('emails.view'), async c => {
  const rows = await c.env.DB.prepare(`SELECT id,name FROM packages WHERE is_active=1 AND deleted_at IS NULL ORDER BY display_order,name`).all()
  return c.json({ packages: rows.results })
})

emailAdmin.post('/mass/audience', requirePermission('emails.view'), async c => {
  const body = await c.req.json() as Audience & { page?: number; per_page?: number }
  const { where, params } = audienceSql(body)
  const page = Math.max(1, Number(body.page || 1)), perPage = Math.min(100, Math.max(10, Number(body.per_page || 50)))
  const [count, rows] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) cnt FROM members m WHERE ${where}`).bind(...params).first() as any,
    c.env.DB.prepare(`SELECT m.id,m.unique_id,m.first_name,m.last_name,m.email,CASE WHEN m.license_active=1 AND (m.license_expires_at IS NULL OR datetime(m.license_expires_at)>=datetime('now')) THEN 1 ELSE 0 END license_active,
      (SELECT group_concat(DISTINCT p.name) FROM package_orders po JOIN packages p ON p.id=po.package_id WHERE po.member_id=m.id AND po.status='validated' AND po.activation_done=1 AND (po.package_expires_at IS NULL OR datetime(po.package_expires_at)>=datetime('now'))) package_names
      FROM members m WHERE ${where} ORDER BY m.first_name,m.last_name LIMIT ? OFFSET ?`).bind(...params,perPage,(page-1)*perPage).all(),
  ])
  return c.json({ total: Number(count?.cnt || 0), members: rows.results, page, per_page: perPage })
})

emailAdmin.post('/mass/campaigns', requirePermission('emails.send'), async c => {
  const body = await c.req.json() as any
  const subject = String(body.subject || '').trim(), text = String(body.body_text || '').trim()
  if (!subject || subject.length > 200) return c.json({ error: 'Objet requis (200 caractères maximum)' },400)
  if (!text || text.length > 20000) return c.json({ error: 'Message requis (20 000 caractères maximum)' },400)
  const ctaUrl = String(body.cta_url || '').trim()
  if (ctaUrl && !/^https:\/\/[a-z0-9.-]+(?:[\/:?#].*)?$/i.test(ctaUrl)) return c.json({ error: 'Le lien du bouton doit être une URL HTTPS valide' },400)
  const requestKey = String(body.request_key || '')
  if (!/^[a-f0-9-]{36}$/i.test(requestKey)) return c.json({ error: 'Clé de requête invalide' },400)
  const existing = await c.env.DB.prepare(`SELECT id,recipient_count FROM mass_email_campaigns WHERE request_key=?`).bind(requestKey).first() as any
  if (existing) return c.json({ success:true,campaign_id:existing.id,recipient_count:existing.recipient_count,already_created:true })
  const audience = body.audience || { mode:'all' }
  const { where, params, mode } = audienceSql(audience)
  const count = await c.env.DB.prepare(`SELECT COUNT(*) cnt FROM members m WHERE ${where}`).bind(...params).first() as any
  const total = Number(count?.cnt || 0)
  if (!total) return c.json({ error: 'Aucun destinataire pour cette sélection' },400)
  if (total > 10000) return c.json({ error: 'Audience trop importante' },400)
  const id = crypto.randomUUID(), adminId = c.get('adminId' as any)
  const savedAudience = JSON.stringify({ ...audience, mode, search: undefined })
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO mass_email_campaigns(id,created_by,subject,body_html,cta_label,cta_url,audience_filter,recipient_count,request_key,last_activity_at)
      VALUES(?,?,?,?,?,?,?,?,?,datetime('now'))`).bind(id,adminId,subject,textToEmailHtml(text),String(body.cta_label||'').slice(0,100),ctaUrl.slice(0,500),savedAudience,total,requestKey),
    c.env.DB.prepare(`INSERT INTO mass_email_recipients(campaign_id,member_id,email,recipient_name,unsubscribe_token,send_key)
      SELECT ?,m.id,lower(trim(m.email)),trim(COALESCE(m.first_name,'')||' '||COALESCE(m.last_name,'')),lower(hex(randomblob(24))),?||':'||m.id FROM members m WHERE ${where}`).bind(id,id,...params),
  ])
  await auditMassEmail(c.env.DB,adminId,'mass_email_created',id,`Campagne e-mail créée pour ${total} destinataire(s)`,{recipient_count:total,subject})
  return c.json({ success:true, campaign_id:id, recipient_count:total })
})

emailAdmin.get('/mass/campaigns', requirePermission('emails.view'), async c => {
  const rows = await c.env.DB.prepare(`SELECT c.id,c.subject,c.status,c.recipient_count,c.sent_count,c.failed_count,c.created_at,c.started_at,c.completed_at,c.last_activity_at,
    (SELECT COUNT(*) FROM mass_email_recipients r WHERE r.campaign_id=c.id AND r.delivery_status='delivered') delivered_count,
    (SELECT COUNT(*) FROM mass_email_recipients r WHERE r.campaign_id=c.id AND r.delivery_status IN ('bounced','complained')) suppressed_count,
    (SELECT COUNT(*) FROM mass_email_recipients r WHERE r.campaign_id=c.id AND r.delivery_status='unknown') unknown_count
    FROM mass_email_campaigns c ORDER BY c.created_at DESC LIMIT 50`).all()
  return c.json({ campaigns: rows.results })
})

emailAdmin.get('/mass/campaigns/:id', requirePermission('emails.view'), async c => {
  const campaign = await c.env.DB.prepare(`SELECT * FROM mass_email_campaigns WHERE id=?`).bind(c.req.param('id')).first() as any
  if (!campaign) return c.json({ error:'Campagne introuvable' },404)
  const failures = await c.env.DB.prepare(`SELECT email,recipient_name,error_message FROM mass_email_recipients WHERE campaign_id=? AND status='failed' ORDER BY email LIMIT 50`).bind(campaign.id).all()
  return c.json({ campaign, failures: failures.results })
})

const MASS_EMAIL_BATCH_SIZE = 10
const MASS_EMAIL_CONCURRENCY = 2

async function runMassEmailBatch<T>(items: T[], worker: (item: T) => Promise<void>) {
  let cursor = 0
  const runners = Array.from({ length: Math.min(MASS_EMAIL_CONCURRENCY, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++]
      await worker(item)
    }
  })
  await Promise.all(runners)
}

emailAdmin.post('/mass/campaigns/:id/send-next', requirePermission('emails.send'), async c => {
  const id = c.req.param('id')
  const campaign = await c.env.DB.prepare(`SELECT * FROM mass_email_campaigns WHERE id=?`).bind(id).first() as any
  if (!campaign) return c.json({ error:'Campagne introuvable' },404)
  if (!['draft','sending'].includes(campaign.status)) return c.json({ error:'Campagne non envoyable',status:campaign.status },409)
  const adminId = c.get('adminId' as any) as string
  const started = await c.env.DB.prepare(`UPDATE mass_email_campaigns SET status='sending',send_started_by=COALESCE(send_started_by,?),started_at=COALESCE(started_at,datetime('now')),last_activity_at=datetime('now') WHERE id=? AND status='draft'`).bind(adminId,id).run()
  if (started.meta?.changes) await auditMassEmail(c.env.DB,adminId,'mass_email_started',id,'Envoi de la campagne démarré')
  const live = await c.env.DB.prepare(`SELECT status FROM mass_email_campaigns WHERE id=?`).bind(id).first() as any
  if (live?.status === 'cancelled') return c.json({ success:true,cancelled:true,done:true,sent:Number(campaign.sent_count||0),failed:Number(campaign.failed_count||0),pending:0 })
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE mass_email_recipients SET status='pending',processing_started_at=NULL,next_attempt_at=datetime('now'),delivery_status='unknown',error_message='reprise idempotente après interruption' WHERE campaign_id=? AND status='processing' AND datetime(processing_started_at)<datetime('now','-5 minutes') AND datetime(COALESCE(first_attempt_at,processing_started_at))>=datetime('now','-23 hours')`).bind(id),
    c.env.DB.prepare(`UPDATE mass_email_recipients SET status='failed',processing_started_at=NULL,delivery_status='unknown',error_message='résultat inconnu hors fenêtre idempotente — examen manuel requis' WHERE campaign_id=? AND status='processing' AND datetime(processing_started_at)<datetime('now','-5 minutes') AND datetime(COALESCE(first_attempt_at,processing_started_at))<datetime('now','-23 hours')`).bind(id),
    c.env.DB.prepare(`UPDATE mass_email_recipients SET status='failed',delivery_status='suppressed',error_message='Adresse désabonnée' WHERE campaign_id=? AND status='pending' AND EXISTS(SELECT 1 FROM email_suppressions es WHERE es.email=mass_email_recipients.email)`).bind(id),
  ])
  const recipients = await c.env.DB.prepare(`SELECT member_id,email,recipient_name,unsubscribe_token,send_key,attempt_count FROM mass_email_recipients WHERE campaign_id=? AND status='pending' AND attempt_count<3 AND (next_attempt_at IS NULL OR datetime(next_attempt_at)<=datetime('now')) ORDER BY member_id LIMIT ${MASS_EMAIL_BATCH_SIZE}`).bind(id).all() as any
  await runMassEmailBatch((recipients.results || []) as any[], async recipient => {
    const claim = await c.env.DB.prepare(`UPDATE mass_email_recipients SET status='processing',processing_started_at=datetime('now'),first_attempt_at=COALESCE(first_attempt_at,datetime('now')),next_attempt_at=NULL,attempt_count=attempt_count+1 WHERE campaign_id=? AND member_id=? AND status='pending' AND attempt_count=?`).bind(id,recipient.member_id,recipient.attempt_count).run()
    if (!claim.meta?.changes) return
    const names = String(recipient.recipient_name || '').split(/\s+/)
    const unsubscribeUrl = `https://willbeleader.com/api/email/unsubscribe/${recipient.unsubscribe_token}`
    const result = await sendCustomEmail(c.env.DB,{to:recipient.email,toName:recipient.recipient_name,subject:campaign.subject,bodyHtml:campaign.body_html,ctaLabel:campaign.cta_label,ctaUrl:campaign.cta_url,unsubscribeUrl,idempotencyKey:recipient.send_key,logReference:`mass:${id}`,variables:{prenom:names[0]||'Membre',nom:names.slice(1).join(' '),email:recipient.email,brand_name:'LEADER'}})
    const attemptNumber = Number(recipient.attempt_count||0)+1
    if (result.success) {
      await c.env.DB.prepare(`UPDATE mass_email_recipients SET status='sent',delivery_status='accepted',resend_id=?,error_message='',accepted_at=datetime('now'),sent_at=datetime('now'),processing_started_at=NULL,next_attempt_at=NULL WHERE campaign_id=? AND member_id=?`).bind(result.resendId||'',id,recipient.member_id).run()
    } else if (result.retryable && attemptNumber < 3) {
      const delay = attemptNumber === 1 ? 2 : 10
      await c.env.DB.prepare(`UPDATE mass_email_recipients SET status='pending',delivery_status=?,error_message=?,processing_started_at=NULL,next_attempt_at=datetime('now',?) WHERE campaign_id=? AND member_id=?`).bind(result.ambiguous?'unknown':'retry_wait',result.error||'Erreur temporaire',`+${delay} seconds`,id,recipient.member_id).run()
    } else {
      await c.env.DB.prepare(`UPDATE mass_email_recipients SET status='failed',delivery_status=?,error_message=?,failed_at=datetime('now'),processing_started_at=NULL,next_attempt_at=NULL WHERE campaign_id=? AND member_id=?`).bind(result.ambiguous?'unknown':'failed',result.error||'Échec définitif',id,recipient.member_id).run()
    }
  })
  const stats = await c.env.DB.prepare(`SELECT SUM(status='sent') sent,SUM(status='failed') failed,SUM(status='pending') pending,SUM(status='processing') processing,MIN(CASE WHEN status='pending' THEN unixepoch(next_attempt_at) END) next_retry FROM mass_email_recipients WHERE campaign_id=?`).bind(id).first() as any
  const done = Number(stats?.pending||0)===0 && Number(stats?.processing||0)===0
  await c.env.DB.prepare(`UPDATE mass_email_campaigns SET sent_count=?,failed_count=?,status=CASE WHEN status='cancelled' THEN 'cancelled' ELSE ? END,last_activity_at=datetime('now'),completed_at=CASE WHEN status!='cancelled' AND ? THEN datetime('now') ELSE completed_at END WHERE id=?`).bind(Number(stats?.sent||0),Number(stats?.failed||0),done?'completed':'sending',done?1:0,id).run()
  const finalCampaign = await c.env.DB.prepare(`SELECT status FROM mass_email_campaigns WHERE id=?`).bind(id).first() as any
  const cancelled = finalCampaign?.status === 'cancelled'
  const retryAfterMs = stats?.next_retry ? Math.max(700,(Number(stats.next_retry)-Math.floor(Date.now()/1000))*1000) : 700
  return c.json({ success:true,done:cancelled||done,cancelled,sent:Number(stats?.sent||0),failed:Number(stats?.failed||0),pending:Number(stats?.pending||0),retry_after_ms:Math.min(30000,retryAfterMs) })
})

emailAdmin.post('/mass/campaigns/:id/cancel', requirePermission('emails.send'), async c => {
  const id=c.req.param('id'),adminId=c.get('adminId' as any) as string
  const result = await c.env.DB.prepare(`UPDATE mass_email_campaigns SET status='cancelled',cancelled_by=?,completed_at=datetime('now'),last_activity_at=datetime('now') WHERE id=? AND status IN ('draft','sending')`).bind(adminId,id).run()
  if(result.meta?.changes) await auditMassEmail(c.env.DB,adminId,'mass_email_cancelled',id,'Campagne e-mail annulée')
  return c.json({ success:!!result.meta?.changes })
})

emailAdmin.post('/mass/campaigns/:id/retry-failed', requirePermission('emails.send'), async c => {
  const id=c.req.param('id'),adminId=c.get('adminId' as any) as string
  const campaign=await c.env.DB.prepare(`SELECT status FROM mass_email_campaigns WHERE id=?`).bind(id).first() as any
  if(!campaign) return c.json({error:'Campagne introuvable'},404)
  if(campaign.status==='cancelled') return c.json({error:'Une campagne annulée ne peut pas être relancée'},409)
  const result=await c.env.DB.prepare(`UPDATE mass_email_recipients SET status='pending',error_message='',next_attempt_at=datetime('now') WHERE campaign_id=? AND status='failed' AND attempt_count<3 AND (delivery_status!='unknown' OR first_attempt_at IS NULL OR datetime(first_attempt_at)>=datetime('now','-23 hours')) AND NOT EXISTS(SELECT 1 FROM email_suppressions es WHERE es.email=mass_email_recipients.email)`).bind(id).run()
  if(result.meta?.changes){await c.env.DB.prepare(`UPDATE mass_email_campaigns SET status='sending',completed_at=NULL,last_activity_at=datetime('now') WHERE id=? AND status!='cancelled'`).bind(id).run();await auditMassEmail(c.env.DB,adminId,'mass_email_retry',id,`${result.meta.changes} échec(s) remis en attente`)}
  return c.json({success:true,retried:Number(result.meta?.changes||0)})
})
