import { processBVEvent } from './mlm.js'
import { isWbc } from './wbc.js'

export class PackageGrantError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

type GrantInput = { member_id: string; package_id: string; bv_value: number;
  effective_at: string; reason: string; idempotency_key: string; preview_token?: string }

/** The admin form always uses Mauritius local time, independent of browser timezone. */
export function normalizeGrantInput(body: any, now = new Date()): GrantInput {
  if (!body || typeof body !== 'object') throw new PackageGrantError(400, 'Attribution invalide')
  for (const field of ['member_id', 'package_id', 'idempotency_key']) {
    if (typeof body[field] !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(body[field]))
      throw new PackageGrantError(400, `${field} invalide`)
  }
  if (typeof body.bv_value !== 'number' || !Number.isFinite(body.bv_value) || body.bv_value < 0 ||
      body.bv_value > 1000000 || Math.abs(body.bv_value * 100 - Math.round(body.bv_value * 100)) > 0.000001)
    throw new PackageGrantError(400, 'BV requis : nombre entre 0 et 1 000 000, deux décimales maximum')
  if (typeof body.reason !== 'string' || body.reason.trim().length < 5 || body.reason.trim().length > 500)
    throw new PackageGrantError(400, 'Un motif de 5 à 500 caractères est requis')
  if (typeof body.effective_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(body.effective_at))
    throw new PackageGrantError(400, 'Date et heure de Maurice requises')
  const date = new Date(body.effective_at + ':00+04:00')
  if (!Number.isFinite(date.getTime()) || new Date(date.getTime() + 14400000).toISOString().slice(0,16) !== body.effective_at ||
      date.getTime() > now.getTime() || date.getUTCFullYear() < 2000)
    throw new PackageGrantError(400, 'La date doit être valide, présente ou passée (heure de Maurice)')
  return { member_id: body.member_id, package_id: body.package_id, bv_value: body.bv_value,
    effective_at: body.effective_at, reason: body.reason.trim(), idempotency_key: body.idempotency_key,
    preview_token: typeof body.preview_token === 'string' ? body.preview_token : undefined }
}

export function addGrantDuration(start: string, value: number, unit: string): string {
  // Calendar months/years belong to Mauritius, including activations before
  // 04:00 whose UTC date is still the previous day.
  const date = new Date(Date.parse(start) + 14400000)
  if (!Number.isInteger(value) || value < 0 || value > 36500) throw new PackageGrantError(409, 'Durée du package invalide')
  if (unit === 'days') date.setUTCDate(date.getUTCDate() + value)
  else if (unit === 'months' || unit === 'years') {
    const day = date.getUTCDate()
    date.setUTCDate(1)
    date.setUTCMonth(date.getUTCMonth() + value * (unit === 'years' ? 12 : 1))
    date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()))
  } else throw new PackageGrantError(409, 'Unité de durée du package invalide')
  return new Date(date.getTime() - 14400000).toISOString()
}

async function digest(value: any): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}
async function requestHash(input: GrantInput) {
  const { preview_token, ...request } = input
  return digest(request)
}

