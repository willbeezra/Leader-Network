// Synthetic in-memory D1/HTTP contract tests. No production, secrets or network.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const initSqlJs=require('sql.js');
const {Hono}=require('hono');
const {createFixture,load}=require('./test-dreamiles-cutover.cjs');
const cutover=load('src/lib/dreamiles.ts');
const api=load('src/lib/dreamiles-spend.ts');
const {dreamilesAuthority}=load('src/routes/dreamiles-authority.ts');
const schema=fs.readFileSync('migrations/0121_dreamiles_spend_authority.sql','utf8');
const PERIOD='dreamiles-authority-test-period';
const envelope={period_id:PERIOD,email:'alice@example.com',source:'luxia'};
const lookup=(id,extra={})=>({...envelope,authorization_id:id,...extra});
const event=(key,dm=30,extra={})=>({...envelope,idempotency_key:key,source_event_id:`business-${key}`,occurred_at:new Date().toISOString(),dreamiles:dm,...extra});
async function main(){
 const SQL=await initSqlJs();
 async function fixture({enabled=true,funding=100}={}){
   const f=createFixture(SQL);
   const before=f.dump('SELECT * FROM wallets;SELECT * FROM commissions;SELECT * FROM dreamiles_wallet');
   f.raw.run(schema);
   assert.equal(f.dump('SELECT * FROM wallets;SELECT * FROM commissions;SELECT * FROM dreamiles_wallet'),before,'authority schema does not alter finances');
   assert.equal(f.scalar('SELECT enabled FROM dreamiles_authority_control'),0);
   await cutover.pauseDreamilesForCutover(f.db,true);
   const T0=new Date().toISOString();
   await cutover.applyDreamilesCutover(f.db,{periodId:PERIOD,cutoverAt:T0,previewDigest:(await cutover.previewDreamilesCutover(f.db)).preview_digest,
     operatorReference:'isolated-test-operator',backupReference:'isolated-test-backup',luxiaConfirmation:'isolated-test-peer-ready',producersStopped:true});
   let clock=Math.floor(Date.now()/1000);
   f.raw.create_function('unixepoch',()=>clock);
   f.advance=(seconds)=>{clock+=seconds};
   f.T0=T0;
   f.raw.run("UPDATE dreamiles_authority_control SET enabled=1,period_id=?,peer_ready_reference='isolated-ready-peer',security_ready_reference='isolated-security-check'",[PERIOD]);
   // Test fixture funding through the same atomic posting triggers. This is NOT
   // an exposed credit endpoint or a script that may be run on production.
   if(funding)f.raw.run(`INSERT INTO dreamiles_authority_postings
     (id,period_id,source,member_id,kind,idempotency_key,source_event_id,occurred_at,payload_hash,delta,description)
     VALUES('test-funding',?,'leader','a','credit','fixture-credit','fixture-credit-event',?,'fixture-hash',?,'isolated funding')`,[PERIOD,T0,funding]);
   if(!enabled)f.raw.run('UPDATE dreamiles_authority_control SET enabled=0');
   f.balance=()=>f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'");
   f.available=()=>f.scalar("SELECT available_balance FROM dreamiles_authority_balances WHERE member_id='a'");
   f.financial=()=>f.dump('SELECT * FROM wallets;SELECT * FROM commissions;SELECT id,wallet_balance FROM members');
   return f;
 }
 // Deny by default, authenticate before touching D1, validate scope and period.
 {
   const f=await fixture({enabled:false}),app=new Hono();app.route('/api/dreamiles',dreamilesAuthority);
   const request=(path,body,headers={},env={DB:f.db,LEADER_NETWORK_SECRET:'test-partner-key'})=>app.request(`/api/dreamiles/${path}`,
     {method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)},env);
   for(const path of ['authorize-spend','confirm-spend','cancel-spend','spend-status','refund']){
     const r=await request(path,event('denied'),{Authorization:'Bearer not-a-partner-key'});
     assert.equal(r.status,401);
   }
   const h={'x-leader-network-secret':'test-partner-key'};
   assert.equal((await request('authorize-spend',event('disabled'),h)).status,503);
   assert.equal((await request('authorize-spend',event('no-secret'),h,{DB:f.db})).status,401);
   f.raw.run('UPDATE dreamiles_authority_control SET enabled=1');
   const invalids=[
     [{...event('bad'),period_id:undefined},400,'PERIOD_REQUIRED'],
     [event('bad',30,{period_id:'old-period'}),409,'STALE_PERIOD'],
     [event('bad',30,{source:'leader'}),401,'INVALID_SOURCE'],
     [event('bad',30,{occurred_at:'2000-01-01T00:00:00.000Z'}),409,'STALE_EVENT'],
     [event('bad',30,{occurred_at:new Date(Date.now()+600000).toISOString()}),409,'FUTURE_EVENT'],
     [event('bad',1.1),400,'INVALID_AMOUNT'],
     [event('bad',30,{email:'missing@example.com'}),404,'MEMBER_NOT_FOUND'],
     [event('bad',30,{source_event_id:undefined}),400,'INVALID_SOURCE_EVENT_ID']
   ];
   for(const [body,status,code] of invalids){const r=await request('authorize-spend',body,h);assert.equal(r.status,status);assert.equal((await r.json()).code,code)}
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_spend_authorizations'),0);
   const good=await request('authorize-spend',event('http-valid'),h);assert.equal(good.status,200);assert.equal((await good.json()).authorized,true);
   f.raw.close();
 }
 // Concurrent holds are atomically limited, even across leader/luxia sources.
 {
   const f=await fixture(),before=f.financial();
   const [one,two]=await Promise.all([api.authorizeSpend(f.db,event('hold-a',80)),api.authorizeSpend(f.db,event('hold-b',80,{source:'leader'}),'leader')]);
   assert.equal([one,two].filter(r=>r.authorized).length,1);
   assert.equal(f.available(),20);assert.equal(f.balance(),100,'hold is not a debit');
   const refused=one.authorized?two:one;
   assert.equal(refused.reason,'INSUFFICIENT_BALANCE');
   assert.equal(f.financial(),before,'no USD or commission writes');
   f.raw.close();
 }
 // Same key cannot change amount, owner or business source, and the same event
 // cannot be authorized again under a different key. Lost responses use status.
 {
   const f=await fixture(),body=event('stable',30);
   const results=await Promise.all([api.authorizeSpend(f.db,body),api.authorizeSpend(f.db,body)]);
   assert.equal(results[0].authorization_id,results[1].authorization_id);assert.equal(f.available(),70);
   const id=results[0].authorization_id;
   for(const changed of [{dreamiles:31},{email:'bob@example.com'},{source_event_id:'changed'}])
     await assert.rejects(()=>api.authorizeSpend(f.db,{...body,...changed}),e=>e.code==='IDEMPOTENCY_CONFLICT');
   await assert.rejects(()=>api.authorizeSpend(f.db,{...body,idempotency_key:'new-key'}),e=>e.code==='SOURCE_EVENT_CONFLICT');
   const status=await api.getSpendStatus(f.db,{...envelope,idempotency_key:'stable'});
   assert.equal(status.authorization_id,id);assert.equal(status.status,'authorized');
   assert.equal((await api.getSpendStatus(f.db,lookup(id,{email:'bob@example.com'}))).status,'unknown');
   await assert.rejects(()=>api.confirmSpend(f.db,lookup(id,{email:'bob@example.com'})),e=>e.code==='AUTHORIZATION_NOT_FOUND');
   assert.equal((await api.getSpendStatus(f.db,lookup('unrecognised'))).status,'unknown');
   assert.equal(f.balance(),100);f.raw.close();
 }
 // Capture is idempotent, never double-enqueued to Luxia, with immutable journal.
 {
   const f=await fixture(),before=f.financial();
   const a=await api.authorizeSpend(f.db,event('capture',80));
   const results=await Promise.all([api.confirmSpend(f.db,lookup(a.authorization_id)),api.confirmSpend(f.db,lookup(a.authorization_id))]);
   assert(results.every(r=>r.confirmed));assert.equal(results[0].transaction_id,results[1].transaction_id);
   assert.equal(f.balance(),20);assert.equal(f.available(),20);
   assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE type='authority_spend'"),1);
   assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_sync_outbox'),1,'only archived legacy credit remains');
   const cancel=await api.cancelSpend(f.db,lookup(a.authorization_id));assert.equal(cancel.cancelled,false);assert.equal(cancel.reason,'ALREADY_CONFIRMED');
   const status=await api.getSpendStatus(f.db,lookup(a.authorization_id));assert.equal(status.status,'confirmed');assert.equal(status.transaction_id,results[0].transaction_id);
   assert.equal(f.financial(),before);f.raw.close();
 }
 // Release/capture races settle once; late confirmation cannot consume funds
 // already released by expiry, even without a scheduler cleaning old rows.
 {
   const f=await fixture();
   const a=await api.authorizeSpend(f.db,event('expiry',80));
   assert.equal(Date.parse(a.expires_at)-f.scalar('SELECT created_at FROM dreamiles_spend_authorizations')*1000,300000);
   f.advance(300);
   assert.equal(f.available(),100);
   assert.equal((await api.getSpendStatus(f.db,lookup(a.authorization_id))).status,'expired');
   assert.equal((await api.confirmSpend(f.db,lookup(a.authorization_id))).reason,'EXPIRED');
   assert.equal((await api.cancelSpend(f.db,lookup(a.authorization_id))).already_expired,true);
   const b=await api.authorizeSpend(f.db,event('cancel',50));
   assert.equal((await api.cancelSpend(f.db,lookup(b.authorization_id))).cancelled,true);
   assert.equal((await api.cancelSpend(f.db,lookup(b.authorization_id))).cancelled,true);
   assert.equal((await api.confirmSpend(f.db,lookup(b.authorization_id))).reason,'CANCELLED');
   const c=await api.authorizeSpend(f.db,event('race',50));
   const race=await Promise.all([api.confirmSpend(f.db,lookup(c.authorization_id)),api.cancelSpend(f.db,lookup(c.authorization_id))]);
   const state=await api.getSpendStatus(f.db,lookup(c.authorization_id));
   assert(['confirmed','cancelled'].includes(state.status));
   assert.equal(f.balance(),state.status==='confirmed'?50:100);
   assert(!(race[0].confirmed && race[1].cancelled));f.raw.close();
 }
 // Durable insufficient-balance decisions do not become a fresh hold on retry.
 {
   const f=await fixture(),aBody=event('takes-all',100),deniedBody=event('denied',1);
   const a=await api.authorizeSpend(f.db,aBody),denied=await api.authorizeSpend(f.db,deniedBody);
   assert.equal(denied.authorized,false);await api.cancelSpend(f.db,lookup(a.authorization_id));
   const retry=await api.authorizeSpend(f.db,deniedBody);assert.equal(retry.authorized,false);assert.equal(retry.authorization_id,denied.authorization_id);
   assert.equal((await api.getSpendStatus(f.db,lookup(denied.authorization_id))).status,'rejected');f.raw.close();
 }
 // Refunds need a captured authorization, respect ownership and atomically cap
 // the aggregate. A response lost after commit is safely recoverable by retry.
 {
   const f=await fixture(),before=f.financial();
   const a=await api.authorizeSpend(f.db,event('refund-source',80));
   const rbody={...event('refund-1',50),authorization_id:a.authorization_id};
   assert.equal((await api.refundSpend(f.db,rbody)).reason,'NOT_CONFIRMED');
   await api.confirmSpend(f.db,lookup(a.authorization_id));
   const rbody2={...event('refund-2',50),authorization_id:a.authorization_id};
   const refunds=await Promise.all([api.refundSpend(f.db,rbody),api.refundSpend(f.db,rbody2)]);
   assert.equal(refunds.filter(r=>r.refunded).length,1);assert.equal(f.balance(),70);
   const success=refunds.find(r=>r.refunded),successfulBody=refunds[0].refunded?rbody:rbody2;
   const replay=await api.refundSpend(f.db,successfulBody);assert.equal(replay.already_refunded,true);assert.equal(replay.transaction_id,success.transaction_id);
   await assert.rejects(()=>api.refundSpend(f.db,{...successfulBody,dreamiles:49}),e=>e.code==='IDEMPOTENCY_CONFLICT');
   const last=await api.refundSpend(f.db,{...event('refund-rest',30),authorization_id:a.authorization_id});assert.equal(last.refunded,true);assert.equal(last.remaining_refundable,0);
   assert.equal(f.balance(),100);assert.equal(f.available(),100);
   assert.equal((await api.refundSpend(f.db,{...event('refund-over',1),authorization_id:a.authorization_id})).reason,'EXCEEDS_REMAINING');
   assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE type='authority_refund'"),2);
   assert.equal(f.financial(),before);f.raw.close();
 }
 // Failures in capture/refund must roll back posting, journal, balance AND state.
 {
   const f=await fixture();
   const a=await api.authorizeSpend(f.db,event('rollback',40));
   f.raw.run("CREATE TRIGGER injected_error BEFORE UPDATE ON dreamiles_wallet BEGIN SELECT RAISE(ABORT,'injected wallet failure'); END");
   await assert.rejects(()=>api.confirmSpend(f.db,lookup(a.authorization_id)),/injected wallet failure/);
   assert.equal(f.balance(),100);assert.equal(f.available(),60);
   assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_authority_postings WHERE kind='spend'"),0);
   assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE type='authority_spend'"),0);
   f.raw.run('DROP TRIGGER injected_error');await api.confirmSpend(f.db,lookup(a.authorization_id));
   f.raw.run("CREATE TRIGGER injected_refund_error BEFORE UPDATE OF refunded_amount ON dreamiles_spend_authorizations BEGIN SELECT RAISE(ABORT,'injected refund failure'); END");
   await assert.rejects(()=>api.refundSpend(f.db,{...event('refund-fails',20),authorization_id:a.authorization_id}),/injected refund failure/);
   assert.equal(f.balance(),60);assert.equal(f.scalar("SELECT refunded_amount FROM dreamiles_spend_authorizations"),0);
   assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE type='authority_refund'"),0);f.raw.close();
 }
 // HTTP workflow, including a deliberately ignored successful confirmation
 // response: polling and exact retries recover without another financial write.
 {
   const f=await fixture(),app=new Hono();app.route('/api/dreamiles',dreamilesAuthority);
   const request=async(path,body)=>{
     const r=await app.request(`/api/dreamiles/${path}`,{method:'POST',headers:{
       'Content-Type':'application/json','x-leader-network-secret':'test-partner-key'},body:JSON.stringify(body)},
       {DB:f.db,LEADER_NETWORK_SECRET:'test-partner-key'});
     return {status:r.status,body:await r.json()};
   };
   const start=await request('authorize-spend',event('http-workflow',40));assert.equal(start.status,200);
   const id=start.body.authorization_id;
   const wrong=await request('confirm-spend',lookup(id,{email:'bob@example.com'}));assert.equal(wrong.status,404);
   await request('confirm-spend',lookup(id)); // simulate loss of this response
   const polled=await request('spend-status',lookup(id));assert.equal(polled.body.status,'confirmed');
   const retry=await request('confirm-spend',lookup(id));assert.equal(retry.body.already_confirmed,true);
   assert.equal(retry.body.transaction_id,polled.body.transaction_id);assert.equal(f.balance(),60);
   assert.equal((await request('cancel-spend',lookup(id))).body.reason,'ALREADY_CONFIRMED');
   const refund={...event('http-refund',20),authorization_id:id};
   const returned=await request('refund',refund);assert.equal(returned.body.refunded,true);
   const again=await request('refund',refund);assert.equal(again.body.already_refunded,true);assert.equal(f.balance(),80);
   assert.equal((await request('refund',{...event('http-over',21),authorization_id:id})).body.reason,'EXCEEDS_REMAINING');
   f.raw.close();
 }
 // Legacy writes stay blocked even while authority is enabled; no accidental
 // reopening of old conversions, old webhook, old outbox or admin credits.
 {
   const f=await fixture();
   for(const sql of ["UPDATE dreamiles_wallet SET dreamiles=dreamiles+1 WHERE member_id='a'",
     "INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles) VALUES('legacy-late','a','credit',1)",
     "UPDATE luxia_sync_outbox SET status='processing'",
     "DELETE FROM dreamiles_transactions WHERE id='old-credit'"])
     assert.throws(()=>f.raw.run(sql),/DREAMILES_MAINTENANCE/);
   f.raw.run('UPDATE dreamiles_authority_control SET enabled=0');
   await assert.rejects(()=>api.authorizeSpend(f.db,event('disabled-after-ready')),e=>e.code==='DREAMILES_AUTHORITY_DISABLED');
   f.raw.close();
 }
 console.log('Dreamiles authority: PASS (5 endpoints, atomic holds/capture/refund, replay/races, no production or network)');
}
main().catch(e=>{console.error(e);process.exit(1)});
