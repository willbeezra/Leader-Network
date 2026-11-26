// ============================================================
// LEADER — Routes Broker Triomarkets
// Flow : Membre choisit package → redirection Triomarkets →
//        webhook On Registration → webhook On Deposit → activation BV
// ============================================================
import { Hono } from 'hono'
import { isWbc, validWbcOrder } from '../lib/wbc.js'
import { creditNewMemberDreamiles } from '../lib/dreamiles-acquisition.js'
import { verifyJWT, generateId } from '../lib/auth.js'
import { activateAndReward, createNotification, checkSubscriptionAccess, walletOperation, creditSubscriptionRewards, reverseBVEvent, syncToLuxia } from '../lib/mlm.js'

// Les inscriptions Trio antérieures au retrait restent honorées après la fermeture
// des offres à la vente. Aucune nouvelle inscription n'est éligible à cette exception.
const RETIRED_TRIO_PACKAGE_IDS = [
  'pkg-trio-production', 'pkg-trio-developpement',
  'pkg-trio-pinacle', 'pkg-trio-influence',
]

async function canFulfillRetiredTrioRegistration(
  db: D1Database, registrationId: string, memberId: string
): Promise<boolean> {
  const eligible = await db.prepare(
    `SELECT br.id FROM broker_registrations br
     JOIN system_config cfg ON cfg.key = 'synex_trio_catalog_retired_at'
     WHERE br.id = ? AND br.member_id = ? AND br.broker = 'triomarkets'
       AND br.broker_type = 'standard'
       AND br.package_id IN ('pkg-trio-production','pkg-trio-developpement',
                             'pkg-trio-pinacle','pkg-trio-influence')
       AND br.status IN ('pending', 'registered', 'deposited', 'deposited_insufficient')
       AND datetime(br.created_at) <= datetime(cfg.value)`
  ).bind(registrationId, memberId).first()
  return !!eligible
}

// ── Utilitaire interne : crée un package_order validated + appelle activateAndReward ──
// activateAndReward attend un orderId (pas un memberId) — il faut créer la commande d'abord.
// payment_mode='broker' → pas de proof ni de montant à valider manuellement.
async function activateBrokerPackage(
  db: D1Database,
  memberId: string,
  packageId: string,
  source: string,   // pour les logs — ex: 'broker_triomarkets' | 'broker_triomarkets_admin'
  env?: any,
  legacyRegistrationId?: string
): Promise<{ success: boolean; orderId: string }> {
  const pkg = await db.prepare(
    `SELECT id, name, price_usd, bv_value, type, pricing_type, payment_mode, duration_years, includes_license, is_active
     FROM packages WHERE id = ? AND deleted_at IS NULL`
  ).bind(packageId).first() as any
  if (!pkg || (!pkg.is_active && !(
    legacyRegistrationId && RETIRED_TRIO_PACKAGE_IDS.includes(packageId) &&
    await canFulfillRetiredTrioRegistration(db, legacyRegistrationId, memberId)
  ))) throw new Error(`Package introuvable: ${packageId}`)

  // Vérifier si le membre a déjà un package_order validated+activated pour ce package (idempotence)
  const existingOrder = await db.prepare(
    `SELECT id FROM package_orders
     WHERE member_id = ? AND package_id = ? AND status = 'validated' AND activation_done = 1
       AND COALESCE(payment_method,'')!='admin_grant'
     LIMIT 1`
  ).bind(memberId, packageId).first() as any
  if (existingOrder) {
    console.log(`[activateBrokerPackage] Déjà activé (idempotent) member=${memberId} pkg=${packageId}`)
    return { success: true, orderId: existingOrder.id }
  }

  // Vérifier si le membre a déjà un package actif → détecter upgrade
  const currentPkg = await db.prepare(
    `SELECT po.package_id, p.price_usd as current_price, p.bv_value as current_bv
     FROM package_orders po
     JOIN packages p ON p.id = po.package_id
     WHERE po.member_id = ? AND po.status = 'validated' AND po.activation_done = 1
       AND COALESCE(po.payment_method,'')!='admin_grant'
       AND p.type != 'licence'
     ORDER BY po.created_at DESC LIMIT 1`
  ).bind(memberId).first() as any

  const isUpgrade = !!(currentPkg && pkg.price_usd > currentPkg.current_price)
  const diffBv = isUpgrade ? Math.max(0, (pkg.bv_value || 0) - (currentPkg.current_bv || 0)) : null
  const productType = isUpgrade ? 'upgrade' : 'package'

  // Créer le bon de commande en statut 'validated' (flow broker = pas de validation manuelle)
  const orderId = generateId()
  await db.prepare(
    `INSERT INTO package_orders
       (id, member_id, package_id, price_usd, amount_usd, bv_value,
        status, payment_method, product_type,
        upgrade_from_package_id, upgrade_diff_bv,
        admin_fee_amount, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?,
             'validated', ?, ?,
             ?, ?,
             0, datetime('now'), datetime('now'))`
  ).bind(
    orderId, memberId, packageId,
    pkg.price_usd, pkg.price_usd, pkg.bv_value,
    source,           // payment_method
    productType,
    isUpgrade ? currentPkg.package_id : null,
    diffBv
  ).run()

  // Appeler activateAndReward avec le bon orderId
  const result = await activateAndReward(db, orderId, source, env)
  console.log(`[activateBrokerPackage] ${source} member=${memberId} pkg=${packageId} order=${orderId} → ${result.message}`)
  return { success: result.success, orderId }
}

type Bindings = { DB: D1Database; JWT_SECRET: string }
type Variables = { memberId: string }

const broker = new Hono<{ Bindings: Bindings; Variables: Variables }>()

// ── Auth middleware membre (pattern standard du projet) ───────────────────────
const memberAuth = async (c: any, next: any) => {
  const auth = c.req.header('Authorization')
  if (!auth?.startsWith('Bearer ')) return c.json({ error: 'Non autorisé' }, 401)
  const token = auth.slice(7)
  const payload = await verifyJWT(token, c.env.JWT_SECRET)
  if (!payload?.sub) return c.json({ error: 'Token invalide' }, 401)
  c.set('memberId', payload.sub)
  await next()
}

// Only validated, unexpired one-time coaching orders can use broker links,
// and only when the purchased tier explicitly includes that broker benefit.
async function getWbcBrokerPackage(db: D1Database, memberId: string, broker: 'synex-libre' | 'kronex'): Promise<string | null> {
  const rows = await db.prepare(`SELECT po.package_id, p.leader_entitlements
    FROM package_orders po JOIN packages p ON p.id=po.package_id
    WHERE po.member_id=? AND po.package_id LIKE 'pkg-wbc-%' AND ${validWbcOrder}
    ORDER BY po.activated_at DESC`).bind(memberId).all()
  for (const row of rows.results as any[]) {
    if (!isWbc(row.package_id)) continue
    try {
      const rights = JSON.parse(row.leader_entitlements || '{}')
      if (broker === 'synex-libre' ? !!rights.synex : Number(rights.kronex) > 0) return row.package_id
    } catch { /* Invalid entitlements grant no broker rights. */ }
  }
  return null
}

// A direct administrative LEADER entitlement is neither a paid monthly order
// nor WBC-funded coverage. Read its own active grant and catalogue benefits.
async function getGrantedBrokerPackage(db: D1Database, memberId: string, broker: 'synex-libre' | 'kronex'): Promise<string | null> {
  const rows = await db.prepare(`SELECT g.package_id,p.leader_entitlements
    FROM admin_package_grants g
    JOIN package_orders po ON po.id=g.order_id AND po.member_id=g.member_id
      AND po.package_id=g.package_id AND po.payment_method='admin_grant'
    JOIN packages p ON p.id=g.package_id AND p.payment_mode='subscription'
    WHERE g.member_id=? AND g.status='active' AND po.status='validated' AND po.activation_done=1
      AND datetime(g.effective_at)<=datetime('now')
      AND (g.expires_at IS NULL OR datetime(g.expires_at)>datetime('now'))
    ORDER BY g.created_at DESC`).bind(memberId).all()
  for (const row of rows.results as any[]) {
    try {
      const rights = JSON.parse(row.leader_entitlements || '{}')
      if (broker === 'synex-libre' ? !!rights.synex : Number(rights.kronex)>0) return row.package_id
    } catch { /* Invalid entitlements grant no broker rights. */ }
  }
  return null
}