async function grantPlan(db: D1Database, input: GrantInput, now = new Date()) {
  const [member, pkg, config, existing] = await Promise.all([
    db.prepare(`SELECT id,unique_id,first_name,last_name,account_status,license_active,license_expires_at,
      in_holding_tank FROM members WHERE id=?`).bind(input.member_id).first<any>(),
    db.prepare(`SELECT p.*,map.leader_package_id FROM packages p LEFT JOIN wbc_leader_subscription_map map
      ON map.wbc_package_id=p.id WHERE p.id=? AND p.is_active=1 AND p.deleted_at IS NULL`)
      .bind(input.package_id).first<any>(),
    db.prepare(`SELECT value FROM branding_config WHERE key='package_default_duration_years'`).first<any>(),
    db.prepare(`SELECT id FROM package_orders WHERE member_id=? AND package_id=? AND status='validated'
      AND activation_done=1 AND (package_expires_at IS NULL OR datetime(package_expires_at)>datetime(?)) LIMIT 1`)
      .bind(input.member_id, input.package_id, now.toISOString()).first<any>(),
  ])
  if (!member) throw new PackageGrantError(404, 'Membre introuvable')
  if (member.unique_id === 'ROOT' || (member.account_status && member.account_status !== 'active'))
    throw new PackageGrantError(409, 'Le compte du membre doit être actif')
  if (!pkg || pkg.slug === 'licence' || ['licence','license'].includes(String(pkg.type).toLowerCase()))
    throw new PackageGrantError(404, 'Package actif introuvable ; utilisez la gestion des licences pour une licence seule')
  if (existing) throw new PackageGrantError(409, 'Ce membre possède déjà ce package actif')
  const effectiveAt = new Date(input.effective_at + ':00+04:00').toISOString()
  let duration = pkg.duration_value !== null && pkg.duration_value !== undefined
    ? Number(pkg.duration_value) : Number(pkg.duration_years ?? config?.value ?? 3)
  let unit = pkg.duration_value !== null && pkg.duration_value !== undefined ? pkg.duration_unit : 'years'
  if (isWbc(pkg.id)) { duration = 36; unit = 'months' }
  const expiresAt = duration === 0 ? null : addGrantDuration(effectiveAt, duration, unit)
  if (expiresAt && Date.parse(expiresAt) <= now.getTime())
    throw new PackageGrantError(409, 'Avec cette date, le package serait déjà expiré')
  const includedLicense = !!pkg.includes_license && !(member.license_active && Date.parse(member.license_expires_at) > now.getTime())
  const licenseExpiresAt = includedLicense ? addGrantDuration(effectiveAt, 1, 'years') : null
  if (licenseExpiresAt && Date.parse(licenseExpiresAt) <= now.getTime())
    throw new PackageGrantError(409, 'Avec cette date, la licence incluse serait déjà expirée')
  const warnings = ['Attribution gratuite : aucun paiement, aucune commission directe, aucun DreamMile et aucun renouvellement automatique.']
  if (input.bv_value === 0) warnings.push('0 BV : aucun volume ajouté au membre ou à ses uplines.')
  else {
    warnings.push('Les BV choisis remontent aux uplines selon les règles habituelles et peuvent contribuer à leurs qualifications et commissions futures.')
    if (member.in_holding_tank) warnings.push('Membre en Holding Tank : la remontée des BV attendra son placement.')
    if (input.effective_at.slice(0,7) !== new Date(now.getTime() + 14400000).toISOString().slice(0,7))
      warnings.push('BV datés du mois choisi : aucun recalcul des commissions déjà clôturées ne sera déclenché par cette attribution.')
  }
  if (!pkg.includes_license && !member.license_active) warnings.push('La licence est distincte et reste inactive.')
  const preview = {
    member: { id: member.id, unique_id: member.unique_id, first_name: member.first_name, last_name: member.last_name },
    package: { id: pkg.id, name: pkg.name, catalog_bv: Number(pkg.bv_value || 0),
      catalog_price_usd: pkg.price_usd, catalog_price_eur: pkg.price_eur, currency: pkg.currency,
      includes_license: !!pkg.includes_license, leader_package_id: pkg.leader_package_id || null },
    bv_value: input.bv_value, effective_at: effectiveAt, expires_at: expiresAt,
    license_expires_at: licenseExpiresAt, license_included: includedLicense,
    timezone: 'Indian/Mauritius', warnings,
    effects: { charged_amount: 0, direct_commissions: false, dreamiles: false, automatic_renewal: false },
  }
  const previewToken = await digest({ request_hash: await requestHash(input), preview,
    package_type: pkg.type, member_license_active: member.license_active,
    member_license_expires_at: member.license_expires_at })
  return { input, member, pkg, preview, previewToken }
}

export async function previewPackageGrant(db: D1Database, body: any) {
  const plan = await grantPlan(db, normalizeGrantInput(body))
  return { ...plan.preview, preview_token: plan.previewToken }
}

async function grantResult(db: D1Database, row: any) {
  let pending = false
  if (Number(row.bv_value) > 0) {
    try { await processBVEvent(db, 'purchase-' + row.order_id) }
    catch (error) { console.error('[admin package grant] BV retry pending', row.id, String(error)) }
    const event = await db.prepare('SELECT status FROM bv_events WHERE id=?').bind('purchase-' + row.order_id).first<any>()
    pending = event?.status !== 'completed'
  }
  return { success: true, grant: { ...row, bv_status: pending ? 'pending' : 'completed' },
    message: pending ? 'Accès attribué ; la remontée des BV est en attente et sera reprise automatiquement.' : 'Package attribué avec succès.' }
}

