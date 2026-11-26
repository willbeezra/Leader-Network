import { DreamilesError } from './dreamiles.js'
import { newDreamilesMember } from './dreamiles-acquisition.js'

export const SYNEX_DM:Record<string,{eligibleCents:number;multiplierMilli:number;amountMinor:number}>={
  'pkg-production':{eligibleCents:30000,multiplierMilli:1000,amountMinor:30000},
  'pkg-developpement':{eligibleCents:50000,multiplierMilli:1000,amountMinor:50000},
  'pkg-pinacle':{eligibleCents:75000,multiplierMilli:1500,amountMinor:112500},
  'pkg-influence':{eligibleCents:100000,multiplierMilli:2000,amountMinor:200000},
}

export async function creditSynexDreamiles(db:D1Database,orderId:string):Promise<boolean>{
  const order=await db.prepare(`SELECT po.*,p.name package_name,s.launched_at,s.enabled,
      src.package_id AS source_package_id,COALESCE(src.price_usd,src.amount_usd) AS source_price_usd
    FROM package_orders po JOIN packages p ON p.id=po.package_id CROSS JOIN synex_dreamiles_policy s
    LEFT JOIN package_orders src ON src.id=po.upgrade_from_package_id AND src.member_id=po.member_id
    WHERE po.id=? AND s.id=1`).bind(orderId).first<any>()
  const targetRule=order&&SYNEX_DM[order.package_id]
  if (order?.payment_method==='admin_grant') return true
  if(!targetRule||!order.enabled||order.status!=='validated'||!order.activation_done||order.payment_method==='dreamiles'||Date.parse(order.created_at)<Date.parse(order.launched_at))return false
  const isUpgrade=order.product_type==='upgrade'&&!!order.upgrade_from_package_id
  const sourceRule=isUpgrade?SYNEX_DM[order.source_package_id]:null
  if(isUpgrade&&!sourceRule)throw new DreamilesError('SYNEX_DM_UPGRADE_SOURCE_INVALID',409,'Source SYNEX de l’upgrade invalide')
  const eligibleCents=targetRule.eligibleCents-(sourceRule?.eligibleCents||0)
  const amountMinor=targetRule.amountMinor-(sourceRule?.amountMinor||0)
  const expectedPaidCents=isUpgrade
    ? Math.round((Number(order.price_usd)-Number(order.source_price_usd))*100)
    : targetRule.eligibleCents*2
  if(eligibleCents<=0||amountMinor<=0||Math.round(Number(order.amount_usd)*100)!==expectedPaidCents||
      (isUpgrade&&Math.round(Number(order.upgrade_diff_amount)*100)!==expectedPaidCents))
    throw new DreamilesError('SYNEX_DM_PRICE_MISMATCH',409,'Différentiel SYNEX non conforme au barème DreamMiles')
  if(await db.prepare('SELECT order_id FROM synex_dreamiles_awards WHERE order_id=?').bind(orderId).first())return true
  if(await newDreamilesMember(db,order.member_id)){
    if(isUpgrade){
      await db.prepare(`INSERT INTO dreamiles_acquisition_rewards
        (id,member_id,package_id,source_kind,source_id,program_id,eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at)
        SELECT 'purchase:'||po.id,po.member_id,po.package_id,'purchase',po.id,m.program_id,?,r.id,r.rate_milli,?,po.validated_at
        FROM package_orders po JOIN dreamiles_new_members m ON m.member_id=po.member_id AND m.enabled=1
        JOIN dreamiles_acquisition_rates r ON r.package_id=po.package_id
          AND r.id=(SELECT r2.id FROM dreamiles_acquisition_rates r2 WHERE r2.package_id=po.package_id
            AND julianday(r2.effective_at)<=julianday(po.validated_at)
            ORDER BY julianday(r2.effective_at) DESC LIMIT 1)
        WHERE po.id=? AND po.product_type='upgrade' AND po.status='validated' AND po.activation_done=1
        ON CONFLICT(source_kind,source_id) DO NOTHING`).bind(eligibleCents,amountMinor,orderId).run()
    }
    const reward=await db.prepare(`SELECT id FROM dreamiles_acquisition_rewards WHERE source_kind='purchase' AND source_id=?`).bind(orderId).first<any>()
    if(!reward)throw new DreamilesError('SYNEX_DM_DECIMAL_MISSING',503,'Crédit DreamMiles décimal SYNEX à reprendre')
    return true
  }
  const txId=`synex-dm:${orderId}`,dm=amountMinor/100
  await db.batch([
    db.prepare(`INSERT INTO synex_dreamiles_awards(order_id,member_id,package_id,cohort,eligible_usd_cents,multiplier_milli,amount_minor,legacy_transaction_id)
      VALUES(?,?,?,?,?,?,?,?)`).bind(orderId,order.member_id,order.package_id,'legacy',eligibleCents,targetRule.multiplierMilli,amountMinor,txId),
    db.prepare(`INSERT OR IGNORE INTO dreamiles_wallet(id,member_id) VALUES(lower(hex(randomblob(16))),?)`).bind(order.member_id),
    db.prepare(`INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles,usd_amount,description,expires_at,status,idempotency_key)
      VALUES(?,?,'credit',?,?,?,datetime('now','+24 months'),'completed',?)`)
      .bind(txId,order.member_id,dm,eligibleCents/100,`${isUpgrade?'Upgrade':'Achat'} SYNEX ${order.package_name} — différence acquise = ${dm} DM`,txId),
    db.prepare(`UPDATE dreamiles_wallet SET dreamiles=dreamiles+?,total_earned=total_earned+?,updated_at=datetime('now') WHERE member_id=?`).bind(dm,dm,order.member_id),
  ])
  return true
}

