import { DreamilesError } from './dreamiles.js'
import { sendEmail } from './mailer.js'

export type LuxiaProgram = 'legacy' | 'decimal'
type Link = {
  id:string; luxia_user_id:string; member_id:string; luxia_email:string; leader_email:string;
  status:'active'|'revoked'|'manual_review'; linked_at:string
}
type Authorization = {
  id:string; member_id:string; link_id:string; program:LuxiaProgram; idempotency_key:string;
  source_event_id:string; occurred_at:string; payload_hash:string; amount_minor:number;
  description:string; status:'authorized'|'confirmed'|'cancelled'|'expired'|'rejected';
  refunded_minor:number; expires_at:number
}

type Control = {linking_enabled:number;balance_read_enabled:number;spending_enabled:number}
const fail=(code:string,status:400|401|404|409|429|503,message:string):never=>{throw new DreamilesError(code,status,message)}
const normalizeEmail=(value:unknown):string=>{
  const email=typeof value==='string'?value.trim().toLowerCase():''
  if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return fail('INVALID_EMAIL',400,'Adresse e-mail invalide')
  return email
}
const stable=(value:unknown,name:string,max=180):string=>{
  if(typeof value!=='string'||!value||value!==value.trim()||value.length>max||/[\u0000-\u001f\u007f]/.test(value))
    return fail(`INVALID_${name.toUpperCase()}`,400,`${name} doit être une référence stable`)
  return value
}
const minor=(value:unknown):number=>{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<=0)return fail('INVALID_AMOUNT_MINOR',400,'amount_minor entier positif requis')
  return value
}
const hex=async(value:string):Promise<string>=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))))
  .map(byte=>byte.toString(16).padStart(2,'0')).join('')
const payloadHash=(parts:unknown[])=>hex(JSON.stringify(parts))
const control=async(db:D1Database):Promise<Control>=>{
  const row=await db.prepare('SELECT linking_enabled,balance_read_enabled,spending_enabled FROM luxia_dreamiles_control WHERE id=1').first<Control>()
  if(!row)return fail('LUXIA_INTEGRATION_NOT_READY',503,'Intégration Luxia non préparée')
  return row
}
const activeLink=async(db:D1Database,luxiaUserId:string):Promise<Link|null>=>
  await db.prepare(`SELECT * FROM luxia_account_links WHERE luxia_user_id=? AND status='active' LIMIT 1`).bind(luxiaUserId).first<Link>()||null

export async function getLuxiaBalance(db:D1Database,memberId:string) {
  const [balance,policy]=await Promise.all([
    db.prepare(`SELECT program,ledger_minor,earned_minor,expired_minor,spent_minor,available_minor
      FROM luxia_dreamiles_available_balances WHERE member_id=?`).bind(memberId).first<any>(),
    db.prepare(`SELECT program_id FROM dreamiles_acquisition_policy WHERE id=1`).first<any>(),
  ])
  if(!balance||!Number.isSafeInteger(balance.available_minor)||balance.available_minor<0)
    return fail('DREAMILES_BALANCE_UNAVAILABLE',503,'Solde DreamMiles indisponible pour rapprochement')
  return {
    program:balance.program as LuxiaProgram,
    period_id:balance.program==='decimal'?policy?.program_id:'legacy',
    scale:100,
    available_minor:Number(balance.available_minor),
    ledger_minor:Number(balance.ledger_minor),
    earned_minor:Number(balance.earned_minor),
    expired_minor:Number(balance.expired_minor),
    spent_minor:Number(balance.spent_minor),
    updated_at:new Date().toISOString(),
  }
}

