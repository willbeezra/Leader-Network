import { sendCustomEmail } from './mailer.js'
import { hashMemberPassword, passwordPolicy } from './password-hash.js'

export const RECOVERY_MESSAGE = 'Si cette adresse correspond à un compte éligible, vous recevrez un lien de réinitialisation.'
export const RESET_TTL = 1800
export const INVALID_LINK = 'Ce lien est invalide, expiré ou déjà utilisé. Demandez un nouveau lien.'
const now = () => Math.floor(Date.now() / 1000)
export async function digest(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('')
}
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null
}
export function validResetToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}
async function privateKey(value: string, secret: string): Promise<string> {
  if (!secret) throw new Error('Authentication secret required')
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), {name:'HMAC',hash:'SHA-256'}, false, ['sign'])
  return Array.from(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))), b => b.toString(16).padStart(2,'0')).join('')
}
export async function rateLimit(db: D1Database, secret: string, scope: string, subject: string, limit: number, seconds = 900): Promise<boolean> {
  const timestamp = now(), start = Math.floor(timestamp / seconds) * seconds
  const key = await privateKey(scope + ':' + subject, secret)
  const row = await db.prepare(`INSERT INTO auth_rate_limits(key_hash,window_start,count,expires_at) VALUES(?,?,1,?)
    ON CONFLICT(key_hash) DO UPDATE SET count=CASE WHEN window_start=excluded.window_start THEN min(count+1,100000) ELSE 1 END,
      window_start=excluded.window_start,expires_at=excluded.expires_at RETURNING count`)
    .bind(key, start, start + seconds).first<any>()
  return Number(row?.count || 0) <= limit
}
export async function securityEvent(db: D1Database, memberId: string | null, event: string, outcome: string, actor: string | null = null) {
  const id = crypto.randomUUID()
  await db.prepare(`INSERT INTO member_security_events(id,member_id,actor_admin_id,event_type,outcome) VALUES(?,?,?,?,?)`)
    .bind(id, memberId, actor, event, outcome).run()
  return id
}
export async function recoveryEnabled(db: D1Database): Promise<boolean> {
  const row = await db.prepare(`SELECT value FROM system_config WHERE key='password_recovery_enabled'`).first<any>()
  return row?.value === '1'
}
function recoveryOrigin(env: { PASSWORD_RECOVERY_ORIGIN?: string }): string {
  const origin = env.PASSWORD_RECOVERY_ORIGIN || 'https://willbeleader.com'
  const parsed = new URL(origin)
  if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) throw new Error('Invalid recovery origin')
  return origin
}
async function emailSecurityMessage(db: D1Database, member: any, templateId: string, url: string, requestId: string, actor: string | null = null) {
  const template = await db.prepare(`SELECT subject,body_html,cta_label FROM email_templates WHERE id=? AND is_active=1`).bind(templateId).first<any>()
  const eventId = await securityEvent(db, member.id, templateId + '_email', 'pending', actor)
  if (!template) {
    await db.prepare(`UPDATE member_security_events SET outcome='failed' WHERE id=?`).bind(eventId).run()
    return false
  }
  const options = {to:member.email,toName:member.first_name || '',subject:template.subject,bodyHtml:template.body_html,
    variables:{prenom:member.first_name || ''},ctaLabel:template.cta_label,ctaUrl:url,
    logReference:templateId,idempotencyKey:templateId+'/'+requestId,timeoutMs:10000}
  let result = await sendCustomEmail(db, options)
  if (!result.success && result.retryable) result = await sendCustomEmail(db, options)
  await db.prepare(`UPDATE member_security_events SET outcome=?,provider_message_id=?,delivery_status=? WHERE id=?`)
    .bind(result.success?'accepted':'failed',result.resendId || null,result.success?'accepted':'failed',eventId).run()
  return result.success
}
export async function requestPasswordRecovery(db: D1Database, email: string, env: { PASSWORD_RECOVERY_ORIGIN?: string }, actor: string | null = null) {
  // A public request never changes the password or invalidates another usable link.
  const matches = await db.prepare(`SELECT id,email,first_name,auth_version FROM members
    WHERE lower(trim(email))=? AND unique_id<>'ROOT' COLLATE NOCASE AND account_status IN ('active','grace') LIMIT 2`).bind(email).all<any>()
  if (matches.results.length !== 1) return
  const member = matches.results[0], timestamp = now(), id = crypto.randomUUID()
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,'0')).join('')
  const tokenHash = await digest(token), emailHash = await digest(email)
  const inserted = await db.prepare(`INSERT INTO password_reset_tokens(id,token_hash,member_id,email_hash,auth_version,issued_at,expires_at)
    SELECT ?,?,id,?,auth_version,?,? FROM members WHERE id=? AND auth_version=? AND lower(trim(email))=? AND account_status IN ('active','grace') RETURNING id`)
    .bind(id, tokenHash, emailHash, timestamp, timestamp + RESET_TTL, member.id, member.auth_version, email).first()
  if (!inserted) return
  // Fragment keeps the secret out of server URLs, referrers and access logs.
  await emailSecurityMessage(db, member, 'password_recovery', recoveryOrigin(env)+'/reset-password#token='+token, id, actor)
  await db.batch([
    db.prepare(`DELETE FROM password_reset_tokens WHERE id IN(SELECT id FROM password_reset_tokens WHERE expires_at<? LIMIT 200)`).bind(timestamp-86400),
    db.prepare(`DELETE FROM auth_rate_limits WHERE key_hash IN(SELECT key_hash FROM auth_rate_limits WHERE expires_at<? LIMIT 200)`).bind(timestamp-86400),
  ])
}
export async function resetPassword(db: D1Database, token: string, password: string) {
  if (!validResetToken(token) || passwordPolicy(password)) return null
  const tokenHash = await digest(token), timestamp = now()
  const member = await db.prepare(`SELECT m.id,m.email,m.first_name,m.auth_version,t.email_hash FROM password_reset_tokens t
    JOIN members m ON m.id=t.member_id WHERE t.token_hash=? AND t.consumed_at IS NULL AND t.expires_at>?
    AND t.auth_version=m.auth_version AND m.account_status IN ('active','grace') AND m.unique_id<>'ROOT' COLLATE NOCASE`)
    .bind(tokenHash,timestamp).first<any>()
  if (!member || await digest(member.email.trim().toLowerCase()) !== member.email_hash) return null
  const passwordHash = await hashMemberPassword(password), claim = crypto.randomUUID()
  const statements = [
    db.prepare(`UPDATE password_reset_tokens SET consumed_at=?,consumed_request_id=?
      WHERE token_hash=? AND consumed_at IS NULL AND expires_at>?
      AND EXISTS(SELECT 1 FROM members m WHERE m.id=password_reset_tokens.member_id AND m.auth_version=password_reset_tokens.auth_version
        AND lower(trim(m.email))=? AND m.account_status IN ('active','grace')) RETURNING member_id`)
      .bind(now(), claim, tokenHash, now(), member.email.trim().toLowerCase()),
    db.prepare(`UPDATE members SET password_hash=?,updated_at=datetime('now') WHERE id=? AND auth_version=?
      AND EXISTS(SELECT 1 FROM password_reset_tokens t WHERE t.member_id=members.id AND t.consumed_request_id=?) RETURNING id`)
      .bind(passwordHash, member.id, member.auth_version, claim),
  ]
  const result = await db.batch(statements)
  if (!result[0].results?.length || !result[1].results?.length) return null
  return {...member,request_id:claim}
}
export async function passwordChangedEmail(db: D1Database, member: any, env: { PASSWORD_RECOVERY_ORIGIN?: string }) {
  return emailSecurityMessage(db, member, 'password_changed', recoveryOrigin(env)+'/login', member.request_id || crypto.randomUUID())
}
export function defer(c: any, promise: Promise<unknown>): Promise<void> {
  const task = promise.then(()=>{},()=>{ console.error('[password-recovery] Background operation failed') })
  try { c.executionCtx.waitUntil(task); return Promise.resolve() } catch { return task }
}
