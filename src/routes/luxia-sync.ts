import type { Context } from 'hono'
import type { Bindings } from '../types/index.js'
import { assertDreamilesLegacy, DreamilesError } from '../lib/dreamiles.js'

// Both historical URLs use this handler. The /members URL still also requires
// its existing member JWT; only /api/sync/dreamiles is the server webhook.
export async function handleLuxiaSync(c: Context<{ Bindings: Bindings }>) {
  let body: any
  try { body = await c.req.json() } catch { return c.json({success:false,code:'INVALID_BODY'},400) }
  const expected = c.env.LEADER_NETWORK_SECRET
  const header = c.req.header('x-leader-network-secret')
  const supplied = header || body?.secret
  if (!expected || !supplied || supplied!==expected || (header && body?.secret && header!==body.secret))
    return c.json({success:false,code:'INVALID_SECRET'},401)
  try { return c.json(await receiveLuxiaDreamiles(c.env.DB,body)) }
  catch (error) {
    if (error instanceof DreamilesError) return c.json({success:false,code:error.code,error:error.message},error.status)
    // No SQL, email or shared secret is exposed to the caller/logs.
    console.error('[Luxia inbound] Atomic transaction failed')
    return c.json({success:false,code:'INTERNAL_ERROR',error:'Écriture Dreamiles non confirmée'},500)
  }
}

