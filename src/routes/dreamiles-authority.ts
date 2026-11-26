import { Hono } from 'hono'
import type { Bindings } from '../types/index.js'
import { DreamilesError } from '../lib/dreamiles.js'
import { authorizeSpend, confirmSpend, cancelSpend, getSpendStatus, refundSpend } from '../lib/dreamiles-spend.js'
import {
  authorizeLuxiaSpend,
  cancelLuxiaSpend,
  confirmLuxiaLink,
  confirmLuxiaSpend,
  luxiaLinkStatus,
  luxiaSpendStatus,
  readLuxiaBalance,
  refundLuxiaSpend,
  revokeLuxiaLink,
  startLuxiaLink,
} from '../lib/luxia-dreamiles.js'

// Server-to-server only. A member JWT is NOT a partner credential. Base44 must
// derive email from its authenticated user, never trust a browser-supplied email.
export const dreamilesAuthority = new Hono<{Bindings:Bindings}>()
dreamilesAuthority.use('*',async(c,next)=>{
  const expected=c.env.LEADER_NETWORK_SECRET
  const supplied=c.req.header('x-leader-network-secret')
  if (!expected || !supplied || supplied!==expected) return c.json({success:false,code:'INVALID_SECRET'},401)
  return next()
})
const legacyOperations = {
  'authorize-spend':authorizeSpend,
  'confirm-spend':confirmSpend,
  'cancel-spend':cancelSpend,
  'spend-status':getSpendStatus,
  'refund':refundSpend,
} as const
const linkedOperations = {
  'authorize-spend':authorizeLuxiaSpend,
  'confirm-spend':confirmLuxiaSpend,
  'cancel-spend':cancelLuxiaSpend,
  'spend-status':luxiaSpendStatus,
  'refund':refundLuxiaSpend,
} as const
const parseBody = async (c:any) => {
  try { return await c.req.json() }
  catch { throw new DreamilesError('INVALID_BODY',400,'Objet JSON requis') }
}
const result = async (c:any,path:string,operation:(db:D1Database,input:any)=>Promise<any>,parsedBody?:any) => {
  try { return c.json(await operation(c.env.DB,parsedBody===undefined?await parseBody(c):parsedBody)) }
  catch(error) {
    if(error instanceof DreamilesError) return c.json({success:false,code:error.code,error:error.message},error.status)
    // No raw SQL, email, payload, OTP or partner credential in response/logs.
    console.error(`[Dreamiles authority] ${path} result not confirmed`)
    return c.json({success:false,code:'RESULT_UNKNOWN',error:'Résultat non confirmé : consulter le statut ou réessayer avec la même référence'},503)
  }
}

dreamilesAuthority.post('/link/start',c=>result(c,'link/start',async(db,input)=>
  startLuxiaLink(db,input,c.env.LEADER_NETWORK_SECRET!)))
dreamilesAuthority.post('/link/confirm',c=>result(c,'link/confirm',async(db,input)=>
  confirmLuxiaLink(db,input,c.env.LEADER_NETWORK_SECRET!)))
dreamilesAuthority.post('/link/status',c=>result(c,'link/status',luxiaLinkStatus))
dreamilesAuthority.post('/link/revoke',c=>result(c,'link/revoke',revokeLuxiaLink))
dreamilesAuthority.post('/balance',c=>result(c,'balance',readLuxiaBalance))

for (const path of Object.keys(linkedOperations) as Array<keyof typeof linkedOperations>) {
  dreamilesAuthority.post(`/${path}`,async c=>{
    let body:any
    try { body=await parseBody(c) }
    catch(error) {
      const typed=error as DreamilesError
      return c.json({success:false,code:typed.code,error:typed.message},typed.status)
    }
    // The reset-dependent archived protocol remains testable but is never selected
    // by the new Luxia integration, which always sends its authenticated user id.
    const operation:any=body?.luxia_user_id ? linkedOperations[path] : legacyOperations[path]
    return result(c,path,async db=>operation(db,body,'luxia'),body)
  })
}