export async function createPackageGrant(db: D1Database, body: any, adminId: string) {
  const input = normalizeGrantInput(body)
  const hash = await requestHash(input)
  const previous = await db.prepare('SELECT * FROM admin_package_grants WHERE idempotency_key=?')
    .bind(input.idempotency_key).first<any>()
  if (previous) {
    if (previous.request_hash !== hash || previous.admin_id !== adminId)
      throw new PackageGrantError(409, 'Cette référence d’attribution a déjà été utilisée pour une autre demande')
    return grantResult(db, previous)
  }
  const plan = await grantPlan(db, input)
  if (!input.preview_token || input.preview_token !== plan.previewToken)
    throw new PackageGrantError(409, 'Veuillez vérifier à nouveau le récapitulatif avant de confirmer')
  const admin = await db.prepare('SELECT id,email FROM admin_users WHERE id=?').bind(adminId).first<any>()
  if (!admin) throw new PackageGrantError(403, 'Administrateur introuvable')
  const id = crypto.randomUUID(), orderId = 'admin-grant-' + id
  const now = new Date().toISOString(), start = plan.preview.effective_at, end = plan.preview.expires_at
  const licenseId = plan.preview.license_included ? 'admin-grant-license-' + id : null
  const licenseEnd = plan.preview.license_expires_at
  const { pkg } = plan
  const metadata = { ...plan.preview, reason: input.reason, order_id: orderId, license_id: licenseId,
    effective_local: input.effective_at, recorded_at: now, idempotency_key: input.idempotency_key }
  const statements = [
    // The predicate and all writes are in the same D1 transaction: concurrent clicks cannot grant twice.
    db.prepare(`SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM package_orders WHERE member_id=? AND package_id=?
      AND status='validated' AND activation_done=1 AND (package_expires_at IS NULL OR datetime(package_expires_at)>datetime(?)))
      AND EXISTS(SELECT 1 FROM packages WHERE id=? AND is_active=1 AND deleted_at IS NULL
        AND name IS ? AND type IS ? AND bv_value IS ? AND price_usd IS ? AND price_eur IS ? AND currency IS ?
        AND includes_license IS ? AND duration_value IS ? AND duration_unit IS ? AND duration_years IS ?)
      AND EXISTS(SELECT 1 FROM members WHERE id=? AND account_status IS ? AND license_active IS ? AND license_expires_at IS ?)
      THEN 1 ELSE json('ADMIN_PACKAGE_GRANT_STATE_CHANGED') END`)
      .bind(input.member_id,input.package_id,now,input.package_id,pkg.name,pkg.type,pkg.bv_value,
        pkg.price_usd ?? null,pkg.price_eur ?? null,pkg.currency ?? null,pkg.includes_license,
        pkg.duration_value ?? null,pkg.duration_unit ?? null,pkg.duration_years ?? null,
        input.member_id,plan.member.account_status,plan.member.license_active,plan.member.license_expires_at),
    db.prepare(`INSERT INTO admin_package_grants
      (id,idempotency_key,request_hash,member_id,package_id,order_id,bv_value,effective_at,expires_at,
       license_id,license_expires_at,leader_package_id,reason,admin_id,admin_email,
       catalog_price_usd,catalog_price_eur,catalog_bv,created_at,status)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active')`)
      .bind(id,input.idempotency_key,hash,input.member_id,input.package_id,orderId,input.bv_value,start,end,
        licenseId,licenseEnd,pkg.leader_package_id || null,input.reason,admin.id,admin.email,
        pkg.price_usd,pkg.price_eur,Number(pkg.bv_value || 0),now),
    db.prepare(`INSERT INTO package_orders
      (id,member_id,package_id,amount_usd,amount_eur,currency,price_usd,price_eur,bv_value,bv_snapshot,
       status,payment_method,validated_by,validated_at,created_at,updated_at,activated_at,package_expires_at,
       activation_done,bv_propagated,admin_fee_amount,product_type,linked_license_id,wbc_leader_coverage_expected,is_first_package)
      VALUES (?,?,?,0,0,?,?,?,?,?,'validated','admin_grant',?,?,?,?,?,?,1,?,0,'package',?,0,0)`)
      .bind(orderId,input.member_id,input.package_id,pkg.currency || 'USD',pkg.price_usd,pkg.price_eur,
        input.bv_value,input.bv_value,admin.id,start,start,now,start,end,input.bv_value === 0 ? 1 : 0,licenseId),
  ]
  if (licenseId) statements.push(db.prepare(`INSERT INTO finstrategia_licenses
    (id,member_id,price_usd,status,payment_method,validated_by,validated_at,starts_at,expires_at,created_at,updated_at,admin_fee_amount)
    VALUES (?,?,0,'active','admin_grant',?,?,?,?,?,?,0)`)
    .bind(licenseId,input.member_id,admin.id,start,start,licenseEnd,start,now))
  statements.push(db.prepare(`UPDATE members SET package_purchased=1,activation_done=1,package_type=?,package_name=?,
    license_active=CASE WHEN ? IS NOT NULL THEN 1 ELSE license_active END,
    license_expires_at=CASE WHEN ? IS NOT NULL THEN ? ELSE license_expires_at END,
    member_status=CASE WHEN license_active=1 OR ? IS NOT NULL THEN 'AMI' ELSE 'Client' END,updated_at=? WHERE id=?`)
    .bind(pkg.type,pkg.name,licenseId,licenseId,licenseEnd,licenseId,now,input.member_id))
  if (input.bv_value > 0) statements.push(db.prepare(`INSERT INTO bv_events
    (id,member_id,package_order_id,bv_amount,period) VALUES (?,?,?,?,?)`)
    .bind('purchase-' + orderId,input.member_id,orderId,input.bv_value,input.effective_at.slice(0,7)))
  statements.push(db.prepare(`INSERT INTO admin_audit_log
    (id,admin_id,admin_email,member_id,member_unique_id,action,amount,description,metadata,created_at)
    VALUES (?,?,?,?,?,'admin_package_grant',0,?,?,?)`)
    .bind('package-grant-' + id,admin.id,admin.email,input.member_id,plan.member.unique_id,
      `Attribution gratuite ${pkg.name} — ${input.bv_value} BV — ${input.reason}`,JSON.stringify(metadata),now))
  try { await db.batch(statements) }
  catch (error) {
    // A concurrent identical retry has already committed; return its stable result.
    const saved = await db.prepare('SELECT * FROM admin_package_grants WHERE idempotency_key=?').bind(input.idempotency_key).first<any>()
    if (saved && saved.request_hash === hash && saved.admin_id === adminId) return grantResult(db, saved)
    const active = await db.prepare(`SELECT id FROM package_orders WHERE member_id=? AND package_id=?
      AND status='validated' AND activation_done=1 AND (package_expires_at IS NULL OR datetime(package_expires_at)>datetime('now')) LIMIT 1`)
      .bind(input.member_id,input.package_id).first()
    if (active) throw new PackageGrantError(409, 'Ce membre possède déjà ce package actif')
    if (/malformed JSON|ADMIN_PACKAGE_GRANT_STATE_CHANGED/.test(String(error)))
      throw new PackageGrantError(409, 'Le membre ou le catalogue a changé. Vérifiez à nouveau le récapitulatif.')
    throw error
  }
  const saved = await db.prepare('SELECT * FROM admin_package_grants WHERE id=?').bind(id).first<any>()
  return grantResult(db, saved)
}

export async function listPackageGrants(db: D1Database, memberId?: string) {
  const result = await db.prepare(`SELECT g.*,m.unique_id AS member_unique_id,m.first_name,m.last_name,
    p.name AS package_name,au.name AS admin_name,
    CASE WHEN g.expires_at IS NOT NULL AND datetime(g.expires_at)<=datetime('now') THEN 'expired' ELSE g.status END AS access_status,
    COALESCE(e.status,'completed') AS bv_status FROM admin_package_grants g
    JOIN members m ON m.id=g.member_id JOIN packages p ON p.id=g.package_id
    JOIN admin_users au ON au.id=g.admin_id LEFT JOIN bv_events e ON e.id='purchase-'||g.order_id
    ${memberId ? 'WHERE g.member_id=?' : ''} ORDER BY g.created_at DESC,g.id DESC LIMIT 100`)
    .bind(...(memberId ? [memberId] : [])).all()
  return { grants: result.results }
}