// ── GET /api/broker/config — Config broker visible côté membre ────────────────
broker.get('/config', memberAuth, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT key, value FROM system_config WHERE key LIKE 'broker_triomarkets_%'`
  ).all()
  const cfg: Record<string, string> = {}
  for (const r of (rows.results || []) as any[]) {
    cfg[r.key.replace('broker_triomarkets_', '')] = r.value
  }
  return c.json({
    enabled: cfg.enabled === '1' || cfg.enabled === 'true',
    affiliate_url: cfg.affiliate_url || '',
  })
})

// ── POST /api/broker/redirect — Enregistrer la redirection vers Triomarkets ──
broker.post('/redirect', memberAuth, async (c) => {
  const memberId = c.get('memberId')
  const { package_id } = await c.req.json()

  if (!package_id) return c.json({ error: 'package_id requis' }, 400)

  // Vérifier que le package existe et est bien un package broker
  const pkg = await c.env.DB.prepare(
    `SELECT id, name, price_usd, bv_value, payment_mode, is_active, deleted_at
     FROM packages WHERE id=?`
  ).bind(package_id).first() as any
  if (!pkg || !pkg.is_active || pkg.deleted_at)
    return c.json({ error: 'Package introuvable' }, 404)
  if (pkg.payment_mode !== 'broker')
    return c.json({ error: 'Ce package n\'utilise pas le flow broker' }, 400)

  // Vérifier la config broker
  const rows = await c.env.DB.prepare(
    `SELECT key, value FROM system_config WHERE key LIKE 'broker_triomarkets_%'`
  ).all()
  const cfg: Record<string, string> = {}
  for (const r of (rows.results || []) as any[]) {
    cfg[r.key.replace('broker_triomarkets_', '')] = r.value
  }
  if (cfg.enabled !== '1' && cfg.enabled !== 'true')
    return c.json({ error: 'L\'intégration broker est désactivée' }, 403)

  // Récupérer infos membre
  const member = await c.env.DB.prepare(
    `SELECT id, first_name, last_name, email FROM members WHERE id=?`
  ).bind(memberId).first() as any
  if (!member) return c.json({ error: 'Membre introuvable' }, 404)

  // Créer l'enregistrement broker (si pas déjà pending/actif)
  const existing = await c.env.DB.prepare(
    `SELECT id, status FROM broker_registrations
     WHERE member_id=? AND package_id=? AND status NOT IN ('failed','cancelled')
     ORDER BY created_at DESC LIMIT 1`
  ).bind(memberId, package_id).first() as any
  if (existing && existing.status === 'activated') {
    return c.json({ error: 'Ce package est déjà activé pour ce membre' }, 409)
  }

  // Créer nouveau enregistrement si pas déjà en cours
  let regId = existing?.id
  if (!existing) {
    regId = `breg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await c.env.DB.prepare(
      `INSERT INTO broker_registrations (id, member_id, package_id, broker, status, created_at, updated_at)
       VALUES (?, ?, ?, 'triomarkets', 'pending', datetime('now'), datetime('now'))`
    ).bind(regId, memberId, package_id).run()
  }

  // Construire URL de redirection avec click_id = regId pour traçabilité
  const baseUrl = cfg.affiliate_url || 'https://my.triomarkets.com/live_signup'
  const sep = baseUrl.includes('?') ? '&' : '?'
  const redirectUrl = `${baseUrl}${sep}click_id=${regId}&utm_source=leader_network&utm_medium=referral`

  return c.json({ url: redirectUrl, registration_id: regId })
})

// ── GET /api/broker/status — Statut des inscriptions broker du membre ─────────
broker.get('/status', memberAuth, async (c) => {
  const memberId = c.get('memberId')
  const rows = await c.env.DB.prepare(
    `SELECT br.id, br.broker, br.package_id, br.status, br.amount, br.currency,
            br.broker_customer_no, br.is_ftd, br.created_at, br.updated_at,
            p.name as package_name, p.price_usd, p.bv_value
     FROM broker_registrations br
     JOIN packages p ON p.id = br.package_id
     WHERE br.member_id = ?
     ORDER BY br.created_at DESC`
  ).bind(memberId).all()
  return c.json({ registrations: rows.results || [] })
})

// ── GET /api/broker/triomarkets/webhook — On Deposit (GET querystring) ────────
// URL configurée dans Triomarkets : /api/broker/triomarkets/webhook?click_id={{click_id}}&...
broker.get('/triomarkets/webhook', async (c) => {
  const click_id    = c.req.query('click_id') || ''
  const customer_no = c.req.query('customer_no') || ''
  const amount      = parseFloat(c.req.query('amount') || '0')
  const currency    = c.req.query('currency') || 'USD'
  const is_ftd      = c.req.query('is_ftd') === '1' ? 1 : 0
  const tx_id       = c.req.query('tx_id') || ''

  if (!click_id) return c.text('click_id manquant', 400)

  try {
    // ── 1. Retrouver l'inscription via click_id ──────────────────────────────
    const reg = await c.env.DB.prepare(
      `SELECT br.*, m.id as m_id, m.email as m_email, m.first_name, m.last_name
       FROM broker_registrations br
       JOIN members m ON m.id = br.member_id
       WHERE br.id = ? AND br.broker = 'triomarkets'`
    ).bind(click_id).first() as any

    if (!reg) {
      console.error(`[broker webhook] Inscription introuvable pour click_id=${click_id}`)
      return c.text('ok')
    }

    if (reg.status === 'activated') {
      return c.text('ok') // Idempotent — déjà traité
    }

    // ── 2. Enregistrer le dépôt reçu ────────────────────────────────────────
    await c.env.DB.prepare(
      `UPDATE broker_registrations
       SET broker_customer_no=?, amount=?, currency=?, tx_id=?, is_ftd=?,
           updated_at=datetime('now')
       WHERE id=?`
    ).bind(customer_no, amount, currency, tx_id, is_ftd, click_id).run()

    // ── 3. Déterminer le package à activer selon le montant déposé ───────────
    // Règle : package le plus cher dont price_usd <= montant déposé
    // Fonctionne avec TOUS les packages broker présents et futurs (pas hardcodé)
    const legacyRegistration = await canFulfillRetiredTrioRegistration(c.env.DB, reg.id, reg.m_id)
    const bestPkg = await c.env.DB.prepare(
      `SELECT p.id, p.name, p.price_usd, p.bv_value
       FROM packages p
       JOIN package_categories cat ON cat.id = p.category_id
       WHERE p.payment_mode = 'broker'
         AND (p.is_active = 1 OR (? = 1 AND p.id IN
           ('pkg-trio-production','pkg-trio-developpement','pkg-trio-pinacle','pkg-trio-influence')))
         AND p.deleted_at IS NULL
         AND p.price_usd <= ?
       ORDER BY p.price_usd DESC
       LIMIT 1`
    ).bind(legacyRegistration ? 1 : 0, amount).first() as any

    // ── 4a. Aucun package ne correspond — dépôt insuffisant ──────────────────
    if (!bestPkg) {
      await c.env.DB.prepare(
        `UPDATE broker_registrations
         SET status='deposited_insufficient', updated_at=datetime('now')
         WHERE id=?`
      ).bind(click_id).run()

      // Notification membre
      await createNotification(
        c.env.DB, reg.m_id,
        '️ Dépôt insuffisant chez Triomarkets',
        `Votre dépôt de ${amount} ${currency} ne correspond à aucun package disponible (minimum 600$). Un administrateur va examiner votre dossier.`,
        'warning'
      )

      // Notification admin (via table notifications avec member_id='admin')
      await c.env.DB.prepare(
        `INSERT INTO notifications (id, member_id, title, message, type, is_read, created_at)
         VALUES (?, 'admin', ?, ?, 'warning', 0, datetime('now'))`
      ).bind(
        `notif-admin-${Date.now()}`,
        ' Dépôt broker insuffisant — action requise',
        `${reg.first_name} ${reg.last_name} a déposé ${amount} ${currency} chez Triomarkets (click_id: ${click_id}). Montant insuffisant pour activer un package. Assignez manuellement un package depuis l'espace admin.`
      ).run()

      console.log(`[broker webhook] Dépôt insuffisant: member=${reg.m_id} amount=${amount} ${currency}`)
      return c.text('ok')
    }

    // ── 4b. Package trouvé — activation automatique ──────────────────────────
    // Mettre à jour l'inscription avec le package réellement activé
    await c.env.DB.prepare(
      `UPDATE broker_registrations
       SET status='deposited', package_id=?, updated_at=datetime('now')
       WHERE id=?`
    ).bind(bestPkg.id, click_id).run()

    // Activer et déployer les BV (crée un package_order validated + appelle activateAndReward)
    await activateBrokerPackage(c.env.DB, reg.m_id, bestPkg.id, 'broker_triomarkets', c.env, reg.id)

    // Marquer comme activé
    await c.env.DB.prepare(
      `UPDATE broker_registrations
       SET status='activated', updated_at=datetime('now')
       WHERE id=?`
    ).bind(click_id).run()

    // Notification membre
    await createNotification(
      c.env.DB, reg.m_id,
      ' Package Broker activé !',
      `Votre dépôt de ${amount} ${currency} a activé le package ${bestPkg.name} — ${Number(bestPkg.bv_value).toLocaleString()} BV déployés.`,
      'success'
    )

    console.log(`[broker webhook deposit] Activé: member=${reg.m_id} pkg=${bestPkg.id} (${bestPkg.price_usd}$) pour dépôt=${amount} ${currency}`)
    return c.text('ok')

  } catch (err: any) {
    console.error('[broker webhook deposit error]', err.message)
    return c.text('error', 500)
  }
})

// ── GET /api/broker/triomarkets/webhook-registration — On Registration ────────
// URL configurée dans Triomarkets : /api/broker/triomarkets/webhook-registration?click_id={{click_id}}&...
broker.get('/triomarkets/webhook-registration', async (c) => {
  const click_id    = c.req.query('click_id') || ''
  const customer_no = c.req.query('customer_no') || ''
  const fname       = c.req.query('fname') || ''
  const lname       = c.req.query('lname') || ''
  const email       = c.req.query('email') || ''

  if (!click_id) return c.text('click_id manquant', 400)

  try {
    const reg = await c.env.DB.prepare(
      `SELECT id, status FROM broker_registrations WHERE id=? AND broker='triomarkets'`
    ).bind(click_id).first() as any

    if (!reg) return c.text('ok')
    if (reg.status !== 'pending') return c.text('ok') // Déjà avancé

    await c.env.DB.prepare(
      `UPDATE broker_registrations
       SET status='registered', broker_customer_no=?, updated_at=datetime('now')
       WHERE id=?`
    ).bind(customer_no, click_id).run()

    console.log(`[broker webhook registration] Inscrit: click_id=${click_id} customer_no=${customer_no}`)
    return c.text('ok')

  } catch (err: any) {
    console.error('[broker webhook registration error]', err.message)
    return c.text('error', 500)
  }
})