export async function receiveLuxiaDreamiles(db: D1Database, input: any) {
  await assertDreamilesLegacy(db)
  // Never silently accept v2 events in the legacy ledger. Phase 1 remains
  // closed after reset until the authority/period protocol is jointly shipped.
  if (input?.period_id !== undefined && input.period_id !== 'legacy')
    throw new DreamilesError('PERIOD_NOT_ACTIVE',409,'Nouvelle période non activée')
  const email = typeof input?.email==='string' ? input.email.trim().toLowerCase() : ''
  if (email.length>254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new DreamilesError('INVALID_EMAIL',400,'Email invalide')
  const amount = input?.dreamiles
  const action = input?.action
  if (!['credit','debit','expiry','adjust'].includes(action))
    throw new DreamilesError('INVALID_ACTION',400,'Action invalide')
  if (!Number.isSafeInteger(amount) || amount===0 || (action!=='adjust' && amount<0))
    throw new DreamilesError('INVALID_AMOUNT',400,'Montant entier non nul requis')
  const key = input?.idempotency_key
  if (typeof key!=='string' || !key.trim() || key.length>180 || key!==key.trim())
    throw new DreamilesError('INVALID_IDEMPOTENCY_KEY',400,'Référence stable obligatoire')
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(JSON.stringify([email,action,amount]))))).map(b=>b.toString(16).padStart(2,'0')).join('')
  const balance = async (memberId:string) => (await db.prepare('SELECT dreamiles FROM dreamiles_wallet WHERE member_id=?')
    .bind(memberId).first<{dreamiles:number}>())?.dreamiles || 0
  const existingReceipt = async () => {
    const r = await db.prepare('SELECT * FROM dreamiles_inbound_receipts WHERE event_key=?').bind(key).first<any>()
    if (!r) return null
    if (r.payload_hash!==hash) throw new DreamilesError('IDEMPOTENCY_CONFLICT',409,'Référence déjà utilisée pour un autre mouvement')
    return {success:true,already_processed:true,transaction_id:r.transaction_id,dreamiles_balance:await balance(r.member_id),email}
  }
  const receipt = await existingReceipt()
  if (receipt) return receipt
  const type = action==='debit' ? 'conversion' : action==='expiry' ? 'expiry' : 'credit'
  const signed = action==='debit' || action==='expiry' ? -amount : amount
  const historical = await db.prepare(`SELECT t.*,m.email FROM dreamiles_transactions t
    JOIN members m ON m.id=t.member_id WHERE t.idempotency_key=?`).bind(key).first<any>()
  if (historical) {
    // Old receipts cannot be reconstructed if the amount/payload differs.
    if (historical.email.toLowerCase().trim()!==email || historical.type!==type ||
        historical.dreamiles!==signed || historical.status!=='completed' || !historical.id.startsWith('lx_'))
      throw new DreamilesError('IDEMPOTENCY_CONFLICT',409,'Mouvement historique à rapprocher sans rejeu')
    return {success:true,already_processed:true,transaction_id:historical.id,dreamiles_balance:await balance(historical.member_id),email}
  }
  const member = await db.prepare('SELECT id FROM members WHERE LOWER(email)=?').bind(email).first<{id:string}>()
  const memberId = member?.id || crypto.randomUUID()
  const txId = `lx_${crypto.randomUUID()}`
  const statements: D1PreparedStatement[] = []
  if (!member) {
    const root = await db.prepare('SELECT id FROM members WHERE sponsor_id IS NULL OR sponsor_id=id ORDER BY created_at LIMIT 1').first<{id:string}>()
    const name = (value:any,fallback:string) => typeof value==='string' && value.trim() ? value.trim().slice(0,100) : fallback
    statements.push(db.prepare(`INSERT INTO members
      (id,unique_id,email,password_hash,first_name,last_name,sponsor_id,member_status,current_rank,license_active,
       in_holding_tank,registration_method,account_status,luxia_member_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,'Membre','none',0,1,'luxia_sync','active',?,datetime('now'),datetime('now'))`)
      .bind(memberId,`LX${crypto.randomUUID().replace(/-/g,'').slice(0,16)}`,email,`LUXIA_SYNC_NO_PASSWORD_${memberId}`,
        name(input.first_name,email.split('@')[0]),name(input.last_name,'Luxia'),root?.id || null,
        typeof input.luxia_member_id==='string' ? input.luxia_member_id.slice(0,180) : null))
    statements.push(db.prepare(`INSERT INTO wallets(id,member_id,balance,total_earned,total_withdrawn)
      VALUES (?,?,0,0,0)`).bind(crypto.randomUUID(),memberId))
  }
  statements.push(db.prepare(`INSERT INTO dreamiles_wallet(id,member_id) VALUES (?,?) ON CONFLICT(member_id) DO NOTHING`)
    .bind(crypto.randomUUID(),memberId))
  // Expiry cannot silently apply less than requested; both mirrors must agree
  // on the exact amount. Negative-balance guard rejects the whole transaction.
  statements.push(db.prepare(`INSERT INTO dreamiles_inbound_receipts
    (event_key,payload_hash,transaction_id,member_id,applied_amount) VALUES (?,?,?,?,?)`).bind(key,hash,txId,memberId,signed))
  const expiry = new Date(); expiry.setUTCMonth(expiry.getUTCMonth()+24)
  statements.push(db.prepare(`INSERT INTO dreamiles_transactions
    (id,member_id,type,dreamiles,usd_amount,description,expires_at,status,idempotency_key)
    VALUES (?,?,?,?,?,?,?,'completed',?)`).bind(txId,memberId,type,signed,Math.abs(signed),
      typeof input.description==='string' ? input.description.slice(0,1000) : `Sync Luxia — ${action}`,
      signed>0 ? expiry.toISOString() : null,key))
  statements.push(db.prepare(`UPDATE dreamiles_wallet SET dreamiles=dreamiles+?,
    total_earned=total_earned+?,total_converted=total_converted+?,total_expired=total_expired+?,updated_at=datetime('now')
    WHERE member_id=?`).bind(signed,Math.max(0,signed),action==='debit' ? amount : 0,action==='expiry' ? amount : 0,memberId))
  try { await db.batch(statements) }
  catch (error) {
    // Another request may have committed the exact same event. Never retry
    // the financial batch automatically, and never acknowledge a mismatch.
    const concurrent = await existingReceipt()
    if (concurrent) return concurrent
    const message = String(error)
    if (message.includes('DREAMILES_MAINTENANCE')) throw new DreamilesError('DREAMILES_MAINTENANCE',503,'Dreamiles suspendus')
    if (message.includes('Insufficient Dreamiles balance')) throw new DreamilesError('INSUFFICIENT_BALANCE',409,'Solde insuffisant, aucune écriture appliquée')
    throw error
  }
  return {success:true,already_processed:false,transaction_id:txId,dreamiles_balance:await balance(memberId),email}
}
