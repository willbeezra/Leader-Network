// Synthetic accounts only. Uses the actual compiled Worker and an isolated local D1.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHash,scryptSync} from 'node:crypto';
import {Miniflare} from 'miniflare';
import {migrate} from './password-recovery-fixture.mjs';
import {createServer} from 'node:http';
const fixture=new DatabaseSync(':memory:');migrate(fixture);
const mf=new Miniflare({modules:true,scriptPath:'dist/_worker.js',compatibilityDate:'2026-04-13',compatibilityFlags:['nodejs_compat'],bindings:{JWT_SECRET:'runtime-test-secret-not-production'},d1Databases:{DB:'password-runtime-synthetic'}});
try {
 const db=await mf.getD1Database('DB');
 for(const row of fixture.prepare(`SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 WHEN 'index' THEN 2 ELSE 3 END`).all())await db.prepare(row.sql).run();
 for(const table of ['email_config','email_templates','system_config','admin_roles','admin_role_permissions'])for(const row of fixture.prepare('SELECT * FROM '+table).all())await db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(()=>'?').join(',')})`).bind(...Object.values(row)).run();
 const salt='12'.repeat(16),initial='initial runtime passphrase',replacement='replacement runtime passphrase';
 const hash='$scrypt$16384$8$5$'+salt+'$'+scryptSync(initial,salt,32,{N:16384,r:8,p:5,maxmem:33554432}).toString('hex');
 await db.prepare(`INSERT INTO members(id,unique_id,email,password_hash,first_name,last_name,wallet_balance,left_bv_total,right_bv_total) VALUES('runtime-member','runtime','runtime@example.invalid',?,'Runtime','Test',123,1000,2000)`).bind(hash).run();
 const sha=v=>createHash('sha256').update(v).digest('hex');
 async function issue(token){await db.prepare(`INSERT INTO password_reset_tokens(id,token_hash,member_id,email_hash,auth_version,issued_at,expires_at) VALUES(?,?,'runtime-member',?,(SELECT auth_version FROM members WHERE id='runtime-member'),unixepoch(),unixepoch()+1800)`).bind(crypto.randomUUID(),sha(token),sha('runtime@example.invalid')).run();}
 async function post(path,body){return mf.dispatchFetch('http://localhost:8788'+path,{method:'POST',headers:{'Content-Type':'application/json','CF-Connecting-IP':'192.0.2.2'},body:JSON.stringify(body)});}
 let response=await post('/api/auth/login',{email:'runtime@example.invalid',password:initial});assert.equal(response.status,200,await response.clone().text());const oldJwt=(await response.json()).token;
 const token='ab'.repeat(32);await issue(token);
 const outcomes=await Promise.all([post('/api/auth/reset-password',{token,new_password:replacement,confirm_password:replacement}),post('/api/auth/reset-password',{token,new_password:replacement+' two',confirm_password:replacement+' two'})]);
 assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,400]);
 const m=await db.prepare('SELECT * FROM members WHERE id=?').bind('runtime-member').first();assert.equal(m.auth_version,1);assert.equal(m.wallet_balance,123);assert.equal(m.left_bv_total,1000);assert.equal(m.right_bv_total,2000);
 response=await mf.dispatchFetch('http://localhost:8788/api/auth/reg-required-fields',{headers:{Authorization:'Bearer '+oldJwt}});assert.equal(response.status,401);
 const chosen=outcomes[0].status===200?replacement:replacement+' two';
 assert.equal((await post('/api/auth/login',{email:'runtime@example.invalid',password:chosen})).status,200);
 assert.equal((await post('/api/auth/login',{email:'runtime@example.invalid',password:initial})).status,401);
 assert.equal((await post('/api/auth/reset-password',{email:'runtime@example.invalid',new_password:initial})).status,400);
 response=await mf.dispatchFetch('http://localhost:8788/reset-password');assert.equal(response.status,200);assert.match(response.headers.get('Content-Security-Policy'),/default-src 'none'/);
 const adminPassword='synthetic administrator password',adminSalt='runtime-admin-salt';
 await db.prepare(`INSERT INTO admin_users(id,email,password_hash,name) VALUES('runtime-admin','admin@example.invalid',?,'Test Admin')`).bind(adminSalt+':'+sha(adminSalt+adminPassword)).run();
 await db.prepare(`INSERT INTO admin_user_roles(admin_user_id,role_id) VALUES('runtime-admin','admin')`).run();
 response=await post('/api/auth/admin/login',{email:'admin@example.invalid',password:adminPassword});assert.equal(response.status,200,await response.clone().text());const adminToken=(await response.json()).token;
 response=await post('/api/auth/login',{email:'runtime@example.invalid',password:chosen});const memberToken=(await response.json()).token;
 const staleLink='ef'.repeat(32);await issue(staleLink);const assigned='administrator assigned passphrase';
 response=await mf.dispatchFetch('http://localhost:8788/api/admin/members/runtime-member/password',{method:'PUT',headers:{Authorization:'Bearer '+adminToken,'Content-Type':'application/json',Origin:'http://localhost:8788'},body:JSON.stringify({new_password:assigned,confirm_password:assigned,admin_password:adminPassword})});
 assert.equal(response.status,200,await response.clone().text());
 assert.equal((await db.prepare('SELECT count(*) n FROM admin_audit_log').first()).n,1);
 assert.equal((await db.prepare('SELECT auth_version v FROM members WHERE id=?').bind('runtime-member').first()).v,2);
 assert.equal((await mf.dispatchFetch('http://localhost:8788/api/auth/reg-required-fields',{headers:{Authorization:'Bearer '+memberToken}})).status,401);
 assert.equal((await post('/api/auth/reset-password',{token:staleLink,new_password:replacement,confirm_password:replacement})).status,400);
 assert.equal((await post('/api/auth/login',{email:'runtime@example.invalid',password:assigned})).status,200);
 const memberLink='90'.repeat(32);await issue(memberLink);
 assert.equal((await post('/api/auth/reset-password',{token:memberLink,new_password:replacement,confirm_password:replacement})).status,200);
 console.log('Cloudflare workerd + D1: PASS (member link and direct admin change, audit, session revocation, login and financial invariants)');

 if(process.argv.includes('--serve')){
  await issue('cd'.repeat(32));
  const server=createServer(async(req,res)=>{try{
   if(req.url.startsWith('/static/')){const path=req.url.split('?')[0];if(!/^\/static\/[a-z0-9.-]+$/.test(path)){res.writeHead(404);return res.end();}res.writeHead(200,{'Content-Type':'text/javascript'});return res.end(readFileSync('public'+path));}
   const parts=[];for await(const part of req)parts.push(part);const result=await mf.dispatchFetch('http://localhost:8788'+req.url,{method:req.method,headers:req.headers,body:parts.length?Buffer.concat(parts):undefined});res.writeHead(result.status,Object.fromEntries(result.headers));res.end(Buffer.from(await result.arrayBuffer()));
  }catch{res.writeHead(500);res.end('Local fixture error');}});
  await new Promise(resolve=>server.listen(8788,'127.0.0.1',resolve));console.log('Synthetic browser fixture: http://localhost:8788/forgot-password');
  await new Promise(resolve=>{process.once('SIGINT',()=>server.close(resolve));process.once('SIGTERM',()=>server.close(resolve));});
 }
}finally{fixture.close();await mf.dispose();}