// ── Routes Admin Broker ───────────────────────────────────────────────────────
// Routeur séparé monté sur /api/admin/broker dans index.tsx
const brokerAdmin = new Hono<{ Bindings: Bindings; Variables: Variables }>()

// GET /api/admin/broker/config — Lire la config broker
brokerAdmin.get('/config', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT key, value FROM system_config WHERE key LIKE 'broker_triomarkets_%'`
  ).all()
  const cfg: Record<string, string> = {}
  for (const r of (rows.results || []) as any[]) {
    cfg[r.key.replace('broker_triomarkets_', '')] = r.value
  }
  return c.json({ config: cfg })
})

// PUT /api/admin/broker/config — Sauvegarder la config broker
brokerAdmin.put('/config', async (c) => {
  const body = await c.req.json() as Record<string, string>
  const allowed = ['enabled', 'root_url', 'public_key', 'secret_key', 'user', 'affiliate_url', 'webhook_secret']
  for (const key of allowed) {
    if (body[key] !== undefined) {
      await c.env.DB.prepare(
        `INSERT INTO system_config (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`
      ).bind(`broker_triomarkets_${key}`, body[key]).run()
    }
  }
  return c.json({ success: true })
})

// GET /api/admin/broker/registrations — Liste des inscriptions broker
brokerAdmin.get('/registrations', async (c) => {
  const page    = parseInt(c.req.query('page') || '1')
  const perPage = parseInt(c.req.query('per_page') || '25')
  const status  = c.req.query('status') || ''
  const offset  = (page - 1) * perPage

  let where = "WHERE br.broker='triomarkets'"
  const params: any[] = []
  if (status) { where += ' AND br.status=?'; params.push(status) }

  const total = await c.env.DB.prepare(
    `SELECT COUNT(*) as cnt FROM broker_registrations br ${where}`
  ).bind(...params).first() as any

  const rows = await c.env.DB.prepare(
    `SELECT br.*, m.first_name, m.last_name, m.email, m.unique_id,
            p.name as package_name, p.price_usd, p.bv_value
     FROM broker_registrations br
     JOIN members m ON m.id = br.member_id
     JOIN packages p ON p.id = br.package_id
     ${where}
     ORDER BY br.created_at DESC
     LIMIT ? OFFSET ?`
  ).bind(...params, perPage, offset).all()

  return c.json({
    registrations: rows.results || [],
    total: (total as any)?.cnt || 0,
    page,
    per_page: perPage
  })
})

// GET /api/admin/broker/stats — Statistiques broker
brokerAdmin.get('/stats', async (c) => {
  const [total, pending, registered, deposited, activated, revenue, bvDeployed] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM broker_registrations WHERE broker='triomarkets'`).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM broker_registrations WHERE broker='triomarkets' AND status='pending'`).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM broker_registrations WHERE broker='triomarkets' AND status='registered'`).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM broker_registrations WHERE broker='triomarkets' AND status='deposited'`).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM broker_registrations WHERE broker='triomarkets' AND status='activated'`).first(),
    c.env.DB.prepare(`SELECT SUM(amount) as total FROM broker_registrations WHERE broker='triomarkets' AND status='activated'`).first(),
    c.env.DB.prepare(`SELECT SUM(p.bv_value) as total FROM broker_registrations br JOIN packages p ON p.id=br.package_id WHERE br.broker='triomarkets' AND br.status='activated'`).first(),
  ])

  // Compter aussi les dépôts insuffisants
  const insufficient = await c.env.DB.prepare(
    `SELECT COUNT(*) as cnt FROM broker_registrations WHERE broker='triomarkets' AND status='deposited_insufficient'`
  ).first() as any

  return c.json({
    total:        (total as any)?.cnt || 0,
    pending:      (pending as any)?.cnt || 0,
    registered:   (registered as any)?.cnt || 0,
    deposited:    (deposited as any)?.cnt || 0,
    activated:    (activated as any)?.cnt || 0,
    insufficient: (insufficient as any)?.cnt || 0,
    revenue:      (revenue as any)?.total || 0,
    bv_deployed:  (bvDeployed as any)?.total || 0,
  })
})

// ── PATCH /api/admin/broker/registrations/:id/assign-package ─────────────────
// Permet à l'admin d'assigner manuellement un package (dépôt insuffisant ou correction)
brokerAdmin.patch('/registrations/:id/assign-package', async (c) => {
  const regId     = c.req.param('id')
  const { package_id } = await c.req.json() as { package_id: string }

  if (!package_id) return c.json({ error: 'package_id requis' }, 400)

  // Vérifier que l'inscription existe
  const reg = await c.env.DB.prepare(
    `SELECT br.*, m.id as m_id, m.first_name, m.last_name
     FROM broker_registrations br
     JOIN members m ON m.id = br.member_id
     WHERE br.id = ?`
  ).bind(regId).first() as any
  if (!reg) return c.json({ error: 'Inscription introuvable' }, 404)

  // Vérifier que le package cible existe et est broker
  const pkg = await c.env.DB.prepare(
    `SELECT id, name, bv_value, price_usd, is_active FROM packages WHERE id=? AND deleted_at IS NULL`
  ).bind(package_id).first() as any
  if (!pkg || (!pkg.is_active && !(
    RETIRED_TRIO_PACKAGE_IDS.includes(package_id) &&
    await canFulfillRetiredTrioRegistration(c.env.DB, regId, reg.m_id)
  ))) return c.json({ error: 'Package introuvable' }, 404)

  // Si déjà activé → désactiver l'ancien package avant de ré-activer
  // Mettre à jour le package de la registration avant activation
  await c.env.DB.prepare(
    `UPDATE broker_registrations
     SET package_id=?, status='deposited', updated_at=datetime('now')
     WHERE id=?`
  ).bind(package_id, regId).run()

  try {
    // Créer un package_order validated + appeler activateAndReward correctement
    await activateBrokerPackage(c.env.DB, reg.m_id, package_id, 'broker_triomarkets_admin', c.env, regId)
  } catch (err: any) {
    console.error(`[broker admin assign ERROR] member=${reg.m_id} pkg=${package_id}:`, err?.message || err)
    // Remettre le statut de la registration
    await c.env.DB.prepare(
      `UPDATE broker_registrations SET package_id=?, status=?, updated_at=datetime('now') WHERE id=?`
    ).bind(reg.package_id, reg.status, regId).run()
    return c.json({ error: `Erreur activation: ${err?.message || 'inconnue'}` }, 500)
  }

  await c.env.DB.prepare(
    `UPDATE broker_registrations
     SET status='activated', updated_at=datetime('now')
     WHERE id=?`
  ).bind(regId).run()

  // Notifier le membre
  await createNotification(
    c.env.DB, reg.m_id,
    ' Package Broker assigné par l\'administrateur',
    `Votre package ${pkg.name} a été activé manuellement — ${Number(pkg.bv_value).toLocaleString()} BV déployés.`,
    'success'
  )

  console.log(`[broker admin assign] member=${reg.m_id} pkg=${package_id} par admin`)
  return c.json({ success: true, package_id, package_name: pkg.name })
})

