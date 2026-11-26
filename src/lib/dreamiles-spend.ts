import { DreamilesError } from './dreamiles.js'

// Authority protocol: no fetch(), no USD credit, no automatic activation.
export type DreamilesSource = 'leader' | 'luxia'
type SpendContext = { period: string; cutover: string; memberId: string; email: string; source: DreamilesSource }
type Authorization = {
  id: string; period_id: string; member_id: string; source: DreamilesSource;
  idempotency_key: string; source_event_id: string; occurred_at: string; payload_hash: string;
  amount: number; status: 'authorized'|'confirmed'|'cancelled'|'expired'|'rejected';
  expires_at: number; refunded_amount: number; description: string
}
const reject = (code:string,message:string,status:400|401|404|409|503=400):never => { throw new DreamilesError(code,status,message) }
function reference(value: unknown, name:string):string {
  if (typeof value!=='string' || !value || value!==value.trim() || value.length>180 || /[\u0000-\u001f\u007f]/.test(value))
    return reject(`INVALID_${name.toUpperCase()}`,`${name} doit être une référence stable non vide`)
  return value
}
function amount(value: unknown):number {
  if (typeof value!=='number' || !Number.isSafeInteger(value) || value<=0) return reject('INVALID_AMOUNT','Dreamiles entiers positifs requis')
  return value
}
function eventTime(value: unknown,cutover:string):string {
  if (typeof value!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) || !Number.isFinite(Date.parse(value)))
    return reject('INVALID_OCCURRED_AT','Date UTC de l’événement métier requise')
  const time=Date.parse(value)
  if (new Date(time).toISOString().slice(0,19)!==value.slice(0,19))
    return reject('INVALID_OCCURRED_AT','Date métier invalide')
  if (time<Date.parse(cutover)) return reject('STALE_EVENT','Événement antérieur à la bascule',409)
  if (time>Date.now()+30000) return reject('FUTURE_EVENT','Événement daté dans le futur',409)
  return new Date(time).toISOString()
}
async function payloadHash(parts:unknown[]):Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(parts)))))
    .map(b=>b.toString(16).padStart(2,'0')).join('')
}
async function context(db:D1Database, input:any,source:DreamilesSource):Promise<SpendContext> {
  if (!input || typeof input!=='object' || Array.isArray(input)) return reject('INVALID_BODY','Objet JSON requis')
  if (!input.period_id) return reject('PERIOD_REQUIRED','Période obligatoire')
  const period=reference(input.period_id,'period_id')
  if (input.source!==source) return reject('INVALID_SOURCE','Source non autorisée',401)
  const runtime=await db.prepare('SELECT period_id,cutover_at FROM dreamiles_authority_runtime').first<{period_id:string;cutover_at:string}>()
  if (!runtime) return reject('DREAMILES_AUTHORITY_DISABLED','Autorité Dreamiles non activée',503)
  if (period!==runtime.period_id) return reject('STALE_PERIOD','Période incorrecte',409)
  const email=typeof input.email==='string' ? input.email.trim().toLowerCase() : ''
  if (email.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reject('INVALID_EMAIL','Email invalide')
  const rows=await db.prepare('SELECT id FROM members WHERE LOWER(TRIM(email))=? LIMIT 2').bind(email).all<{id:string}>()
  if (rows.results.length===0) return reject('MEMBER_NOT_FOUND','Compte LEADER à rapprocher avant utilisation',404)
  if (rows.results.length!==1) return reject('AMBIGUOUS_MEMBER','Rapprochement du compte requis',409)
  const wallet=await db.prepare('SELECT member_id FROM dreamiles_wallet WHERE member_id=?').bind(rows.results[0].id).first()
  if (!wallet) return reject('WALLET_NOT_FOUND','Wallet à initialiser par le parcours de crédit validé',409)
  return {period,cutover:runtime.cutover_at,memberId:rows.results[0].id,email,source}
}
async function balances(db:D1Database,ctx:SpendContext) {
  const b=await db.prepare(`SELECT ledger_balance,available_balance FROM dreamiles_authority_balances
    WHERE member_id=? AND period_id=?`).bind(ctx.memberId,ctx.period).first<{ledger_balance:number;available_balance:number}>()
  if (!b || b.available_balance<0) return reject('INVALID_BALANCE','Rapprochement du solde requis',503)
  return {remaining_balance:b.available_balance,ledger_balance:b.ledger_balance}
}
async function existingByKey(db:D1Database,ctx:SpendContext,key:string) {
  return db.prepare('SELECT * FROM dreamiles_spend_authorizations WHERE period_id=? AND source=? AND idempotency_key=?')
    .bind(ctx.period,ctx.source,key).first<Authorization>()
}
async function byId(db:D1Database,ctx:SpendContext,id:string) {
  return db.prepare(`SELECT * FROM dreamiles_spend_authorizations WHERE id=? AND period_id=? AND source=? AND member_id=?`)
    .bind(id,ctx.period,ctx.source,ctx.memberId).first<Authorization>()
}
async function statusAtDatabaseTime(db:D1Database,a:Authorization):Promise<Authorization['status']> {
  const now=await db.prepare('SELECT unixepoch() AS now').first<{now:number}>()
  return a.status==='authorized' && a.expires_at<=(now?.now ?? Infinity) ? 'expired' : a.status
}
function iso(seconds:number) { return new Date(seconds*1000).toISOString() }
async function authorizationResponse(db:D1Database,ctx:SpendContext,a:Authorization,replayed:boolean) {
  const status=await statusAtDatabaseTime(db,a)
  const current=await balances(db,ctx)
  return {authorized:status==='authorized' || status==='confirmed',status,authorization_id:a.id,
    expires_at:iso(a.expires_at),already_processed:replayed,period_id:ctx.period,
    ...(status==='rejected' ? {reason:'INSUFFICIENT_BALANCE',available:current.remaining_balance,required:a.amount} : {}),
    ...(['expired','cancelled'].includes(status) ? {reason:status.toUpperCase()} : {}),
    ...current}
}

export async function authorizeSpend(db:D1Database,input:any,source:DreamilesSource='luxia') {
  const ctx=await context(db,input,source)
  const key=reference(input.idempotency_key,'idempotency_key'),event=reference(input.source_event_id,'source_event_id')
  const requested=amount(input.dreamiles),occurred=eventTime(input.occurred_at,ctx.cutover)
  const description=typeof input.description==='string' ? input.description.slice(0,1000) : 'Dépense Dreamiles'
  const hash=await payloadHash([ctx.period,ctx.source,ctx.memberId,event,occurred,requested])
  const check=(a:Authorization) => {
    if (a.payload_hash!==hash || a.member_id!==ctx.memberId) reject('IDEMPOTENCY_CONFLICT','Référence utilisée pour une autre dépense',409)
    return a
  }
  const old=await existingByKey(db,ctx,key)
  if (old) return authorizationResponse(db,ctx,check(old),true)
  const id=`dma_${crypto.randomUUID()}`
  try {
    // Availability is checked in this one SQLite statement, NOT by the earlier
    // HTTP read. Rejections are also durable so a retry cannot turn into a spend.
    await db.prepare(`INSERT INTO dreamiles_spend_authorizations
      (id,period_id,source,member_id,idempotency_key,source_event_id,occurred_at,payload_hash,amount,description,status)
      SELECT ?,?,?,?,?,?,?,?,?,?,CASE WHEN available_balance>=? THEN 'authorized' ELSE 'rejected' END
      FROM dreamiles_authority_balances WHERE member_id=? AND period_id=?`)
      .bind(id,ctx.period,source,ctx.memberId,key,event,occurred,hash,requested,description,requested,ctx.memberId,ctx.period).run()
  } catch(error) {
    const raced=await existingByKey(db,ctx,key)
    if (raced) return authorizationResponse(db,ctx,check(raced),true)
    const sameEvent=await db.prepare('SELECT id FROM dreamiles_spend_authorizations WHERE period_id=? AND source=? AND source_event_id=?')
      .bind(ctx.period,source,event).first()
    if (sameEvent) return reject('SOURCE_EVENT_CONFLICT','Cet événement possède déjà une référence de dépense',409)
    throw error
  }
  const a=await byId(db,ctx,id)
  if (!a) return reject('AUTHORIZATION_NOT_CREATED','Autorisation non confirmée',503)
  return authorizationResponse(db,ctx,a,false)
}

async function capture(db:D1Database,a:Authorization) {
  return db.prepare("SELECT id,sequence FROM dreamiles_authority_postings WHERE authorization_id=? AND kind='spend' AND applied=1")
    .bind(a.id).first<{id:string;sequence:number}>()
}
export async function confirmSpend(db:D1Database,input:any,source:DreamilesSource='luxia') {
  const ctx=await context(db,input,source),id=reference(input.authorization_id,'authorization_id')
  let a=await byId(db,ctx,id)
  if (!a) return reject('AUTHORIZATION_NOT_FOUND','Autorisation inconnue',404)
  const old=await capture(db,a)
  if (old) return {confirmed:true,already_confirmed:true,authorization_id:id,transaction_id:old.id,
    ledger_sequence:old.sequence,period_id:ctx.period,...await balances(db,ctx)}
  let status=await statusAtDatabaseTime(db,a)
  if (status!=='authorized') return {confirmed:false,reason:status.toUpperCase(),authorization_id:id,period_id:ctx.period}
  const tx=`dmv2_${crypto.randomUUID()}`
  // Insertion triggers journal + balance + capture state atomically. Expiry is
  // checked again in the statement and trigger, closing the read/write race.
  await db.prepare(`INSERT INTO dreamiles_authority_postings
    (id,period_id,source,member_id,kind,authorization_id,idempotency_key,source_event_id,occurred_at,payload_hash,delta,description)
    SELECT ?,period_id,source,member_id,'spend',id,id,source_event_id,occurred_at,payload_hash,-amount,description
    FROM dreamiles_spend_authorizations WHERE id=? AND status='authorized' AND expires_at>unixepoch()`)
    .bind(tx,id).run()
  a=(await byId(db,ctx,id))!
  const posting=await capture(db,a)
  if (posting) return {confirmed:true,already_confirmed:posting.id!==tx,authorization_id:id,
    transaction_id:posting.id,ledger_sequence:posting.sequence,period_id:ctx.period,...await balances(db,ctx)}
  status=await statusAtDatabaseTime(db,a)
  return {confirmed:false,reason:status.toUpperCase(),authorization_id:id,period_id:ctx.period}
}
export async function cancelSpend(db:D1Database,input:any,source:DreamilesSource='luxia') {
  const ctx=await context(db,input,source),id=reference(input.authorization_id,'authorization_id')
  let a=await byId(db,ctx,id)
  if (!a) return reject('AUTHORIZATION_NOT_FOUND','Autorisation inconnue',404)
  await db.prepare(`UPDATE dreamiles_spend_authorizations
    SET status=CASE WHEN expires_at<=unixepoch() THEN 'expired' ELSE 'cancelled' END,cancelled_at=unixepoch()
    WHERE id=? AND status='authorized'`).bind(id).run()
  a=(await byId(db,ctx,id))!
  const status=await statusAtDatabaseTime(db,a)
  return {cancelled:status==='cancelled' || status==='expired',already_expired:status==='expired',status,
    ...(status==='confirmed' ? {reason:'ALREADY_CONFIRMED'} : {}),
    ...(status==='rejected' ? {reason:'ALREADY_REJECTED'} : {}),authorization_id:id,period_id:ctx.period,...await balances(db,ctx)}
}
export async function getSpendStatus(db:D1Database,input:any,source:DreamilesSource='luxia') {
  const ctx=await context(db,input,source)
  // Key lookup is essential if the authorization response itself was lost.
  if (!!input.authorization_id===!!input.idempotency_key) return reject('INVALID_LOOKUP','Fournir authorization_id OU idempotency_key')
  const a=input.authorization_id ? await byId(db,ctx,reference(input.authorization_id,'authorization_id')) :
    await existingByKey(db,ctx,reference(input.idempotency_key,'idempotency_key'))
  if (!a || a.member_id!==ctx.memberId) return {status:'unknown',period_id:ctx.period}
  const posting=await capture(db,a)
  return {status:await statusAtDatabaseTime(db,a),authorization_id:a.id,expires_at:iso(a.expires_at),amount:a.amount,
    refunded_amount:a.refunded_amount,remaining_refundable:a.status==='confirmed' ? a.amount-a.refunded_amount : 0,
    period_id:ctx.period,...(posting ? {transaction_id:posting.id,ledger_sequence:posting.sequence} : {}),...await balances(db,ctx)}
}

export async function refundSpend(db:D1Database,input:any,source:DreamilesSource='luxia') {
  const ctx=await context(db,input,source),id=reference(input.authorization_id,'authorization_id')
  const key=reference(input.idempotency_key,'idempotency_key'),event=reference(input.source_event_id,'source_event_id')
  const requested=amount(input.dreamiles),occurred=eventTime(input.occurred_at,ctx.cutover)
  const hash=await payloadHash([ctx.period,source,ctx.memberId,id,event,occurred,requested])
  const find=()=>db.prepare(`SELECT * FROM dreamiles_authority_postings WHERE period_id=? AND source=? AND kind='refund' AND idempotency_key=?`)
    .bind(ctx.period,source,key).first<any>()
  const response=async(p:any,replayed:boolean)=>{
    if (p.payload_hash!==hash || p.member_id!==ctx.memberId) return reject('IDEMPOTENCY_CONFLICT','Référence utilisée pour un autre remboursement',409)
    const current=await byId(db,ctx,id)
    return {refunded:true,already_refunded:replayed,authorization_id:id,transaction_id:p.id,ledger_sequence:p.sequence,
      amount:requested,remaining_refundable:current!.amount-current!.refunded_amount,period_id:ctx.period,...await balances(db,ctx)}
  }
  const old=await find();if(old) return response(old,true)
  const a=await byId(db,ctx,id)
  if (!a) return reject('AUTHORIZATION_NOT_FOUND','Autorisation inconnue',404)
  if (a.status!=='confirmed') return {refunded:false,reason:'NOT_CONFIRMED',authorization_id:id,period_id:ctx.period}
  const tx=`dmv2_${crypto.randomUUID()}`
  try {
    await db.prepare(`INSERT INTO dreamiles_authority_postings
      (id,period_id,source,member_id,kind,authorization_id,idempotency_key,source_event_id,occurred_at,payload_hash,delta,description)
      SELECT ?,period_id,source,member_id,'refund',id,?,?,?,?,?,?
      FROM dreamiles_spend_authorizations WHERE id=? AND status='confirmed' AND amount-refunded_amount>=?`)
      .bind(tx,key,event,occurred,hash,requested,typeof input.description==='string' ? input.description.slice(0,1000) : 'Remboursement Dreamiles',id,requested).run()
  } catch(error) {
    const raced=await find();if(raced) return response(raced,true)
    const sameEvent=await db.prepare("SELECT id FROM dreamiles_authority_postings WHERE period_id=? AND source=? AND kind='refund' AND source_event_id=?")
      .bind(ctx.period,source,event).first()
    if (sameEvent) return reject('SOURCE_EVENT_CONFLICT','Événement de remboursement déjà utilisé',409)
    throw error
  }
  const p=await find();if(p) return response(p,p.id!==tx)
  const latest=(await byId(db,ctx,id))!
  return {refunded:false,reason:'EXCEEDS_REMAINING',remaining_refundable:latest.amount-latest.refunded_amount,
    authorization_id:id,period_id:ctx.period}
}