export async function startLuxiaLink(db:D1Database,input:any,partnerSecret:string) {
  if(!(await control(db)).linking_enabled)return fail('LINKING_DISABLED',503,'Liaison Luxia temporairement désactivée')
  const luxiaUserId=stable(input?.luxia_user_id,'luxia_user_id')
  const luxiaEmail=normalizeEmail(input?.luxia_email)
  const leaderEmail=normalizeEmail(input?.leader_email||luxiaEmail)
  const linked=await activeLink(db,luxiaUserId)
  if(linked){
    if(linked.leader_email!==leaderEmail)return fail('LUXIA_ACCOUNT_ALREADY_LINKED',409,'Ce compte Luxia est déjà lié')
    return {already_linked:true,link_status:'active',leader_member_id:linked.member_id}
  }
  const members=await db.prepare(`SELECT id,first_name,last_name,email FROM members WHERE lower(trim(email))=? LIMIT 2`).bind(leaderEmail).all<any>()
  if(members.results.length!==1)return fail('LINK_REVIEW_REQUIRED',409,'Compte à vérifier avec le support')
  const member=members.results[0]
  const occupied=await db.prepare(`SELECT id FROM luxia_account_links WHERE member_id=? AND status='active' LIMIT 1`).bind(member.id).first()
  if(occupied)return fail('LINK_REVIEW_REQUIRED',409,'Compte à vérifier avec le support')
  const recent=await db.prepare(`SELECT created_at FROM luxia_link_challenges WHERE luxia_user_id=? ORDER BY created_at DESC LIMIT 1`).bind(luxiaUserId).first<any>()
  if(recent&&Date.now()-Date.parse(recent.created_at)<60_000)return fail('LINK_RATE_LIMITED',429,'Attendez avant de demander un nouveau code')

  const bytes=new Uint32Array(1);crypto.getRandomValues(bytes)
  const code=String(bytes[0]%1_000_000).padStart(6,'0')
  const id=`luxia-link:${crypto.randomUUID()}`
  const codeHash=await hex(`${id}:${code}:${partnerSecret}`)
  const expiresAt=new Date(Date.now()+15*60_000).toISOString()
  await db.batch([
    db.prepare(`UPDATE luxia_link_challenges SET status='superseded'
      WHERE luxia_user_id=? AND status='pending'`).bind(luxiaUserId),
    db.prepare(`INSERT INTO luxia_link_challenges
      (id,luxia_user_id,luxia_email,member_id,leader_email,code_hash,expires_at)
      VALUES(?,?,?,?,?,?,?)`).bind(id,luxiaUserId,luxiaEmail,member.id,leaderEmail,codeHash,expiresAt),
  ])
  const sent=await sendEmail(db,{to:leaderEmail,toName:`${member.first_name||''} ${member.last_name||''}`.trim(),
    templateId:'luxia_account_link_code',variables:{prenom:member.first_name||'Membre',code}})
  if(!sent.success){
    await db.prepare(`UPDATE luxia_link_challenges SET status='superseded' WHERE id=? AND status='pending'`).bind(id).run()
    return fail('LINK_EMAIL_UNAVAILABLE',503,'Impossible d’envoyer le code pour le moment')
  }
  return {already_linked:false,challenge_id:id,link_status:'code_sent',expires_at:expiresAt}
}

