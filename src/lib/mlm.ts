// ============================================================
// LEADER — Logique métier MLM complète
// CDC v6.0 — Plan de compensation intégral
// Corrections bugs audit : B1 B2 B3 B4 B5 B6 B7
// ============================================================

import type { Bindings, RankName } from '../types/index.js'
import { nextLicenseExpiry } from './license-entitlement.js'
import { generateId } from './auth.js'
import { sendEmail } from './mailer.js'
import { ensureWbcCoverageUpgrade, ensureWbcHistoricalCoverageUpgrade, ensureWbcLeaderCoverage, expiresAfter36Months, getActiveWbcLeaderCoverage, getWbcUpgradeCoverageAnchor, hasDirectWbcDreamilesAward, isWbc, prepareWbcCoverageUpgrade, prepareWbcHistoricalCoverageUpgrade, prepareWbcLeaderCoverage } from './wbc.js'
import { readDreamilesControl } from './dreamiles.js'
import { creditNewMemberDreamiles, processDueWbcDreamiles } from './dreamiles-acquisition.js'
import { creditSynexDreamiles, SYNEX_DM } from './synex-dreamiles.js'
import { validateUpgradeIntegrity } from './package-upgrade.js'

// ── LUXIA OUTBOX ─────────────────────────────────────────────
// Migration 0109 enqueues every newly inserted local Dreamiles ledger entry
// transactionally. The worker only delivers rows already persisted there: it
// never scans historic credits or sends an inbound Luxia webhook back to Luxia.
export async function processLuxiaOutbox(env: any, limit = 5): Promise<{ confirmed: number; reviewed: number; retried: number }> {
  const db = env.DB as D1Database
  const result = { confirmed: 0, reviewed: 0, retried: 0 }
  const config = await db.prepare(`SELECT value FROM system_config WHERE key='luxia_sync_delivery_enabled'`).first() as any
  if (config?.value !== '1') return result // Safe-by-default: record only, no outbound POST.
  if ((await readDreamilesControl(db)).phase !== 'legacy') return result
  const rows = await db.prepare(`SELECT id FROM luxia_sync_outbox
    WHERE retired_at IS NULL AND ((status IN ('pending','retry') AND next_attempt_at<=datetime('now'))
       OR (status='processing' AND locked_until<datetime('now')))
    ORDER BY created_at LIMIT ?`).bind(Math.max(1, Math.min(limit, 10))).all() as any
  for (const item of rows.results || []) {
    const row = await db.prepare(`UPDATE luxia_sync_outbox SET status='processing', attempts=attempts+1,
      locked_until=datetime('now','+2 minutes'), updated_at=datetime('now')
      WHERE id=? AND retired_at IS NULL
      AND (SELECT phase FROM dreamiles_control WHERE id=1)='legacy'
      AND ((status IN ('pending','retry') AND next_attempt_at<=datetime('now'))
      OR (status='processing' AND locked_until<datetime('now'))) RETURNING *`).bind(item.id).first() as any
    if (!row) continue // claimed by another worker
    // A pause may have arrived after the claim. Keep the lease visible for
    // explicit reconciliation; never send it or quietly pretend it completed.
    if ((await readDreamilesControl(db)).phase !== 'legacy') break
    const delivery = await db.prepare("SELECT value FROM system_config WHERE key='luxia_sync_delivery_enabled'").first<any>()
    if (delivery?.value !== '1') break
    let status = 'retry', code = 'NETWORK_ERROR', http: number | null = null
    if (!env.LUXIA_API_URL || !env.LEADER_NETWORK_SECRET) {
      status = 'needs_review'; code = 'NOT_CONFIGURED'
    } else {
      try {
        const res = await fetch(env.LUXIA_API_URL, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: row.email, dreamiles: row.dreamiles, action: row.action,
            description: row.description, idempotency_key: row.idempotency_key, secret: env.LEADER_NETWORK_SECRET }),
          signal: AbortSignal.timeout(8000)
        })
        http = res.status
        // A 2xx without an application-level acknowledgement is NOT delivery.
        if (res.ok) {
          const ack = await res.json().catch(() => null) as any
          if (ack?.success === true && (ack?.already_processed === true || typeof ack?.transaction_id === 'string')) {
            status = 'confirmed'; code = 'ACKNOWLEDGED'
          } else { status = 'needs_review'; code = 'UNEXPECTED_RESPONSE' }
        } else if (res.status === 429 || res.status >= 500) {
          code = `HTTP_${res.status}`
        } else { status = 'needs_review'; code = `HTTP_${res.status}` }
      } catch { code = 'NETWORK_ERROR' }
    }
    if (status === 'retry' && row.attempts >= 10) { status = 'needs_review'; code = 'MAX_RETRIES' }
    const delay = Math.min(3600, 30 * 2 ** Math.min(row.attempts - 1, 7))
    await db.prepare(`UPDATE luxia_sync_outbox SET status=?, last_error_code=?, last_http_status=?,
      next_attempt_at=datetime('now', '+' || ? || ' seconds'), locked_until=NULL,
      confirmed_at=CASE WHEN ?='confirmed' THEN datetime('now') ELSE confirmed_at END,
      updated_at=datetime('now') WHERE id=? AND status='processing' AND attempts=?`)
      .bind(status, code, http, delay, status, row.id, row.attempts).run()
    if (status === 'confirmed') result.confirmed++
    else if (status === 'needs_review') result.reviewed++
    else result.retried++
  }
  return result
}

// Legacy call sites may opportunistically dispatch; the durable trigger already
// created the outbox row. No caller may perform a direct POST outside the outbox.
export async function syncToLuxia(env: any, _email: string, _dreamiles: number,
  _action: 'credit' | 'debit' | 'expiry' | 'adjust', _description: string,
  _idempotency_key?: string): Promise<void> {
  if (env?.DB) await processLuxiaOutbox(env, 1)
}

// ── CONSTANTES ────────────────────────────────────────────────

export const RANK_ORDER: RankName[] = [
  'none', 'Administrator', 'Manager', 'Captain', 'Leader',
  'Mentor', 'Superviseur', 'Executive', 'President', 'Director', 'Boss', 'Visionary'
]

export function getRankIndex(rank: string): number {
  return RANK_ORDER.indexOf(rank as RankName)
}

/**
 * Plan financier d'une promotion dans une même période. Ne jamais effacer une
 * écriture déjà libérée pour remplacer une prime : le complément a son propre
 * identifiant de commission et son propre échéancier.
 * Cette fonction pure n'effectue AUCUN crédit ; l'attribution instantanée ne
 * doit être branchée qu'après la mise en place d'un registre transactionnel.
 */
export function planLeadershipTopUp(targetAmount: number, creditedAmount: number, releasedAmount: number): { delta: number; requiresReview: boolean } {
  const cents = [targetAmount, creditedAmount, releasedAmount].map(amount => {
    if (!Number.isFinite(amount) || amount < 0) throw new Error('Montant Leadership invalide')
    return Math.round(amount * 100)
  })
  const [target, credited, released] = cents
  if (released > credited) throw new Error('Leadership : montants déjà libérés supérieurs aux montants attribués')
  if (target < credited) return { delta: 0, requiresReview: true }
  return { delta: (target - credited) / 100, requiresReview: false }
}

/** The sponsor receives only the difference when a direct's monetary
 * Leadership commission increases in the same month. No wallet mutation here.
 */
export function planRayonnementTopUp(sourceTotal: number, percentage: number, alreadyAwarded: number, capRemaining: number): number {
  if ([sourceTotal, percentage, alreadyAwarded, capRemaining].some(value => !Number.isFinite(value) || value < 0))
    throw new Error('Montant Rayonnement invalide')
  const targetCents = Math.round(sourceTotal * percentage)
  const priorCents = Math.round(alreadyAwarded * 100)
  const roomCents = Math.round(capRemaining * 100)
  return Math.max(0, Math.min(targetCents - priorCents, roomCents)) / 100
}

// Noms lisibles des types de commission
export const COMMISSION_TYPES: Record<string, string> = {
  prime_leadership:            'Prime de Leadership',
  bonus_influence:             'Bonus d\'Influence',
  bonus_rayonnement:           'Bonus de Rayonnement',
  valorisation_recommandation: 'Valorisation Recommandation',
  fast_start:                  'Fast Start Bonus',
  credit_croissance:           'Crédit de Croissance',
  reserve_strategique:         'Réserve Stratégique',
}

// ── FUSEAU HORAIRE ILE MAURICE (UTC+4) ───────────────────────
// Toute la logique de paiement journalier utilise l'heure de Maurice.
// Maurice = UTC+4 (pas de changement d'heure, toute l'année)
const MAURITIUS_OFFSET_HOURS = 4

/**
 * Retourne la date du jour à Maurice au format 'YYYY-MM-DD'.
 * Exemple : si UTC = 2026-05-08T22:30, Maurice = 2026-05-09 → retourne '2026-05-09'
 */
export function getMauritiusDateStr(): string {
  const nowUTC = new Date()
  // Décaler de +4h pour obtenir l'heure de Maurice
  const mauritiusMs = nowUTC.getTime() + MAURITIUS_OFFSET_HOURS * 60 * 60 * 1000
  const mauritiusDate = new Date(mauritiusMs)
  return mauritiusDate.toISOString().substring(0, 10)
}

/**
 * Retourne un objet Date correspondant à minuit heure de Maurice (00:00 MUT)
 * exprimé en UTC (= UTC-4 = 20:00 la veille UTC).
 * Utilisé pour les comparaisons de durée.
 */
export function getMauritiusMidnightUTC(): Date {
  const dateStr = getMauritiusDateStr()           // 'YYYY-MM-DD' à Maurice
  // minuit Maurice = 20h00 UTC la veille
  const midnightUTC = new Date(dateStr + 'T00:00:00+04:00')
  return midnightUTC
}

// ── CALCUL RANG ───────────────────────────────────────────────

/**
 * Calcule le rang d'un membre selon :
 * - Licence active obligatoire
 * - Package actif (type Production ou Pinnacle)
 * - BV minimum de la jambe faible (min des deux jambes)
 * - Nombre de directs qualifiés UNIQUES avec le bon package
 * Statut Partenaire (licence seule) → plafonné à Manager
 */
/** Un direct ne qualifie un titre que par un package validé coché pour ce rang. */
export async function getQualifiedDirectIdsByRank(db: D1Database, sponsorId: string): Promise<Map<string, Set<string>>> {
  const rows = await db.prepare(`SELECT DISTINCT ep.rank_name, m.id AS member_id
    FROM rank_eligible_packages ep
    JOIN package_orders po ON po.package_id=ep.package_id AND po.status='validated'
    JOIN members m ON m.id=po.member_id
    WHERE m.sponsor_id=? AND m.member_status IN ('Partenaire','AMI','Membre','Client')`)
    .bind(sponsorId).all()
  const qualified = new Map<string, Set<string>>()
  for (const row of rows.results as any[]) {
    if (!qualified.has(row.rank_name)) qualified.set(row.rank_name, new Set())
    qualified.get(row.rank_name)!.add(row.member_id)
  }
  return qualified
}

export async function calculateMemberRank(
  db: D1Database,
  memberId: string
): Promise<RankName> {
  const member = await db.prepare(
    `SELECT * FROM members WHERE id = ?`
  ).bind(memberId).first() as any
  if (!member) return 'none'

  // Sans licence → aucun rang
  if (!member.license_active) return 'none'

  // Vérifier le statut membre (Client/Membre = pas de rang)
  if (member.member_status === 'Membre' || member.member_status === 'Client') return 'none'

  // ── OVERRIDE RANG : si un rang override est défini, on le retourne directement ──
  // L'override est permanent jusqu'à suppression manuelle par l'admin.
  // Le vrai rang calculé continue d'exister en background mais n'est pas utilisé.
  const overrideRow = await db.prepare(
    `SELECT rank_override, bv_left_monthly_bonus, bv_right_monthly_bonus,
            bv_left_total_bonus, bv_right_total_bonus
     FROM member_overrides WHERE member_id = ?`
  ).bind(memberId).first() as any
  if (overrideRow?.rank_override) {
    return overrideRow.rank_override as RankName
  }

  // Lire le mode BV global (total à vie vs mensuel) depuis la config
  // CDC : par défaut les rangs sont basés sur le BV TOTAL à vie (irréversible)
  const globalCfg = await db.prepare(
    `SELECT value FROM compensation_config WHERE key = 'bv_rank_global_use_total'`
  ).first() as any
  const globalUseTotal = !globalCfg || globalCfg.value !== 'false'

  // Récupérer les rangs dans l'ordre décroissant
  const ranks = await db.prepare(
    `SELECT * FROM rank_config ORDER BY rank_order DESC`
  ).all()

  // Liste vide = aucun package qualifiant ; ni prix ni package supérieur implicite.
  const qualifiedDirectsByRank = await getQualifiedDirectIdsByRank(db, memberId)

  // Partenaire (licence seule) → plafonné à Manager (rang 2)
  const isPartenaire = member.member_status === 'Partenaire'

  for (const rank of ranks.results as any[]) {
    // Partenaire plafonné à Manager
    if (isPartenaire && rank.rank_order > 2) continue

    // Le titre est exclusivement fondé sur les BV à vie. Les réglages BV
    // mensuels ne peuvent jamais convertir un titre en rang mensuel.
    const useTotal = true

    // ── BV OVERRIDE : additionner les bonus admin aux vrais BV ──
    // overrideRow déjà chargé plus haut (rank_override = null ici, sinon on serait déjà sorti)
    const bvBonus = overrideRow ? {
      leftMonthly:  overrideRow.bv_left_monthly_bonus  || 0,
      rightMonthly: overrideRow.bv_right_monthly_bonus || 0,
      leftTotal:    overrideRow.bv_left_total_bonus    || 0,
      rightTotal:   overrideRow.bv_right_total_bonus   || 0,
    } : { leftMonthly: 0, rightMonthly: 0, leftTotal: 0, rightTotal: 0 }

    const leftBV  = useTotal
      ? ((member.left_bv_total   || 0) + bvBonus.leftTotal)
      : ((member.left_bv_monthly || 0) + bvBonus.leftMonthly)
    const rightBV = useTotal
      ? ((member.right_bv_total  || 0) + bvBonus.rightTotal)
      : ((member.right_bv_monthly || 0) + bvBonus.rightMonthly)
    const minLeg  = Math.min(leftBV, rightBV)

    if (minLeg < rank.min_bv_leg) continue

    const qualifiedDirectsCount = qualifiedDirectsByRank.get(rank.rank_name)?.size || 0

    if (qualifiedDirectsCount < rank.min_directs) continue

    return rank.rank_name as RankName
  }

  return 'none'
}

// ── PROPAGATION BV ────────────────────────────────────────────

/** A purchase and each paid renewal have separate immutable event keys. */
export async function createBVEvent(
  db: D1Database, eventId: string, memberId: string, orderId: string,
  bvAmount: number, period: string, renewalId?: string
): Promise<void> {
  if (!Number.isFinite(bvAmount) || bvAmount <= 0 || !/^\d{4}-\d{2}$/.test(period)) return
  await db.prepare(`INSERT OR IGNORE INTO bv_events
    (id,member_id,package_order_id,renewal_id,bv_amount,period)
    VALUES (?,?,?,?,?,?)`).bind(eventId,memberId,orderId,renewalId || null,bvAmount,period).run()
  const existing = await db.prepare(`SELECT member_id,package_order_id,bv_amount,period,renewal_id,status
    FROM bv_events WHERE id=?`).bind(eventId).first() as any
  if (!existing || existing.member_id !== memberId || existing.package_order_id !== orderId ||
      Number(existing.bv_amount) !== bvAmount || existing.period !== period ||
      existing.renewal_id !== (renewalId || null)) {
    throw new Error('Conflit de données pour événement BV ' + eventId)
  }
  if (existing.status === 'cancelled') throw new Error('Événement BV annulé ' + eventId)
}

/** Resume per ancestor. The attribution INSERT trigger atomically credits counters and log. */
export async function processBVEvent(db: D1Database, eventId: string): Promise<boolean> {
  const event = await db.prepare(`SELECT * FROM bv_events WHERE id=?`).bind(eventId).first() as any
  if (!event || event.status !== 'pending') return false
  const chain = await db.prepare(`WITH RECURSIVE chain(id,binary_parent_id,binary_position,unique_id,license_active,depth) AS (
    SELECT id,binary_parent_id,binary_position,unique_id,license_active,0 FROM members WHERE id=?
    UNION ALL
    SELECT m.id,m.binary_parent_id,m.binary_position,m.unique_id,m.license_active,c.depth+1
    FROM members m JOIN chain c ON m.id=c.binary_parent_id WHERE c.depth<100
  ) SELECT * FROM chain ORDER BY depth`).bind(event.member_id).all()
  const nodes = chain.results as any[]
  if (!nodes.length || (nodes[0].binary_parent_id && nodes.length >= 101))
    throw new Error('Chaîne binaire introuvable ou trop profonde')
  if (!nodes[0].binary_parent_id) return false // holding tank: keep pending
  for (let i=1; i<nodes.length; i++) {
    const child = nodes[i-1], parent = nodes[i]
    if (child.binary_position !== 'L' && child.binary_position !== 'R')
      throw new Error('Position binaire manquante sur le chemin de ' + eventId)
    if (parent.unique_id !== 'ROOT' && !parent.license_active) continue
    // A D1 transaction triggers all-or-nothing credit and its deterministic log.
    await db.prepare(`INSERT OR IGNORE INTO bv_attributions
      (event_id,ancestor_id,side,bv_amount,period) VALUES (?,?,?,?,?)`
    ).bind(event.id,parent.id,child.binary_position,event.bv_amount,event.period).run()
    const saved = await db.prepare(`SELECT side,bv_amount,period FROM bv_attributions
      WHERE event_id=? AND ancestor_id=? AND reversed_at IS NULL`
    ).bind(event.id,parent.id).first() as any
    if (!saved || saved.side !== child.binary_position || Number(saved.bv_amount) !== Number(event.bv_amount) || saved.period !== event.period)
      throw new Error('Attribution BV divergente ou déjà annulée')
    if (parent.unique_id === 'ROOT') break
  }
  await db.batch([
    db.prepare(`UPDATE bv_events SET status='completed',completed_at=datetime('now') WHERE id=? AND status='pending'`).bind(eventId),
    ...(event.renewal_id ? [] : [db.prepare(`UPDATE package_orders SET bv_propagated=1,updated_at=datetime('now') WHERE id=?`).bind(event.package_order_id)]),
  ])
  return true
}

export async function reverseBVEvent(db: D1Database, eventId: string): Promise<void> {
  const event = await db.prepare(`SELECT status FROM bv_events WHERE id=?`).bind(eventId).first() as any
  if (!event || event.status === 'cancelled') return
  // Stop pending retries before reversing already credited ancestors.
  await db.prepare(`UPDATE bv_events SET status='cancelled' WHERE id=? AND status!='cancelled'`).bind(eventId).run()
  const rows = await db.prepare(`SELECT ancestor_id FROM bv_attributions WHERE event_id=? AND reversed_at IS NULL`).bind(eventId).all()
  for (const row of rows.results as any[]) {
    await db.prepare(`UPDATE bv_attributions SET reversed_at=datetime('now')
      WHERE event_id=? AND ancestor_id=? AND reversed_at IS NULL`).bind(eventId,row.ancestor_id).run()
  }
}

export async function processPendingBVEvents(db: D1Database): Promise<{processed:number;errors:number}> {
  const rows = await db.prepare(`SELECT id FROM bv_events WHERE status='pending' ORDER BY created_at LIMIT 50`).all()
  let processed=0, errors=0
  for (const row of rows.results as any[]) {
    try { if (await processBVEvent(db,row.id)) processed++ }
    catch (err: any) { errors++; console.error('[BV event]',row.id,err?.message) }
  }
  return {processed,errors}
}

// ── LEGACY PROPAGATION (historical queues only) ────────────────

/**
 * Propage les BV vers le haut dans l'arbre binaire.
 *
 * RÈGLES CDC :
 * - Le membre acheteur NE reçoit PAS de BV sur son propre achat.
 * - Seuls les ANCÊTRES reçoivent le BV, niveau par niveau.
 * - Un ancêtre sans licence active = BV perdu pour lui seul, la remontée CONTINUE.
 * - Si binary_position est NULL pour un nœud → ancêtre ignoré, remontée continue.
 * - Holding Tank : seul l'acheteur peut être en HT (vérifié avant l'appel).
 *   Les ancêtres intermédiaires ne peuvent pas être en HT (ils sont dans l'arbre).
 * - ROOT reçoit toujours le BV (stats globales), sans BVLog.
 * - Après propagation complète : bv_propagated = 1 sur la commande.
 * - Source de vérité : Package.bv_value — jamais recalculé.
 * - Max 100 niveaux de profondeur (sécurité boucle infinie).
 */
export async function propagateBV(
  db: D1Database,
  memberId: string,
  bvAmount: number,
  period: string,
  sourceOrderId?: string
): Promise<void> {
  if (!bvAmount || bvAmount <= 0) {
    console.error(`BV_003 — Valeur BV nulle ou manquante pour membre ${memberId}`)
    return
  }

  // ── ÉTAPE 1 : charger toute la chaîne d'ancêtres en UNE seule requête CTE ──
  // Remplace la boucle while avec 2 requêtes par itération (O(2N) → O(1)).
  // Limite à 100 niveaux (arbre impossiblement profond = bug de données).
  const ancestorRows = await db.prepare(`
    WITH RECURSIVE ancestors(id, binary_parent_id, binary_position, unique_id, license_active, depth) AS (
      -- Point de départ : le membre acheteur lui-même
      SELECT id, binary_parent_id, binary_position, unique_id, license_active, 0
      FROM members WHERE id = ?
      UNION ALL
      -- Remonter vers la racine
      SELECT m.id, m.binary_parent_id, m.binary_position, m.unique_id, m.license_active, a.depth + 1
      FROM members m
      INNER JOIN ancestors a ON m.id = a.binary_parent_id
      WHERE a.depth < 100
    )
    -- On exclut le membre acheteur lui-même (depth=0), on garde ses ancêtres
    SELECT id, binary_parent_id, binary_position, unique_id, license_active, depth
    FROM ancestors
    WHERE depth > 0
    ORDER BY depth ASC
  `).bind(memberId).all()

  const ancestors = ancestorRows.results as any[]
  if (ancestors.length === 0) {
    // Aucun ancêtre — marquer quand même l'order et sortir
    if (sourceOrderId) {
      await db.prepare(
        `UPDATE package_orders SET bv_propagated = 1, updated_at = datetime('now') WHERE id = ? AND bv_propagated = 0`
      ).bind(sourceOrderId).run()
    }
    return
  }

  // ── ÉTAPE 2 : construire les lots d'écritures en mémoire ──────────────────
  // On construit la liste des ancêtres à mettre à jour AVANT d'écrire.
  // Chaque ancêtre "reçoit" via la position de son ENFANT dans la chaîne.
  //
  // Schéma de lecture :
  //   ancestors[0] = parent direct du membre acheteur
  //   ancestors[0].binary_position = position du membre acheteur chez son parent
  //     → "L" : le parent reçoit en left_bv
  //     → "R" : le parent reçoit en right_bv
  //
  // Pour retrouver la position de chaque ancêtre chez son propre parent,
  // on lit binary_position de l'ancêtre courant (= sa position chez son parent).

  // Construire une map id → ancêtre pour lookup rapide
  const ancestorMap = new Map<string, any>()
  for (const a of ancestors) ancestorMap.set(a.id, a)

  // Reconstruire la chaîne parent → position de l'enfant
  // ancestors[i].binary_position = position de l'ancêtre[i] chez ancêtre[i+1]
  // Donc pour mettre à jour l'ancêtre[i+1], on utilise binary_position de [i]

  // Construire la liste des mises à jour :
  // Pour chaque ancêtre (= parent d'un nœud dans la chaîne),
  // la position vient de l'enfant (le nœud en dessous dans la chaîne).
  //
  // La chaîne est : memberId → ancestors[0] → ancestors[1] → ... → ROOT
  // ancestors[0] est le parent du membre, sa position est stockée sur le MEMBRE lui-même.
  // Donc on récupère la position du membre acheteur séparément.

  // Récupérer la position du membre acheteur (pour mettre à jour ancestors[0])
  const buyerRow = await db.prepare(
    `SELECT binary_position FROM members WHERE id = ?`
  ).bind(memberId).first() as any
  const buyerPosition = buyerRow?.binary_position as 'L' | 'R' | null

  // Construire la chaîne de (parentId, positionDeLEnfant) pour chaque ancêtre à mettre à jour
  type AncestorUpdate = {
    id: string
    unique_id: string
    license_active: number
    position: 'L' | 'R'  // position de l'enfant chez ce parent → détermine left ou right_bv
  }

  const updates: AncestorUpdate[] = []

  for (let i = 0; i < ancestors.length; i++) {
    const anc = ancestors[i]
    // La position de l'enfant chez cet ancêtre :
    //   - Pour ancestors[0] : c'est la position du membre acheteur (buyerPosition)
    //   - Pour ancestors[i>0] : c'est la position de ancestors[i-1] chez ancestors[i]
    //     = ancestors[i-1].binary_position
    const childPosition: 'L' | 'R' | null = i === 0
      ? buyerPosition
      : (ancestors[i - 1].binary_position as 'L' | 'R' | null)

    if (!childPosition) continue  // lien incohérent → skip cet ancêtre, continuer (CDC §8)

    updates.push({
      id:             anc.id,
      unique_id:      anc.unique_id,
      license_active: anc.license_active,
      position:       childPosition,
    })

    // ROOT = fin de chaîne (traité ci-dessous, pas de BVLog)
    if (anc.unique_id === 'ROOT') break
  }

  // ── ÉTAPE 3 : écriture batch via D1 batch() ───────────────────────────────
  // D1 batch() envoie toutes les requêtes en un seul round-trip réseau.
  // Diviser en chunks de 50 pour respecter la limite D1 (100 statements/batch).
  const BATCH_SIZE = 50

  const statements: D1PreparedStatement[] = []

  for (const upd of updates) {
    if (upd.unique_id === 'ROOT') {
      // ROOT reçoit toujours, sans condition de licence, sans BVLog
      if (upd.position === 'L') {
        statements.push(db.prepare(
          `UPDATE members SET left_bv_monthly  = left_bv_monthly  + ?, left_bv_total   = left_bv_total   + ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(bvAmount, bvAmount, upd.id))
      } else {
        statements.push(db.prepare(
          `UPDATE members SET right_bv_monthly = right_bv_monthly + ?, right_bv_total  = right_bv_total  + ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(bvAmount, bvAmount, upd.id))
      }
    } else if (upd.license_active) {
      // Ancêtre actif → UPDATE BV + INSERT bv_log + INSERT rank_queue
      if (upd.position === 'L') {
        statements.push(db.prepare(
          `UPDATE members SET left_bv_monthly  = left_bv_monthly  + ?, left_bv_total   = left_bv_total   + ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(bvAmount, bvAmount, upd.id))
      } else {
        statements.push(db.prepare(
          `UPDATE members SET right_bv_monthly = right_bv_monthly + ?, right_bv_total  = right_bv_total  + ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(bvAmount, bvAmount, upd.id))
      }
      statements.push(db.prepare(
        `INSERT INTO bv_logs (id, member_id, source_member_id, bv_amount, bv_type, package_order_id, propagated, period)
         VALUES (?, ?, ?, ?, 'propagated', ?, 1, ?)`
      ).bind(generateId(), upd.id, memberId, bvAmount, sourceOrderId || null, period))

      statements.push(db.prepare(
        `INSERT OR IGNORE INTO rank_queue (id, member_id, trigger_event, status)
         VALUES (?, ?, 'bv_propagation', 'pending')`
      ).bind(generateId(), upd.id))
    }
    // Licence inactive → BV perdu pour cet ancêtre, on continue (CDC §8) — aucune écriture
  }

  // Marquer l'order comme propagé
  if (sourceOrderId) {
    statements.push(db.prepare(
      `UPDATE package_orders SET bv_propagated = 1, updated_at = datetime('now') WHERE id = ? AND bv_propagated = 0`
    ).bind(sourceOrderId))
  }

  // Exécuter en chunks de BATCH_SIZE
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    const chunk = statements.slice(i, i + BATCH_SIZE)
    await db.batch(chunk)
  }
}

/**
 * Enqueue une propagation BV (async via BVQueue)
 */
export async function queueBVPropagation(
  db: D1Database,
  memberId: string,
  packageOrderId: string,
  bvAmount: number,
  period: string
): Promise<void> {
  await db.prepare(
    `INSERT INTO bv_queue (id, member_id, package_order_id, bv_amount, period, status)
     VALUES (?, ?, ?, ?, ?, 'pending')`
  ).bind(generateId(), memberId, packageOrderId, bvAmount, period).run()
}

/**
 * Traite la BVQueue — appelé toutes les 5 minutes
 * Max 10 items par cycle, séquentiel pour éviter conflits
 */
export async function processBVQueue(db: D1Database): Promise<{ processed: number; errors: number }> {
  const items = await db.prepare(
    `SELECT * FROM bv_queue WHERE status = 'pending' AND attempts < 3 ORDER BY created_at ASC LIMIT 10`
  ).all()

  let processed = 0
  let errors = 0

  for (const item of items.results as any[]) {
    await db.prepare(
      `UPDATE bv_queue SET status = 'processing', attempts = attempts + 1 WHERE id = ?`
    ).bind(item.id).run()

    try {
      const member = await db.prepare(
        `SELECT in_holding_tank, binary_parent_id FROM members WHERE id = ?`
      ).bind(item.member_id).first() as any

      if (!member || member.in_holding_tank || !member.binary_parent_id) {
        // BV_001 — Remettre en pending si encore en Holding Tank
        await db.prepare(
          `UPDATE bv_queue SET status = 'pending', attempts = MAX(0, attempts - 1), last_error = 'BV_001: Membre en Holding Tank' WHERE id = ?`
        ).bind(item.id).run()
        continue
      }

      // Idempotence — vérifier si déjà propagé via bv_propagated sur la commande
      // C'est la source de vérité la plus fiable (CDC §1 — idempotence)
      if (item.package_order_id) {
        const order = await db.prepare(
          `SELECT bv_propagated FROM package_orders WHERE id = ?`
        ).bind(item.package_order_id).first() as any

        if (order?.bv_propagated) {
          await db.prepare(
            `UPDATE bv_queue SET status = 'completed', processed_at = datetime('now') WHERE id = ?`
          ).bind(item.id).run()
          continue
        }
      }

      await propagateBV(db, item.member_id, item.bv_amount, item.period, item.package_order_id)

      await db.prepare(
        `UPDATE bv_queue SET status = 'completed', processed_at = datetime('now') WHERE id = ?`
      ).bind(item.id).run()
      processed++
    } catch (err: any) {
      await db.prepare(
        `UPDATE bv_queue SET status = 'failed', last_error = ? WHERE id = ?`
      ).bind(err.message || 'Unknown error', item.id).run()
      errors++
    }
  }

  const events = await processPendingBVEvents(db)
  return { processed: processed + events.processed, errors: errors + events.errors }
}

// The financial launch is explicit: no configuration means no new award.
// ISO UTC timestamps match members.created_at (SQLite datetime('now')).
async function leadershipLaunchAt(db: D1Database): Promise<string | null> {
  const row = await db.prepare(`SELECT value FROM system_config
    WHERE key='leadership_prospective_started_at'`).first() as any
  const value = row?.value
  return typeof value === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)
    && Date.now() >= Date.parse(value.replace(' ','T')+'Z') ? value : null
}

async function isProspectiveMember(db: D1Database, memberId: string, startedAt: string | null): Promise<boolean> {
  if (!startedAt) return false
  return !!(await db.prepare(`SELECT 1 FROM members WHERE id=?
    AND datetime(created_at)>=datetime(?) LIMIT 1`).bind(memberId,startedAt).first())
}

// Existing partially processed awards must be verified, never replayed.
// Only the simple Administrator/Manager core without CC/RS is automatically
// recoverable. Any ambiguous finance or bonus trail remains for human review.
export async function recoverVerifiedImmediateAwards(db: D1Database, memberId: string, period: string): Promise<void> {
  if (!await isProspectiveMember(db,memberId,await leadershipLaunchAt(db))) return
  const claims = await db.prepare(`SELECT * FROM leadership_immediate_awards
    WHERE member_id=? AND period=? AND status='processing' ORDER BY created_at`)
    .bind(memberId,period).all()
  for (const claim of claims.results as any[]) {
    if (!['Administrator','Manager'].includes(claim.rank_name) || !claim.commission_id)
      throw new Error('Prime interrompue : rapprochement financier manuel requis')
    const proof = await db.prepare(`SELECT
      (SELECT COUNT(*) FROM commissions WHERE id=? AND member_id=? AND period=?
        AND type='prime_leadership' AND amount=? AND status IN ('pending','approved')) AS commissions,
      (SELECT COUNT(*) FROM pending_wallet_entries WHERE commission_id=? AND member_id=?
        AND period=? AND total_amount=? AND days_paid=0
        AND status='pending_release') AS schedules,
      (SELECT COUNT(*) FROM wallet_transactions WHERE member_id=? AND wallet_type='pending'
        AND transaction_type='prime_leadership' AND amount=?
        AND created_at>=?||'-01' AND created_at<DATE(?||'-01','+1 month')
        AND (reference_id=? OR reference_id IS NULL)) AS movements,
      (SELECT COUNT(*) FROM monthly_validations WHERE member_id=? AND period=?
        AND leadership_prime=?) AS validations,
      (SELECT COUNT(*) FROM commissions WHERE source_member_id=? AND period=?
        AND type IN ('bonus_influence','bonus_rayonnement')) AS bonuses`)
      .bind(claim.commission_id,memberId,period,claim.target_amount,
        claim.commission_id,memberId,period,claim.target_amount,
        memberId,claim.delta_amount,period,period,claim.commission_id,
        memberId,period,claim.target_amount,memberId,period).first() as any
    if (proof?.commissions!==1 || proof?.schedules!==1 || proof?.movements!==1 ||
        proof?.validations!==1 || proof?.bonuses!==0)
      throw new Error('Prime interrompue : écritures ambiguës, examen humain requis')
    await db.prepare(`UPDATE leadership_immediate_awards SET status='completed',
      updated_at=datetime('now') WHERE member_id=? AND period=? AND rank_name=?
      AND status='processing'`).bind(memberId,period,claim.rank_name).run()
    await reconcileAwardBonuses(db,memberId,period)
  }
}

// ── PROCESSOR RANG ────────────────────────────────────────────

/**
 * W2 — Traite la rank_queue : recalcule les rangs en attente
 * Appelé après chaque cycle BV
 */
