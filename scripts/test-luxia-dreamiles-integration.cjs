// Isolated dual-cohort Luxia/LEADER contract tests. No production, secrets or network.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const initSqlJs=require('sql.js');
const {Hono}=require('hono');
const {createFixture,load}=require('./test-dreamiles-cutover.cjs');
const api=load('src/lib/luxia-dreamiles.ts');
const {dreamilesAuthority}=load('src/routes/dreamiles-authority.ts');
const cutoff='2026-10-18T15:56:19.000Z';
function fixture(SQL){
 const f=createFixture(SQL),r=f.raw;
 r.run(`UPDATE members SET created_at='2026-10-17T00:00:00.000Z';
  CREATE TABLE packages(id TEXT PRIMARY KEY,name TEXT,price_usd REAL,price_monthly REAL,currency TEXT DEFAULT 'USD',dreamiles_rate REAL,dreamiles_per_payment INTEGER,duration_years INTEGER,deleted_at TEXT,price_eur REAL,is_active INTEGER DEFAULT 1,display_order INTEGER DEFAULT 0,slug TEXT);
  CREATE TABLE package_orders(id TEXT PRIMARY KEY,member_id TEXT,package_id TEXT,amount_usd REAL,admin_fee_amount REAL DEFAULT 0,license_amount REAL DEFAULT 0,status TEXT DEFAULT 'pending',activation_done INTEGER DEFAULT 0,product_type TEXT DEFAULT 'package',currency TEXT DEFAULT 'USD',payment_method TEXT DEFAULT 'manual',wbc_leader_coverage_expected INTEGER DEFAULT 0,created_at TEXT,validated_at TEXT,activated_at TEXT,package_expires_at TEXT);
  CREATE TABLE subscription_renewals(id TEXT PRIMARY KEY,member_id TEXT,package_id TEXT,package_order_id TEXT,amount_due REAL,status TEXT DEFAULT 'pending',trio_amount_received REAL,trio_confirmed_at TEXT,updated_at TEXT,created_at TEXT);
  CREATE TABLE compensation_config(key TEXT PRIMARY KEY,value TEXT);
  CREATE TABLE wbc_leader_subscription_coverage(id TEXT PRIMARY KEY,source_order_id TEXT,member_id TEXT,status TEXT,ends_at TEXT);
  CREATE TABLE wbc_leader_dreamiles_schedule(id TEXT PRIMARY KEY,coverage_id TEXT,member_id TEXT,leader_package_id TEXT,source_kind TEXT,eligible_usd_cents INTEGER,due_at TEXT);
  CREATE TABLE email_templates(id TEXT PRIMARY KEY,name TEXT,description TEXT,subject TEXT,body_html TEXT,cta_label TEXT,cta_url TEXT,is_active INTEGER,variables TEXT,updated_at TEXT);
  CREATE TABLE email_config(key TEXT PRIMARY KEY,value TEXT);
  CREATE TABLE email_logs(id INTEGER PRIMARY KEY AUTOINCREMENT,template_id TEXT,recipient_email TEXT,recipient_name TEXT,subject TEXT,status TEXT,resend_id TEXT,error_message TEXT,sent_at TEXT);
  INSERT INTO packages VALUES('pkg-leader-start-v2','START',49,49,'USD',1,49,3,NULL,NULL,1,0,'start');
  INSERT INTO members(id,unique_id,email,first_name,last_name,created_at) VALUES('at','LDR-AT','at@example.com','After','Member','${cutoff}');`);
 const before=f.dump('SELECT * FROM dreamiles_wallet;SELECT * FROM dreamiles_transactions;SELECT * FROM wallets;SELECT * FROM commissions');
 for(const file of ['0121_dreamiles_spend_authority.sql','0122_dreamiles_new_members_acquisition.sql','0127_dreamiles_package_expiry.sql','0128_dreamiles_store.sql','0129_dreamiles_store_rate_pricing.sql','0130_dreamiles_store_offer_rates.sql','0136_luxia_account_link_and_spend.sql'])
  r.run(fs.readFileSync('migrations/'+file,'utf8'));
 assert.equal(f.dump('SELECT * FROM dreamiles_wallet;SELECT * FROM dreamiles_transactions;SELECT * FROM wallets;SELECT * FROM commissions'),before,'migration cannot change historical finances');
 r.run(`INSERT INTO package_orders(id,member_id,package_id,amount_usd,status,activation_done,product_type,currency,payment_method,created_at,validated_at,activated_at,package_expires_at)
  VALUES('decimal-source','at','pkg-leader-start-v2',49,'validated',1,'package','USD','manual','${cutoff}','2026-10-19T00:00:00.000Z','2026-10-19T00:00:00.000Z','2029-10-19T00:00:00.000Z');`);
 f.balance=id=>f.scalar(`SELECT available_minor FROM luxia_dreamiles_available_balances WHERE member_id='${id}'`);
 return f;
}
const link=(f,user,member,email)=>f.raw.run(`INSERT INTO luxia_account_links(id,luxia_user_id,member_id,luxia_email,leader_email,status,linked_at)
 VALUES(?,?,?,?,?,'active',?)`,[`link-${user}`,user,member,email,email,new Date(Date.now()-60000).toISOString()]);
