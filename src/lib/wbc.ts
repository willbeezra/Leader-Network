// Will Be Coaching remains a separate EUR-priced purchase. New validated WBC
// orders can fund a distinct prepaid LEADER subscription coverage record; they
// never become monthly-billing package orders themselves.
export const isWbc = (id: unknown): boolean =>
  typeof id === 'string' && /^pkg-wbc-(1000|1500|2000|2500|3000|3500|4000|4500|5000)$/.test(id)

// The table is introduced by migration 0133. Before the coordinated schema
// cutover, return false so the already deployed Worker keeps legacy behaviour.
export async function hasDirectWbcDreamilesAward(db: D1Database, orderId: string): Promise<boolean> {
  try {
    return !!await db.prepare('SELECT order_id FROM wbc_dreamiles_awards WHERE order_id=?')
      .bind(orderId).first()
  } catch {
    return false
  }
}

// SQLite date comparisons MUST normalize the ISO timestamp with datetime(...).
export const validWbcOrder = `po.activation_done=1 AND po.status='validated'
  AND po.activated_at IS NOT NULL AND po.package_expires_at IS NOT NULL
  AND datetime(po.activated_at)<=datetime('now')
  AND datetime(po.package_expires_at)>datetime('now')`

export function expiresAfter36Months(activatedAt: Date): string {
  const expiry = new Date(activatedAt.getTime())
  const targetMonth = activatedAt.getUTCMonth() + 36
  expiry.setUTCDate(1)
  expiry.setUTCMonth(targetMonth)
  const lastDay = new Date(Date.UTC(expiry.getUTCFullYear(), expiry.getUTCMonth() + 1, 0)).getUTCDate()
  expiry.setUTCDate(Math.min(lastDay, activatedAt.getUTCDate()))
  return expiry.toISOString()
}

export type WbcLeaderCoverage = {
  id: string
  source_order_id: string
  member_id: string
  wbc_package_id: string
  leader_package_id: string
  funded_amount_eur_cents: number
  covered_months: number
  starts_at: string
  ends_at: string
  status: 'active'
  upgrade_order_id?: string
  funding_source?: 'admin_grant'
}

const WBC_COVERAGE_INSERT = `INSERT INTO wbc_leader_subscription_coverage
  (id,source_order_id,member_id,wbc_package_id,leader_package_id,funded_amount_eur_cents,
   covered_months,starts_at,ends_at,status)
  SELECT 'wbc-leader:'||po.id,po.id,po.member_id,po.package_id,map.leader_package_id,
    map.expected_amount_eur_cents,map.covered_months,po.activated_at,po.package_expires_at,'active'
  FROM package_orders po JOIN wbc_leader_subscription_map map ON map.wbc_package_id=po.package_id
  WHERE po.id=? AND po.wbc_leader_coverage_expected=1 AND po.status='validated'
    AND po.activation_done=1 AND po.currency='EUR' AND po.amount_usd=0
    AND CAST(ROUND(po.amount_eur*100) AS INTEGER)=map.expected_amount_eur_cents
    AND po.activated_at IS NOT NULL AND po.package_expires_at IS NOT NULL
  ON CONFLICT(source_order_id) DO NOTHING`

export function prepareWbcLeaderCoverage(db: D1Database,orderId: string): D1PreparedStatement {
  return db.prepare(WBC_COVERAGE_INSERT).bind(orderId)
}

// Prospective and idempotent: migration 0124 leaves every historical order at
// wbc_leader_coverage_expected=0, so a retry can only recover a new activation.
export async function ensureWbcLeaderCoverage(db: D1Database, orderId: string): Promise<WbcLeaderCoverage | null> {
  await prepareWbcLeaderCoverage(db,orderId).run()
  return await db.prepare(`SELECT * FROM wbc_leader_subscription_coverage WHERE source_order_id=?`)
    .bind(orderId).first<WbcLeaderCoverage>() || null
}

const WBC_COVERAGE_UPGRADE_INSERT = `INSERT INTO wbc_leader_coverage_upgrades
  (id,upgrade_order_id,base_coverage_id,member_id,source_package_id,target_wbc_package_id,
   target_leader_package_id,paid_difference_eur_cents,starts_at,ends_at)
  SELECT 'wbc-coverage-upgrade:'||up.id,up.id,base.id,up.member_id,src.package_id,up.package_id,
    map.leader_package_id,CAST(ROUND(up.amount_eur*100) AS INTEGER),up.activated_at,base.ends_at
  FROM package_orders up
  JOIN package_orders src ON src.id=up.upgrade_from_package_id AND src.member_id=up.member_id
  JOIN wbc_leader_subscription_map map ON map.wbc_package_id=up.package_id
  JOIN wbc_leader_subscription_coverage base ON base.member_id=up.member_id AND base.status='active'
    AND datetime(base.ends_at)>datetime('now')
  WHERE up.id=? AND up.product_type='upgrade' AND up.status='validated' AND up.activation_done=1
    AND up.currency='EUR' AND up.amount_usd=0 AND up.admin_fee_amount=0
    AND up.linked_license_id IS NULL AND up.package_expires_at=base.ends_at
  ORDER BY datetime(base.ends_at) DESC LIMIT 1
  ON CONFLICT(upgrade_order_id) DO NOTHING`