export async function processRankQueue(db: D1Database, targetMemberId?: string): Promise<{ processed: number; failed: number }> {
  // A stale lease is never retried forever. The table only permits
  // pending/processing/completed: pending + attempts>=5 is our review state.
  if (!targetMemberId) await db.prepare(`UPDATE rank_queue SET status='pending',
    last_error=COALESCE(last_error,'Traitement interrompu 5 fois : examen humain requis')
    WHERE status='processing' AND attempts>=5
      AND COALESCE(processed_at,created_at)<datetime('now','-10 minutes')`).run()

  // Each pass serves up to two fresh members before one expired lease.
  // Repeatedly interrupted members cannot starve new qualifications.
  const fresh = await db.prepare(`SELECT member_id FROM rank_queue
    WHERE status='pending' AND attempts<5 AND (? IS NULL OR member_id=?)
    GROUP BY member_id ORDER BY MIN(created_at) ASC LIMIT ?`)
    .bind(targetMemberId || null,targetMemberId || null,targetMemberId ? 1 : 2).all()
  const stale = targetMemberId && fresh.results.length ? { results: [] } :
    await db.prepare(`SELECT q.member_id FROM rank_queue q
      WHERE q.status='processing' AND q.attempts<5
        AND COALESCE(q.processed_at,q.created_at)<datetime('now','-10 minutes')
        AND (? IS NULL OR q.member_id=?)
        AND NOT EXISTS (SELECT 1 FROM rank_queue p WHERE p.member_id=q.member_id
          AND p.status='pending' AND p.attempts<5)
      GROUP BY q.member_id ORDER BY MIN(q.created_at) ASC LIMIT 1`)
      .bind(targetMemberId || null,targetMemberId || null).all()
  const items = [...fresh.results, ...stale.results] as any[]

  let processed = 0
  let failed = 0

  for (const item of items) {
    // Marquer en traitement
    const leased = await db.prepare(
      `UPDATE rank_queue SET status='processing', attempts=attempts+1,
         processed_at=datetime('now') WHERE member_id=?
         AND attempts<5 AND ((status='pending') OR
           (status='processing' AND COALESCE(processed_at,created_at)<datetime('now','-10 minutes')))`
    ).bind(item.member_id).run()
    if (!leased.meta.changes) continue

    try {
      const calculatedRank = await calculateMemberRank(db, item.member_id)

      // Récupérer le rang actuel pour détecter une promotion
      const currentMember = await db.prepare(
        `SELECT current_rank, first_name, last_name FROM members WHERE id = ?`
      ).bind(item.member_id).first() as any

      // Un titre acquis n'est pas rétrogradé par une période moins productive.
      const newRank = getRankIndex(calculatedRank) > getRankIndex(currentMember?.current_rank || 'none')
        ? calculatedRank : (currentMember?.current_rank || 'none')
      const isPromotion = getRankIndex(newRank) > getRankIndex(currentMember?.current_rank || 'none')
      if (isPromotion) {
        await db.prepare(
          `UPDATE members SET current_rank = ?, rank_achieved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`
        ).bind(newRank, item.member_id).run()
        await createNotification(
          db, item.member_id, 'success',
          `Félicitations ! Nouveau rang atteint`,
          `Vous venez d'atteindre le titre ${newRank}. La commission Leadership dépend des BV du mois et non de cette promotion.`
        )
      } else {
        await db.prepare(
          `UPDATE members SET current_rank = ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(newRank, item.member_id).run()
      }

      // Le checkpoint survit à une interruption du Worker : le bail reste
      // processing avec la dernière étape, au lieu d'un last_error vide.
      await db.prepare(`UPDATE rank_queue SET last_error='Titre calculé ; attribution monétaire non terminée'
        WHERE member_id=? AND status='processing'`).bind(item.member_id).run()
      // Attribution immédiate uniquement sur BV du mois courant, jamais sur le
      // titre à vie seul. Une promotion de BV peut aussi arriver sans nouveau titre.
      const period = getMauritiusDateStr().substring(0, 7)
      if (period >= '2026-10' && await isProspectiveMember(db,item.member_id,await leadershipLaunchAt(db))) {
        await recoverVerifiedImmediateAwards(db,item.member_id,period)
        const latest = await db.prepare(`SELECT * FROM members WHERE id=?`).bind(item.member_id).first() as any
        const monthlyRank = latest && await checkMonthlyQualification(db,item.member_id,latest,period)
        let newlyCompletedClaim = false
        if (monthlyRank) {
          const previous = await db.prepare(`SELECT 1 FROM leadership_immediate_awards
            WHERE member_id=? AND period=? AND rank_name=? AND status='completed'`)
            .bind(item.member_id,period,monthlyRank).first()
          await upgradePrimeLeadership(db,item.member_id,monthlyRank,period)
          if (!previous) newlyCompletedClaim = !!(await db.prepare(`SELECT 1 FROM leadership_immediate_awards
            WHERE member_id=? AND period=? AND rank_name=? AND status='completed'`)
            .bind(item.member_id,period,monthlyRank).first())
        }
        // upgradePrimeLeadership a déjà rapproché les bonus d'un nouveau claim.
        // Un second passage complet pouvait épuiser waitUntil avant la clôture du bail.
        // En revanche, une reprise d'un claim préexistant doit toujours les rapprocher.
        if (!newlyCompletedClaim) {
          const monetarySources = await db.prepare(`SELECT 1 FROM leadership_immediate_awards
            WHERE period=? AND status='completed' LIMIT 1`).bind(period).first()
          if (monetarySources) await reconcileAwardBonuses(db,item.member_id,period)
        }
      }
      await db.prepare(`UPDATE rank_queue SET last_error='Attribution rapprochée ; clôture du bail en cours'
        WHERE member_id=? AND status='processing'`).bind(item.member_id).run()
      await db.prepare(
        `UPDATE rank_queue SET status = 'completed', last_error = NULL,
          processed_at = datetime('now')
         WHERE member_id = ? AND status = 'processing'`
      ).bind(item.member_id).run()

      processed++
    } catch (err: any) {
      failed++
      await db.prepare(
        `UPDATE rank_queue SET status='pending',last_error=?
          WHERE member_id=? AND status='processing'`
      ).bind(err.message || 'Unknown error', item.member_id).run()
    }
  }

  return { processed, failed }
}

/**
 * upgradePrimeLeadership — Appelée à chaque promotion de rang dans le même mois.
 *
 * Règle CDC v2 : la prime de leadership est versée INTÉGRALEMENT au membre.
 * En PLUS, un Crédit de Croissance (CC) additionnel est généré séparément.
 *
 * Comportement :
 *   1. Prime brute du rang = versée intégrale (plafonné au monthly_cap)
 *   2. CC = % de la prime brute, crédité en bonus additionnel (wallet CC)
 *   3. RS = % de la prime brute, crédité séparément (wallet RS, rang Mentor+)
 *   4. Neutraliser les commissions prime_leadership inférieures ce mois
 *   5. Créditer le wallet uniquement du delta (primeIntegrale - déjà payé)
 */
export async function upgradePrimeLeadership(
  db: D1Database,
  memberId: string,
  newRank: string,
  period: string   // ex: '2026-05'
): Promise<void> {
  // Aucune prime sur le titre seul, aucun rattrapage implicite d'un mois clos.
  if (period !== getMauritiusDateStr().substring(0,7) || period < '2026-10')
    throw new Error('Prime immédiate réservée au mois courant')
  // No grandfathered member, old claim or pre-launch BV is replayed.
  if (!await isProspectiveMember(db,memberId,await leadershipLaunchAt(db))) return
  const member = await db.prepare(`SELECT * FROM members WHERE id=?`).bind(memberId).first() as any
  const effective = member && await checkMonthlyQualification(db,memberId,member,period)
  if (effective !== newRank) throw new Error('Rang monétaire non qualifié par les BV du mois')
  const phase = await db.prepare(`SELECT value FROM system_config WHERE key=?`)
    .bind(`leadership_bonus_phase_${period}`).first() as any
  if (phase?.value) throw new Error('Bonus du mois déjà clôturés : examen humain requis')
  const incomplete = await db.prepare(`SELECT rank_name FROM leadership_immediate_awards
    WHERE member_id=? AND period=? AND status!='completed' LIMIT 1`).bind(memberId,period).first() as any
  if (incomplete) throw new Error(`Prime ${incomplete.rank_name} interrompue : rapprochement humain requis`)
  const priorRank = await db.prepare(`SELECT 1 FROM leadership_immediate_awards
    WHERE member_id=? AND period=? AND rank_name=? AND status='completed' LIMIT 1`)
    .bind(memberId,period,newRank).first()
  if (priorRank) return
  const periodClaim = await db.prepare(`SELECT 1 FROM leadership_monthly_awards
    WHERE member_id=? AND period=? LIMIT 1`).bind(memberId,period).first()
  if (periodClaim) throw new Error('Clôture mensuelle déjà attribuée : rapprochement requis')
  const previousImmediate = await db.prepare(`SELECT 1 FROM leadership_immediate_awards
    WHERE member_id=? AND period=? AND status='completed' LIMIT 1`).bind(memberId,period).first()
  const previousPrime = await db.prepare(`SELECT 1 FROM commissions WHERE member_id=?
    AND period=? AND type='prime_leadership' LIMIT 1`).bind(memberId,period).first()
  if (previousPrime && !previousImmediate) return // ne jamais réécrire les primes historiques
  const released = await db.prepare(`SELECT 1 FROM pending_wallet_entries
    WHERE period=? AND member_id=? AND days_paid>0 LIMIT 1`).bind(period,memberId).first()
  if (released) throw new Error('Prime du mois déjà libérée : complément à rapprocher manuellement')
  // ── Règle Administrator : commission unique à vie ────────────
  // Bloqué si le membre a déjà reçu une prime Administrator dans son historique.
  if (newRank === 'Administrator') {
    const alreadyPaid = await db.prepare(
      `SELECT id FROM commissions
       WHERE member_id = ? AND type = 'prime_leadership' AND description LIKE '%Administrator%'
       LIMIT 1`
    ).bind(memberId).first()
    if (alreadyPaid) return
  }
  // ────────────────────────────────────────────────────────────

  // ── 1. Config du nouveau rang ─────────────────────────────
  const rankConfig = await db.prepare(
    `SELECT monthly_prime, monthly_cap FROM rank_config WHERE rank_name = ?`
  ).bind(newRank).first() as any
  if (!rankConfig || !rankConfig.monthly_prime) return

  const cap        = rankConfig.monthly_cap   || 0
  const grossPrime = rankConfig.monthly_prime || 0

  // ── 2. Config CC / RS ────────────────────────────────────
  const ccPct     = await getConfigPct(db, 'credit_croissance_pct', 20)
  const rsPct     = await getConfigPct(db, 'reserve_strategique_pct', 10)
  const ccEnabled = await isBonusEnabled(db, 'credit_croissance_enabled')
  const rsEnabled = await isBonusEnabled(db, 'reserve_strategique_enabled')

  // Lire le toggle rétroactivité intra-mois (utilisé en §8b / §8d)
  const retroEnabled =
    (await db.prepare(`SELECT value FROM bonus_config WHERE key = 'retroactivite_intra_mois_enabled'`)
      .first() as any)?.value !== 'false'
  const ccMinRank = await getConfigStr(db, 'credit_croissance_rank', 'Leader')
  const rsMinRank = await getConfigStr(db, 'reserve_strategique_rank', 'Mentor')
  const rankIdx   = getRankIndex(newRank)

  // RS — rang Mentor à President inclus (Director et au-dessus exclus)
  // Prélèvement réel sur la prime brute — le membre reçoit la prime NETTE
  const rsEligible = rsEnabled
    && rankIdx >= getRankIndex(rsMinRank)
    && rankIdx < getRankIndex('Director')
  const rsAmt = rsEligible ? grossPrime * (rsPct / 100) : 0

  // CC additionnel — calculé SUR la prime brute, indépendant du versement
  // Puis plafonné : le wallet CC du membre ne peut jamais dépasser cc_cap (défaut 5000$)
  const ccCapRaw  = await getConfigPct(db, 'credit_croissance_cap', 5000)
  const ccCap     = ccCapRaw > 0 ? ccCapRaw : 5000
  const ccAmtRaw  = (ccEnabled && rankIdx >= getRankIndex(ccMinRank))
    ? grossPrime * (ccPct / 100) : 0
  // CC cible = min(CC calculé, plafond absolu) — c'est le montant final visé ce mois
  // Solde CC actuel ce mois uniquement (entrées 'held'+'available' de la période)
  // On compare CC cible vs CC déjà actif CE MOIS pour calculer le delta à créditer
  const ccBalanceRow = await db.prepare(
    `SELECT COALESCE(SUM(amount - used_amount), 0) as bal
     FROM credit_croissance
     WHERE member_id = ? AND period = ? AND status IN ('held','available')`
  ).bind(memberId, period).first() as any
  const ccCurrentBalance = ccBalanceRow?.bal ?? 0
  // ccAmt = montant CC cible pour ce rang (plafonné au cap absolu)
  const ccAmt = Math.min(ccAmtRaw, ccCap)

  // ── 3. Prime NETTE versée au membre (prime brute − prélèvement RS)
  // La RS est prélevée AVANT versement : membre reçoit grossPrime × (1 − rsPct%)
  const netPrime    = grossPrime - rsAmt
  const targetPrime = Math.min(netPrime, cap)
  const credited = await db.prepare(`SELECT COALESCE(SUM(amount),0) AS total FROM wallet_transactions
    WHERE member_id=? AND wallet_type='pending' AND transaction_type='prime_leadership'
      AND created_at>=?||'-01' AND created_at<DATE(?||'-01','+1 month')`)
    .bind(memberId,period,period).first() as any
  const topUp = planLeadershipTopUp(targetPrime,Number(credited?.total||0),0)
  if (topUp.requiresReview) throw new Error('Nouvelle prime inférieure à la prime déjà attribuée : examen requis')
  // For a monetary top-up, the claim, replacement commission, pending credit
  // and release schedule must either ALL commit or ALL roll back. A claim
  // must never be left alone after a Worker interruption.
  if (topUp.delta > 0) {
    const newCommId = generateId()
    const wallet = await db.prepare(`SELECT pending_balance FROM wallets WHERE member_id=?`)
      .bind(memberId).first() as any
    const before = Number(wallet?.pending_balance || 0)
    const now = new Date()
    const mauritiusNow = new Date(now.getTime() + 4 * 3600000).toISOString().replace('T',' ').substring(0,19)
    const start = getNextMonthStart(period)
    const plus14 = new Date(now.getTime() + 14 * 86400000).toISOString().substring(0,10)
    const eligible = plus14 > start ? plus14 : start
    const days = getDaysInMonth(start)
    await db.batch([
      // D1 vérifie les clés étrangères à chaque statement du batch :
      // réserver le claim sans commission_id, puis rattacher la commission créée.
      db.prepare(`INSERT INTO leadership_immediate_awards
        (member_id,period,rank_name,target_amount,delta_amount)
        SELECT ?,?,?,?, CASE WHEN
          COALESCE((SELECT SUM(amount) FROM wallet_transactions
            WHERE member_id=? AND wallet_type='pending'
              AND transaction_type='prime_leadership'
              AND created_at>=?||'-01' AND created_at<DATE(?||'-01','+1 month')),0)=?
          AND NOT EXISTS (SELECT 1 FROM leadership_immediate_awards
            WHERE member_id=? AND period=? AND status!='completed')
          THEN ? ELSE NULL END`)
        .bind(memberId,period,newRank,targetPrime,
          memberId,period,period,Number(credited?.total||0),memberId,period,topUp.delta),
      db.prepare(`INSERT OR IGNORE INTO wallets
        (id,member_id,balance,total_earned,total_withdrawn,pending_balance)
        VALUES (lower(hex(randomblob(16))),?,0,0,0,0)`).bind(memberId),
      db.prepare(`UPDATE commissions SET amount=0,
        description=description || ' — Remplacée par rang ' || ?, status='cancelled'
        WHERE member_id=? AND type='prime_leadership' AND period=?
          AND status IN ('pending','approved')`).bind(newRank,memberId,period),
      db.prepare(`UPDATE pending_wallet_entries SET total_amount=days_paid*amount_per_day,
        status='completed' WHERE member_id=? AND period=?
        AND commission_type='prime_leadership' AND status IN ('pending_release','active')`)
        .bind(memberId,period),
      db.prepare(`INSERT INTO commissions
        (id,member_id,type,amount,description,period,rank_at_time,status)
        VALUES (?,?,'prime_leadership',?,?,?,?,'pending')`)
        .bind(newCommId,memberId,targetPrime,`Prime de Leadership ${newRank} — ${period}`,period,newRank),
      db.prepare(`UPDATE leadership_immediate_awards SET commission_id=?
        WHERE member_id=? AND period=? AND rank_name=? AND status='processing'
          AND commission_id IS NULL`)
        .bind(newCommId,memberId,period,newRank),
      db.prepare(`UPDATE wallets SET pending_balance=pending_balance+?,
        total_earned=total_earned+?,updated_at=datetime('now') WHERE member_id=?`)
        .bind(topUp.delta,topUp.delta,memberId),
      db.prepare(`INSERT INTO wallet_transactions
        (id,member_id,wallet_type,transaction_type,amount,balance_before,balance_after,
         description,reference_id,created_at)
        VALUES (lower(hex(randomblob(16))),?,'pending','prime_leadership',?,?,?,?,?,?)`)
        .bind(memberId,topUp.delta,before,before+topUp.delta,'Prime de Leadership créditée',newCommId,mauritiusNow),
      db.prepare(`INSERT INTO pending_wallet_entries
        (id,member_id,commission_id,commission_type,period,total_amount,
         amount_per_day,days_in_month,eligible_date,start_date,rank_achieved_at,status)
        VALUES (?,?,?,'prime_leadership',?,?,?,?,?,?,?,'pending_release')`)
        .bind(generateId(),memberId,newCommId,period,targetPrime,targetPrime/days,days,
          eligible,start,now.toISOString().substring(0,19).replace('T',' ')),
    ])
  } else {
    const claim = await db.prepare(`INSERT OR IGNORE INTO leadership_immediate_awards
      (member_id,period,rank_name,target_amount,delta_amount) VALUES (?,?,?,?,?)`)
      .bind(memberId,period,newRank,targetPrime,0).run()
    if (!claim.meta.changes) throw new Error('Attribution déjà revendiquée : examen requis')
  }

  // ── 3b. Réserve Stratégique — exécutée AVANT le guard delta ──────────────
  // IMPORTANT : la RS doit s'exécuter indépendamment du delta prime.
  // Cas typique : upgrade Mentor→Superviseur dans le même mois.
  // La prime nette Superviseur (6300) = alreadyPaid (6300 déjà crédité) → delta=0
  // mais grossPrime a changé (3000→7000), donc la RS doit être remplacée.
  // rsAmt et grossPrime sont calculés d'après le newRank — c'est la source de vérité.
  if (rsAmt > 0) {
    const abondementRate = await getAbondementRate(db, newRank)
    const abondementAmt  = grossPrime * abondementRate  // % appliqué sur la prime brute
    const totalRS        = rsAmt + abondementAmt         // épargne membre + abondement compagnie
    const lockedUntil    = new Date()
    lockedUntil.setFullYear(lockedUntil.getFullYear() + 3)  // +3 ans exacts depuis aujourd'hui

    // Annulation rétroactive — RS du même mois (rang inférieur atteint précédemment)
    const prevRSRow = await db.prepare(
      `SELECT COALESCE(SUM(amount), 0) as total
       FROM reserve_strategique
       WHERE member_id = ? AND period = ? AND status = 'locked'`
    ).bind(memberId, period).first() as any
    const alreadyRS = prevRSRow?.total ?? 0

    // Vérifier si la RS déjà existante est identique (même totalRS) → pas de doublon
    const alreadyRSExactRow = await db.prepare(
      `SELECT COUNT(*) as cnt FROM reserve_strategique
       WHERE member_id = ? AND period = ? AND status = 'locked' AND amount = ?`
    ).bind(memberId, period, totalRS).first() as any
    const rsAlreadyCorrect = (alreadyRSExactRow?.cnt ?? 0) > 0

    if (!rsAlreadyCorrect) {
      if (alreadyRS > 0) {
        // Annuler les entrées RS précédentes du même mois
        await db.prepare(
          `UPDATE reserve_strategique SET status = 'cancelled'
           WHERE member_id = ? AND period = ? AND status = 'locked'`
        ).bind(memberId, period).run()
        // Annuler les commissions RS précédentes du même mois
        await db.prepare(
          `UPDATE commissions SET status = 'cancelled'
           WHERE member_id = ? AND period = ? AND type = 'reserve_strategique' AND status = 'locked'`
        ).bind(memberId, period).run()
        // Décrémenter le compteur members.reserve_strategique
        await db.prepare(
          `UPDATE members SET reserve_strategique = MAX(0, reserve_strategique - ?) WHERE id = ?`
        ).bind(alreadyRS, memberId).run()
      }

      await db.prepare(
        `INSERT INTO reserve_strategique
          (id, member_id, amount, period, locked_until, abondement_rate, status)
         VALUES (?, ?, ?, ?, ?, ?, 'locked')`
      ).bind(generateId(), memberId, totalRS, period,
        lockedUntil.toISOString().substring(0, 10), abondementRate).run()

      await db.prepare(
        `UPDATE members SET reserve_strategique = reserve_strategique + ? WHERE id = ?`
      ).bind(totalRS, memberId).run()

      // Commission RS (non retirable — traçabilité) avec détail du prélèvement
      await db.prepare(
        `INSERT INTO commissions (id, member_id, type, amount, description, period, status)
         VALUES (?, ?, 'reserve_strategique', ?, ?, ?, 'locked')`
      ).bind(generateId(), memberId, totalRS,
        `Réserve Stratégique ${period} — prélèvement ${rsAmt.toFixed(2)}$ + abondement ${(abondementRate*100).toFixed(0)}% (${abondementAmt.toFixed(2)}$) — libération ${lockedUntil.toISOString().substring(0,10)}`,
        period).run()
    }
  }

  // ── 3c. Montant prime déjà crédité en pending ce mois ─────
  const alreadyRow = await db.prepare(
    `SELECT COALESCE(SUM(amount), 0) as total
     FROM wallet_transactions
     WHERE member_id = ? AND wallet_type = 'pending'
       AND transaction_type = 'prime_leadership'
       AND created_at >= ? || '-01'`
  ).bind(memberId, period).first() as any
  const alreadyPaid = alreadyRow?.total ?? 0

  const delta = topUp.delta
  if (delta <= 0) {
    // Rang inférieur ou égal déjà crédité en prime — mais §3b-CC et §8d doivent quand même
    // s'exécuter si ce membre vient de changer de rang.

    // ── §3b-CC : Crédit de Croissance (indépendant de la prime) ──────────────
    // Le CC doit être calculé pour le nouveau rang même si delta=0 (prime déjà versée).
    // Ex : double recalcul dans le même mois → prime déjà créditée mais CC peut manquer.
    if (ccAmt > 0) {
      const alreadyCC = ccCurrentBalance
      const deltaCC   = ccAmt - alreadyCC
      if (deltaCC > 0) {
        const ccValidityMonths = await getConfigPct(db, 'credit_croissance_validity_months', 3)
        const availableAt = getNextMonthStart(period) + ' 00:00:00'
        const expiresAt   = (() => {
          const d = new Date(getNextMonthStart(period))
          d.setMonth(d.getMonth() + ccValidityMonths)
          return d.toISOString().replace('T',' ').substring(0,19)
        })()
        const ccEntryId = generateId()
        const ccCommId  = generateId()
        // Trouver la commission prime_leadership active ce mois (source_commission_id)
        const existingCommRow = await db.prepare(
          `SELECT id FROM commissions
           WHERE member_id = ? AND type = 'prime_leadership' AND period = ?
             AND status IN ('pending','approved','paid') ORDER BY created_at DESC LIMIT 1`
        ).bind(memberId, period).first() as any
        const sourceCommId = existingCommRow?.id ?? null
        if (alreadyCC > 0) {
          const balBeforeUpgrade = await getCCBalance(db, memberId)
          await db.prepare(
            `UPDATE credit_croissance SET status = 'expired', updated_at = datetime('now')
             WHERE member_id = ? AND period = ? AND status IN ('held','available')`
          ).bind(memberId, period).run()
          await db.prepare(
            `INSERT INTO cc_transactions (id, member_id, type, amount, balance_after, label, reference_id, reference_type, period)
             VALUES (?, ?, 'debit', ?, ?, ?, ?, 'upgrade_cancel', ?)`
          ).bind(generateId(), memberId, alreadyCC, Math.max(0, balBeforeUpgrade.total - alreadyCC),
            `Remplacement — Crédit de Croissance rang précédent annulé suite à la promotion ${newRank}`,
            ccEntryId, period).run()
        } else {
          await db.prepare(
            `UPDATE credit_croissance SET status = 'expired', updated_at = datetime('now')
             WHERE member_id = ? AND period = ? AND status IN ('held','available')`
          ).bind(memberId, period).run()
        }
        await db.prepare(
          `INSERT INTO credit_croissance
            (id, member_id, amount, used_amount, period, source_commission_id,
             available_at, expires_at, status)
           VALUES (?, ?, ?, 0, ?, ?, ?, ?, 'held')`
        ).bind(ccEntryId, memberId, ccAmt, period, sourceCommId, availableAt, expiresAt).run()
        await db.prepare(
          `INSERT INTO commissions (id, member_id, type, amount, description, period, status)
           VALUES (?, ?, 'credit_croissance', ?, ?, ?, 'non_withdrawable')`
        ).bind(ccCommId, memberId, ccAmt,
          `Crédit de Croissance — Leadership ${newRank} ${period}`, period).run()
        const balAfterCC = await getCCBalance(db, memberId)
        await db.prepare(
          `INSERT INTO cc_transactions
            (id, member_id, type, amount, balance_after, label, reference_id, reference_type, period)
           VALUES (?, ?, 'credit', ?, ?, ?, ?, 'credit_croissance', ?)`
        ).bind(generateId(), memberId, ccAmt, balAfterCC.total,
          `Crédit de Croissance — Prime Leadership ${newRank} (${period}) · Disponible le ${getMonthName(availableAt)} · Valable ${ccValidityMonths} mois`,
          ccEntryId, period).run()
      }
    }

    // Bonus are monotonic and resumable; never delete credited commissions or
    // release schedules during a same-month promotion.
    await db.prepare(`UPDATE leadership_immediate_awards SET status='completed',updated_at=datetime('now')
      WHERE member_id=? AND period=? AND rank_name=? AND status='processing'`)
      .bind(memberId,period,newRank).run()
    await reconcileAwardBonuses(db,memberId,period)
    return
  }

  // Core financial writes were committed in one D1 batch above.
  const award = await db.prepare(`SELECT commission_id FROM leadership_immediate_awards
    WHERE member_id=? AND period=? AND rank_name=?`).bind(memberId,period,newRank).first() as any
  const newCommId = award?.commission_id as string

  // ── 6. Crédit de Croissance ADDITIONNEL ───────────────────
  // ccAmt = montant CC cible pour ce rang (plafonné au cap absolu)
  // ccCurrentBalance = CC actif ce mois (calculé en §2)
  // deltaCC = différence → si positif, on complète jusqu'au plafond
  if (ccAmt > 0) {
    const alreadyCC = ccCurrentBalance
    const deltaCC   = ccAmt - alreadyCC

    if (deltaCC > 0) {
      // Calculer available_at = 1er du mois suivant, expires_at = +validityMonths
      const ccValidityMonths = await getConfigPct(db, 'credit_croissance_validity_months', 3)
      const availableAt = getNextMonthStart(period) + ' 00:00:00'
      const expiresAt   = (() => {
        const d = new Date(getNextMonthStart(period))
        d.setMonth(d.getMonth() + ccValidityMonths)
        return d.toISOString().replace('T',' ').substring(0,19)
      })()

      const ccEntryId = generateId()
      const ccCommId  = generateId()

      // Journal débit — lire le solde AVANT expiration (ordre important)
      if (alreadyCC > 0) {
        const balBeforeUpgrade = await getCCBalance(db, memberId)
        // Annuler les entrées CC précédentes ce mois (rang inférieur)
        await db.prepare(
          `UPDATE credit_croissance SET status = 'expired',
             updated_at = datetime('now')
           WHERE member_id = ? AND period = ? AND status IN ('held','available')`
        ).bind(memberId, period).run()
        await db.prepare(
          `INSERT INTO cc_transactions (id, member_id, type, amount, balance_after, label, reference_id, reference_type, period)
           VALUES (?, ?, 'debit', ?, ?, ?, ?, 'upgrade_cancel', ?)`
        ).bind(generateId(), memberId, alreadyCC, Math.max(0, balBeforeUpgrade.total - alreadyCC),
          `Remplacement — Crédit de Croissance rang précédent annulé suite à la promotion ${newRank}`,
          ccEntryId, period).run()
      } else {
        // Pas de CC précédent — expirer quand même les éventuelles entrées orphelines
        await db.prepare(
          `UPDATE credit_croissance SET status = 'expired',
             updated_at = datetime('now')
           WHERE member_id = ? AND period = ? AND status IN ('held','available')`
        ).bind(memberId, period).run()
      }

      // Nouvelle entrée CC pour le rang upgradé
      await db.prepare(
        `INSERT INTO credit_croissance
          (id, member_id, amount, used_amount, period, source_commission_id,
           available_at, expires_at, status)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?, 'held')`
      ).bind(ccEntryId, memberId, ccAmt, period, newCommId, availableAt, expiresAt).run()

      // Commission CC (non retirable — traçabilité dans l'historique commissions)
      await db.prepare(
        `INSERT INTO commissions (id, member_id, type, amount, description, period, status)
         VALUES (?, ?, 'credit_croissance', ?, ?, ?, 'non_withdrawable')`
      ).bind(ccCommId, memberId, ccAmt,
        `Crédit de Croissance — Leadership ${newRank} ${period}`, period).run()

      // Journal CC — crédit (balance_after via getCCBalance = source de vérité)
      const balAfterCC = await getCCBalance(db, memberId)
      await db.prepare(
        `INSERT INTO cc_transactions
          (id, member_id, type, amount, balance_after, label, reference_id, reference_type, period)
         VALUES (?, ?, 'credit', ?, ?, ?, ?, 'credit_croissance', ?)`
      ).bind(generateId(), memberId, ccAmt, balAfterCC.total,
        `Crédit de Croissance — Prime Leadership ${newRank} (${period}) · Disponible le ${getMonthName(availableAt)} · Valable ${ccValidityMonths} mois`,
        ccEntryId, period).run()
    }
  }

  // §7 RS déplacé avant le guard delta (voir §3b ci-dessus) — supprimé ici pour éviter doublon

  // ── 8. Verrou monthly_validations ────────────────────────
  // INSERT OR REPLACE pour mettre à jour si un verrou partiel existait déjà
  // (ex: posé à rang Manager avec influence_bonus=0, on le remplace par Mentor)
  await db.prepare(
    `INSERT OR REPLACE INTO monthly_validations (member_id, period, leadership_prime, influence_bonus)
     VALUES (?, ?, ?, 0)`
  ).bind(memberId, period, targetPrime).run()

  // Claim completion is independent of secondary bonus work. If bonus work
  // stops, a later queue run can safely reconcile the missing differences.
  await db.prepare(`UPDATE leadership_immediate_awards SET status='completed',updated_at=datetime('now')
    WHERE member_id=? AND period=? AND rank_name=? AND status='processing'`)
    .bind(memberId,period,newRank).run()
  await reconcileAwardBonuses(db,memberId,period)
  await createNotification(db,memberId,'commission',`Prime de Leadership — ${newRank}`,
    `Votre prime nette de ${targetPrime.toFixed(2)}$ est dans le Wallet d'attente.`)
}

/**
 * Recalcule les rangs de TOUS les membres éligibles
 * (force l'insertion dans rank_queue puis traite immédiatement)
 */
export async function forceRecalcAllRanks(
  db: D1Database
): Promise<{ processed: number; rankChanges: Array<{uniqueId: string; oldRank: string; newRank: string}> }> {
  // Récupérer tous les membres avec licence active (Partenaire ou AMI)
  const eligibleMembers = await db.prepare(
    `SELECT id, unique_id, current_rank, member_status
     FROM members
     WHERE license_active = 1
       AND member_status IN ('Partenaire', 'AMI')
       AND unique_id != 'ROOT'`
  ).all()

  const rankChanges: Array<{uniqueId: string; oldRank: string; newRank: string}> = []
  let processed = 0

  for (const member of eligibleMembers.results as any[]) {
    try {
      const calculatedRank = await calculateMemberRank(db, member.id)
      const oldRank = member.current_rank || 'none'
      const newRank = getRankIndex(calculatedRank) > getRankIndex(oldRank) ? calculatedRank : oldRank

      if (newRank !== oldRank) {
        // Promotion réelle = rang calculé STRICTEMENT supérieur au rang actuel
        // (évite double-prime si recalcul déclenché sur même rang)
        const isPromotion = newRank !== 'none' && getRankIndex(newRank) > getRankIndex(oldRank)
        if (isPromotion) {
          // Enregistrer rank_achieved_at uniquement lors d'une vraie promotion
          await db.prepare(
            `UPDATE members SET current_rank = ?, rank_achieved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`
          ).bind(newRank, member.id).run()
          await createNotification(
            db, member.id, 'success',
            `Félicitations ! Nouveau rang atteint`,
            `Vous venez d'atteindre le titre ${newRank}. La commission Leadership dépend des BV du mois.`
          )
        } else {
          // Rétrogradation ou changement sans promotion → simple mise à jour du rang
          await db.prepare(
            `UPDATE members SET current_rank = ?, updated_at = datetime('now') WHERE id = ?`
          ).bind(newRank, member.id).run()
        }
        rankChanges.push({ uniqueId: member.unique_id, oldRank, newRank })
      }

      // Marquer les entrées rank_queue de ce membre comme traitées
      await db.prepare(
        `UPDATE rank_queue SET status = 'completed', processed_at = datetime('now')
         WHERE member_id = ? AND status IN ('pending', 'processing')`
      ).bind(member.id).run()

      processed++
    } catch (err: any) {
      console.error(`[RANK] Erreur recalcul rang membre ${member.unique_id}: ${err.message}`)
    }
  }

  return { processed, rankChanges }
}

// ── ACTIVATION & RÉCOMPENSES ──────────────────────────────────

/**
 * activateAndReward — Fonction critique post-paiement
 * Idempotente grâce à activation_done sur package_orders
 *
 * Étapes :
 * 1. Vérifier status=validated et activation_done=0 (B9)
 * 2. Licence seule → activer licence, recalculer statut, STOP
 * 3. Package ± licence → MAJ package_purchased, licence si incluse
 * 4. BV Queue → si arbre: enqueue BV. Si Holding Tank: différer.
 * 5. Valorisation Recommandation → premier package + sponsor avec licence
 * 6. Fast Start → initialiser + vérifier paliers
 * 7. Notifications + RankQueue
 */
export async function activateAndReward(
  db: D1Database,
  orderId: string,
  _triggeredBy?: string,
  env?: any
): Promise<{ success: boolean; message: string }> {
  // 1. Idempotence — B9
  // OPT: order + configs préchargées en parallèle (un seul batch = 1 round-trip)
  const [orderResult, configResults] = await Promise.all([
    db.prepare(
      `SELECT po.*,
              p.bv_value   AS pkg_catalog_bv,
              p.price_usd  AS pkg_catalog_price,
              p.price_eur  AS pkg_price_eur,
              p.type       AS package_type,
              p.slug       AS package_slug,
              p.name       AS package_name,
              p.includes_license,
              p.direct_commission_rate AS pkg_direct_rate,
              p.pricing_type, p.payment_mode, p.duration_years,
              p.dreamiles_per_payment, p.dreamiles_rate,
              m.id         AS member_id,
              m.email,
              m.sponsor_id, m.in_holding_tank,
              m.member_status, m.license_active, m.fast_start_start_date
       FROM package_orders po
       JOIN packages p ON p.id = po.package_id
       JOIN members m ON m.id = po.member_id
       WHERE po.id = ? AND po.status = 'validated'`
    ).bind(orderId).first(),
    db.batch([
      db.prepare(`SELECT key, value FROM compensation_config WHERE key IN ('admin_fee_active','admin_fee_mode','admin_fee_amount','holding_tank_sponsor_days')`),
      db.prepare(`SELECT key, value FROM bonus_config WHERE key IN ('recommendation_enabled','fast_start_enabled')`),
    ])
  ])

  const order = orderResult as any
  if (!order) return { success: false, message: 'Commande introuvable ou non validée' }
  if (order.payment_method === 'admin_grant') {
    // Administrative access has no payment or purchase rewards. A retry may
    // only resume its explicitly authorized BV event, never the normal flow.
    const grant = await db.prepare(`SELECT g.* FROM admin_package_grants g
      WHERE g.order_id=? AND g.member_id=? AND g.package_id=? AND g.bv_value=?
        AND g.effective_at=? AND g.expires_at IS ? AND g.status='active'`)
      .bind(orderId,order.member_id,order.package_id,order.bv_value,
        order.activated_at,order.package_expires_at).first<any>()
    if (!grant || !order.activation_done || Number(order.amount_usd)!==0 ||
        Number(order.amount_eur || 0)!==0 || Number(order.admin_fee_amount)!==0) {
      return { success: false, message: 'Attribution administrative incohérente' }
    }
    if (Number(grant.bv_value)>0) {
      const period = new Date(Date.parse(grant.effective_at)+4*60*60*1000).toISOString().slice(0,7)
      const eventId = `purchase-${orderId}`
      await createBVEvent(db,eventId,order.member_id,orderId,Number(grant.bv_value),period)
      await processBVEvent(db,eventId)
    }
    return { success: true, message: 'Attribution administrative active — aucun paiement ni bonus d’achat' }
  }
  if (order.activation_done) {
    // A SYNEX upgrade can be safely resumed effect by effect. Every ledger uses
    // the order id as its immutable key, so this never doubles a completed item.
    if (order.product_type === 'upgrade' && SYNEX_DM[order.package_id]) {
      await recoverSynexUpgradeEffects(db,orderId,env)
      return { success: true, message: 'Upgrade SYNEX repris de façon idempotente' }
    }
    // A normal SYNEX purchase can be interrupted after activation/DM but before
    // binary BV. Resume BV only: never replay VR, Fast Start or another bonus.
    if (order.product_type !== 'upgrade' && SYNEX_DM[order.package_id]) {
      await creditNewMemberDreamiles(db, 'purchase', orderId)
      await creditSynexDreamiles(db,orderId)
      await recoverActivatedSynexPurchaseBV(db,orderId)
      return { success: true, message: 'Achat SYNEX repris — BV uniquement' }
    }
    // Targeted recovery only; old accounts still follow their unchanged path.
    await creditNewMemberDreamiles(db, 'purchase', orderId)
    await creditSynexDreamiles(db,orderId)
    // Recover an interrupted binary propagation or prepaid coverage without
    // creating a second event. Historical WBC orders keep expected=0.
    if (isWbc(order.package_id)) {
      if (order.product_type === 'upgrade') {
        const upgradedCoverage = await ensureWbcCoverageUpgrade(db,orderId)
          || await ensureWbcHistoricalCoverageUpgrade(db,orderId)
        if (!upgradedCoverage) throw new Error('Upgrade de couverture LEADER WBC introuvable')
      } else if (Number(order.wbc_leader_coverage_expected) === 1) {
        const coverage = await ensureWbcLeaderCoverage(db,orderId)
        if (!coverage) throw new Error('Couverture abonnement LEADER WBC introuvable')
        await processDueWbcDreamiles(db,coverage.id)
      }
      const eventId = `purchase-${orderId}`
      const event = await db.prepare(`SELECT id FROM bv_events WHERE id=?`).bind(eventId).first()
      if (event) await processBVEvent(db, eventId)
    }
    return { success: true, message: 'Déjà activé (idempotent)' }
  }
  const upgradeError = await validateUpgradeIntegrity(db, order)
  if (upgradeError) return { success: false, message: upgradeError }
  const isUpgrade = order.product_type === 'upgrade' && !!order.upgrade_from_package_id

  if (isWbc(order.package_id)) {
    const validAmount = isUpgrade
      ? Number(order.amount_eur) === Number(order.upgrade_diff_amount) && Number(order.price_eur) > Number(order.amount_eur)
      : Number(order.amount_eur) === Number(order.pkg_price_eur)
    if (order.currency !== 'EUR' || !validAmount || Number(order.amount_usd) !== 0 ||
        Number(order.admin_fee_amount) !== 0 || order.linked_license_id ||
        !['package','upgrade'].includes(order.product_type) || order.payment_method !== 'manual' ||
        order.proof_url !== `wbc-proof:${orderId}` || !order.validated_by ||
        _triggeredBy !== 'admin-validate' ||
        !(await db.prepare(`SELECT id FROM admin_users WHERE id=?`).bind(order.validated_by).first())) {
      return { success: false, message: 'Commande Will Be Coaching non conforme' }
    }
  }

  // Cache des configs préchargées — évite les SELECT répétés dans les sous-fonctions
  const cfgMap = new Map<string, string>()
  for (const row of (configResults[0].results as any[])) cfgMap.set(row.key, row.value)
  for (const row of (configResults[1].results as any[])) cfgMap.set(row.key, row.value)
  const cfg = (key: string, def: string) => cfgMap.get(key) ?? def

  const memberId = order.member_id
  const period   = getMauritiusDateStr().substring(0, 7)

  // 2. Licence seule → activer et STOP (pas de BV)
  if (order.package_slug === 'licence') {
    // CDC v2 A10 — Frais admin $49 prélevés sur le PREMIER achat (licence ou package, peu importe)
    // Si c'est la licence qui est achetée en premier, on marque admin_fee_paid maintenant.
    const adminFeeActive = cfg('admin_fee_active', 'true')
    if (adminFeeActive === 'true') {
      const memberCheck = await db.prepare(`SELECT admin_fee_paid FROM members WHERE id = ?`).bind(memberId).first() as any
      if (!memberCheck?.admin_fee_paid) {
        const adminFeeAmt = parseFloat(cfg('admin_fee_amount', '49'))
        await db.batch([
          db.prepare(`UPDATE package_orders SET admin_fee_amount = ?, updated_at = datetime('now') WHERE id = ?`).bind(adminFeeAmt, orderId),
          db.prepare(`UPDATE members SET admin_fee_paid = 1, admin_fee_paid_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).bind(memberId),
        ])
        await createNotification(db, memberId, 'info', 'Frais d\'administration prélevés',
          `Frais d'administration uniques de $${adminFeeAmt.toFixed(2)} prélevés sur votre premier achat.`)
      }
    }

    // Séquentiel obligatoire : recalculateMemberStatus lit license_active
    // qui est écrit par activateLicense — doit être terminé avant la lecture
    await activateLicense(db, memberId, null)
    await recalculateMemberStatus(db, memberId)

    await db.batch([
      db.prepare(`UPDATE package_orders SET activation_done = 1, updated_at = datetime('now') WHERE id = ?`).bind(orderId),
    ])

    await createNotification(db, memberId, 'success', 'Licence activée',
      'Votre licence Finstrategia est maintenant active. Bienvenue dans LEADER !')

    return { success: true, message: 'Licence activée avec succès' }
  }

  // 3. Package (± licence)
  // CDC v2 — A2/A9 : récupérer le nom complet du package (package_name) + type
  const packageType = order.package_type
  const packageName = order.package_name || order.package_type || ''

  // OPT: UPDATE membre + lecture admin_fee_paid en parallèle
  const [, memberFeeRow] = await Promise.all([
    db.prepare(
      `UPDATE members SET
        package_type      = ?,
        package_purchased = 1,
        package_name      = ?,
        updated_at = datetime('now')
       WHERE id = ?`
    ).bind(packageType, packageName, memberId).run(),
    db.prepare(`SELECT admin_fee_paid FROM members WHERE id = ?`).bind(memberId).first(),
  ])
  const memberFee = memberFeeRow as any

  // The amount agreed at order creation is final. Never add a package fee
  // during approval or payment (in particular on LEADER and WBC orders).
  // This also preserves a licence fee already included in a combined order.
  // Standalone licence handling above stays unchanged.
  const chargedFee = Number(order.admin_fee_amount || 0)
  if (chargedFee > 0 && cfg('admin_fee_mode', 'once') === 'once' && !memberFee?.admin_fee_paid) {
    await db.prepare(`UPDATE members SET admin_fee_paid = 1, admin_fee_paid_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).bind(memberId).run()
  }

  // Séquentiel obligatoire : recalculateMemberStatus lit license_active
  // qui est écrit par activateLicense — doit être terminé avant la lecture
  const shouldActivateLicense = order.product_type === 'package_with_license'
    || order.includes_license
    || !!order.linked_license_id
  if (shouldActivateLicense) {
    await activateLicense(db, memberId, order.linked_license_id || null)
  }
  await recalculateMemberStatus(db, memberId)

  // ── POINT DE NON-RETOUR : activation_done = 1 + calcul durée de vie ────────────────────────────
  // On marque MAINTENANT avant les étapes BV/commissions.
  // Ainsi même si une étape post-activation échoue, la commande n'apparaît plus
  // dans la file d'attente admin et le membre reste correctement activé.
  // Les BV/commissions peuvent être relancés manuellement si nécessaire.

  // Calcul de la date d'expiration du package.
  // La gamme LEADER v2 garde une échéance contractuelle fixe (3 ans par défaut),
  // même si ses paiements sont mensuels : les DreamMiles ne la prolongent jamais.
  // Priorité : durée package > paramètre global admin > défaut 3 ans.
  let packageExpiresAt: string | null = null
  const isMonthly = order.pricing_type === 'monthly' || order.payment_mode === 'subscription'
  const isLeaderV2 = /^pkg-leader-.*-v2$/.test(String(order.package_id || ''))
  const activatedAt = new Date()
  if (isWbc(order.package_id)) {
    if (isUpgrade) {
      const source = await db.prepare(`SELECT package_expires_at FROM package_orders
        WHERE id=? AND member_id=? AND status='validated' AND activation_done=1`)
        .bind(order.upgrade_from_package_id,memberId).first() as any
      if (!source?.package_expires_at || Date.parse(source.package_expires_at) <= activatedAt.getTime()) {
        return { success:false, message:'Le package Will Be Coaching source est expiré' }
      }
      packageExpiresAt = source.package_expires_at
    } else packageExpiresAt = expiresAfter36Months(activatedAt)
  } else if (!isMonthly || isLeaderV2) {
    let durationYears: number | null = order.duration_years ? Number(order.duration_years) : null
    if (!durationYears) {
      const globalDur = await db.prepare(
        `SELECT value FROM branding_config WHERE key = 'package_default_duration_years'`
      ).first() as any
      durationYears = globalDur?.value ? parseInt(globalDur.value, 10) : 3
    }
    if (durationYears && durationYears > 0) {
      const expiresDate = new Date()
      expiresDate.setFullYear(expiresDate.getFullYear() + durationYears)
      packageExpiresAt = expiresDate.toISOString().slice(0, 10)
    }
  }

  if (isWbc(order.package_id)) {
    if (isUpgrade) {
      const baseCoverage = await getWbcUpgradeCoverageAnchor(db,memberId,order.upgrade_from_package_id)
      if (!baseCoverage || baseCoverage.ends_at !== packageExpiresAt) {
        return { success:false, message:'Couverture LEADER WBC source introuvable' }
      }
      const historicalBridge = String(baseCoverage.id).startsWith('wbc-historical-anchor:')
      await db.batch([
        db.prepare(`UPDATE package_orders SET activation_done=1,activated_at=?,package_expires_at=?,
          wbc_leader_coverage_expected=0,updated_at=datetime('now') WHERE id=? AND activation_done=0`)
          .bind(activatedAt.toISOString(),packageExpiresAt,orderId),
        historicalBridge
          ? prepareWbcHistoricalCoverageUpgrade(db,orderId)
          : prepareWbcCoverageUpgrade(db,orderId),
      ])
      const upgradedCoverage = historicalBridge
        ? await ensureWbcHistoricalCoverageUpgrade(db,orderId)
        : await ensureWbcCoverageUpgrade(db,orderId)
      if (!upgradedCoverage) throw new Error('Association upgrade WBC vers LEADER non créée')
    } else {
      // D1 batch: activation and prepaid coverage either both commit or both roll back.
      await db.batch([
        db.prepare(`UPDATE package_orders SET activation_done=1,activated_at=?,package_expires_at=?,
          wbc_leader_coverage_expected=1,updated_at=datetime('now') WHERE id=?`)
          .bind(activatedAt.toISOString(),packageExpiresAt,orderId),
        prepareWbcLeaderCoverage(db,orderId),
      ])
      const coverage = await ensureWbcLeaderCoverage(db,orderId)
      if (!coverage) throw new Error('Association WBC vers abonnement LEADER non créée')
      await processDueWbcDreamiles(db,coverage.id)
    }
  } else {
    await db.prepare(
      `UPDATE package_orders SET activation_done=1,activated_at=NULL,package_expires_at=?,updated_at=datetime('now') WHERE id=?`
    ).bind(packageExpiresAt,orderId).run()
  }

  // 3b. Mode ROLLING : initialiser subscription_next_billing_date si pas déjà fait (wallet, Trio, admin)
  // psp.ts l'initialise après paiement CB ; ici on couvre tous les autres flux.
  if (isMonthly) {
    try {
      const billingCfgRow = await db.prepare(
        `SELECT value FROM system_config WHERE key = 'subscription_billing_mode'`
      ).first() as any
      const billingMode = billingCfgRow?.value || 'fixed'
      if (billingMode === 'rolling' || /^pkg-leader-.*-v2$/.test(order.package_id)) {
        // La nouvelle gamme reste à J+30 sans modifier le mode des contrats historiques.
        // Vérifier que la date n'a pas déjà été initialisée (ex: flux CB via psp.ts)
        const existingDate = await db.prepare(
          `SELECT subscription_next_billing_date FROM package_orders WHERE id = ?`
        ).bind(orderId).first() as any
        if (!existingDate?.subscription_next_billing_date) {
          // L'adhésion est ancrée à la validation effective, jamais au jour d'un retry.
          const activatedAt = order.validated_at
            ? new Date(String(order.validated_at).replace(' ', 'T') + (String(order.validated_at).includes('Z') ? '' : 'Z'))
            : new Date()
          // Les échéances sont des dates civiles en heure de Maurice (UTC+4).
          const nextBilling = new Date(activatedAt.getTime() + 4 * 60 * 60 * 1000)
          nextBilling.setUTCDate(nextBilling.getUTCDate() + 30)
          const nextBillingStr = nextBilling.toISOString().substring(0, 10)
          await db.prepare(
            `UPDATE package_orders SET subscription_next_billing_date = ?, updated_at = datetime('now') WHERE id = ?`
          ).bind(nextBillingStr, orderId).run()
          console.log(`[activateAndReward-Rolling] next_billing_date initialisée: order=${orderId} next=${nextBillingStr}`)
        }
      }
    } catch (rollingErr: any) {
      // Non-bloquant
      console.error('[activateAndReward-Rolling] Erreur init next_billing_date:', rollingErr?.message)
    }
  }

  // 3c. Sync Dreamiles Luxia à l'activation (fire-and-forget)
  // Anciennes offres : forfait dreamiles_per_payment ; nouvelle gamme : dreamiles_rate × montant payé.
  // Exécuté APRÈS activation_done=1 — le paiement est déjà confirmé
  const prospectiveReward = await creditNewMemberDreamiles(db, 'purchase', orderId)
  await creditSynexDreamiles(db,orderId)
  const directWbcReward = isWbc(order.package_id)
    ? await hasDirectWbcDreamilesAward(db, orderId)
    : false
  if (!prospectiveReward && !directWbcReward && !(isWbc(order.package_id) && isUpgrade) &&
      (order.dreamiles_rate || order.dreamiles_per_payment) > 0) {
    try {
      // Nouvelle gamme : taux sur le montant réellement payé à l'entrée (hors frais annexes).
      // Anciennes offres : conserver exactement le montant forfaitaire historique.
      const drm = order.dreamiles_rate > 0
        ? Math.round(Number(isWbc(order.package_id) ? order.amount_eur : order.amount_usd || 0) * Number(order.dreamiles_rate))
        : Number(order.dreamiles_per_payment)
      const idemKey = `pkg_activation_${orderId}`

      // Vérifier idempotence locale (évite double crédit si activateAndReward appelé 2x)
      const already = await db.prepare(
        `SELECT id FROM dreamiles_transactions WHERE idempotency_key = ? LIMIT 1`
      ).bind(idemKey).first() as any

      if (!already) {
        // Init wallet si inexistant
        await db.prepare(
          `INSERT OR IGNORE INTO dreamiles_wallet (id, member_id) VALUES (lower(hex(randomblob(16))), ?)`
        ).bind(memberId).run()

        // Calculer expiration (24 mois)
        const expiresAt = new Date()
        expiresAt.setMonth(expiresAt.getMonth() + 24)

        // Journal, outbox and balance commit together. A duplicate key or a
        // maintenance barrier rolls back the balance too.
        await db.batch([
          db.prepare(`INSERT INTO dreamiles_transactions
             (id, member_id, type, dreamiles, usd_amount, description, expires_at, status, idempotency_key)
             VALUES (lower(hex(randomblob(16))), ?, 'credit', ?, ?, ?, ?, 'completed', ?)`)
            .bind(memberId, drm, drm, `Package activé — ${drm} Dreamiles`, expiresAt.toISOString(), idemKey),
          db.prepare(`UPDATE dreamiles_wallet SET dreamiles=dreamiles+?, total_earned=total_earned+?,
             updated_at=datetime('now') WHERE member_id=?`).bind(drm, drm, memberId)
        ])

        // Notifier Luxia (fire-and-forget)
        if (env) {
          syncToLuxia(
            env, order.email || '', drm, 'credit',
            `Package activé sur Leader Network`,
            idemKey
          ).catch(() => {})
        }

        console.log(`[activateAndReward-Luxia] ${drm} DRM crédités — member=${memberId} order=${orderId}`)
      }
    } catch (luxiaErr: any) {
      console.error('[activateAndReward-Luxia] Erreur crédit DRM (non bloquant):', luxiaErr?.message)
    }
  }

  // 4. BV — CDC §3.1 / §5.2 / §6 (upgrade différentiel)
  // RÈGLE BINAIRE : le membre acheteur NE reçoit PAS de BV dans l'arbre binaire (left/right).
  //   La propagation va UNIQUEMENT vers ses ancêtres.
  // Aucun BV personnel n'est crédité pour le propre achat du membre.
  // RÈGLE UPGRADE (§6) : lors d'un upgrade, seul le BV DIFFÉRENTIEL est propagé.
  //   BV effectif = upgrade_diff_bv si upgrade, sinon bv_value du package.
  //   Un différentiel nul ou négatif est invalide → pas de propagation.

  let bvAmount: number

  // ── Désactivation ancienne subscription lors d'un upgrade subscription ─────
  // Si le nouveau package est un abonnement (subscription), l'ancienne commande
  // subscription doit être annulée au moment de l'activation pour éviter
  // que les deux apparaissent comme "Abonnement actif" dans le frontend.
  if (isUpgrade && order.payment_mode === 'subscription') {
    try {
      await db.prepare(
        `UPDATE package_orders
         SET activation_done = 0,
             status = 'cancelled',
             rejection_reason = ?,
             updated_at = datetime('now')
         WHERE id = ? AND activation_done = 1 AND status = 'validated'`
      ).bind(
        `Supersédé par upgrade vers ${order.package_id}`,
        order.upgrade_from_package_id
      ).run()
      console.log(`[activateAndReward] Ancienne subscription ${order.upgrade_from_package_id} désactivée (upgrade vers ${order.package_id})`)
    } catch (err: any) {
      console.error('[activateAndReward] Désactivation ancienne subscription échouée (non bloquant):', err?.message)
    }
  }
  // ───────────────────────────────────────────────────────────────────────────

  if (isUpgrade && order.upgrade_diff_bv !== null && order.upgrade_diff_bv !== undefined) {
    // Upgrade : utiliser le BV différentiel pré-calculé à la création de la commande
    bvAmount = Math.max(0, order.upgrade_diff_bv)
    console.log(`[BV] Upgrade détecté — BV différentiel : ${bvAmount} (total package : ${order.pkg_catalog_bv})`)
  } else {
    // Achat : BV enregistrés sur la commande, sans relire un catalogue modifiable.
    bvAmount = Number(order.bv_value || 0)
  }

  if (bvAmount > 0) {
    // Les commandes historiques conservent leurs journaux et compteurs intacts.
    const eventId = `purchase-${orderId}`
    const alreadyEvent = await db.prepare(`SELECT id FROM bv_events WHERE id=?`).bind(eventId).first()
    const legacy = !alreadyEvent && (order.bv_propagated || await db.prepare(`SELECT id FROM bv_logs
      WHERE package_order_id=? AND bv_type='personal_purchase' AND member_id=? LIMIT 1`
    ).bind(orderId,memberId).first())
    if (!legacy) {
      if (!alreadyEvent) await createBVEvent(db,eventId,memberId,orderId,bvAmount,period)
      if (isUpgrade) await db.prepare(`UPDATE package_orders SET bv_snapshot=?,updated_at=datetime('now') WHERE id=?`).bind(bvAmount,orderId).run()
      await processBVEvent(db,eventId) // holding tank stays pending until placement
    }
  }

  // 5 + 6. Valorisation Recommandation + Fast Start — OPT: parallèles (indépendants)
  // Owner-approved USD nominal base: EUR 1000 at 10% gives USD 100; no FX debit.
  const commissionBase = isWbc(order.package_id) ? Number(order.amount_eur) :
    (isUpgrade ? (order.amount_usd || 0) : (order.pkg_catalog_price || 0))
  const sponsorId      = order.sponsor_id  // déjà dans order (JOIN members)

  await Promise.all([
    // 5. Valorisation Recommandation — non bloquante
    (async () => {
      try {
        await processRecommendationValo(db, memberId, commissionBase, order.pkg_direct_rate, orderId, period, 'purchase')
      } catch (err: any) {
        console.error('[activateAndReward] processRecommendationValo échoué (non bloquant):', err?.message || err)
      }
    })(),

    // 6. Fast Start Bonus — non bloquant
    (async () => {
      if (!sponsorId) return
      try {
        await initFastStart(db, sponsorId)
        await addFastStartBV(db, sponsorId, bvAmount, orderId)
        await checkFastStart(db, sponsorId)
      } catch (err: any) {
        console.error('[activateAndReward] Fast Start Bonus échoué (non bloquant):', err?.message || err)
      }
    })(),
  ])

  // 7. Rétroactivité même mois — recalcul bonus du membre acheteur
  //
  // RÈGLE MÉTIER : si le membre vient d'activer ou d'upgrader son package dans le
  // mois calendaire en cours, il peut désormais satisfaire des conditions
  // (package ≥ 1000$, catégorie cat-synex/cat-club) qui étaient bloquées avant.
  // On recalcule immédiatement ses bonus rayonnement et influence pour que les
  // filleuls qui ont atteint leur rang PLUS TÔT dans le mois lui soient crédités.
  //
  // IMPORTANT : await obligatoire — Cloudflare Workers tue les IIFE non-awaitées.
  try {
    await recalculBonusRetroactif(db, memberId, period)
  } catch (err: any) {
    console.error('[activateAndReward] Recalcul bonus rétroactif échoué (non bloquant):', err?.message || err)
  }

  // activation_done=1 déjà positionné avant les BV/commissions (voir ci-dessus)

  // Notifications + RankQueue — OPT: toutes en parallèle
  const finalTasks: Promise<any>[] = [
    createNotification(db, memberId, 'success', 'Package activé',
      `Votre package a été activé avec succès. ${bvAmount} BV ajoutés.`).catch(() => {}),
    db.prepare(
      `INSERT OR IGNORE INTO rank_queue (id, member_id, trigger_event, status)
       VALUES (?, ?, 'package_activation', 'pending')`
    ).bind(generateId(), memberId).run().catch(() => {}),
  ]

  // Notifier le sponsor si le membre est en Holding Tank
  if (order.in_holding_tank) {
    // OPT: infos membre + config délai en parallèle
    finalTasks.push((async () => {
      const [memberInfo, delayCfg] = await Promise.all([
        db.prepare(`SELECT first_name, last_name, unique_id, sponsor_id FROM members WHERE id = ?`).bind(memberId).first(),
        Promise.resolve(cfg('holding_tank_sponsor_days', '15')),
      ])
      const info = memberInfo as any
      if (!info?.sponsor_id) return
      const sponsorDays = parseInt(delayCfg, 10)

      await Promise.all([
        createNotification(
          db, info.sponsor_id, 'warning',
          ' Filleul à placer dans votre arbre !',
          `${info.first_name} ${info.last_name} (${info.unique_id}) vient de rejoindre via votre lien et attend son placement. ` +
          `Vous avez ${sponsorDays} jours pour le placer dans votre arbre binaire. ` +
          `Rendez-vous dans "Réservoir à placement" de votre espace membre.`
        ),
        db.prepare(
          `UPDATE holding_tank
           SET sponsor_deadline_at = datetime(created_at, '+'||(?) ||' days'),
               admin_can_place = 0,
               sponsor_notified = 1
           WHERE member_id = ? AND status = 'waiting'`
        ).bind(sponsorDays, memberId).run(),
      ])
    })().catch(() => {}))
  }

  await Promise.all(finalTasks)

  return { success: true, message: 'Activation et récompenses traitées avec succès' }
}

/**
 * Active ou renouvelle la licence d'un membre.
 * CDC v2 — A8 : +renewalDays depuis la date d'expiration existante si future (renouvellement cumulatif).
 * Prix et durée lus depuis compensation_config (aucun hardcode).
 *
 * @param linkedLicenseId  ID d'une finstrategia_license déjà en statut 'pending'
 *                         (créée lors de la commande package avec add_license=true).
 *                         Si null → crée une nouvelle entrée de licence active.
 */
async function activateLicense(db: D1Database, memberId: string, linkedLicenseId: string | null): Promise<void> {
  // Lire prix et durée depuis compensation_config (pas de hardcode)
  const cfgRows = await db.prepare(
    `SELECT key, value FROM compensation_config WHERE key IN ('license_price', 'license_renewal_days')`
  ).all() as any
  const cfgMap: Record<string, string> = {}
  for (const r of (cfgRows?.results || [])) cfgMap[r.key] = r.value
  const licensePrice   = parseFloat(cfgMap['license_price']        || '97')
  const renewalDays    = parseInt(cfgMap['license_renewal_days']    || '365', 10)

  const finalExpiry = await nextLicenseExpiry(db, memberId, renewalDays)

  if (linkedLicenseId) {
    // Mettre à jour la licence pending existante → active (créée lors de la commande)
    // Mettre à jour aussi le prix avec la valeur config actuelle
    await db.prepare(
      `UPDATE finstrategia_licenses
       SET status = 'active', price_usd = ?, starts_at = datetime('now'), expires_at = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).bind(licensePrice, finalExpiry.toISOString(), linkedLicenseId).run()
  } else {
    // Créer une nouvelle entrée de licence active (cas includes_license du package)
    await db.prepare(
      `INSERT INTO finstrategia_licenses (id, member_id, price_usd, status, expires_at)
       VALUES (?, ?, ?, 'active', ?)`
    ).bind(generateId(), memberId, licensePrice, finalExpiry.toISOString()).run()
  }

  // Activer la licence sur le membre
  await db.prepare(
    `UPDATE members SET
      license_active     = 1,
      license_expires_at = ?,
      updated_at         = datetime('now')
     WHERE id = ?`
  ).bind(finalExpiry.toISOString(), memberId).run()
}

/**
 * Recalcule et met à jour le statut d'un membre selon ses assets
 * AMI = package + licence
 * Client = package sans licence
 * Partenaire = licence sans package
 * Membre = rien
 */
export async function recalculateMemberStatus(db: D1Database, memberId: string): Promise<void> {
  const member = await db.prepare(`SELECT * FROM members WHERE id = ?`).bind(memberId).first() as any
  if (!member) return

  const hasPackage = await db.prepare(
    `SELECT id FROM package_orders
     WHERE member_id = ? AND status = 'validated'
       AND (payment_method!='admin_grant' OR (activation_done=1
         AND datetime(activated_at)<=datetime('now')
         AND (package_expires_at IS NULL OR datetime(package_expires_at)>datetime('now'))))
       AND package_id NOT IN (SELECT id FROM packages WHERE slug = 'licence')`
  ).bind(memberId).first()

  const hasLicense = member.license_active

  let newStatus: string
  if (hasPackage && hasLicense)       newStatus = 'AMI'
  else if (hasPackage && !hasLicense) newStatus = 'Client'
  else if (!hasPackage && hasLicense) newStatus = 'Partenaire'
  else                                newStatus = 'Membre'

  if (newStatus !== member.member_status) {
    await db.prepare(
      `UPDATE members SET member_status = ?, updated_at = datetime('now') WHERE id = ?`
    ).bind(newStatus, memberId).run()

    await createNotification(db, memberId, 'success', 'Statut mis à jour',
      `Votre statut est maintenant : ${newStatus}`)
  }
}

/** Resume only missing binary BV for one activated normal SYNEX purchase.
 * Commissions, VR, Fast Start, ranks, DreamMiles and package snapshots are not
 * readjusted here. Existing event/log keys make every retry a no-op.
 */
export async function recoverActivatedSynexPurchaseBV(db:D1Database,orderId:string) {
  const order=await db.prepare(`SELECT po.*,p.category_id,
      strftime('%Y-%m',COALESCE(po.validated_at,po.created_at),'+4 hours') AS event_period
    FROM package_orders po JOIN packages p ON p.id=po.package_id WHERE po.id=?`)
    .bind(orderId).first<any>()
  if(!order||order.category_id!=='cat-synex'||!SYNEX_DM[order.package_id]||
      order.product_type==='upgrade'||order.status!=='validated'||Number(order.activation_done)!==1)
    throw new Error('Achat SYNEX activé introuvable ou non conforme')
  const bvAmount=Number(order.bv_value)
  if(!Number.isFinite(bvAmount)||bvAmount<=0||!/^[0-9]{4}-[0-9]{2}$/.test(String(order.event_period||'')))
    throw new Error('Snapshot BV SYNEX initial invalide')
  const eventId=`purchase-${orderId}`
  const existing=await db.prepare(`SELECT id,status,bv_amount,period FROM bv_events WHERE id=?`)
    .bind(eventId).first<any>()
  if(existing&&(Number(existing.bv_amount)!==bvAmount||existing.period!==order.event_period))
    throw new Error('Événement BV SYNEX initial divergent')
  if(!existing){
    const legacy=Number(order.bv_propagated)===1||!!await db.prepare(`SELECT id FROM bv_logs
      WHERE package_order_id=? AND bv_type IN ('personal_purchase','propagated') LIMIT 1`)
      .bind(orderId).first()
    if(legacy)return {order_id:orderId,bv_amount:bvAmount,status:'already_propagated'}
    await createBVEvent(db,eventId,order.member_id,orderId,bvAmount,order.event_period)
  }
  await processBVEvent(db,eventId)
  const event=await db.prepare(`SELECT status FROM bv_events WHERE id=?`).bind(eventId).first<any>()
  if(!event)throw new Error('Reprise BV SYNEX initiale incomplète')
  return {order_id:orderId,bv_amount:bvAmount,status:event.status}
}

/**
 * Resume only the missing effects of one already-paid SYNEX upgrade.
 * No amount, rate, package, rank or historical row is recalculated: immutable
 * source/target snapshots and existing idempotency keys remain authoritative.
 */
export async function recoverSynexUpgradeEffects(db:D1Database,orderId:string,env?:any) {
  const order=await db.prepare(`SELECT po.*,p.category_id,p.direct_commission_rate AS pkg_direct_rate,
      m.sponsor_id,m.email,src.package_id AS source_package_id,
      sp.category_id AS source_category_id,
      COALESCE(src.price_usd,src.amount_usd) AS source_price_usd,src.bv_value AS source_bv
    FROM package_orders po JOIN packages p ON p.id=po.package_id
    JOIN members m ON m.id=po.member_id
    JOIN package_orders src ON src.id=po.upgrade_from_package_id AND src.member_id=po.member_id
    JOIN packages sp ON sp.id=src.package_id
    WHERE po.id=?`).bind(orderId).first<any>()
  if(!order||order.product_type!=='upgrade'||order.category_id!=='cat-synex'||order.source_category_id!=='cat-synex'||
      !SYNEX_DM[order.package_id]||!SYNEX_DM[order.source_package_id]||order.status!=='validated'||Number(order.activation_done)!==1)
    throw new Error('Upgrade SYNEX activé introuvable ou non conforme')
  const expectedAmount=Number(order.price_usd)-Number(order.source_price_usd)
  const expectedBv=Number(order.bv_value)-Number(order.source_bv)
  if(expectedAmount<=0||expectedBv<0||Math.round(expectedAmount*100)!==Math.round(Number(order.upgrade_diff_amount)*100)||
      Math.round(expectedAmount*100)!==Math.round(Number(order.amount_usd)*100)||
      Math.abs(expectedBv-Number(order.upgrade_diff_bv))>0.000001)
    throw new Error('Snapshots différentiels SYNEX incohérents')

  await creditSynexDreamiles(db,orderId)
  const period=getMauritiusDateStr().substring(0,7),eventId=`purchase-${orderId}`
  await createBVEvent(db,eventId,order.member_id,orderId,Number(order.upgrade_diff_bv),period)
  await db.prepare(`UPDATE package_orders SET bv_snapshot=COALESCE(bv_snapshot,?),updated_at=datetime('now') WHERE id=?`)
    .bind(Number(order.upgrade_diff_bv),orderId).run()
  await processBVEvent(db,eventId)
  await processRecommendationValo(db,order.member_id,Number(order.amount_usd),order.pkg_direct_rate,orderId,period,'purchase')
  if(order.sponsor_id){
    await initFastStart(db,order.sponsor_id)
    await addFastStartBV(db,order.sponsor_id,Number(order.upgrade_diff_bv),orderId)
    await checkFastStart(db,order.sponsor_id)
  }
  const [event,award,commission]=await Promise.all([
    db.prepare(`SELECT status FROM bv_events WHERE id=?`).bind(eventId).first<any>(),
    db.prepare(`SELECT amount_minor FROM synex_dreamiles_awards WHERE order_id=?`).bind(orderId).first<any>(),
    db.prepare(`SELECT id,amount FROM commissions WHERE type='valorisation_recommandation' AND source_member_id=? AND reference_order_id=?`)
      .bind(order.member_id,orderId).first<any>(),
  ])
  if(!event||event.status!=='completed'||!award)throw new Error('Reprise SYNEX incomplète')
  return {order_id:orderId,bv_diff:Number(order.upgrade_diff_bv),dreamiles_minor:Number(award.amount_minor),commission:commission||null}
}

// ── VALORISATION RECOMMANDATION ───────────────────────────────

/**
 * Valorisation Recommandation — CDC v2 A5 (révisé)
 *
 * Règles :
 * - Déclenchée à CHAQUE achat initial de package d'un filleul DIRECT (pas seulement son premier package)
 * - Les renouvellements mensuels d'abonnement sont toujours exclus
 * - Upgrades inclus : commission calculée sur le différentiel payé (amount_usd)
 * - Taux = direct_commission_rate du package si > 0,
 *          sinon recommendation_pct global (défaut 10%)
 *          sinon statuts qualifiants = recommendation_eligible_statuses config
 * - Plafond configurable recommendation_cap_usd par commission (0 = illimité)
 * - Idempotence par orderId : une seule VR par commande (pas par filleul)
 * - Sponsor doit avoir license_active = 1 ET statut dans recommendation_eligible_statuses
 * - Payée en pending wallet (règle 14j + M+1)
 */
export async function processRecommendationValo(
  db: D1Database,
  memberId: string,
  packagePrice: number,
  pkgDirectRate: number | null | undefined,
  orderId: string,
  period: string,
  sourceKind: 'purchase' | 'renewal' = 'purchase'
): Promise<void> {
  // La VR rémunère l'achat initial ou l'upgrade, jamais les échéances mensuelles.
  // Cette garde est volontairement placée avant toute lecture ou écriture financière.
  if (sourceKind !== 'purchase') return

  // 1. Bonus activé globalement ?
  const enabled = await isBonusEnabled(db, 'recommendation_enabled')
  if (!enabled) return

  // 2. Récupérer le sponsor du filleul
  const member = await db.prepare(
    `SELECT sponsor_id FROM members WHERE id = ?`
  ).bind(memberId).first() as any
  if (!member?.sponsor_id) return

  // 3. Statuts qualifiants (configurable — défaut : Partenaire,AMI)
  const eligibleStatusesStr = await getConfigStr(db, 'recommendation_eligible_statuses', 'Partenaire,AMI')
  const eligibleStatuses    = eligibleStatusesStr.split(',').map(s => s.trim()).filter(Boolean)
  const placeholders        = eligibleStatuses.map(() => '?').join(',')

  const sponsor = await db.prepare(
    `SELECT * FROM members
     WHERE id = ? AND license_active = 1 AND member_status IN (${placeholders})`
  ).bind(member.sponsor_id, ...eligibleStatuses).first() as any
  if (!sponsor) return

  // 4. Idempotence stricte par orderId — une seule VR par commande
  const alreadyPaid = await db.prepare(
    `SELECT id FROM commissions
     WHERE type = 'valorisation_recommandation'
       AND source_member_id = ?
       AND reference_order_id = ?`
  ).bind(memberId, orderId).first()
  if (alreadyPaid) return

  // 5. Taux : direct_commission_rate du package (prioritaire) ou taux global
  let pct: number
  if (pkgDirectRate !== null && pkgDirectRate !== undefined && pkgDirectRate > 0) {
    pct = pkgDirectRate
  } else {
    pct = await getConfigPct(db, 'recommendation_pct', 10)
  }

  // 6. Plafond par commission directe, sans cumul entre filleuls ni mois.
  // Une valeur absente désactive le plafond ; une valeur corrompue bloque le crédit.
  const capValue = await getConfigStr(db, 'recommendation_cap_usd', '0')
  const cap = Number(capValue)
  if (!Number.isFinite(cap) || cap < 0) throw new Error('Plafond VR invalide')
  const bonus = calculateRecommendationAmount(packagePrice, pct, cap)
  if (bonus <= 0) return

  // 7. INSERT commission + pending wallet
  const recoCommId = generateId()
  await db.prepare(
    `INSERT INTO commissions
       (id, member_id, type, amount, description, period, source_member_id, reference_order_id, status)
     VALUES (?, ?, 'valorisation_recommandation', ?, ?, ?, ?, ?, 'approved')`
  ).bind(
    recoCommId, sponsor.id, bonus,
    `Valorisation Recommandation ${pct}% — filleul (commande ${orderId.substring(0, 8)}…)`,
    period, memberId, orderId
  ).run()

  // IMPORTANT : recoCommId partagé → pending_wallet_entry liée à la commission (traçabilité)
  // reference_id = recoCommId pour traçabilité JOIN dans /api/members/transactions
  await walletOperation(db, sponsor.id, bonus, 'pending', 'valorisation_recommandation', undefined, recoCommId)
  await creditPendingWallet(db, sponsor.id, recoCommId, 'valorisation_recommandation', period, bonus)

  await createNotification(db, sponsor.id, 'commission', 'Valorisation Recommandation reçue',
    `Vous avez reçu ${bonus.toFixed(2)}$ (${pct}%) de valorisation pour l'achat de votre filleul. Versement sous 14j dans votre wallet.`)
}

// 0 = aucun plafond. Appliquer au montant de chaque commande, jamais au cumul.
export function calculateRecommendationAmount(base: number, pct: number, cap: number): number {
  if (![base, pct, cap].every(Number.isFinite) || base < 0 || pct < 0 || cap < 0)
    throw new Error('Paramètres VR invalides')
  const calculated = base * (pct / 100)
  return cap > 0 ? Math.min(calculated, cap) : calculated
}

// ── FAST START BONUS ──────────────────────────────────────────

/**
 * Initialise le Fast Start sur le membre LUI-MÊME à son inscription.
 *
 * Règle CDC corrigée :
 * - La fenêtre de 30j part de created_at du membre (date d'inscription),
 *   pas du moment où son premier filleul achète.
 * - Un membre a 30j DEPUIS SON INSCRIPTION pour accumuler les BV
 *   de ses filleuls directs et atteindre un palier.
 * - Idempotent : si fast_start_start_date déjà renseigné, ne fait rien.
 *
 * Appelé à la création du compte (handler inscription) ET en fallback
 * dans activateAndReward si jamais non initialisé.
 */
export async function initFastStart(db: D1Database, memberId: string): Promise<void> {
  const member = await db.prepare(
    `SELECT fast_start_start_date, created_at FROM members WHERE id = ?`
  ).bind(memberId).first() as any

  if (!member?.fast_start_start_date) {
    // Fenêtre = à partir de la date d'inscription du membre lui-même
    const startDate = member?.created_at || new Date().toISOString()
    await db.prepare(
      `UPDATE members SET fast_start_start_date = ?, fast_start_completed = 0 WHERE id = ?`
    ).bind(startDate, memberId).run()
  }
}

/**
 * Incrémente fast_start_bv chez le SPONSOR lorsqu'un filleul direct achète.
 *
 * Règles CDC :
 * - Le Fast Start se génère uniquement sur les volumes des filleuls DIRECTS du sponsor
 * - Le sponsor doit avoir license_active = 1 pour accumuler des BV Fast Start
 * - N'accumule que dans la fenêtre des 30j depuis l'inscription du sponsor (created_at)
 *
 * IDEMPOTENCE : orderId obligatoire — si cet order a déjà contribué au Fast Start
 * du sponsor (bv_logs personal_purchase existant), on skip pour éviter les doublons
 * dus aux retries D1 auto-commit.
 */
export async function addFastStartBV(db: D1Database, sponsorId: string, bvAmount: number, orderId?: string): Promise<void> {
  const member = await db.prepare(
    `SELECT fast_start_start_date, fast_start_completed, license_active FROM members WHERE id = ?`
  ).bind(sponsorId).first() as any

  if (!member?.fast_start_start_date || member.fast_start_completed) return

  // FS-B : le sponsor doit avoir une licence active pour accumuler
  if (!member.license_active) return

  const startDate = new Date(member.fast_start_start_date)
  const now       = new Date()
  const diffDays  = (now.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)
  const maxDays   = await getConfigPct(db, 'fast_start_days', 30)

  // N'accumuler que dans la fenêtre des 30 jours depuis l'inscription
  if (diffDays > maxDays) return

  // Résoudre l'acheteur réel de l'order UNE SEULE FOIS (réutilisé par les deux guards suivants)
  let realBuyerId: string | null = null
  if (orderId) {
    const orderOwner = await db.prepare(
      `SELECT member_id FROM package_orders WHERE id = ?`
    ).bind(orderId).first() as any
    realBuyerId = orderOwner?.member_id ?? null
  }

  // GUARD ANTI-SELF-SPONSOR — bloquer si l'order appartient au sponsor lui-même.
  // Cas réel : sponsor_id était mal configuré (pointait sur le membre lui-même) avant
  // correction DB → addFastStartBV(sponsorId=acheteur) créditait ses propres BV à
  // son propre fast_start. Ce guard rend cette corruption impossible à l'avenir.
  if (realBuyerId && realBuyerId === sponsorId) {
    console.warn(`[FastStart] SELF-SPONSOR BLOQUÉ — order=${orderId} appartient au sponsor=${sponsorId} lui-même, BV ignorés`)
    return
  }

  // GUARD IDEMPOTENCE — vérifier via bv_logs 'fast_start_contribution' dédié
  // (pas 'personal_purchase' qui est écrit AVANT cet appel → évite skip systématique)
  if (orderId) {
    const alreadyContributed = await db.prepare(
      `SELECT id FROM bv_logs
       WHERE package_order_id = ? AND bv_type = 'fast_start_contribution' AND member_id = ? LIMIT 1`
    ).bind(orderId, sponsorId).first()
    if (alreadyContributed) {
      console.warn(`[FastStart] IDEMPOTENCE — order=${orderId} déjà contribué au fast_start_bv de sponsor=${sponsorId}`)
      return
    }
  }

  // Enregistrer la contribution Fast Start dans bv_logs (idempotence future)
  // NOTE : on omet created_at → le DEFAULT (datetime('now')) s'applique côté SQLite
  // (passer datetime('now') via bind ne fonctionne pas sous miniflare D1)
  if (orderId) {
    // source_member_id = le filleul qui a acheté (realBuyerId déjà résolu ci-dessus)
    const sourceId = realBuyerId ?? sponsorId
    await db.prepare(
      `INSERT OR IGNORE INTO bv_logs (id, member_id, source_member_id, bv_amount, bv_type, package_order_id, propagated, period)
       VALUES (?, ?, ?, ?, 'fast_start_contribution', ?, 0, ?)`
    ).bind(`fs-${orderId}-${sponsorId}`, sponsorId, sourceId, bvAmount, orderId, getMauritiusDateStr().substring(0, 7)).run()
  } else {
    throw new Error('orderId requis pour le Fast Start idempotent')
  }

  console.log(`[FastStart] +${bvAmount} BV ajoutés au fast_start_bv de sponsor=${sponsorId} (order=${orderId})`)
}

/**
 * Vérifie et attribue le Fast Start Bonus — UNE SEULE FOIS au palier MAX atteint.
 *
 * Règles CDC :
 * - Source BV : cumul des BV des filleuls directs (fast_start_bv), jamais le propre volume
 * - Période   : 30 premiers jours suivant l'adhésion du sponsor
 * - Unicité   : un seul bonus déclenché, au palier le plus élevé atteint
 * - Si la période expire sans bonus → marquer completed sans paiement
 */
export async function checkFastStart(db: D1Database, memberId: string): Promise<void> {
  const member = await db.prepare(`SELECT * FROM members WHERE id = ?`).bind(memberId).first() as any

  if (!member?.fast_start_start_date || member.fast_start_completed) return

  const startDate = new Date(member.fast_start_start_date)
  const now       = new Date()
  const diffDays  = (now.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)

  // Vérifier si Fast Start activé globalement
  const enabled = await isBonusEnabled(db, 'fast_start_enabled')
  if (!enabled) return

  // Durée configurée (défaut 30j)
  const maxDays = await getConfigPct(db, 'fast_start_days', 30)

  if (diffDays > maxDays) {
    // Période expirée → fermer sans paiement
    await db.prepare(`UPDATE members SET fast_start_completed = 1 WHERE id = ?`).bind(memberId).run()
    return
  }

  // BV cumulé des filleuls directs pendant la fenêtre Fast Start
  const fastStartBV = member.fast_start_bv || 0
  if (fastStartBV <= 0) return

  // ── RÈGLE CDC Fast Start ──────────────────────────────────────
  // Le membre reçoit UNIQUEMENT le bonus du palier MAX atteint.
  // Pas de cumul de paliers. Exemple :
  //   0 → 5040 BV : reçoit 300$ (palier 5000), PAS 50$+150$+300$
  //   0 → 1800 BV : reçoit 50$ (palier 1500)
  //   puis monte à 3200 BV : reçoit 100$ supplémentaires (delta 150$-50$)
  //
  // Mécanisme : on calcule le montant total dû (= bonus du palier max),
  // on soustrait ce qui a déjà été versé (somme des commissions fast_start
  // non annulées), et on verse uniquement le DELTA.
  // Si le delta ≤ 0 → rien à faire (palier déjà payé ou dépassé).

  // Sélectionner tous les paliers en DESC pour trouver le plus haut atteint
  const paliers = await db.prepare(
    `SELECT * FROM fast_start_config ORDER BY bv_threshold DESC`
  ).all()

  // Trouver le palier max atteint
  let bestPalier: any = null
  for (const palier of paliers.results as any[]) {
    if (fastStartBV >= (palier as any).bv_threshold) {
      bestPalier = palier
      break // DESC → premier qui passe = le plus haut
    }
  }
  if (!bestPalier) return // Aucun palier atteint

  const maxThreshold = bestPalier.bv_threshold
  const maxBonus     = bestPalier.bonus_amount
  const period       = new Date().toISOString().substring(0, 7)

  // Montant total déjà versé en fast_start (commissions non annulées)
  const alreadyPaidRow = await db.prepare(
    `SELECT COALESCE(SUM(amount), 0) as total
     FROM commissions
     WHERE member_id = ? AND type = 'fast_start' AND status != 'cancelled'`
  ).bind(memberId).first() as any
  const alreadyPaid = alreadyPaidRow?.total ?? 0

  // Delta à verser = bonus palier max - déjà reçu
  const delta = maxBonus - alreadyPaid
  if (delta <= 0) return // Palier max déjà entièrement payé

  // FS-C : commissionId unique partagé entre INSERT et creditPendingWallet
  const fsCommId = generateId()

  await db.prepare(
    `INSERT INTO commissions (id, member_id, type, amount, description, period, status)
     VALUES (?, ?, 'fast_start', ?, ?, ?, 'approved')`
  ).bind(
    fsCommId, memberId, delta,
    `Fast Start Bonus — palier ${maxThreshold} BV (${maxBonus}$)`, period
  ).run()

  // → Pending wallet (règle 14j + M+1)
  await walletOperation(db, memberId, delta, 'pending', 'fast_start')
  await creditPendingWallet(db, memberId, fsCommId, 'fast_start', period, delta)

  await createNotification(db, memberId, 'commission', 'Fast Start Bonus !',
    `Félicitations ! Palier ${maxThreshold} BV atteints en Fast Start. Bonus : ${delta}$. Versement sous 14j dans votre wallet.`)

  console.log(`[FastStart] Palier ${maxThreshold} BV — delta ${delta}$ versé à membre=${memberId} (total dû=${maxBonus}$, déjà reçu=${alreadyPaid}$)`)

  // NE PAS marquer completed ici — le widget reste visible jusqu'à la fin des 30j
  // fast_start_completed = 1 est positionné UNIQUEMENT à l'expiration (diffDays > maxDays)
}

// ── COMMISSIONS MENSUELLES ────────────────────────────────────

/**
 * Orchestre le calcul complet des commissions du mois M
 * Appelé le 1er du mois à 02h00
 *
 * FIX B7 — Verrou anti-double-calcul via table monthly_validations
 * FIX B1 — Cap appliqué AVANT la création des commissions d'Influence
 * FIX B2 — Influence calculée sur la prime NETTE validée du filleul
 * FIX B3 — Rayonnement calculé sur la prime RÉELLE du direct ce mois
 * FIX B5 — Crédit Croissance inséré dans table credit_croissance
 * FIX B6 — Abondement RS crédité en commission supplémentaire
 *
 * Ordre de priorité sur le plafond mensuel :
 *   1. Prime de Leadership (nette, après déductions)
 *   2. Bonus d'Influence (5 niveaux sponsor)
 *   3. Bonus de Rayonnement (Captain+ / Pinnacle)
 */
export async function processMonthlyCommissions(
  db: D1Database,
  period: string
): Promise<{ processed: number; skipped: number; alreadyDone: number }> {
  // Counters and prior monthly locks have not been reconciled. Never insert
  // a validation lock or pay a commission from an unapproved historical month.
  const enabled = await getConfigStr(db, 'leadership_monthly_enabled', 'false')
  if (enabled !== 'true') throw new Error('Commissions Leadership en pause dans Config MLM → Rangs & Primes')
  const immediate = await db.prepare(`SELECT 1 FROM leadership_immediate_awards WHERE period=? LIMIT 1`)
    .bind(period).first()
  if (immediate) throw new Error('Primes immédiates présentes : clôture historique interdite sans rapprochement')
  const approved = await db.prepare(`SELECT value FROM system_config WHERE key='bv_monthly_approved_period'`).first() as any
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || period < '2026-10' ||
      approved?.value !== period || period >= getMauritiusDateStr().substring(0,7))
    throw new Error('Clôture mensuelle bloquée : période prospective terminée et autorisation explicite requises')

  // Refuser une nouvelle clôture si une exécution précédente s'est arrêtée
  // entre le claim et la création de l'échéancier : examen humain requis.
  const interrupted = await db.prepare(`SELECT COUNT(*) AS cnt FROM leadership_monthly_awards a
    LEFT JOIN commissions c ON c.id=a.commission_id
    LEFT JOIN pending_wallet_entries p ON p.commission_id=c.id
    WHERE a.period=? AND (a.commission_id IS NULL OR c.id IS NULL OR
      (c.amount>0 AND p.id IS NULL))`).bind(period).first() as any
  if (interrupted?.cnt) throw new Error(`Clôture suspendue : ${interrupted.cnt} commission(s) Leadership incomplète(s) à examiner`)

  // FIX B7 — Compter ceux déjà traités ce mois
  const alreadyDoneCount = await db.prepare(
    `SELECT COUNT(*) as cnt FROM monthly_validations WHERE period = ?`
  ).bind(period).first() as any
  const prospectiveStart = await leadershipLaunchAt(db)

  const members = await db.prepare(
    `SELECT m.* FROM members m
     WHERE m.license_active = 1
       AND m.member_status IN ('AMI','Partenaire')
       AND m.current_rank IS NOT NULL
       AND m.current_rank != 'none'`
  ).all()

  let processed = 0
  let skipped   = 0

  for (const member of members.results as any[]) {
    if (prospectiveStart && period >= prospectiveStart.substring(0,7) &&
        !await isProspectiveMember(db,member.id,prospectiveStart)) { skipped++; continue }
    // Ne jamais remplacer une attribution existante, même pending (choix 2.A),
    // ni une validation mensuelle historique. Les anciennes attributions d'octobre
    // restent telles quelles, y compris lorsqu'une prime a été annulée.
    const prior = await db.prepare(`SELECT id FROM commissions WHERE member_id=?
      AND period=? AND type='prime_leadership' LIMIT 1`).bind(member.id, period).first()
    if (prior) { skipped++; continue }
    const historicalValidation = await db.prepare(`SELECT leadership_prime FROM monthly_validations
      WHERE member_id=? AND period=?`).bind(member.id,period).first() as any
    if (Number(historicalValidation?.leadership_prime || 0) > 0) { skipped++; continue }

    // Validation mensuelle obligatoire — retourne le rang mensuel effectif ou null
    const effectiveRank = await checkMonthlyQualification(db, member.id, member, period)
    if (!effectiveRank) { skipped++; continue }

    // ── Règle Administrator : commission unique à vie ────────────
    // La prime Administrator ne peut être versée qu'une seule fois dans toute la vie du membre.
    // Elle est bloquée si :
    //   (A) le rang à vie du membre est Manager ou plus (il a déjà dépassé ce rang), OU
    //   (B) il a déjà reçu une commission Administrator dans le passé.
    if (effectiveRank === 'Administrator' &&
        await getConfigStr(db, 'leadership_administrator_once', 'true') !== 'false') {
      // Le plafond de titre est vérifié par checkMonthlyQualification ; un
      // ancien Administrator peut atteindre Manager sans perdre son droit unique.
      // Déjà attribué une fois dans l'historique, y compris en attente :
      const alreadyPaid = await db.prepare(
        `SELECT id FROM commissions
         WHERE member_id = ? AND type = 'prime_leadership'
           AND (rank_at_time = 'Administrator' OR description LIKE 'Prime de Leadership Administrator%')
         LIMIT 1`
      ).bind(member.id).first()
      if (alreadyPaid) { skipped++; continue }
    }
    // ────────────────────────────────────────────────────────────

    // La prime est calculée au taux du rang mensuel effectif (peut être inférieur au rang réel)
    const rankConfig = await db.prepare(
      `SELECT * FROM rank_config WHERE rank_name = ?`
    ).bind(effectiveRank).first() as any
    if (!rankConfig) { skipped++; continue }

    // Ne jamais ajouter une nouvelle prime après une phase bonus terminée :
    // ses sponsors seraient sinon privés d'Influence/Rayonnement sur ce direct.
    const bonusPhase = await db.prepare(`SELECT value FROM system_config WHERE key=?`)
      .bind(`leadership_bonus_phase_${period}`).first() as any
    if (bonusPhase?.value) throw new Error(`Clôture ${period} déjà engagée : nouvelle prime après phase bonus interdite ; contrôle humain requis`)

    // Claim atomique distinct de monthly_validations (qui sert aussi aux
    // bonus Influence/Rayonnement). Une erreur ultérieure fige le dossier
    // pour vérification manuelle, plutôt que de risquer un double wallet.
    const claim = await db.prepare(`INSERT OR IGNORE INTO leadership_monthly_awards
      (member_id,period,rank_name) VALUES (?,?,?)`)
      .bind(member.id,period,effectiveRank).run()
    if (!claim.meta.changes) { skipped++; continue }

    const cap       = rankConfig.monthly_cap   || 0
    const grossPrime = rankConfig.monthly_prime || 0

    // ── Config CC / RS ───────────────────────────────────────
    const ccPct    = await getConfigPct(db, 'credit_croissance_pct', 20)
    const rsPct    = await getConfigPct(db, 'reserve_strategique_pct', 10)
    const ccEnabled = await isBonusEnabled(db, 'credit_croissance_enabled')
    const rsEnabled = await isBonusEnabled(db, 'reserve_strategique_enabled')
    const ccMinRank = await getConfigStr(db, 'credit_croissance_rank', 'Leader')
    const rsMinRank = await getConfigStr(db, 'reserve_strategique_rank', 'Mentor')

    // RS / CC eligibility basée sur le rang effectif (pas le rang réel)
    const memberRankIdx = getRankIndex(effectiveRank)

    // RS — prélevée sur la prime brute (Mentor → President inclus, Director+ exclus)
    const rsEligible = rsEnabled
      && memberRankIdx >= getRankIndex(rsMinRank)
      && memberRankIdx < getRankIndex('Director')
    const reserveStrategiqueAmt = rsEligible ? grossPrime * (rsPct / 100) : 0

    // CC — additionnel, calculé sur la prime brute, puis plafonné à cc_cap (défaut 5000$)
    const ccCapRaw2  = await getConfigPct(db, 'credit_croissance_cap', 5000)
    const ccCap2     = ccCapRaw2 > 0 ? ccCapRaw2 : 5000
    const ccAmtRaw2  = (ccEnabled && memberRankIdx >= getRankIndex(ccMinRank))
      ? grossPrime * (ccPct / 100) : 0
    // Solde CC actuel (on exclut les entrées du même mois qui seront recalculées)
    const ccBalRow2 = await db.prepare(
      `SELECT COALESCE(SUM(amount - used_amount), 0) as bal
       FROM credit_croissance
       WHERE member_id = ? AND status IN ('held','available') AND period != ?`
    ).bind(member.id, period).first() as any
    const ccCurrentBal2    = ccBalRow2?.bal ?? 0
    // CC cible = min(CC calculé, cap absolu) — même logique que §2 du flux upgrade
    const creditCroissanceAmt = Math.min(ccAmtRaw2, ccCap2)

    // Prime NETTE versée au membre = prime brute − prélèvement RS
    const primeACreer = Math.min(grossPrime - reserveStrategiqueAmt, cap)
    let   remainingCap = cap - primeACreer

    // ── ÉTAPE 1 : Prime de Leadership INTÉGRALE ────────────
    const primeCommId = generateId()
    await db.prepare(
      `INSERT INTO commissions
        (id, member_id, type, amount, description, period, rank_at_time, status)
       VALUES (?, ?, 'prime_leadership', ?, ?, ?, ?, 'pending')`
    ).bind(primeCommId, member.id, primeACreer,
      `Prime de Leadership ${effectiveRank}${effectiveRank !== member.current_rank ? ` (rang réel: ${member.current_rank})` : ''} — ${period}`,
      period, effectiveRank
    ).run()
    await db.prepare(`UPDATE leadership_monthly_awards SET commission_id=?
      WHERE member_id=? AND period=?`).bind(primeCommId,member.id,period).run()

    // ── Crédit de Croissance ADDITIONNEL ───────────────────
    // Logique rang le plus haut du mois : on ne verse que le delta par rapport
    // à ce qui a déjà été accordé ce mois (annulation rétroactive si rang inférieur existait)
    // SOURCE DE VÉRITÉ : credit_croissance (entrées actives held/available) et non
    // cc_transactions SUM qui cumule les crédits annulés → débit excessif corrigé
    if (creditCroissanceAmt > 0) {
      const prevCCRow = await db.prepare(
        `SELECT COALESCE(SUM(amount - used_amount), 0) as total
         FROM credit_croissance
         WHERE member_id = ? AND period = ? AND status IN ('held','available')`
      ).bind(member.id, period).first() as any
      const alreadyCC = prevCCRow?.total ?? 0
      const deltaCC   = creditCroissanceAmt - alreadyCC

      if (deltaCC > 0) {
        // Durée de validité configurable (défaut 3 mois)
        const ccValidityMonths = await getConfigPct(db, 'credit_croissance_validity_months', 3)
        const availableAt = getNextMonthStart(period) + ' 00:00:00'
        const expiresAt   = (() => {
          const d = new Date(getNextMonthStart(period))
          d.setMonth(d.getMonth() + ccValidityMonths)
          return d.toISOString().replace('T',' ').substring(0,19)
        })()

        const ccEntryId = generateId()
        const ccCommId  = generateId()

        // Journal débit — lire solde AVANT expiration (ordre important)
        if (alreadyCC > 0) {
          const balBeforeUpgrade = await getCCBalance(db, member.id)
          // Annuler les entrées CC précédentes du même mois (rang inférieur)
          await db.prepare(
            `UPDATE credit_croissance SET status = 'expired',
               updated_at = datetime('now')
             WHERE member_id = ? AND period = ? AND status IN ('held','available')`
          ).bind(member.id, period).run()
          await db.prepare(
            `INSERT INTO cc_transactions (id, member_id, type, amount, balance_after, label, reference_id, reference_type, period)
             VALUES (?, ?, 'debit', ?, ?, ?, ?, 'upgrade_cancel', ?)`
          ).bind(generateId(), member.id, alreadyCC,
            Math.max(0, balBeforeUpgrade.total - alreadyCC),
            `Remplacement — Crédit de Croissance rang précédent annulé suite à la promotion ${member.current_rank}`,
            ccEntryId, period).run()
        }

        // Table credit_croissance (avec expiration)
        await db.prepare(
          `INSERT INTO credit_croissance
            (id, member_id, amount, used_amount, period, source_commission_id,
             available_at, expires_at, status)
           VALUES (?, ?, ?, 0, ?, ?, ?, ?, 'held')`
        ).bind(ccEntryId, member.id, creditCroissanceAmt, period, primeCommId,
          availableAt, expiresAt).run()

        // Commission non retirable — traçabilité dans l'historique commissions
        await db.prepare(
          `INSERT INTO commissions (id, member_id, type, amount, description, period, status)
           VALUES (?, ?, 'credit_croissance', ?, ?, ?, 'non_withdrawable')`
        ).bind(ccCommId, member.id, creditCroissanceAmt,
          `Crédit de Croissance — Leadership ${effectiveRank} ${period}`, period).run()

        // Journal CC (balance_after via getCCBalance = source de vérité)
        const balAfterCC = await getCCBalance(db, member.id)
        await db.prepare(
          `INSERT INTO cc_transactions
            (id, member_id, type, amount, balance_after, label, reference_id, reference_type, period)
           VALUES (?, ?, 'credit', ?, ?, ?, ?, 'credit_croissance', ?)`
        ).bind(generateId(), member.id, creditCroissanceAmt,
          balAfterCC.total,
          `Crédit de Croissance — Prime Leadership ${effectiveRank} (${period}) · Disponible le 1er ${getMonthName(availableAt)} · Valable ${ccValidityMonths} mois`,
          ccEntryId, period).run()
      }
    }

    // ── Réserve Stratégique — prélevée sur la prime brute (Mentor → President) ──
    // reserveStrategiqueAmt = prélèvement 10% sur grossPrime (déjà déduit de primeACreer)
    // abondement = compagnie ajoute le MÊME % sur la prime brute (pas sur rsAmt)
    //   ex. Mentor : rsAmt=300$ (10%×3000), abond=300$ (10%×3000) → total=600$
    //   ex. Executive : rsAmt=1200$ (10%×12000), abond=2400$ (20%×12000) → total=3600$
    // locked_until = date exacte d'aujourd'hui + 3 ans
    if (reserveStrategiqueAmt > 0) {
      const abondementRate = await getAbondementRate(db, member.current_rank)
      const abondementAmt  = grossPrime * abondementRate  // % appliqué sur la prime brute
      const totalRS        = reserveStrategiqueAmt + abondementAmt  // épargne + abondement

      const lockedUntil = new Date()
      lockedUntil.setFullYear(lockedUntil.getFullYear() + 3)  // +3 ans exacts depuis aujourd'hui

      // Annulation rétroactive — RS du même mois (rang inférieur atteint précédemment)
      const prevRSRow2 = await db.prepare(
        `SELECT COALESCE(SUM(amount), 0) as total
         FROM reserve_strategique
         WHERE member_id = ? AND period = ? AND status = 'locked'`
      ).bind(member.id, period).first() as any
      const alreadyRS2 = prevRSRow2?.total ?? 0

      if (alreadyRS2 > 0) {
        // Annuler les entrées RS précédentes du même mois
        await db.prepare(
          `UPDATE reserve_strategique SET status = 'cancelled'
           WHERE member_id = ? AND period = ? AND status = 'locked'`
        ).bind(member.id, period).run()
        // Annuler les commissions RS précédentes du même mois
        await db.prepare(
          `UPDATE commissions SET status = 'cancelled'
           WHERE member_id = ? AND period = ? AND type = 'reserve_strategique' AND status = 'locked'`
        ).bind(member.id, period).run()
        // Décrémenter le compteur members.reserve_strategique
        await db.prepare(
          `UPDATE members SET reserve_strategique = MAX(0, reserve_strategique - ?) WHERE id = ?`
        ).bind(alreadyRS2, member.id).run()
      }

      await db.prepare(
        `INSERT INTO reserve_strategique
          (id, member_id, amount, period, locked_until, abondement_rate, status)
         VALUES (?, ?, ?, ?, ?, ?, 'locked')`
      ).bind(generateId(), member.id, totalRS, period,
        lockedUntil.toISOString().substring(0, 10), abondementRate).run()

      await db.prepare(
        `UPDATE members SET reserve_strategique = reserve_strategique + ? WHERE id = ?`
      ).bind(totalRS, member.id).run()

      // Commission RS (non retirable — traçabilité) avec détail du prélèvement
      await db.prepare(
        `INSERT INTO commissions (id, member_id, type, amount, description, period, status)
         VALUES (?, ?, 'reserve_strategique', ?, ?, ?, 'locked')`
      ).bind(generateId(), member.id, totalRS,
        `Réserve Stratégique ${period} — prélèvement ${reserveStrategiqueAmt.toFixed(2)}$ + abondement ${(abondementRate*100).toFixed(0)}% (${abondementAmt.toFixed(2)}$) — libération ${lockedUntil.toISOString().substring(0,10)}`,
        period).run()
    }

    // Influence puis Rayonnement sont calculés APRÈS toutes les primes
    // Leadership : le sponsor doit voir la prime réelle de chaque direct.

    // ── MISE À JOUR VERROU avec les vrais montants (FIX B7 v2) ─
    await db.prepare(
      `INSERT INTO monthly_validations (member_id,period,leadership_prime)
       VALUES (?,?,?) ON CONFLICT(member_id,period)
       DO UPDATE SET leadership_prime=excluded.leadership_prime`
    ).bind(member.id, period, primeACreer).run()

    // ── CRÉDITER PENDING WALLET (règle 14j + M+1) ─────────────
    if (primeACreer > 0) {
      await walletOperation(db, member.id, primeACreer, 'pending', 'prime_leadership')
      await creditPendingWallet(db, member.id, primeCommId, 'prime_leadership', period, primeACreer)
    }

    const nextMonthStart = getNextMonthStart(period)
    await createNotification(db, member.id, 'commission', 'Commissions calculées',
      `Vos commissions de ${period} ont été calculées : ${primeACreer.toFixed(2)}$. Versement en attente (14j après rang + à partir du 1er ${getMonthName(nextMonthStart)}).`)

    processed++
  }

  // Phase 2 : toutes les commissions monétaires Leadership de la période sont
  // maintenant présentes. Une seule exécution des bonus est autorisée ; un run
  // interrompu reste bloqué pour contrôle humain (jamais de double wallet).
  const newAwards = await db.prepare(`SELECT COUNT(*) AS cnt FROM leadership_monthly_awards
    WHERE period=?`).bind(period).first() as any
  if (newAwards?.cnt) {
    const bonusKey = `leadership_bonus_phase_${period}`
    const phaseClaim = await db.prepare(`INSERT OR IGNORE INTO system_config(key,value)
      VALUES (?, 'processing')`).bind(bonusKey).run()
    if (phaseClaim.meta.changes !== 1) {
      const state = await db.prepare(`SELECT value FROM system_config WHERE key=?`)
        .bind(bonusKey).first() as any
      if (state?.value !== 'done')
        throw new Error(`Bonus Leadership de ${period} interrompus : contrôle humain requis`)
    } else {
      if (await isBonusEnabled(db, 'influence_enabled')) {
        const awards = await db.prepare(`SELECT a.member_id,c.amount,r.monthly_cap
          FROM leadership_monthly_awards a JOIN commissions c ON c.id=a.commission_id
          JOIN rank_config r ON r.rank_name=a.rank_name WHERE a.period=?
          ORDER BY a.member_id`).bind(period).all()
        for (const award of awards.results as any[]) {
          const spent = await calculateInfluenceBonus(db, award.member_id,
            award.amount, period, Math.max(0,award.monthly_cap-award.amount), false, true)
          await db.prepare(`UPDATE monthly_validations
            SET influence_bonus=COALESCE(influence_bonus,0)+?
            WHERE member_id=? AND period=?`).bind(spent,award.member_id,period).run()
        }
      }
      if (await isBonusEnabled(db, 'rayonnement_enabled')) {
        // Une attribution historique encore pending est aussi une prime réelle.
        // La phase ne démarre que si la période a de nouvelles attributions ;
        // inclure alors les directs déjà rémunérés dans cette même période.
        const sponsors = await db.prepare(`SELECT DISTINCT m.sponsor_id AS id
          FROM commissions c JOIN members m ON m.id=c.member_id
          WHERE c.period=? AND c.type='prime_leadership' AND c.amount>0
            AND c.status IN ('pending','approved','paid') AND m.sponsor_id IS NOT NULL`)
          .bind(period).all()
        for (const row of sponsors.results as any[]) {
          const amount = await db.prepare(`SELECT
            COALESCE((SELECT monthly_cap FROM rank_config WHERE rank_name=
              COALESCE((SELECT rank_name FROM leadership_monthly_awards
                WHERE member_id=? AND period=?),m.current_rank)),0) AS cap,
            COALESCE((SELECT SUM(amount) FROM commissions WHERE member_id=m.id
              AND period=? AND type IN ('prime_leadership','bonus_influence','bonus_rayonnement')
              AND status IN ('pending','approved','paid')),0) AS spent
            FROM members m WHERE m.id=?`).bind(row.id,period,period,row.id).first() as any
          await calculateRayonnementBonus(db,row.id,period,
            Math.max(0,(amount?.cap||0)-(amount?.spent||0)),false,true)
        }
      }
      await db.prepare(`UPDATE system_config SET value='done',updated_at=datetime('now')
        WHERE key=? AND value='processing'`).bind(bonusKey).run()
    }
  }

  return { processed, skipped, alreadyDone: alreadyDoneCount?.cnt || 0 }
}

/**
/**
 * deleteCommissionsAndPendingEntries — Supprime des commissions + leurs pending_wallet_entries
 * associées (FK : pending_wallet_entries.commission_id REFERENCES commissions(id)).
 *
 * TOUJOURS utiliser cette fonction à la place d'un DELETE direct sur `commissions`
 * lorsque des pending_wallet_entries peuvent exister pour ces commissions.
 *
 * @param db       D1Database
 * @param commIds  IDs des commissions à supprimer (déjà récupérés via SELECT)
 */
async function deleteCommissionsAndPendingEntries(
  db: D1Database,
  commIds: string[]
): Promise<void> {
  if (commIds.length === 0) return
  for (const commId of commIds) {
    await db.prepare(
      `DELETE FROM pending_wallet_entries WHERE commission_id = ?`
    ).bind(commId).run()
  }
  // Supprimer les commissions APRÈS les pending_wallet_entries (respecte la FK)
  for (const commId of commIds) {
    await db.prepare(`DELETE FROM commissions WHERE id = ?`).bind(commId).run()
  }
}

/**
 * creditPendingWallet — Enregistre une entrée dans pending_wallet_entries
 * lors de la création d'une commission.
 *
 * eligible_date = MAX(1er M+1, rank_achieved_at + 14j)
 * Si rank_achieved_at est NULL (rang pas encore enregistré), on utilise datetime('now').
 *
 * Le montant est DÉJÀ dans pending_balance (walletOperation 'pending' appelée avant).
 * Cette table sert uniquement au plan de versement journalier.
 */
export async function creditPendingWallet(
  db: D1Database,
  memberId: string,
  commissionId: string,
  commissionType: string,
  period: string,         // ex: '2026-05'
  totalAmount: number
): Promise<void> {
  if (totalAmount <= 0) return

  // Date de création de cette commission = maintenant (UTC)
  // C'est à partir de CETTE date que le délai de 14 jours est calculé,
  // pas depuis rank_achieved_at (qui peut dater de plusieurs mois)
  const commissionCreatedAt = new Date()

  // Date M+1 (1er du mois suivant la période)
  const nextMonthStart = getNextMonthStart(period)      // ex: '2026-06-01'
  const m1Date         = new Date(nextMonthStart + 'T00:00:00Z')

  // Date commission + 14 jours
  const commPlus14 = new Date(commissionCreatedAt)
  commPlus14.setDate(commPlus14.getDate() + 14)

  // eligible_date = le plus tard des deux
  // - Si la commission est créée suffisamment tôt dans le mois M (ex: 1er mai),
  //   commPlus14 = 15 mai < 1er juin → eligible_date = 1er juin (M+1)
  // - Si la commission est créée fin du mois M (ex: 26 mai),
  //   commPlus14 = 9 juin > 1er juin → eligible_date = 9 juin
  const eligibleDate = commPlus14 > m1Date ? commPlus14 : m1Date
  const eligibleStr  = eligibleDate.toISOString().substring(0, 10)

  // Nombre de jours du mois M+1 — la prime est divisée sur les N jours de M+1
  // même si les versements commencent après le 1er (cas des 14 jours)
  // Les jours "manqués" du 1er à eligible_date sont versés le premier jour éligible
  const daysInMonth  = getDaysInMonth(nextMonthStart)
  const amountPerDay = totalAmount / daysInMonth

  await db.prepare(
    `INSERT INTO pending_wallet_entries
      (id, member_id, commission_id, commission_type, period,
       total_amount, amount_per_day, days_in_month,
       eligible_date, start_date, rank_achieved_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_release')`
  ).bind(
    generateId(),
    memberId,
    commissionId,
    commissionType,
    period,
    totalAmount,
    amountPerDay,
    daysInMonth,
    eligibleStr,
    nextMonthStart,                                              // start_date = 1er M+1
    commissionCreatedAt.toISOString().substring(0, 19).replace('T', ' ')
  ).run()
}

/**
 * processDailyPayments — Appelé chaque jour par l'orchestrateur
 *
 * Règles du Pending Wallet :
 *  1. La commission reste dans pending_balance jusqu'à eligible_date
 *  2. eligible_date = MAX(1er M+1, date_creation_commission + 14j)
 *  3. À partir d'eligible_date, on verse UNE tranche par jour calendaire
 *  4. Chaque tranche = amount_per_day = total_amount / days_in_month(M+1)
 *  5. Les jours "manqués" entre start_date et eligible_date sont versés
 *     INDIVIDUELLEMENT le jour d'eligible_date (une transaction par jour manqué)
 *  6. Garde-fou anti-doublon : si last_paid_at = aujourd'hui, on skip
 *  7. Total versé sur le mois M+1 = 100% de la commission
 */
export function firstDueDayIndexForAward(daysPaid: number, eligibleDayIndex: number, newMonthlyAward: boolean): number {
  return newMonthlyAward ? daysPaid : Math.max(daysPaid, eligibleDayIndex)
}

/** Historical promotions replace their earlier monthly schedule. A future
 * additive top-up must instead keep both schedules. Never compare schedules
 * from different periods, even if their release dates overlap.
 */
export function selectLeadershipReleaseEntries<T extends { member_id: string; period: string; commission_type: string; amount_per_day: number; additive_leadership?: boolean }>(entries: T[]): T[] {
  const historicalMax = new Map<string, number>()
  for (const entry of entries) {
    if (entry.commission_type !== 'prime_leadership' || entry.additive_leadership) continue
    const key = `${entry.member_id}:${entry.period}`
    historicalMax.set(key, Math.max(historicalMax.get(key) ?? 0, entry.amount_per_day))
  }
  return entries.filter(entry => entry.commission_type !== 'prime_leadership' ||
    !!entry.additive_leadership || entry.amount_per_day >= (historicalMax.get(`${entry.member_id}:${entry.period}`) ?? 0))
}

export async function processDailyPayments(db: D1Database): Promise<number> {
  // ️ Toujours utiliser l'heure de Maurice (UTC+4) comme référence
  const todayStr = getMauritiusDateStr()

  // ── VERROU GLOBAL : une seule exécution par jour (clé système) ────────────
  // IMPORTANT : le verrou passe de 'locked' (en cours) à 'done' (terminé).
  // Seul 'done' bloque les runs suivants. 'locked' seul (run planté) est ignoré.
  // Cela évite le bug où le cron de minuit Maurice (20:00 UTC) pose 'locked'
  // sans payer (aucun entry dû à cet instant exact), puis le cron suivant
  // (02:00 UTC = 06:00 Maurice) est bloqué par ce verrou 'locked' de 6h.
  const lockKey = `daily_payment_lock_${todayStr}`
  const existingLock = await db.prepare(
    `SELECT value, updated_at FROM system_config WHERE key = ?`
  ).bind(lockKey).first() as any
  if (existingLock) {
    const lockAgeMs = Date.now() - new Date(existingLock.updated_at + 'Z').getTime()
    if (existingLock.value === 'done' && lockAgeMs < 23 * 60 * 60 * 1000) {
      // Paiement déjà effectué aujourd'hui (valeur 'done') — skip
      console.log(`[processDailyPayments] Déjà exécuté aujourd'hui (${todayStr}) — verrou 'done' actif`)
      return 0
    }
    if (existingLock.value === 'locked' && lockAgeMs < 5 * 60 * 1000) {
      // Verrou 'locked' très frais (< 5 min) : un autre Worker tourne en ce moment — skip
      console.log(`[processDailyPayments] Run en cours (verrou locked < 5min) — skip`)
      return 0
    }
    // Verrou orphelin (locked > 5min, ou done > 23h) : on le supprime et on relance
    console.warn(`[processDailyPayments] Verrou obsolète détecté (${todayStr}, value=${existingLock.value}, âge ${Math.round(lockAgeMs/3600000)}h) — suppression et relance`)
    await db.prepare(`DELETE FROM system_config WHERE key = ?`).bind(lockKey).run()
  }
  // Poser le verrou 'locked' (run en cours)
  await db.prepare(
    `INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, 'locked', datetime('now'))`
  ).bind(lockKey).run()

  // Entrées dont la eligible_date est atteinte et qu'il reste des jours à payer
  // Pour prime_leadership : retenir le plus haut échéancier de chaque membre ET période.
  // Des échéanciers de mois différents doivent rester indépendants même s'ils sont dus le même jour.
  const allEntries = await db.prepare(
    `SELECT * FROM pending_wallet_entries
     WHERE status IN ('pending_release', 'active')
       AND eligible_date <= ?
       AND days_paid < days_in_month`
  ).bind(todayStr).all()

  // Même remplacement historique au sein d'un mois, mais jamais entre deux mois.
  // Le sélecteur préserve aussi les éventuels compléments explicitement additifs.
  const entries = { results: selectLeadershipReleaseEntries(allEntries.results as any[]) }

  let paid = 0

  for (const entry of entries.results as any[]) {
    // A historical partial claim may already have a schedule. Do not make
    // that money withdrawable until the corresponding claim is reconciled.
    if (entry.commission_type === 'prime_leadership' && entry.commission_id) {
      const incomplete = await db.prepare(`SELECT 1 FROM leadership_immediate_awards
        WHERE commission_id=? AND status!='completed' LIMIT 1`)
        .bind(entry.commission_id).first()
      if (incomplete) continue
    }

    // ── GUARD 1 : membre supprimé ──────────────────────────────────────────
    const memberExists = await db.prepare(
      `SELECT id FROM members WHERE id = ?`
    ).bind(entry.member_id).first()
    if (!memberExists) {
      await db.prepare(
        `UPDATE pending_wallet_entries SET status = 'cancelled' WHERE id = ?`
      ).bind(entry.id).run()
      console.warn(`[processDailyPayments] Membre ${entry.member_id} introuvable — entrée ${entry.id} annulée`)
      continue
    }

    // ── GUARD 2 (redondant avec le verrou global, mais conservé en sécurité) ─
    if (entry.last_paid_at) {
      const lastPaidDay = entry.last_paid_at.substring(0, 10) // 'YYYY-MM-DD'
      if (lastPaidDay === todayStr) {
        // Déjà versé aujourd'hui → skip
        continue
      }
    }

    // ── Calculer quels jours doivent être versés ───────────────────────────
    // Chaque "jour" correspond à un jour calendaire du mois M+1 (start_date)
    // Le jour N correspond à : start_date + (N-1) jours
    // Les jours déjà payés : 0..days_paid-1
    // On identifie les jours DUS = depuis le jour eligible jusqu'à aujourd'hui
    // puis on les verse UN PAR UN (une transaction par jour)

    const eligibleMs = Date.UTC(
      parseInt(entry.eligible_date.substring(0, 4)),
      parseInt(entry.eligible_date.substring(5, 7)) - 1,
      parseInt(entry.eligible_date.substring(8, 10))
    )
    const startMs = Date.UTC(
      parseInt(entry.start_date.substring(0, 4)),
      parseInt(entry.start_date.substring(5, 7)) - 1,
      parseInt(entry.start_date.substring(8, 10))
    )
    const todayMs = Date.UTC(
      parseInt(todayStr.substring(0, 4)),
      parseInt(todayStr.substring(5, 7)) - 1,
      parseInt(todayStr.substring(8, 10))
    )

    // Jour 1 = start_date (1er M+1), jour 2 = start_date+1, etc.
    // eligible_date peut être > start_date (cas des 14 jours)
    // eligible_day_index = index 0-based du jour eligible dans le mois M+1
    const eligibleDayIndex = Math.floor((eligibleMs - startMs) / (1000 * 60 * 60 * 24))
    // today_day_index = index 0-based d'aujourd'hui dans le mois M+1
    const todayDayIndex    = Math.min(
      Math.floor((todayMs - startMs) / (1000 * 60 * 60 * 24)),
      entry.days_in_month - 1  // plafonner au dernier jour alloué (= dernier jour du mois)
    )

    // Seules les NOUVELLES primes Leadership de la règle mensuelle rattrapent
    // à la date d'éligibilité les jours M+1 déjà écoulés. Ne pas recalculer
    // les échéanciers historiques ni ceux des autres programmes.
    const newMonthlyAward = entry.commission_type === 'prime_leadership' &&
      entry.period >= '2026-10' && !!(await db.prepare(`SELECT 1 FROM leadership_monthly_awards
        WHERE member_id=? AND period=? AND commission_id=?
        UNION ALL SELECT 1 FROM leadership_immediate_awards
        WHERE member_id=? AND period=? AND commission_id=? AND status='completed'`)
        .bind(entry.member_id,entry.period,entry.commission_id,
          entry.member_id,entry.period,entry.commission_id).first())
    const firstDueDayIndex = firstDueDayIndexForAward(entry.days_paid, eligibleDayIndex, newMonthlyAward)
    const lastDueDayIndex  = todayDayIndex

    if (firstDueDayIndex > lastDueDayIndex) continue

    // Email envoyé seulement au 1er versement de cette entrée
    const isFirstPayout = (entry.status === 'pending_release')

    let currentDaysPaid = entry.days_paid

    // ── Pré-lecture des soldes AVANT la boucle (1 seule requête D1) ──────
    const walletSnapInit = await db.prepare(
      `SELECT balance, pending_balance FROM wallets WHERE member_id = ?`
    ).bind(entry.member_id).first() as any
    let balPrincipalRunning = walletSnapInit?.balance ?? 0
    let balPendingRunning   = walletSnapInit?.pending_balance ?? 0

    // ── Boucle : une transaction par jour dû ──────────────────────────────
    // Chaque itération = 1 db.batch() de 4 statements au lieu de 7 requêtes séquentielles
    // → ~4x moins de round-trips D1, évite le timeout Worker sur les gros backlogs
    for (let dayIndex = firstDueDayIndex; dayIndex <= lastDueDayIndex; dayIndex++) {
      // Date calendaire de ce jour (pour le libellé)
      const dayDate = new Date(startMs + dayIndex * 24 * 60 * 60 * 1000)
      const dayLabel = dayDate.toLocaleDateString('fr-FR', {
        day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC'
      })

      const amountForThisDay = entry.amount_per_day

      // ── IDs déterministes — clé d'idempotence anti-doublon ────────────────
      // Format : "dpay-{pwe_id_12chars}-d{dayIndex:03d}-out/in"
      // INSERT OR IGNORE : si la transaction existe déjà → silencieux, pas de doublon
      const pweShort   = entry.id.replace(/-/g, '').substring(0, 12)
      const txIdDebit  = `dpay-${pweShort}-d${String(dayIndex).padStart(3,'0')}-out`
      const txIdCredit = `dpay-${pweShort}-d${String(dayIndex).padStart(3,'0')}-in`

      // Vérifier si ce jour a déjà été versé (idempotence stricte — 1 requête)
      const alreadyPaid = await db.prepare(
        `SELECT id FROM wallet_transactions WHERE id = ?`
      ).bind(txIdCredit).first()
      if (alreadyPaid) {
        // Transaction déjà présente : days_paid est peut-être en retard, on le rattrape
        currentDaysPaid++
        // Actualiser les soldes courants depuis DB pour rester cohérent
        const freshWallet = await db.prepare(
          `SELECT balance, pending_balance FROM wallets WHERE member_id = ?`
        ).bind(entry.member_id).first() as any
        if (freshWallet) {
          balPrincipalRunning = freshWallet.balance
          balPendingRunning   = freshWallet.pending_balance
        }
        continue
      }

      const mauritiusNowStr = new Date(Date.now() + MAURITIUS_OFFSET_HOURS * 60 * 60 * 1000).toISOString().replace('T', ' ').substring(0, 19)
      const newPendingBal   = Math.max(0, balPendingRunning - amountForThisDay)
      const newPrincipalBal = balPrincipalRunning + amountForThisDay
      currentDaysPaid++
      const isCompletedSoFar = currentDaysPaid >= entry.days_in_month

      // ── db.batch() : 5 statements → 1 seul round-trip D1 ─────────────────
      // Ordre : débit pending → tx_debit → crédit principal → tx_credit → update PWE
      await db.batch([
        // 1. Déduire du pending_balance
        db.prepare(
          `UPDATE wallets
           SET pending_balance = MAX(0, pending_balance - ?),
               updated_at = datetime('now')
           WHERE member_id = ?`
        ).bind(amountForThisDay, entry.member_id),

        // 2. Transaction de sortie wallet pending
        db.prepare(
          `INSERT OR IGNORE INTO wallet_transactions
             (id, member_id, wallet_type, transaction_type, amount,
              balance_before, balance_after, description, reference_id)
           VALUES (?, ?, 'pending', 'debit_transfer', ?, ?, ?, ?, ?)`
        ).bind(
          txIdDebit, entry.member_id,
          -amountForThisDay,
          balPendingRunning, newPendingBal,
          `Libération vers portefeuille principal — ${labelForSource(entry.commission_type)} · ${dayLabel}`,
          entry.id
        ),

        // 3. Créditer le portefeuille principal (members + wallets)
        db.prepare(
          `UPDATE wallets
           SET balance = balance + ?, total_earned = total_earned + ?, updated_at = datetime('now')
           WHERE member_id = ?`
        ).bind(amountForThisDay, amountForThisDay, entry.member_id),

        // 4. Transaction de crédit wallet principal
        db.prepare(
          `INSERT OR IGNORE INTO wallet_transactions
             (id, member_id, wallet_type, transaction_type, amount,
              balance_before, balance_after, description, reference_id, created_at)
           VALUES (?, ?, 'principal', ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          txIdCredit, entry.member_id,
          entry.commission_type + '_daily',
          amountForThisDay,
          balPrincipalRunning, newPrincipalBal,
          `${labelForSource(entry.commission_type + '_daily')} · ${dayLabel} · $${amountForThisDay.toFixed(2)}/j`,
          entry.id, mauritiusNowStr
        ),

        // 5. Mise à jour atomique PWE après CHAQUE versement
        // CRITIQUE : persisté immédiatement → idempotent si Worker tué entre deux jours
        db.prepare(
          `UPDATE pending_wallet_entries
           SET days_paid    = ?,
               status       = ?,
               last_paid_at = datetime('now')
           WHERE id = ?`
        ).bind(currentDaysPaid, isCompletedSoFar ? 'completed' : 'active', entry.id),

        // 6. Créditer wallet_balance sur members (dénormalisation)
        db.prepare(
          `UPDATE members SET wallet_balance = wallet_balance + ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(amountForThisDay, entry.member_id),
      ])

      // Mettre à jour les soldes courants pour le prochain jour (évite une requête SELECT)
      balPendingRunning   = newPendingBal
      balPrincipalRunning = newPrincipalBal
      paid++
    }

    // ── Post-boucle : notifications et commission parente ────────────────
    // Note : days_paid et status ont déjà été mis à jour après CHAQUE versement
    // (dans la boucle ci-dessus). On utilise isCompleted ici uniquement pour
    // décider des notifications et de la mise à jour de la commission parente.
    const isCompleted = currentDaysPaid >= entry.days_in_month

    // Marquer la commission parente comme payée si terminée
    if (isCompleted && entry.commission_id) {
      await db.prepare(
        `UPDATE commissions SET status = 'paid', paid_at = datetime('now') WHERE id = ?`
      ).bind(entry.commission_id).run()
    }

    // ── Notification "100% libéré" quand la PWE est terminée ──────────────
    if (isCompleted) {
      const typeLabels: Record<string, string> = {
        prime_leadership:            'Prime de Leadership',
        bonus_influence:             "Bonus d'Influence",
        bonus_rayonnement:           'Bonus de Rayonnement',
        valorisation_recommandation: 'Valorisation Recommandation',
        fast_start:                  'Fast Start Bonus',
      }
      const label = typeLabels[entry.commission_type] || entry.commission_type
      await createNotification(db, entry.member_id, 'commission',
        ' Commission entièrement libérée',
        `Votre ${label} de ${entry.total_amount?.toFixed(2)}$ a été intégralement versée dans votre portefeuille disponible. Vous pouvez maintenant retirer ce montant.`
      )
    }

    // ── Notification "début de libération" — premier versement ───────────
    if (isFirstPayout && !isCompleted) {
      const typeLabels3: Record<string, string> = {
        prime_leadership:            'Prime de Leadership',
        bonus_influence:             "Bonus d'Influence",
        bonus_rayonnement:           'Bonus de Rayonnement',
        valorisation_recommandation: 'Valorisation Recommandation',
        fast_start:                  'Fast Start Bonus',
      }
      const label3 = typeLabels3[entry.commission_type] || entry.commission_type
      await createNotification(db, entry.member_id, 'commission',
        ' Libération commencée',
        `Votre ${label3} de ${entry.total_amount?.toFixed(2)}$ commence à être libérée. Vous recevrez ${entry.amount_per_day?.toFixed(2)}$/jour pendant ${entry.days_in_month} jours.`
      )
    }

    // ── Notification "rattrapage versé" — jours manqués versés en bloc ────
    // Détecté quand on verse plusieurs jours d'un coup au premier déblocage
    const nbJoursVersesAujourd = lastDueDayIndex - firstDueDayIndex + 1
    if (isFirstPayout && nbJoursVersesAujourd > 1) {
      const typeLabels2: Record<string, string> = {
        prime_leadership:            'Prime de Leadership',
        bonus_influence:             "Bonus d'Influence",
        bonus_rayonnement:           'Bonus de Rayonnement',
        valorisation_recommandation: 'Valorisation Recommandation',
        fast_start:                  'Fast Start Bonus',
      }
      const label2   = typeLabels2[entry.commission_type] || entry.commission_type
      const rattrapage = (nbJoursVersesAujourd * entry.amount_per_day).toFixed(2)
      await createNotification(db, entry.member_id, 'commission',
        ' Rattrapage de commission versé',
        `Votre ${label2} était en attente pendant ${nbJoursVersesAujourd - 1} jour(s). Un rattrapage de ${rattrapage}$ (${nbJoursVersesAujourd} jours × ${entry.amount_per_day?.toFixed(2)}$/j) vient d'être versé dans votre portefeuille disponible.`
      )
    }

    // Email commission_received — seulement au 1er versement
    if (isFirstPayout) {
      try {
        const mbrComm = await db.prepare(
          `SELECT first_name, email FROM members WHERE id=?`
        ).bind(entry.member_id).first() as any
        if (mbrComm) {
          await sendEmail(db, {
            to: mbrComm.email, toName: mbrComm.first_name,
            templateId: 'commission_received',
            variables: {
              prenom:          mbrComm.first_name || '',
              montant:         String(entry.total_amount?.toFixed(2) || '0'),
              devise:          'USD',
              type_commission: labelForSource(entry.commission_type),
              periode:         entry.period || '',
              dashboard_url:   'https://willbeleader.com',
            }
          }).catch(() => {})
        }
      } catch (_) {}
    }
  }

  // Écrire la date du dernier run dans system_config
  await db.prepare(
    `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('last_daily_payment', ?, datetime('now'))`
  ).bind(todayStr).run()

  // Passer le verrou de 'locked' à 'done' — marque le run comme terminé
  // Les runs suivants du même jour verront 'done' et skipperont proprement
  await db.prepare(
    `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, 'done', datetime('now'))`
  ).bind(lockKey).run()

  return paid
}

// ── BONUS D'INFLUENCE ─────────────────────────────────────────

/**
 * Helper générique : lit une valeur numérique depuis bonus_config.
 */
async function getInfluenceConfigPct(db: D1Database, key: string, defaultVal: number): Promise<number> {
  const r = await db.prepare(`SELECT value FROM bonus_config WHERE key = ?`).bind(key).first() as any
  return r ? parseFloat(r.value) : defaultVal
}

/**
 * Helper générique : lit une valeur string depuis bonus_config.
 */
async function getInfluenceConfigStr(db: D1Database, key: string, defaultVal: string): Promise<string> {
  const r = await db.prepare(`SELECT value FROM bonus_config WHERE key = ?`).bind(key).first() as any
  return r?.value ?? defaultVal
}

/**
 * Vérifie si un membre a validé son rang via son BV mensuel
 * (left_bv_monthly + right_bv_monthly — la jambe la plus faible doit atteindre
 *  le seuil min_bv_leg du rang configuré dans rank_config).
 *
 * NB : personal_bv_monthly n'est PAS compté ici (legs réseau uniquement).
 */
async function hasValidatedRankByMonthlyBV(db: D1Database, member: any, period?: string): Promise<boolean> {
  const rankName = member.current_rank
  if (!rankName || rankName === 'none') return false

  const rankCfg = await db.prepare(
    `SELECT min_bv_leg FROM rank_config WHERE rank_name = ?`
  ).bind(rankName).first() as any
  if (!rankCfg) return false

  // Le flux de clôture utilise le grand livre du mois clos. Les autres appels
  // conservent leur comportement historique sans recalcul des anciens bonus.
  const legs = period ? await getPeriodLegBV(db, member.id, period) : null
  const leftBV  = legs ? legs.left : (member.left_bv_monthly || 0)
  const rightBV = legs ? legs.right : (member.right_bv_monthly || 0)
  const minLeg  = Math.min(leftBV, rightBV)

  return minLeg >= (rankCfg.min_bv_leg as number)
}

/**
 * Calcule le Bonus d'Influence sur 5 niveaux sponsor.
 *
 * CONDITIONS SUR LE BÉNÉFICIAIRE (sponsor qui reçoit) :
 *  Rang minimum configurable (défaut Leader)
 *  A parrainé au moins 1 personne ayant acheté un package validé dans le mois
 *    (si influence_require_parrainage_achat = 'true')
 *  A validé son rang via son BV mensuel (jambe min >= seuil rank_config)
 *    (si influence_min_monthly_bv_ratio = 'true')
 *
 * CONDITIONS SUR LE FILLEUL (source de la prime) :
 *  Rang actuel >= rang minimum filleul configurable (défaut Manager)
 *    — Administrator exclu quelle que soit la config
 *  A validé ce rang via son BV mensuel
 *
 * Taux par niveau : N1=5%, N2=4%, N3=3%, N4=2%, N5=1% (configurables).
 * Cap partagé depuis la prime du filleul.
 *
 * @param basePrime    Prime nette du filleul (source du bonus)
 * @param remainingCap Cap restant sur la prime du filleul
 * @returns Total d'influence effectivement attribué (déduit du cap)
 */
// Immediate bonuses share one atomic financial unit: commission, pending
// balance, audit transaction and historic M+1/J+14 release schedule.
async function creditImmediateBonus(db: D1Database, memberId: string, sourceId: string,
  type: 'bonus_influence' | 'bonus_rayonnement', description: string,
  period: string, amount: number): Promise<void> {
  const id = generateId()
  const snapshot = await db.prepare(`SELECT pending_balance FROM wallets WHERE member_id=?`)
    .bind(memberId).first() as any
  const before = Number(snapshot?.pending_balance || 0)
  const now = new Date()
  const localTime = new Date(now.getTime()+4*3600000).toISOString().replace('T',' ').substring(0,19)
  const start = getNextMonthStart(period)
  const plus14 = new Date(now.getTime()+14*86400000).toISOString().substring(0,10)
  const days = getDaysInMonth(start)
  await db.batch([
    db.prepare(`INSERT INTO commissions
      (id,member_id,type,amount,description,period,source_member_id,status)
      VALUES (?,?,?,?,?,?,?,'pending')`).bind(id,memberId,type,amount,description,period,sourceId),
    db.prepare(`INSERT OR IGNORE INTO wallets
      (id,member_id,balance,total_earned,total_withdrawn,pending_balance)
      VALUES (lower(hex(randomblob(16))),?,0,0,0,0)`).bind(memberId),
    db.prepare(`UPDATE wallets SET pending_balance=pending_balance+?,
      total_earned=total_earned+?,updated_at=datetime('now') WHERE member_id=?`)
      .bind(amount,amount,memberId),
    db.prepare(`INSERT INTO wallet_transactions
      (id,member_id,wallet_type,transaction_type,amount,balance_before,balance_after,
       description,reference_id,created_at)
      VALUES (lower(hex(randomblob(16))),?,'pending',?,?,?,?,?,?,?)`)
      .bind(memberId,type,amount,before,before+amount,labelForSource(type),id,localTime),
    db.prepare(`INSERT INTO pending_wallet_entries
      (id,member_id,commission_id,commission_type,period,total_amount,
       amount_per_day,days_in_month,eligible_date,start_date,rank_achieved_at,status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending_release')`)
      .bind(generateId(),memberId,id,type,period,amount,amount/days,days,
        plus14>start?plus14:start,start,now.toISOString().substring(0,19).replace('T',' ')),
  ])
}

async function calculateInfluenceBonus(
  db: D1Database,
  memberId: string,
  basePrime: number,
  period: string,
  remainingCap: number,
  skipMonthlyConditions = false,  // comportement historique des recalculs
  usePeriodBV = false             // true uniquement pour la nouvelle clôture
): Promise<number> {

  const alreadyAllocated = usePeriodBV ? await db.prepare(`SELECT COALESCE(SUM(amount),0) AS total
    FROM commissions WHERE source_member_id=? AND period=? AND type='bonus_influence'
      AND status IN ('pending','approved','paid')`).bind(memberId,period).first() as any : null

  // ── Lecture configuration depuis bonus_config ────────────────
  const minRankStr         = await getInfluenceConfigStr(db, 'influence_min_rank', 'Leader')
  const minFilleulRankStr  = await getInfluenceConfigStr(db, 'influence_min_filleul_rank', 'Manager')
  const requireParrainAchat = await getInfluenceConfigStr(db, 'influence_require_parrainage_achat', 'true') !== 'false'
  const requireMonthlyBV   = await getInfluenceConfigStr(db, 'influence_min_monthly_bv_ratio', 'true') !== 'false'

  const minRankIdx        = getRankIndex(minRankStr)
  const minFilleulRankIdx = getRankIndex(minFilleulRankStr)
  const adminRankIdx      = getRankIndex('Administrator') // toujours exclu

  // ── Niveaux de taux ──────────────────────────────────────────
  const levels = await db.prepare(
    `SELECT * FROM influence_config ORDER BY level ASC`
  ).all()

  // ── Vérification condition filleul (source) ─────────────────
  // CONDITION  : rang filleul >= minFilleulRankIdx ET != Administrator
  const filleul = await db.prepare(
    `SELECT * FROM members WHERE id = ?`
  ).bind(memberId).first() as any
  if (!filleul) return 0
  const launch = usePeriodBV ? await leadershipLaunchAt(db) : null
  if (usePeriodBV && launch && !await isProspectiveMember(db,memberId,launch)) return 0

  const filleulEffectiveRank = usePeriodBV
    ? await checkMonthlyQualification(db,memberId,filleul,period) : filleul.current_rank
  const filleulRankIdx = getRankIndex(filleulEffectiveRank || 'none')
  // Administrator exclu ET rang insuffisant → pas d'influence générée
  if (filleulRankIdx <= adminRankIdx) return 0
  if (filleulRankIdx < minFilleulRankIdx) return 0

  // Ancienne voie : contrôle historique, distinct des BV périodés nouveaux.
  if (!usePeriodBV && requireMonthlyBV && !skipMonthlyConditions) {
    const filleulValidated = await hasValidatedRankByMonthlyBV(db, filleul)
    if (!filleulValidated) return 0
  }

  // ── Remontée sur 5 niveaux sponsor ──────────────────────────
  let currentId  = memberId
  let totalSpent = 0
  let capLeft    = Math.max(0, remainingCap - Number(alreadyAllocated?.total || 0))

  // Calcul de la période calendaire (mois en cours : YYYY-MM)
  const periodYM = period.substring(0, 7) // "2026-05"

  for (const lvl of levels.results as any[]) {
    if (capLeft <= 0) break

    // Remonter d'un niveau
    const current = await db.prepare(
      `SELECT sponsor_id FROM members WHERE id = ?`
    ).bind(currentId).first() as any
    if (!current?.sponsor_id) break

    const sponsorId = current.sponsor_id

    const sponsor = await db.prepare(
      `SELECT * FROM members WHERE id = ?
       AND license_active = 1
       AND member_status IN ('AMI','Partenaire')`
    ).bind(sponsorId).first() as any

    // Avancer le curseur même si le sponsor est inéligible (on continue la chaîne)
    currentId = sponsorId

    if (!sponsor) continue
    if (usePeriodBV && launch && !await isProspectiveMember(db,sponsorId,launch)) continue

    // ── CONDITION  : rang bénéficiaire >= minRankIdx ───────────
    const sponsorEffectiveRank = usePeriodBV
      ? await checkMonthlyQualification(db,sponsorId,sponsor,period) : sponsor.current_rank
    const sponsorRankIdx = getRankIndex(sponsorEffectiveRank || 'none')
    if (sponsorRankIdx < minRankIdx) continue

    // Ancienne voie seulement : le nouveau chemin lit la petite jambe du mois.
    if (!usePeriodBV && requireMonthlyBV && !skipMonthlyConditions) {
      const sponsorValidated = await hasValidatedRankByMonthlyBV(db, sponsor)
      if (!sponsorValidated) continue
    }

    // ── CONDITION  : bénéficiaire a parrainé avec achat de package ce mois ──
    // Ignorée si skipMonthlyConditions=true (rétroactivité intra-mois activée)
    if (requireParrainAchat && !skipMonthlyConditions) {
      // Un filleul direct ayant un package validé dont created_at est dans le mois
      const parrainRow = await db.prepare(
        `SELECT COUNT(*) as cnt
         FROM members m
         JOIN package_orders po ON po.member_id = m.id
         WHERE m.sponsor_id = ?
           AND po.status = 'validated'
           AND strftime('%Y-%m', po.created_at) = ?`
      ).bind(sponsorId, periodYM).first() as any
      if (!parrainRow || (parrainRow.cnt as number) < 1) continue
    }

    // ── Calcul et attribution du bonus ──────────────────────────
    const rawBonus = basePrime * ((lvl as any).percentage / 100)
    const priorLevel = usePeriodBV ? await db.prepare(`SELECT COALESCE(SUM(amount),0) AS total
      FROM commissions WHERE member_id=? AND source_member_id=? AND period=?
        AND type='bonus_influence' AND description LIKE ?
        AND status IN ('pending','approved','paid')`)
      .bind(sponsor.id,memberId,period,`Bonus d'Influence Niveau ${(lvl as any).level} — %`).first() as any : null
    const cappedBonus = Math.min(Math.max(0, rawBonus - Number(priorLevel?.total || 0)), capLeft)

    if (cappedBonus > 0) {
      const label = `Bonus d'Influence Niveau ${(lvl as any).level} — ${period}`
      if (usePeriodBV) {
        await creditImmediateBonus(db,sponsor.id,memberId,'bonus_influence',label,period,cappedBonus)
      } else {
        const infCommId = generateId()
        await db.prepare(`INSERT INTO commissions
          (id,member_id,type,amount,description,period,source_member_id,status)
          VALUES (?,?,?,?,?,?,?,'pending')`)
          .bind(infCommId,sponsor.id,'bonus_influence',cappedBonus,label,period,memberId).run()
        await walletOperation(db,sponsor.id,cappedBonus,'pending','bonus_influence',undefined,infCommId)
        await creditPendingWallet(db,sponsor.id,infCommId,'bonus_influence',period,cappedBonus)
      }

      capLeft    -= cappedBonus
      totalSpent += cappedBonus
    }
  }

  return totalSpent
}

// ── BONUS DE RAYONNEMENT ──────────────────────────────────────

/**
 * Bonus de Rayonnement : 10% de la prime RÉELLE de chaque direct
 *
 * Nouvelle clôture : Captain+, package LEADER validé et non expiré à la fin
 * du mois, au moins un direct Client inscrit dans le mois avec achat validé.
 * Base : primes Leadership attribuées aux directs (pending inclus).
 * Les recalculs historiques conservent leurs anciennes conditions.
 */
async function calculateRayonnementBonus(
  db: D1Database,
  memberId: string,
  period: string,
  remainingCap: number,
  skipMonthlyConditions = false,  // comportement historique des recalculs
  usePeriodBV = false             // true uniquement pour la nouvelle clôture
): Promise<void> {
  const member = await db.prepare(`SELECT * FROM members WHERE id = ?`).bind(memberId).first() as any
  if (!member) return
  const launch = usePeriodBV ? await leadershipLaunchAt(db) : null
  if (usePeriodBV && launch && !await isProspectiveMember(db,memberId,launch)) return
  // Une clôture nouvelle ne doit jamais être écrasée par les anciens
  // déclencheurs de bonus (upgrade ou recalcul administratif).
  if (!usePeriodBV) {
    const closed = await db.prepare(`SELECT value FROM system_config WHERE key=?`)
      .bind(`leadership_bonus_phase_${period}`).first() as any
    if (closed?.value) return
  }

  // ── Lecture config depuis bonus_config ──────────────────────
  const rayPct          = await getRayonnementConfigPct(db, 'rayonnement_pct', 10)
  // Prix minimum lu depuis bonus_config (paramétrable admin) — aucune valeur hardcodée.
  // Si la clé n'existe pas en DB, on utilise 0 (pas de seuil) plutôt qu'une valeur arbitraire.
  const minPackagePrice = await getRayonnementConfigPct(db, 'rayonnement_min_package_price', 0)
  const eligibleCatsStr = await getRayonnementConfigStr(db, 'rayonnement_eligible_categories', 'cat-synex,cat-club')
  const requireParrain  = await getRayonnementConfigStr(db, 'rayonnement_require_parrainage', 'true') !== 'false'
  const minMonthlyBV    = await getRayonnementConfigPct(db, 'rayonnement_min_monthly_bv', 6000)
  const minRankStr      = await getRayonnementConfigStr(db, 'rayonnement_min_rank', 'Captain')

  const eligibleCats = eligibleCatsStr.split(',').map(s => s.trim()).filter(Boolean)

  // ── CONDITION 0 : rang minimum (current_rank) ───────────────
  const rankIdx    = getRankIndex(member.current_rank)
  const minRankIdx = getRankIndex(minRankStr)
  if (rankIdx < (usePeriodBV ? Math.max(minRankIdx, getRankIndex('Captain')) : minRankIdx)) return

  if (usePeriodBV) {
    // Règle du plan LEADER, uniquement pour les nouvelles clôtures : un
    // package LEADER validé/actif, et au moins un client personnel du mois
    // avec achat validé. Ni SYNEX/CLUB ni prix USD ni volume additionnel.
    if (!member.license_active || !['AMI','Partenaire'].includes(member.member_status) ||
        (member.rank_achieved_at && String(member.rank_achieved_at).substring(0,7) > period)) return
    const leaderPackage = await db.prepare(`SELECT po.id FROM package_orders po
      JOIN packages p ON p.id=po.package_id
      WHERE po.member_id=? AND po.status='validated' AND p.category_id='cat-leader'
        AND DATE(COALESCE(po.validated_at,po.created_at)) < DATE(?||'-01','+1 month')
        AND (po.package_expires_at IS NULL OR
          DATE(po.package_expires_at)>=DATE(?||'-01','+1 month','-1 day'))
      LIMIT 1`).bind(memberId,period,period).first()
    if (!leaderPackage) return
    const personalClient = await db.prepare(`SELECT m.id FROM members m
      JOIN package_orders po ON po.member_id=m.id AND po.status='validated'
      WHERE m.sponsor_id=? AND m.member_status='Client'
        AND DATE(m.created_at)>=DATE(?||'-01')
        AND DATE(m.created_at)<DATE(?||'-01','+1 month')
        AND DATE(COALESCE(po.validated_at,po.created_at))<DATE(?||'-01','+1 month')
      LIMIT 1`).bind(memberId,period,period,period).first()
    if (!personalClient) return
  } else {
  // ── CONDITIONS HISTORIQUES (hors nouvelle clôture) ──
  // ── CONDITION  : Package éligible ─────────────────────────
  // Toujours vérifiée, même en mode rétroactif (condition structurelle).
  // Doit posséder un package validé dans les catégories autorisées
  // avec price_usd >= minPackagePrice.
  //
  // CAS UPGRADE : si le membre a upgradé depuis un package inférieur,
  // la commande d'upgrade (product_type='upgrade') stocke price_usd = prix du
  // package CIBLE (ex. $2 000 pour INFLUENCE). On considère aussi les upgrades
  // encore en 'pending' car le membre a déjà payé et s'est engagé sur ce niveau.
  // On regarde également le cumul : prix du package de base validé
  // + montant différentiel payé (upgrade_diff_amount) pour couvrir les cas
  // où l'upgrade est en pending mais le package de base était déjà validé.
  const catPlaceholders = eligibleCats.map(() => '?').join(',')
  const packageRow = await db.prepare(
    `SELECT po.id FROM package_orders po
     JOIN packages p ON p.id = po.package_id
     WHERE po.member_id = ?
       AND (
         po.status = 'validated'
         OR (
           -- Upgrade en attente de validation admin (virement bancaire) :
           -- le membre a engagé la montée de package, on considère le niveau cible.
           po.status IN ('pending', 'proof_submitted')
           AND po.product_type = 'upgrade'
           AND po.upgrade_from_package_id IS NOT NULL
         )
       )
       AND p.category_id IN (${catPlaceholders})
       AND p.price_usd >= ?
     ORDER BY p.price_usd DESC
     LIMIT 1`
  ).bind(memberId, ...eligibleCats, minPackagePrice).first()
  if (!packageRow) return

  // ── CONDITION  : Parrainage dans le mois ──────────────────
  // Ignorée si skipMonthlyConditions=true (rétroactivité intra-mois activée)
  if (requireParrain && !skipMonthlyConditions) {
    const periodStart = period + '-01'                        // ex. "2026-05-01"
    const periodEnd   = (() => {
      const [y, m] = period.split('-').map(Number)
      const lastDay = new Date(y, m, 0).getDate()
      return `${period}-${String(lastDay).padStart(2,'0')}`   // ex. "2026-05-31"
    })()
    const parrainRow = await db.prepare(
      `SELECT id FROM members
       WHERE sponsor_id = ?
         AND DATE(created_at) >= ?
         AND DATE(created_at) <= ?
       LIMIT 1`
    ).bind(memberId, periodStart, periodEnd).first()
    if (!parrainRow) return
  }

  // ── CONDITION  : BV mensuel >= seuil Captain ──────────────
  // Ignorée si skipMonthlyConditions=true (rétroactivité intra-mois activée)
  // BV de réseau uniquement : achats/renouvellements personnels exclus.
  if (!skipMonthlyConditions) {
    const totalMonthlyBV = (member.left_bv_monthly || 0) + (member.right_bv_monthly || 0)
    if (totalMonthlyBV < minMonthlyBV) return
  }
  } // Fin du chemin historique ; la clôture LEADER suit les conditions du visuel.

  // ── Calcul du bonus pour chaque direct ─────────────────────
  // Récupérer la prime RÉELLE calculée ce mois pour chaque direct
  const directPrimes = await db.prepare(
    `SELECT c.member_id, c.amount as real_prime, m.first_name, m.last_name
     FROM commissions c
     JOIN members m ON m.id = c.member_id
     WHERE m.sponsor_id = ?
       AND c.type = 'prime_leadership'
       AND c.period = ?
       AND c.amount > 0
       AND c.status IN ('pending','approved','paid')
       AND (? IS NULL OR datetime(m.created_at)>=datetime(?))
       AND NOT EXISTS (SELECT 1 FROM leadership_immediate_awards a
         WHERE a.commission_id=c.id AND a.status!='completed')`
  ).bind(memberId, period,launch,launch).all()

  let capLeft = remainingCap

  for (const direct of directPrimes.results as any[]) {
    if (capLeft <= 0) break
    const prior = usePeriodBV ? await db.prepare(`SELECT COALESCE(SUM(amount),0) AS total
      FROM commissions WHERE member_id=? AND source_member_id=?
        AND type='bonus_rayonnement' AND period=?
        AND status IN ('pending','approved','paid')`)
      .bind(memberId,direct.member_id,period).first() as any : null

    const rawBonus = direct.real_prime * (rayPct / 100)
    // The direct's higher monetary rank replaces their Leadership commission.
    // Earlier sponsor credits stay immutable; only the difference is granted.
    const cappedBonus = Math.min(Math.max(0,rawBonus-Number(prior?.total||0)),capLeft)

    if (cappedBonus > 0) {
      const label = `Bonus de Rayonnement — ${direct.first_name} ${direct.last_name} — ${period}`
      if (usePeriodBV) {
        await creditImmediateBonus(db,memberId,direct.member_id,'bonus_rayonnement',label,period,cappedBonus)
      } else {
        const rayCommId = generateId()
        await db.prepare(`INSERT INTO commissions
          (id,member_id,type,amount,description,period,source_member_id,status)
          VALUES (?,?,?,?,?,?,?,'pending')`)
          .bind(rayCommId,memberId,'bonus_rayonnement',cappedBonus,label,period,direct.member_id).run()
        await walletOperation(db,memberId,cappedBonus,'pending','bonus_rayonnement',undefined,rayCommId)
        await creditPendingWallet(db,memberId,rayCommId,'bonus_rayonnement',period,cappedBonus)
      }

      capLeft -= cappedBonus
    }
  }
}

// ── Helpers config Rayonnement (lecture depuis bonus_config) ──
async function getRayonnementConfigPct(db: D1Database, key: string, defaultVal: number): Promise<number> {
  const r = await db.prepare(`SELECT value FROM bonus_config WHERE key = ?`).bind(key).first() as any
  return r ? parseFloat(r.value) : defaultVal
}
async function getRayonnementConfigStr(db: D1Database, key: string, defaultVal: string): Promise<string> {
  const r = await db.prepare(`SELECT value FROM bonus_config WHERE key = ?`).bind(key).first() as any
  return r?.value ?? defaultVal
}

// ── VALIDATION MENSUELLE ──────────────────────────────────────

/**
 * Vérifie si un membre est éligible aux commissions ce mois
 * Conditions : licence active + package actif +
 *   (300 BV personnels OU 1 client actif)
 */
/**
 * BV de la période, calculés depuis les attributions (jambe immuable) et les
 * anciennes propagations qui n'ont pas d'attribution. Les logs « bve- » sont
 * une projection des attributions, jamais une seconde source de BV.
 * Si un vieux log ne peut pas être rattaché à sa jambe, bloquer le paiement.
 */
export async function getPeriodLegBV(db: D1Database, memberId: string, period: string): Promise<{left: number; right: number}> {
  const attributed = await db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN side='L' THEN bv_amount ELSE 0 END),0) AS left_bv,
    COALESCE(SUM(CASE WHEN side='R' THEN bv_amount ELSE 0 END),0) AS right_bv
    FROM bv_attributions WHERE ancestor_id=? AND period=? AND reversed_at IS NULL`)
    .bind(memberId, period).first() as any
  const legacy = await db.prepare(`SELECT id,source_member_id,bv_amount FROM bv_logs
    WHERE member_id=? AND period=? AND bv_type='propagated' AND id NOT LIKE 'bve-%'`)
    .bind(memberId,period).all()
  let left = Number(attributed?.left_bv || 0), right = Number(attributed?.right_bv || 0)
  for (const log of legacy.results as any[]) {
    // Reconstituer la jambe du descendant au regard de l'ancêtre. Une chaîne
    // déplacée/brisée n'est PAS supposée : elle doit être rapprochée à part.
    const side = await db.prepare(`WITH RECURSIVE chain(id,parent_id,side,depth) AS (
      SELECT id,binary_parent_id,binary_position,0 FROM members WHERE id=?
      UNION ALL SELECT m.id,m.binary_parent_id,m.binary_position,c.depth+1
      FROM members m JOIN chain c ON m.id=c.parent_id
      WHERE c.depth<100 AND c.id<>?
    ) SELECT side FROM chain WHERE parent_id=? LIMIT 1`)
      .bind(log.source_member_id,memberId,memberId).first() as any
    if (side?.side !== 'L' && side?.side !== 'R')
      throw new Error(`BV historique sans jambe vérifiable : ${log.id} (${period})`)
    if (side.side === 'L') left += Number(log.bv_amount)
    else right += Number(log.bv_amount)
  }
  return {left, right}
}

/**
 * checkMonthlyQualification — Nouveau système Prime de Leadership (Session H)
 *
 * Retourne le rang mensuel effectif (string) ou null (pas de paiement ce mois).
 *
 * Règles : licence et titre à vie requis ; BV de la petite jambe du mois
 * (seuil strictement positif) ; plafond du titre à vie et plancher configurable
 * sur le plus haut rang déjà attribué, y compris les commissions pending.
 * Les recrues du mois ne sont pas un critère de commission Leadership.
 */
export async function checkMonthlyQualification(
  db: D1Database,
  memberId: string,
  member: any,
  period: string
): Promise<string | null> {
  if (!member.license_active) return null
  if (member.member_status === 'Membre' || member.member_status === 'Client') return null

  const realRank = member.current_rank as string
  if (!realRank || realRank === 'none') return null
  // Aucun historique de titres datés par rang : si la dernière promotion
  // est postérieure au mois examiné, ne pas prêter ce titre au mois passé.
  if (member.rank_achieved_at && String(member.rank_achieved_at).substring(0,7) > period) return null

  // Charger tous les rangs par ordre décroissant
  const ranksResult = await db.prepare(
    `SELECT * FROM rank_config ORDER BY rank_order DESC`
  ).all()
  const ranks = ranksResult.results as any[]

  // Trouver la config du rang réel
  const realRankConfig = ranks.find(r => r.rank_name === realRank)
  if (!realRankConfig) return null

  // Depuis le 1er du mois, y compris le premier mois de bascule (choix 1.B).
  // Les colonnes members.*_bv_monthly n'ont pas de période fiable et les
  // overrides mensuels anciens n'ont pas de date d'effet : ne pas les utiliser.
  const legs = await getPeriodLegBV(db, memberId, period)
  const smallLegMonthly = Math.min(legs.left, legs.right)

  // Rang BV mensuel : rang le plus élevé dont min_monthly_bv_leg ≤ petite jambe mensuelle
  // Si min_monthly_bv_leg = 0 → ce rang est toujours atteint côté BV (non bloquant)
  let bvMonthlyRank: string = 'none'
  for (const rank of ranks) {
    // Ne pas dépasser le rang réel
    if (getRankIndex(rank.rank_name) > getRankIndex(realRank)) continue
    const threshold = rank.min_monthly_bv_leg || 0
    if (threshold > 0 && smallLegMonthly >= threshold) {
      bvMonthlyRank = rank.rank_name
      break
    }
  }

  // La commission Leadership ne requiert PAS de nouveaux directs ce mois :
  // min_directs reste un critère du titre à vie, pas de la commission.
  const effectiveIdx = getRankIndex(bvMonthlyRank)
  const effectiveRank = RANK_ORDER[effectiveIdx] || 'none'

  if (effectiveRank === 'none') return null

  // Plancher fondé sur le PLUS HAUT rang déjà attribué, même pending (2.A).
  // Une commission annulée n'est pas considérée payée. Le plafond reste le titre.
  const history = await db.prepare(`SELECT rank_at_time,description FROM commissions
    WHERE member_id=? AND type='prime_leadership' AND status NOT IN ('cancelled','rejected')
      AND period<=?`).bind(memberId,period).all()
  let highestPaidIdx = 0
  for (const award of history.results as any[]) {
    const rank = award.rank_at_time && getRankIndex(award.rank_at_time) > 0
      ? award.rank_at_time
      : RANK_ORDER.find(r => r !== 'none' && String(award.description || '').startsWith(`Prime de Leadership ${r}`))
    highestPaidIdx = Math.max(highestPaidIdx, getRankIndex(rank || 'none'))
  }
  const highestConfig = ranks.find(r => r.rank_name === RANK_ORDER[highestPaidIdx])
  const floorRanks = Number(highestConfig?.monthly_floor_ranks ?? realRankConfig.monthly_floor_ranks ?? 2)
  if (highestPaidIdx > 0 && effectiveIdx < Math.max(1, highestPaidIdx - floorRanks)) return null

  return effectiveRank
}

// ── HOLDING TANK & PLACEMENT ──────────────────────────────────

/**
 * Place un membre depuis le Holding Tank dans l'arbre binaire
 * Déclenche la BVQueue après placement
 */
export async function placeMemberFromHoldingTank(
  db: D1Database,
  memberId: string,
  parentId: string,
  position: 'L' | 'R',
  placedBy: string,       // adminId OU memberId (sponsor) — utilisé pour logs uniquement
  isAdmin: boolean = true // false quand c'est le sponsor qui place (évite FK violation sur admin_users)
): Promise<{ success: boolean; message: string }> {
  // Chercher le membre — accepter in_holding_tank=1 OU entry holding_tank waiting
  // HT-FIX : on recherche aussi les membres dont holding_tank.status='waiting'
  // même si in_holding_tank=0 (désync possible après placement direct en DB)
  const member = await db.prepare(
    `SELECT m.* FROM members m
     WHERE m.id = ?
     AND (m.in_holding_tank = 1
          OR EXISTS (SELECT 1 FROM holding_tank ht WHERE ht.member_id = m.id AND ht.status = 'waiting'))`
  ).bind(memberId).first() as any
  if (!member) return { success: false, message: 'Membre non trouvé en Holding Tank' }

  // HT-FIX — Détecter les cas de désync AVANT le placement :
  // Si in_holding_tank=0 ET binary_parent_id existe → le membre est DÉJÀ PLACÉ
  // (holding_tank.status='waiting' est orphelin). Corriger la désync et retourner SUCCESS
  // car le résultat final (membre dans l'arbre) est correct — pas une erreur pour l'admin.
  if (!member.in_holding_tank && member.binary_parent_id) {
    // Le membre est déjà dans l'arbre — corriger l'entrée holding_tank orpheline
    // placed_by REFERENCES admin_users(id) — NULL ici pour éviter FK violation.
    // La route admin complète placed_by APRÈS via son propre try/catch.
    await db.prepare(
      `UPDATE holding_tank SET status = 'placed', placed_at = datetime('now'), placed_by = NULL
       WHERE member_id = ? AND status = 'waiting'`
    ).bind(memberId).run()
    return {
      success: true,
      message: `Membre (${member.unique_id}) déjà placé dans l'arbre (position ${member.binary_position}). Entrée Holding Tank synchronisée automatiquement.`
    }
  }

  // Forcer la cohérence : s'assurer que in_holding_tank = 1 si pas encore fait
  if (!member.in_holding_tank) {
    await db.prepare(`UPDATE members SET in_holding_tank = 1 WHERE id = ?`).bind(memberId).run()
  }

  // HOLD_001 — Vérifier que le slot est libre (via binary_parent_id + binary_position)
  const existing = await db.prepare(
    `SELECT id FROM members WHERE binary_parent_id = ? AND binary_position = ? AND in_holding_tank = 0`
  ).bind(parentId, position).first()
  if (existing) return { success: false, message: `HOLD_001 — Slot ${position} déjà occupé` }

  // HOLD_002 — Vérification directe sur la colonne binary_left_id / binary_right_id du parent
  // Garde-fou contre toute désynchronisation entre la colonne du parent et binary_parent_id de l'enfant
  const colParent = position === 'L' ? 'binary_left_id' : 'binary_right_id'
  const parentNode = await db.prepare(
    `SELECT binary_left_id, binary_right_id FROM members WHERE id = ?`
  ).bind(parentId).first() as any
  const colCurrentValue = position === 'L' ? parentNode?.binary_left_id : parentNode?.binary_right_id
  if (colCurrentValue && colCurrentValue !== memberId) {
    // La colonne pointe déjà vers un autre membre : désynchronisation détectée → bloquer
    return {
      success: false,
      message: `HOLD_002 — Désynchronisation détectée : colonne ${colParent} du parent pointe vers ${colCurrentValue} (attendu NULL ou ${memberId}). Nettoyez le slot via le panneau admin avant de réessayer.`
    }
  }

  // ── Mise à jour du membre placé ─────────────────────────────
  await db.prepare(
    `UPDATE members SET
      binary_parent_id = ?,
      binary_position  = ?,
      in_holding_tank  = 0,
      updated_at = datetime('now')
     WHERE id = ?`
  ).bind(parentId, position, memberId).run()

  // ── Mise à jour du parent (binary_left_id ou binary_right_id) ─
  await db.prepare(
    `UPDATE members SET ${colParent} = ?, updated_at = datetime('now') WHERE id = ?`
  ).bind(memberId, parentId).run()

  // ── Mettre à jour holding_tank.status → 'placed' ────────────
  // HT-FIX : s'assurer que TOUTES les entrées waiting de ce membre sont marquées placed
  // (évite les apparitions fantômes dans l'admin HT)
  // placed_by REFERENCES admin_users(id) — TOUJOURS NULL ici pour éviter toute FK violation.
  // Le placed_by est mis à jour par la route admin APRÈS ce retour (dans le try/catch post-placement).
  await db.prepare(
    `UPDATE holding_tank SET status = 'placed', placed_at = datetime('now'), placed_by = NULL
     WHERE member_id = ? AND status = 'waiting'`
  ).bind(memberId).run()

  // ── Opérations post-placement (non bloquantes) ──────────────
  // Chaque bloc est isolé dans un try/catch : une erreur ici
  // ne doit JAMAIS annuler un placement déjà enregistré en DB.

  // 1. Traiter les BV en queue pour ce membre
  try {
    const pendingBVItems = await db.prepare(
      `SELECT * FROM bv_queue WHERE member_id = ? AND status IN ('pending','failed','processing') ORDER BY created_at ASC`
    ).bind(memberId).all() as any

    for (const item of (pendingBVItems.results || [])) {
      try {
        await db.prepare(
          `UPDATE bv_queue SET status = 'processing', attempts = attempts + 1 WHERE id = ?`
        ).bind(item.id).run()

        // Idempotence via bv_propagated
        if (item.package_order_id) {
          const order = await db.prepare(
            `SELECT bv_propagated FROM package_orders WHERE id = ?`
          ).bind(item.package_order_id).first() as any
          if (order?.bv_propagated) {
            await db.prepare(
              `UPDATE bv_queue SET status = 'completed', processed_at = datetime('now') WHERE id = ?`
            ).bind(item.id).run()
            continue
          }
        }

        await propagateBV(db, item.member_id, item.bv_amount, item.period, item.package_order_id)

        await db.prepare(
          `UPDATE bv_queue SET status = 'completed', processed_at = datetime('now') WHERE id = ?`
        ).bind(item.id).run()
      } catch (err: any) {
        await db.prepare(
          `UPDATE bv_queue SET status = 'failed', last_error = ? WHERE id = ?`
        ).bind(err.message || 'Erreur propagation', item.id).run()
      }
    }
  } catch (_bvErr) {
    // BV queue non bloquante — le placement est déjà enregistré
  }

  // 2. Notification au membre placé
  try {
    await createNotification(db, memberId, 'success', 'Placé dans l\'arbre',
      `Vous avez été placé dans l'arbre binaire à la position ${position === 'L' ? 'Gauche' : 'Droite'}.`)
  } catch (_notifErr) { /* non bloquant */ }

  // 3. Enqueue recalcul rang pour le membre placé ET son parent
  //    IMPORTANT : on insère memberId (pas parentId) — FK members(id)
  //    On ignore ROOT car son rang n'existe pas dans le système
  try {
    await db.prepare(
      `INSERT OR IGNORE INTO rank_queue (id, member_id, trigger_event, status)
       VALUES (?, ?, 'placement', 'pending')`
    ).bind(generateId(), memberId).run()
  } catch (_rqErr) { /* non bloquant */ }

  try {
    // Enqueue le parent seulement s'il n'est pas ROOT
    const parentMember = await db.prepare(
      `SELECT unique_id FROM members WHERE id = ?`
    ).bind(parentId).first() as any
    if (parentMember && parentMember.unique_id !== 'ROOT') {
      await db.prepare(
        `INSERT OR IGNORE INTO rank_queue (id, member_id, trigger_event, status)
         VALUES (?, ?, 'placement', 'pending')`
      ).bind(generateId(), parentId).run()
    }
  } catch (_rqParentErr) { /* non bloquant */ }

  return { success: true, message: 'Membre placé avec succès dans l\'arbre binaire' }
}

// ── RESET BV MENSUEL ──────────────────────────────────────────

/**
 * Reset des BV mensuels — 1er du mois à 00h01
 * NB : fast_start_bv n'est PAS remis à 0 (B4 — indépendant du mois)
 */
/**
 * resetMonthlyBV — Remet à zéro les BV mensuels de tous les membres.
 * Enregistre la date/heure du reset dans compensation_config.bv_reset_last_at.
 * fast_start_bv intentionnellement NON remis à 0.
 */
export async function resetMonthlyBV(_db: D1Database): Promise<void> {
  // Existing monthly balances span unreconciled periods. Do not destroy them.
  throw new Error('Reset BV mensuel bloqué : rapprochement historique requis')
}

/**
 * shouldResetBV — Vérifie si le reset BV automatique doit tourner maintenant.
 *
 * Logique :
 *   1. Lire bv_reset_auto (true/false) — si false, jamais automatique
 *   2. Lire bv_reset_cycle_days  — durée du cycle en jours (défaut 30)
 *   3. Lire bv_reset_timezone    — ex: 'Indian/Mauritius' (défaut)
 *   4. Lire bv_reset_hour        — heure locale du reset (défaut 0 = minuit)
 *   5. Lire bv_reset_last_at     — date/heure du dernier reset (vide = jamais fait)
 *
 * Le reset doit tourner si :
 *   - Mode automatique actif
 *   - L'heure locale actuelle dans le fuseau configuré = bv_reset_hour
 *   - Nombre de jours écoulés depuis le dernier reset >= bv_reset_cycle_days
 *     (ou jamais fait → reset immédiat à la prochaine heure configurée)
 */
async function shouldResetBV(db: D1Database): Promise<boolean> {
  const cfgRows = await db.prepare(
    `SELECT key, value FROM compensation_config
     WHERE key IN ('bv_reset_auto','bv_reset_mode','bv_reset_cycle_days','bv_reset_timezone','bv_reset_hour','bv_reset_last_at')`
  ).all()

  const cfg: Record<string, string> = {}
  for (const row of cfgRows.results as any[]) cfg[row.key] = row.value

  // Mode manuel → pas de reset automatique
  if (cfg['bv_reset_auto'] === 'false') return false

  const resetMode    = cfg['bv_reset_mode'] || 'cycle'        // 'cycle' | 'first_of_month'
  const cycleDays    = parseInt(cfg['bv_reset_cycle_days'] || '30', 10)
  const timezone     = cfg['bv_reset_timezone'] || 'Indian/Mauritius'
  const resetHour    = parseInt(cfg['bv_reset_hour'] || '0', 10)
  const lastResetStr = cfg['bv_reset_last_at'] || ''

  const nowUTC = new Date()

  // ── Calcul heure/jour/mois locaux dans le fuseau configuré ──────
  let localHour: number
  let localDay: number
  let localMonth: string  // "YYYY-MM"
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
      hour12: false
    })
    const p = fmt.formatToParts(nowUTC)
    const get = (t: string) => p.find(x => x.type === t)?.value || '0'
    localHour  = parseInt(get('hour'), 10)
    localDay   = parseInt(get('day'),  10)
    localMonth = `${get('year')}-${get('month')}`
  } catch {
    // Fallback UTC+4 (Maurice)
    const offsetMs = 4 * 60 * 60 * 1000
    const local    = new Date(nowUTC.getTime() + offsetMs)
    localHour  = local.getUTCHours()
    localDay   = local.getUTCDate()
    localMonth = `${local.getUTCFullYear()}-${String(local.getUTCMonth() + 1).padStart(2, '0')}`
  }

  // Condition commune : on est bien à l'heure configurée
  if (localHour !== resetHour) return false

  // ── MODE 1 : 1er du mois ────────────────────────────────────────
  if (resetMode === 'first_of_month') {
    // Doit être le 1er du mois (heure locale)
    if (localDay !== 1) return false
    // Ne pas refaire si déjà fait ce mois-ci
    if (lastResetStr) {
      const lastReset = new Date(lastResetStr.replace(' ', 'T') + 'Z')
      const fmtLast = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone, year: 'numeric', month: '2-digit'
      })
      const lastMonth = fmtLast.format(lastReset).substring(0, 7)
      if (lastMonth === localMonth) return false
    }
    return true
  }

  // ── MODE 2 : cycle en jours glissants (défaut) ──────────────────
  if (!lastResetStr) return true  // jamais fait → reset immédiat à la prochaine heure configurée
  const lastReset  = new Date(lastResetStr.replace(' ', 'T') + 'Z')
  const elapsedMs  = nowUTC.getTime() - lastReset.getTime()
  const elapsedDays = elapsedMs / (1000 * 60 * 60 * 24)
  return elapsedDays >= cycleDays
}

