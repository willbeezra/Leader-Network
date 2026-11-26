import { DreamilesError } from './dreamiles.js'
import { activateAndReward, recalculateMemberStatus } from './mlm.js'
import { isGovernedPackageCategory } from './package-upgrade.js'

const usdToCents = (value: unknown): number => {
  const amount=Number(value)
  const cents=Math.round(amount*100)
  if(!Number.isSafeInteger(cents)||cents<=0||Math.abs(amount*100-cents)>0.00001) throw new DreamilesError('INVALID_USD_PRICE',409,'Prix USD de référence invalide')
  return cents
}
export const outgoingDreamilesMinor = (usd:unknown,rateMilli:number):number => {
  const minor=Number((BigInt(usdToCents(usd))*BigInt(rateMilli)+500n)/1000n)
  if(!Number.isSafeInteger(minor)||minor<=0) throw new DreamilesError('INVALID_DM_COST',409,'Coût DreamMiles calculé invalide')
  return minor
}
const exact = (minor:number) => `${Math.floor(minor/100)}.${String(minor%100).padStart(2,'0')}`

export async function adminDreamilesStore(db:D1Database) {
  const [config,offers,packages,license,purchases]=await Promise.all([
    db.prepare('SELECT * FROM dreamiles_store_config WHERE id=1').first<any>(),
    db.prepare('SELECT * FROM dreamiles_store_offers ORDER BY target_type,title').all<any>(),
    db.prepare(`SELECT id,name,price_usd,price_eur,currency,is_active,deleted_at
      FROM packages WHERE is_active=1 AND deleted_at IS NULL AND price_usd>0
        AND COALESCE(slug,'')!='licence'
      ORDER BY display_order,price_usd`).all<any>(),
    db.prepare(`SELECT value FROM compensation_config WHERE key='license_price'`).first<any>(),
    db.prepare(`SELECT p.*,m.unique_id,m.first_name,m.last_name FROM dreamiles_store_purchases p
      JOIN members m ON m.id=p.member_id ORDER BY p.created_at DESC LIMIT 50`).all<any>(),
  ])
  const defaultRateMilli=Number(config?.dm_per_usd_milli||10000)
  const decorate=(offer:any,referencePrice:unknown)=>{const rateMilli=Number(offer?.rate_milli||defaultRateMilli),cost=outgoingDreamilesMinor(referencePrice,rateMilli);return offer?{...offer,rate_per_usd:rateMilli/1000,cost_minor:cost,cost:cost/100,cost_exact:exact(cost)}:null}
  const byTarget=new Map(offers.results.map(o=>[`${o.target_type}:${o.target_id}`,o]))
  const items=[...packages.results.map(p=>{const referencePrice=Number(p.price_usd);return {target_type:'package',target_id:p.id,title:p.name,
    reference_price:referencePrice,currency:'USD',available:true,default_rate_per_usd:defaultRateMilli/1000,
    offer:decorate(byTarget.get(`package:${p.id}`)||null,referencePrice)}}),
    {target_type:'license',target_id:'finstrategia',title:'Licence Finstrategia',reference_price:Number(license?.value||97),currency:'USD',available:true,default_rate_per_usd:defaultRateMilli/1000,
      offer:decorate(byTarget.get('license:finstrategia')||null,Number(license?.value||97))}]
  const itemByTarget=new Map(items.map(item=>[`${item.target_type}:${item.target_id}`,item]))
  return {default_rate_per_usd:defaultRateMilli/1000,items,
    enabled_offers:offers.results.map(o=>itemByTarget.get(`${o.target_type}:${o.target_id}`)?.offer||o),
    purchases:purchases.results.map(p=>({...p,cost:p.cost_minor/100,cost_exact:exact(p.cost_minor)}))}
}