export async function confirmLuxiaLink(db:D1Database,input:any,partnerSecret:string) {
  if(!(await control(db)).linking_enabled)return fail('LINKING_DISABLED',503,'Liaison Luxia temporairement désactivée')
  const luxiaUserId=stable(input?.luxia_user_id,'luxia_user_id')
  const challengeId=stable(input?.challenge_id,'challenge_id')
  const code=typeof input?.code==='string'&&/^\d{6}$/.test(input.code)?input.code:fail('INVALID_LINK_CODE',400,'Code à six chiffres requis')
  const challenge=await db.prepare(`SELECT * FROM luxia_link_challenges WHERE id=? AND luxia_user_id=?`).bind(challengeId,luxiaUserId).first<any>()
  if(!challenge)return fail('LINK_CHALLENGE_NOT_FOUND',404,'Demande de liaison introuvable')
  if(challenge.status==='confirmed'){
    const linked=await activeLink(db,luxiaUserId)
    if(linked)return {already_confirmed:true,link_status:'active',leader_member_id:linked.member_id,balance:await getLuxiaBalance(db,linked.member_id)}
  }
  if(challenge.status!=='pending')return fail('LINK_CHALLENGE_CLOSED',409,'Cette demande de liaison est terminée')
  if(Date.parse(challenge.expires_at)<=Date.now()){
    await db.prepare(`UPDATE luxia_link_challenges SET status='expired' WHERE id=? AND status='pending'`).bind(challengeId).run()
    return fail('LINK_CODE_EXPIRED',409,'Le code a expiré')
  }
  const candidate=await hex(`${challengeId}:${code}:${partnerSecret}`)
  if(candidate!==challenge.code_hash){
    await db.prepare(`UPDATE luxia_link_challenges SET attempts=attempts+1,
      status=CASE WHEN attempts+1>=5 THEN 'locked' ELSE status END WHERE id=? AND status='pending'`).bind(challengeId).run()
    return fail('INVALID_LINK_CODE',401,'Code incorrect')
  }
  const linkId=`luxia-account:${crypto.randomUUID()}`
  try{
    await db.batch([
      db.prepare(`INSERT INTO luxia_account_links
        (id,luxia_user_id,member_id,luxia_email,leader_email,status)
        VALUES(?,?,?,?,?,'active')`).bind(linkId,luxiaUserId,challenge.member_id,challenge.luxia_email,challenge.leader_email),
      db.prepare(`UPDATE luxia_link_challenges SET status='confirmed',confirmed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE id=? AND status='pending'`).bind(challengeId),
    ])
  }catch(error){
    const raced=await activeLink(db,luxiaUserId)
    if(!raced||raced.member_id!==challenge.member_id)throw error
  }
  const link=await activeLink(db,luxiaUserId)
  if(!link)return fail('LINK_RESULT_UNKNOWN',503,'Résultat de liaison non confirmé')
  return {already_confirmed:false,link_status:'active',leader_member_id:link.member_id,balance:await getLuxiaBalance(db,link.member_id)}
}

export async function luxiaLinkStatus(db:D1Database,input:any) {
  const luxiaUserId=stable(input?.luxia_user_id,'luxia_user_id')
  const flags=await control(db),link=await activeLink(db,luxiaUserId)
  if(!link)return {link_status:'unverified',features:flags}
  return {link_status:'active',leader_member_id:link.member_id,leader_email:link.leader_email.replace(/^(.{2}).*(@.*)$/,'$1***$2'),
    linked_at:link.linked_at,features:flags}
}
export async function revokeLuxiaLink(db:D1Database,input:any) {
  if(!(await control(db)).linking_enabled)return fail('LINKING_DISABLED',503,'Liaison Luxia temporairement désactivée')
  const luxiaUserId=stable(input?.luxia_user_id,'luxia_user_id'),link=await activeLink(db,luxiaUserId)
  if(!link)return {revoked:false,already_unlinked:true,link_status:'unverified'}
  const activeHold=await db.prepare(`SELECT id FROM luxia_dreamiles_authorizations
    WHERE link_id=? AND status='authorized' AND expires_at>unixepoch() LIMIT 1`).bind(link.id).first()
  if(activeHold)return fail('ACTIVE_SPEND_EXISTS',409,'Une dépense est encore en cours')
  await db.prepare(`UPDATE luxia_account_links SET status='revoked',revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE id=? AND status='active'`).bind(link.id).run()
  return {revoked:true,already_unlinked:false,link_status:'revoked'}
}
export async function readLuxiaBalance(db:D1Database,input:any) {
  if(!(await control(db)).balance_read_enabled)return fail('BALANCE_READ_DISABLED',503,'Lecture du solde Luxia désactivée')
  const link=await activeLink(db,stable(input?.luxia_user_id,'luxia_user_id'))
  if(!link)return fail('LUXIA_LINK_REQUIRED',409,'Compte LEADER non lié')
  return {leader_member_id:link.member_id,...await getLuxiaBalance(db,link.member_id)}
}