// ── ORCHESTRATEUR ─────────────────────────────────────────────

/**
 * Orchestrateur principal — appelé toutes les heures via POST /admin/orchestrate
 *
 * À chaque appel :
 *   - Traite BV Queue, Rank Queue, paiements journaliers
 *   - Vérifie si le reset BV mensuel automatique doit tourner (selon config admin)
 *   - Le 1er du mois à 02h : calcule les commissions du mois précédent
 */
export async function orchestrateur(db: D1Database, env?: any): Promise<any> {
  // ⚠️ Cloudflare Workers tourne en UTC — on convertit en heure Maurice (UTC+4)
  const now = new Date()
  const nowMauritius = new Date(now.getTime() + 4 * 60 * 60 * 1000) // UTC+4
  const isFirstOfMonth = nowMauritius.getUTCDate() === 1

  const bvResult   = await processBVQueue(db)
  const rankResult = await processRankQueue(db)   // W2 — processor rang
  const dailyPaid  = await processDailyPayments(db)
  let wbcDreamiles = 0
  try {
    wbcDreamiles = await processDueWbcDreamiles(db,undefined,100)
  } catch (err: any) {
    console.error('[orchestrateur] DreamMiles WBC échoués (non bloquant):',err?.message || err)
  }

  // Les clôtures et resets mensuels restent désactivés jusqu'au rapprochement
  // des compteurs historiques. Ne pas les déclencher depuis ce cron monolithique.
  const bvResetDone = false
  const commResult = null

  // FS-D : vérification périodique Fast Start
  try {
    const activeFastStarts = await db.prepare(
      `SELECT id FROM members
       WHERE fast_start_start_date IS NOT NULL
         AND fast_start_completed = 0`
    ).all()
    for (const m of activeFastStarts.results as any[]) {
      await checkFastStart(db, m.id)
    }
  } catch (fsErr: any) {
    console.error('[orchestrateur] Fast Start check échoué (non bloquant):', fsErr?.message || fsErr)
  }

  // CC-EXP : expiration automatique des Crédits de Croissance arrivés à échéance
  let ccExpired = 0
  try {
    ccExpired = await expireCreditssCroissance(db)
  } catch (ccErr: any) {
    console.error('[orchestrateur] Expiration CC échouée (non bloquant):', ccErr?.message || ccErr)
  }

  // CC-AVAIL : libération des CC dont available_at est atteint (held → available) + notifications
  try {
    await releaseAvailableCC(db)
  } catch (ccRErr: any) {
    console.error('[orchestrateur] Libération CC échouée (non bloquant):', ccRErr?.message || ccRErr)
  }

  // RS-UNLOCK : libération automatique des Réserves Stratégiques arrivées à terme
  let rsUnlocked = 0
  try {
    rsUnlocked = await releaseMaturedRS(db)
  } catch (rsErr: any) {
    console.error('[orchestrateur] Libération RS échouée (non bloquant):', rsErr?.message || rsErr)
  }

  // ── ABONNEMENTS : prélèvement rolling (quotidien) ou fixed (1er du mois) ─────────
  let subscriptionResult: any = null
  try {
    const subBillingCfg = await db.prepare(
      `SELECT value FROM system_config WHERE key = 'subscription_billing_mode'`
    ).first() as any
    const subBillingMode = subBillingCfg?.value || 'fixed'
    // rolling → s'exécute chaque jour (next_billing_date <= today)
    // fixed   → s'exécute uniquement le 1er du mois calendaire
    const shouldRunSubscriptions = subBillingMode === 'rolling' || isFirstOfMonth
    if (shouldRunSubscriptions) {
      subscriptionResult = await processMonthlySubscriptions(db, env)
      console.log(`[orchestrateur] Abonnements traités (mode=${subBillingMode}): ${JSON.stringify(subscriptionResult)}`)
    } else {
      console.log(`[orchestrateur] Abonnements ignorés (mode=fixed, pas le 1er du mois)`)
    }
  } catch (subErr: any) {
    console.error('[orchestrateur] Abonnements échoué (non bloquant):', subErr?.message || subErr)
  }

  // ── RETRIES CB : tentatives de re-débit Stripe pour paiements échoués ─────────
  // NOTE: le scheduled handler (Workers native cron) ne fonctionne pas sur Pages
  // → on appelle ces fonctions ici, via cron-job.org → POST /api/cron/orchestrateur
  try {
    await processSubscriptionCBRetries(db, env)
    console.log('[orchestrateur] processSubscriptionCBRetries terminé')
  } catch (retryErr: any) {
    console.error('[orchestrateur] processSubscriptionCBRetries échoué (non bloquant):', retryErr?.message)
  }

  // ── RAPPELS EMAIL J-N avant prochaine échéance ─────────
  try {
    await sendSubscriptionReminderEmails(db)
    console.log('[orchestrateur] sendSubscriptionReminderEmails terminé')
  } catch (reminderErr: any) {
    console.error('[orchestrateur] sendSubscriptionReminderEmails échoué (non bloquant):', reminderErr?.message)
  }

  // Un run du cron n'est pas nécessairement un traitement d'abonnements réussi.
  // Conserver les deux informations séparément pour détecter les échecs.
  try {
    const completedAt = new Date().toISOString()
    const billingStatus = subscriptionResult && subscriptionResult.errors === 0 ? 'ok' : 'error'
    await db.batch([
      db.prepare(`INSERT INTO system_config (key,value) VALUES ('cron_last_run',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(completedAt),
      db.prepare(`INSERT INTO system_config (key,value) VALUES ('subscription_last_status',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(`${billingStatus}:${completedAt}`),
    ])
  } catch (e: any) { console.error('[orchestrateur] Suivi d’exécution indisponible:',e?.message) }

  return { bvResult, rankResult, dailyPaid, wbcDreamiles, commResult, ccExpired, rsUnlocked, bvResetDone, subscriptionResult }
}

// ── OPÉRATIONS WALLET ─────────────────────────────────────────

/**
 * W1 — Opération atomique sur le wallet
 * credit → wallet_balance (retirable)
 * pending → pending_balance (non retirable, pour commissions M+1)
 */
export async function walletOperation(
  db: D1Database,
  memberId: string,
  amount: number,
  type: 'credit' | 'debit' | 'pending',
  source: string,
  description?: string,
  referenceId?: string
): Promise<void> {
  // Horodatage en heure de Maurice (UTC+4) pour tous les enregistrements
  const mauritiusNowStr = (() => {
    const d = new Date(Date.now() + 4 * 60 * 60 * 1000)
    return d.toISOString().replace('T', ' ').substring(0, 19)
  })()

  // GUARD : s'assurer que le wallet existe avant toute opération
  // Évite la FK violation sur wallet_transactions.member_id → members(id)
  // et garantit que les UPDATE wallets affectent bien une ligne
  await db.prepare(
    `INSERT OR IGNORE INTO wallets (id, member_id, balance, total_earned, total_withdrawn, pending_balance)
     VALUES (lower(hex(randomblob(16))), ?, 0, 0, 0, 0)`
  ).bind(memberId).run()

  if (type === 'credit') {
    const walletBefore = await db.prepare(`SELECT balance FROM wallets WHERE member_id = ?`).bind(memberId).first() as any
    const balBefore = walletBefore?.balance ?? 0

    await db.prepare(
      `UPDATE members SET wallet_balance = wallet_balance + ?, updated_at = datetime('now') WHERE id = ?`
    ).bind(amount, memberId).run()
    await db.prepare(
      `UPDATE wallets SET balance = balance + ?, total_earned = total_earned + ?, updated_at = datetime('now') WHERE member_id = ?`
    ).bind(amount, amount, memberId).run()

    // Enregistrer le mouvement — created_at en heure Maurice
    await db.prepare(
      `INSERT INTO wallet_transactions (id, member_id, wallet_type, transaction_type, amount, balance_before, balance_after, description, reference_id, created_at)
       VALUES (lower(hex(randomblob(16))), ?, 'principal', ?, ?, ?, ?, ?, ?, ?)`
    ).bind(memberId, source, amount, balBefore, balBefore + amount,
      description || labelForSource(source), referenceId || null, mauritiusNowStr).run()

  } else if (type === 'debit') {
    const walletBefore = await db.prepare(`SELECT balance FROM wallets WHERE member_id = ?`).bind(memberId).first() as any
    const balBefore = walletBefore?.balance ?? 0

    await db.prepare(
      `UPDATE members SET wallet_balance = wallet_balance - ?, updated_at = datetime('now') WHERE id = ?`
    ).bind(amount, memberId).run()
    await db.prepare(
      `UPDATE wallets SET balance = balance - ?, total_withdrawn = total_withdrawn + ?, updated_at = datetime('now') WHERE member_id = ?`
    ).bind(amount, amount, memberId).run()

    // Enregistrer le mouvement — created_at en heure Maurice
    await db.prepare(
      `INSERT INTO wallet_transactions (id, member_id, wallet_type, transaction_type, amount, balance_before, balance_after, description, reference_id, created_at)
       VALUES (lower(hex(randomblob(16))), ?, 'principal', ?, ?, ?, ?, ?, ?, ?)`
    ).bind(memberId, source, -amount, balBefore, balBefore - amount,
      description || labelForSource(source), referenceId || null, mauritiusNowStr).run()

  } else if (type === 'pending') {
    const walletBefore = await db.prepare(`SELECT pending_balance FROM wallets WHERE member_id = ?`).bind(memberId).first() as any
    const pendBefore = walletBefore?.pending_balance ?? 0

    await db.prepare(
      `UPDATE wallets SET pending_balance = pending_balance + ?, total_earned = total_earned + ?, updated_at = datetime('now') WHERE member_id = ?`
    ).bind(amount, amount, memberId).run()

    // Enregistrer le mouvement — created_at en heure Maurice
    await db.prepare(
      `INSERT INTO wallet_transactions (id, member_id, wallet_type, transaction_type, amount, balance_before, balance_after, description, reference_id, created_at)
       VALUES (lower(hex(randomblob(16))), ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`
    ).bind(memberId, source, amount, pendBefore, pendBefore + amount,
      description || labelForSource(source), referenceId || null, mauritiusNowStr).run()
  }
}

function labelForSource(source: string): string {
  const labels: Record<string, string> = {
    'prime_leadership_daily':           'Prime de Leadership — versement journalier',
    'fast_start_daily':                 'Fast Start Bonus — versement journalier',
    'valorisation_recommandation_daily':'Valorisation Recommandation — versement journalier',
    'bonus_influence_daily':            'Bonus d\'Influence — versement journalier',
    'bonus_rayonnement_daily':          'Bonus de Rayonnement — versement journalier',
    'prime_leadership':                 'Prime de Leadership créditée',
    'fast_start':                       'Fast Start Bonus crédité',
    'valorisation_recommandation':      'Valorisation Recommandation créditée',
    'bonus_influence':                  'Bonus d\'Influence crédité',
    'bonus_rayonnement':                'Bonus de Rayonnement crédité',
    'retrait':                          'Retrait demandé',
    'debit_withdrawal':                 'Retrait exécuté',
    'dreamiles_conversion':             'Conversion Dreamiles → USD',
  }
  return labels[source] || source
}

// ── NOTIFICATIONS ─────────────────────────────────────────────

export async function createNotification(
  db: D1Database,
  memberId: string,
  type: string,
  title: string,
  message: string
): Promise<void> {
  // 1. Insérer la nouvelle notification
  await db.prepare(
    `INSERT INTO notifications (id, member_id, type, title, message) VALUES (?, ?, ?, ?, ?)`
  ).bind(generateId(), memberId, type, title, message).run()

  // 2. Purge automatique : garder max 100 notifications par membre
  // (supprime les plus anciennes lues en premier, au-delà de 100)
  // Non-bloquant : une erreur ici ne doit pas faire échouer la notification principale
  try {
    await db.prepare(
      `DELETE FROM notifications
       WHERE member_id = ?
         AND id NOT IN (
           SELECT id FROM notifications
           WHERE member_id = ?
           ORDER BY created_at DESC
           LIMIT 100
         )`
    ).bind(memberId, memberId).run()
  } catch (_e) { /* non-bloquant */ }
}

// ── UTILITAIRES ───────────────────────────────────────────────

async function getConfigPct(db: D1Database, key: string, defaultVal: number): Promise<number> {
  const r = await db.prepare(
    `SELECT value FROM compensation_config WHERE key = ?`
  ).bind(key).first() as any
  return r ? parseFloat(r.value) : defaultVal
}

async function getConfigStr(db: D1Database, key: string, defaultVal: string): Promise<string> {
  const r = await db.prepare(
    `SELECT value FROM compensation_config WHERE key = ?`
  ).bind(key).first() as any
  return r?.value || defaultVal
}

// ── RECALCUL BONUS RÉTROACTIF ────────────────────────────────

/**
 * recalculBonusRetroactif — Recalcul complet des bonus d'un membre pour un mois donné.
 *
 * Appelé dans deux contextes :
 *   A) Post-activation/upgrade de package (activateAndReward §7)
 *      → le membre vient de changer de package, ses conditions rayonnement/influence
 *        peuvent maintenant être satisfaites pour les filleuls qualifiés ce mois.
 *   B) Recalcul admin manuel (route POST /admin/members/:id/recalcul-bonus)
 *      → l'admin force le recalcul pour corriger des cas historiques.
 *
 * RÈGLE RÉTROACTIVITÉ INTRA-MOIS (retroactivite_intra_mois_enabled) :
 *   Si cette clé bonus_config est 'false', les conditions de validation mensuelle
 *   (BV mensuel, parrainage ce mois) restent actives même en recalcul.
 *   Si 'true' (défaut), ces conditions sont ignorées en mode recalcul pour permettre
 *   la rétroactivité : un membre qualifié à n'importe quel moment du mois
 *   reçoit tous les bonus des filleuls qualifiés plus tôt dans ce mois.
 *
 * @param db       Base D1
 * @param memberId Membre dont on recalcule les bonus
 * @param period   Période 'YYYY-MM'
 * @param forceRetro  true = ignorer conditions BV mensuel/parrainage (mode rétroactif forcé)
 */
/** Compléter les bonus du mois courant lorsqu'un sponsor devient éligible
 * après l'attribution monétaire d'un de ses descendants. Aucune purge de
 * commission ni d'échéancier : les montants déjà accordés restent immuables.
 */
async function reconcileAwardBonuses(db: D1Database, memberId: string, period: string): Promise<void> {
  await reconcileImmediateBonuses(db,memberId,period)
  const sponsor = await db.prepare(`SELECT sponsor_id FROM members WHERE id=?`).bind(memberId).first() as any
  if (sponsor?.sponsor_id) {
    const incomplete = await db.prepare(`SELECT 1 FROM leadership_immediate_awards
      WHERE member_id=? AND period=? AND status!='completed' LIMIT 1`)
      .bind(sponsor.sponsor_id,period).first()
    if (!incomplete) await reconcileImmediateBonuses(db,sponsor.sponsor_id,period)
  }
}

async function reconcileImmediateBonuses(db: D1Database, memberId: string, period: string): Promise<{ rayonnement: number; influence: number; details: string[] }> {
  if (period !== getMauritiusDateStr().substring(0,7))
    throw new Error('Rapprochement immédiat réservé au mois courant')
  // A partial award from another member cannot freeze the whole month. Source
  // commissions are visible to bonuses only after their own claim is complete.
  const ownClaim = await db.prepare(`SELECT 1 FROM leadership_immediate_awards
    WHERE member_id=? AND period=? AND status!='completed' LIMIT 1`).bind(memberId,period).first()
  if (ownClaim) throw new Error('Prime immédiate du membre incomplète : rapprochement suspendu')
  if (!await isProspectiveMember(db,memberId,await leadershipLaunchAt(db)))
    return {rayonnement:0,influence:0,details:['Avant lancement : aucun nouveau bonus']}
  const phase = await db.prepare(`SELECT value FROM system_config WHERE key=?`)
    .bind(`leadership_bonus_phase_${period}`).first() as any
  if (phase?.value) throw new Error('Bonus de la période déjà clôturés')
  const member = await db.prepare(`SELECT current_rank FROM members WHERE id=?`).bind(memberId).first() as any
  if (!member) return { rayonnement: 0, influence: 0, details: ['Membre introuvable'] }
  const beforeRay = await db.prepare(`SELECT COALESCE(SUM(amount),0) AS total FROM commissions
    WHERE member_id=? AND period=? AND type='bonus_rayonnement'
      AND status IN ('pending','approved','paid')`).bind(memberId,period).first() as any
  if (await isBonusEnabled(db,'rayonnement_enabled')) {
    const row = await db.prepare(`SELECT
      COALESCE((SELECT monthly_cap FROM rank_config WHERE rank_name=?),0) AS cap,
      COALESCE((SELECT SUM(amount) FROM commissions WHERE member_id=? AND period=?
        AND type IN ('prime_leadership','bonus_influence','bonus_rayonnement')
        AND status IN ('pending','approved','paid')),0) AS spent`)
      .bind(member.current_rank,memberId,period).first() as any
    await calculateRayonnementBonus(db,memberId,period,Math.max(0,Number(row?.cap||0)-Number(row?.spent||0)),false,true)
  }
  let influence = 0
  if (await isBonusEnabled(db,'influence_enabled')) {
    const sources = await db.prepare(`WITH RECURSIVE downline(id,depth) AS (
      SELECT id,0 FROM members WHERE id=?
      UNION ALL SELECT m.id,d.depth+1 FROM members m JOIN downline d ON m.sponsor_id=d.id
      WHERE d.depth<5
    ) SELECT c.member_id,COALESCE(SUM(c.amount),0) AS prime,
      COALESCE((SELECT monthly_cap FROM rank_config WHERE rank_name=m.current_rank),0) AS cap
      FROM downline d JOIN members m ON m.id=d.id
      JOIN commissions c ON c.member_id=m.id AND c.period=? AND c.type='prime_leadership'
        AND c.status IN ('pending','approved','paid') AND c.amount>0
        AND NOT EXISTS (SELECT 1 FROM leadership_immediate_awards a
          WHERE a.commission_id=c.id AND a.status!='completed')
      WHERE d.depth>0 AND datetime(m.created_at)>=datetime(?)
      GROUP BY c.member_id`).bind(memberId,period,await leadershipLaunchAt(db)).all()
    for (const row of sources.results as any[]) {
      const added = await calculateInfluenceBonus(db,row.member_id,Number(row.prime),period,
        Math.max(0,Number(row.cap)-Number(row.prime)),false,true)
      if (added) {
        influence += added
        await db.prepare(`UPDATE monthly_validations SET influence_bonus=COALESCE(influence_bonus,0)+?
          WHERE member_id=? AND period=?`).bind(added,row.member_id,period).run()
      }
    }
  }
  const afterRay = await db.prepare(`SELECT COALESCE(SUM(amount),0) AS total FROM commissions
    WHERE member_id=? AND period=? AND type='bonus_rayonnement'
      AND status IN ('pending','approved','paid')`).bind(memberId,period).first() as any
  return { rayonnement: Math.max(0,Number(afterRay?.total||0)-Number(beforeRay?.total||0)),
    influence,details:['Compléments périodés sans purge'] }
}

export async function recalculBonusRetroactif(
  db: D1Database,
  memberId: string,
  period: string,
  forceRetro?: boolean
): Promise<{ rayonnement: number; influence: number; details: string[] }> {
  const details: string[] = []

  // Lire le toggle rétroactivité globale
  const retroEnabled = forceRetro ??
    (await db.prepare(`SELECT value FROM bonus_config WHERE key = 'retroactivite_intra_mois_enabled'`)
      .first() as any)?.value !== 'false'

  // Les clôtures nouvelles sont immuables : cette voie purge les anciennes
  // commissions et échéanciers, donc elle ne doit jamais les toucher.
  const newAwards = await db.prepare(`SELECT member_id FROM leadership_monthly_awards WHERE period=? LIMIT 1`)
    .bind(period).first()
  const immediateAwards = await db.prepare(`SELECT 1 FROM leadership_immediate_awards WHERE period=? LIMIT 1`)
    .bind(period).first()
  if (newAwards)
    throw new Error(`Recalcul rétroactif interdit pour ${period} : clôture mensuelle déjà engagée`)
  const prospectiveStart = await leadershipLaunchAt(db)
  if (immediateAwards || (prospectiveStart && period >= prospectiveStart.substring(0,7)))
    return reconcileImmediateBonuses(db,memberId,period)

  // Relire le membre avec ses données fraîches
  const member = await db.prepare(`SELECT * FROM members WHERE id = ?`).bind(memberId).first() as any
  if (!member) return { rayonnement: 0, influence: 0, details: ['Membre introuvable'] }

  details.push(`Membre : ${member.unique_id} — Rang : ${member.current_rank}`)
  details.push(`Rétroactivité intra-mois : ${retroEnabled ? 'OUI' : 'NON'}`)

  // Récupérer la prime et le cap du membre ce mois
  const mvRow = await db.prepare(
    `SELECT leadership_prime, influence_bonus FROM monthly_validations WHERE member_id = ? AND period = ?`
  ).bind(memberId, period).first() as any
  const memberPrime    = mvRow?.leadership_prime || 0
  const memberInfluence = mvRow?.influence_bonus  || 0

  const memberRankCfg = await db.prepare(
    `SELECT monthly_cap FROM rank_config WHERE rank_name = ?`
  ).bind(member.current_rank).first() as any
  const memberCap = memberRankCfg?.monthly_cap || 0

  let totalRayonnement = 0
  let totalInfluence   = 0

  // ── A) Recalcul RAYONNEMENT du membre ─────────────────────────
  // Conditions vérifiées dans calculateRayonnementBonus :
  //    Package éligible (cat-synex/cat-club ≥ 1000$ = DÉVELOPPEMENT minimum) — toujours vérifiée
  //    Parrainage ce mois  → ignorée si retroEnabled
  //    BV mensuel ≥ seuil  → ignorée si retroEnabled
  if (await isBonusEnabled(db, 'rayonnement_enabled')) {
    // Purge des anciens bonus rayonnement du membre ce mois
    const oldRayRows = await db.prepare(
      `SELECT id, member_id, amount FROM commissions
       WHERE member_id = ? AND type = 'bonus_rayonnement' AND period = ?`
    ).bind(memberId, period).all()
    for (const row of oldRayRows.results as any[]) {
      await db.prepare(
        `UPDATE wallets SET pending_balance = MAX(0, pending_balance - ?) WHERE member_id = ?`
      ).bind(row.amount, row.member_id).run()
    }
    await deleteCommissionsAndPendingEntries(db, (oldRayRows.results as any[]).map(r => r.id))

    const capRay = Math.max(0, memberCap - memberPrime - memberInfluence)
    await calculateRayonnementBonus(db, memberId, period, capRay, retroEnabled)

    // Comptabiliser ce qui a été généré
    const newRayRow = await db.prepare(
      `SELECT COALESCE(SUM(amount),0) as total FROM commissions
       WHERE member_id = ? AND type = 'bonus_rayonnement' AND period = ?`
    ).bind(memberId, period).first() as any
    totalRayonnement = newRayRow?.total || 0
    details.push(`Rayonnement recalculé : $${totalRayonnement.toFixed(2)}`)
  }

  // ── B) Recalcul INFLUENCE depuis chaque filleul direct qualifié ce mois ──
  // Pour chaque filleul direct ayant une prime_leadership ce mois,
  // recalculer l'influence que ce filleul génère vers ses sponsors N1..N5.
  // Conditions vérifiées dans calculateInfluenceBonus :
  //    Rang sponsor >= minRank (Leader) — toujours vérifiée
  //    BV mensuel sponsor >= seuil    → ignorée si retroEnabled
  //    Parrainage sponsor ce mois     → ignorée si retroEnabled
  //    Rang filleul >= minFilleulRank  — toujours vérifiée
  //    BV mensuel filleul >= seuil    → ignorée si retroEnabled
  if (await isBonusEnabled(db, 'influence_enabled')) {
    const directsWithPrime = await db.prepare(
      `SELECT c.member_id as filleul_id, c.amount as prime
       FROM commissions c
       JOIN members m ON m.id = c.member_id
       WHERE m.sponsor_id = ?
         AND c.type = 'prime_leadership'
         AND c.period = ?
         AND c.status IN ('pending','approved','paid')`
    ).bind(memberId, period).all()

    details.push(`Filleuls avec prime ce mois : ${directsWithPrime.results.length}`)

    for (const direct of directsWithPrime.results as any[]) {
      // Purger l'influence depuis CE filleul (vers tous ses sponsors N1..N5)
      const oldInflRows = await db.prepare(
        `SELECT id, member_id, amount FROM commissions
         WHERE source_member_id = ? AND type = 'bonus_influence' AND period = ?`
      ).bind(direct.filleul_id, period).all()
      for (const row of oldInflRows.results as any[]) {
        await db.prepare(
          `UPDATE wallets SET pending_balance = MAX(0, pending_balance - ?) WHERE member_id = ?`
        ).bind(row.amount, row.member_id).run()
      }
      await deleteCommissionsAndPendingEntries(db, (oldInflRows.results as any[]).map(r => r.id))

      // Recalculer l'influence depuis ce filleul
      const filleulRankCfg = await db.prepare(
        `SELECT monthly_cap FROM rank_config
         WHERE rank_name = (SELECT current_rank FROM members WHERE id = ?)`
      ).bind(direct.filleul_id).first() as any
      const filleulCap = filleulRankCfg?.monthly_cap || 0

      const influenceSpent = await calculateInfluenceBonus(
        db, direct.filleul_id, direct.prime, period,
        Math.max(0, filleulCap - direct.prime),
        retroEnabled
      )
      totalInfluence += influenceSpent

      // Mettre à jour monthly_validations du filleul
      await db.prepare(
        `INSERT INTO monthly_validations (member_id, period, leadership_prime, influence_bonus)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(member_id, period) DO UPDATE SET influence_bonus = ?`
      ).bind(direct.filleul_id, period, direct.prime, influenceSpent, influenceSpent).run()
    }
    details.push(`Influence totale recalculée : $${totalInfluence.toFixed(2)}`)
  }

  return { rayonnement: totalRayonnement, influence: totalInfluence, details }
}

async function isBonusEnabled(db: D1Database, key: string): Promise<boolean> {
  const r = await db.prepare(
    `SELECT value FROM bonus_config WHERE key = ?`
  ).bind(key).first() as any
  return r?.value !== 'false'
}

/**
 * FIX B6 — Retourne le taux d'abondement selon le rang
 * Mentor : 10%, Executive+ : 20%
 */
async function getAbondementRate(db: D1Database, rank: string): Promise<number> {
  const rankIdx   = getRankIndex(rank)
  const execIdx   = getRankIndex('Executive')
  const mentorIdx = getRankIndex('Mentor')

  if (rankIdx >= execIdx) {
    const r = await db.prepare(
      `SELECT value FROM compensation_config WHERE key = 'abondement_executive_pct'`
    ).first() as any
    return parseFloat(r?.value || '20') / 100
  } else if (rankIdx >= mentorIdx) {
    const r = await db.prepare(
      `SELECT value FROM compensation_config WHERE key = 'abondement_mentor_pct'`
    ).first() as any
    return parseFloat(r?.value || '10') / 100
  }
  return 0
}

function getNextMonthStart(period: string): string {
  const [year, month] = period.split('-').map(Number)
  const next = new Date(year, month, 1) // month est 0-indexed donc month = next month
  return next.toISOString().substring(0, 10)
}

function getDaysInMonth(dateStr: string): number {
  const d = new Date(dateStr)
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
}

function getPreviousMonth(): string {
  const now  = new Date()
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  return prev.toISOString().substring(0, 7)
}

function getMonthName(dateStr: string): string {
  const months = [
    'Janvier','Février','Mars','Avril','Mai','Juin',
    'Juillet','Août','Septembre','Octobre','Novembre','Décembre'
  ]
  const d = new Date(dateStr)
  return `${months[d.getMonth()]} ${d.getFullYear()}`
}

// ── CRÉDIT DE CROISSANCE — CYCLE DE VIE ──────────────────────

/**
 * releaseAvailableCC — Libère les entrées CC dont available_at est atteint.
 * Passe status 'held' → 'available'.
 * Appelé par l'orchestrateur à chaque run.
 */
export async function releaseAvailableCC(db: D1Database): Promise<void> {
  const now = new Date().toISOString().replace('T',' ').substring(0,19)

  // Trouver les entrées qui vont être libérées (avant la mise à jour)
  const toRelease = await db.prepare(
    `SELECT cc.id, cc.member_id, cc.amount, cc.period, cc.expires_at
     FROM credit_croissance cc
     WHERE cc.status = 'held'
       AND cc.available_at <= ?`
  ).bind(now).all()

  await db.prepare(
    `UPDATE credit_croissance
     SET status     = 'available',
         updated_at = datetime('now')
     WHERE status = 'held'
       AND available_at <= ?`
  ).bind(now).run()

  // Notifier chaque membre dont le CC vient d'être libéré
  for (const entry of toRelease.results as any[]) {
    const monthLabel = getMonthName(entry.period + '-01')
    const expiryDate = entry.expires_at ? entry.expires_at.substring(0,10) : '—'
    await createNotification(
      db, entry.member_id, 'commission',
      ' Crédit de Croissance disponible !',
      `Votre Crédit de Croissance de ${Number(entry.amount).toFixed(2)}$ (${monthLabel}) est maintenant disponible. Utilisez-le avant le ${expiryDate} pour rembourser vos dépenses business.`
    )
  }
}

/**
 * releaseMaturedRS — Libère automatiquement les Réserves Stratégiques
 * dont la date de libération (locked_until) est atteinte.
 * Passe status 'locked' → 'unlocked', crédite le wallet du membre.
 * Envoie des notifications J-30 et J-7 avant libération.
 * Appelé par l'orchestrateur à chaque run.
 */
export async function releaseMaturedRS(db: D1Database): Promise<number> {
  const now     = new Date()
  const nowStr  = now.toISOString().replace('T',' ').substring(0,19)
  const nowDate = now.toISOString().substring(0,10)

  // ── Notifications J-30 avant libération ──
  const in30Days = new Date(now)
  in30Days.setDate(in30Days.getDate() + 30)
  const in30Str  = in30Days.toISOString().substring(0,10)

  const alertJ30 = await db.prepare(
    `SELECT rs.*, m.first_name FROM reserve_strategique rs
     JOIN members m ON m.id = rs.member_id
     WHERE rs.status = 'locked'
       AND rs.locked_until = ?
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.member_id = rs.member_id
           AND n.type = 'info'
           AND n.message LIKE '%libération dans 30 jours%'
           AND n.message LIKE '%' || rs.id || '%'
       )`
  ).bind(in30Str).all()

  for (const rs of alertJ30.results as any[]) {
    await createNotification(
      db, rs.member_id, 'info',
      ' Réserve Stratégique — libération dans 30 jours',
      `Votre Réserve Stratégique de ${Number(rs.amount).toFixed(2)}$ (période ${rs.period}) sera libérée le ${rs.locked_until}. Préparez-vous à utiliser ces fonds ! [ref:${rs.id}]`
    )
  }

  // ── Notifications J-7 avant libération ──
  const in7Days = new Date(now)
  in7Days.setDate(in7Days.getDate() + 7)
  const in7Str = in7Days.toISOString().substring(0,10)

  const alertJ7 = await db.prepare(
    `SELECT rs.*, m.first_name FROM reserve_strategique rs
     JOIN members m ON m.id = rs.member_id
     WHERE rs.status = 'locked'
       AND rs.locked_until = ?
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.member_id = rs.member_id
           AND n.type = 'warning'
           AND n.message LIKE '%libération dans 7 jours%'
           AND n.message LIKE '%' || rs.id || '%'
       )`
  ).bind(in7Str).all()

  for (const rs of alertJ7.results as any[]) {
    await createNotification(
      db, rs.member_id, 'warning',
      ' Réserve Stratégique — libération dans 7 jours !',
      `Dans 7 jours, votre Réserve Stratégique de ${Number(rs.amount).toFixed(2)}$ (période ${rs.period}) sera automatiquement versée sur votre wallet principal. [ref:${rs.id}]`
    )
  }

  // ── CC — Notifications J-7 avant expiration ──
  const ccIn7 = await db.prepare(
    `SELECT cc.id, cc.member_id, cc.amount, cc.period, cc.expires_at,
            (cc.amount - cc.used_amount) as residual
     FROM credit_croissance cc
     WHERE cc.status = 'available'
       AND date(cc.expires_at) = ?
       AND (cc.amount - cc.used_amount) > 0
       AND NOT EXISTS (
         SELECT 1 FROM notifications n
         WHERE n.member_id = cc.member_id
           AND n.type = 'warning'
           AND n.message LIKE '%expire dans 7 jours%'
           AND n.message LIKE '%' || cc.id || '%'
       )`
  ).bind(in7Str).all()

  for (const cc of ccIn7.results as any[]) {
    const monthLabel = getMonthName(cc.period + '-01')
    await createNotification(
      db, cc.member_id, 'warning',
      '️ Crédit de Croissance expirant bientôt !',
      `Votre Crédit de Croissance de ${Number(cc.residual).toFixed(2)}$ (${monthLabel}) expire dans 7 jours (${cc.expires_at?.substring(0,10)}). Soumettez une demande de remboursement avant qu'il ne soit perdu. [ref:${cc.id}]`
    )
  }

  // ── Libération des RS arrivées à terme ──
  const matured = await db.prepare(
    `SELECT rs.*, m.first_name
     FROM reserve_strategique rs
     JOIN members m ON m.id = rs.member_id
     WHERE rs.status = 'locked'
       AND rs.locked_until <= ?`
  ).bind(nowDate).all()

  let count = 0
  for (const rs of matured.results as any[]) {
    const amount = Number(rs.amount)

    // Mettre à jour le statut
    await db.prepare(
      `UPDATE reserve_strategique
       SET status = 'unlocked', unlocked_at = datetime('now'), updated_at = datetime('now')
       WHERE id = ?`
    ).bind(rs.id).run()

    // Créditer le wallet principal
    await walletOperation(db, rs.member_id, amount, 'credit', 'reserve_strategique_unlock',
      `Réserve Stratégique libérée — période ${rs.period} (abondement ${(Number(rs.abondement_rate||0)*100).toFixed(0)}%)`,
      rs.id)

    // Mettre à jour le compteur members
    await db.prepare(
      `UPDATE members SET reserve_strategique = MAX(0, reserve_strategique - ?), updated_at = datetime('now') WHERE id = ?`
    ).bind(amount, rs.member_id).run()

    // Commission RS — marquer comme libérée
    await db.prepare(
      `UPDATE commissions SET status = 'approved', updated_at = datetime('now')
       WHERE member_id = ? AND period = ? AND type = 'reserve_strategique' AND status = 'locked'`
    ).bind(rs.member_id, rs.period).run()

    // Notification de libération
    await createNotification(
      db, rs.member_id, 'commission',
      ' Réserve Stratégique libérée !',
      `Votre Réserve Stratégique de ${amount.toFixed(2)}$ (période ${rs.period}) a été versée sur votre wallet principal. Félicitations pour votre engagement de 3 ans !`
    )

    count++
  }
  return count
}

/**
 * expireCreditssCroissance — Expire les CC dont expires_at est dépassé et
 * qui n'ont pas été entièrement utilisés.
 * Débite le solde CC du membre, insère un journal débit avec libellé premium.
 * Appelé par l'orchestrateur à chaque run.
 */
export async function expireCreditssCroissance(db: D1Database): Promise<number> {
  const now = new Date().toISOString().replace('T',' ').substring(0,19)

  // Trouver toutes les entrées expirées avec montant résiduel
  const expired = await db.prepare(
    `SELECT cc.*, m.credit_croissance as member_cc
     FROM credit_croissance cc
     JOIN members m ON m.id = cc.member_id
     WHERE cc.status = 'available'
       AND cc.expires_at <= ?
       AND cc.amount > cc.used_amount`
  ).bind(now).all()

  let count = 0
  for (const entry of expired.results as any[]) {
    const residual = entry.amount - entry.used_amount
    if (residual <= 0) continue

    // Marquer expirée
    await db.prepare(
      `UPDATE credit_croissance
       SET status     = 'expired',
           updated_at = datetime('now')
       WHERE id = ?`
    ).bind(entry.id).run()

    // Solde après expiration (source de vérité = table credit_croissance)
    const balAfterExp = await getCCBalance(db, entry.member_id)

    // Journal débit — libellé premium
    const monthLabel = getMonthName(entry.period + '-01')
    await db.prepare(
      `INSERT INTO cc_transactions
        (id, member_id, type, amount, balance_after, label, reference_id, reference_type, period)
       VALUES (?, ?, 'debit', ?, ?, ?, ?, 'expiration', ?)`
    ).bind(
      generateId(), entry.member_id, residual,
      balAfterExp.total,
      `Crédit de Croissance non utilisé — ${monthLabel} · Expiré le ${now.substring(0,10)} · Engagement réseau non constaté sur la période`,
      entry.id, entry.period
    ).run()

    // Notification au membre
    await createNotification(
      db, entry.member_id, 'warning',
      ' Crédit de Croissance expiré',
      `Votre Crédit de Croissance de ${residual.toFixed(2)}$ (période ${entry.period}) a expiré faute d'utilisation. Restez actif pour valoriser vos prochains crédits.`
    )

    count++
  }
  return count
}

/**
 * recordCCWithdrawal — Enregistre un remboursement CC approuvé par l'admin.
 * Débite le montant des entrées CC disponibles (FIFO) + journal.
 */
export async function recordCCWithdrawal(
  db: D1Database,
  memberId: string,
  amount: number,
  withdrawalId: string,
  adminNote: string
): Promise<void> {
  let remaining = amount

  // Consommer les entrées CC disponibles — ordre FIFO (plus ancienne en premier)
  const available = await db.prepare(
    `SELECT * FROM credit_croissance
     WHERE member_id = ? AND status = 'available'
       AND amount > used_amount
     ORDER BY available_at ASC`
  ).bind(memberId).all()

  for (const entry of available.results as any[]) {
    if (remaining <= 0) break
    const entryLeft   = entry.amount - entry.used_amount
    const toConsume   = Math.min(remaining, entryLeft)
    const newUsed     = entry.used_amount + toConsume
    const newStatus   = newUsed >= entry.amount ? 'used' : 'available'

    await db.prepare(
      `UPDATE credit_croissance
       SET used_amount = ?, status = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).bind(newUsed, newStatus, entry.id).run()

    remaining -= toConsume
  }

  // Solde CC réel après consommation FIFO (source de vérité = table credit_croissance)
  const balAfter = await getCCBalance(db, memberId)

  // Journal débit — remboursement
  await db.prepare(
    `INSERT INTO cc_transactions
      (id, member_id, type, amount, balance_after, label, reference_id, reference_type)
     VALUES (?, ?, 'debit', ?, ?, ?, ?, 'cc_withdrawal')`
  ).bind(
    generateId(), memberId, amount,
    balAfter.total,
    `Remboursement approuvé — ${adminNote || 'Dépense business validée par l\'équipe'}`,
    withdrawalId
  ).run()
}

/**
 * getCCBalance — Retourne le solde CC utilisable (entrées available non expirées)
 * Distinct de members.credit_croissance qui inclut les 'held'
 */
export async function getCCBalance(db: D1Database, memberId: string): Promise<{
  total: number, available: number, held: number
}> {
  const row = await db.prepare(
    `SELECT
      COALESCE(SUM(amount - used_amount), 0)                                   as total,
      COALESCE(SUM(CASE WHEN status='available' THEN amount - used_amount ELSE 0 END), 0) as available,
      COALESCE(SUM(CASE WHEN status='held'      THEN amount - used_amount ELSE 0 END), 0) as held
     FROM credit_croissance
     WHERE member_id = ? AND status IN ('available','held')`
  ).bind(memberId).first() as any
  return {
    total:     row?.total     ?? 0,
    available: row?.available ?? 0,
    held:      row?.held      ?? 0,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// ABONNEMENTS MENSUELS — processMonthlySubscriptions
// Priorité : 1. Wallet principal  2. CB (Stripe/Mollie)  3. Triomarkets manuel
// Tout est paramétrable via system_config (subscription_*)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Vérifie si un membre a un abonnement actif pour un package donné.
 * Utilisé par broker.ts pour protéger les routes Synex Libre / Kronex.
 * Un abonnement est actif si le dernier renouvellement du mois en cours
 * est dans un état "payé" OU si c'est le mois de l'adhésion initiale.
 */
export async function checkSubscriptionAccess(
  db: D1Database,
  memberId: string,
  packageId?: string   // si null : vérifie N'IMPORTE quel abonnement actif
): Promise<{ active: boolean; reason: string; renewal?: any; coverage?: any }> {
  const prepaidCoverage = await getActiveWbcLeaderCoverage(db,memberId,packageId)
  if (prepaidCoverage) return {
    active: true,
    reason: prepaidCoverage.funding_source === 'admin_grant'
      ? 'Accès LEADER offert par l’administration, sans prélèvement'
      : 'Abonnement LEADER prépayé par Will Be Coaching',
    coverage: prepaidCoverage,
  }

  let freeAccess: any = null
  try {
    freeAccess = await db.prepare(`SELECT g.* FROM admin_package_grants g
    JOIN package_orders po ON po.id=g.order_id AND po.member_id=g.member_id
      AND po.package_id=g.package_id AND po.payment_method='admin_grant'
    JOIN packages p ON p.id=g.package_id AND p.payment_mode='subscription'
    WHERE g.member_id=? AND (? IS NULL OR g.package_id=?)
      AND po.status='validated' AND po.activation_done=1
      AND datetime(g.effective_at)<=datetime('now')
      AND (g.expires_at IS NULL OR datetime(g.expires_at)>datetime('now'))
    ORDER BY g.created_at DESC LIMIT 1`)
      .bind(memberId,packageId || null,packageId || null).first<any>()
  } catch (error: any) {
    // Existing paid subscriptions remain available before schema rollout.
    if (!/no such table.*admin_package_grants/i.test(String(error?.message || error))) throw error
  }
  if (freeAccess) return { active: true, reason: 'Accès offert par l’administration, sans prélèvement',
    coverage: { ...freeAccess, funding_source: 'admin_grant', starts_at: freeAccess.effective_at,
      ends_at: freeAccess.expires_at, source_order_id: freeAccess.order_id } }

  const currentPeriod = getMauritiusDateStr().substring(0, 7) // 'YYYY-MM'

  // Construire la condition package
  const pkgCondition = packageId
    ? `AND po.package_id = ?`
    : `AND p.payment_mode = 'subscription'`

  const bindings = packageId
    ? [memberId, packageId]
    : [memberId]

  // Chercher un package_order abonnement validé ET actif (non suspendu)
  const activeOrder = await db.prepare(
    `SELECT po.id, po.package_id, po.created_at, po.subscription_next_billing_date,
            p.price_monthly, p.name as pkg_name
     FROM package_orders po
     JOIN packages p ON p.id = po.package_id
     WHERE po.member_id = ?
       AND po.status = 'validated'
       AND po.activation_done = 1
       AND po.payment_method != 'admin_grant'
       AND p.payment_mode = 'subscription'
       AND (po.subscription_suspended_at IS NULL)
       ${pkgCondition}
     ORDER BY po.created_at DESC
     LIMIT 1`
  ).bind(...bindings).first() as any

  if (!activeOrder) {
    return { active: false, reason: 'Aucun abonnement actif trouvé' }
  }

  // Nouvelle gamme uniquement : les droits suivent l'échéance J+30, non le mois civil.
  // Les contrats historiques conservent leur ancienne règle d'accès.
  if (String(activeOrder.package_id).endsWith('-v2') &&
      String(activeOrder.package_id).startsWith('pkg-leader-')) {
    const due = activeOrder.subscription_next_billing_date as string | null
    if (!due) return { active: false, reason: 'Échéance non programmée — intervention requise' }
    const today = getMauritiusDateStr()
    if (today < due) return { active: true, reason: 'Abonnement actif jusqu’à la prochaine échéance' }
    const latest = await db.prepare(`SELECT id,status,grace_expires_at FROM subscription_renewals
      WHERE package_order_id=? AND billing_date=? ORDER BY created_at DESC LIMIT 1`
    ).bind(activeOrder.id,due).first() as any
    if (latest && ['paid_wallet','paid_cb','trio_confirmed'].includes(latest.status)) {
      return { active: true, reason: 'Paiement reçu, prochaine échéance en cours de mise à jour', renewal: latest }
    }
    if (latest && ['suspended','failed'].includes(latest.status)) {
      return { active: false, reason: 'Abonnement suspendu', renewal: latest }
    }
    const grace = latest?.grace_expires_at
      ? String(latest.grace_expires_at).substring(0,10)
      : (() => { const d=new Date(due+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+7);return d.toISOString().substring(0,10) })()
    return { active: today <= grace, reason: today <= grace ? 'Délai de grâce' : 'Échéance impayée', renewal: latest }
  }

  // Vérifier le renouvellement du mois en cours
  const renewal = await db.prepare(
    `SELECT id, status, grace_expires_at
     FROM subscription_renewals
     WHERE member_id = ? AND period = ? AND package_id = ?
     LIMIT 1`
  ).bind(memberId, currentPeriod, activeOrder.package_id).first() as any

  // Mois d'adhésion initiale (premier mois = toujours actif, pas encore de renouvellement)
  const joinMonth = (activeOrder.created_at || '').substring(0, 7)
  if (joinMonth === currentPeriod) {
    return { active: true, reason: 'Mois d\'adhésion — pas encore de renouvellement', renewal: null }
  }

  if (!renewal) {
    // Pas encore traité ce mois → considéré actif en attente (grace)
    return { active: true, reason: 'Renouvellement en attente de traitement', renewal: null }
  }

  const paidStatuses = ['paid_wallet', 'paid_cb', 'trio_confirmed']
  if (paidStatuses.includes(renewal.status)) {
    return { active: true, reason: 'Abonnement renouvelé', renewal }
  }

  if (renewal.status === 'trio_pending') {
    // En attente Trio → accès maintenu pendant la période de grâce
    const graceExpiry = renewal.grace_expires_at ? new Date(renewal.grace_expires_at + 'Z') : null
    if (graceExpiry && Date.now() < graceExpiry.getTime()) {
      return { active: true, reason: 'Paiement Trio en attente (délai de grâce)', renewal }
    }
    return { active: false, reason: 'Délai de grâce expiré — abonnement suspendu', renewal }
  }

  if (renewal.status === 'suspended' || renewal.status === 'failed') {
    return { active: false, reason: 'Abonnement suspendu pour non-paiement', renewal }
  }

  // Statut pending/trio_pending dans le délai → actif
  const graceExpiry = renewal.grace_expires_at ? new Date(renewal.grace_expires_at + 'Z') : null
  if (graceExpiry && Date.now() < graceExpiry.getTime()) {
    return { active: true, reason: 'Dans le délai de grâce', renewal }
  }

  return { active: false, reason: 'Abonnement inactif', renewal }
}

// Attribution idempotente : l'écriture du journal et du solde sont atomiques.
export async function creditSubscriptionRewards(
  db: D1Database, renewalId: string, order: any, env?: any
): Promise<boolean> {
  if (await db.prepare(`SELECT 1 FROM subscription_renewals sr
      JOIN package_orders po ON po.id=sr.package_order_id
      WHERE sr.id=? AND po.payment_method='admin_grant'`).bind(renewalId).first()) return false
  const memberId = order.member_id
  const bvAmount = Number(order.bv_per_payment) > 0 ? Number(order.bv_per_payment) : Number(order.bv_value || 0)
  if (bvAmount > 0) {
    const legacy = await db.prepare(`SELECT id FROM bv_logs WHERE id IN (?,?) LIMIT 1`)
      .bind(`bvlog-sub-${renewalId}`,`bvlog-trio-${renewalId}`).first()
    if (!legacy) {
      const paid = await db.prepare(`SELECT status FROM subscription_renewals WHERE id=?`).bind(renewalId).first() as any
      if (!paid || !['paid_wallet','paid_cb','trio_confirmed'].includes(paid.status))
        throw new Error('Renouvellement non payé : aucun BV attribuable')
      const eventId = `renewal-${renewalId}`
      await createBVEvent(db,eventId,memberId,order.id,bvAmount,order.period,renewalId)
      await processBVEvent(db,eventId)
    }
  }
  const prospectiveReward = await creditNewMemberDreamiles(db, 'renewal', renewalId)
  const drm = Number(order.dreamiles_per_payment || 0)
  if (!prospectiveReward && drm > 0) {
    const idemKey = `sub_renewal_${renewalId}`
    const existing = await db.prepare(`SELECT id FROM dreamiles_transactions WHERE idempotency_key=?`).bind(idemKey).first()
    if (!existing) {
      await db.prepare(`INSERT OR IGNORE INTO dreamiles_wallet (id,member_id)
        VALUES (lower(hex(randomblob(16))),?)`).bind(memberId).run()
      const expiry = new Date(); expiry.setMonth(expiry.getMonth() + 24)
      try {
        await db.batch([
          db.prepare(`INSERT INTO dreamiles_transactions
            (id,member_id,type,dreamiles,usd_amount,description,expires_at,status,idempotency_key)
            VALUES (lower(hex(randomblob(16))),?,'credit',?,?,?,?,'completed',?)`
          ).bind(memberId,drm,drm,`Renouvellement abonnement — ${drm} Dreamiles`,expiry.toISOString(),idemKey),
          db.prepare(`UPDATE dreamiles_wallet SET dreamiles=dreamiles+?,total_earned=total_earned+?,
            updated_at=datetime('now') WHERE member_id=?`).bind(drm,drm,memberId),
        ])
        if (env && order.email) {
          syncToLuxia(env,order.email,drm,'credit',`Renouvellement abonnement Leader Network — ${order.period}`,idemKey).catch(() => {})
        }
      } catch (e) {
        if (!await db.prepare(`SELECT id FROM dreamiles_transactions WHERE idempotency_key=?`).bind(idemKey).first()) throw e
      }
    }
  }
  return true
}

// Le débit et son journal sont une seule transaction D1. Une référence déjà
// utilisée fait échouer le batch entier ; aucun second débit n'est possible.
async function debitSubscriptionWallet(
  db: D1Database, order: any, renewalId: string, claim: string,
  amount: number, nextDate: string | null, billingDate: string
): Promise<boolean> {
  const reference = `sub-wallet-${renewalId}`
  const statements = [
    db.prepare(`INSERT INTO wallet_transactions
      (id,member_id,wallet_type,transaction_type,amount,balance_before,balance_after,description,reference_id,created_at)
      SELECT lower(hex(randomblob(16))),?,'principal','subscription_renewal',-?,w.balance,w.balance-?,?,?,datetime('now')
      FROM wallets w WHERE w.member_id=? AND w.balance>=?
        AND EXISTS (SELECT 1 FROM subscription_renewals sr
                    WHERE sr.id=? AND sr.status='pending' AND sr.processing_token=?)`
    ).bind(order.member_id, amount, amount,
      `Renouvellement abonnement ${order.pkg_name} — ${billingDate}`, reference,
      order.member_id, amount, renewalId, claim),
    db.prepare(`UPDATE wallets SET balance=balance-?,total_withdrawn=total_withdrawn+?,updated_at=datetime('now')
      WHERE member_id=? AND EXISTS (SELECT 1 FROM wallet_transactions WHERE reference_id=?)`
    ).bind(amount, amount, order.member_id, reference),
    db.prepare(`UPDATE members SET wallet_balance=wallet_balance-?,updated_at=datetime('now')
      WHERE id=? AND EXISTS (SELECT 1 FROM wallet_transactions WHERE reference_id=?)`
    ).bind(amount, order.member_id, reference),
    db.prepare(`UPDATE subscription_renewals SET status='paid_wallet',payment_method='wallet',
      wallet_tried_at=datetime('now'),wallet_result='ok',updated_at=datetime('now')
      WHERE id=? AND status='pending' AND processing_token=?
        AND EXISTS (SELECT 1 FROM wallet_transactions WHERE reference_id=?)`
    ).bind(renewalId, claim, reference),
  ]
  if (nextDate) statements.push(db.prepare(`UPDATE package_orders
    SET subscription_next_billing_date=?,subscription_last_billed_date=?,updated_at=datetime('now')
    WHERE id=? AND EXISTS (SELECT 1 FROM subscription_renewals WHERE id=? AND status='paid_wallet')`
  ).bind(nextDate, billingDate, order.id, renewalId))
  const results = await db.batch(statements)
  return results[0].meta.changes === 1 && results[3].meta.changes === 1
}

/**
 * processMonthlySubscriptions — Appelé chaque jour en mode rolling par l'orchestrateur
 *
 * Pour chaque package_order abonnement actif :
 *  1. Crée un subscription_renewal pour la période en cours (idempotent)
 *  2. Tente le prélèvement selon la priorité configurée en DB :
 *     Priorité 1 : wallet principal
 *     Priorité 2 : CB sauvegardée (Stripe/Mollie)
 *     Priorité 3 : liste Triomarkets manuel
 *  3. Si J+grace_days sans paiement → suspension
 */
export async function processMonthlySubscriptions(db: D1Database, env?: any): Promise<{
  processed: number
  paid_wallet: number
  paid_cb: number
  trio_pending: number
  already_done: number
  bv_credited: number
  errors: number
}> {
  const today  = getMauritiusDateStr()           // 'YYYY-MM-DD'
  const period = today.substring(0, 7)           // 'YYYY-MM' — utilisé en mode fixed

  // ── Lire la config complète depuis system_config ─────────────────────────
  const cfgRows = await db.prepare(
    `SELECT key, value FROM system_config
     WHERE key LIKE 'subscription_%'`
  ).all()
  const cfg: Record<string, string> = {}
  for (const r of (cfgRows.results || []) as any[]) cfg[r.key] = r.value

  const enabled      = !['0', 'false'].includes((cfg.subscription_enabled || 'true').toLowerCase())
  if (!enabled) {
    console.log('[processMonthlySubscriptions] Système désactivé via subscription_enabled=0')
    return { processed: 0, paid_wallet: 0, paid_cb: 0, trio_pending: 0, already_done: 0, bv_credited: 0, errors: 0 }
  }

  // ── Mode de facturation ─────────────────────────────────────────────────
  // 'fixed'   : prélèvement le 1er du mois calendaire pour tous les abonnés
  // 'rolling' : prélèvement 30 jours après activation, individuellement
  const billingMode  = cfg.subscription_billing_mode || 'fixed'

  const graceDays    = parseInt(cfg.subscription_grace_days     || '7', 10)
  const methodWallet = cfg.subscription_method_wallet            !== '0'
  const methodCB     = cfg.subscription_method_cb                !== '0'
  const methodTrio   = cfg.subscription_method_trio              !== '0'
  const priorityStr  = cfg.subscription_payment_priority         || 'wallet,cb,trio'
  const priority     = priorityStr.split(',').map(s => s.trim())

  // Le délai de grâce se calcule pour chaque échéance depuis sa date due.

  // Rattraper uniquement les attributions des paiements déjà confirmés.
  // Une panne entre débit et BV/Dreamiles ne doit pas créer une nouvelle charge.
  const unreconciled = await db.prepare(`SELECT sr.id, sr.member_id, sr.period, sr.billing_mode, sr.billing_date,
      po.id AS order_id, po.subscription_next_billing_date,
      p.bv_per_payment, p.bv_value, p.dreamiles_per_payment, m.email
    FROM subscription_renewals sr
    JOIN package_orders po ON po.id=sr.package_order_id
    JOIN packages p ON p.id=sr.package_id
    JOIN members m ON m.id=sr.member_id
    WHERE sr.status IN ('paid_wallet','paid_cb','trio_confirmed')
      AND po.payment_method != 'admin_grant'
      AND ((sr.billing_mode='rolling' AND po.subscription_next_billing_date<=sr.billing_date)
        OR ((p.bv_per_payment>0 OR p.bv_value>0) AND NOT EXISTS
          (SELECT 1 FROM bv_logs b WHERE b.id IN ('bvlog-sub-'||sr.id,'bvlog-trio-'||sr.id))
          AND NOT EXISTS (SELECT 1 FROM bv_events e WHERE e.id='renewal-'||sr.id))
        OR (p.dreamiles_per_payment>0
          AND NOT EXISTS (SELECT 1 FROM dreamiles_new_members nm WHERE nm.member_id=sr.member_id)
          AND NOT EXISTS (SELECT 1 FROM dreamiles_transactions d WHERE d.idempotency_key='sub_renewal_'||sr.id))
        OR (EXISTS (SELECT 1 FROM dreamiles_acquisition_candidates ac WHERE ac.source_kind='renewal' AND ac.source_id=sr.id)
          AND NOT EXISTS (SELECT 1 FROM dreamiles_acquisition_rewards ar WHERE ar.source_kind='renewal' AND ar.source_id=sr.id)))
    LIMIT 100`).all()
  for (const r of (unreconciled.results || []) as any[]) {
    try {
      if (r.billing_mode==='rolling' && r.billing_date &&
          r.subscription_next_billing_date<=r.billing_date) {
        const d=new Date(r.billing_date+'T00:00:00Z'); d.setUTCDate(d.getUTCDate()+30)
        await db.prepare(`UPDATE package_orders SET subscription_next_billing_date=?,
          subscription_last_billed_date=?,updated_at=datetime('now')
          WHERE id=? AND subscription_next_billing_date<=?`
        ).bind(d.toISOString().substring(0,10),r.billing_date,r.order_id,r.billing_date).run()
      }
      await creditSubscriptionRewards(db,r.id,{
        ...r,id:r.order_id,member_id:r.member_id,period:r.period,email:r.email,
      },env)
    } catch (err: any) { console.error(`[subscription] Attribution à réconcilier ${r.id}`,err?.message) }
  }

  // ── Récupérer les abonnements actifs à prélever selon le mode ─────────────
  let activeOrders: any

  if (billingMode === 'rolling') {
    // Mode ROLLING : on prélève tous les abonnements dont next_billing_date <= aujourd'hui
    // (la colonne a été initialisée lors de l'activation par confirmPSPPayment)
    activeOrders = await db.prepare(
      `SELECT po.id, po.member_id, po.package_id,
              po.subscription_next_billing_date,
              po.subscription_last_billed_date,
              p.price_monthly, p.bv_per_payment, p.bv_value, p.name as pkg_name,
              p.dreamiles_per_payment,
              m.first_name, m.last_name, m.email
       FROM package_orders po
       JOIN packages p ON p.id = po.package_id
       JOIN members m  ON m.id = po.member_id
       WHERE po.status = 'validated'
         AND po.activation_done = 1
         AND po.payment_method != 'admin_grant'
         AND p.payment_mode = 'subscription'
         AND p.price_monthly > 0
         AND po.subscription_suspended_at IS NULL
         AND po.subscription_next_billing_date IS NOT NULL
         AND po.subscription_next_billing_date <= date(?)
       ORDER BY po.subscription_next_billing_date ASC, po.member_id`
    ).bind(today).all()
  } else {
    // Mode FIXED (défaut) : prélèvement le 1er du mois, exclut le mois d'adhésion
    activeOrders = await db.prepare(
      `SELECT po.id, po.member_id, po.package_id,
              NULL as subscription_next_billing_date,
              NULL as subscription_last_billed_date,
              p.price_monthly, p.bv_per_payment, p.bv_value, p.name as pkg_name,
              p.dreamiles_per_payment,
              m.first_name, m.last_name, m.email
       FROM package_orders po
       JOIN packages p ON p.id = po.package_id
       JOIN members m  ON m.id = po.member_id
       WHERE po.status = 'validated'
         AND po.activation_done = 1
         AND po.payment_method != 'admin_grant'
         AND p.payment_mode = 'subscription'
         AND p.id NOT LIKE 'pkg-leader-%-v2' -- jamais facturer la nouvelle gamme au 1er du mois
         AND p.price_monthly > 0
         AND po.subscription_suspended_at IS NULL
         AND po.created_at < date(?) -- pas le mois d'adhésion
       ORDER BY po.member_id`
    ).bind(today.substring(0, 7) + '-01').all()
  }

  const orders = (activeOrders.results || []) as any[]
  console.log(`[processMonthlySubscriptions] mode=${billingMode} ${orders.length} abonnements actifs (today=${today})`)

  let processed   = 0
  let paidWallet  = 0
  let paidCB      = 0
  let trioPending = 0
  let alreadyDone = 0
  let bvCredited  = 0
  let errors      = 0

  for (const order of orders) {
    const memberId  = order.member_id
    const packageId = order.package_id
    const amountDue = order.price_monthly || 0
    if (amountDue <= 0) continue

    // ── Clé d'idempotence & période d'affichage selon le mode ─────────────
    // Fixed  : sren-{memberId[:8]}-{YYYYMM}   ex: sren-a1b2c3d4-202601
    // Rolling: sren-{memberId[:8]}-{YYYYMMDD}  ex: sren-a1b2c3d4-20260115
    //   → La date de facturation rolling est la subscription_next_billing_date de l'ordre
    const billingDate   = billingMode === 'rolling'
      ? (order.subscription_next_billing_date || today)   // 'YYYY-MM-DD'
      : today.substring(0, 7) + '-01'                     // 'YYYY-MM-01' pour affichage
    const periodKey     = billingMode === 'rolling'
      ? billingDate.replace(/-/g, '')                     // 'YYYYMMDD'
      : period.replace('-', '')                           // 'YYYYMM'
    const displayPeriod = billingMode === 'rolling'
      ? billingDate.substring(0, 7)                       // 'YYYY-MM'
      : period                                            // 'YYYY-MM'
    const graceDate = new Date(billingDate + 'T00:00:00Z')
    graceDate.setUTCDate(graceDate.getUTCDate() + graceDays)
    const graceExpiry = graceDate.toISOString().replace('T', ' ').substring(0, 19)

    // La commande et la date complète identifient une échéance, même dans un même mois.
    const renewalId = `sren-${order.id}-${periodKey}`

    // Prochaine date de facturation rolling = billing_date + 30 jours
    const nextBillingDateRolling = (() => {
      if (billingMode !== 'rolling') return null
      const d = new Date(billingDate + 'T00:00:00Z')
      d.setUTCDate(d.getUTCDate() + 30)
      return d.toISOString().substring(0, 10) // 'YYYY-MM-DD'
    })()

    try {
      // ── Idempotence : ne pas retraiter si déjà dans un état final ──────────
      const existing = await db.prepare(
        `SELECT id, status, grace_expires_at FROM subscription_renewals WHERE id = ?`
      ).bind(renewalId).first() as any

      if (existing) {
        const finalStatuses = ['paid_wallet', 'paid_cb', 'trio_confirmed', 'suspended', 'failed']
        if (finalStatuses.includes(existing.status)) {
          alreadyDone++
          continue
        }
        // Si trio_pending → vérifier si délai de grâce expiré
        if (existing.status === 'trio_pending') {
          const graceExp = existing.grace_expires_at
            ? new Date(existing.grace_expires_at + 'Z') : null
          if (graceExp && Date.now() > graceExp.getTime()) {
            // Délai expiré → suspension
            await db.prepare(
              `UPDATE subscription_renewals
               SET status='suspended', suspended_at=datetime('now'), updated_at=datetime('now')
               WHERE id=?`
            ).bind(renewalId).run()
            await db.prepare(
              `UPDATE package_orders
               SET subscription_suspended_at=datetime('now'), updated_at=datetime('now')
               WHERE id=?`
            ).bind(order.id).run()
            await createNotification(db, memberId,
              ' Abonnement suspendu',
              `Votre abonnement ${order.pkg_name} a été suspendu pour défaut de paiement. Contactez le support pour le réactiver.`,
              'error')

            // Email suspension
            await sendEmail(db, {
              to: order.email, toName: order.first_name,
              templateId: 'subscription_suspended',
              variables: {
                prenom:       order.first_name || '',
                package_nom:  order.pkg_name   || '',
                periode:      displayPeriod,
                dashboard_url:'https://willbeleader.com',
              }
            }).catch((e: any) => console.error('[email] subscription_suspended:', e?.message))

            console.warn(`[processMonthlySubscriptions] Suspendu: member=${memberId} pkg=${packageId}`)
          }
          alreadyDone++
          continue
        }
      }

      // ── Créer le renewal s'il n'existe pas encore ───────────────────────────
      if (!existing) {
        const inserted = await db.prepare(
          `INSERT OR IGNORE INTO subscription_renewals
             (id, member_id, package_order_id, package_id, period, amount_due,
              status, grace_expires_at, billing_mode, billing_date,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?,
                   datetime('now'), datetime('now'))`
        ).bind(
          renewalId, memberId, order.id, packageId,
          displayPeriod, amountDue, graceExpiry,
          billingMode,
          billingDate
        ).run()
        // Un INSERT ignoré ne doit JAMAIS être suivi d'un débit.
        if (inserted.meta.changes !== 1) {
          console.error(`[subscription] Renouvellement non enregistré : ${renewalId}`)
          errors++
          continue
        }
      }

      // Réservation atomique : un seul cron traite cette échéance.
      // Un traitement interrompu exige une réconciliation du paiement avant reprise.
      const claim = crypto.randomUUID()
      const reserved = await db.prepare(
        `UPDATE subscription_renewals
         SET processing_token=?, processing_started_at=datetime('now'), updated_at=datetime('now')
         WHERE id=? AND status='pending' AND processing_token IS NULL`
      ).bind(claim, renewalId).run()
      if (reserved.meta.changes !== 1) {
        alreadyDone++
        continue
      }

      processed++
      let paid = false
      let needsReview = false

      // ── Itérer sur la priorité configurée ────────────────────────────────
      for (const method of priority) {

        // ── PRIORITÉ 1 : Wallet principal ─────────────────────────────────
        if (method === 'wallet' && methodWallet && !paid) {
          const wallet = await db.prepare(
            `SELECT balance FROM wallets WHERE member_id = ?`
          ).bind(memberId).first() as any
          const balance = wallet?.balance ?? 0

          await db.prepare(
            `UPDATE subscription_renewals
             SET wallet_tried_at=datetime('now'), wallet_result=?,
                 updated_at=datetime('now')
             WHERE id=?`
          ).bind(balance >= amountDue ? 'ok' : 'insufficient', renewalId).run()

          if (balance >= amountDue && await debitSubscriptionWallet(
            db, order, renewalId, claim, amountDue, nextBillingDateRolling, billingDate
          )) {
            await createNotification(db, memberId,
              ' Abonnement renouvelé',
              `Votre abonnement ${order.pkg_name} a été renouvelé pour ${displayPeriod} — ${amountDue}$ prélevés depuis votre wallet.`,
              'success')

            // Email confirmation paiement wallet
            await sendEmail(db, {
              to: order.email, toName: order.first_name,
              templateId: 'subscription_renewed',
              variables: {
                prenom:          order.first_name || '',
                package_nom:     order.pkg_name   || '',
                montant:         String(amountDue),
                periode:         displayPeriod,
                methode_paiement:'wallet',
                dashboard_url:   'https://willbeleader.com',
              }
            }).catch((e: any) => console.error('[email] subscription_renewed wallet:', e?.message))

            paidWallet++
            paid = true
            console.log(`[processMonthlySubscriptions] wallet OK: member=${memberId} amount=${amountDue}$`)
          }
        }

        // ── PRIORITÉ 2 : CB (Stripe/Mollie) via member_saved_payments ─────────
        if (method === 'cb' && methodCB && !paid) {
          try {
            // Chercher une CB Stripe active sauvegardée pour ce membre
            const savedCard = await db.prepare(
              `SELECT stripe_customer_id, stripe_pm_id, card_brand, card_last4
               FROM member_saved_payments
               WHERE member_id = ? AND provider = 'stripe'
                 AND is_active = 1 AND is_default = 1 AND off_session_consent_at IS NOT NULL
               LIMIT 1`
            ).bind(memberId).first() as any

            if (!savedCard?.stripe_customer_id || !savedCard?.stripe_pm_id) {
              // Pas de CB sauvegardée → enregistrer et passer à la méthode suivante
              await db.prepare(
                `UPDATE subscription_renewals
                 SET cb_tried_at=datetime('now'), cb_result='no_card',
                     updated_at=datetime('now')
                 WHERE id=?`
              ).bind(renewalId).run()
            } else {
              // CB présente → tenter le prélèvement via Stripe API
              const stripeCfg = await db.prepare(
                `SELECT key, value FROM payment_gateway_config WHERE gateway = 'stripe_api'`
              ).all()
              const stripeCfgMap: Record<string, string> = {}
              for (const r of (stripeCfg.results as any[])) stripeCfgMap[r.key] = r.value
              const stripeSecretKey = stripeCfgMap['secret_key'] || ''

              if (!stripeSecretKey) {
                await db.prepare(
                  `UPDATE subscription_renewals
                   SET cb_tried_at=datetime('now'), cb_result='no_gateway_config',
                       updated_at=datetime('now')
                   WHERE id=?`
                ).bind(renewalId).run()
              } else {
                // Créer un PaymentIntent avec confirm=true (charge immédiate)
                const stripeBody = new URLSearchParams({
                  amount:               String(Math.round(amountDue * 100)), // centimes
                  currency:             'usd',
                  customer:             savedCard.stripe_customer_id,
                  payment_method:       savedCard.stripe_pm_id,
                  confirm:              'true',
                  off_session:          'true',
                  description:          `Renouvellement ${order.pkg_name} — ${displayPeriod}`,
                  'metadata[member_id]':   memberId,
                  'metadata[renewal_id]':  renewalId,
                  'metadata[period]':      displayPeriod,
                })

                const stripeRes = await fetch('https://api.stripe.com/v1/payment_intents', {
                  method: 'POST',
                  headers: {
                    'Authorization': `Bearer ${stripeSecretKey}`,
                    'Content-Type':  'application/x-www-form-urlencoded',
                    'Idempotency-Key': `leader-sub-${renewalId}`,
                  },
                  body: stripeBody.toString(),
                })

                const stripeJson = await stripeRes.json() as any
                // Une réponse HTTP 5xx / non interprétable peut cacher une charge réussie.
                // Garder la réservation et rapprocher dans Stripe avant tout autre moyen.
                if (stripeRes.status >= 500 || (!stripeRes.ok && !stripeJson.error?.code) ||
                    (stripeRes.ok && stripeJson.status !== 'succeeded' &&
                     stripeJson.status !== 'requires_payment_method' && stripeJson.status !== 'canceled')) {
                  throw new Error(`Résultat Stripe indéterminé (HTTP ${stripeRes.status})`)
                }

                if (stripeJson.status === 'succeeded') {
                  // Paiement CB réussi
                  await db.prepare(
                    `UPDATE subscription_renewals
                     SET status='paid_cb', payment_method='stripe',
                         cb_tried_at=datetime('now'), cb_result='ok',
                         cb_charge_id=?,
                         updated_at=datetime('now')
                     WHERE id=?`
                  ).bind(stripeJson.id, renewalId).run()

                  // Rolling : avancer la prochaine date de facturation
                  if (billingMode === 'rolling' && nextBillingDateRolling) {
                    await db.prepare(
                      `UPDATE package_orders
                       SET subscription_next_billing_date=?,
                           subscription_last_billed_date=?,
                           updated_at=datetime('now')
                       WHERE id=?`
                    ).bind(nextBillingDateRolling, billingDate, order.id).run()
                  }

                  await createNotification(db, memberId,
                    'Abonnement renouvelé',
                    `Votre abonnement ${order.pkg_name} a été renouvelé pour ${displayPeriod} — ${amountDue}$ prélevés sur votre carte ${savedCard.card_brand?.toUpperCase()} **** ${savedCard.card_last4}.`,
                    'success')

                  // Email confirmation paiement CB
                  await sendEmail(db, {
                    to: order.email, toName: order.first_name,
                    templateId: 'subscription_renewed',
                    variables: {
                      prenom:          order.first_name || '',
                      package_nom:     order.pkg_name   || '',
                      montant:         String(amountDue),
                      periode:         displayPeriod,
                      methode_paiement:`carte ${(savedCard.card_brand || 'CB').toUpperCase()} **** ${savedCard.card_last4 || ''}`,
                      dashboard_url:   'https://willbeleader.com',
                    }
                  }).catch((e: any) => console.error('[email] subscription_renewed cb:', e?.message))

                  paidCB++
                  paid = true
                  console.log(`[processMonthlySubscriptions] CB OK: member=${memberId} amount=${amountDue}$ pi=${stripeJson.id}`)
                } else {
                  // Échec CB (carte refusée, authentification requise, etc.)
                  const declineCode = stripeJson.last_payment_error?.decline_code || stripeJson.last_payment_error?.code || stripeJson.error?.code || 'declined'
                  await db.prepare(
                    `UPDATE subscription_renewals
                     SET cb_tried_at=datetime('now'), cb_result=?,
                         updated_at=datetime('now')
                     WHERE id=?`
                  ).bind(declineCode, renewalId).run()

                  // Email échec CB
                  await sendEmail(db, {
                    to: order.email, toName: order.first_name,
                    templateId: 'subscription_cb_failed',
                    variables: {
                      prenom:       order.first_name || '',
                      package_nom:  order.pkg_name   || '',
                      montant:      String(amountDue),
                      periode:      displayPeriod,
                      decline_code: declineCode,
                      dashboard_url:'https://willbeleader.com',
                    }
                  }).catch((e: any) => console.error('[email] subscription_cb_failed:', e?.message))

                  console.warn(`[processMonthlySubscriptions] CB échouée: member=${memberId} code=${declineCode}`)
                }
              }
            }
          } catch (cbErr: any) {
            // Timeout réseau = paiement potentiellement accepté par Stripe.
            // Ne pas tenter un autre moyen avant rapprochement manuel du PaymentIntent.
            needsReview = true
            console.error(`[subscription] Stripe à rapprocher avant toute relance : ${renewalId}`, cbErr?.message)
            await db.prepare(
              `UPDATE subscription_renewals SET cb_tried_at=datetime('now'), cb_result='unknown',
               notes='Vérification Stripe requise avant reprise', updated_at=datetime('now') WHERE id=?`
            ).bind(renewalId).run()
            break
          }
        }

        // ── PRIORITÉ 3 : Triomarkets manuel ───────────────────────────────
        if (method === 'trio' && methodTrio && !paid && !needsReview) {
          await db.prepare(
            `UPDATE subscription_renewals
                 SET status='trio_pending', trio_listed_at=datetime('now'),
                     processing_token=NULL, processing_started_at=NULL, updated_at=datetime('now')
             WHERE id=?`
          ).bind(renewalId).run()

          await createNotification(db, memberId,
            ' Renouvellement en attente',
            `Votre abonnement ${order.pkg_name} (${amountDue}$) sera prélevé sur votre dépôt Triomarkets. Aucune action requise de votre part.`,
            'warning')

          trioPending++
          console.log(`[processMonthlySubscriptions] trio_pending: member=${memberId} amount=${amountDue}$`)
          break // on sort de la boucle priority, le cas est traité
        }

        // Si aucune méthode n'a fonctionné après la boucle
        if (!paid && !needsReview && method === priority[priority.length - 1]) {
          await db.prepare(
            `UPDATE subscription_renewals
             SET status='failed', updated_at=datetime('now')
             WHERE id=?`
          ).bind(renewalId).run()
          await createNotification(db, memberId,
            ' Renouvellement impossible',
            `Impossible de renouveler votre abonnement ${order.pkg_name}. Contactez le support.`,
            'error')
          errors++
        }
      } // fin for (const method of priority)

      // Le statut payé et le journal du paiement déterminent seuls l'attribution.
      // Une relance peut rappeler ce helper : BV/Dreamiles restent à usage unique.
      if (paid) {
        try {
          await creditSubscriptionRewards(db, renewalId, { ...order, period: displayPeriod }, env)
          bvCredited++
        } catch (rewardErr: any) {
          console.error(`[subscription] Paiement reçu mais attribution à réconcilier : ${renewalId}`, rewardErr?.message)
          errors++
        }
      }

    } catch (err: any) {
      console.error(`[processMonthlySubscriptions] Erreur member=${memberId}:`, err?.message || err)
      errors++
    }
  }

  // ── Vérification des suspensions sur les trio_pending en délai dépassé ───
  // (cas où l'orchestrateur est appelé après le 1er mais les Trio ne sont pas confirmés)
  try {
    const expiredTrio = await db.prepare(
      `SELECT sr.id, sr.member_id, sr.package_id, sr.package_order_id,
              p.name as pkg_name
       FROM subscription_renewals sr
       JOIN packages p ON p.id = sr.package_id
       WHERE sr.status = 'trio_pending'
         AND NOT EXISTS(SELECT 1 FROM package_orders po WHERE po.id=sr.package_order_id AND po.payment_method='admin_grant')
         AND sr.grace_expires_at < datetime('now')`
    ).all()

    for (const sr of (expiredTrio.results || []) as any[]) {
      await db.prepare(
        `UPDATE subscription_renewals
         SET status='suspended', suspended_at=datetime('now'), updated_at=datetime('now')
         WHERE id=?`
      ).bind(sr.id).run()
      await db.prepare(
        `UPDATE package_orders
         SET subscription_suspended_at=datetime('now'), updated_at=datetime('now')
         WHERE id=?`
      ).bind(sr.package_order_id).run()
      await createNotification(db, sr.member_id,
        ' Abonnement suspendu',
        `Votre abonnement ${sr.pkg_name} a été suspendu faute de paiement confirmé. Contactez le support.`,
        'error')

      // Email suspension (trio expiré)
      const srMember = await db.prepare(
        `SELECT email, first_name FROM members WHERE id = ?`
      ).bind(sr.member_id).first() as any
      if (srMember?.email) {
        await sendEmail(db, {
          to: srMember.email, toName: srMember.first_name,
          templateId: 'subscription_suspended',
          variables: {
            prenom:       srMember.first_name || '',
            package_nom:  sr.pkg_name         || '',
            periode:      sr.period            || '',
            dashboard_url:'https://willbeleader.com',
          }
        }).catch((e: any) => console.error('[email] subscription_suspended trio:', e?.message))
      }
    }
  } catch (suspErr: any) {
    console.error('[processMonthlySubscriptions] Vérification suspensions échouée:', suspErr?.message)
  }

  console.log(`[processMonthlySubscriptions] Résultat mode=${billingMode} today=${today}: processed=${processed} paid_wallet=${paidWallet} paid_cb=${paidCB} trio_pending=${trioPending} bv_credited=${bvCredited} already_done=${alreadyDone} errors=${errors}`)
  return { processed, paid_wallet: paidWallet, paid_cb: paidCB, trio_pending: trioPending, already_done: alreadyDone, bv_credited: bvCredited, errors }
}

// ============================================================
// ─── RETRY CB AUTOMATIQUE J+1 / J+3 / J+5 ─────────────────
// ============================================================
/**
 * processSubscriptionCBRetries
 * À appeler chaque jour (cron 0 0 * * *).
 * Retraite les subscription_renewals avec cb_result != 'ok'
 * et retry_count < 3, aux jours J+1, J+3, J+5 après l'échec initial.
 */
export async function processSubscriptionCBRetries(db: D1Database, env?: any): Promise<{
  retried: number
  succeeded: number
  failed: number
}> {
  const enabledRows = await db.prepare(`SELECT key,value FROM system_config
    WHERE key IN ('subscription_enabled','subscription_method_cb')`).all()
  const flags = Object.fromEntries(((enabledRows.results || []) as any[]).map(r => [r.key,r.value]))
  if (['0','false'].includes(String(flags.subscription_enabled || 'true').toLowerCase()) ||
      ['0','false'].includes(String(flags.subscription_method_cb || '1').toLowerCase())) {
    return { retried: 0, succeeded: 0, failed: 0 }
  }
  // Lire les jours de retry depuis system_config (fallback sur 1,3,5)
  const retryCfgRow = await db.prepare(
    `SELECT value FROM system_config WHERE key = 'subscription_retry_days'`
  ).first() as any
  const retryDaysStr = retryCfgRow?.value || '1,3,5'
  const RETRY_DAYS = retryDaysStr.split(',').map((d: string) => parseInt(d.trim(), 10)).filter((n: number) => n > 0)

  // Récupérer config Stripe
  const stripeCfg = await db.prepare(
    `SELECT key, value FROM payment_gateway_config WHERE gateway = 'stripe_api'`
  ).all()
  const stripeCfgMap: Record<string, string> = {}
  for (const r of (stripeCfg.results as any[])) stripeCfgMap[r.key] = r.value
  const stripeSecretKey = stripeCfgMap['secret_key'] || ''

  if (!stripeSecretKey) {
    console.warn('[processSubscriptionCBRetries] Stripe non configuré — abandon')
    return { retried: 0, succeeded: 0, failed: 0 }
  }

  // Sélectionner les renouvellements CB échoués à retraiter
  const toRetry = await db.prepare(
    `SELECT sr.id, sr.member_id, sr.package_id, sr.package_order_id,
            sr.amount_due, sr.period, sr.cb_tried_at, sr.billing_date,
            COALESCE(sr.cb_retry_count, 0) AS retry_count,
            p.name AS pkg_name, p.bv_per_payment, p.bv_value, p.dreamiles_per_payment,
            m.email, m.first_name, m.last_name
     FROM subscription_renewals sr
     JOIN packages p  ON p.id  = sr.package_id
     JOIN members  m  ON m.id  = sr.member_id
     WHERE sr.status NOT IN ('paid_wallet','paid_cb','trio_confirmed','suspended','failed')
       AND NOT EXISTS(SELECT 1 FROM package_orders po WHERE po.id=sr.package_order_id AND po.payment_method='admin_grant')
       AND sr.cb_result IS NOT NULL
       AND sr.cb_result NOT IN ('ok','no_card','no_gateway_config','unknown')
       AND COALESCE(sr.cb_retry_count, 0) < 3
       AND sr.cb_tried_at IS NOT NULL
       AND sr.processing_token IS NULL`
  ).all()

  const rows = (toRetry.results || []) as any[]
  let retried = 0, succeeded = 0, failed = 0

  const today = Date.parse(getMauritiusDateStr() + 'T00:00:00Z')

  for (const sr of rows) {
    // J+1/J+3/J+5 de l'ÉCHÉANCE, non de la dernière tentative.
    const originalDue = sr.billing_date || String(sr.cb_tried_at).substring(0, 10)
    const daysSince = Math.round((today - Date.parse(originalDue + 'T00:00:00Z')) / 86400000)

    // N'effectuer le retry qu'aux jours J+1, J+3, J+5
    if (!RETRY_DAYS.includes(daysSince)) continue

    const claim = crypto.randomUUID()
    const reserved = await db.prepare(`UPDATE subscription_renewals
      SET processing_token=?,processing_started_at=datetime('now')
      WHERE id=? AND status IN ('pending','trio_pending') AND processing_token IS NULL`
    ).bind(claim,sr.id).run()
    if (reserved.meta.changes !== 1) continue
    retried++
    const memberId = sr.member_id

    try {
      // Récupérer la CB sauvegardée
      const savedCard = await db.prepare(
        `SELECT stripe_customer_id, stripe_pm_id, card_brand, card_last4
         FROM member_saved_payments
         WHERE member_id = ? AND provider = 'stripe'
           AND is_active = 1 AND is_default = 1 AND off_session_consent_at IS NOT NULL
         LIMIT 1`
      ).bind(memberId).first() as any

      if (!savedCard?.stripe_customer_id || !savedCard?.stripe_pm_id) {
        // Plus de CB → passer directement en trio_pending
        await db.prepare(
          `UPDATE subscription_renewals
           SET status='trio_pending', trio_listed_at=datetime('now'),
               processing_token=NULL, processing_started_at=NULL, updated_at=datetime('now')
           WHERE id=? AND processing_token=?`
        ).bind(sr.id,claim).run()
        await createNotification(db, memberId,
          'Renouvellement en attente',
          `Aucune carte valide trouvée. Votre abonnement ${sr.pkg_name} sera prélevé sur votre dépôt Triomarkets.`,
          'warning')
        failed++
        continue
      }

      // Tentative Stripe off_session
      const stripeBody = new URLSearchParams({
        amount:               String(Math.round(sr.amount_due * 100)),
        currency:             'usd',
        customer:             savedCard.stripe_customer_id,
        payment_method:       savedCard.stripe_pm_id,
        confirm:              'true',
        off_session:          'true',
        description:          `Renouvellement ${sr.pkg_name} — ${sr.period} (retry J+${daysSince})`,
        'metadata[member_id]':  memberId,
        'metadata[renewal_id]': sr.id,
        'metadata[period]':     sr.period,
        'metadata[retry]':      String(daysSince),
      })

      const stripeRes = await fetch('https://api.stripe.com/v1/payment_intents', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${stripeSecretKey}`,
          'Content-Type':  'application/x-www-form-urlencoded',
          'Idempotency-Key': `leader-sub-${sr.id}-retry-${daysSince}`,
        },
        body: stripeBody.toString(),
      })
      const stripeJson = await stripeRes.json() as any
      if (stripeRes.status >= 500 || (!stripeRes.ok && !stripeJson.error?.code) ||
          (stripeRes.ok && stripeJson.status !== 'succeeded' &&
           stripeJson.status !== 'requires_payment_method' && stripeJson.status !== 'canceled')) {
        throw new Error(`Résultat Stripe indéterminé (HTTP ${stripeRes.status})`)
      }

      if (stripeJson.status === 'succeeded') {
        // Succès !
        await db.prepare(
          `UPDATE subscription_renewals
           SET status='paid_cb', payment_method='stripe',
               cb_tried_at=datetime('now'), cb_result='ok',
               cb_charge_id=?,
               cb_retry_count=COALESCE(cb_retry_count,0)+1,
               updated_at=datetime('now')
           WHERE id=? AND processing_token=?`
        ).bind(stripeJson.id, sr.id,claim).run()

        // Garder le cycle J+30 depuis l'échéance initiale (pas depuis la relance).
        const nextDue = new Date(originalDue + 'T00:00:00Z')
        nextDue.setUTCDate(nextDue.getUTCDate() + 30)
        await db.prepare(`UPDATE package_orders SET subscription_next_billing_date=?,
          subscription_last_billed_date=?,updated_at=datetime('now') WHERE id=?`
        ).bind(nextDue.toISOString().substring(0,10),originalDue,sr.package_order_id).run()
        await creditSubscriptionRewards(db,sr.id,{
          ...sr,id:sr.package_order_id,member_id:memberId,period:sr.period,email:sr.email,
        },env)

        await createNotification(db, memberId,
          'Abonnement renouvelé',
          `Votre abonnement ${sr.pkg_name} a été renouvelé — ${sr.amount_due}$ prélevés sur votre carte ${savedCard.card_brand?.toUpperCase()} **** ${savedCard.card_last4}.`,
          'success')

        await sendEmail(db, {
          to: sr.email, toName: sr.first_name,
          templateId: 'subscription_renewed',
          variables: {
            prenom:          sr.first_name || '',
            package_nom:     sr.pkg_name   || '',
            montant:         String(sr.amount_due),
            periode:         sr.period,
            methode_paiement:`carte ${(savedCard.card_brand || 'CB').toUpperCase()} **** ${savedCard.card_last4 || ''} (relance automatique)`,
            dashboard_url:   'https://willbeleader.com',
          }
        }).catch((e: any) => console.error('[email] subscription_renewed retry:', e?.message))

        succeeded++
        console.log(`[processSubscriptionCBRetries] Succès J+${daysSince}: member=${memberId} pi=${stripeJson.id}`)

      } else {
        // Encore un échec
        const declineCode = stripeJson.last_payment_error?.decline_code || stripeJson.last_payment_error?.code || stripeJson.error?.code || 'declined'
        const newRetryCount = (sr.retry_count || 0) + 1

        if (newRetryCount >= 3 || daysSince >= 5) {
          // 3ème échec ou J+5 dépassé → passer en trio_pending
          await db.prepare(
            `UPDATE subscription_renewals
             SET status='trio_pending', trio_listed_at=datetime('now'),
                 cb_tried_at=datetime('now'), cb_result=?,
                 cb_retry_count=?,processing_token=NULL,processing_started_at=NULL,
                 updated_at=datetime('now')
             WHERE id=? AND processing_token=?`
          ).bind(declineCode, newRetryCount, sr.id,claim).run()

          await createNotification(db, memberId,
            'Renouvellement en attente',
            `Votre carte a été refusée ${newRetryCount} fois. Votre abonnement ${sr.pkg_name} sera prélevé via Triomarkets.`,
            'warning')

          await sendEmail(db, {
            to: sr.email, toName: sr.first_name,
            templateId: 'subscription_cb_failed',
            variables: {
              prenom:       sr.first_name || '',
              package_nom:  sr.pkg_name   || '',
              montant:      String(sr.amount_due),
              periode:      sr.period,
              decline_code: `${declineCode} (tentative ${newRetryCount}/3)`,
              dashboard_url:'https://willbeleader.com',
            }
          }).catch((e: any) => console.error('[email] subscription_cb_failed retry final:', e?.message))

        } else {
          // Encore des retries possibles → juste mettre à jour le compteur
          await db.prepare(
            `UPDATE subscription_renewals
             SET cb_tried_at=datetime('now'), cb_result=?,
                 cb_retry_count=?,processing_token=NULL,processing_started_at=NULL,
                 updated_at=datetime('now')
             WHERE id=? AND processing_token=?`
          ).bind(declineCode, newRetryCount, sr.id,claim).run()
        }

        failed++
        console.warn(`[processSubscriptionCBRetries] Échec J+${daysSince}: member=${memberId} code=${declineCode} retry=${newRetryCount}`)
      }
    } catch (err: any) {
      // Le paiement peut avoir abouti malgré un timeout : rapprochement manuel obligatoire.
      console.error(`[processSubscriptionCBRetries] Rapprochement requis renewal=${sr.id}:`, err?.message)
      failed++
    }
  }

  console.log(`[processSubscriptionCBRetries] retried=${retried} succeeded=${succeeded} failed=${failed}`)
  return { retried, succeeded, failed }
}

