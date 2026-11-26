import { DreamilesError } from './dreamiles.js'

// Unit: 1 hundredth of a Dreamile, kept as an integer in all accounting tables.
// Decimal strings at the API boundary avoid floating-point accounting.
export function toMinorUnits(value: string | number, decimals=2): number {
  const text=String(value)
  if (!new RegExp(`^\\d+(?:\\.\\d{1,${decimals}})?$`).test(text))
    throw new DreamilesError('INVALID_DECIMAL',400,'Montant positif à précision limitée requis')
  const [whole,fraction='']=text.split('.')
  const integer=BigInt(whole)*10n**BigInt(decimals)+BigInt(fraction.padEnd(decimals,'0'))
  if (integer>BigInt(Number.MAX_SAFE_INTEGER)) throw new DreamilesError('AMOUNT_TOO_LARGE',400,'Montant trop élevé')
  return Number(integer)
}
export function formatDreamilesMinor(minor:number):string {
  if (!Number.isSafeInteger(minor)) throw new Error('Invalid Dreamiles minor amount')
  const abs=BigInt(Math.abs(minor))
  return `${minor<0?'-':''}${abs/100n}.${String(abs%100n).padStart(2,'0')}`
}
export function calculateAcquisitionMinor(usdCents:number,rateMilli:number):number {
  if (!Number.isSafeInteger(usdCents)||usdCents<0||usdCents>1e12||!Number.isInteger(rateMilli)||rateMilli<0||rateMilli>1e6)
    throw new DreamilesError('INVALID_ACQUISITION',400,'Montant ou taux invalide')
  // Round half up to the nearest hundredth of a DM, never to a whole DM.
  return Number((BigInt(usdCents)*BigInt(rateMilli)+500n)/1000n)
}
export async function newDreamilesMember(db:D1Database,memberId:string):Promise<boolean> {
  return !!await db.prepare('SELECT member_id FROM dreamiles_new_members WHERE member_id=?').bind(memberId).first()
}
export async function creditNewMemberDreamiles(db:D1Database,kind:'purchase'|'renewal',sourceId:string):Promise<boolean> {
  const owner=await db.prepare(kind==='purchase'
    ? `SELECT member_id,payment_method FROM package_orders WHERE id=?`
    : `SELECT sr.member_id,po.payment_method FROM subscription_renewals sr
       JOIN package_orders po ON po.id=sr.package_order_id WHERE sr.id=?`)
    .bind(sourceId).first<{member_id:string;payment_method:string}>()
  // Return handled so callers cannot fall back to legacy purchase rewards.
  if (owner?.payment_method==='admin_grant') return true
  if (!owner || !await newDreamilesMember(db,owner.member_id)) return false // legacy behaviour unchanged
  // The payment-transition SQL triggers normally already credited the event.
  // This helper covers an interrupted code path or an explicitly targeted retry.
  await db.prepare(`INSERT INTO dreamiles_acquisition_rewards
    (id,member_id,package_id,source_kind,source_id,program_id,eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at)
    SELECT source_kind||':'||source_id,member_id,package_id,source_kind,source_id,program_id,
      eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at
    FROM dreamiles_acquisition_candidates WHERE source_kind=? AND source_id=?
    ON CONFLICT(source_kind,source_id) DO NOTHING`).bind(kind,sourceId).run()
  return true // new cohort must NEVER fall through to the old integer rewards
}
// Response-only projection: never change catalogue fields used by legacy members.
export async function acquisitionPackageOffers(db:D1Database,memberId:string,packages:any[]) {
  if (!await newDreamilesMember(db,memberId)) return packages
  const rates=await db.prepare(`SELECT r.* FROM dreamiles_acquisition_rates r
    JOIN dreamiles_acquisition_policy p ON p.id=1 AND p.enabled=1
    WHERE julianday(r.effective_at)<=julianday('now') AND NOT EXISTS (
      SELECT 1 FROM dreamiles_acquisition_rates newer WHERE newer.package_id=r.package_id
      AND julianday(newer.effective_at)>julianday(r.effective_at)
      AND julianday(newer.effective_at)<=julianday('now'))`).all<any>()
  const byPackage=new Map(rates.results.map(r=>[r.package_id,r]))
  const wbcEquivalent=new Map<string,any>()
  let directWbc=false
  try {
    const [rows,policy]=await Promise.all([
      db.prepare(`SELECT map.wbc_package_id,map.leader_package_id,p.price_usd,p.price_monthly
        FROM wbc_leader_subscription_map map JOIN packages p ON p.id=map.leader_package_id`).all<any>(),
      db.prepare(`SELECT 1 FROM wbc_dreamiles_policy WHERE id=1 AND enabled=1
        AND julianday(launched_at)<=julianday('now')`).first(),
    ])
    for(const row of rows.results)wbcEquivalent.set(row.wbc_package_id,row)
    directWbc=!!policy
  } catch {
    // Before migration 0133 the Worker must keep the linked-LEADER projection.
    try {
      const rows=await db.prepare(`SELECT map.wbc_package_id,map.leader_package_id,p.price_usd,p.price_monthly
        FROM wbc_leader_subscription_map map JOIN packages p ON p.id=map.leader_package_id`).all<any>()
      for(const row of rows.results)wbcEquivalent.set(row.wbc_package_id,row)
    } catch { /* Schema 0124 is deployed together with the Worker. */ }
  }
  return packages.map(pkg=>{
    const equivalent=wbcEquivalent.get(pkg.id)
    const direct=directWbc && !!equivalent
    const rate=direct ? byPackage.get(pkg.id) : (equivalent ? byPackage.get(equivalent.leader_package_id) :
      ((pkg.currency||'USD')==='USD' ? byPackage.get(pkg.id) : undefined))
    const initialBase=direct ? Number(pkg.bv_value||0) : (equivalent?.price_usd ?? pkg.price_usd ?? 0)
    const monthlyBase=direct ? 0 : (equivalent?.price_monthly ?? pkg.price_monthly ?? 0)
    const initial=rate ? calculateAcquisitionMinor(toMinorUnits(initialBase),rate.rate_milli) : 0
    const monthly=rate ? calculateAcquisitionMinor(toMinorUnits(monthlyBase),rate.rate_milli) : 0
    const prepaid36=direct ? initial : (equivalent ? initial+monthly*36 : 0)
    return {...pkg,dreamiles_rate:rate ? rate.rate_milli/1000 : 0,
      dreamiles_per_payment:(direct ? initial : monthly)/100,
      dreamiles_program:'new_members_decimal',dreamiles_rate_id:rate?.id||null,
      dreamiles_calculation:direct?'wbc_bv_multiplier':undefined,
      dreamiles_equivalent_package_id:equivalent?.leader_package_id||null,
      dreamiles_initial_exact:formatDreamilesMinor(initial),dreamiles_monthly_exact:formatDreamilesMinor(monthly),
      dreamiles_prepaid_36_exact:formatDreamilesMinor(prepaid36)}
  })
}
export async function newMemberDreamilesWallet(db:D1Database,memberId:string,page=1,perPage=50) {
  if (!await newDreamilesMember(db,memberId)) return null
  const [wallet,rows,policy,month,count,expiring]=await Promise.all([
    db.prepare(`SELECT balance_minor,earned_minor,expired_minor,spent_minor
      FROM dreamiles_acquisition_available_wallets WHERE member_id=?`)
      .bind(memberId).first<{balance_minor:number;earned_minor:number;expired_minor:number;spent_minor:number}>(),
    db.prepare(`SELECT r.*,p.name AS package_name,t.expires_at,
        CASE WHEN julianday(t.expires_at)<=julianday('now') THEN 1 ELSE 0 END AS is_expired
      FROM dreamiles_acquisition_rewards r
      JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
      JOIN packages p ON p.id=r.package_id WHERE r.member_id=?
      ORDER BY r.recorded_at DESC,r.id DESC LIMIT ? OFFSET ?`)
      .bind(memberId,perPage,(page-1)*perPage).all<any>(),
    db.prepare('SELECT cohort_started_at,program_id FROM dreamiles_acquisition_policy WHERE id=1').first<any>(),
    db.prepare(`SELECT COALESCE(SUM(amount_minor),0) AS amount FROM dreamiles_acquisition_rewards
      WHERE member_id=? AND strftime('%Y-%m',paid_at)=strftime('%Y-%m','now')`).bind(memberId).first<{amount:number}>(),
    db.prepare('SELECT COUNT(*) AS total FROM dreamiles_acquisition_rewards WHERE member_id=?').bind(memberId).first<{total:number}>(),
    db.prepare(`SELECT COALESCE(SUM(MAX(r.amount_minor-COALESCE((SELECT SUM(a.amount_minor)
        FROM dreamiles_acquisition_spend_allocations a WHERE a.reward_id=r.id),0),0)),0) AS amount
      FROM dreamiles_acquisition_rewards r JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
      WHERE r.member_id=? AND julianday(t.expires_at)>julianday('now')
        AND julianday(t.expires_at)<=julianday('now','+30 days')`).bind(memberId).first<{amount:number}>()
  ])
  const balance=wallet?.balance_minor||0,earned=wallet?.earned_minor||0,expired=wallet?.expired_minor||0,spent=wallet?.spent_minor||0
  return {
    program:'new_members_decimal',program_id:policy.program_id,cohort_started_at:policy.cohort_started_at,
    precision:2,conversion_enabled:false,sync_status:'blocked_decimal_contract',
    total:count?.total||0,page,per_page:perPage,
    wallet:{member_id:memberId,dreamiles:balance/100,dreamiles_exact:formatDreamilesMinor(balance),balance_minor:balance,
      total_earned:earned/100,total_converted:spent/100,total_spent:spent/100,total_expired:expired/100},
    transactions:rows.results.map(r=>({id:r.id,member_id:r.member_id,type:'credit',dreamiles:r.amount_minor/100,
      dreamiles_exact:formatDreamilesMinor(r.amount_minor),amount_minor:r.amount_minor,usd_amount:null,
      status:r.is_expired?'expired':'completed',
      description:`${r.source_kind==='purchase'?'Achat':'Mensualité'} ${r.package_name} — ${formatDreamilesMinor(r.amount_minor)} DreamMiles`,
      source_kind:r.source_kind,source_id:r.source_id,rate_milli:r.rate_milli,eligible_usd_cents:r.eligible_usd_cents,
      created_at:r.recorded_at,paid_at:r.paid_at,expires_at:r.expires_at})),
    expiring_soon:(expiring?.amount||0)/100,credited_this_month:(month?.amount||0)/100
  }
}
// Each WBC coverage creates one due source. Historical rows keep their linked
// LEADER prepaid amount; migration 0133 creates direct BV-based rows for future
// orders. The immutable source key keeps both paths idempotent.
export async function processDueWbcDreamiles(db:D1Database,coverageId?:string,limit=100):Promise<number> {
  const scoped=coverageId ? 'AND s.coverage_id=?' : ''
  const bindings=coverageId ? [coverageId,limit] : [limit]
  const result=await db.prepare(`INSERT INTO dreamiles_acquisition_rewards
    (id,member_id,package_id,source_kind,source_id,program_id,eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at)
    SELECT 'wbc-reward:'||c.source_kind||':'||c.source_id,c.member_id,c.package_id,c.source_kind,c.source_id,
      c.program_id,c.eligible_usd_cents,c.rate_id,c.rate_milli,c.amount_minor,c.paid_at
    FROM dreamiles_acquisition_candidates c
    JOIN wbc_leader_dreamiles_schedule s ON s.id=c.source_id AND s.source_kind=c.source_kind
    WHERE NOT EXISTS(SELECT 1 FROM dreamiles_acquisition_rewards r
      WHERE r.source_kind=c.source_kind AND r.source_id=c.source_id)
      ${scoped}
    ORDER BY julianday(s.due_at),s.id LIMIT ?
    ON CONFLICT(source_kind,source_id) DO NOTHING`).bind(...bindings).run()
  return result.meta.changes || 0
}