async function spendContext(db:D1Database,input:any){
  if(!(await control(db)).spending_enabled)return fail('LUXIA_SPENDING_DISABLED',503,'Dépenses Luxia non activées')
  if(!input||typeof input!=='object'||Array.isArray(input))return fail('INVALID_BODY',400,'Objet JSON requis')
  if(input.source!=='luxia')return fail('INVALID_SOURCE',401,'Source non autorisée')
  const luxiaUserId=stable(input.luxia_user_id,'luxia_user_id')
  const link=await activeLink(db,luxiaUserId)
  if(!link)return fail('LUXIA_LINK_REQUIRED',409,'Compte LEADER non lié')
  if(input.leader_member_id&&input.leader_member_id!==link.member_id)return fail('LINK_IDENTITY_MISMATCH',409,'Identité liée incorrecte')
  const balance=await getLuxiaBalance(db,link.member_id)
  if(stable(input.period_id,'period_id')!==balance.period_id)return fail('STALE_PERIOD',409,'Période DreamMiles incorrecte')
  return {link,balance}
}
function eventTime(value:unknown,linkedAt:string):string{
  if(typeof value!=='string'||!/^[0-9]{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)||!Number.isFinite(Date.parse(value)))
    return fail('INVALID_OCCURRED_AT',400,'Date UTC de l’événement requise')
  const timestamp=Date.parse(value)
  if(timestamp<Date.parse(linkedAt))return fail('STALE_EVENT',409,'Événement antérieur à la liaison')
  if(timestamp>Date.now()+30_000)return fail('FUTURE_EVENT',409,'Événement daté dans le futur')
  return new Date(timestamp).toISOString()
}
const authorizationById=(db:D1Database,id:string,linkId:string)=>db.prepare(`SELECT * FROM luxia_dreamiles_authorizations WHERE id=? AND link_id=?`).bind(id,linkId).first<Authorization>()
const authorizationByKey=(db:D1Database,key:string,linkId:string)=>db.prepare(`SELECT * FROM luxia_dreamiles_authorizations WHERE idempotency_key=? AND link_id=?`).bind(key,linkId).first<Authorization>()
const databaseNow=async(db:D1Database)=>Number((await db.prepare('SELECT unixepoch() AS now').first<any>())?.now||0)
const effectiveStatus=async(db:D1Database,a:Authorization)=>a.status==='authorized'&&a.expires_at<=await databaseNow(db)?'expired':a.status
const postingFor=(db:D1Database,authorizationId:string,kind:'spend'|'refund',key?:string)=>db.prepare(`SELECT * FROM luxia_dreamiles_postings WHERE authorization_id=? AND kind=? ${key?'AND idempotency_key=?':''}`).bind(...(key?[authorizationId,kind,key]:[authorizationId,kind])).first<any>()
async function authorizationResult(db:D1Database,ctx:any,a:Authorization,replayed:boolean){
  const status=await effectiveStatus(db,a),balance=await getLuxiaBalance(db,a.member_id)
  return {authorized:status==='authorized'||status==='confirmed',status,authorization_id:a.id,expires_at:new Date(a.expires_at*1000).toISOString(),
    already_processed:replayed,program:a.program,period_id:balance.period_id,amount_minor:a.amount_minor,
    ...(status==='rejected'?{reason:'INSUFFICIENT_BALANCE',available_minor:balance.available_minor,required_minor:a.amount_minor}:{}),
    ...(['cancelled','expired'].includes(status)?{reason:status.toUpperCase()}:{}),...balance}
}

