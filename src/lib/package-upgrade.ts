const UPGRADE_MAX_PENDING_MS = 72 * 60 * 60 * 1000

// Historical WBC orders used an older BV scale. Upgrades use the current fixed
// WBC level grid without rewriting those immutable order snapshots.
const WBC_UPGRADE_BV: Record<string, number> = {
  'pkg-wbc-1000': 200,
  'pkg-wbc-1500': 300,
  'pkg-wbc-2000': 400,
  'pkg-wbc-2500': 500,
  'pkg-wbc-3000': 600,
  'pkg-wbc-3500': 700,
  'pkg-wbc-4000': 800,
  'pkg-wbc-4500': 900,
  'pkg-wbc-5000': 1000,
}

export function canonicalWbcUpgradeBv(packageId: unknown): number | null {
  return typeof packageId === 'string' && packageId in WBC_UPGRADE_BV
    ? WBC_UPGRADE_BV[packageId]
    : null
}

export const GOVERNED_PACKAGE_CATEGORIES = ['cat-synex', 'cat-will-be-coaching', 'cat-leader'] as const
export const isGovernedPackageCategory = (categoryId: unknown): boolean =>
  typeof categoryId === 'string' && (GOVERNED_PACKAGE_CATEGORIES as readonly string[]).includes(categoryId)

export function expectedOrderPaymentCents(order: any, linkedLicensePrice = 0): number {
  return Math.round((
    Number(order?.amount_usd || 0) +
    Number(order?.admin_fee_amount || 0) +
    Number(linkedLicensePrice || 0)
  ) * 100)
}

export function isExpiredManualUpgrade(order: any, now = Date.now()): boolean {
  if (order?.product_type !== 'upgrade' || order?.paypal_order_id) return false
  const createdAt = Date.parse(String(order?.created_at || '').replace(' ', 'T') + (String(order?.created_at || '').includes('Z') ? '' : 'Z'))
  return !Number.isFinite(createdAt) || now - createdAt > UPGRADE_MAX_PENDING_MS
}

export function validateUpgradeSnapshot(order: any, source: any, target: any, latestActiveOrderId?: string): string | null {
  if (order?.product_type !== 'upgrade') return null
  if (order?.payment_method === 'admin_grant' || source?.payment_method === 'admin_grant') {
    return 'Une attribution administrative gratuite ne constitue pas un achat ouvrant droit à un upgrade différentiel'
  }
  if (!order.upgrade_from_package_id || order.upgrade_from_package_id !== source?.id) {
    return 'Commande source d’upgrade invalide'
  }
  if (source?.member_id !== order.member_id || Number(source?.activation_done) !== 1 || source?.status !== 'validated') {
    return 'Le package source n’est plus actif'
  }
  if (latestActiveOrderId && latestActiveOrderId !== source.id) {
    return 'Le package source a été remplacé par un package plus récent'
  }
  if (!target) {
    return 'Le package cible de l’upgrade est introuvable'
  }
  if (!source.category_id || source.category_id !== target.category_id) {
    return 'L’upgrade doit rester dans la même catégorie de packages'
  }

  const currency = String(order.currency || 'USD').toUpperCase()
  if (currency !== String(source.currency || 'USD').toUpperCase() || !['USD', 'EUR'].includes(currency)) {
    return 'La devise de l’upgrade ne correspond pas au package source'
  }
  const sourcePrice = Number(currency === 'EUR' ? source.price_eur : source.price_usd)
  const canonicalSourceWbcBv = source.category_id === 'cat-will-be-coaching'
    ? canonicalWbcUpgradeBv(source.package_id)
    : null
  if (source.category_id === 'cat-will-be-coaching' && canonicalSourceWbcBv === null) {
    return 'Package WBC source hors grille d’upgrade'
  }
  const sourceBv = Number(
    source.category_id === 'cat-will-be-coaching'
      ? canonicalSourceWbcBv
      : source.bv_value
  )
  const targetPrice = Number(currency === 'EUR' ? order.price_eur : order.price_usd)
  const targetBv = Number(order.bv_value)
  const diffAmount = Number(order.upgrade_diff_amount)
  const diffBv = Number(order.upgrade_diff_bv)
  const paidAmount = Number(currency === 'EUR' ? order.amount_eur : order.amount_usd)

  if (![sourcePrice, sourceBv, targetPrice, targetBv, diffAmount, diffBv, paidAmount].every(Number.isFinite)) {
    return 'Snapshots financiers de l’upgrade invalides'
  }
  if (targetPrice <= sourcePrice || targetBv < sourceBv) {
    return 'Le package cible doit être strictement supérieur au package source'
  }
  if ((currency === 'EUR' && Number(order.amount_usd || 0) !== 0) ||
      Math.round((targetPrice - sourcePrice) * 100) !== Math.round(diffAmount * 100) ||
      Math.abs((targetBv - sourceBv) - diffBv) > 0.000001 ||
      Math.round(paidAmount * 100) !== Math.round(diffAmount * 100)) {
    return 'Différentiel de l’upgrade incohérent avec les snapshots de commande'
  }
  return null
}

export async function validateUpgradeIntegrity(db: D1Database, order: any): Promise<string | null> {
  if (order?.product_type !== 'upgrade') return null
  const [source, target] = await Promise.all([
    db.prepare(`SELECT po.id,po.member_id,po.package_id,po.currency,
                       COALESCE(po.price_usd,po.amount_usd) AS price_usd,
                       COALESCE(po.price_eur,po.amount_eur) AS price_eur,
                       po.bv_value,po.status,po.activation_done,po.payment_method,p.category_id
                FROM package_orders po JOIN packages p ON p.id=po.package_id
                WHERE po.id=?`).bind(order.upgrade_from_package_id).first() as Promise<any>,
    db.prepare(`SELECT id,category_id,is_active,deleted_at FROM packages WHERE id=?`).bind(order.package_id).first() as Promise<any>,
  ])
  const latest = source?.category_id ? await db.prepare(`SELECT po.id FROM package_orders po
                JOIN packages p ON p.id=po.package_id
                WHERE po.member_id=? AND po.status='validated' AND po.activation_done=1
                  AND COALESCE(po.product_type,'package')!='license' AND p.category_id=?
                  AND COALESCE(po.payment_method,'')!='admin_grant'
                ORDER BY po.validated_at DESC,po.created_at DESC LIMIT 1`)
    .bind(order.member_id,source.category_id).first() as any : null
  return validateUpgradeSnapshot(order, source, target, latest?.id)
}