// ── PATCH /api/admin/broker/registrations/:id/cancel ─────────────────────────
// Annule une inscription broker avec rollback COMPLET : BV + commissions + wallet
// Si le membre était activé → tous les effets financiers sont annulés proprement
brokerAdmin.patch('/registrations/:id/cancel', async (c) => {
  const regId = c.req.param('id')
  const db = c.env.DB

  const reg = await db.prepare(
    `SELECT br.*, m.id as m_id, m.first_name, m.last_name, m.sponsor_id
     FROM broker_registrations br
     JOIN members m ON m.id = br.member_id
     WHERE br.id = ?`
  ).bind(regId).first() as any
  if (!reg) return c.json({ error: 'Inscription introuvable' }, 404)
  if (reg.status === 'cancelled') return c.json({ error: 'Inscription déjà annulée' }, 409)

  const memberId     = reg.m_id
  const previousStatus = reg.status
  let rollbackSummary = { bv_reversed: 0, commissions_cancelled: 0, wallet_cancelled: 0 }

  // ── 1. Trouver le package_order broker lié à cette inscription ──────────────
  // On cherche la commande créée par activateBrokerPackage (payment_method contient 'broker_triomarkets')
  const order = await db.prepare(
    `SELECT id, bv_value, package_id, product_type, upgrade_from_package_id, upgrade_diff_bv
     FROM package_orders
     WHERE member_id = ? AND package_id = ?
       AND payment_method LIKE 'broker_triomarkets%'
       AND status = 'validated' AND activation_done = 1
     ORDER BY created_at DESC LIMIT 1`
  ).bind(memberId, reg.package_id).first() as any

  if (order) {
    const orderId = order.id
    // BV effectivement propagés = upgrade_diff_bv si upgrade, sinon bv_value complet
    const bvAmount = (order.product_type === 'upgrade' && order.upgrade_diff_bv != null)
      ? Math.max(0, order.upgrade_diff_bv)
      : (order.bv_value || 0)

    // ── 2. Récupérer tous les bv_logs liés à cet order ───────────────────────
    // Inclut : personal_purchase (acheteur) + propagated (ancêtres) + fast_start_contribution (sponsor)
    const bvLogs = await db.prepare(
      `SELECT id, member_id, bv_type, bv_amount
       FROM bv_logs WHERE package_order_id = ?`
    ).bind(orderId).all()
    const logs = (bvLogs.results || []) as any[]
    // Historical propagated logs lack the ancestor leg; stop before any write.
    if (logs.some(log => log.bv_type === 'propagated' && !log.id.startsWith('bve-')))
      return c.json({ error: 'BV historiques : rapprochement manuel des jambes requis' }, 409)
    const newEvent = await db.prepare(`SELECT id FROM bv_events WHERE id=?`).bind(`purchase-${orderId}`).first()
    if ((await db.prepare(`SELECT bv_propagated FROM package_orders WHERE id=?`).bind(orderId).first() as any)?.bv_propagated && !newEvent)
      return c.json({ error: 'Propagation historique vers ROOT : rapprochement requis' }, 409)
    const paidRenewal = await db.prepare(`SELECT id FROM subscription_renewals
      WHERE package_order_id=? AND status IN ('paid_wallet','paid_cb','trio_confirmed') LIMIT 1`
    ).bind(orderId).first()
    if (paidRenewal) return c.json({ error: 'Renouvellement payé : rapprochement manuel requis' }, 409)
    await reverseBVEvent(db,`purchase-${orderId}`)

    // ── 3. Soustraire les BV de chaque membre concerné ───────────────────────
    // personal_purchase → soustraire personal_bv_monthly + personal_bv_total de l'acheteur
    // propagated → soustraire left/right bv chez les ancêtres
    // fast_start_contribution → soustraire fast_start_bv chez le sponsor
    const bvStmts: D1PreparedStatement[] = []
    for (const log of logs) {
      if (log.bv_type === 'personal_purchase') {
        bvStmts.push(db.prepare(
          `UPDATE members SET
             personal_bv_monthly = MAX(0, personal_bv_monthly - ?),
             personal_bv_total   = MAX(0, personal_bv_total - ?),
             updated_at = datetime('now')
           WHERE id = ?`
        ).bind(log.bv_amount, log.bv_amount, log.member_id))
        rollbackSummary.bv_reversed += log.bv_amount

      } else if (log.bv_type === 'propagated') {
        // Les attributions nouvelles ont déjà été compensées par le trigger.
        rollbackSummary.bv_reversed += log.bv_amount

      } else if (log.bv_type === 'fast_start_contribution') {
        bvStmts.push(db.prepare(
          `UPDATE members SET
             fast_start_bv = MAX(0, fast_start_bv - ?),
             updated_at = datetime('now')
           WHERE id = ?`
        ).bind(log.bv_amount, log.member_id))
      }
    }

    // Supprimer tous les bv_logs liés + marquer l'order cancelled
    bvStmts.push(db.prepare(`DELETE FROM bv_logs WHERE package_order_id = ?`).bind(orderId))
    bvStmts.push(db.prepare(`DELETE FROM bv_queue WHERE package_order_id = ?`).bind(orderId))
    bvStmts.push(db.prepare(
      `UPDATE package_orders SET status='cancelled', updated_at=datetime('now') WHERE id=?`
    ).bind(orderId))

    if (bvStmts.length > 0) {
      // D1 batch limit = 100 — on chunke par 50
      for (let i = 0; i < bvStmts.length; i += 50) {
        await db.batch(bvStmts.slice(i, i + 50))
      }
    }

    // ── 4. Annuler les commissions liées à cet order ─────────────────────────
    // valorisation_recommandation → liée par reference_order_id
    const commissions = await db.prepare(
      `SELECT id, member_id, amount, status FROM commissions
       WHERE reference_order_id = ? AND status NOT IN ('cancelled','paid')`
    ).bind(orderId).all()
    const comms = (commissions.results || []) as any[]

    for (const comm of comms) {
      await db.batch([
        db.prepare(
          `UPDATE commissions SET status='cancelled', updated_at=datetime('now') WHERE id=?`
        ).bind(comm.id),
        db.prepare(
          `UPDATE pending_wallet_entries SET status='cancelled', updated_at=datetime('now')
           WHERE reference_id=? AND status='pending'`
        ).bind(comm.id),
        // Déduire du wallet pending (débit compensatoire)
        db.prepare(
          `UPDATE members SET wallet_pending = MAX(0, wallet_pending - ?), updated_at=datetime('now')
           WHERE id=?`
        ).bind(comm.amount, comm.member_id),
      ])
      rollbackSummary.commissions_cancelled++
      rollbackSummary.wallet_cancelled += comm.amount
    }

    // ── 5. Annuler les commissions fast_start liées à cet order ─────────────
    // fast_start est lié via source_member_id = acheteur OU reference_order_id
    const fastStartComms = await db.prepare(
      `SELECT id, member_id, amount, status FROM commissions
       WHERE type = 'fast_start'
         AND source_member_id = ?
         AND status NOT IN ('cancelled','paid')
         AND period = strftime('%Y-%m', 'now')`
    ).bind(memberId).all()
    for (const comm of (fastStartComms.results || []) as any[]) {
      await db.batch([
        db.prepare(`UPDATE commissions SET status='cancelled', updated_at=datetime('now') WHERE id=?`).bind(comm.id),
        db.prepare(
          `UPDATE pending_wallet_entries SET status='cancelled', updated_at=datetime('now')
           WHERE reference_id=? AND status='pending'`
        ).bind(comm.id),
        db.prepare(
          `UPDATE members SET wallet_pending = MAX(0, wallet_pending - ?), updated_at=datetime('now') WHERE id=?`
        ).bind(comm.amount, comm.member_id),
      ])
      rollbackSummary.commissions_cancelled++
    }

    // ── 6. Réinitialiser package_purchased du membre si c'était ce package ───
    const currentPkg = await db.prepare(
      `SELECT package_type FROM members WHERE id=?`
    ).bind(memberId).first() as any
    if (currentPkg?.package_type === (await db.prepare(
      `SELECT type FROM packages WHERE id=?`
    ).bind(reg.package_id).first() as any)?.type) {
      await db.prepare(
        `UPDATE members SET
           package_purchased = 0,
           package_type = NULL,
           package_name = NULL,
           updated_at = datetime('now')
         WHERE id = ?`
      ).bind(memberId).run()
    }

    console.log(`[broker cancel] Rollback complet: order=${orderId} bv_reversed=${rollbackSummary.bv_reversed} comms_cancelled=${rollbackSummary.commissions_cancelled}`)
  }

  // ── 7. Marquer l'inscription broker comme annulée ────────────────────────
  await db.prepare(
    `UPDATE broker_registrations SET status='cancelled', updated_at=datetime('now') WHERE id=?`
  ).bind(regId).run()

  // Notifier le membre
  await createNotification(
    db, memberId,
    ' Inscription broker annulée — BV et commissions annulés',
    `Votre inscription Triomarkets a été annulée par un administrateur. ${rollbackSummary.bv_reversed > 0 ? rollbackSummary.bv_reversed + ' BV ont été retirés de votre réseau.' : ''} Contactez le support pour plus d'informations.`,
    'warning'
  )

  console.log(`[broker admin cancel] reg=${regId} member=${memberId} previous_status=${previousStatus}`)
  return c.json({
    success: true,
    previous_status: previousStatus,
    rollback: rollbackSummary
  })
})

