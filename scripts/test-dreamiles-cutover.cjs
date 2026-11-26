// Isolated tests only. Never reads secrets, production snapshots or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');
const initSqlJs = require('sql.js');
const { Hono } = require('hono');
globalThis.crypto ||= require('node:crypto').webcrypto;
globalThis.fetch = async () => { throw new Error('NETWORK_FORBIDDEN_IN_TESTS'); };
function load(file) {
  const code=esbuild.buildSync({entryPoints:[file],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
  const mod=new Module(file,module); mod.filename=file;mod.paths=module.paths;mod._compile(code,file);return mod.exports;
}
const helpers=load('src/lib/dreamiles.ts');
const inbound=load('src/routes/luxia-sync.ts');
const {processLuxiaOutbox}=load('src/lib/mlm.ts');
const oldMigration=fs.readFileSync('migrations/0010_dreamiles_wallet.sql','utf8').split('-- 3. Ajouter')[0];
const safetyMigration=fs.readFileSync('migrations/0120_dreamiles_cutover_safety.sql','utf8');
function adapter(raw) {
  return {
    prepare(query) { let args=[];return {
      query,get args(){return args}, bind(...a){args=a;return this},
      async first(){const s=raw.prepare(query);try{s.bind(args);return s.step()?s.getAsObject():null}finally{s.free()}},
      async all(){const s=raw.prepare(query),results=[];try{s.bind(args);while(s.step())results.push(s.getAsObject());return {results}}finally{s.free()}},
      async run(){raw.run(query,args);return {success:true,meta:{changes:raw.getRowsModified()}}}
    }},
    async batch(statements) {raw.run('BEGIN');try{for(const s of statements)raw.run(s.query,s.args);raw.run('COMMIT');return []}catch(e){raw.run('ROLLBACK');throw e}}
  };
}
function createFixture(SQL) {
   const raw=new SQL.Database();
   raw.run(`PRAGMA foreign_keys=ON;
     CREATE TABLE members(id TEXT PRIMARY KEY,unique_id TEXT UNIQUE,email TEXT UNIQUE,password_hash TEXT,first_name TEXT,last_name TEXT,
       sponsor_id TEXT,member_status TEXT,current_rank TEXT,license_active INTEGER,in_holding_tank INTEGER,registration_method TEXT,
       account_status TEXT,luxia_member_id TEXT,wallet_balance REAL DEFAULT 0,created_at TEXT DEFAULT CURRENT_TIMESTAMP,updated_at TEXT);
     CREATE TABLE wallets(id TEXT PRIMARY KEY,member_id TEXT UNIQUE REFERENCES members(id),balance REAL,total_earned REAL,total_withdrawn REAL);
     CREATE TABLE commissions(id TEXT PRIMARY KEY,amount REAL);
     CREATE TABLE system_config(key TEXT PRIMARY KEY,value TEXT,updated_at TEXT);
     INSERT INTO members(id,unique_id,email,wallet_balance) VALUES ('a','LDR1','alice@example.com',37),('b','LDR2','bob@example.com',91);
     INSERT INTO wallets VALUES ('usd-a','a',37,70,33),('usd-b','b',91,100,9);
     INSERT INTO commissions VALUES ('commission-1',149.90);
   `);
   raw.run(oldMigration);
   raw.run(fs.readFileSync('migrations/0097_dreamiles_idempotency.sql','utf8'));
   raw.run(fs.readFileSync('migrations/0109_luxia_sync_outbox.sql','utf8'));
   raw.run(`INSERT INTO dreamiles_wallet(id,member_id,dreamiles,total_earned) VALUES ('wa','a',100,100),('wb','b',0,0);
     INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles,usd_amount,status,idempotency_key)
     VALUES ('old-credit','a','credit',100,100,'completed','old-credit-key');`);
   const before=raw.exec('SELECT * FROM dreamiles_wallet');
   raw.run(safetyMigration);
   assert.deepEqual(raw.exec('SELECT * FROM dreamiles_wallet'),before,'migration must not reset any wallet');
   return {raw,db:adapter(raw),scalar(sql){return raw.exec(sql)[0]?.values[0][0]},dump(sql){return JSON.stringify(raw.exec(sql))}};
}
async function main() {
 const SQL=await initSqlJs();
 const fixture=()=>createFixture(SQL);
 const event=(key,amount=25,action='credit',email='alice@example.com')=>({email,dreamiles:amount,action,idempotency_key:key});
 const approval=async(db,extra={})=>({periodId:'dreamiles-v2-test-only',cutoverAt:new Date().toISOString(),
   previewDigest:(await helpers.previewDreamilesCutover(db)).preview_digest,
   operatorReference:'test-operator-approval',backupReference:'private-test-backup-reference',
   luxiaConfirmation:'test-luxia-maintenance-confirmed',producersStopped:true,...extra});

 // Inbound: strict shape, exact replay and collision detection, concurrent retry.
 {
   const f=fixture(),{raw,db}=f;
   const first=await inbound.receiveLuxiaDreamiles(db,event('evt-1'));
   assert.equal(first.dreamiles_balance,125);
   const second=await inbound.receiveLuxiaDreamiles(db,event('evt-1'));
   assert.equal(second.already_processed,true);assert.equal(second.transaction_id,first.transaction_id);
   await assert.rejects(()=>inbound.receiveLuxiaDreamiles(db,event('evt-1',26)),e=>e.code==='IDEMPOTENCY_CONFLICT');
   await assert.rejects(()=>inbound.receiveLuxiaDreamiles(db,event('evt-1',25,'credit','bob@example.com')),e=>e.code==='IDEMPOTENCY_CONFLICT');
   for(const e of [event('',1),event('decimal',1.1),event('unsafe',Number.MAX_SAFE_INTEGER+1),event('zero',0),{...event('v2',1),period_id:'new-period'}])
     await assert.rejects(()=>inbound.receiveLuxiaDreamiles(db,e));
   const pair=await Promise.all([inbound.receiveLuxiaDreamiles(db,event('evt-concurrent')),inbound.receiveLuxiaDreamiles(db,event('evt-concurrent'))]);
   assert.equal(pair.filter(r=>r.already_processed).length,1);
   assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),150);
   assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_sync_outbox'),1,'inbound events never loop to Luxia');
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_inbound_receipts'),2);
   raw.close();
 }
 // Two concurrent 80-DM debits against 100 DM: exactly one may succeed.
 {
   const f=fixture();
   const results=await Promise.allSettled([inbound.receiveLuxiaDreamiles(f.db,event('debit-a',80,'debit')),inbound.receiveLuxiaDreamiles(f.db,event('debit-b',80,'debit'))]);
   assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
   assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),20);
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_inbound_receipts'),1);
   assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE type='conversion'"),1);
   await assert.rejects(()=>inbound.receiveLuxiaDreamiles(f.db,event('expiry-too-large',21,'expiry')),e=>e.code==='INSUFFICIENT_BALANCE');
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_inbound_receipts'),1,'failed expiry leaves no receipt');
   f.raw.close();
 }
 // Failure after journal insertion rolls back every write, including new account.
 {
   const f=fixture();
   f.raw.run("CREATE TRIGGER fail_credit BEFORE UPDATE ON dreamiles_wallet BEGIN SELECT RAISE(ABORT,'injected failure'); END;");
   await assert.rejects(()=>inbound.receiveLuxiaDreamiles(f.db,event('failure',30,'credit','new@example.com')),/injected failure/);
   assert.equal(f.scalar("SELECT COUNT(*) FROM members WHERE email='new@example.com'"),0);
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_inbound_receipts'),0);
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_transactions'),1);
   f.raw.run('DROP TRIGGER fail_credit');
   const r=await inbound.receiveLuxiaDreamiles(f.db,event('new-account',30,'credit','new@example.com'));
   assert.equal(r.dreamiles_balance,30);
   assert.equal(f.scalar("SELECT COUNT(*) FROM members WHERE registration_method='luxia_sync'"),1);
   f.raw.close();
 }
 // HTTP auth, body/header compatibility, no credentials exposed.
 {
   const f=fixture(),app=new Hono();app.post('/sync',inbound.handleLuxiaSync);
   const request=(body,headers={})=>app.request('/sync',{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)}, {DB:f.db,LEADER_NETWORK_SECRET:'test-only-secret'});
   assert.equal((await request(event('http'))).status,401);
   assert.equal((await request({...event('http'),secret:'wrong'},{'x-leader-network-secret':'test-only-secret'})).status,401);
   assert.equal((await request({...event('http'),secret:'test-only-secret'})).status,200);
   assert.equal((await request(event('http'),{'x-leader-network-secret':'test-only-secret'})).status,200);
   await helpers.pauseDreamilesForCutover(f.db,true);
   const paused=await request({...event('paused'),secret:'test-only-secret'});
   assert.equal(paused.status,503);assert.equal((await paused.json()).code,'DREAMILES_MAINTENANCE');
   f.raw.close();
 }
 // Cutover: all historical wallets zero, USD untouched, history preserved,
 // old queues retired (not deleted), replay idempotent, reopening impossible.
 {
   const f=fixture(),{db,raw}=f;
   const financialBefore=f.dump('SELECT * FROM wallets;SELECT * FROM commissions;SELECT id,wallet_balance FROM members');
   const oldJournal=f.dump("SELECT * FROM dreamiles_transactions WHERE id='old-credit'");
   const oldQueue=f.dump('SELECT id,status,attempts,idempotency_key FROM luxia_sync_outbox');
   const beforePause=await approval(db);
   await assert.rejects(()=>helpers.applyDreamilesCutover(db,beforePause),e=>e.code==='NOT_PAUSED');
   await assert.rejects(()=>helpers.pauseDreamilesForCutover(db,false),e=>e.code==='PRODUCERS_NOT_STOPPED');
   await helpers.pauseDreamilesForCutover(db,true);
   assert.equal((await helpers.previewDreamilesCutover(db)).phase,'paused');
   assert.throws(()=>raw.run("UPDATE dreamiles_wallet SET dreamiles=dreamiles+1 WHERE member_id='a'"),/DREAMILES_MAINTENANCE/);
   assert.throws(()=>raw.run("INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles) VALUES ('late','a','credit',1)"),/DREAMILES_MAINTENANCE/);
   const a=await approval(db);
   const done=await helpers.applyDreamilesCutover(db,a);assert.equal(done.already_completed,false);
   assert.equal(f.scalar('SELECT SUM(dreamiles) FROM dreamiles_wallet'),0);
   assert.equal(f.scalar("SELECT phase FROM dreamiles_control"),'reset_complete');
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_cutover_wallets'),2);
   assert.equal(f.scalar('SELECT SUM(dreamiles) FROM dreamiles_transactions'),0);
   assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_sync_outbox WHERE retired_at IS NOT NULL'),1);
   assert.equal(f.dump('SELECT id,status,attempts,idempotency_key FROM luxia_sync_outbox'),oldQueue);
   assert.equal(f.dump("SELECT * FROM dreamiles_transactions WHERE id='old-credit'"),oldJournal);
   assert.equal(f.dump('SELECT * FROM wallets;SELECT * FROM commissions;SELECT id,wallet_balance FROM members'),financialBefore);
   assert.equal((await helpers.applyDreamilesCutover(db,a)).already_completed,true);
   await assert.rejects(()=>helpers.applyDreamilesCutover(db,{...a,luxiaConfirmation:'different-confirmation'}),e=>e.code==='CUTOVER_CONFLICT');
   assert.throws(()=>raw.run("UPDATE dreamiles_control SET phase='legacy'"),/Invalid Dreamiles/);
   assert.throws(()=>raw.run('DELETE FROM dreamiles_control'),/cannot be deleted/);
   assert.throws(()=>raw.run('UPDATE luxia_sync_outbox SET retired_at=NULL'),/immutable/);
   assert.throws(()=>raw.run("UPDATE dreamiles_transactions SET dreamiles=500 WHERE id='old-credit'"),/DREAMILES_MAINTENANCE/);
   raw.run("UPDATE system_config SET value='1' WHERE key='luxia_sync_delivery_enabled'");
   assert.deepEqual(await processLuxiaOutbox({DB:db,LUXIA_API_URL:'https://invalid.example',LEADER_NETWORK_SECRET:'test-only-secret'}),{confirmed:0,reviewed:0,retried:0});
   assert.equal((await helpers.previewDreamilesCutover(db)).mismatched_wallets,0);
   raw.close();
 }
 // Failure midway through reset rolls back the ENTIRE reset and snapshot.
 {
   const f=fixture();await helpers.pauseDreamilesForCutover(f.db,true);
   f.raw.run("CREATE TRIGGER injected_reset_error BEFORE INSERT ON dreamiles_transactions WHEN NEW.type='cutover_reset' AND NEW.member_id='b' BEGIN SELECT RAISE(ABORT,'injected reset failure'); END;");
   const a=await approval(f.db);
   await assert.rejects(()=>helpers.applyDreamilesCutover(f.db,a),/injected reset failure/);
   assert.equal(f.scalar("SELECT phase FROM dreamiles_control"),'paused');
   assert.equal(f.scalar('SELECT SUM(dreamiles) FROM dreamiles_wallet'),100);
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_cutovers'),0);
   assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_cutover_wallets'),0);
   assert.equal(f.scalar('SELECT COUNT(*) FROM luxia_sync_outbox WHERE retired_at IS NOT NULL'),0);
   f.raw.close();
 }
 // Stale preview, unconfirmed delivery and wallet/ledger mismatch fail closed.
 {
   const f=fixture();await helpers.pauseDreamilesForCutover(f.db,true);const a=await approval(f.db);
   f.raw.run("UPDATE luxia_sync_outbox SET attempts=attempts+1");
   await assert.rejects(()=>helpers.applyDreamilesCutover(f.db,a),e=>e.code==='STALE_PREVIEW');f.raw.close();
   const g=fixture();g.raw.run("UPDATE luxia_sync_outbox SET status='processing'");await helpers.pauseDreamilesForCutover(g.db,true);
   const ga=await approval(g.db);await assert.rejects(()=>helpers.applyDreamilesCutover(g.db,ga),/Outstanding delivery/);g.raw.close();
   const h=fixture();h.raw.run("UPDATE dreamiles_wallet SET dreamiles=99 WHERE member_id='a'");await helpers.pauseDreamilesForCutover(h.db,true);
   const ha=await approval(h.db);await assert.rejects(()=>helpers.applyDreamilesCutover(h.db,ha),/ledger mismatch/);h.raw.close();
 }
 console.log('Dreamiles safety: PASS (isolated SQLite + HTTP, no production data or network)');
}
module.exports={createFixture,adapter,load};
if(require.main===module) main().catch(e=>{console.error(e);process.exit(1)});
