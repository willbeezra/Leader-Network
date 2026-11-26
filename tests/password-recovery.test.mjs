import {migrate} from './password-recovery-fixture.mjs';
import assert from 'node:assert/strict';
import { test,after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync,mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const temp=mkdtempSync(join(tmpdir(),'leader-password-tests-'));
after(()=>rmSync(temp,{recursive:true,force:true}));
await build({stdin:{contents:`export {default as app} from './src/index.tsx';export {auth} from './src/routes/auth.ts'; export {admin} from './src/routes/admin.ts'; export {emailPublic} from './src/routes/email-admin.ts';
 export * from './src/lib/password-recovery.ts';export * from './src/lib/password-hash.ts';
 export {hashPassword,verifyPassword,createJWT} from './src/lib/auth.ts';`,resolveDir:process.cwd()},
 bundle:true,platform:'node',format:'esm',outfile:join(temp,'app.mjs'),logLevel:'silent'});
const api=await import(pathToFileURL(join(temp,'app.mjs')));
const originalFetch=globalThis.fetch;
after(()=>{globalThis.fetch=originalFetch;});
const PASSWORD='a long unique test passphrase';

class DB {
 sqlite=new DatabaseSync(':memory:');
 constructor(){migrate(this.sqlite);}
 prepare(sql){const db=this.sqlite;return {sql,args:[],bind(...args){this.args=args;return this;},
 async first(){return db.prepare(sql).get(...this.args)||null;},async all(){return{results:db.prepare(sql).all(...this.args)};},
 async run(){return{success:true,meta:{changes:Number(db.prepare(sql).run(...this.args).changes)}};}};}
 async batch(statements){this.sqlite.exec('BEGIN');try{const out=statements.map(s=>{
   const p=this.sqlite.prepare(s.sql);if(/\bRETURNING\b/i.test(s.sql))return{success:true,results:p.all(...s.args)};
   return{success:true,results:[],meta:{changes:Number(p.run(...s.args).changes)}};
 });this.sqlite.exec('COMMIT');return out;}catch(error){this.sqlite.exec('ROLLBACK');throw error;}}
}
async function fixture(t){
 const db=new DB();t.after(()=>db.sqlite.close());
 const hash=await api.hashPassword('legacy-password');
 db.sqlite.prepare(`INSERT INTO members(id,unique_id,email,password_hash,first_name,last_name,license_active,wallet_balance,left_bv_total,right_bv_total)
 VALUES('member','fixture','member@example.invalid',?,'Test','Member',0,123,1000,2000)`).run(hash);
 db.sqlite.exec("UPDATE email_config SET value='test-key-not-live' WHERE key='resend_api_key'");
 const sent=[];
 globalThis.fetch=async(url,options)=>{assert.equal(url,'https://api.resend.com/emails');sent.push({body:JSON.parse(options.body),headers:options.headers});return Response.json({id:'mail-'+sent.length});};
 return{db,env:{DB:db,JWT_SECRET:'test-only-secret',PASSWORD_RECOVERY_ORIGIN:'https://leader.example'},sent,hash};
}
async function post(f,path,body){const r=await api.auth.request(path,{method:'POST',headers:{'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.1'},body:JSON.stringify(body)},f.env);return{status:r.status,data:await r.json()};}
async function issue(f,email='member@example.invalid'){
 await api.requestPasswordRecovery(f.db,email,f.env);
 const html=f.sent.at(-1)?.body.html||'';const token=/reset-password#token=([a-f0-9]{64})/.exec(html)?.[1];assert.ok(token);return token;
}
test('legacy passwords remain valid and new hashes use the strengthened format',async t=>{
 const f=await fixture(t);assert.equal(await api.verifyPassword('legacy-password',f.hash),true);
 const hash=await api.hashMemberPassword(PASSWORD);assert.match(hash,/^\$scrypt\$/);
 assert.equal(await api.verifyPassword(PASSWORD,hash),true);assert.equal(await api.verifyPassword(PASSWORD+'x',hash),false);
 assert.equal(await api.verifyPassword('x','$scrypt$999999999$8$5$x$x'),false);
});
test('the former email/PIN reset cannot modify any password',async t=>{
 const f=await fixture(t);for(const pin of [undefined,'123456']){
  const r=await post(f,'/reset-password',{email:'member@example.invalid',pin,new_password:PASSWORD});assert.equal(r.status,400);
 }assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);assert.equal(f.sent.length,0);
});
test('known, unknown and account-limited requests have identical public responses',async t=>{
 const f=await fixture(t);const known=await post(f,'/forgot-password',{email:' MEMBER@example.invalid '});
 assert.deepEqual(await post(f,'/forgot-password',{email:'absent@example.invalid'}),known);
 for(let i=0;i<4;i++)assert.deepEqual(await post(f,'/forgot-password',{email:'member@example.invalid'}),known);
 assert.equal(f.sent.length,3);assert.equal(f.db.sqlite.prepare('SELECT auth_version v FROM members').get().v,0);
 assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
});
test('only hashed tokens are stored and email retries reuse one idempotency key',async t=>{
 const f=await fixture(t);let attempts=0;globalThis.fetch=async(url,options)=>{
  assert.equal(url,'https://api.resend.com/emails');f.sent.push({body:JSON.parse(options.body),headers:options.headers});
  return ++attempts===1?Response.json({message:'Temporary failure'},{status:503}):Response.json({id:'accepted'});
 };const token=await issue(f);const row=f.db.sqlite.prepare('SELECT * FROM password_reset_tokens').get();
 assert.notEqual(row.token_hash,token);assert.equal(row.token_hash,await api.digest(token));
 assert.equal(row.expires_at-row.issued_at,1800);assert.equal(f.sent[0].headers['Idempotency-Key'],f.sent[1].headers['Idempotency-Key']);
 assert.equal(JSON.stringify(f.db.sqlite.prepare('SELECT * FROM email_logs').all()).includes(token),false);
});
test('valid reset is single use, preserves financial data and expires other recovery links',async t=>{
 const f=await fixture(t),token=await issue(f),other=await issue(f);
 const r=await post(f,'/reset-password',{token,new_password:PASSWORD,confirm_password:PASSWORD});assert.equal(r.status,200,JSON.stringify(r));
 const m=f.db.sqlite.prepare('SELECT * FROM members').get();assert.equal(m.auth_version,1);assert.equal(m.license_active,0);
 assert.equal(m.wallet_balance,123);assert.equal(m.left_bv_total,1000);assert.equal(m.right_bv_total,2000);
 assert.equal(m.legacy_password_notice_pending,0);assert.equal(await api.verifyPassword(PASSWORD,m.password_hash),true);
 for(const token2 of [token,other])assert.equal(await api.resetPassword(f.db,token2,PASSWORD+' new'),null);
 assert.match(f.sent.at(-1).body.subject,/modifié/);
});
test('expired tokens, changed addresses, cancelled accounts and malformed passwords are rejected',async t=>{
 const f=await fixture(t);let token=await issue(f);
 f.db.sqlite.exec('UPDATE password_reset_tokens SET expires_at=unixepoch()-1');assert.equal(await api.resetPassword(f.db,token,PASSWORD),null);
 token=await issue(f);f.db.sqlite.exec("UPDATE members SET email='new@example.invalid'");assert.equal(await api.resetPassword(f.db,token,PASSWORD),null);
 token=await issue(f,'new@example.invalid');f.db.sqlite.exec("UPDATE members SET account_status='cancelled'");assert.equal(await api.resetPassword(f.db,token,PASSWORD),null);
 assert.equal(api.passwordPolicy('short')!==null,true);assert.equal(api.passwordPolicy('x'.repeat(129))!==null,true);assert.equal(api.passwordPolicy({})!==null,true);
 assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
});
test('two concurrent confirmations change the password only once',async t=>{
 const f=await fixture(t),token=await issue(f);const results=await Promise.all([api.resetPassword(f.db,token,PASSWORD),api.resetPassword(f.db,token,PASSWORD+' other')]);
 assert.equal(results.filter(Boolean).length,1);assert.equal(f.db.sqlite.prepare('SELECT auth_version v FROM members').get().v,1);
});
test('a failed password update rolls back token consumption and session revocation',async t=>{
 const f=await fixture(t),token=await issue(f);
 f.db.sqlite.exec("CREATE TRIGGER injected_failure BEFORE UPDATE OF password_hash ON members BEGIN SELECT RAISE(ABORT,'test failure'); END;");
 await assert.rejects(api.resetPassword(f.db,token,PASSWORD),/test failure/);
 assert.equal(f.db.sqlite.prepare('SELECT consumed_at FROM password_reset_tokens').get().consumed_at,null);
 assert.equal(f.db.sqlite.prepare('SELECT auth_version v FROM members').get().v,0);
});
test('every password writer revokes browser sessions, pending SSO codes and old JWTs',async t=>{
 const f=await fixture(t),s=f.db.sqlite;
 s.exec(`INSERT INTO finstrategia_sso_browser_sessions(id,session_hash,member_id,issued_at,expires_at,last_used_at) VALUES('s','session','member',0,9999999999,0);
 INSERT INTO finstrategia_sso_pending_authorizations(id,resume_hash,state,member_id,browser_session_id,issued_at,expires_at,request_id) VALUES('p','resume','state','member','s',0,9999999999,'request');
 INSERT INTO finstrategia_sso_codes(id,code_hash,member_id,client_id,state_hash,issued_at,expires_at,request_id) VALUES('c','code','member','client','state',0,9999999999,'code-request');`);
 const old=await api.createJWT({sub:'member',email:'member@example.invalid',role:'member'},f.env.JWT_SECRET);
 s.prepare('UPDATE members SET password_hash=?').run(await api.hashMemberPassword(PASSWORD));
 assert.equal(s.prepare('SELECT count(*) n FROM finstrategia_sso_browser_sessions').get().n,0);
 assert.equal(s.prepare('SELECT count(*) n FROM finstrategia_sso_codes WHERE expires_at>unixepoch()').get().n,0);
 assert.throws(()=>s.exec("INSERT INTO finstrategia_sso_browser_sessions(id,session_hash,member_id,issued_at,expires_at,last_used_at,auth_version) VALUES('late','late','member',0,9999999999,0,0)"),/Stale/);
 let response=await api.app.request('/api/auth/reg-required-fields',{headers:{Authorization:'Bearer '+old}},f.env);assert.equal(response.status,401);
 const fresh=await api.createJWT({sub:'member',email:'member@example.invalid',role:'member',auth_version:1},f.env.JWT_SECRET);
 response=await api.app.request('/api/auth/reg-required-fields',{headers:{Authorization:'Bearer '+fresh}},f.env);assert.equal(response.status,200);
});
test('missing email transport does not change the password or claim delivery',async t=>{
 const f=await fixture(t);f.db.sqlite.exec("UPDATE email_config SET value='' WHERE key='resend_api_key'");
 assert.equal((await post(f,'/forgot-password',{email:'member@example.invalid'})).status,200);
 assert.equal(f.sent.length,0);assert.equal(f.db.sqlite.prepare('SELECT outcome FROM member_security_events ORDER BY created_at DESC').get().outcome,'failed');
 assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
});
test('security pages do not consume links, load third party scripts or expose URL tokens to the server',async t=>{
 const f=await fixture(t);const r=await api.app.request('/reset-password',{},f.env);const html=await r.text();
 assert.equal(r.status,200);assert.match(r.headers.get('Content-Security-Policy'),/default-src 'none'/);
 assert.equal(r.headers.get('Cache-Control'),'no-store');assert.match(html,/autocomplete="new-password"/);
 assert.doesNotMatch(html,/cdn\.|google|analytics/);assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM password_reset_tokens').get().n,0);
});
test('cross-origin calls and recovery disable switch fail closed',async t=>{
 const f=await fixture(t);const r=await api.auth.request('/forgot-password',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://elsewhere.invalid'},body:JSON.stringify({email:'member@example.invalid'})},f.env);
 assert.equal(r.status,403);f.db.sqlite.exec("UPDATE system_config SET value='0' WHERE key='password_recovery_enabled'");
 assert.equal((await post(f,'/forgot-password',{email:'member@example.invalid'})).status,503);assert.equal(f.sent.length,0);
});

test('member change requires current password, rejects impersonation and forces reauthentication',async t=>{
 const f=await fixture(t);
 const jwt=await api.createJWT({sub:'member',email:'member@example.invalid',role:'member'},f.env.JWT_SECRET);
 async function change(token,current){return api.app.request('/api/members/me/password',{method:'PUT',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({current_password:current,new_password:PASSWORD})},f.env);}
 assert.equal((await change(jwt,'wrong')).status,401);
 const impersonated=await api.createJWT({sub:'member',email:'member@example.invalid',role:'member',impersonated_by:'admin'},f.env.JWT_SECRET);
 assert.equal((await change(impersonated,'legacy-password')).status,403);
 const response=await change(jwt,'legacy-password');assert.equal(response.status,200);assert.equal((await response.json()).reauthenticate,true);
 assert.equal((await change(jwt,PASSWORD)).status,401);
});
test('email assistance enforces permissions and profile saves cannot assign a password',async t=>{
 const f=await fixture(t);f.db.sqlite.exec(`INSERT INTO admin_users(id,email,password_hash,name) VALUES('recovery-editor','editor@example.invalid','unused','Editor'),('recovery-reader','reader@example.invalid','unused','Reader');
 INSERT INTO admin_user_roles(admin_user_id,role_id) VALUES('recovery-editor','admin'),('recovery-reader','accountant');`);
 async function action(id,method,path,body={}){const jwt=await api.createJWT({sub:id,email:id+'@example.invalid',role:'admin'},f.env.JWT_SECRET);return api.admin.request(path,{method,headers:{Authorization:'Bearer '+jwt,'Content-Type':'application/json'},body:JSON.stringify(body)},f.env);}
 assert.equal((await action('recovery-reader','POST','/members/member/password-recovery')).status,403);
 assert.equal((await action('recovery-editor','PUT','/members/member',{password:PASSWORD})).status,400);
 assert.equal((await action('recovery-editor','POST','/members/member/password-recovery')).status,200);
 assert.equal(f.sent.length,1);assert.equal(f.db.sqlite.prepare('SELECT actor_admin_id FROM member_security_events').get().actor_admin_id,'recovery-editor');
 assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
});
test('signed delivery webhook updates security mail status and ignores older events',async t=>{
 const f=await fixture(t);await issue(f);
 const key=Buffer.from('synthetic-svix-key');f.env.RESEND_WEBHOOK_SECRET='whsec_'+key.toString('base64');
 async function event(type,date,valid=true){const body=JSON.stringify({type,created_at:date,data:{email_id:'mail-1',to:['member@example.invalid']}}),id=crypto.randomUUID(),timestamp=String(Math.floor(Date.now()/1000));
  const k=await crypto.subtle.importKey('raw',key,{name:'HMAC',hash:'SHA-256'},false,['sign']);const sig=Buffer.from(await crypto.subtle.sign('HMAC',k,new TextEncoder().encode(id+'.'+timestamp+'.'+body))).toString('base64');
  return api.emailPublic.request('/webhooks/resend',{method:'POST',headers:{'svix-id':id,'svix-timestamp':timestamp,'svix-signature':'v1,'+(valid?sig:'bad')},body},f.env);
 }
 assert.equal((await event('email.delivered','2026-11-13T10:01:00Z',false)).status,401);
 assert.equal((await event('email.delivered','2026-11-13T10:01:00Z')).status,200);
 assert.equal((await event('email.sent','2026-11-13T10:00:00Z')).status,200);
 assert.equal(f.db.sqlite.prepare('SELECT delivery_status FROM member_security_events').get().delivery_status,'delivered');
});
test('IP quotas and body limits work without a KV binding',async t=>{
 const f=await fixture(t);
 for(let i=0;i<20;i++)assert.equal((await post(f,'/forgot-password',{email:'unknown'+i+'@example.invalid'})).status,200);
 assert.equal((await post(f,'/forgot-password',{email:'other@example.invalid'})).status,429);
 assert.equal((await post(f,'/forgot-password',{email:'x'.repeat(5000)})).status,413);
 assert.equal(f.sent.length,0);
});
test('email change while a reset is hashing cannot authorize the old recovery address',async t=>{
 const f=await fixture(t),token=await issue(f),batch=f.db.batch.bind(f.db);
 f.db.batch=async statements=>{if(statements.some(s=>s.sql.includes('consumed_request_id=?')))f.db.sqlite.exec("UPDATE members SET email='changed@example.invalid'");return batch(statements);};
 assert.equal(await api.resetPassword(f.db,token,PASSWORD),null);
 assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
});
test('password reset prevents a completed SSO return from restoring the old session',async t=>{
 const f=await fixture(t);Object.assign(f.env,{FINSTRATEGIA_SSO_ENABLED:'true',FINSTRATEGIA_SSO_CLIENT_ID:'fixture',FINSTRATEGIA_SSO_CALLBACK_URL:'https://finstrategia.com/callback',FINSTRATEGIA_SSO_START_URL:'https://finstrategia.com/start',FINSTRATEGIA_SSO_EXCHANGE_AUDIENCE:'exchange',FINSTRATEGIA_LICENSE_STATUS_AUDIENCE:'license',FINSTRATEGIA_SSO_PLAN_CODE:'fixture'});
 const cookie='a'.repeat(43),hash=await api.digest(cookie);
 f.db.sqlite.prepare(`INSERT INTO finstrategia_sso_browser_sessions(id,session_hash,member_id,issued_at,expires_at,last_used_at) VALUES('restore',?,'member',0,9999999999,0)`).run(hash);
 f.db.sqlite.exec(`INSERT INTO finstrategia_sso_return_contexts(id,browser_session_id,member_id,return_path,request_id,issued_at,expires_at,completed_at) VALUES('return','restore','member','/member-view','returned',0,9999999999,1)`);
 const request=()=>api.app.request('/api/integrations/finstrategia/sso/return-session',{method:'POST',headers:{Cookie:'__Host-leader_finstrategia_sso='+cookie}},f.env);
 const before=await request();assert.equal(before.status,200);assert.equal((await before.json()).restored,true);
 const token=await issue(f);assert.ok(await api.resetPassword(f.db,token,PASSWORD));
 assert.equal((await request()).status,401);
});

async function directAdminFixture(t,role='admin') {
 const f=await fixture(t);f.adminId='admin-'+crypto.randomUUID();f.adminPassword='administrator current password';
 f.db.sqlite.prepare('INSERT INTO admin_users(id,email,password_hash,name) VALUES(?,?,?,?)').run(f.adminId,f.adminId+'@example.invalid',await api.hashPassword(f.adminPassword),'Test Admin');
 f.db.sqlite.prepare('INSERT INTO admin_user_roles(admin_user_id,role_id) VALUES(?,?)').run(f.adminId,role);
 f.adminToken=await api.createJWT({sub:f.adminId,email:f.adminId+'@example.invalid',role:'admin'},f.env.JWT_SECRET);
 f.change=async(overrides={},options={})=>api.app.request('/api/admin/members/'+(options.memberId||'member')+'/password',{
  method:'PUT',headers:{'Content-Type':'application/json',...(options.token===null?{}:{Authorization:'Bearer '+(options.token||f.adminToken)}),...options.headers},
  body:JSON.stringify({new_password:PASSWORD,confirm_password:PASSWORD,admin_password:f.adminPassword,...overrides}),
 },f.env);
 return f;
}
test('authorized admin changes a password with audit, revocation and no credential disclosure; member recovery still works',async t=>{
 const f=await directAdminFixture(t),oldLink=await issue(f);
 const oldJwt=await api.createJWT({sub:'member',email:'member@example.invalid',role:'member'},f.env.JWT_SECRET);
 const response=await f.change();assert.equal(response.status,200,await response.clone().text());
 const m=f.db.sqlite.prepare('SELECT * FROM members').get();assert.equal(await api.verifyPassword(PASSWORD,m.password_hash),true);assert.equal(m.auth_version,1);
 assert.equal(m.wallet_balance,123);assert.equal(m.left_bv_total,1000);assert.equal(m.right_bv_total,2000);assert.equal(m.license_active,0);
 const audit=f.db.sqlite.prepare('SELECT * FROM admin_audit_log').get();assert.equal(audit.admin_id,f.adminId);assert.equal(audit.member_id,'member');assert.equal(audit.action,'member_password_change');
 const security=f.db.sqlite.prepare("SELECT * FROM member_security_events WHERE event_type='password_changed_by_admin'").get();assert.equal(security.actor_admin_id,f.adminId);
 const serialized=JSON.stringify({audit,security,emails:f.sent});for(const secret of [PASSWORD,f.adminPassword,m.password_hash])assert.equal(serialized.includes(secret),false);
 assert.equal(await api.resetPassword(f.db,oldLink,PASSWORD+' next'),null);
 assert.equal((await api.app.request('/api/auth/reg-required-fields',{headers:{Authorization:'Bearer '+oldJwt}},f.env)).status,401);
 const newLink=await issue(f);assert.ok(await api.resetPassword(f.db,newLink,PASSWORD+' via member link'));
 assert.equal(f.db.sqlite.prepare('SELECT auth_version v FROM members').get().v,2);
});
test('direct admin password action rejects anonymous users, members and admins without members.edit',async t=>{
 const f=await directAdminFixture(t,'accountant');assert.equal((await f.change()).status,403);
 assert.equal((await f.change({}, {token:null})).status,401);
 const memberJwt=await api.createJWT({sub:'member',email:'member@example.invalid',role:'member'},f.env.JWT_SECRET);
 assert.equal((await f.change({}, {token:memberJwt})).status,403);
 assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);assert.equal(f.sent.length,0);
});
test('direct admin change requires administrator reauthentication without logging out on a typo',async t=>{
 const f=await directAdminFixture(t);
 let response=await f.change({admin_password:'wrong'});assert.equal(response.status,400);assert.equal((await response.json()).code,'ADMIN_PASSWORD_INCORRECT');
 assert.equal((await f.change({admin_password:''})).status,400);
 assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
 assert.equal((await f.change()).status,200);
});
test('admin password action validates confirmation, password policy, payload size and origin',async t=>{
 const f=await directAdminFixture(t);
 for(const fields of [{confirm_password:'different'},{new_password:'short',confirm_password:'short'},{new_password:[]},{new_password:'x'.repeat(129),confirm_password:'x'.repeat(129)}])assert.equal((await f.change(fields)).status,400);
 assert.equal((await f.change({admin_password:'x'.repeat(5000)})).status,413);
 assert.equal((await f.change({}, {headers:{Origin:'https://untrusted.invalid'}})).status,403);
 assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);assert.equal(f.sent.length,0);
});
test('admin password reauthentication is rate limited without KV',async t=>{
 const f=await directAdminFixture(t);for(let i=0;i<10;i++)assert.equal((await f.change({admin_password:'wrong'})).status,400);
 assert.equal((await f.change()).status,429);assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
});
test('failure to write the admin audit rolls back the password and preserves recovery links',async t=>{
 const f=await directAdminFixture(t),token=await issue(f);const sent=f.sent.length;
 f.db.sqlite.exec("CREATE TRIGGER fail_admin_audit BEFORE INSERT ON admin_audit_log BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;");
 assert.equal((await f.change()).status,503);assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
 assert.equal(f.db.sqlite.prepare('SELECT auth_version v FROM members').get().v,0);assert.equal(f.sent.length,sent);
 assert.equal(f.db.sqlite.prepare("SELECT count(*) n FROM member_security_events WHERE event_type LIKE 'password_changed%'").get().n,0);
 assert.ok(await api.resetPassword(f.db,token,PASSWORD));
});
test('concurrent admin password requests produce one atomic change and one audit record',async t=>{
 const f=await directAdminFixture(t);const outcomes=await Promise.all([f.change(),f.change({new_password:PASSWORD+' two',confirm_password:PASSWORD+' two'})]);
 assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409]);assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM admin_audit_log').get().n,1);
 assert.equal(f.db.sqlite.prepare('SELECT auth_version v FROM members').get().v,1);
});
test('changing either account during hashing makes the admin action fail closed',async t=>{
 for(const target of ['member','admin'])await t.test(target,async t=>{
  const f=await directAdminFixture(t),batch=f.db.batch.bind(f.db);f.db.batch=async statements=>{
   if(statements.some(s=>s.sql.includes('INSERT INTO admin_audit_log'))){
    if(target==='member')f.db.sqlite.exec("UPDATE members SET email='changed@example.invalid'");
    else f.db.sqlite.prepare("UPDATE admin_users SET password_hash='changed' WHERE id=?").run(f.adminId);
   }return batch(statements);
  };
  assert.equal((await f.change()).status,409);assert.equal(f.db.sqlite.prepare('SELECT password_hash h FROM members').get().h,f.hash);
  assert.equal(f.db.sqlite.prepare('SELECT count(*) n FROM admin_audit_log').get().n,0);assert.equal(f.sent.length,0);
 });
});
test('admin changes reject cancelled/root accounts and still work when public email recovery is disabled',async t=>{
 const f=await directAdminFixture(t);f.db.sqlite.exec("UPDATE members SET account_status='cancelled'");assert.equal((await f.change()).status,404);
 f.db.sqlite.exec("UPDATE members SET account_status='active',unique_id='ROOT'");assert.equal((await f.change()).status,404);
 f.db.sqlite.exec("UPDATE members SET unique_id='fixture'; UPDATE system_config SET value='0' WHERE key='password_recovery_enabled'");
 assert.equal((await f.change()).status,200);
});
test('direct admin password requests do not run financial background orchestration',async t=>{
 const f=await directAdminFixture(t),queries=[],prepare=f.db.prepare.bind(f.db),random=Math.random;
 f.db.prepare=sql=>{queries.push(sql);return prepare(sql);};Math.random=()=>0;
 try{assert.equal((await f.change()).status,200);}finally{Math.random=random;}
 assert.equal(queries.some(sql=>/dreamiles_control|last_daily_payment|last_orchestrator_run/i.test(sql)),false);
});