export function prepareWbcCoverageUpgrade(db: D1Database, orderId: string): D1PreparedStatement {
  return db.prepare(WBC_COVERAGE_UPGRADE_INSERT).bind(orderId)
}

export async function ensureWbcCoverageUpgrade(db: D1Database, orderId: string): Promise<any | null> {
  await prepareWbcCoverageUpgrade(db, orderId).run()
  return await db.prepare(`SELECT * FROM wbc_leader_coverage_upgrades WHERE upgrade_order_id=?`)
    .bind(orderId).first() || null
}

const WBC_HISTORICAL_UPGRADE_INSERT = `INSERT INTO wbc_historical_coverage_upgrades
  (id,upgrade_order_id,source_order_id,member_id,source_package_id,source_leader_package_id,
   target_wbc_package_id,target_leader_package_id,paid_difference_eur_cents,starts_at,ends_at)
  SELECT 'wbc-historical-upgrade:'||up.id,up.id,src.id,up.member_id,src.package_id,source_map.leader_package_id,
    up.package_id,target_map.leader_package_id,CAST(ROUND(up.amount_eur*100) AS INTEGER),up.activated_at,src.package_expires_at
  FROM package_orders up
  JOIN package_orders src ON src.id=up.upgrade_from_package_id AND src.member_id=up.member_id
  JOIN wbc_leader_subscription_map source_map ON source_map.wbc_package_id=src.package_id
  JOIN wbc_leader_subscription_map target_map ON target_map.wbc_package_id=up.package_id
  WHERE up.id=? AND up.product_type='upgrade' AND up.status='validated' AND up.activation_done=1
    AND src.status='validated' AND src.activation_done=1
    AND COALESCE(src.wbc_leader_coverage_expected,0)=0
    AND NOT EXISTS(SELECT 1 FROM wbc_leader_subscription_coverage c WHERE c.source_order_id=src.id)
    AND up.currency='EUR' AND up.amount_usd=0 AND up.admin_fee_amount=0
    AND up.linked_license_id IS NULL AND up.package_expires_at=src.package_expires_at
  ON CONFLICT(upgrade_order_id) DO NOTHING`

export function prepareWbcHistoricalCoverageUpgrade(db: D1Database, orderId: string): D1PreparedStatement {
  return db.prepare(WBC_HISTORICAL_UPGRADE_INSERT).bind(orderId)
}

export async function ensureWbcHistoricalCoverageUpgrade(db: D1Database, orderId: string): Promise<any | null> {
  try {
    await prepareWbcHistoricalCoverageUpgrade(db, orderId).run()
    return await db.prepare(`SELECT * FROM wbc_historical_coverage_upgrades WHERE upgrade_order_id=?`)
      .bind(orderId).first() || null
  } catch (error: any) {
    if (/no such table/i.test(String(error?.message || error))) return null
    throw error
  }
}

// Activation-only anchor. Historical WBC ownership does not become a LEADER
// coverage until one validated upgrade creates the immutable bridge above.
export async function getWbcUpgradeCoverageAnchor(
  db: D1Database,
  memberId: string,
  sourceOrderId: string,
): Promise<WbcLeaderCoverage | null> {
  const existing = await getActiveWbcLeaderCoverage(db, memberId)
  if (existing && existing.funding_source !== 'admin_grant') return existing
  try {
    return await db.prepare(`SELECT
        'wbc-historical-anchor:'||po.id AS id,po.id AS source_order_id,po.member_id,
        po.package_id AS wbc_package_id,map.leader_package_id,
        CAST(ROUND(COALESCE(po.price_eur,po.amount_eur)*100) AS INTEGER) AS funded_amount_eur_cents,
        map.covered_months,po.activated_at AS starts_at,po.package_expires_at AS ends_at,'active' AS status
      FROM package_orders po
      JOIN packages p ON p.id=po.package_id AND p.category_id='cat-will-be-coaching'
      JOIN wbc_leader_subscription_map map ON map.wbc_package_id=po.package_id
      WHERE po.id=? AND po.member_id=? AND po.status='validated' AND po.activation_done=1
        AND COALESCE(po.wbc_leader_coverage_expected,0)=0
        AND po.activated_at IS NOT NULL AND po.package_expires_at IS NOT NULL
        AND datetime(po.package_expires_at)>datetime('now')
        AND NOT EXISTS(SELECT 1 FROM wbc_leader_subscription_coverage c WHERE c.source_order_id=po.id)
      LIMIT 1`).bind(sourceOrderId, memberId).first<WbcLeaderCoverage>() || null
  } catch { return null }
}