export async function authorizeLuxiaSpend(db:D1Database,input:any){
  const ctx=await spendContext(db,input),key=stable(input.idempotency_key,'idempotency_key'),event=stable(input.source_event_id,'source_event_id')
  const requested=minor(input.amount_minor),occurred=eventTime(input.occurred_at,ctx.link.linked_at)
  if(ctx.balance.program==='legacy'&&requested%100!==0)return fail('LEGACY_DREAMILES_WHOLE_UNITS_ONLY',400,'Ancien solde utilisable en DreamMiles entiers')
  const hash=await payloadHash([ctx.link.id,ctx.balance.period_id,event,occurred,requested])
  const old=await authorizationByKey(db,key,ctx.link.id)
  if(old){if(old.payload_hash!==hash)return fail('IDEMPOTENCY_CONFLICT',409,'Référence déjà utilisée pour une autre dépense');return authorizationResult(db,ctx,old,true)}
  const id=`luxia-auth:${crypto.randomUUID()}`,description=typeof input.description==='string'?input.description.slice(0,1000):'Dépense Luxia'
  try{
    await db.prepare(`INSERT INTO luxia_dreamiles_authorizations
      (id,member_id,link_id,program,idempotency_key,source_event_id,occurred_at,payload_hash,amount_minor,description,status)
      SELECT ?,?,?,?,?,?,?,?,?,?,CASE WHEN available_minor>=? THEN 'authorized' ELSE 'rejected' END
      FROM luxia_dreamiles_available_balances WHERE member_id=? AND program=?`)
      .bind(id,ctx.link.member_id,ctx.link.id,ctx.balance.program,key,event,occurred,hash,requested,description,requested,ctx.link.member_id,ctx.balance.program).run()
  }catch(error){
    const raced=await authorizationByKey(db,key,ctx.link.id)
    if(raced){if(raced.payload_hash!==hash)return fail('IDEMPOTENCY_CONFLICT',409,'Référence déjà utilisée');return authorizationResult(db,ctx,raced,true)}
    const collision=await db.prepare(`SELECT id FROM luxia_dreamiles_authorizations WHERE link_id=? AND source_event_id=?`).bind(ctx.link.id,event).first()
    if(collision)return fail('SOURCE_EVENT_CONFLICT',409,'Événement Luxia déjà utilisé')
    throw error
  }
  const created=await authorizationById(db,id,ctx.link.id)
  if(!created)return fail('AUTHORIZATION_NOT_CREATED',503,'Autorisation non confirmée')
  return authorizationResult(db,ctx,created,false)
}

