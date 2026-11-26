// ============================================================
// LEADER NETWORK × LEADX — Intégration API bidirectionnelle
// ============================================================
// Ce fichier gère TOUTE la communication entrante depuis LeadX :
//
// ÉTAPE 1 — Webhook entrant LeadX → LN
//   POST /api/webhooks/leadx
//   Reçoit : order.paid / order.refunded / order.delivered / order.cancelled
//   Déclenche : BV + commissions MLM + notifications parrain
//
// ÉTAPE 1 — Endpoints DreamMiles pour LeadX
//   GET  /api/leadx/dreamiles/balance   ← solde avant checkout
//   POST /api/leadx/dreamiles/debit     ← débit à la confirmation commande
//   POST /api/leadx/dreamiles/refund    ← remboursement si annulation
//
// ÉTAPE 2 — Webhook sortant LN → LeadX  (syncToLeadX)
//   Notifie LeadX lors des changements membres :
//   - member.upgraded   → package validé / rang promu
//   - member.suspended  → licence suspendue / statut dégradé
//   - member.kyc_update → KYC approuvé ou rejeté
//   - member.rank_update → rang calculé ou promu admin
//
// Sécurité : clé secrète partagée LEADX_WEBHOOK_SECRET dans le body
// Idempotence : colonne idempotency_key sur leadx_webhook_events
// Pattern : identique au webhook Luxia déjà en production
// ============================================================

import { Hono } from 'hono'
import type { Bindings } from '../types/index.js'
import { syncToLuxia } from '../lib/mlm.js'
export const leadxRouter = new Hono<{ Bindings: Bindings }>()

// ── Helper : vérification du secret partagé (body.secret — ancien format) ────
function checkSecret(bodySecret: string | undefined, envSecret: string | undefined): boolean {
  if (!envSecret || envSecret.trim() === '') {
    console.warn('[LeadX] LEADX_WEBHOOK_SECRET non configuré — vérification ignorée en dev')
    return true
  }
  return bodySecret === envSecret
}

// ── Helper : vérification API Secret (header X-API-Secret — appels DreamMiles depuis LeadX) ──
// LeadX envoie son LEADER_API_SECRET dans ce header. Côté LN c'est le même LEADX_WEBHOOK_SECRET.
function checkApiSecretHeader(headerValue: string | undefined, envSecret: string | undefined): boolean {
  if (!envSecret || envSecret.trim() === '') return true // dev sans secret
  if (!headerValue) return false
  return headerValue === envSecret
}

// ── Helper : vérification HMAC-SHA256 (header X-LeadX-Signature — format LeadX Workers) ──
async function verifyHmacSignature(
  rawBody: string,
  signature: string | null,
  secret: string
): Promise<boolean> {
  if (!signature) return false
  try {
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    )
    const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody))
    const expected = Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('')
    // Accepter les deux formats : hex brut ET "sha256=<hex>" (format GitHub/LeadX Workers)
    const normalizedSig = signature.startsWith('sha256=') ? signature.slice(7) : signature
    return normalizedSig === expected
  } catch {
    return false
  }
}

// ── Helper : générer un UUID v4 simple (sans crypto.randomUUID) ──────────────
function generateId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16)
  })
}

// ════════════════════════════════════════════════════════════════════════════
// HELPER — Lecture d'une config LeadX depuis system_config
// Retourne la valeur string ou le défaut fourni si clé absente
// ════════════════════════════════════════════════════════════════════════════
async function getLeadXConfig(db: D1Database, key: string, defaultValue: string): Promise<string> {
  try {
    const row = await db.prepare(
      `SELECT value FROM system_config WHERE key = ? LIMIT 1`
    ).bind(key).first() as any
    return row?.value ?? defaultValue
  } catch {
    return defaultValue
  }
}