export async function reverseSynexDreamiles(db:D1Database,orderId:string,input:any,adminId:string){
  const reference=String(input?.refund_reference||'').trim(),reason=String(input?.reason||'').trim()
  if(reference.length<5||reason.length<5)throw new DreamilesError('REFUND_EVIDENCE_REQUIRED',400,'Référence et motif de remboursement requis')
  const award=await db.prepare(`SELECT * FROM synex_dreamiles_awards WHERE order_id=?`).bind(orderId).first<any>()
  if(!award)throw new DreamilesError('SYNEX_DM_AWARD_NOT_FOUND',404,'Attribution DreamMiles SYNEX introuvable')
  const existing=await db.prepare(`SELECT * FROM synex_dreamiles_reversals WHERE order_id=?`).bind(orderId).first<any>()
  if(existing)return {already_processed:true,reversal:existing}
  if(award.cohort==='legacy'){
    const wallet=await db.prepare(`SELECT dreamiles FROM dreamiles_wallet WHERE member_id=?`).bind(award.member_id).first<any>(),dm=award.amount_minor/100
    if(Number(wallet?.dreamiles||0)<dm){
      await db.batch([
        db.prepare(`INSERT INTO synex_dreamiles_reversals VALUES(?,?,?,'needs_review',?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).bind(orderId,award.member_id,award.amount_minor,reference,reason,adminId),
        db.prepare(`UPDATE synex_dreamiles_awards SET status='needs_review',review_reason=? WHERE order_id=?`).bind('DreamMiles déjà utilisés ou solde insuffisant',orderId),
      ])
      return {already_processed:false,status:'needs_review'}
    }
    const txId=`synex-dm-refund:${orderId}`
    await db.batch([
      db.prepare(`INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles,usd_amount,description,status,idempotency_key)
        VALUES(?,?,'debit',?,0,?,'completed',?)`).bind(txId,award.member_id,dm,`Contrepassation remboursement SYNEX — ${reason}`,txId),
      db.prepare(`UPDATE dreamiles_wallet SET dreamiles=dreamiles-?,updated_at=datetime('now') WHERE member_id=?`).bind(dm,award.member_id),
      db.prepare(`INSERT INTO synex_dreamiles_reversals VALUES(?,?,?,'completed',?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).bind(orderId,award.member_id,award.amount_minor,reference,reason,adminId),
      db.prepare(`UPDATE synex_dreamiles_awards SET status='reversed',reversed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE order_id=?`).bind(orderId),
    ])
    return {already_processed:false,status:'completed'}
  }
  const reward=await db.prepare(`SELECT r.id,r.amount_minor,t.expires_at,
    r.amount_minor-COALESCE((SELECT SUM(a.amount_minor) FROM dreamiles_acquisition_spend_allocations a WHERE a.reward_id=r.id),0) AS unspent
    FROM dreamiles_acquisition_rewards r JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id WHERE r.id=?`).bind(award.reward_id).first<any>()
  const fullyAvailable=reward&&Number(reward.unspent)===Number(award.amount_minor)&&Date.parse(reward.expires_at)>Date.now()
  if(!fullyAvailable){
    await db.batch([
      db.prepare(`INSERT INTO synex_dreamiles_reversals VALUES(?,?,?,'needs_review',?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).bind(orderId,award.member_id,award.amount_minor,reference,reason,adminId),
      db.prepare(`UPDATE synex_dreamiles_awards SET status='needs_review',review_reason=? WHERE order_id=?`).bind('Crédit expiré, partiellement utilisé ou indisponible',orderId),
    ])
    return {already_processed:false,status:'needs_review'}
  }
  await db.batch([
    db.prepare(`INSERT INTO synex_dreamiles_reversals VALUES(?,?,?,'completed',?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).bind(orderId,award.member_id,award.amount_minor,reference,reason,adminId),
    db.prepare(`INSERT INTO synex_dreamiles_reversal_allocations(order_id,reward_id,amount_minor) VALUES(?,?,?)`).bind(orderId,reward.id,award.amount_minor),
    db.prepare(`UPDATE synex_dreamiles_awards SET status='reversed',reversed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE order_id=?`).bind(orderId),
  ])
  return {already_processed:false,status:'completed'}
}