export async function getActiveWbcLeaderCoverage(
  db: D1Database,
  memberId: string,
  leaderPackageId?: string,
): Promise<WbcLeaderCoverage | null> {
  // The latest immutable WBC upgrade overrides the LEADER entitlement while
  // preserving the original coverage dates. Older schemas safely fall back.
  try {
    const condition = leaderPackageId ? 'AND u.target_leader_package_id=?' : ''
    const bindings = leaderPackageId ? [memberId,leaderPackageId] : [memberId]
    const upgraded = await db.prepare(`SELECT c.id,c.source_order_id,c.member_id,
        u.target_wbc_package_id AS wbc_package_id,
        u.target_leader_package_id AS leader_package_id,
        c.funded_amount_eur_cents,c.covered_months,c.starts_at,c.ends_at,c.status,
        u.upgrade_order_id
      FROM wbc_leader_coverage_upgrades u
      JOIN wbc_leader_subscription_coverage c ON c.id=u.base_coverage_id AND c.status='active'
      JOIN package_orders up ON up.id=u.upgrade_order_id
      WHERE u.member_id=? AND up.status='validated' AND up.activation_done=1
        AND datetime(u.starts_at)<=datetime('now') AND datetime(u.ends_at)>datetime('now')
        ${condition}
      ORDER BY datetime(u.starts_at) DESC,u.created_at DESC LIMIT 1`)
      .bind(...bindings).first<WbcLeaderCoverage>()
    if (upgraded) return upgraded
  } catch { /* Migration not yet applied: retain the immutable base coverage. */ }

  // Historical orders receive no backfill. Only an explicitly validated upgrade
  // creates this bridge, preserving the source expiry without DreamMiles rows.
  try {
    const historical = await db.prepare(`SELECT
        h.id,h.source_order_id,h.member_id,
        CASE WHEN ? IS NOT NULL AND ?=h.source_leader_package_id
          THEN h.source_package_id ELSE h.target_wbc_package_id END AS wbc_package_id,
        CASE WHEN ? IS NOT NULL AND ?=h.source_leader_package_id
          THEN h.source_leader_package_id ELSE h.target_leader_package_id END AS leader_package_id,
        h.paid_difference_eur_cents AS funded_amount_eur_cents,36 AS covered_months,
        h.starts_at,h.ends_at,'active' AS status,h.upgrade_order_id
      FROM wbc_historical_coverage_upgrades h
      JOIN package_orders up ON up.id=h.upgrade_order_id AND up.status='validated' AND up.activation_done=1
      WHERE h.member_id=? AND datetime(h.starts_at)<=datetime('now') AND datetime(h.ends_at)>datetime('now')
        AND (? IS NULL OR ? IN (h.source_leader_package_id,h.target_leader_package_id))
      ORDER BY datetime(h.starts_at) DESC,h.created_at DESC LIMIT 1`)
      .bind(leaderPackageId || null,leaderPackageId || null,leaderPackageId || null,leaderPackageId || null,
        memberId,leaderPackageId || null,leaderPackageId || null).first<WbcLeaderCoverage>()
    if (historical) return historical
  } catch { /* Migration not yet applied: retain prior behaviour. */ }

  const condition = leaderPackageId ? 'AND c.leader_package_id=?' : ''
  const bindings = leaderPackageId ? [memberId,leaderPackageId] : [memberId]
  const paid = await db.prepare(`SELECT c.* FROM wbc_leader_subscription_coverage c
    JOIN package_orders po ON po.id=c.source_order_id
    WHERE c.member_id=? AND c.status='active' AND po.status='validated' AND po.activation_done=1
      AND po.wbc_leader_coverage_expected=1
      AND datetime(c.starts_at)<=datetime('now') AND datetime(c.ends_at)>datetime('now')
      ${condition}
    ORDER BY datetime(c.ends_at) DESC LIMIT 1`).bind(...bindings).first<WbcLeaderCoverage>()
  if (paid) return paid

  // A free administrative entitlement is kept separate from funded coverage:
  // it never inserts a prepaid coverage row or its DreamMiles schedule.
  const grantCondition = leaderPackageId ? 'AND g.leader_package_id=?' : ''
  try {
    return await db.prepare(`SELECT g.id,g.order_id AS source_order_id,g.member_id,
      g.package_id AS wbc_package_id,g.leader_package_id,0 AS funded_amount_eur_cents,
      map.covered_months,g.effective_at AS starts_at,g.expires_at AS ends_at,
      'active' AS status,'admin_grant' AS funding_source
    FROM admin_package_grants g
    JOIN package_orders po ON po.id=g.order_id AND po.member_id=g.member_id
      AND po.package_id=g.package_id AND po.payment_method='admin_grant'
    JOIN wbc_leader_subscription_map map ON map.wbc_package_id=g.package_id
      AND map.leader_package_id=g.leader_package_id
    WHERE g.member_id=? AND g.status='active' AND po.status='validated' AND po.activation_done=1
      AND datetime(g.effective_at)<=datetime('now') AND datetime(g.expires_at)>datetime('now')
      ${grantCondition}
      ORDER BY datetime(g.expires_at) DESC LIMIT 1`).bind(...bindings).first<WbcLeaderCoverage>() || null
  } catch (error: any) {
    if (/no such table.*admin_package_grants/i.test(String(error?.message || error))) return null
    throw error
  }
}