// ── GET /api/admin/broker/packages — Liste des packages broker disponibles ───
// Utilisé par le modal d'assignation admin
brokerAdmin.get('/packages', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT id, name, price_usd, bv_value
     FROM packages
     WHERE payment_mode = 'broker' AND is_active = 1 AND deleted_at IS NULL
     ORDER BY price_usd ASC`
  ).all()
  return c.json({ packages: rows.results || [] })
})

// ─────────────────────────────────────────────────────────────────────────────
// ROUTES MEMBRE — Synex Libre + Kronex (brokers sans BV)
// Accès conditionnel : le membre doit avoir un abonnement actif
// ─────────────────────────────────────────────────────────────────────────────

// ── POST /api/broker/synex-libre/redirect ─────────────────────────────────────
broker.post('/synex-libre/redirect', memberAuth, async (c) => {
  try {
  const memberId = c.get('memberId')
  const db = c.env.DB

  const access = await checkSubscriptionAccess(db, memberId)
  const monthlyAccess = access.active && !access.coverage
  const grantedPackageId = await getGrantedBrokerPackage(db, memberId, 'synex-libre')
  // A prepaid WBC coverage must still satisfy the WBC package's own broker
  // entitlement; it must not turn START/ACCESS into unrestricted broker access.
  const wbcPackageId = monthlyAccess || grantedPackageId ? null : await getWbcBrokerPackage(db, memberId, 'synex-libre')
  if (!monthlyAccess && !grantedPackageId && !wbcPackageId) {
    return c.json({ error: 'Accès refusé — aucun abonnement ou droit Will Be Coaching valide' }, 403)
  }

  // Lire la config Synex Libre depuis system_config
  const rows = await db.prepare(
    `SELECT key, value FROM system_config WHERE key LIKE 'broker_synex_libre_%'`
  ).all()
  const cfg: Record<string, string> = {}
  for (const r of (rows.results || []) as any[]) {
    cfg[r.key.replace('broker_synex_libre_', '')] = r.value
  }

  if (cfg.enabled === '0') {
    return c.json({ error: 'Synex Libre est temporairement désactivé' }, 403)
  }
  if (!cfg.url) {
    return c.json({ error: 'Lien Synex Libre non configuré — contactez l\'administrateur' }, 503)
  }

  // Créer/mettre à jour l'entrée broker_registrations (traçabilité, no_bv)
  const member = await db.prepare(`SELECT id, first_name, last_name, email FROM members WHERE id=?`).bind(memberId).first() as any
  if (!member) return c.json({ error: 'Membre introuvable' }, 404)

  // Package abonnement actif du membre (pour lier la registration)
  const activeOrder = await db.prepare(
    `SELECT po.package_id FROM package_orders po
     JOIN packages p ON p.id = po.package_id
     WHERE po.member_id = ? AND po.status = 'validated' AND po.activation_done = 1
       AND p.payment_mode = 'subscription' AND p.pricing_type = 'monthly'
       AND (COALESCE(po.payment_method,'')!='admin_grant' OR
         (datetime(po.activated_at)<=datetime('now') AND
          (po.package_expires_at IS NULL OR datetime(po.package_expires_at)>datetime('now'))))
     ORDER BY po.created_at DESC LIMIT 1`
  ).bind(memberId).first() as any
  // packageId issu de la DB uniquement — aucun fallback hardcodé
  const packageId = grantedPackageId || (monthlyAccess ? activeOrder?.package_id : wbcPackageId) || null
  if (!packageId) return c.json({ error: 'Aucun abonnement ou droit Will Be Coaching actif trouvé' }, 403)

  // Idempotence : vérifier si déjà une registration active pour synex-libre
  const existing = await db.prepare(
    `SELECT id, status FROM broker_registrations
     WHERE member_id=? AND broker='synex_libre' AND status NOT IN ('failed','cancelled')
     ORDER BY created_at DESC LIMIT 1`
  ).bind(memberId).first() as any

  let regId = existing?.id
  if (!existing) {
    regId = `bsl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await db.prepare(
      `INSERT INTO broker_registrations
         (id, member_id, package_id, broker, broker_type, status, created_at, updated_at)
       VALUES (?, ?, ?, 'synex_libre', 'no_bv', 'pending', datetime('now'), datetime('now'))`
    ).bind(regId, memberId, packageId).run()
  }

  // Construire l'URL avec click_id pour traçabilité
  const baseUrl = cfg.url
  const sep = baseUrl.includes('?') ? '&' : '?'
  const redirectUrl = `${baseUrl}${sep}click_id=${regId}&utm_source=leader_network&utm_medium=synex_libre`

  return c.json({ url: redirectUrl, registration_id: regId })
  } catch (err: any) {
    console.error('[synex-libre/redirect] CRASH:', err?.message, err?.stack)
    return c.json({ error: 'Erreur interne: ' + (err?.message || String(err)) }, 500)
  }
})