export async function assertLegacyDreamilesMember(db:D1Database,memberId:string) {
  if (await newDreamilesMember(db,memberId))
    throw new DreamilesError('DECIMAL_DREAMILES_USE_NOT_ACTIVE',409,'DreamMiles acquis : utilisation par service en cours de préparation, aucune conversion automatique en dollars')
}
export async function scheduleAcquisitionRate(db:D1Database,input:any,adminId:string) {
  const rate=toMinorUnits(input?.dreamiles_per_usd,3)
  if(rate>1000000) throw new DreamilesError('INVALID_RATE',400,'Taux trop élevé')
  const at=typeof input?.effective_at==='string' ? input.effective_at : ''
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)||!Number.isFinite(Date.parse(at))||new Date(at).toISOString()!==at||Date.parse(at)<Date.now())
    throw new DreamilesError('INVALID_EFFECTIVE_DATE',400,'Date UTC présente ou future requise ; aucune modification rétroactive')
  if(typeof input?.reason!=='string'||input.reason.trim().length<5||input.reason.length>500)
    throw new DreamilesError('REASON_REQUIRED',400,'Motif requis')
  const known=await db.prepare('SELECT package_id FROM dreamiles_acquisition_rates WHERE package_id=? LIMIT 1').bind(input.package_id||'').first()
  if(!known)throw new DreamilesError('PACKAGE_NOT_ELIGIBLE',400,'Package hors du programme validé')
  const id=crypto.randomUUID()
  await db.prepare(`INSERT INTO dreamiles_acquisition_rates(id,package_id,rate_milli,effective_at,admin_id,reason)
    VALUES(?,?,?,?,?,?)`).bind(id,input.package_id,rate,at,adminId,input.reason.trim()).run()
  return {id,rate_milli:rate,effective_at:at}
}