export async function saveDreamilesStore(db:D1Database,input:any,adminId:string) {
  if(!Array.isArray(input?.offers)||input.offers.length>500) throw new DreamilesError('INVALID_OFFERS',400,'Liste des offres requise')
  const [packages,license]=await Promise.all([
    db.prepare(`SELECT id,name,price_usd,is_active,deleted_at FROM packages
      WHERE deleted_at IS NULL AND COALESCE(slug,'')!='licence'`).all<any>(),
    db.prepare(`SELECT value FROM compensation_config WHERE key='license_price'`).first<any>(),
  ])
  const references=new Map<string,any>(packages.results.map(p=>[`package:${p.id}`,{price:Number(p.price_usd),available:!!p.is_active}]))
  references.set('license:finstrategia',{price:Number(license?.value||97),available:true})
  const seen=new Set<string>(),statements:D1PreparedStatement[]=[]
  for(const raw of input.offers){
    const targetType=raw?.target_type,targetId=String(raw?.target_id||''),title=String(raw?.title||'').trim()
    if(!['package','license'].includes(targetType)||!targetId||title.length<2||title.length>200) throw new DreamilesError('INVALID_OFFER',400,'Offre DreamMiles invalide')
    const key=`${targetType}:${targetId}`
    if(seen.has(key)) throw new DreamilesError('DUPLICATE_OFFER',400,'Produit DreamMiles dupliqué')
    seen.add(key)
    const reference=references.get(key),enabled=raw.enabled?1:0,id=`dm-offer:${targetType}:${targetId}`
    if(!reference) throw new DreamilesError('INVALID_OFFER',400,'Produit DreamMiles introuvable')
    if(!reference.available||reference.price<=0) throw new DreamilesError('OFFER_NOT_AVAILABLE',409,'Produit non visible ou sans prix USD')
    const rateText=String(raw?.rate_per_usd)
    if(!/^\d+(?:\.\d{1,3})?$/.test(rateText)) throw new DreamilesError('INVALID_DM_RATE',400,'Taux DM/USD positif requis pour chaque produit')
    const rateMilli=Math.round(Number(rateText)*1000)
    if(!Number.isSafeInteger(rateMilli)||rateMilli<1||rateMilli>1_000_000_000) throw new DreamilesError('INVALID_DM_RATE',400,'Taux DM/USD produit invalide')
    const cost=outgoingDreamilesMinor(reference.price,rateMilli)
    statements.push(db.prepare(`INSERT INTO dreamiles_store_offers
      (id,target_type,target_id,title,cost_minor,enabled,updated_by,rate_milli)
      VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(target_type,target_id) DO UPDATE SET title=excluded.title,cost_minor=excluded.cost_minor,
        enabled=excluded.enabled,rate_milli=excluded.rate_milli,updated_by=excluded.updated_by,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
      .bind(id,targetType,targetId,title,cost,enabled,adminId,rateMilli))
  }
  await db.batch(statements)
  return adminDreamilesStore(db)
}

export async function memberDreamilesStore(db:D1Database,memberId:string) {
  const [wallet,offers,purchases]=await Promise.all([
    db.prepare(`SELECT balance_minor,earned_minor,expired_minor,spent_minor
      FROM dreamiles_acquisition_available_wallets WHERE member_id=?`).bind(memberId).first<any>(),
    db.prepare(`SELECT o.*,
        CASE WHEN o.target_type='package' THEN p.price_usd ELSE CAST(v.value AS REAL) END AS reference_price,
        'USD' AS currency,
        CAST((CAST(ROUND((CASE WHEN o.target_type='package' THEN p.price_usd ELSE CAST(v.value AS REAL) END)*100) AS INTEGER)*o.rate_milli+500)/1000 AS INTEGER) AS checkout_cost_minor
      FROM dreamiles_store_offers o
      LEFT JOIN packages p ON o.target_type='package' AND p.id=o.target_id
      LEFT JOIN compensation_config v ON o.target_type='license' AND v.key='license_price'
      WHERE o.enabled=1 AND (o.target_type='license' OR (p.is_active=1 AND p.deleted_at IS NULL AND p.price_usd>0))
      ORDER BY o.target_type,o.title`).all<any>(),
    db.prepare(`SELECT id,offer_id,target_type,target_id,title,cost_minor,status,package_order_id,license_id,created_at,fulfilled_at
      FROM dreamiles_store_purchases WHERE member_id=? ORDER BY created_at DESC LIMIT 25`).bind(memberId).all<any>(),
  ])
  return {wallet:{balance_minor:wallet?.balance_minor||0,balance:(wallet?.balance_minor||0)/100,
      earned:(wallet?.earned_minor||0)/100,spent:(wallet?.spent_minor||0)/100,expired:(wallet?.expired_minor||0)/100},
    offers:offers.results.map(o=>({...o,rate_per_usd:o.rate_milli/1000,cost_minor:o.checkout_cost_minor,cost:o.checkout_cost_minor/100,cost_exact:exact(o.checkout_cost_minor)})),
    purchases:purchases.results.map(p=>({...p,cost:p.cost_minor/100,cost_exact:exact(p.cost_minor)}))}
}

export async function retryDreamilesStorePurchase(db:D1Database,purchaseId:string,env?:any) {
  const purchase=await db.prepare(`SELECT * FROM dreamiles_store_purchases WHERE id=?`).bind(purchaseId).first<any>()
  if(!purchase) throw new DreamilesError('PURCHASE_NOT_FOUND',404,'Achat DreamMiles introuvable')
  if(purchase.status==='fulfilled') return {already_fulfilled:true,purchase}
  if(purchase.target_type!=='package'||!purchase.package_order_id) throw new DreamilesError('PURCHASE_NOT_RETRYABLE',409,'Achat non retraitable automatiquement')
  try{
    await activateAndReward(db,purchase.package_order_id,'dreamiles-store-retry',env)
    await db.prepare(`UPDATE dreamiles_store_purchases SET status='fulfilled',error_message=NULL,
      fulfilled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).bind(purchaseId).run()
  }catch(error:any){
    await db.prepare(`UPDATE dreamiles_store_purchases SET status='needs_review',error_message=? WHERE id=?`)
      .bind(String(error?.message||error).slice(0,500),purchaseId).run()
    throw new DreamilesError('FULFILLMENT_REVIEW',503,'Activation toujours à vérifier')
  }
  return {already_fulfilled:false,purchase:await db.prepare(`SELECT * FROM dreamiles_store_purchases WHERE id=?`).bind(purchaseId).first<any>()}
}

export async function purchaseWithDreamiles(db:D1Database,memberId:string,input:any,env?:any) {
  const offerId=String(input?.offer_id||''),key=String(input?.idempotency_key||'')
  if(!offerId||!/^[A-Za-z0-9:_-]{8,120}$/.test(key)) throw new DreamilesError('INVALID_PURCHASE',400,'Offre et clé idempotente requises')
  const previous=await db.prepare(`SELECT * FROM dreamiles_store_purchases WHERE member_id=? AND idempotency_key=?`).bind(memberId,key).first<any>()
  if(previous){
    if(previous.offer_id!==offerId) throw new DreamilesError('IDEMPOTENCY_CONFLICT',409,'Cette clé correspond à un autre achat')
    return {already_processed:true,purchase:previous}
  }
  const offer=await db.prepare(`SELECT o.*,
      CASE WHEN o.target_type='package' THEN p.price_usd ELSE CAST(v.value AS REAL) END AS reference_price,
      CAST((CAST(ROUND((CASE WHEN o.target_type='package' THEN p.price_usd ELSE CAST(v.value AS REAL) END)*100) AS INTEGER)*o.rate_milli+500)/1000 AS INTEGER) AS checkout_cost_minor
    FROM dreamiles_store_offers o
    LEFT JOIN packages p ON o.target_type='package' AND p.id=o.target_id
    LEFT JOIN compensation_config v ON o.target_type='license' AND v.key='license_price'
    WHERE o.id=? AND o.enabled=1
      AND (o.target_type='license' OR (p.is_active=1 AND p.deleted_at IS NULL AND p.price_usd>0))`).bind(offerId).first<any>()
  if(!offer||!Number.isSafeInteger(offer.checkout_cost_minor)||offer.checkout_cost_minor<=0) throw new DreamilesError('OFFER_NOT_AVAILABLE',404,'Offre DreamMiles indisponible')
  const checkoutCost=Number(offer.checkout_cost_minor)
  const balance=await db.prepare(`SELECT balance_minor FROM dreamiles_acquisition_available_wallets WHERE member_id=?`).bind(memberId).first<any>()
  if((balance?.balance_minor||0)<checkoutCost) throw new DreamilesError('INSUFFICIENT_DREAMILES',400,'Solde DreamMiles insuffisant')
  const purchaseId=crypto.randomUUID(),spendId=`dm-store-spend:${purchaseId}`
  if(offer.target_type==='package'){
    const pkg=await db.prepare(`SELECT * FROM packages WHERE id=? AND is_active=1 AND deleted_at IS NULL`).bind(offer.target_id).first<any>()
    if(!pkg) throw new DreamilesError('PACKAGE_NOT_AVAILABLE',404,'Package indisponible')
    if(isGovernedPackageCategory(pkg.category_id)){
      const active=await db.prepare(`SELECT DISTINCT p.category_id FROM package_orders po
        JOIN packages p ON p.id=po.package_id WHERE po.member_id=? AND po.status='validated'
        AND po.activation_done=1 AND p.category_id IN ('cat-synex','cat-will-be-coaching','cat-leader')`)
        .bind(memberId).all<any>()
      const categories=active.results.map(r=>r.category_id)
      if(categories.some(c=>c!==pkg.category_id)) throw new DreamilesError('NEW_ACCOUNT_REQUIRED',409,'Cette catégorie nécessite un nouveau compte indépendant')
      if(categories.includes(pkg.category_id)) throw new DreamilesError('UPGRADE_REQUIRED',409,'Utilisez la fonction Upgrade pour monter dans cette catégorie')
    }
    const owned=await db.prepare(`SELECT po.id FROM package_orders po JOIN packages p ON p.id=po.package_id
      WHERE po.member_id=? AND po.status IN ('validated','active') AND p.category_id=?
        AND p.bv_value>=? LIMIT 1`).bind(memberId,pkg.category_id,Number(pkg.bv_value||0)).first<any>()
    if(owned) throw new DreamilesError('PACKAGE_ALREADY_OWNED',409,'Vous possédez déjà ce niveau ou un niveau supérieur')
    const packageOrderId=crypto.randomUUID()
    const isEur=(pkg.currency||'USD')==='EUR'
    try { await db.batch([
      db.prepare(`INSERT INTO package_orders
        (id,member_id,package_id,price_usd,amount_usd,amount_eur,currency,bv_value,status,payment_method,
         product_type,admin_fee_amount,validated_at,validated_by,activation_done)
        VALUES(?,?,?,?,?,?,?,?,?,'dreamiles','package',0,datetime('now'),'dreamiles-store',0)`)
        .bind(packageOrderId,memberId,pkg.id,Number(pkg.price_usd||0),isEur?0:Number(pkg.price_usd||0),
          isEur?Number(pkg.price_eur||0):null,pkg.currency||'USD',Number(pkg.bv_value||0),'validated'),
      db.prepare(`INSERT INTO dreamiles_store_purchases
        (id,member_id,offer_id,target_type,target_id,title,cost_minor,idempotency_key,package_order_id)
        VALUES(?,?,?,?,?,?,?,?,?)`).bind(purchaseId,memberId,offer.id,'package',pkg.id,offer.title,checkoutCost,key,packageOrderId),
      db.prepare(`INSERT INTO dreamiles_acquisition_spends(id,purchase_id,member_id,amount_minor,description)
        VALUES(?,?,?,?,?)`).bind(spendId,purchaseId,memberId,checkoutCost,`Achat ${offer.title} en DreamMiles`),
    ]) } catch(error) {
      const raced=await db.prepare(`SELECT * FROM dreamiles_store_purchases WHERE member_id=? AND idempotency_key=?`).bind(memberId,key).first<any>()
      if(raced&&raced.offer_id===offerId) return {already_processed:true,purchase:raced}
      throw error
    }
    try{
      await activateAndReward(db,packageOrderId,'dreamiles-store',env)
      await db.prepare(`UPDATE dreamiles_store_purchases SET status='fulfilled',fulfilled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).bind(purchaseId).run()
    }catch(error:any){
      await db.prepare(`UPDATE dreamiles_store_purchases SET status='needs_review',error_message=? WHERE id=?`).bind(String(error?.message||error).slice(0,500),purchaseId).run()
      throw new DreamilesError('FULFILLMENT_REVIEW',503,'Paiement enregistré ; activation à vérifier par l’équipe')
    }
  }else{
    const cfgRows=await db.prepare(`SELECT key,value FROM compensation_config WHERE key IN ('license_price','license_renewal_days','license_renew_early_days')`).all<any>()
    const cfg=Object.fromEntries(cfgRows.results.map(r=>[r.key,r.value])),renewalDays=parseInt(cfg.license_renewal_days||'365',10),early=parseInt(cfg.license_renew_early_days||'30',10)
    const member=await db.prepare(`SELECT license_active,license_expires_at FROM members WHERE id=?`).bind(memberId).first<any>()
    const now=new Date(),current=member?.license_expires_at?new Date(member.license_expires_at):null
    if(member?.license_active&&current&&Math.ceil((current.getTime()-now.getTime())/86400000)>early) throw new DreamilesError('LICENSE_NOT_RENEWABLE',409,'Licence encore active hors période de renouvellement')
    const base=current&&current>now?current:now,expiry=new Date(base);expiry.setUTCDate(expiry.getUTCDate()+renewalDays)
    const licenseId=crypto.randomUUID(),price=Number(cfg.license_price||97)
    try { await db.batch([
      db.prepare(`INSERT INTO finstrategia_licenses
        (id,member_id,price_usd,status,payment_method,validated_by,validated_at,starts_at,expires_at,admin_fee_amount)
        VALUES(?,?,?,'active','dreamiles','dreamiles-store',datetime('now'),datetime('now'),?,0)`)
        .bind(licenseId,memberId,price,expiry.toISOString()),
      db.prepare(`INSERT INTO dreamiles_store_purchases
        (id,member_id,offer_id,target_type,target_id,title,cost_minor,idempotency_key,license_id)
        VALUES(?,?,?,?,?,?,?,?,?)`).bind(purchaseId,memberId,offer.id,'license','finstrategia',offer.title,checkoutCost,key,licenseId),
      db.prepare(`INSERT INTO dreamiles_acquisition_spends(id,purchase_id,member_id,amount_minor,description)
        VALUES(?,?,?,?,?)`).bind(spendId,purchaseId,memberId,checkoutCost,`Achat ${offer.title} en DreamMiles`),
      db.prepare(`UPDATE members SET license_active=1,license_expires_at=?,updated_at=datetime('now') WHERE id=?`).bind(expiry.toISOString(),memberId),
      db.prepare(`UPDATE dreamiles_store_purchases SET status='fulfilled',fulfilled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?`).bind(purchaseId),
    ]) } catch(error) {
      const raced=await db.prepare(`SELECT * FROM dreamiles_store_purchases WHERE member_id=? AND idempotency_key=?`).bind(memberId,key).first<any>()
      if(raced&&raced.offer_id===offerId) return {already_processed:true,purchase:raced}
      throw error
    }
    await recalculateMemberStatus(db,memberId)
  }
  const purchase=await db.prepare(`SELECT * FROM dreamiles_store_purchases WHERE id=?`).bind(purchaseId).first<any>()
  const after=await db.prepare(`SELECT balance_minor FROM dreamiles_acquisition_available_wallets WHERE member_id=?`).bind(memberId).first<any>()
  return {already_processed:false,purchase,new_balance:(after?.balance_minor||0)/100}
}
