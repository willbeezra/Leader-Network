// Dreamiles coordinated cutover foundation. No HTTP reset/unpause endpoint.
// Phase 1 deliberately has NO active-v2 state: spending remains closed after
// reset until the authority protocol and the Luxia counterpart are validated.
export type DreamilesPhase = 'legacy' | 'paused' | 'resetting' | 'reset_complete'
export type DreamilesControl = {
  phase: DreamilesPhase; period_id: string | null; cutover_at: string | null; paused_at: string | null
}
export class DreamilesError extends Error {
  constructor(public code: string, public status: 400 | 401 | 404 | 409 | 503, message: string) { super(message) }
}
export async function readDreamilesControl(db: D1Database): Promise<DreamilesControl> {
  const control = await db.prepare('SELECT phase,period_id,cutover_at,paused_at FROM dreamiles_control WHERE id=1').first<DreamilesControl>()
  if (!control || !['legacy','paused','resetting','reset_complete'].includes(control.phase))
    throw new DreamilesError('DREAMILES_NOT_CONFIGURED',503,'Contrôle Dreamiles indisponible')
  return control
}
export async function assertDreamilesLegacy(db: D1Database): Promise<void> {
  if ((await readDreamilesControl(db)).phase !== 'legacy')
    throw new DreamilesError('DREAMILES_MAINTENANCE',503,'Opérations Dreamiles suspendues pour la bascule coordonnée')
}

// Snapshot is computed by SQLite in a deterministic order. The INSERT guard
// re-evaluates the exact same SQL inside the atomic cutover transaction.
const snapshotSQL = `SELECT json_object(
  'control',(SELECT json_array(phase,period_id,cutover_at,paused_at) FROM dreamiles_control WHERE id=1),
  'wallets',json((SELECT json_group_array(json_array(member_id,dreamiles,total_earned,total_converted,total_expired))
    FROM (SELECT * FROM dreamiles_wallet ORDER BY member_id))),
  'journal',json((SELECT json_array(COUNT(*),COALESCE(SUM(dreamiles),0),MAX(created_at)) FROM dreamiles_transactions)),
  'outbox',json((SELECT json_group_array(json_array(id,status,attempts,retired_at,retired_period_id))
    FROM (SELECT * FROM luxia_sync_outbox ORDER BY id)))
) AS snapshot`
async function digest(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))))
    .map(b=>b.toString(16).padStart(2,'0')).join('')
}
async function readSnapshot(db: D1Database): Promise<string> {
  const row = await db.prepare(snapshotSQL).first<{snapshot: string}>()
  if (!row) throw new DreamilesError('SNAPSHOT_UNAVAILABLE',503,'Instantané Dreamiles indisponible')
  return row.snapshot
}
export async function previewDreamilesCutover(db: D1Database) {
  const snapshot = await readSnapshot(db)
  const data = JSON.parse(snapshot)
  const mismatches = await db.prepare(`SELECT COUNT(*) AS count FROM dreamiles_wallet w LEFT JOIN
    (SELECT member_id,SUM(dreamiles) AS amount FROM dreamiles_transactions WHERE status='completed' GROUP BY member_id) t
    ON t.member_id=w.member_id WHERE w.dreamiles!=COALESCE(t.amount,0) OR w.dreamiles<0`).first<{count:number}>()
  return {
    phase: data.control[0] as DreamilesPhase, period_id: data.control[1], cutover_at: data.control[2],
    wallet_count: data.wallets.length,
    total_dreamiles: data.wallets.reduce((sum:number,w:any[])=>sum+w[1],0),
    ledger_count: data.journal[0],
    outstanding_deliveries: data.outbox.filter((o:any[])=>o[1]==='processing').length,
    unretired_deliveries: data.outbox.filter((o:any[])=>o[3]===null).length,
    mismatched_wallets: mismatches?.count ?? -1,
    preview_digest: await digest(snapshot),
    reset_available_via_http: false,
    reopening_available: false
  }
}