// Charge toutes les configs LeadX en une seule passe (évite N requêtes)
async function loadLeadXConfigs(db: D1Database): Promise<Record<string, string>> {
  const keys = [
    'leadx_bv_credit_enabled',
    'leadx_bv_rate',
    'leadx_commission_enabled',
    'leadx_commission_rate',
    'leadx_notify_member_enabled',
    'leadx_notify_sponsor_enabled',
    'leadx_commission_validate_on_delivery',
    'leadx_bv_debit_on_refund',
    'leadx_commission_cancel_on_refund',
    // Configs étendues — URLs, taux, grilles de remises, DreamMiles
    'leadx_store_url',
    'leadx_api_url',
    'leadx_drm_enabled',
    'leadx_drm_eur_rate',
    'leadx_discount_tier2',
    'leadx_discount_tier3',
    'leadx_discount_tier4',
    'leadx_promo_discount_enabled',
    'leadx_promo_discount_tier2',
    'leadx_promo_discount_tier3',
    'leadx_widget_enabled',
  ]
  const defaults: Record<string, string> = {
    leadx_bv_credit_enabled:               '1',
    leadx_bv_rate:                          '1.0',
    leadx_commission_enabled:              '0',
    leadx_commission_rate:                  '0.10',
    leadx_notify_member_enabled:           '1',
    leadx_notify_sponsor_enabled:          '1',
    leadx_commission_validate_on_delivery: '1',
    leadx_bv_debit_on_refund:              '1',
    leadx_commission_cancel_on_refund:     '1',
    // Configs étendues — valeurs par défaut
    leadx_store_url:             '',
    leadx_api_url:               '',
    leadx_drm_enabled:           '1',
    leadx_drm_eur_rate:          '0.93',
    leadx_discount_tier2:        '5',
    leadx_discount_tier3:        '10',
    leadx_discount_tier4:        '15',
    leadx_promo_discount_enabled: '0',
    leadx_promo_discount_tier2:    '5',
    leadx_promo_discount_tier3:    '10',
    leadx_widget_enabled:        '0',
  }
  try {
    const placeholders = keys.map(() => '?').join(',')
    const rows = await db.prepare(
      `SELECT key, value FROM system_config WHERE key IN (${placeholders})`
    ).bind(...keys).all()
    const cfg = { ...defaults }
    for (const row of (rows.results || []) as any[]) {
      cfg[row.key] = row.value
    }
    return cfg
  } catch {
    return defaults
  }
}

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 1 — POST /api/webhooks/leadx
// Reçoit les événements marketplace depuis LeadX
// Toutes les actions sont pilotées par system_config — rien n'est hardcodé.
// ════════════════════════════════════════════════════════════════════════════
leadxRouter.post('/webhooks/leadx', async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  // ── 1. Parser le body (raw pour vérification HMAC) ────────────────────────
  let rawBody: string
  let body: any
  try {
    rawBody = await c.req.text()
    body = JSON.parse(rawBody)
  } catch {
    return c.json({ error: 'Body JSON invalide', code: 'INVALID_BODY' }, 400)
  }

  const {
    event,
    secret,
    leader_member_id,
    email,
    order_id,
    order_number,
    order_total,
    currency,
    idempotency_key
  } = body

  // ── 2. Vérifier l'authenticité ────────────────────────────────────────────
  // Priorité 1 : signature HMAC-SHA256 dans header X-LeadX-Signature (format LeadX Workers)
  // Priorité 2 : secret dans le body (fallback tests curl)
  const envSecret = env.LEADX_WEBHOOK_SECRET as string | undefined
  const hmacSig   = c.req.header('X-LeadX-Signature') || null

  let authOk = false
  if (hmacSig && envSecret) {
    authOk = await verifyHmacSignature(rawBody, hmacSig, envSecret)
    if (!authOk) console.error(`[LeadX webhook] Signature HMAC invalide — event=${event} order=${order_id}`)
  }
  if (!authOk) authOk = checkSecret(secret, envSecret)
  if (!authOk) {
    console.error(`[LeadX webhook] Auth invalide — event=${event} order=${order_id}`)
    return c.json({ error: 'Secret invalide', code: 'INVALID_SECRET' }, 401)
  }

  // ── 3. Valider les champs obligatoires ─────────────────────────────────────
  const validEvents = ['order.paid', 'order.refunded', 'order.delivered', 'order.cancelled', 'order.placed']
  if (!event || !validEvents.includes(event)) {
    return c.json({ error: `Événement non reconnu. Valides : ${validEvents.join(', ')}`, code: 'INVALID_EVENT' }, 400)
  }
  if (!order_id)                       return c.json({ error: 'order_id requis', code: 'MISSING_ORDER_ID' }, 400)
  if (!leader_member_id && !email)     return c.json({ error: 'leader_member_id ou email requis', code: 'MISSING_MEMBER' }, 400)

  // ── 4. Idempotence ─────────────────────────────────────────────────────────
  const idemKey = idempotency_key || `${order_id}_${event}`
  try {
    const existing = await db.prepare(
      `SELECT id FROM leadx_webhook_events WHERE idempotency_key = ? LIMIT 1`
    ).bind(idemKey).first() as any
    if (existing) {
      console.log(`[LeadX webhook] Déjà traité — key=${idemKey}`)
      return c.json({ success: true, already_processed: true, idempotency_key: idemKey })
    }
  } catch (e: any) {
    console.warn('[LeadX webhook] Idempotence ignorée (table absente?):', e?.message)
  }

  // ── 5. Trouver le membre LN ────────────────────────────────────────────────
  let member: any = null
  if (leader_member_id) {
    member = await db.prepare(
      `SELECT id, email, first_name, last_name, sponsor_id FROM members WHERE id = ? LIMIT 1`
    ).bind(leader_member_id).first() as any
  }
  if (!member && email) {
    member = await db.prepare(
      `SELECT id, email, first_name, last_name, sponsor_id FROM members WHERE LOWER(email) = ? LIMIT 1`
    ).bind(String(email).toLowerCase().trim()).first() as any
  }
  if (!member) {
    console.warn(`[LeadX webhook] Membre non trouvé — leader_member_id=${leader_member_id} email=${email}`)
    try {
      await db.prepare(
        `INSERT OR IGNORE INTO leadx_webhook_events
         (id, idempotency_key, event_type, leader_member_id, leadx_order_id, order_total, status, payload)
         VALUES (?, ?, ?, ?, ?, ?, 'member_not_found', ?)`
      ).bind(generateId(), idemKey, event, leader_member_id || null, order_id, order_total || 0, JSON.stringify(body)).run()
    } catch (_) {}
    return c.json({ success: false, code: 'MEMBER_NOT_FOUND', message: 'Membre introuvable dans Leader Network' }, 404)
  }

  const memberId    = member.id
  const memberEmail = member.email
  const totalAmount = typeof order_total === 'number' ? order_total : parseFloat(order_total || '0')

  // ── 6. Charger les configs BackOffice ─────────────────────────────────────
  // Toutes les actions sont conditionnées par ces toggles — modifiables sans redéployer
  const cfg = await loadLeadXConfigs(db)

  const bvCreditEnabled        = cfg.leadx_bv_credit_enabled               === '1'
  const bvRate                 = parseFloat(cfg.leadx_bv_rate)              || 1.0
  const commissionEnabled      = cfg.leadx_commission_enabled               === '1'
  const commissionRate         = parseFloat(cfg.leadx_commission_rate)      || 0.10
  const notifyMember           = cfg.leadx_notify_member_enabled            === '1'
  const notifySponsor          = cfg.leadx_notify_sponsor_enabled           === '1'
  const validateOnDelivery     = cfg.leadx_commission_validate_on_delivery  === '1'
  const bvDebitOnRefund        = cfg.leadx_bv_debit_on_refund               === '1'
  const commCancelOnRefund     = cfg.leadx_commission_cancel_on_refund      === '1'

  // ── 7. Traitement selon l'événement ───────────────────────────────────────
  const actions: string[] = []

  try {
    // ── order.paid / order.placed ─────────────────────────────────────────
    if (event === 'order.paid' || event === 'order.placed') {

      if (totalAmount > 0) {

        // ① Créditer BV (configurable)
        if (bvCreditEnabled) {
          const bvAmount = Math.round(totalAmount * bvRate * 100) / 100
          await db.prepare(`
            UPDATE members
            SET personal_bv_monthly = personal_bv_monthly + ?,
                personal_bv_total   = personal_bv_total + ?,
                updated_at          = datetime('now')
            WHERE id = ?
          `).bind(bvAmount, bvAmount, memberId).run()
          actions.push(`BV +${bvAmount} crédités (taux ${bvRate})`)
        }

        // ② Créer commission parrain (configurable — désactivé par défaut)
        if (commissionEnabled && member.sponsor_id) {
          const commissionAmt = Math.round(totalAmount * commissionRate * 100) / 100
          if (commissionAmt > 0) {
            await db.prepare(`
              INSERT INTO commissions
              (id, member_id, type, amount, description, source_member_id, status, created_at)
              VALUES (?, ?, 'valorisation_recommandation', ?, ?, ?, 'pending', datetime('now'))
            `).bind(
              generateId(),
              member.sponsor_id,
              commissionAmt,
              `LeadX — Achat ${memberEmail} — Commande ${order_number || order_id} (${totalAmount} ${currency || 'USD'})`,
              memberId
            ).run()
            actions.push(`Commission parrain ${Math.round(commissionRate * 100)}% = ${commissionAmt} $ (pending)`)

            // Notification parrain (si commission ET notifySponsor activés)
            if (notifySponsor) {
              try {
                const parrain = await db.prepare(
                  `SELECT id, first_name FROM members WHERE id = ? LIMIT 1`
                ).bind(member.sponsor_id).first() as any
                if (parrain) {
                  await db.prepare(`
                    INSERT INTO notifications (id, member_id, type, title, message)
                    VALUES (?, ?, 'commission', ?, ?)
                  `).bind(
                    generateId(), parrain.id,
                    '💰 Commission LeadX reçue',
                    `${member.first_name || memberEmail} vient d'acheter sur LeadX — vous recevez ${commissionAmt} $ de commission.`
                  ).run()
                }
              } catch (_) {}
            }
          }
        }

        // ③ Notification membre acheteur (configurable)
        if (notifyMember) {
          try {
            await db.prepare(`
              INSERT INTO notifications (id, member_id, type, title, message)
              VALUES (?, ?, 'info', ?, ?)
            `).bind(
              generateId(), memberId,
              '🛍️ Commande LeadX confirmée',
              `Votre commande ${order_number || order_id} (${totalAmount} ${currency || 'USD'}) a été confirmée sur la marketplace.`
            ).run()
            actions.push('Notification membre envoyée')
          } catch (_) {}
        }
      }

    // ── order.delivered ───────────────────────────────────────────────────
    } else if (event === 'order.delivered') {

      // Valider les commissions pending → approved (configurable)
      // validateOnDelivery ET commissionEnabled doivent être actifs
      if (validateOnDelivery && commissionEnabled) {
        const result = await db.prepare(`
          UPDATE commissions
          SET status = 'approved'
          WHERE source_member_id = ?
            AND status = 'pending'
            AND description LIKE ?
        `).bind(memberId, `%${order_number || order_id}%`).run()
        actions.push(`${result.meta?.changes || 0} commission(s) validée(s) → approved`)
      } else if (!commissionEnabled) {
        // Les commissions sont globalement désactivées — rien à valider
        actions.push('Livraison enregistrée (commissions désactivées)')
      } else {
        // validateOnDelivery=false — validation manuelle requise
        actions.push('Livraison enregistrée (validation manuelle des commissions)')
      }

    // ── order.refunded ────────────────────────────────────────────────────
    } else if (event === 'order.refunded') {

      if (totalAmount <= 0) {
        actions.push('Remboursement enregistré (montant=0, aucun BV à retirer)')
      } else {
        // Retirer BV (configurable)
        if (bvDebitOnRefund && bvCreditEnabled) {
          const bvAmount = Math.round(totalAmount * bvRate * 100) / 100
          await db.prepare(`
            UPDATE members
            SET personal_bv_monthly = MAX(0, personal_bv_monthly - ?),
                personal_bv_total   = MAX(0, personal_bv_total - ?),
                updated_at          = datetime('now')
            WHERE id = ?
          `).bind(bvAmount, bvAmount, memberId).run()
          actions.push(`BV -${bvAmount} retirés`)
        }

        // Annuler commissions pending (configurable)
        if (commCancelOnRefund && commissionEnabled) {
          await db.prepare(`
            UPDATE commissions
            SET status      = 'cancelled',
                description = description || ' [ANNULÉ — remboursement LeadX ' || ? || ']'
            WHERE source_member_id = ?
              AND status = 'pending'
              AND description LIKE ?
          `).bind(order_id, memberId, `%${order_number || order_id}%`).run()
          actions.push('Commissions pending annulées')
        }
      } // fin if totalAmount > 0

    // ── order.cancelled ───────────────────────────────────────────────────
    } else if (event === 'order.cancelled') {

      if (totalAmount <= 0) {
        actions.push('Annulation enregistrée (montant=0, aucun BV à retirer)')
      } else {
        // Retirer BV (configurable)
        if (bvDebitOnRefund && bvCreditEnabled) {
          const bvAmount = Math.round(totalAmount * bvRate * 100) / 100
          await db.prepare(`
            UPDATE members
            SET personal_bv_monthly = MAX(0, personal_bv_monthly - ?),
                personal_bv_total   = MAX(0, personal_bv_total - ?),
                updated_at          = datetime('now')
            WHERE id = ?
          `).bind(bvAmount, bvAmount, memberId).run()
          actions.push(`BV -${bvAmount} retirés`)
        }

        // Annuler commissions pending (configurable)
        if (commCancelOnRefund && commissionEnabled) {
          await db.prepare(`
            UPDATE commissions
            SET status      = 'cancelled',
                description = description || ' [ANNULÉ — commande LeadX annulée ' || ? || ']'
            WHERE source_member_id = ?
              AND status = 'pending'
              AND description LIKE ?
          `).bind(order_id, memberId, `%${order_number || order_id}%`).run()
          actions.push('Commissions pending annulées')
        }
      } // fin if totalAmount > 0
    }

    // ── 8. Enregistrer l'événement (idempotence + audit) ──────────────────
    const actionDesc = actions.join(' | ') || 'aucune action (configs désactivées)'
    try {
      await db.prepare(`
        INSERT OR IGNORE INTO leadx_webhook_events
        (id, idempotency_key, event_type, member_id, leadx_order_id, order_total, status, payload)
        VALUES (?, ?, ?, ?, ?, ?, 'processed', ?)
      `).bind(generateId(), idemKey, event, memberId, order_id, totalAmount, JSON.stringify(body)).run()
    } catch (_) {}

    console.log(`[LeadX webhook] ✅ ${event} — member=${memberEmail} order=${order_id} actions="${actionDesc}"`)

    return c.json({
      success:         true,
      event,
      order_id,
      member_id:       memberId,
      email:           memberEmail,
      actions,
      idempotency_key: idemKey
    })

  } catch (err: any) {
    console.error(`[LeadX webhook] ❌ Erreur — event=${event} order=${order_id}:`, err?.message)
    return c.json({ error: 'Erreur interne', code: 'PROCESSING_ERROR', detail: err?.message }, 500)
  }
})

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 2 — GET /api/leadx/dreamiles/balance
// LeadX vérifie le solde DRM d'un membre avant d'afficher l'option checkout
// ════════════════════════════════════════════════════════════════════════════
leadxRouter.on('GET', ['/leadx/dreamiles/balance', '/dreammiles/balance'], async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  const leader_member_id = c.req.query('leader_member_id')
  const email            = c.req.query('email')
  const secret           = c.req.query('secret')
  const apiSecretHeader  = c.req.header('X-API-Secret')

  // Vérifier le secret : header X-API-Secret (LeadX Workers) OU query param secret (tests curl)
  const authOk = checkApiSecretHeader(apiSecretHeader, env.LEADX_WEBHOOK_SECRET)
             || checkSecret(secret, env.LEADX_WEBHOOK_SECRET)
  if (!authOk) {
    return c.json({ error: 'Secret invalide', code: 'INVALID_SECRET' }, 401)
  }

  if (!leader_member_id && !email) {
    return c.json({ error: 'leader_member_id ou email requis', code: 'MISSING_PARAM' }, 400)
  }

  // Trouver le membre
  let member: any = null
  if (leader_member_id) {
    member = await db.prepare(
      `SELECT id FROM members WHERE id = ? LIMIT 1`
    ).bind(leader_member_id).first() as any
  }
  if (!member && email) {
    member = await db.prepare(
      `SELECT id FROM members WHERE LOWER(email) = ? LIMIT 1`
    ).bind(String(email).toLowerCase().trim()).first() as any
  }
  if (!member) {
    return c.json({
      success:       true,
      drm_available: false,
      balance_drm:   0,
      balance_usd:   0,
      reason:        'MEMBER_NOT_FOUND'
    })
  }

  // Lire le wallet DreamMiles
  const wallet = await db.prepare(
    `SELECT dreamiles FROM dreamiles_wallet WHERE member_id = ? LIMIT 1`
  ).bind(member.id).first() as any

  const balanceDrm = wallet?.dreamiles || 0

  // Lire la config DreamMiles depuis system_config
  const cfg = await loadLeadXConfigs(db)
  const drmEnabled = cfg.leadx_drm_enabled !== '0'  // actif par défaut
  const drmEurRate = parseFloat(cfg.leadx_drm_eur_rate || '0.93') || 0.93

  // Si DreamMiles désactivé globalement, retourner indisponible
  if (!drmEnabled) {
    return c.json({
      success:       true,
      drm_available: false,
      balance_drm:   0,
      balance_usd:   0,
      balance_eur:   0,
      rate_usd_eur:  drmEurRate,
      member_id:     member.id,
      reason:        'DRM_DISABLED'
    })
  }

  return c.json({
    success:       true,
    drm_available: balanceDrm > 0,
    balance_drm:   balanceDrm,
    balance_usd:   balanceDrm,              // 1 DRM = 1 USD
    balance_eur:   Math.round(balanceDrm * drmEurRate * 100) / 100,
    rate_usd_eur:  drmEurRate,
    member_id:     member.id
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 2 — POST /api/leadx/dreamiles/debit
// LeadX débite des DRM à la confirmation de commande
// ════════════════════════════════════════════════════════════════════════════
leadxRouter.on('POST', ['/leadx/dreamiles/debit', '/dreammiles/debit'], async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  let body: any
  try { body = await c.req.json() } catch {
    return c.json({ error: 'Body JSON invalide', code: 'INVALID_BODY' }, 400)
  }

  const { leader_member_id, email, amount_drm, order_id, secret, idempotency_key } = body

  // Vérifier le secret : header X-API-Secret (LeadX Workers) OU body.secret (tests curl)
  const authOkDebit = checkApiSecretHeader(c.req.header('X-API-Secret'), env.LEADX_WEBHOOK_SECRET)
                   || checkSecret(secret, env.LEADX_WEBHOOK_SECRET)
  if (!authOkDebit) {
    return c.json({ error: 'Secret invalide', code: 'INVALID_SECRET' }, 401)
  }

  // Vérifier que les DreamMiles sont activés
  const debitCfg = await loadLeadXConfigs(db)
  if (debitCfg.leadx_drm_enabled === '0') {
    return c.json({ error: 'DreamMiles désactivés', code: 'DRM_DISABLED' }, 403)
  }

  // Valider le montant
  const drm = typeof amount_drm === 'number' ? amount_drm : parseFloat(amount_drm || '0')
  if (!drm || drm <= 0) {
    return c.json({ error: 'amount_drm doit être > 0', code: 'INVALID_AMOUNT' }, 400)
  }
  if (!order_id) {
    return c.json({ error: 'order_id requis', code: 'MISSING_ORDER_ID' }, 400)
  }

  // Idempotence
  const idemKey = idempotency_key || `leadx_debit_${order_id}`
  const existing = await db.prepare(
    `SELECT id FROM dreamiles_transactions WHERE idempotency_key = ? LIMIT 1`
  ).bind(idemKey).first() as any
  if (existing) {
    const wallet = await db.prepare(
      `SELECT dreamiles FROM dreamiles_wallet WHERE member_id IN (SELECT id FROM members WHERE id = ? OR LOWER(email) = ?)`
    ).bind(leader_member_id || '', String(email || '').toLowerCase()).first() as any
    return c.json({
      success:         true,
      already_processed: true,
      new_balance_drm: wallet?.dreamiles || 0
    })
  }

  // Trouver le membre
  let member: any = null
  if (leader_member_id) {
    member = await db.prepare(`SELECT id, email FROM members WHERE id = ? LIMIT 1`).bind(leader_member_id).first() as any
  }
  if (!member && email) {
    member = await db.prepare(`SELECT id, email FROM members WHERE LOWER(email) = ? LIMIT 1`).bind(String(email).toLowerCase().trim()).first() as any
  }
  if (!member) {
    return c.json({ error: 'Membre introuvable', code: 'MEMBER_NOT_FOUND' }, 404)
  }

  // Vérifier le solde
  const wallet = await db.prepare(
    `SELECT dreamiles FROM dreamiles_wallet WHERE member_id = ? LIMIT 1`
  ).bind(member.id).first() as any
  const currentBalance = wallet?.dreamiles || 0

  if (currentBalance < drm) {
    return c.json({
      error:           'Solde DreamMiles insuffisant',
      code:            'INSUFFICIENT_BALANCE',
      balance_drm:     currentBalance,
      requested_drm:   drm
    }, 400)
  }

  // Débiter
  await db.prepare(`
    UPDATE dreamiles_wallet
    SET dreamiles       = dreamiles - ?,
        total_converted = total_converted + ?,
        updated_at      = datetime('now')
    WHERE member_id = ?
  `).bind(drm, drm, member.id).run()

  const txId = `leadx_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`
  await db.prepare(`
    INSERT INTO dreamiles_transactions
    (id, member_id, type, dreamiles, usd_amount, description, status, idempotency_key)
    VALUES (?, ?, 'conversion', ?, ?, ?, 'completed', ?)
  `).bind(
    txId, member.id, -drm, drm,
    `LeadX — Paiement commande ${order_id}`,
    idemKey
  ).run()

  // Sync vers Luxia (non-bloquant — Luxia est maître des DRM)
  syncToLuxia(
    env,
    member.email,
    drm,
    'debit',
    `LeadX — Paiement commande ${order_id}`,
    `luxia_${idemKey}`
  ).catch(() => {})

  const updatedWallet = await db.prepare(
    `SELECT dreamiles FROM dreamiles_wallet WHERE member_id = ?`
  ).bind(member.id).first() as any

  console.log(`[LeadX debit] ✅ ${drm} DRM débités — member=${member.email} order=${order_id} nouveau solde=${updatedWallet?.dreamiles}`)

  return c.json({
    success:         true,
    debited_drm:     drm,
    new_balance_drm: updatedWallet?.dreamiles || 0,
    transaction_id:  txId
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 2 — POST /api/leadx/dreamiles/refund
// LeadX rembourse des DRM si commande annulée ou remboursée
// ════════════════════════════════════════════════════════════════════════════
leadxRouter.on('POST', ['/leadx/dreamiles/refund', '/dreammiles/refund'], async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  let body: any
  try { body = await c.req.json() } catch {
    return c.json({ error: 'Body JSON invalide', code: 'INVALID_BODY' }, 400)
  }

  const { leader_member_id, email, amount_drm, order_id, secret, idempotency_key } = body

  // Vérifier le secret : header X-API-Secret (LeadX Workers) OU body.secret (tests curl)
  const authOkRefund = checkApiSecretHeader(c.req.header('X-API-Secret'), env.LEADX_WEBHOOK_SECRET)
                    || checkSecret(secret, env.LEADX_WEBHOOK_SECRET)
  if (!authOkRefund) {
    return c.json({ error: 'Secret invalide', code: 'INVALID_SECRET' }, 401)
  }

  // Vérifier que les DreamMiles sont activés (le remboursement est aussi bloqué si désactivé)
  const refundCfg = await loadLeadXConfigs(db)
  if (refundCfg.leadx_drm_enabled === '0') {
    return c.json({ error: 'DreamMiles désactivés', code: 'DRM_DISABLED' }, 403)
  }

  const drm = typeof amount_drm === 'number' ? amount_drm : parseFloat(amount_drm || '0')
  if (!drm || drm <= 0) {
    return c.json({ error: 'amount_drm doit être > 0', code: 'INVALID_AMOUNT' }, 400)
  }
  if (!order_id) {
    return c.json({ error: 'order_id requis', code: 'MISSING_ORDER_ID' }, 400)
  }

  // Idempotence
  const idemKey = idempotency_key || `leadx_refund_${order_id}`
  const existing = await db.prepare(
    `SELECT id FROM dreamiles_transactions WHERE idempotency_key = ? LIMIT 1`
  ).bind(idemKey).first() as any
  if (existing) {
    return c.json({ success: true, already_processed: true })
  }

  // Trouver le membre
  let member: any = null
  if (leader_member_id) {
    member = await db.prepare(`SELECT id, email FROM members WHERE id = ? LIMIT 1`).bind(leader_member_id).first() as any
  }
  if (!member && email) {
    member = await db.prepare(`SELECT id, email FROM members WHERE LOWER(email) = ? LIMIT 1`).bind(String(email).toLowerCase().trim()).first() as any
  }
  if (!member) {
    return c.json({ error: 'Membre introuvable', code: 'MEMBER_NOT_FOUND' }, 404)
  }

  // Créer le wallet si inexistant (cas rare)
  await db.prepare(
    `INSERT OR IGNORE INTO dreamiles_wallet (id, member_id) VALUES (lower(hex(randomblob(16))), ?)`
  ).bind(member.id).run()

  // Rembourser
  const expiresAt = new Date(); expiresAt.setMonth(expiresAt.getMonth() + 24)
  await db.prepare(`
    UPDATE dreamiles_wallet
    SET dreamiles    = dreamiles + ?,
        total_earned = total_earned + ?,
        updated_at   = datetime('now')
    WHERE member_id = ?
  `).bind(drm, drm, member.id).run()

  const txId = `leadx_refund_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`
  await db.prepare(`
    INSERT INTO dreamiles_transactions
    (id, member_id, type, dreamiles, usd_amount, description, expires_at, status, idempotency_key)
    VALUES (?, ?, 'credit', ?, ?, ?, ?, 'completed', ?)
  `).bind(
    txId, member.id, drm, drm,
    `LeadX — Remboursement commande ${order_id}`,
    expiresAt.toISOString(),
    idemKey
  ).run()

  // Sync vers Luxia (non-bloquant)
  syncToLuxia(
    env,
    member.email,
    drm,
    'credit',
    `LeadX — Remboursement commande ${order_id}`,
    `luxia_${idemKey}`
  ).catch(() => {})

  const updatedWallet = await db.prepare(
    `SELECT dreamiles FROM dreamiles_wallet WHERE member_id = ?`
  ).bind(member.id).first() as any

  console.log(`[LeadX refund] ✅ ${drm} DRM remboursés — member=${member.email} order=${order_id} nouveau solde=${updatedWallet?.dreamiles}`)

  return c.json({
    success:         true,
    refunded_drm:    drm,
    new_balance_drm: updatedWallet?.dreamiles || 0,
    transaction_id:  txId
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 3 — GET /api/leadx/sso
// Génère un token JWT HS256 signé pour rediriger le membre vers LeadX
// sans qu'il ait à se reconnecter (Single Sign-On)
//
// Flow :
//   1. Membre clique "Accéder à la marketplace" dans son dashboard LN
//   2. Frontend appelle GET /api/leadx/sso (avec son JWT LN dans Authorization)
//   3. LN génère un token SSO HS256 (exp 5 min) signé avec LEADX_SSO_SECRET
//   4. LN redirige vers LEADX_STORE_URL?token=<sso_token>
//   5. LeadX vérifie la signature, crée/trouve le client, connecte l'utilisateur
// ════════════════════════════════════════════════════════════════════════════

// Helper : signer un JWT HS256 minimal avec Web Crypto (pas de librairie externe)
async function signJWT(payload: Record<string, any>, secret: string): Promise<string> {
  const header  = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  const body    = btoa(JSON.stringify(payload)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  const toSign  = `${header}.${body}`
  const key     = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const sig     = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(toSign))
  const sigB64  = btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  return `${toSign}.${sigB64}`
}

// ════════════════════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════════════════════
// BRIDGE LeadX — GET /leadx/bridge
// Page HTML intermédiaire — SSO natif via la page /store/willbe/sso de la SPA Next.js.
//
// Flow découvert (Phase 32) :
//   La SPA LeadX possède une route dédiée /store/:subdomain/sso qui :
//     1. Lit ?token= (JWT SSO LN) dans l'URL
//     2. Appelle côté client /api/store/sso/leader avec ce token
//        → reçoit { token: leadx_jwt, customer, redirect_url }
//     3. Fait localStorage.setItem('lx_ct_willbe', leadx_jwt) — same-origin ✅
//     4. Redirige vers redirect_url (boutique connectée)
//
//   Avantages vs postMessage :
//   - Aucune dépendance externe (listener côté SPA) — la SPA le fait nativement
//   - localStorage same-origin → pas de blocage ITP/Safari
//   - Simple : iframe src = pages.dev/store/willbe/sso?token=JWT_LN
//
// Usage : GET /leadx/bridge?t=<jwt_sso_ln>
//   t = JWT SSO LN (HS256, exp 5 min) généré par /api/leadx/sso
//   Retourne une page HTML complète avec iframe plein écran
// ════════════════════════════════════════════════════════════════════════════
leadxRouter.get('/leadx/bridge', async (c) => {
  const env = c.env as any
  // v=20260915

  // ── 1. Récupérer le token SSO passé en query param ?t= ────────────────────
  const ssoToken      = c.req.query('t') || ''
  const subdomain     = 'willbe'
  const leadxFrontend = `https://leadx-frontend-2v1.pages.dev`
  const shopUrl       = `${leadxFrontend}/store/${subdomain}/`

  // Valider format JWT basique (3 parties séparées par .)
  if (!ssoToken || ssoToken.split('.').length !== 3) {
    return c.html(`<!DOCTYPE html><html><body style="background:#0f0f13;color:#f87171;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;">
      <div style="text-align:center"><p style="font-size:18px;">⚠️ Token SSO manquant ou invalide</p>
      <p style="font-size:13px;color:#9ca3af;margin-top:8px;">Fermez cette fenêtre et réessayez depuis le BackOffice.</p></div>
    </body></html>`, 400)
  }

  // ── 2. Construire l'URL SSO native de la SPA ──────────────────────────────
  // La SPA LeadX charge /store/willbe/sso?token=JWT_SSO_LN et gère tout :
  //   - appelle /api/store/sso/leader avec le token
  //   - stocke le leadx_token dans localStorage (same-origin pages.dev)
  //   - redirige vers la boutique connectée
  const ssoPageUrl  = `https://leadx-api.willbecoaching.workers.dev/api/store/sso/bridge?token=${encodeURIComponent(ssoToken)}&subdomain=${subdomain}`
  const shopUrlJson = JSON.stringify(shopUrl)
  const ssoPageJson = JSON.stringify(ssoPageUrl)

  console.log(`[LeadX Bridge] Chargement SSO natif → ${ssoPageUrl.substring(0, 80)}...`)

  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>LeadX Marketplace</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body { width: 100%; height: 100%; background: #0f0f13; overflow: hidden; }
    #loader {
      position: fixed; inset: 0;
      display: flex; flex-direction: column;
      align-items: center; justify-content: center;
      background: #0f0f13; z-index: 100;
      gap: 16px; transition: opacity 0.6s ease;
    }
    #loader.fade-out { opacity: 0; pointer-events: none; }
    .spinner {
      width: 48px; height: 48px;
      border: 3px solid #1c1c26;
      border-top-color: #f5c518;
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    .loader-logo { font-size: 28px; font-weight: 900; color: #f5c518; letter-spacing: 2px; font-family: sans-serif; }
    .loader-text { color: #9CA3AF; font-size: 14px; font-family: sans-serif; }
    #topbar {
      position: fixed; top: 8px; right: 12px; z-index: 200;
      display: flex; align-items: center; gap: 8px;
      opacity: 0; transition: opacity 0.4s ease; pointer-events: none;
    }
    #topbar.visible { opacity: 1; pointer-events: all; }
    .topbar-btn {
      display: flex; align-items: center; gap: 5px;
      padding: 5px 12px; border-radius: 8px;
      background: rgba(15,15,19,0.9); border: 1px solid #2d2d3a;
      color: #9CA3AF; font-size: 11px; cursor: pointer;
      text-decoration: none; font-family: sans-serif;
      backdrop-filter: blur(6px);
      transition: color 0.2s, border-color 0.2s;
    }
    .topbar-btn:hover { color: #fff; border-color: #6B7280; }
    .topbar-btn.close:hover { color: #F87171; border-color: #F87171; }
    #main-frame {
      position: fixed; inset: 0;
      width: 100%; height: 100%; border: none;
    }
  </style>
</head>
<body>
  <div id="loader">
    <div class="loader-logo">LEADX</div>
    <div class="spinner"></div>
    <span class="loader-text">Connexion Membre Leader…</span>
  </div>

  <div id="topbar">
    <button class="topbar-btn" onclick="openNewTab()">↗ Nouvel onglet</button>
    <button class="topbar-btn close" onclick="closeLeadXBridge()">✕ Fermer</button>
  </div>

  <!-- iframe SSO natif :
       1. Charge /store/willbe/sso?token=JWT → LeadX stocke lx_ct_willbe dans localStorage
       2. LeadX redirige vers / → 404 détecté
       3. Bridge intercepte le 404 et navigue vers leadx-frontend-2v1.pages.dev/ (boutique connectée)
  -->
  <iframe id="main-frame"
          src="${ssoPageUrl}"
          allow="fullscreen; payment; clipboard-write; clipboard-read; storage-access"
          allowfullscreen
          referrerpolicy="no-referrer-when-downgrade">
  </iframe>

  <script>
    var LEADX_SHOP_URL = ${shopUrlJson};
    var LEADX_SSO_URL  = ${ssoPageJson};
    var LEADX_ORIGIN   = 'https://leadx-frontend-2v1.pages.dev';
    var LEADX_ROOT_URL = 'https://leadx-frontend-2v1.pages.dev/';

    var loader    = document.getElementById('loader');
    var topbar    = document.getElementById('topbar');
    var mainFrame = document.getElementById('main-frame');
    var loadCount = 0;
    var ssoComplete = false;

    function hideLoader() {
      if (!loader || loader.classList.contains('fade-out')) return;
      loader.classList.add('fade-out');
      topbar.classList.add('visible');
      setTimeout(function() { loader.style.display = 'none'; }, 600);
    }

    function closeLeadXBridge() {
      try { window.parent.postMessage({ type: 'leadx-bridge-close' }, '*'); } catch(e) {}
    }

    // Nouvel onglet : demande un nouveau JWT SSO au BackOffice parent
    // puis ouvre le bridge LeadX dans un nouvel onglet → membre connecté automatiquement
    function openNewTab() {
      // Récupérer le JWT LN depuis le localStorage du parent (same-origin willbeleader.com)
      var lnToken = null;
      try { lnToken = window.parent.localStorage.getItem('leader_token'); } catch(e) {}
      if (!lnToken) {
        // Fallback : ouvrir le bridge avec le même token SSO actuel
        window.open(LEADX_SSO_URL, '_blank');
        return;
      }
      // Appeler /api/leadx/sso pour générer un nouveau JWT frais (5 min)
      fetch('/api/leadx/sso', {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + lnToken }
      })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.success && data.redirect_url) {
          window.open(data.redirect_url, '_blank');
        } else {
          // Fallback : ouvrir le bridge avec le token SSO actuel
          window.open(LEADX_SSO_URL, '_blank');
        }
      })
      .catch(function() {
        window.open(LEADX_SSO_URL, '_blank');
      });
    }

    // Flow :
    // Load #1 = page /sso charge et s'exécute (appel API + stockage localStorage)
    // Load #2 = LeadX a fini, redirige vers / (404) ou /store/willbe/
    //           → token EST dans localStorage à ce moment ✅
    //           → on attend 800ms pour laisser la SPA finir, puis on navigue vers /
    // Load #3 = boutique racine leadx-frontend-2v1.pages.dev/ chargée avec token ✅
    mainFrame.addEventListener('load', function() {
      loadCount++;
      console.log('[Bridge] iframe load #' + loadCount);

      if (loadCount === 2 && !ssoComplete) {
        // Load #2 = SSO terminé, token dans localStorage
        // Attendre 800ms que la SPA finisse d'écrire, puis naviguer vers la racine
        ssoComplete = true;
        console.log('[Bridge] SSO complet → attente 800ms → navigation racine LEADX');
        setTimeout(function() {
          mainFrame.src = LEADX_ROOT_URL;
        }, 800);
        return;
      }

      if (loadCount >= 3) {
        // Boutique racine chargée avec token → afficher
        hideLoader();
      }
    });

    // Fallback sécurité : masquer loader après 20s quoi qu'il arrive
    setTimeout(hideLoader, 20000);

    document.addEventListener('keydown', function(e) {
      if (e.key === 'Escape') closeLeadXBridge();
    });
  </script>
</body>
</html>`

  return c.html(html, 200, {
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': [
      "default-src 'self' https://leadx-frontend-2v1.pages.dev",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "frame-src https://leadx-frontend-2v1.pages.dev",
      "img-src 'self' data: https:",
      "connect-src 'self'",
    ].join('; '),
    'Cache-Control': 'no-store, no-cache',
  })
})

leadxRouter.get('/leadx/sso', async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  // ── 1. Authentifier le membre LN via son JWT ──────────────────────────────
  const authHeader = c.req.header('Authorization') || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  if (!token) {
    return c.json({ error: 'Authorization Bearer requis', code: 'MISSING_AUTH' }, 401)
  }

  // Vérifier le JWT LN (HS256 avec JWT_SECRET)
  let memberId: string
  try {
    const [, bodyB64] = token.split('.')
    if (!bodyB64) throw new Error('JWT malformé')
    const claims = JSON.parse(atob(bodyB64.replace(/-/g, '+').replace(/_/g, '/')))
    // Vérification de signature
    const secret = env.JWT_SECRET as string
    const [h, p] = token.split('.')
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
    )
    const [,, sigB64] = token.split('.')
    const sig = Uint8Array.from(atob(sigB64.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
    const valid = await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(`${h}.${p}`))
    if (!valid) throw new Error('Signature invalide')
    if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) throw new Error('Token expiré')
    memberId = claims.sub || claims.id || claims.memberId
    if (!memberId) throw new Error('sub manquant')
  } catch (e: any) {
    return c.json({ error: 'Token LN invalide', code: 'INVALID_TOKEN', detail: e?.message }, 401)
  }

  // ── 2. Charger le membre + son pack actif ────────────────────────────────
  const member = await db.prepare(
    `SELECT m.id, m.email, m.first_name, m.last_name, m.unique_id, m.member_status, m.current_rank,
            m.kyc_status, m.package_type, m.sponsor_id,
            (SELECT p.slug FROM package_orders po
             JOIN packages p ON p.id = po.package_id
             WHERE po.member_id = m.id AND po.status = 'validated' AND p.slug != 'licence'
             ORDER BY po.created_at DESC LIMIT 1) as package_slug
     FROM members m WHERE m.id = ? LIMIT 1`
  ).bind(memberId).first() as any
  if (!member) return c.json({ error: 'Membre introuvable', code: 'MEMBER_NOT_FOUND' }, 404)

  // ── 3. Calculer le discount LeadX (basé sur le pack acheté) ──────────────
  // Grille de remise lue depuis system_config : leadx_discount_pack_{slug}
  // Configurable depuis l'admin BackOffice sans redéploiement.
  // Si aucun pack actif ou clé absente → 0%
  const ssoCfg = await loadLeadXConfigs(db)
  let discountPct = 0
  if (member.package_slug) {
    const cfgKey = `leadx_discount_pack_${member.package_slug}`
    const cfgVal = ssoCfg[cfgKey]
    if (cfgVal !== undefined) {
      discountPct = parseFloat(cfgVal) || 0
    } else {
      // Lecture directe en D1 si la clé n'est pas dans le cache loadLeadXConfigs
      const row = await db.prepare(
        `SELECT value FROM system_config WHERE key = ? LIMIT 1`
      ).bind(cfgKey).first() as any
      discountPct = row?.value ? (parseFloat(row.value) || 0) : 0
    }
  }

  // ── 4. Vérifier la config SSO ─────────────────────────────────────────────
  const ssoSecret = env.LEADX_SSO_SECRET as string | undefined
  // URL boutique : system_config en priorité, env var en fallback, placeholder sinon
  const storeUrlFromCfg = ssoCfg.leadx_store_url || ''
  const storeUrl = storeUrlFromCfg
    || (env.LEADX_STORE_URL as string | undefined)
    || 'https://placeholder.leadx.app/store/leader'

  if (!ssoSecret) {
    // Mode dégradé : retourner les données sans redirect (utile en dev)
    console.warn('[LeadX SSO] LEADX_SSO_SECRET non configuré — mode dégradé')
    return c.json({
      success: true,
      degraded: true,
      member_id: member.id,
      email: member.email,
      discount_pct: discountPct,
      store_url: storeUrl,
      message: 'LEADX_SSO_SECRET non configuré — token SSO non généré'
    })
  }

  // ── 5. Générer le JWT SSO (exp 5 min) ─────────────────────────────────────
  const now = Math.floor(Date.now() / 1000)
  const ssoPayload = {
    sub:                  member.id,
    email:                member.email,
    first_name:           member.first_name || '',
    last_name:            member.last_name  || '',
    leader_member_id:     member.id,
    leader_unique_id:     member.unique_id,
    leader_package_level: member.package_slug  || member.package_type || 'none',
    leader_rank:          member.current_rank  || 'none',
    discount_percent:     discountPct,
    leader_discount_pct:  discountPct,
    leader_kyc:           member.kyc_status || 'not_submitted',
    iat: now,
    exp: now + 300 // 5 minutes
  }

  const ssoToken = await signJWT(ssoPayload, ssoSecret)

  // ── 6. Construire l'URL bridge ───────────────────────────────────────────
  // La page bridge (/api/leadx/bridge?t=JWT) gère tout :
  //   - appel serveur-to-serveur /sso/exchange → leadx_token (sans cookie)
  //   - iframe boutique + postMessage → injection localStorage → connexion
  const subdomain  = 'willbe'
  const shopUrl    = `https://leadx-frontend-2v1.pages.dev/store/${subdomain}/`

  const hostHeader = c.req.header('host') || c.req.header('x-forwarded-host') || 'willbeleader.com'
  const proto      = c.req.header('x-forwarded-proto') || 'https'
  const bridgeBase = `${proto}://${hostHeader}`
  const bridgeUrl  = `${bridgeBase}/api/leadx/bridge?t=${encodeURIComponent(ssoToken)}`

  console.log(`[LeadX SSO] ✅ Bridge URL — member=${member.email} pack=${member.package_slug || 'none'} discount=${discountPct}% url=${bridgeUrl.substring(0, 70)}...`)

  return c.json({
    success:      true,
    redirect_url: bridgeUrl,   // URL bridge → ouvrir en iframe dans le BackOffice
    shop_url:     shopUrl,     // URL boutique directe (pour "Nouvel onglet")
    sso_token:    ssoToken,    // JWT SSO LN (exp 5 min)
    member_id:    member.id,
    email:        member.email,
    discount_pct: discountPct,
    expires_in:   300
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 4a — GET /api/leadx/orders
// Suivi des commandes LeadX d'un membre (reçues via webhook order.paid)
// Utilisé dans le profil membre LN pour afficher l'historique marketplace
// ════════════════════════════════════════════════════════════════════════════

// ════════════════════════════════════════════════════════════════════════════
// Endpoint public — GET /api/leadx/widget-config
// Retourne la config publique du widget LeadX (visible sans auth)
// Utilisé par le dashboard membre pour conditionner l'affichage du widget
// ════════════════════════════════════════════════════════════════════════════
leadxRouter.get('/leadx/widget-config', async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database
  try {
    const row = await db.prepare(
      `SELECT value FROM system_config WHERE key = 'leadx_widget_enabled' LIMIT 1`
    ).first() as any
    const enabled = row?.value !== '0' && row?.value !== undefined ? (row?.value === '1') : false
    return c.json({ leadx_widget_enabled: enabled })
  } catch {
    return c.json({ leadx_widget_enabled: false })
  }
})

leadxRouter.get('/leadx/orders', async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  // Auth JWT LN (même logique que SSO)
  const authHeader = c.req.header('Authorization') || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  if (!token) return c.json({ error: 'Authorization requis', code: 'MISSING_AUTH' }, 401)

  let memberId: string
  try {
    const [h, p, sigB64] = token.split('.')
    if (!h || !p || !sigB64) throw new Error('JWT malformé')
    const claims = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/')))
    const secret = env.JWT_SECRET as string
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
    const sig = Uint8Array.from(atob(sigB64.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0))
    const valid = await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(`${h}.${p}`))
    if (!valid) throw new Error('Signature invalide')
    if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) throw new Error('Token expiré')
    memberId = claims.sub || claims.id || claims.memberId
    if (!memberId) throw new Error('sub manquant')
  } catch (e: any) {
    return c.json({ error: 'Token invalide', code: 'INVALID_TOKEN' }, 401)
  }

  const { limit = '20', offset = '0' } = c.req.query()

  // Récupérer les événements LeadX liés à ce membre
  const rows = await db.prepare(`
    SELECT event_type, leadx_order_id, order_total, status, created_at, payload
    FROM leadx_webhook_events
    WHERE member_id = ?
    ORDER BY created_at DESC
    LIMIT ? OFFSET ?
  `).bind(memberId, parseInt(limit) || 20, parseInt(offset) || 0).all()

  const orders = (rows.results || []).map((r: any) => {
    let parsed: any = {}
    try { parsed = JSON.parse(r.payload || '{}') } catch {}
    return {
      order_id:      r.leadx_order_id,
      event_type:    r.event_type,
      order_total:   r.order_total,
      currency:      parsed.currency || 'USD',
      order_number:  parsed.order_number,
      items_count:   parsed.items_count,
      status:        r.status,
      date:          r.created_at
    }
  })

  return c.json({ success: true, orders, count: orders.length })
})

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 4b — GET /api/leadx/stats
// Statistiques marketplace LeadX du membre (total dépensé, commissions reçues)
// Utilisé dans le widget dashboard
// ════════════════════════════════════════════════════════════════════════════

leadxRouter.get('/leadx/stats', async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  // Auth JWT LN
  const authHeader = c.req.header('Authorization') || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
  if (!token) return c.json({ error: 'Authorization requis', code: 'MISSING_AUTH' }, 401)

  let memberId: string
  try {
    const [h, p, sigB64] = token.split('.')
    if (!h || !p || !sigB64) throw new Error('JWT malformé')
    const claims = JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/')))
    const secret = env.JWT_SECRET as string
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
    const sig = Uint8Array.from(atob(sigB64.replace(/-/g, '+').replace(/_/g, '/')), ch => ch.charCodeAt(0))
    const valid = await crypto.subtle.verify('HMAC', key, sig, new TextEncoder().encode(`${h}.${p}`))
    if (!valid) throw new Error('Signature invalide')
    if (claims.exp && claims.exp < Math.floor(Date.now() / 1000)) throw new Error('Token expiré')
    memberId = claims.sub || claims.id || claims.memberId
    if (!memberId) throw new Error('sub manquant')
  } catch {
    return c.json({ error: 'Token invalide', code: 'INVALID_TOKEN' }, 401)
  }

  const [spendRow, commRow, ordersRow] = await Promise.all([
    // Total dépensé sur LeadX (commandes paid)
    db.prepare(`
      SELECT COALESCE(SUM(order_total), 0) as total_spent
      FROM leadx_webhook_events
      WHERE member_id = ? AND event_type IN ('order.paid','order.placed') AND status = 'processed'
    `).bind(memberId).first() as any,
    // Commissions LeadX reçues (comme parrain)
    db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total_commissions,
             COUNT(*) as commissions_count
      FROM commissions
      WHERE member_id = ? AND description LIKE '%LeadX%'
    `).bind(memberId).first() as any,
    // Nombre de commandes
    db.prepare(`
      SELECT COUNT(*) as orders_count
      FROM leadx_webhook_events
      WHERE member_id = ? AND event_type IN ('order.paid','order.placed') AND status = 'processed'
    `).bind(memberId).first() as any
  ])

  return c.json({
    success:              true,
    total_spent_usd:      spendRow?.total_spent || 0,
    orders_count:         ordersRow?.orders_count || 0,
    commissions_earned:   commRow?.total_commissions || 0,
    commissions_count:    commRow?.commissions_count || 0
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 4b — POST /api/leadx/promo-validate (admin LeadX → LN)
// LeadX demande à LN de valider un code promo pour un membre
// Le code promo correspond à unique_id du sponsor (parrainage)
// LeadX l'applique comme remise supplémentaire + commission directe au parrain
// ════════════════════════════════════════════════════════════════════════════

leadxRouter.post('/leadx/promo-validate', async (c) => {
  const env = c.env as any
  const db  = env.DB as D1Database

  let body: any
  try { body = await c.req.json() } catch {
    return c.json({ error: 'Body JSON invalide', code: 'INVALID_BODY' }, 400)
  }

  const { secret, promo_code, buyer_email, order_total, currency } = body

  // Vérifier le secret : header X-API-Secret (LeadX Workers) OU body.secret (tests curl)
  const promoAuthOk = checkApiSecretHeader(c.req.header('X-API-Secret'), env.LEADX_WEBHOOK_SECRET)
                   || checkSecret(secret, env.LEADX_WEBHOOK_SECRET)
  if (!promoAuthOk) {
    return c.json({ error: 'Secret invalide', code: 'INVALID_SECRET' }, 401)
  }
  if (!promo_code) {
    return c.json({ error: 'promo_code requis', code: 'MISSING_PROMO' }, 400)
  }

  // Chercher le membre dont unique_id = promo_code (parrain/sponsor)
  const sponsor = await db.prepare(
    `SELECT id, email, first_name, last_name, member_status, license_active
     FROM members WHERE LOWER(unique_id) = ? LIMIT 1`
  ).bind(String(promo_code).toLowerCase().trim()).first() as any

  if (!sponsor) {
    return c.json({
      valid:   false,
      code:    'PROMO_NOT_FOUND',
      message: `Code promo "${promo_code}" introuvable`
    })
  }

  // Vérifier que le parrain est actif
  if (sponsor.member_status !== 'AMI' && sponsor.member_status !== 'Partenaire') {
    return c.json({
      valid:   false,
      code:    'SPONSOR_INACTIVE',
      message: `Le parrain lié à ce code n'est pas un membre actif`
    })
  }

  // Calculer la remise accordée selon le rang du parrain (configurable depuis l'admin)
  //   Toggle leadx_promo_discount_enabled doit être '1' sinon remise = 0 pour tous
  //   Tier 1 : none / Manager / Captain             → 0% (toujours 0)
  //   Tier 2 : Leader / Mentor / Superviseur        → leadx_promo_discount_tier2 (défaut 5%)
  //   Tier 3 : Executive / President / Director / Boss / Visionary → leadx_promo_discount_tier3 (défaut 10%)
  const rankRow = await db.prepare(`SELECT current_rank FROM members WHERE id=?`).bind(sponsor.id).first() as any
  const sponsorRank = rankRow?.current_rank || 'none'
  const promoCfg = await loadLeadXConfigs(db)
  const promoEnabled = promoCfg.leadx_promo_discount_enabled === '1'
  const promoTier2Pct = parseFloat(promoCfg.leadx_promo_discount_tier2 || '5')  || 5
  const promoTier3Pct = parseFloat(promoCfg.leadx_promo_discount_tier3 || '10') || 10
  const rankDiscount: Record<string, number> = {
    none: 0, Manager: 0, Captain: 0,
    Leader: promoTier2Pct, Mentor: promoTier2Pct, Superviseur: promoTier2Pct,
    Executive: promoTier3Pct, President: promoTier3Pct, Director: promoTier3Pct, Boss: promoTier3Pct, Visionary: promoTier3Pct
  }
  const promoPct = promoEnabled ? (rankDiscount[sponsorRank] ?? 0) : 0

  return c.json({
    valid:            true,
    sponsor_id:       sponsor.id,
    sponsor_email:    sponsor.email,
    sponsor_name:     `${sponsor.first_name || ''} ${sponsor.last_name || ''}`.trim(),
    sponsor_rank:     sponsorRank,
    discount_pct:     promoPct,
    discount_amount:  promoPct > 0 && order_total ? Math.round(order_total * promoPct / 100 * 100) / 100 : 0,
    currency:         currency || 'USD',
    message:          !promoEnabled
      ? `Code valide — remises code promo désactivées`
      : promoPct > 0
        ? `Code valide — remise ${promoPct}% appliquée`
        : `Code valide — parrain actif mais rang insuffisant pour remise`
  })
})

// ════════════════════════════════════════════════════════════════════════════
// ÉTAPE 2 — syncToLeadX()
// Notifie LeadX des changements d'état d'un membre LN (sortant)
// Fire-and-forget : 3 tentatives (1s→2s→4s) sur 5xx / erreur réseau
// Ne bloque JAMAIS la route qui l'appelle
//
// event_type  : 'member.upgraded' | 'member.suspended' | 'member.kyc_update' | 'member.rank_update' | 'member.reactivated'
// payload     : objet libre envoyé tel quel à LeadX
//
// USAGE dans admin.ts :
//   import { syncToLeadX } from './leadx.js'
//   syncToLeadX(c.env, 'member.upgraded', { leader_member_id: id, email, package_level: newPkg }).catch(() => {})
// ════════════════════════════════════════════════════════════════════════════

export async function syncToLeadX(
  env: any,
  event_type: 'member.upgraded' | 'member.suspended' | 'member.kyc_update' | 'member.rank_update' | 'member.reactivated',
  payload: Record<string, any>
): Promise<void> {
  const secret = env.LEADX_WEBHOOK_SECRET as string | undefined

  // URL outbound : system_config en priorité, env var en fallback
  let leadxUrl = env.LEADX_API_URL as string | undefined
  try {
    const db = env.DB as D1Database
    const cfgRow = await db.prepare(
      `SELECT value FROM system_config WHERE key = 'leadx_api_url' LIMIT 1`
    ).first() as any
    if (cfgRow?.value && cfgRow.value.trim() !== '') {
      leadxUrl = cfgRow.value.trim()
    }
  } catch {
    // DB non disponible — fallback sur env var
  }

  if (!leadxUrl || leadxUrl.includes('placeholder') || !secret) {
    console.warn(`[syncToLeadX] LEADX_API_URL ou LEADX_WEBHOOK_SECRET non configuré — sync ignorée (event=${event_type})`)
    return
  }

  const body = JSON.stringify({
    event:  event_type,
    secret,
    ...payload,
    sent_at: new Date().toISOString()
  })

  const delays = [1000, 2000, 4000]
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(leadxUrl, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      })
      if (res.ok) {
        console.log(`[syncToLeadX] ✅ OK — event=${event_type} member=${payload.leader_member_id || payload.email}`)
        return
      }
      // 4xx → erreur côté LeadX, pas de retry
      if (res.status >= 400 && res.status < 500) {
        const txt = await res.text().catch(() => '')
        console.error(`[syncToLeadX] ❌ Erreur définitive ${res.status} — event=${event_type} — ${txt}`)
        return
      }
      // 5xx → retry
      console.warn(`[syncToLeadX] ⚠️ Tentative ${attempt + 1}/3 — HTTP ${res.status} — event=${event_type}`)
    } catch (err: any) {
      console.warn(`[syncToLeadX] ⚠️ Tentative ${attempt + 1}/3 — Erreur réseau: ${err?.message} — event=${event_type}`)
    }
    if (attempt < 2) await new Promise(r => setTimeout(r, delays[attempt]))
  }
  console.error(`[syncToLeadX] ❌ Échec après 3 tentatives — event=${event_type} member=${payload.leader_member_id || payload.email}`)
}
