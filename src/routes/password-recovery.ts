import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { Bindings } from '../types/index.js'
import { passwordPolicy } from '../lib/password-hash.js'
import { defer,digest,INVALID_LINK,normalizeEmail,passwordChangedEmail,rateLimit,recoveryEnabled,
  RECOVERY_MESSAGE,requestPasswordRecovery,resetPassword,validResetToken } from '../lib/password-recovery.js'

const recovery = new Hono<{ Bindings: Bindings }>()
recovery.use('*', bodyLimit({ maxSize:4096, onError:c=>c.json({error:'Demande trop volumineuse.'},413) }))
recovery.use('*', async (c,next)=>{
  c.header('Cache-Control','no-store'); c.header('Referrer-Policy','no-referrer')
  const origin=c.req.header('Origin')
  if(origin && origin!==new URL(c.req.url).origin) return c.json({error:'Origine non autorisée.'},403)
  await next()
})
recovery.post('/forgot-password', async c=>{
  try {
    if(!await recoveryEnabled(c.env.DB)) return c.json({error:'Récupération temporairement indisponible.'},503)
    const body=await c.req.json(),email=normalizeEmail(body?.email)
    if(!email) return c.json({error:'Saisissez une adresse email valide.'},400)
    const ip=c.req.header('CF-Connecting-IP') || 'unknown'
    if(!await rateLimit(c.env.DB,c.env.JWT_SECRET,'reset-request-ip',ip,20)) return c.json({error:'Trop de demandes. Réessayez dans 15 minutes.'},429)
    if(await rateLimit(c.env.DB,c.env.JWT_SECRET,'reset-request-email',email,3)) {
      await defer(c,requestPasswordRecovery(c.env.DB,email,c.env))
    }
    return c.json({success:true,message:RECOVERY_MESSAGE})
  }catch(error){
    if(error instanceof SyntaxError) return c.json({error:'Demande invalide.'},400)
    console.error('[password-recovery] Request unavailable')
    return c.json({error:'Récupération temporairement indisponible. Réessayez plus tard.'},503)
  }
})
recovery.post('/reset-password', async c=>{
  try {
    if(!await recoveryEnabled(c.env.DB)) return c.json({error:'Récupération temporairement indisponible.'},503)
    const ip=c.req.header('CF-Connecting-IP') || 'unknown'
    if(!await rateLimit(c.env.DB,c.env.JWT_SECRET,'reset-confirm-ip',ip,20)) return c.json({error:'Trop de tentatives. Réessayez dans 15 minutes.'},429)
    const body=await c.req.json()
    // The former email/PIN-only endpoint is deliberately unsupported.
    if(!validResetToken(body?.token)) return c.json({error:INVALID_LINK},400)
    const policy=passwordPolicy(body.new_password)
    if(policy) return c.json({error:policy},400)
    if(body.new_password!==body.confirm_password) return c.json({error:'Les deux mots de passe ne correspondent pas.'},400)
    if(!await rateLimit(c.env.DB,c.env.JWT_SECRET,'reset-confirm-token',await digest(body.token),5)) return c.json({error:INVALID_LINK},400)
    const member=await resetPassword(c.env.DB,body.token,body.new_password)
    if(!member) return c.json({error:INVALID_LINK},400)
    await defer(c,passwordChangedEmail(c.env.DB,member,c.env))
    return c.json({success:true,message:'Mot de passe modifié. Connectez-vous avec votre nouveau mot de passe.'})
  }catch(error){
    if(error instanceof SyntaxError) return c.json({error:'Demande invalide.'},400)
    console.error('[password-recovery] Confirmation unavailable')
    return c.json({error:'Modification impossible pour le moment. Réessayez.'},503)
  }
})
export { recovery }