// ── POST /api/broker/kronex/redirect ─────────────────────────────────────────
broker.post('/kronex/redirect', memberAuth, async (c) => {
  try {
  const memberId = c.get('memberId')
  const db = c.env.DB

  const access = await checkSubscriptionAccess(db, memberId)
  const monthlyAccess = access.active && !access.coverage
  const grantedPackageId = await getGrantedBrokerPackage(db, memberId, 'kronex')
  const wbcPackageId = monthlyAccess || grantedPackageId ? null : await getWbcBrokerPackage(db, memberId, 'kronex')
  if (!monthlyAccess && !grantedPackageId && !wbcPackageId) {
    return c.json({ error: 'Accès refusé — aucun abonnement ou droit Will Be Coaching valide' }, 403)
  }

  // Lire la config Kronex depuis system_config
  const rows = await db.prepare(
    `SELECT key, value FROM system_config WHERE key LIKE 'broker_kronex_%'`
  ).all()
  const cfg: Record<string, string> = {}
  for (const r of (rows.results || []) as any[]) {
    cfg[r.key.replace('broker_kronex_', '')] = r.value
  }

  if (cfg.enabled === '0') {
    return c.json({ error: 'Kronex est temporairement désactivé' }, 403)
  }
  if (!cfg.url) {
    return c.json({ error: 'Lien Kronex non configuré — contactez l\'administrateur' }, 503)
  }

  const member = await db.prepare(`SELECT id, first_name, last_name, email FROM members WHERE id=?`).bind(memberId).first() as any
  if (!member) return c.json({ error: 'Membre introuvable' }, 404)

  const activeOrder = await db.prepare(
    `SELECT po.package_id FROM package_orders po
     JOIN packages p ON p.id = po.package_id
     WHERE po.member_id = ? AND po.status = 'validated' AND po.activation_done = 1
       AND p.payment_mode = 'subscription' AND p.pricing_type = 'monthly'
       AND (COALESCE(po.payment_method,'')!='admin_grant' OR
         (datetime(po.activated_at)<=datetime('now') AND
          (po.package_expires_at IS NULL OR datetime(po.package_expires_at)>datetime('now'))))
     ORDER BY po.created_at DESC LIMIT 1`
  ).bind(memberId).first() as any
  // packageId issu de la DB uniquement — aucun fallback hardcodé
  const packageId = grantedPackageId || (monthlyAccess ? activeOrder?.package_id : wbcPackageId) || null
  if (!packageId) return c.json({ error: 'Aucun abonnement ou droit Will Be Coaching actif trouvé' }, 403)

  const existing = await db.prepare(
    `SELECT id, status FROM broker_registrations
     WHERE member_id=? AND broker='kronex' AND status NOT IN ('failed','cancelled')
     ORDER BY created_at DESC LIMIT 1`
  ).bind(memberId).first() as any

  let regId = existing?.id
  if (!existing) {
    regId = `bkx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await db.prepare(
      `INSERT INTO broker_registrations
         (id, member_id, package_id, broker, broker_type, status, created_at, updated_at)
       VALUES (?, ?, ?, 'kronex', 'no_bv', 'pending', datetime('now'), datetime('now'))`
    ).bind(regId, memberId, packageId).run()
  }

  const baseUrl = cfg.url
  const sep = baseUrl.includes('?') ? '&' : '?'
  const redirectUrl = `${baseUrl}${sep}click_id=${regId}&utm_source=leader_network&utm_medium=kronex`

  return c.json({ url: redirectUrl, registration_id: regId })
  } catch (err: any) {
    console.error('[kronex/redirect] CRASH:', err?.message, err?.stack)
    return c.json({ error: 'Erreur interne: ' + (err?.message || String(err)) }, 500)
  }
})

// ── GET /api/broker/subscription/status ───────────────────────────────────────
// Retourne le statut d'abonnement du membre + liens Synex Libre / Kronex si actif
broker.get('/subscription/status', memberAuth, async (c) => {
  const memberId = c.get('memberId')
  const db = c.env.DB

  const access = await checkSubscriptionAccess(db, memberId)

  // Lire les configs des 2 brokers
  const cfgRows = await db.prepare(
    `SELECT key, value FROM system_config
     WHERE key LIKE 'broker_synex_libre_%' OR key LIKE 'broker_kronex_%'`
  ).all()
  const cfg: Record<string, string> = {}
  for (const r of (cfgRows.results || []) as any[]) cfg[r.key] = r.value

  // Lire l'abonnement actif
  const activeOrder = await db.prepare(
    `SELECT po.id, po.package_id, po.created_at, po.subscription_suspended_at,
            p.name as pkg_name, p.price_monthly, p.price_usd
     FROM package_orders po
     JOIN packages p ON p.id = po.package_id
     WHERE po.member_id = ? AND po.status = 'validated' AND po.activation_done = 1
       AND p.payment_mode = 'subscription' AND p.pricing_type = 'monthly'
       AND (COALESCE(po.payment_method,'')!='admin_grant' OR
         (datetime(po.activated_at)<=datetime('now') AND
          (po.package_expires_at IS NULL OR datetime(po.package_expires_at)>datetime('now'))))
     ORDER BY po.created_at DESC LIMIT 1`
  ).bind(memberId).first() as any

  // Dernier renouvellement
  const currentPeriod = new Date().toISOString().substring(0, 7)
  const lastRenewal = activeOrder ? await db.prepare(
    `SELECT period, status, payment_method, amount_due,
            wallet_result, cb_result, trio_listed_at, trio_confirmed_at, grace_expires_at
     FROM subscription_renewals
     WHERE member_id = ? AND package_id = ?
     ORDER BY period DESC LIMIT 1`
  ).bind(memberId, activeOrder.package_id).first() : null

  return c.json({
    active:          access.active,
    reason:          access.reason,
    subscription:    activeOrder || null,
    last_renewal:    lastRenewal || null,
    current_period:  currentPeriod,
    synex_libre: {
      enabled:     cfg.broker_synex_libre_enabled !== '0',
      name:        cfg.broker_synex_libre_name        || 'Synex Libre',
      description: cfg.broker_synex_libre_description || '',
    },
    kronex: {
      enabled:     cfg.broker_kronex_enabled !== '0',
      name:        cfg.broker_kronex_name        || 'Kronex',
      description: cfg.broker_kronex_description || '',
    },
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// ADMIN — Gestion abonnements mensuels
// ─────────────────────────────────────────────────────────────────────────────

// ── GET /api/admin/broker/subscriptions/config ────────────────────────────────
brokerAdmin.get('/subscriptions/config', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT key, value FROM system_config
     WHERE key LIKE 'subscription_%'
        OR key LIKE 'broker_synex_libre_%'
        OR key LIKE 'broker_kronex_%'`
  ).all()
  const config: Record<string, string> = {}
  for (const r of (rows.results || []) as any[]) config[r.key] = r.value
  return c.json({ config })
})

// ── PUT /api/admin/broker/subscriptions/config ────────────────────────────────
brokerAdmin.put('/subscriptions/config', async (c) => {
  const body = await c.req.json() as Record<string, string>
  // Toutes les clés subscription_* et broker_synex_libre_* et broker_kronex_* sont autorisées
  const allowedPrefixes = ['subscription_', 'broker_synex_libre_', 'broker_kronex_']
  for (const [key, value] of Object.entries(body)) {
    if (allowedPrefixes.some(p => key.startsWith(p))) {
      await c.env.DB.prepare(
        `INSERT INTO system_config (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=datetime('now')`
      ).bind(key, String(value)).run()
    }
  }
  return c.json({ success: true })
})

// ── GET /api/admin/broker/subscriptions/renewals ─────────────────────────────
// Liste des renouvellements — filtrable par période, statut
brokerAdmin.get('/subscriptions/renewals', async (c) => {
  const period = c.req.query('period') || ''  // 'YYYY-MM'
  const status = c.req.query('status') || ''
  const page   = parseInt(c.req.query('page') || '1')
  const perPage = parseInt(c.req.query('per_page') || '50')
  const offset  = (page - 1) * perPage

  const conditions: string[] = []
  const params: any[] = []
  if (period) { conditions.push('sr.period = ?'); params.push(period) }
  if (status) { conditions.push('sr.status = ?'); params.push(status) }
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''

  const total = await c.env.DB.prepare(
    `SELECT COUNT(*) as cnt FROM subscription_renewals sr ${where}`
  ).bind(...params).first() as any

  const rows = await c.env.DB.prepare(
    `SELECT sr.*,
            m.first_name, m.last_name, m.email, m.unique_id,
            p.name as package_name, p.price_monthly
     FROM subscription_renewals sr
     JOIN members m  ON m.id  = sr.member_id
     JOIN packages p ON p.id = sr.package_id
     ${where}
     ORDER BY sr.period DESC, sr.created_at DESC
     LIMIT ? OFFSET ?`
  ).bind(...params, perPage, offset).all()

  return c.json({
    renewals: rows.results || [],
    total: (total as any)?.cnt || 0,
    page, per_page: perPage
  })
})

// ── GET /api/admin/broker/subscriptions/trio-list ─────────────────────────────
// Liste des prélèvements Trio en attente — export CSV pour Triomarkets
// Paramètre `ready_only=1` : uniquement les entrées J+2 (wallet ET CB échoués depuis ≥2 jours)
brokerAdmin.get('/subscriptions/trio-list', async (c) => {
  const period    = c.req.query('period')     || new Date().toISOString().substring(0, 7)
  const format    = c.req.query('format')     || 'json'       // 'json' | 'csv'
  const readyOnly = c.req.query('ready_only') === '1'         // true = uniquement J+2

  // J+2 : les entrées dont trio_listed_at <= maintenant - 2 jours
  const whereExtra = readyOnly
    ? `AND sr.trio_listed_at <= datetime('now', '-2 days')`
    : ''

  const rows = await c.env.DB.prepare(
    `SELECT sr.id, sr.member_id, sr.period, sr.amount_due,
            sr.trio_listed_at, sr.grace_expires_at,
            sr.wallet_result, sr.cb_result,
            m.first_name, m.last_name, m.email, m.unique_id,
            p.name as package_name,
            CASE WHEN sr.trio_listed_at <= datetime('now', '-2 days') THEN 1 ELSE 0 END as csv_ready
     FROM subscription_renewals sr
     JOIN members m  ON m.id  = sr.member_id
     JOIN packages p ON p.id = sr.package_id
     WHERE sr.period = ? AND sr.status = 'trio_pending'
     ${whereExtra}
     ORDER BY sr.trio_listed_at ASC`
  ).bind(period).all()

  const data = (rows.results || []) as any[]

  if (format === 'csv') {
    // CSV généré uniquement pour les entrées J+2 (wallet + CB ayant échoué depuis ≥2j)
    const csvData = readyOnly ? data : data.filter((r: any) => r.csv_ready === 1)
    const header = 'ID Renouvellement,Prénom,Nom,Email,ID Backoffice,Package,Montant (USD),Période,Date listing Trio\n'
    const lines = csvData.map((r: any) =>
      `"${r.id}","${r.first_name}","${r.last_name}","${r.email}","${r.unique_id}","${r.package_name}",${r.amount_due},"${r.period}","${r.trio_listed_at}"`
    ).join('\n')
    return new Response(header + lines, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="trio-prelevements-${period}.csv"`
      }
    })
  }

  // En JSON : indiquer combien sont prêts (J+2)
  const readyCount = data.filter((r: any) => r.csv_ready === 1).length
  return c.json({ renewals: data, period, count: data.length, csv_ready_count: readyCount })
})

// ── POST /api/admin/broker/subscriptions/trio-confirm/:id ─────────────────────
// Confirme manuellement un paiement Triomarkets pour un renouvellement
brokerAdmin.post('/subscriptions/trio-confirm/:id', async (c) => {
  const renewalId = c.req.param('id')
  const adminId   = (c as any).get?.('adminId') || 'admin'
  const body      = await c.req.json().catch(() => ({})) as any
  const amountReceived = body.amount_received || null
  const notes          = body.notes || null

  const renewal = await c.env.DB.prepare(
    `SELECT sr.*, m.first_name, m.last_name, m.email,
            p.name as pkg_name, p.bv_per_payment, p.bv_value,
            p.dreamiles_per_payment,
            po.id as order_id
     FROM subscription_renewals sr
     JOIN members       m  ON m.id  = sr.member_id
     JOIN packages      p  ON p.id  = sr.package_id
     JOIN package_orders po ON po.id = sr.package_order_id
     WHERE sr.id = ?`
  ).bind(renewalId).first() as any

  if (!renewal) return c.json({ error: 'Renouvellement introuvable' }, 404)
  if (renewal.status === 'trio_confirmed') return c.json({ error: 'Déjà confirmé' }, 409)
  if (!['trio_pending', 'pending'].includes(renewal.status)) {
    return c.json({ error: `Statut ${renewal.status} — confirmation impossible` }, 400)
  }

  // 1. Marquer comme confirmé
  await c.env.DB.prepare(
    `UPDATE subscription_renewals
     SET status='trio_confirmed', payment_method='trio_manual',
         trio_confirmed_at=datetime('now'), trio_confirmed_by=?,
         trio_amount_received=?, notes=?,
         updated_at=datetime('now')
     WHERE id=?`
  ).bind(adminId, amountReceived ?? renewal.amount_due, notes, renewalId).run()

  // 2. Mode ROLLING : avancer la prochaine date de facturation +30j
  if ((renewal.billing_mode || 'fixed') === 'rolling') {
    const billingDate = renewal.billing_date || new Date().toISOString().substring(0, 10)
    const nextBillingD = new Date(billingDate + 'T00:00:00Z')
    nextBillingD.setUTCDate(nextBillingD.getUTCDate() + 30)
    const nextBillingStr = nextBillingD.toISOString().substring(0, 10)
    await c.env.DB.prepare(
      `UPDATE package_orders
       SET subscription_next_billing_date = ?,
           subscription_last_billed_date  = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    ).bind(nextBillingStr, billingDate, renewal.order_id).run()
  }

  // 3. Créditer les BV du renouvellement
  const bvAmount = (renewal.bv_per_payment > 0 ? renewal.bv_per_payment : renewal.bv_value) || 0
  if (bvAmount > 0) await creditSubscriptionRewards(c.env.DB,renewalId,
    {...renewal,id:renewal.order_id},c.env)

  // 4. Créditer les Dreamiles du renouvellement (fire-and-forget)
  const drmAmount = Number(renewal.dreamiles_per_payment || 0)
  if (drmAmount > 0 && renewal.email && !await creditNewMemberDreamiles(c.env.DB, 'renewal', renewalId)) {
    try {
      const idemKey = `sub_renewal_${renewalId}`
      const alreadyDrm = await c.env.DB.prepare(
        `SELECT id FROM dreamiles_transactions WHERE idempotency_key = ? LIMIT 1`
      ).bind(idemKey).first() as any

      if (!alreadyDrm) {
        await c.env.DB.prepare(
          `INSERT OR IGNORE INTO dreamiles_wallet (id, member_id) VALUES (lower(hex(randomblob(16))), ?)`
        ).bind(renewal.member_id).run()

        const expiresAt = new Date()
        expiresAt.setMonth(expiresAt.getMonth() + 24)

        await c.env.DB.prepare(
          `UPDATE dreamiles_wallet
           SET dreamiles = dreamiles + ?, total_earned = total_earned + ?, updated_at = datetime('now')
           WHERE member_id = ?`
        ).bind(drmAmount, drmAmount, renewal.member_id).run()

        await c.env.DB.prepare(
          `INSERT INTO dreamiles_transactions
             (id, member_id, type, dreamiles, usd_amount, description, expires_at, status, idempotency_key)
           VALUES (lower(hex(randomblob(16))), ?, 'credit', ?, ?, ?, ?, 'completed', ?)`
        ).bind(renewal.member_id, drmAmount, drmAmount,
          `Renouvellement abonnement Trio — ${drmAmount} Dreamiles`,
          expiresAt.toISOString(), idemKey).run()

        // Delivery is persisted by the Dreamiles transaction trigger.
        syncToLuxia(c.env, renewal.email, drmAmount, 'credit',
          `Renouvellement abonnement Leader Network — ${renewal.period}`, idemKey).catch(() => {})
        console.log(`[broker trio-confirm] ${drmAmount} DRM crédités — member=${renewal.member_id} renewal=${renewalId}`)
      }
    } catch (drmErr: any) {
      console.error('[broker trio-confirm] Erreur crédit DRM (non bloquant):', drmErr?.message)
    }
  }

  // 5. Notification membre
  await createNotification(c.env.DB, renewal.member_id,
    '✅ Abonnement renouvelé',
    `Votre paiement Triomarkets pour l'abonnement ${renewal.pkg_name} (${renewal.amount_due}$) a été confirmé pour la période ${renewal.period}.${bvAmount > 0 ? ` ${bvAmount} BV crédités.` : ''}${drmAmount > 0 ? ` ${drmAmount} Dreamiles crédités.` : ''}`,
    'success')

  return c.json({ success: true, renewal_id: renewalId, bv_credited: bvAmount, drm_credited: drmAmount })
})

// ── POST /api/admin/broker/subscriptions/trio-import ──────────────────────────
// Import batch JSON — confirme plusieurs renouvellements Trio en une fois
// Body JSON : { confirmations: [{ id: 'sren-...', amount_received: 49 }, ...] }
brokerAdmin.post('/subscriptions/trio-import', async (c) => {
  const adminId = (c as any).get?.('adminId') || 'admin'
  const body    = await c.req.json() as { confirmations: Array<{ id: string; amount_received?: number; notes?: string }> }

  if (!body.confirmations?.length) return c.json({ error: 'confirmations[] requis' }, 400)

  let confirmed = 0
  let skipped   = 0
  const errors: string[] = []

  for (const item of body.confirmations) {
    try {
      const renewal = await c.env.DB.prepare(
        `SELECT sr.*,
                m.email,
                p.name as pkg_name, p.bv_per_payment, p.bv_value,
                p.dreamiles_per_payment,
                po.id as order_id
         FROM subscription_renewals sr
         JOIN members       m  ON m.id  = sr.member_id
         JOIN packages       p  ON p.id  = sr.package_id
         JOIN package_orders po ON po.id = sr.package_order_id
         WHERE sr.id = ?`
      ).bind(item.id).first() as any

      if (!renewal) { errors.push(`${item.id}: introuvable`); skipped++; continue }
      if (renewal.status === 'trio_confirmed') { skipped++; continue }
      if (!['trio_pending', 'pending'].includes(renewal.status)) {
        errors.push(`${item.id}: statut ${renewal.status} invalide`); skipped++; continue
      }

      // 1. Marquer comme confirmé
      await c.env.DB.prepare(
        `UPDATE subscription_renewals
         SET status='trio_confirmed', payment_method='trio_manual',
             trio_confirmed_at=datetime('now'), trio_confirmed_by=?,
             trio_amount_received=?, notes=?,
             updated_at=datetime('now')
         WHERE id=?`
      ).bind(adminId, item.amount_received ?? renewal.amount_due, item.notes || 'Import JSON', item.id).run()

      // 2. Mode ROLLING : avancer la prochaine date de facturation +30j
      if ((renewal.billing_mode || 'fixed') === 'rolling') {
        const billingDate = renewal.billing_date || new Date().toISOString().substring(0, 10)
        const nextBillingD = new Date(billingDate + 'T00:00:00Z')
        nextBillingD.setUTCDate(nextBillingD.getUTCDate() + 30)
        const nextBillingStr = nextBillingD.toISOString().substring(0, 10)
        await c.env.DB.prepare(
          `UPDATE package_orders
           SET subscription_next_billing_date = ?,
               subscription_last_billed_date  = ?,
               updated_at = datetime('now')
           WHERE id = ?`
        ).bind(nextBillingStr, billingDate, renewal.order_id).run()
      }

      // 3. Créditer les BV du renouvellement
      const bvAmount = (renewal.bv_per_payment > 0 ? renewal.bv_per_payment : renewal.bv_value) || 0
      if (bvAmount > 0) await creditSubscriptionRewards(c.env.DB,item.id,
        {...renewal,id:renewal.order_id},c.env)

      // 4. Créditer les Dreamiles du renouvellement (fire-and-forget)
      const drmAmount = Number(renewal.dreamiles_per_payment || 0)
      if (drmAmount > 0 && renewal.email && !await creditNewMemberDreamiles(c.env.DB, 'renewal', item.id)) {
        try {
          const idemKey = `sub_renewal_${item.id}`
          const alreadyDrm = await c.env.DB.prepare(
            `SELECT id FROM dreamiles_transactions WHERE idempotency_key = ? LIMIT 1`
          ).bind(idemKey).first() as any

          if (!alreadyDrm) {
            await c.env.DB.prepare(
              `INSERT OR IGNORE INTO dreamiles_wallet (id, member_id) VALUES (lower(hex(randomblob(16))), ?)`
            ).bind(renewal.member_id).run()

            const expiresAt = new Date()
            expiresAt.setMonth(expiresAt.getMonth() + 24)

            await c.env.DB.prepare(
              `UPDATE dreamiles_wallet
               SET dreamiles = dreamiles + ?, total_earned = total_earned + ?, updated_at = datetime('now')
               WHERE member_id = ?`
            ).bind(drmAmount, drmAmount, renewal.member_id).run()

            await c.env.DB.prepare(
              `INSERT INTO dreamiles_transactions
                 (id, member_id, type, dreamiles, usd_amount, description, expires_at, status, idempotency_key)
               VALUES (lower(hex(randomblob(16))), ?, 'credit', ?, ?, ?, ?, 'completed', ?)`
            ).bind(renewal.member_id, drmAmount, drmAmount,
              `Renouvellement abonnement Trio — ${drmAmount} Dreamiles`,
              expiresAt.toISOString(), idemKey).run()

            // Delivery is persisted by the Dreamiles transaction trigger.
            syncToLuxia(c.env, renewal.email, drmAmount, 'credit',
              `Renouvellement abonnement Leader Network — ${renewal.period}`, idemKey).catch(() => {})
            console.log(`[broker trio-import] ${drmAmount} DRM crédités — member=${renewal.member_id} renewal=${item.id}`)
          }
        } catch (drmErr: any) {
          console.error('[broker trio-import] Erreur crédit DRM (non bloquant):', drmErr?.message)
        }
      }

      // 5. Notification membre
      await createNotification(c.env.DB, renewal.member_id,
        '✅ Abonnement renouvelé',
        `Paiement Triomarkets confirmé pour votre abonnement ${renewal.pkg_name} — période ${renewal.period}.${bvAmount > 0 ? ` ${bvAmount} BV crédités.` : ''}${drmAmount > 0 ? ` ${drmAmount} Dreamiles crédités.` : ''}`,
        'success')

      confirmed++
    } catch (err: any) {
      errors.push(`${item.id}: ${err.message}`)
      skipped++
    }
  }

  return c.json({ confirmed, skipped, errors })
})

// ── POST /api/admin/broker/subscriptions/trio-import-file ─────────────────────
// Import fichier multipart : CSV, PDF, JPG, PNG, XLSX
// Le système parse le fichier, extrait les emails/IDs et valide automatiquement
// les renouvellements trio_pending correspondants.
brokerAdmin.post('/subscriptions/trio-import-file', async (c) => {
  const adminId = (c as any).get?.('adminId') || 'admin'

  let fileBuffer: ArrayBuffer
  let fileName   = ''
  let mimeType   = ''

  // ── 1. Récupération du fichier (multipart ou raw body) ────────────────────
  const contentType = c.req.header('content-type') || ''

  if (contentType.includes('multipart/form-data')) {
    const form = await c.req.formData()
    const file = form.get('file') as File | null
    if (!file) return c.json({ error: 'Champ "file" manquant dans le formulaire' }, 400)
    fileBuffer = await file.arrayBuffer()
    fileName   = file.name || ''
    mimeType   = file.type || ''
  } else {
    // Fallback : body brut
    fileBuffer = await c.req.arrayBuffer()
    fileName   = c.req.header('x-filename') || 'import'
    mimeType   = contentType.split(';')[0].trim()
  }

  if (!fileBuffer || fileBuffer.byteLength === 0) {
    return c.json({ error: 'Fichier vide ou absent' }, 400)
  }

  // ── 2. Détection du type ──────────────────────────────────────────────────
  const ext = fileName.split('.').pop()?.toLowerCase() || ''
  const isCSV  = mimeType.includes('csv') || ext === 'csv'
  const isPDF  = mimeType.includes('pdf') || ext === 'pdf'
  const isIMG  = mimeType.includes('image') || ['jpg','jpeg','png','webp','gif'].includes(ext)

  // ── 3. Extraction des emails / IDs selon le type ─────────────────────────
  let rawText = ''

  if (isCSV) {
    // CSV : décodage texte direct
    rawText = new TextDecoder('utf-8').decode(fileBuffer)

  } else if (isPDF) {
    // PDF : extraction des octets ASCII lisibles (texte brut embarqué)
    rawText = extractTextFromPDF(fileBuffer)

  } else if (isIMG) {
    // Image : on extrait ce qu'on peut du buffer + on s'appuie sur les patterns
    // (sans accès OCR natif dans CF Workers, on tente une extraction ASCII)
    rawText = extractTextFromPDF(fileBuffer) // même algo, cherche bytes ASCII
    // Note : pour les vraies images scannées, il faudrait un service OCR externe
    // L'admin peut coller le texte OCR manuellement via l'onglet JSON import

  } else {
    // Texte générique (txt, xlsx en ASCII, etc.)
    try {
      rawText = new TextDecoder('utf-8').decode(fileBuffer)
    } catch {
      rawText = new TextDecoder('latin1').decode(fileBuffer)
    }
  }

  // ── 4. Extraction des emails et IDs membres depuis le texte ──────────────
  const emailPattern  = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g
  const memberIdPattern = /\bLNET-[A-Z0-9]{4,10}\b|\b[A-Z]{2,4}-[0-9]{4,8}\b/g

  const foundEmails    = Array.from(new Set(rawText.match(emailPattern)    || []))
  const foundMemberIds = Array.from(new Set(rawText.match(memberIdPattern) || []))

  // ── 5. Lecture des renouvellements trio_pending du mois en cours ──────────
  const period = new Date().toISOString().substring(0, 7)

  // Récupérer tous les trio_pending du mois
  const pending = await c.env.DB.prepare(
    `SELECT sr.id, sr.member_id, sr.amount_due, sr.period,
            m.email, m.unique_id
     FROM subscription_renewals sr
     JOIN members m ON m.id = sr.member_id
     WHERE sr.status IN ('trio_pending','pending')
       AND sr.period = ?`
  ).bind(period).all()

  const pendingRows = (pending.results || []) as any[]

  // ── 6. Matching email OU unique_id ────────────────────────────────────────
  const emailSet    = new Set(foundEmails.map(e => e.toLowerCase()))
  const memberIdSet = new Set(foundMemberIds.map(id => id.toUpperCase()))

  const toConfirm = pendingRows.filter((r: any) =>
    emailSet.has((r.email || '').toLowerCase()) ||
    memberIdSet.has((r.unique_id || '').toUpperCase())
  )

  // ── 7. Confirmation de chaque renouvellement matché ───────────────────────
  let confirmed = 0
  let skipped   = 0
  const errors: string[] = []
  const confirmedDetails: Array<{ id: string; email: string; unique_id: string }> = []

  for (const renewal of toConfirm) {
    try {
      await c.env.DB.prepare(
        `UPDATE subscription_renewals
         SET status='trio_confirmed', payment_method='trio_file_import',
             trio_confirmed_at=datetime('now'), trio_confirmed_by=?,
             trio_amount_received=amount_due,
             notes=?,
             updated_at=datetime('now')
         WHERE id=?`
      ).bind(
        adminId,
        `Import fichier ${fileName || 'upload'} — détection automatique`,
        renewal.id
      ).run()

      // The file route used to skip both BV and the rolling billing date.
      const paidOrder = await c.env.DB.prepare(`SELECT po.id, p.bv_per_payment, p.bv_value,
        p.dreamiles_per_payment, m.email FROM subscription_renewals sr
        JOIN package_orders po ON po.id=sr.package_order_id JOIN packages p ON p.id=sr.package_id
        JOIN members m ON m.id=sr.member_id WHERE sr.id=?`).bind(renewal.id).first() as any
      if (!paidOrder) throw new Error('Commande de renouvellement introuvable')
      await creditSubscriptionRewards(c.env.DB,renewal.id,
        {...paidOrder,member_id:renewal.member_id,period:renewal.period},c.env)
      // The subscription reconciliation job advances the rolling date if needed.
      await createNotification(c.env.DB, renewal.member_id,
        '✅ Abonnement renouvelé',
        `Votre paiement Triomarkets a été confirmé automatiquement via import fichier pour la période ${renewal.period}.`,
        'success')

      confirmedDetails.push({ id: renewal.id, email: renewal.email, unique_id: renewal.unique_id })
      confirmed++
    } catch (err: any) {
      errors.push(`${renewal.id}: ${err.message}`)
      skipped++
    }
  }

  return c.json({
    success: true,
    file_name:       fileName,
    file_type:       isCSV ? 'csv' : isPDF ? 'pdf' : isIMG ? 'image' : 'text',
    emails_found:    foundEmails.length,
    ids_found:       foundMemberIds.length,
    matched:         toConfirm.length,
    confirmed,
    skipped,
    errors,
    confirmed_details: confirmedDetails,
  })
})

// ── Utilitaire interne : extraire du texte lisible d'un buffer binaire (PDF / autre)
function extractTextFromPDF(buffer: ArrayBuffer): string {
  const bytes  = new Uint8Array(buffer)
  const chunks: string[] = []
  let current  = ''

  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    // Garder les caractères ASCII imprimables + espace + retour à la ligne
    if ((b >= 32 && b <= 126) || b === 10 || b === 13) {
      current += String.fromCharCode(b)
    } else {
      if (current.length >= 4) chunks.push(current)
      current = ''
    }
  }
  if (current.length >= 4) chunks.push(current)

  return chunks.join(' ')
}