// ============================================================
// ─── EMAILS RAPPEL J-3 AVANT EXPIRY ABONNEMENT ─────────────
// ============================================================
/**
 * sendSubscriptionReminderEmails
 * Envoie un email J-3 aux membres dont l'abonnement mensuel
 * n'a pas encore été prélevé pour la période en cours.
 * Utilise system_config.subscription_notify_before_days (défaut: 3).
 */
export async function sendSubscriptionReminderEmails(db: D1Database): Promise<{ sent: number }> {
  const cfgRows = await db.prepare(
    `SELECT key, value FROM system_config WHERE key LIKE 'subscription_%'`
  ).all()
  const cfg: Record<string, string> = {}
  for (const r of (cfgRows.results || []) as any[]) cfg[r.key] = r.value

  const notifyDays = parseInt(cfg.subscription_notify_before_days || '3', 10)
  const billingMode = cfg.subscription_billing_mode || 'fixed'

  // Heure de Maurice (UTC+4)
  const nowMauritius = new Date(Date.now() + 4 * 60 * 60 * 1000)
  const todayStr = nowMauritius.toISOString().substring(0, 10) // 'YYYY-MM-DD'

  let toNotify: any[]

  if (billingMode === 'rolling') {
    // ── Mode ROLLING : chaque commande a sa propre next_billing_date ─────────
    // On notifie les membres dont next_billing_date est dans exactement notifyDays jours
    // et qui n'ont pas déjà un renewal paid/pending pour cette date
    const targetDate = new Date(nowMauritius)
    targetDate.setUTCDate(targetDate.getUTCDate() + notifyDays)
    const targetDateStr = targetDate.toISOString().substring(0, 10) // 'YYYY-MM-DD'

    console.log(`[sendSubscriptionReminderEmails] mode=rolling, today=${todayStr}, targetDate=${targetDateStr} (J-${notifyDays})`)

    const result = await db.prepare(
      `SELECT po.id, po.member_id, po.package_id,
              po.subscription_next_billing_date,
              p.price_monthly, p.name AS pkg_name,
              m.email, m.first_name
       FROM package_orders po
       JOIN packages p ON p.id = po.package_id
       JOIN members  m ON m.id = po.member_id
       WHERE po.status = 'validated'
         AND po.activation_done = 1
         AND po.payment_method != 'admin_grant'
         AND p.payment_mode = 'subscription'
         AND p.price_monthly > 0
         AND po.subscription_suspended_at IS NULL
         AND po.subscription_next_billing_date = ?
         AND NOT EXISTS (
           SELECT 1 FROM subscription_renewals sr
           WHERE sr.member_id = po.member_id
             AND sr.package_id = po.package_id
             AND sr.billing_date = ?
             AND sr.status IN ('paid_wallet','paid_cb','trio_pending','trio_confirmed')
         )`
    ).bind(targetDateStr, targetDateStr).all()
    toNotify = (result.results || []) as any[]

  } else {
    // ── Mode FIXED : prélèvement le billingDay du mois prochain ─────────
    const billingDay = parseInt(cfg.subscription_billing_day || '1', 10)
    const nextBillingDate = new Date(nowMauritius.getUTCFullYear(), nowMauritius.getUTCMonth() + 1, billingDay)
    const daysUntilBilling = Math.round((nextBillingDate.getTime() - nowMauritius.getTime()) / 86400000)

    if (daysUntilBilling !== notifyDays) {
      console.log(`[sendSubscriptionReminderEmails] mode=fixed, pas le bon jour (J-${daysUntilBilling} ≠ J-${notifyDays})`)
      return { sent: 0 }
    }

    const period = todayStr.substring(0, 7) // 'YYYY-MM'
    console.log(`[sendSubscriptionReminderEmails] mode=fixed, period=${period}, J-${notifyDays}`)

    const result = await db.prepare(
      `SELECT po.id, po.member_id, po.package_id,
              NULL AS subscription_next_billing_date,
              p.price_monthly, p.name AS pkg_name,
              m.email, m.first_name
       FROM package_orders po
       JOIN packages p ON p.id = po.package_id
       JOIN members  m ON m.id = po.member_id
       WHERE po.status = 'validated'
         AND po.activation_done = 1
         AND po.payment_method != 'admin_grant'
         AND p.payment_mode = 'subscription'
         AND p.price_monthly > 0
         AND po.subscription_suspended_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM subscription_renewals sr
           WHERE sr.member_id = po.member_id
             AND sr.package_id = po.package_id
             AND sr.period = ?
             AND sr.status IN ('paid_wallet','paid_cb','trio_pending','trio_confirmed')
         )`
    ).bind(period).all()
    toNotify = (result.results || []) as any[]
  }

  let sent = 0

  for (const order of toNotify) {
    try {
      // Date d'échéance lisible selon le mode
      let dateEcheance: string
      if (billingMode === 'rolling' && order.subscription_next_billing_date) {
        const d = new Date(order.subscription_next_billing_date)
        dateEcheance = d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })
      } else {
        const billingDay = parseInt(cfg.subscription_billing_day || '1', 10)
        const nextBillingDate = new Date(nowMauritius.getUTCFullYear(), nowMauritius.getUTCMonth() + 1, billingDay)
        dateEcheance = nextBillingDate.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })
      }

      const period = order.subscription_next_billing_date
        ? (order.subscription_next_billing_date as string).substring(0, 7)
        : todayStr.substring(0, 7)

      await sendEmail(db, {
        to: order.email, toName: order.first_name,
        templateId: 'subscription_reminder',
        variables: {
          prenom:         order.first_name || '',
          package_nom:    order.pkg_name   || '',
          montant:        String(order.price_monthly),
          periode:        period,
          date_echeance:  dateEcheance,
          jours_restants: String(notifyDays),
          dashboard_url:  'https://willbeleader.com',
        }
      })
      sent++
    } catch (e: any) {
      console.error(`[sendSubscriptionReminderEmails] Erreur member=${order.member_id}:`, e?.message)
    }
  }

  console.log(`[sendSubscriptionReminderEmails] ${sent} rappels J-${notifyDays} envoyés (mode=${billingMode})`)
  return { sent }
}