const body=(user,period,key,amount)=>({source:'luxia',luxia_user_id:user,period_id:period,idempotency_key:key,
 source_event_id:'event-'+key,occurred_at:new Date().toISOString(),amount_minor:amount,description:'Synthetic Luxia spend'});
async function main(){
 const SQL=await initSqlJs();
 {
  const f=fixture(SQL);
  assert.equal(f.scalar('SELECT linking_enabled||balance_read_enabled||spending_enabled FROM luxia_dreamiles_control'),'000');
  assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_account_links'),0);assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_dreamiles_authorizations'),0);
  await assert.rejects(()=>api.authorizeLuxiaSpend(f.db,body('legacy-user','legacy','disabled',100)),e=>e.code==='LUXIA_SPENDING_DISABLED');
  f.raw.close();
 }
 {
  const f=fixture(SQL);f.raw.run('UPDATE luxia_dreamiles_control SET linking_enabled=1,balance_read_enabled=1,spending_enabled=1');
  link(f,'legacy-user','a','alice@example.com');link(f,'decimal-user','at','at@example.com');
  assert.equal((await api.readLuxiaBalance(f.db,{luxia_user_id:'legacy-user'})).available_minor,10000);
  assert.equal((await api.readLuxiaBalance(f.db,{luxia_user_id:'decimal-user'})).available_minor,4900);
  assert.equal((await api.readLuxiaBalance(f.db,{luxia_user_id:'decimal-user'})).period_id,'new-members-20261018T155619Z');

  const decimal=body('decimal-user','new-members-20261018T155619Z','decimal-spend',2234);
  const auth=await api.authorizeLuxiaSpend(f.db,decimal);assert.equal(auth.authorized,true);assert.equal(auth.available_minor,2666);
  const replay=await api.authorizeLuxiaSpend(f.db,decimal);assert.equal(replay.authorization_id,auth.authorization_id);assert.equal(replay.already_processed,true);
  await assert.rejects(()=>api.authorizeLuxiaSpend(f.db,{...decimal,amount_minor:2235}),e=>e.code==='IDEMPOTENCY_CONFLICT');
  const confirmed=await api.confirmLuxiaSpend(f.db,{source:'luxia',luxia_user_id:'decimal-user',period_id:decimal.period_id,authorization_id:auth.authorization_id});
  assert.equal(confirmed.confirmed,true);assert.equal(f.balance('at'),2666);assert.equal(f.scalar('SELECT SUM(amount_minor) FROM luxia_dreamiles_decimal_allocations'),2234);
  const confirmedAgain=await api.confirmLuxiaSpend(f.db,{source:'luxia',luxia_user_id:'decimal-user',period_id:decimal.period_id,authorization_id:auth.authorization_id});
  assert.equal(confirmedAgain.transaction_id,confirmed.transaction_id);assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_dreamiles_postings'),1);
  const refundBody={...body('decimal-user',decimal.period_id,'decimal-refund',1234),authorization_id:auth.authorization_id};
  const refunded=await api.refundLuxiaSpend(f.db,refundBody);assert.equal(refunded.refunded,true);assert.equal(f.balance('at'),3900);
  assert.equal((await api.refundLuxiaSpend(f.db,refundBody)).already_refunded,true);assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_dreamiles_postings'),2);
  const holds=await Promise.all([
   api.authorizeLuxiaSpend(f.db,body('decimal-user',decimal.period_id,'decimal-hold-a',3000)),
   api.authorizeLuxiaSpend(f.db,body('decimal-user',decimal.period_id,'decimal-hold-b',3000)),
  ]);
  assert.equal(holds.filter(item=>item.authorized).length,1,'concurrent holds cannot overspend');
  const held=holds.find(item=>item.authorized);
  const cancelled=await api.cancelLuxiaSpend(f.db,{source:'luxia',luxia_user_id:'decimal-user',period_id:decimal.period_id,authorization_id:held.authorization_id});
  assert.equal(cancelled.cancelled,true);assert.equal(f.balance('at'),3900,'cancellation releases without debit');

  await assert.rejects(()=>api.authorizeLuxiaSpend(f.db,body('legacy-user','legacy','legacy-fraction',1)),e=>e.code==='LEGACY_DREAMILES_WHOLE_UNITS_ONLY');
  const legacy=await api.authorizeLuxiaSpend(f.db,body('legacy-user','legacy','legacy-spend',3000));assert.equal(legacy.authorized,true);
  await api.confirmLuxiaSpend(f.db,{source:'luxia',luxia_user_id:'legacy-user',period_id:'legacy',authorization_id:legacy.authorization_id});
  assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),70);assert.equal(f.balance('a'),7000);
  assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE type='luxia_spend'"),1);

  const large=await api.authorizeLuxiaSpend(f.db,body('legacy-user','legacy','insufficient',8000));assert.equal(large.authorized,false);
  await api.refundLuxiaSpend(f.db,{...body('legacy-user','legacy','legacy-refund',1000),authorization_id:legacy.authorization_id});
  assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),80);
  assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE type='luxia_refund'"),1);
  assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_sync_outbox'),1,'new authoritative spends never use the legacy Luxia outbox');
  f.raw.close();
 }
 {
  const f=fixture(SQL);f.raw.run('UPDATE luxia_dreamiles_control SET linking_enabled=1,balance_read_enabled=1');
  const secret='test-partner-key',id='challenge-test',code='123456';
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`${id}:${code}:${secret}`));
  const hex=Array.from(new Uint8Array(hash)).map(b=>b.toString(16).padStart(2,'0')).join('');
  f.raw.run(`INSERT INTO luxia_link_challenges(id,luxia_user_id,luxia_email,member_id,leader_email,code_hash,expires_at)
   VALUES(?,?,?,?,?,?,?)`,[id,'late-user','bob@luxia.test','b','bob@example.com',hex,new Date(Date.now()+600000).toISOString()]);
  await assert.rejects(()=>api.confirmLuxiaLink(f.db,{luxia_user_id:'late-user',challenge_id:id,code:'000000'},secret),e=>e.code==='INVALID_LINK_CODE');
  const linked=await api.confirmLuxiaLink(f.db,{luxia_user_id:'late-user',challenge_id:id,code},secret);assert.equal(linked.link_status,'active');assert.equal(linked.balance.available_minor,0);
  assert.equal((await api.confirmLuxiaLink(f.db,{luxia_user_id:'late-user',challenge_id:id,code},secret)).already_confirmed,true);
  f.raw.close();
 }
 {
  const f=fixture(SQL),app=new Hono();app.route('/api/dreamiles',dreamilesAuthority);
  const request=(path,data,secret)=>app.request('/api/dreamiles/'+path,{method:'POST',headers:{'content-type':'application/json',...(secret?{'x-leader-network-secret':secret}:{})},body:JSON.stringify(data)},
   {DB:f.db,LEADER_NETWORK_SECRET:'test-partner-key'});
  assert.equal((await request('link/status',{luxia_user_id:'x'})).status,401);
  const status=await request('link/status',{luxia_user_id:'x'},'test-partner-key');assert.equal(status.status,200);assert.equal((await status.json()).link_status,'unverified');
  assert.equal((await request('balance',{luxia_user_id:'x'},'test-partner-key')).status,503);
  assert.equal((await request('authorize-spend',body('x','legacy','http',100),'test-partner-key')).status,503);
  f.raw.close();
 }
 console.log('Luxia DreamMiles integration: PASS (linking, dual cohorts, minor units, holds, capture, refund, idempotence; no network)');
}
main().catch(e=>{console.error(e);process.exit(1)});