// ── POST /api/admin/broker/subscriptions/reactivate/:member_id ───────────────
// Réactive un abonnement suspendu (admin uniquement)
brokerAdmin.post('/subscriptions/reactivate/:member_id', async (c) => {
  const targetMemberId = c.req.param('member_id')
  const adminId        = (c as any).get?.('adminId') || 'admin'
  const body           = await c.req.json().catch(() => ({})) as any
  const notes          = body.notes || 'Réactivation manuelle admin'

  // Trouver l'abonnement suspendu
  const order = await c.env.DB.prepare(
    `SELECT po.id, po.package_id, p.name as pkg_name
     FROM package_orders po
     JOIN packages p ON p.id = po.package_id
     WHERE po.member_id = ? AND po.status = 'validated' AND po.activation_done = 1
       AND p.payment_mode = 'subscription' AND p.pricing_type = 'monthly'
       AND po.subscription_suspended_at IS NOT NULL
       AND COALESCE(po.payment_method,'')!='admin_grant'
     ORDER BY po.created_at DESC LIMIT 1`
  ).bind(targetMemberId).first() as any

  if (!order) return c.json({ error: 'Aucun abonnement suspendu trouvé' }, 404)

  await c.env.DB.prepare(
    `UPDATE package_orders
     SET subscription_suspended_at=NULL, updated_at=datetime('now')
     WHERE id=?`
  ).bind(order.id).run()

  await createNotification(c.env.DB, targetMemberId,
    ' Abonnement réactivé',
    `Votre abonnement ${order.pkg_name} a été réactivé par l'équipe. Bienvenue de retour !`,
    'success')

  return c.json({ success: true, package_name: order.pkg_name, notes })
})