export async function confirmLuxiaSpend(db:D1Database,input:any){
  const ctx=await spendContext(db,input),id=stable(input.authorization_id,'authorization_id')
  let auth=await authorizationById(db,id,ctx.link.id)
  if(!auth)return fail('AUTHORIZATION_NOT_FOUND',404,'Autorisation inconnue')
  const existing=await postingFor(db,id,'spend')
  if(existing)return {confirmed:true,already_confirmed:true,authorization_id:id,transaction_id:existing.id,ledger_sequence:existing.sequence,...await getLuxiaBalance(db,auth.member_id)}
  const status=await effectiveStatus(db,auth)
  if(status!=='authorized')return {confirmed:false,reason:status.toUpperCase(),authorization_id:id,period_id:ctx.balance.period_id}
  const postingId=`luxia-dm:${crypto.randomUUID()}`
  await db.prepare(`INSERT INTO luxia_dreamiles_postings
    (id,authorization_id,member_id,link_id,program,kind,idempotency_key,source_event_id,occurred_at,payload_hash,amount_minor,description)
    SELECT ?,id,member_id,link_id,program,'spend',id,source_event_id,occurred_at,payload_hash,amount_minor,description
    FROM luxia_dreamiles_authorizations WHERE id=? AND status='authorized' AND expires_at>unixepoch()`)
    .bind(postingId,id).run()
  auth=(await authorizationById(db,id,ctx.link.id))!
  const posting=await postingFor(db,id,'spend')
  if(posting)return {confirmed:true,already_confirmed:posting.id!==postingId,authorization_id:id,transaction_id:posting.id,
    ledger_sequence:posting.sequence,...await getLuxiaBalance(db,auth.member_id)}
  return {confirmed:false,reason:(await effectiveStatus(db,auth)).toUpperCase(),authorization_id:id,period_id:ctx.balance.period_id}
}
export async function cancelLuxiaSpend(db:D1Database,input:any){
  const ctx=await spendContext(db,input),id=stable(input.authorization_id,'authorization_id')
  let auth=await authorizationById(db,id,ctx.link.id)
  if(!auth)return fail('AUTHORIZATION_NOT_FOUND',404,'Autorisation inconnue')
  await db.prepare(`UPDATE luxia_dreamiles_authorizations SET status=CASE WHEN expires_at<=unixepoch() THEN 'expired' ELSE 'cancelled' END,
    cancelled_at=unixepoch() WHERE id=? AND status='authorized'`).bind(id).run()
  auth=(await authorizationById(db,id,ctx.link.id))!
  const status=await effectiveStatus(db,auth)
  return {cancelled:['cancelled','expired'].includes(status),already_expired:status==='expired',status,
    ...(status==='confirmed'?{reason:'ALREADY_CONFIRMED'}:{}),authorization_id:id,...await getLuxiaBalance(db,auth.member_id)}
}
export async function luxiaSpendStatus(db:D1Database,input:any){
  const ctx=await spendContext(db,input)
  if(!!input.authorization_id===!!input.idempotency_key)return fail('INVALID_LOOKUP',400,'Fournir authorization_id OU idempotency_key')
  const auth=input.authorization_id?await authorizationById(db,stable(input.authorization_id,'authorization_id'),ctx.link.id):
    await authorizationByKey(db,stable(input.idempotency_key,'idempotency_key'),ctx.link.id)
  if(!auth)return {status:'unknown',period_id:ctx.balance.period_id}
  const posting=await postingFor(db,auth.id,'spend')
  return {status:await effectiveStatus(db,auth),authorization_id:auth.id,expires_at:new Date(auth.expires_at*1000).toISOString(),
    amount_minor:auth.amount_minor,refunded_minor:auth.refunded_minor,remaining_refundable_minor:auth.status==='confirmed'?auth.amount_minor-auth.refunded_minor:0,
    ...(posting?{transaction_id:posting.id,ledger_sequence:posting.sequence}:{}),...await getLuxiaBalance(db,auth.member_id)}
}
export async function refundLuxiaSpend(db:D1Database,input:any){
  const ctx=await spendContext(db,input),id=stable(input.authorization_id,'authorization_id'),key=stable(input.idempotency_key,'idempotency_key')
  const event=stable(input.source_event_id,'source_event_id'),requested=minor(input.amount_minor),occurred=eventTime(input.occurred_at,ctx.link.linked_at)
  const auth=await authorizationById(db,id,ctx.link.id)
  if(!auth)return fail('AUTHORIZATION_NOT_FOUND',404,'Autorisation inconnue')
  const hash=await payloadHash([ctx.link.id,id,event,occurred,requested])
  const prior=await postingFor(db,id,'refund',key)
  if(prior){if(prior.payload_hash!==hash)return fail('IDEMPOTENCY_CONFLICT',409,'Référence déjà utilisée');return {refunded:true,already_refunded:true,
    authorization_id:id,transaction_id:prior.id,ledger_sequence:prior.sequence,amount_minor:requested,...await getLuxiaBalance(db,auth.member_id)}}
  if(auth.status!=='confirmed')return {refunded:false,reason:'NOT_CONFIRMED',authorization_id:id,period_id:ctx.balance.period_id}
  const postingId=`luxia-dm:${crypto.randomUUID()}`
  try{
    await db.prepare(`INSERT INTO luxia_dreamiles_postings
      (id,authorization_id,member_id,link_id,program,kind,idempotency_key,source_event_id,occurred_at,payload_hash,amount_minor,description)
      SELECT ?,id,member_id,link_id,program,'refund',?,?,?,?,?,?
      FROM luxia_dreamiles_authorizations WHERE id=? AND status='confirmed' AND amount_minor-refunded_minor>=?`)
      .bind(postingId,key,event,occurred,hash,requested,typeof input.description==='string'?input.description.slice(0,1000):'Remboursement Luxia',id,requested).run()
  }catch(error){
    const raced=await postingFor(db,id,'refund',key)
    if(raced){if(raced.payload_hash!==hash)return fail('IDEMPOTENCY_CONFLICT',409,'Référence déjà utilisée');return {refunded:true,already_refunded:true,
      authorization_id:id,transaction_id:raced.id,ledger_sequence:raced.sequence,amount_minor:requested,...await getLuxiaBalance(db,auth.member_id)}}
    throw error
  }
  const posting=await postingFor(db,id,'refund',key),latest=(await authorizationById(db,id,ctx.link.id))!
  if(posting)return {refunded:true,already_refunded:false,authorization_id:id,transaction_id:posting.id,ledger_sequence:posting.sequence,
    amount_minor:requested,remaining_refundable_minor:latest.amount_minor-latest.refunded_minor,...await getLuxiaBalance(db,auth.member_id)}
  return {refunded:false,reason:'EXCEEDS_REMAINING',remaining_refundable_minor:latest.amount_minor-latest.refunded_minor,authorization_id:id,period_id:ctx.balance.period_id}
}