// Trusted operator utility, intentionally not exposed via an HTTP route.
// Pause producers on BOTH platforms and reconcile in-flight work first.
export async function pauseDreamilesForCutover(db: D1Database, producersStopped: boolean): Promise<void> {
  if (producersStopped !== true) throw new DreamilesError('PRODUCERS_NOT_STOPPED',409,'Maintenance bilatérale requise')
  await assertDreamilesLegacy(db)
  await db.batch([
    db.prepare(`UPDATE dreamiles_control SET phase='paused',paused_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
      updated_at=datetime('now') WHERE id=1 AND phase='legacy'`),
    db.prepare(`INSERT INTO system_config(key,value,updated_at) VALUES ('luxia_sync_delivery_enabled','0',datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value='0',updated_at=datetime('now')`)
  ])
}
export type DreamilesCutoverApproval = {
  periodId: string; cutoverAt: string; previewDigest: string;
  operatorReference: string; backupReference: string; luxiaConfirmation: string;
  producersStopped: boolean
}
export async function applyDreamilesCutover(db: D1Database, approval: DreamilesCutoverApproval) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,79}$/.test(approval.periodId))
    throw new DreamilesError('INVALID_PERIOD',400,'Identifiant de période unique requis')
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(approval.cutoverAt) ||
      !Number.isFinite(Date.parse(approval.cutoverAt)) || new Date(approval.cutoverAt).toISOString()!==approval.cutoverAt ||
      Date.parse(approval.cutoverAt)>Date.now())
    throw new DreamilesError('INVALID_CUTOVER_DATE',400,'Date UTC effective requise, aucune planification implicite')
  for (const ref of [approval.operatorReference,approval.backupReference,approval.luxiaConfirmation]) {
    if (typeof ref!=='string' || ref.trim().length<8 || ref.length>500)
      throw new DreamilesError('APPROVAL_REQUIRED',400,'Références opérateur, sauvegarde privée et confirmation Luxia requises')
  }
  if (approval.producersStopped!==true) throw new DreamilesError('PRODUCERS_NOT_STOPPED',409,'Maintenance bilatérale requise')
  const previous = await db.prepare('SELECT * FROM dreamiles_cutovers WHERE period_id=?').bind(approval.periodId).first<any>()
  if (previous) {
    if (previous.cutover_at!==approval.cutoverAt || previous.preview_digest!==approval.previewDigest ||
        previous.operator_reference!==approval.operatorReference || previous.backup_reference!==approval.backupReference ||
        previous.luxia_confirmation!==approval.luxiaConfirmation)
      throw new DreamilesError('CUTOVER_CONFLICT',409,'Période déjà utilisée avec des paramètres différents')
    return {already_completed:true,period_id:approval.periodId}
  }
  const control = await readDreamilesControl(db)
  if (control.phase!=='paused') throw new DreamilesError('NOT_PAUSED',409,'Dreamiles doivent être suspendus')
  if (!control.paused_at || Date.parse(approval.cutoverAt)<Date.parse(control.paused_at))
    throw new DreamilesError('INVALID_CUTOVER_DATE',400,'La bascule doit suivre la mise en pause')
  const snapshot = await readSnapshot(db)
  if (await digest(snapshot)!==approval.previewDigest)
    throw new DreamilesError('STALE_PREVIEW',409,'État modifié : refaire le rapprochement et confirmer le nouvel aperçu')
  // The trigger snapshots wallets, journals compensating DM-only entries,
  // zeros balances, retires ALL old outbox entries and keeps writes blocked.
  // One INSERT + SQLite triggers = all-or-nothing, even on an interrupted reset.
  const result = await db.prepare(`INSERT INTO dreamiles_cutovers
    (period_id,cutover_at,operator_reference,backup_reference,luxia_confirmation,preview_digest)
    SELECT ?,?,?,?,?,? WHERE (${snapshotSQL})=?`)
    .bind(approval.periodId,approval.cutoverAt,approval.operatorReference,approval.backupReference,
      approval.luxiaConfirmation,approval.previewDigest,snapshot).run()
  if (!result.meta.changes) throw new DreamilesError('STALE_PREVIEW',409,'État modifié pendant la bascule')
  return {already_completed:false,period_id:approval.periodId}
}