// ── GET /api/admin/broker/subscriptions/stats ─────────────────────────────────
brokerAdmin.get('/subscriptions/stats', async (c) => {
  const period = c.req.query('period') || new Date().toISOString().substring(0, 7)

  const [total, paidW, paidCb, trioPending, trioConfirmed, suspended, failed, activeAbos] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM subscription_renewals WHERE period=?`).bind(period).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(amount_due),0) as total FROM subscription_renewals WHERE period=? AND status='paid_wallet'`).bind(period).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(amount_due),0) as total FROM subscription_renewals WHERE period=? AND status='paid_cb'`).bind(period).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(amount_due),0) as total FROM subscription_renewals WHERE period=? AND status='trio_pending'`).bind(period).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt, COALESCE(SUM(amount_due),0) as total FROM subscription_renewals WHERE period=? AND status='trio_confirmed'`).bind(period).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM subscription_renewals WHERE period=? AND status='suspended'`).bind(period).first(),
    c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM subscription_renewals WHERE period=? AND status='failed'`).bind(period).first(),
    c.env.DB.prepare(
      `SELECT COUNT(*) as cnt FROM package_orders po
       JOIN packages p ON p.id=po.package_id
       WHERE po.status='validated' AND po.activation_done=1
         AND p.payment_mode='subscription' AND p.pricing_type='monthly'
         AND po.subscription_suspended_at IS NULL
         AND COALESCE(po.payment_method,'')!='admin_grant'`
    ).first(),
  ])

  return c.json({
    period,
    active_subscriptions: (activeAbos as any)?.cnt || 0,
    renewals: {
      total:          (total as any)?.cnt || 0,
      paid_wallet:    { count: (paidW as any)?.cnt || 0,    revenue: (paidW as any)?.total || 0 },
      paid_cb:        { count: (paidCb as any)?.cnt || 0,   revenue: (paidCb as any)?.total || 0 },
      trio_pending:   { count: (trioPending as any)?.cnt || 0,   revenue: (trioPending as any)?.total || 0 },
      trio_confirmed: { count: (trioConfirmed as any)?.cnt || 0, revenue: (trioConfirmed as any)?.total || 0 },
      suspended:      (suspended as any)?.cnt || 0,
      failed:         (failed as any)?.cnt || 0,
    }
  })
})

export { broker as default, brokerAdmin }
