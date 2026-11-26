// Isolated synthetic data only: no credentials, production database or network.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const initSqlJs=require('sql.js');
const {createFixture,load}=require('./test-dreamiles-cutover.cjs');
const acquisition=load('src/lib/dreamiles-acquisition.ts');
const store=load('src/lib/dreamiles-store.ts');
const synex=load('src/lib/synex-dreamiles.ts');
const cutoff='2026-10-18T15:56:19.000Z';
const paid='2026-10-19T12:00:00.000Z';
const tiers=[['start',49,49,1000,4900,4900],['access',199,99,1000,19900,9900],
 ['essentiel',349,149,1000,34900,14900],['prestige',949,149,1500,142350,22350],['infinity',1499,149,2000,299800,29800]];
const pid=tier=>'pkg-leader-'+tier+'-v2';
function fixture(SQL,beforeMigration=()=>{}){
 const f=createFixture(SQL),r=f.raw;
 r.run(`UPDATE members SET created_at='2026-10-17 00:00:00';
 CREATE TABLE packages(id TEXT PRIMARY KEY,name TEXT,price_usd REAL,price_monthly REAL,currency TEXT DEFAULT 'USD',dreamiles_rate REAL,dreamiles_per_payment INTEGER,duration_years INTEGER,deleted_at TEXT,price_eur REAL,is_active INTEGER DEFAULT 1,display_order INTEGER DEFAULT 0,slug TEXT,category_id TEXT,bv_value REAL);
 CREATE TABLE package_orders(id TEXT PRIMARY KEY,member_id TEXT,package_id TEXT,amount_usd REAL,admin_fee_amount REAL DEFAULT 49,license_amount REAL DEFAULT 29,
	 status TEXT DEFAULT 'pending',activation_done INTEGER DEFAULT 0,product_type TEXT DEFAULT 'package',currency TEXT DEFAULT 'USD',payment_method TEXT DEFAULT 'manual',wbc_leader_coverage_expected INTEGER DEFAULT 0,created_at TEXT,validated_at TEXT,activated_at TEXT,package_expires_at TEXT,
	 price_usd REAL,bv_value REAL,upgrade_from_package_id TEXT,upgrade_diff_amount REAL,upgrade_diff_bv REAL);
 CREATE TABLE subscription_renewals(id TEXT PRIMARY KEY,member_id TEXT,package_id TEXT,package_order_id TEXT,amount_due REAL,status TEXT DEFAULT 'pending',
 trio_amount_received REAL,trio_confirmed_at TEXT,updated_at TEXT,created_at TEXT);
 CREATE TABLE compensation_config(key TEXT PRIMARY KEY,value TEXT); INSERT INTO compensation_config VALUES('license_price','99'),('license_renewal_days','365'),('license_renew_early_days','30');
 CREATE TABLE wbc_leader_subscription_coverage(id TEXT PRIMARY KEY,source_order_id TEXT,member_id TEXT,status TEXT,ends_at TEXT);
 CREATE TABLE wbc_leader_dreamiles_schedule(id TEXT PRIMARY KEY,coverage_id TEXT,member_id TEXT,leader_package_id TEXT,source_kind TEXT,eligible_usd_cents INTEGER,due_at TEXT);
 INSERT INTO members(id,email,created_at) VALUES ('before','before@example.com','2026-10-18T15:56:18.999Z'),
 ('at','at@example.com','${cutoff}'),('after','after@example.com','2026-10-18T15:56:19.001Z');`);
 for(const [tier,price,monthly,rate,,dm] of tiers)r.run('INSERT INTO packages(id,name,price_usd,price_monthly,currency,dreamiles_rate,dreamiles_per_payment,duration_years,deleted_at,price_eur,is_active,display_order,slug) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',[pid(tier),tier,price,monthly,'USD',rate/1000,Math.round(dm/100),3,null,null,1,0,tier]);
 r.run("INSERT INTO packages(id,name,price_usd,price_monthly,currency,dreamiles_rate,dreamiles_per_payment,duration_years,deleted_at,price_eur,is_active,display_order,slug,category_id,bv_value) VALUES('synex','SYNEX',999,99,'USD',1,99,3,NULL,NULL,1,0,'synex','cat-other',0),('wbc','WBC',0,100,'EUR',1,100,3,NULL,1000,1,0,'wbc','cat-will-be-coaching',200),('license','Licence',29,0,'USD',0,0,3,NULL,NULL,1,0,'licence','cat-license',0),('pkg-production','PRODUCTION',600,0,'USD',0,0,3,NULL,NULL,1,0,'production','cat-synex',150),('pkg-developpement','DÉVELOPPEMENT',1000,0,'USD',0,0,3,NULL,NULL,1,0,'developpement','cat-synex',250),('pkg-pinacle','PINACLE',1500,0,'USD',0,0,3,NULL,NULL,1,0,'pinacle','cat-synex',375),('pkg-influence','INFLUENCE',2000,0,'USD',0,0,3,NULL,NULL,1,0,'influence','cat-synex',500)");
 beforeMigration(f);
 const history=f.dump('SELECT * FROM dreamiles_wallet;SELECT * FROM dreamiles_transactions;SELECT * FROM luxia_sync_outbox;SELECT * FROM wallets;SELECT * FROM commissions;SELECT * FROM packages');
 r.run(fs.readFileSync('migrations/0121_dreamiles_spend_authority.sql','utf8'));
 r.run(fs.readFileSync('migrations/0122_dreamiles_new_members_acquisition.sql','utf8'));
 r.run(fs.readFileSync('migrations/0127_dreamiles_package_expiry.sql','utf8'));
 r.run(fs.readFileSync('migrations/0128_dreamiles_store.sql','utf8'));
 r.run(fs.readFileSync('migrations/0129_dreamiles_store_rate_pricing.sql','utf8'));
 r.run(fs.readFileSync('migrations/0130_dreamiles_store_offer_rates.sql','utf8'));
 r.run(fs.readFileSync('migrations/0131_synex_dreamiles_prospective.sql','utf8'));
 r.run(fs.readFileSync('migrations/0137_synex_upgrade_differential_rewards.sql','utf8'));
 f.history=()=>f.dump('SELECT * FROM dreamiles_wallet;SELECT * FROM dreamiles_transactions;SELECT * FROM luxia_sync_outbox;SELECT * FROM wallets;SELECT * FROM commissions;SELECT * FROM packages');
 assert.equal(f.history(),history,'migration must leave ALL existing financial rows and catalogue unchanged');
 f.order=(id,opts={})=>r.run(`INSERT INTO package_orders(id,member_id,package_id,amount_usd,status,activation_done,product_type,currency,payment_method,created_at,validated_at,activated_at,package_expires_at,price_usd,bv_value,upgrade_from_package_id,upgrade_diff_amount,upgrade_diff_bv)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[id,opts.member||'at',opts.package||pid('prestige'),opts.amount??949,opts.status||'validated',opts.activation??1,opts.product||'package',opts.currency||'USD',opts.payment||'manual',opts.created||cutoff,opts.paid||paid,opts.paid||paid,opts.expires||'2029-10-19T12:00:00.000Z',opts.price??opts.amount??949,opts.bv??0,opts.from||null,opts.diffAmount??null,opts.diffBv??null]);
 f.renewal=(id,opts={})=>r.run(`INSERT INTO subscription_renewals(id,member_id,package_id,package_order_id,amount_due,status,trio_amount_received,trio_confirmed_at,updated_at,created_at)
 VALUES(?,?,?,?,?,?,?,?,?,?)`,[id,opts.member||'at',opts.package||pid('prestige'),opts.order||'base',opts.amount??149,opts.status||'paid_wallet',opts.received??null,opts.trioAt||null,opts.paid||paid,opts.created||cutoff]);
 f.reward=id=>f.scalar(`SELECT amount_minor FROM dreamiles_acquisition_rewards WHERE source_id='${id}'`);
 return f;
}
async function main(){
 const memberRoutes=fs.readFileSync('src/routes/members.ts','utf8');
 assert.match(memberRoutes,/import \{[^}]*\bnewDreamilesMember\b[^}]*\} from '\.\.\/lib\/dreamiles-acquisition\.js'/,
  'DreamMiles store cohort guard must import newDreamilesMember at runtime');
 const SQL=await initSqlJs();
 assert.throws(()=>fixture(SQL,f=>f.raw.run("INSERT INTO dreamiles_wallet(id,member_id,dreamiles,total_earned) VALUES('interim','at',224,224)")),/PREFLIGHT_REQUIRED/);
 assert.throws(()=>fixture(SQL,f=>f.raw.run("INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles) VALUES('interim','at','credit',224)")),/PREFLIGHT_REQUIRED/);
 assert.equal(acquisition.toMinorUnits('223.50'),22350);
 assert.equal(acquisition.calculateAcquisitionMinor(14900,1500),22350);
 assert.equal(acquisition.calculateAcquisitionMinor(1,1500),2);
 assert.equal(acquisition.formatDreamilesMinor(142350),'1423.50');
 for(const invalid of ['1.001','-1','1e3','NaN',Infinity])assert.throws(()=>acquisition.toMinorUnits(invalid));
 {
  const f=fixture(SQL),snapshot=f.history();
  for(const [tier,price,monthly,,initialDm,monthlyDm] of tiers){
   const order='purchase-'+tier;
   f.order(order,{package:pid(tier),amount:price,status:'pending',activation:0});
   assert.equal(f.reward(order),undefined);
   f.raw.run('UPDATE package_orders SET status=\'validated\' WHERE id=?',[order]);
   assert.equal(f.reward(order),undefined,'validation before activation cannot credit');
   f.raw.run('UPDATE package_orders SET activation_done=1 WHERE id=?',[order]);
   assert.equal(f.reward(order),initialDm);
   for(const status of ['paid_wallet','paid_cb','trio_confirmed']){
    const renewal=tier+'-'+status;
    f.renewal(renewal,{package:pid(tier),order,amount:monthly,status:'pending'});
    assert.equal(f.reward(renewal),undefined);
    f.raw.run('UPDATE subscription_renewals SET status=?,trio_amount_received=?,trio_confirmed_at=?,updated_at=? WHERE id=?',[status,monthly,status==='trio_confirmed'?paid:null,paid,renewal]);
    assert.equal(f.reward(renewal),monthlyDm,tier+' '+status);
    await Promise.all(Array.from({length:8},()=>acquisition.creditNewMemberDreamiles(f.db,'renewal',renewal)));
    f.raw.run('UPDATE subscription_renewals SET status=status WHERE id=?',[renewal]);
   }
   await Promise.all(Array.from({length:8},()=>acquisition.creditNewMemberDreamiles(f.db,'purchase',order)));
  }
  assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_acquisition_rewards'),20);
  assert.equal(f.scalar('SELECT COUNT(*) FROM dreamiles_acquisition_reward_terms'),20);
  assert.equal(f.scalar('SELECT balance_minor FROM dreamiles_acquisition_wallets WHERE member_id=\'at\''),f.scalar('SELECT SUM(amount_minor) FROM dreamiles_acquisition_rewards'));
  assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_acquisition_delivery WHERE status='blocked_contract' AND scale=100"),20);
  assert.equal(f.history(),snapshot,'new rewards cannot modify ANY old financial rows or packages');
  const wallet=await acquisition.newMemberDreamilesWallet(f.db,'at',2,3);
  assert.equal(wallet.total,20);assert.equal(wallet.transactions.length,3);assert.equal(wallet.conversion_enabled,false);
  assert.equal(wallet.wallet.dreamiles_exact,acquisition.formatDreamilesMinor(wallet.wallet.balance_minor));
  assert.equal(await acquisition.newMemberDreamilesWallet(f.db,'a'),null);
  await assert.rejects(()=>acquisition.assertLegacyDreamilesMember(f.db,'at'),e=>e.code==='DECIMAL_DREAMILES_USE_NOT_ACTIVE');
  await acquisition.assertLegacyDreamilesMember(f.db,'a');
  const packages=(await f.db.prepare('SELECT * FROM packages').all()).results;
  assert.strictEqual(await acquisition.acquisitionPackageOffers(f.db,'a',packages),packages);
  const offers=await acquisition.acquisitionPackageOffers(f.db,'at',packages);
  assert.equal(offers.find(p=>p.id===pid('prestige')).dreamiles_monthly_exact,'223.50');
  assert.equal(offers.find(p=>p.id==='synex').dreamiles_rate,0);
  f.raw.close();
 }
 // DreamMiles inherit the fixed package end date. A late renewal keeps only the
 // remaining package time, while expired rewards stay in earned history only.
 {
  const f=fixture(SQL),now=new Date(),soon=new Date(now.getTime()+20*86400000);
  const paidNow=now.toISOString(),soonDate=soon.toISOString().substring(0,10),soonAt=soonDate+'T23:59:59.999Z';
  f.order('late-package',{package:pid('start'),amount:49,paid:paidNow,expires:soonDate});
  f.renewal('late-renewal',{package:pid('start'),order:'late-package',amount:49,paid:paidNow,created:paidNow});
  assert.equal(f.scalar("SELECT expires_at FROM dreamiles_acquisition_reward_terms WHERE source_id='late-package'"),soonAt);
  assert.equal(f.scalar("SELECT expires_at FROM dreamiles_acquisition_reward_terms WHERE source_id='late-renewal'"),soonAt,'renewal must not restart validity');
  const activeWallet=await acquisition.newMemberDreamilesWallet(f.db,'at');
  assert.equal(activeWallet.wallet.dreamiles_exact,'98.00');
  assert.equal(activeWallet.expiring_soon,98);

  f.order('expired-package',{package:pid('start'),amount:49,paid:'2026-10-18T15:56:20.000Z',expires:'2026-10-18T15:57:00.000Z'});
  const expiredWallet=await acquisition.newMemberDreamilesWallet(f.db,'at');
  assert.equal(expiredWallet.wallet.dreamiles_exact,'98.00','expired reward cannot remain spendable');
  assert.equal(expiredWallet.wallet.total_earned,147);
  assert.equal(expiredWallet.wallet.total_expired,49);
  assert.equal(expiredWallet.transactions.find(t=>t.source_id==='expired-package').status,'expired');
  assert.equal(f.scalar("SELECT balance_minor FROM dreamiles_acquisition_wallets WHERE member_id='at'"),14700,'gross immutable wallet audit remains intact');

  const initialAdminStore=await store.adminDreamilesStore(f.db);
  assert.equal(initialAdminStore.default_rate_per_usd,10,'new products default to 10 DM per USD');
  assert.equal(initialAdminStore.items.some(i=>i.target_id==='wbc'),false,'zero-USD products are not client-purchasable in this USD store');
  assert.equal(initialAdminStore.items.some(i=>i.target_id==='license'),false,'the hidden package licence row is not duplicated');
  await store.saveDreamilesStore(f.db,{offers:[
    {target_type:'package',target_id:pid('start'),title:'START',rate_per_usd:'1.000',enabled:true},
    {target_type:'license',target_id:'finstrategia',title:'Licence',rate_per_usd:'0.500',enabled:true},
  ]},'admin-test');
  const adminStore=await store.adminDreamilesStore(f.db),memberStore=await store.memberDreamilesStore(f.db,'at');
  const startOffer=adminStore.enabled_offers.find(o=>o.target_id===pid('start')),licenseOffer=adminStore.enabled_offers.find(o=>o.target_id==='finstrategia');
  assert.equal(startOffer.rate_per_usd,1);assert.equal(startOffer.cost_exact,'49.00');
  assert.equal(licenseOffer.rate_per_usd,0.5);assert.equal(licenseOffer.cost_exact,'49.50');
  assert.equal(memberStore.offers.find(o=>o.target_id===pid('start')).cost_exact,'49.00','START uses its own 1 DM/USD rate');
  assert.equal(memberStore.offers.find(o=>o.target_id==='finstrategia').cost_exact,'49.50','licence uses its distinct 0.5 DM/USD rate');
  await store.saveDreamilesStore(f.db,{offers:[
    {target_type:'package',target_id:pid('start'),title:'START',rate_per_usd:'1.000',enabled:false},
    {target_type:'license',target_id:'finstrategia',title:'Licence',rate_per_usd:'0.500',enabled:false},
  ]},'admin-test');
  assert.equal((await store.memberDreamilesStore(f.db,'at')).offers.length,0,'disabled offers must disappear from member payment methods');
  await store.saveDreamilesStore(f.db,{offers:[
    {target_type:'package',target_id:pid('start'),title:'START',rate_per_usd:'1.000',enabled:true},
    {target_type:'license',target_id:'finstrategia',title:'Licence',rate_per_usd:'0.500',enabled:true},
  ]},'admin-test');
  assert.throws(()=>f.raw.run("INSERT INTO dreamiles_store_purchases(id,member_id,offer_id,target_type,target_id,title,cost_minor,idempotency_key,license_id) VALUES('tampered','at','dm-offer:license:finstrategia','license','finstrategia','Licence',4951,'store-tampered','license-tampered')"),/repriced/,'checkout cannot override the configured rate');
  f.raw.run("INSERT INTO dreamiles_store_purchases(id,member_id,offer_id,target_type,target_id,title,cost_minor,idempotency_key,license_id) VALUES('store-purchase','at','dm-offer:license:finstrategia','license','finstrategia','Licence',4950,'store-key-1','license-1')");
  f.raw.run("INSERT INTO dreamiles_acquisition_spends(id,purchase_id,member_id,amount_minor,description) VALUES('store-spend','store-purchase','at',4950,'Licence')");
  const spentWallet=await acquisition.newMemberDreamilesWallet(f.db,'at');
  assert.equal(spentWallet.wallet.dreamiles_exact,'48.50','store spend must reduce only available balance');
  assert.equal(spentWallet.wallet.total_spent,49.5);
  assert.equal(spentWallet.expiring_soon,48.5,'spent DreamMiles cannot remain in the expiring-soon amount');
  assert.equal(spentWallet.wallet.total_earned,147);
  assert.equal(spentWallet.wallet.total_expired,49);
  assert.equal(f.scalar("SELECT SUM(amount_minor) FROM dreamiles_acquisition_spend_allocations WHERE spend_id='store-spend'"),4950);
  assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_acquisition_spend_allocations WHERE spend_id='store-spend'"),2,'oldest valid rewards are consumed first');
  assert.throws(()=>f.raw.run("UPDATE dreamiles_acquisition_spends SET amount_minor=1"),/immutable/);
  assert.throws(()=>f.raw.run("UPDATE dreamiles_acquisition_reward_terms SET expires_at='2099-01-01'"),/immutable/);
  f.raw.close();
 }
 // SYNEX is prospective by order date, works for both cohorts, and is idempotent.
 {
  const f=fixture(SQL),launch=f.scalar("SELECT launched_at FROM synex_dreamiles_policy WHERE id=1");
  const after=new Date(Date.parse(launch)+1000).toISOString(),before=new Date(Date.parse(launch)-1000).toISOString();
  const cases=[['pkg-production',600,30000],['pkg-developpement',1000,50000],['pkg-pinacle',1500,112500],['pkg-influence',2000,200000]];
  f.order('synex-historical',{package:'pkg-production',amount:600,created:before,paid:after});
  assert.equal(f.reward('synex-historical'),undefined,'pre-launch SYNEX order must remain untouched');
  for(const [pkg,price,minor] of cases){
   const id='synex-new-'+pkg;f.order(id,{package:pkg,amount:price,created:after,paid:after});
   assert.equal(f.reward(id),minor,pkg+' decimal award');
   assert.equal(f.scalar(`SELECT amount_minor FROM synex_dreamiles_awards WHERE order_id='${id}'`),minor);
   await synex.creditSynexDreamiles(f.db,id);await synex.creditSynexDreamiles(f.db,id);
   assert.equal(f.scalar(`SELECT COUNT(*) FROM synex_dreamiles_awards WHERE order_id='${id}'`),1);
  }
  f.order('synex-upgrade-source',{package:'pkg-developpement',amount:1000,price:1000,bv:250,created:after,paid:after});
  f.order('synex-upgrade-decimal',{package:'pkg-pinacle',amount:500,price:1500,bv:375,product:'upgrade',from:'synex-upgrade-source',diffAmount:500,diffBv:125,created:after,paid:after});
  await synex.creditSynexDreamiles(f.db,'synex-upgrade-decimal');await synex.creditSynexDreamiles(f.db,'synex-upgrade-decimal');
  assert.equal(f.reward('synex-upgrade-decimal'),62500,'decimal SYNEX upgrade credits target minus source DreamMiles');
  assert.equal(f.scalar("SELECT amount_minor FROM synex_dreamiles_awards WHERE order_id='synex-upgrade-decimal'"),62500);

  const legacyBefore=f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'");
  f.order('synex-legacy',{member:'a',package:'pkg-pinacle',amount:1500,price:1500,bv:375,created:after,paid:after});
  await synex.creditSynexDreamiles(f.db,'synex-legacy');await synex.creditSynexDreamiles(f.db,'synex-legacy');
  assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),legacyBefore+1125);
  assert.equal(f.scalar("SELECT COUNT(*) FROM synex_dreamiles_awards WHERE order_id='synex-legacy'"),1);
  f.order('synex-upgrade-source-legacy',{member:'a',package:'pkg-developpement',amount:1000,price:1000,bv:250,created:after,paid:after});
  await synex.creditSynexDreamiles(f.db,'synex-upgrade-source-legacy');
  const legacyUpgradeBefore=f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'");
  f.order('synex-upgrade-legacy',{member:'a',package:'pkg-pinacle',amount:500,price:1500,bv:375,product:'upgrade',from:'synex-upgrade-source-legacy',diffAmount:500,diffBv:125,created:after,paid:after});
  await synex.creditSynexDreamiles(f.db,'synex-upgrade-legacy');await synex.creditSynexDreamiles(f.db,'synex-upgrade-legacy');
  assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),legacyUpgradeBefore+625,'legacy SYNEX upgrade credits target minus source DreamMiles');
  assert.equal(f.scalar("SELECT amount_minor FROM synex_dreamiles_awards WHERE order_id='synex-upgrade-legacy'"),62500);
  const reversed=await synex.reverseSynexDreamiles(f.db,'synex-legacy',{refund_reference:'refund-synex-legacy',reason:'Remboursement test validé'},'admin-test');
  assert.equal(reversed.status,'completed');
  assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),legacyBefore+1125,'reversing the standalone purchase must preserve the separate source and upgrade credits');
  const decimalBefore=f.scalar("SELECT balance_minor FROM dreamiles_acquisition_available_wallets WHERE member_id='at'");
  const reversedDecimal=await synex.reverseSynexDreamiles(f.db,'synex-new-pkg-production',{refund_reference:'refund-synex-decimal',reason:'Remboursement test validé'},'admin-test');
  assert.equal(reversedDecimal.status,'completed');
  assert.equal(f.scalar("SELECT balance_minor FROM dreamiles_acquisition_available_wallets WHERE member_id='at'"),decimalBefore-30000);
  f.raw.close();
 }
 // Interrupted SYNEX processing is order-scoped and idempotent. A normal
 // purchase resumes BV only; the upgrade recovery retains its existing effects.
 {
  const f=fixture(SQL),{recoverActivatedSynexPurchaseBV,recoverSynexUpgradeEffects}=load('src/lib/mlm.ts'),now=new Date().toISOString();
  f.raw.run(`
    ALTER TABLE packages ADD COLUMN direct_commission_rate REAL;
    ALTER TABLE package_orders ADD COLUMN bv_snapshot REAL;
    ALTER TABLE package_orders ADD COLUMN bv_propagated INTEGER DEFAULT 0;
    ALTER TABLE package_orders ADD COLUMN updated_at TEXT;
    ALTER TABLE members ADD COLUMN binary_parent_id TEXT;
    ALTER TABLE members ADD COLUMN binary_position TEXT;
    ALTER TABLE members ADD COLUMN left_bv_total REAL DEFAULT 0;
    ALTER TABLE members ADD COLUMN right_bv_total REAL DEFAULT 0;
    ALTER TABLE members ADD COLUMN left_bv_monthly REAL DEFAULT 0;
    ALTER TABLE members ADD COLUMN right_bv_monthly REAL DEFAULT 0;
    ALTER TABLE members ADD COLUMN fast_start_start_date TEXT;
    ALTER TABLE members ADD COLUMN fast_start_completed INTEGER DEFAULT 0;
    ALTER TABLE members ADD COLUMN fast_start_bv REAL DEFAULT 0;
    ALTER TABLE wallets ADD COLUMN pending_balance REAL DEFAULT 0;
    ALTER TABLE wallets ADD COLUMN updated_at TEXT;
    ALTER TABLE commissions ADD COLUMN member_id TEXT;
    ALTER TABLE commissions ADD COLUMN type TEXT;
    ALTER TABLE commissions ADD COLUMN description TEXT;
    ALTER TABLE commissions ADD COLUMN period TEXT;
    ALTER TABLE commissions ADD COLUMN source_member_id TEXT;
    ALTER TABLE commissions ADD COLUMN reference_order_id TEXT;
    ALTER TABLE commissions ADD COLUMN status TEXT;
    CREATE TABLE bonus_config(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE fast_start_config(id TEXT PRIMARY KEY,bv_threshold REAL,bonus_amount REAL);
    CREATE TABLE bv_logs(id TEXT PRIMARY KEY,member_id TEXT,source_member_id TEXT,bv_amount REAL,bv_type TEXT,package_order_id TEXT,propagated INTEGER,period TEXT,created_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE rank_queue(id TEXT PRIMARY KEY,member_id TEXT,trigger_event TEXT,status TEXT);
    CREATE TABLE wallet_transactions(id TEXT PRIMARY KEY,member_id TEXT,wallet_type TEXT,transaction_type TEXT,amount REAL,balance_before REAL,balance_after REAL,description TEXT,reference_id TEXT,created_at TEXT);
    CREATE TABLE pending_wallet_entries(id TEXT PRIMARY KEY,member_id TEXT,commission_id TEXT,commission_type TEXT,period TEXT,total_amount REAL,amount_per_day REAL,days_in_month INTEGER,eligible_date TEXT,start_date TEXT,rank_achieved_at TEXT,status TEXT,days_paid INTEGER DEFAULT 0);
    CREATE TABLE notifications(id TEXT PRIMARY KEY,member_id TEXT,type TEXT,title TEXT,message TEXT,created_at TEXT DEFAULT (datetime('now')));
    INSERT INTO members(id,unique_id,email,sponsor_id,member_status,license_active,created_at,binary_parent_id,binary_position,fast_start_start_date)
      VALUES('sponsor','LDR-SPONSOR','sponsor@example.com',NULL,'AMI',1,'${now}','root','R','${now}'),
            ('root','ROOT','root@example.com',NULL,'AMI',1,'${now}',NULL,NULL,'${now}');
    UPDATE members SET sponsor_id='sponsor',member_status='Membre',license_active=1,
      binary_parent_id='sponsor',binary_position='L' WHERE id='at';
    UPDATE packages SET direct_commission_rate=5 WHERE id='pkg-pinacle';
    INSERT INTO compensation_config(key,value) VALUES
      ('recommendation_eligible_statuses','Partenaire,AMI'),
      ('recommendation_cap_usd','149.90'),('fast_start_days','30');
    INSERT INTO bonus_config(key,value) VALUES('recommendation_enabled','true'),('fast_start_enabled','true');
  `);
  f.raw.run(fs.readFileSync('migrations/0108_bv_event_attribution.sql','utf8'));
  f.order('recover-normal-bv-only',{package:'pkg-developpement',amount:1000,price:1000,bv:250,created:now,paid:now});
  await recoverActivatedSynexPurchaseBV(f.db,'recover-normal-bv-only');
  await recoverActivatedSynexPurchaseBV(f.db,'recover-normal-bv-only');
  assert.equal(f.scalar("SELECT status FROM bv_events WHERE id='purchase-recover-normal-bv-only'"),'completed');
  assert.equal(f.scalar("SELECT COUNT(*) FROM bv_attributions WHERE event_id='purchase-recover-normal-bv-only'"),2);
  assert.equal(f.scalar("SELECT MIN(bv_amount) FROM bv_attributions WHERE event_id='purchase-recover-normal-bv-only'"),250);
  assert.equal(f.scalar("SELECT MAX(bv_amount) FROM bv_attributions WHERE event_id='purchase-recover-normal-bv-only'"),250);
  assert.equal(f.scalar("SELECT COUNT(*) FROM commissions WHERE reference_order_id='recover-normal-bv-only'"),0,
    'BV-only recovery must not create a commission');
  assert.equal(f.scalar("SELECT COUNT(*) FROM bv_logs WHERE bv_type='fast_start_contribution' AND package_order_id='recover-normal-bv-only'"),0,
    'BV-only recovery must not create Fast Start');
  assert.equal(f.scalar("SELECT fast_start_bv FROM members WHERE id='sponsor'"),0,
    'BV-only recovery must not mutate sponsor Fast Start balance');
  f.order('recover-source',{package:'pkg-developpement',amount:1000,price:1000,bv:250,created:now,paid:now});
  f.order('recover-upgrade',{package:'pkg-pinacle',amount:500,price:1500,bv:375,product:'upgrade',from:'recover-source',diffAmount:500,diffBv:125,created:now,paid:now});
  await recoverSynexUpgradeEffects(f.db,'recover-upgrade');
  await recoverSynexUpgradeEffects(f.db,'recover-upgrade');
  assert.equal(f.reward('recover-upgrade'),62500);
  assert.equal(f.scalar("SELECT bv_snapshot FROM package_orders WHERE id='recover-upgrade'"),125);
  assert.equal(f.scalar("SELECT status FROM bv_events WHERE id='purchase-recover-upgrade'"),'completed');
  assert.equal(f.scalar("SELECT COUNT(*) FROM bv_attributions WHERE event_id='purchase-recover-upgrade'"),2);
  assert.equal(f.scalar("SELECT SUM(bv_amount) FROM bv_attributions WHERE event_id='purchase-recover-upgrade'"),250);
  assert.equal(f.scalar("SELECT amount FROM commissions WHERE type='valorisation_recommandation' AND reference_order_id='recover-upgrade'"),25);
  assert.equal(f.scalar("SELECT fast_start_bv FROM members WHERE id='sponsor'"),125);
  assert.equal(f.scalar("SELECT COUNT(*) FROM bv_logs WHERE bv_type='fast_start_contribution' AND package_order_id='recover-upgrade'"),1);
  assert.equal(f.scalar("SELECT COUNT(*) FROM commissions WHERE type='valorisation_recommandation' AND reference_order_id='recover-upgrade'"),1);
  assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_acquisition_rewards WHERE source_id='recover-upgrade'"),1);
  f.raw.close();
 }
 {
  const f=fixture(SQL);
  for(const member of ['a','before','at','after']){
   f.order(member,{member});
   assert.equal(await acquisition.creditNewMemberDreamiles(f.db,'purchase',member),['at','after'].includes(member));
   assert.equal(f.reward(member),['at','after'].includes(member)?142350:undefined);
  }
  for(const [id,opts] of Object.entries({pending:{status:'pending'},failed:{status:'rejected'},inactive:{activation:0},
   upgrade:{product:'upgrade'},license:{product:'license'},synex:{package:'synex'},wbc:{package:'wbc',currency:'EUR'},
   dreamilesPaid:{payment:'dreamiles'},euro:{currency:'EUR'},oldEvent:{created:'2026-10-17T00:00:00Z'},invalidCents:{amount:1.001},zero:{amount:0}})){
   f.order(id,opts);assert.equal(f.reward(id),undefined,id+' must not credit');
  }
  f.order('base');
  for(const status of ['pending','failed','trio_pending','suspended']){
   f.renewal(status,{status});assert.equal(f.reward(status),undefined);
  }
  f.renewal('mismatch',{member:'after'});assert.equal(f.reward('mismatch'),undefined);
  f.renewal('upgradeRenewal',{order:'upgrade'});assert.equal(f.reward('upgradeRenewal'),undefined);
  f.renewal('partial',{status:'trio_confirmed',received:100,trioAt:paid});assert.equal(f.reward('partial'),15000);
  f.renewal('extra',{status:'trio_confirmed',received:200,trioAt:paid});assert.equal(f.reward('extra'),22350);
  f.renewal('missingTrioEvidence',{status:'trio_confirmed'});assert.equal(f.reward('missingTrioEvidence'),undefined);
  f.renewal('halfCent',{amount:0.01});assert.equal(f.reward('halfCent'),2);
  f.raw.run('UPDATE dreamiles_acquisition_policy SET enabled=0');
  f.order('disabled');assert.equal(f.reward('disabled'),undefined);
  assert.equal(await acquisition.creditNewMemberDreamiles(f.db,'purchase','disabled'),true,'disabled cohort cannot fall back to legacy');
  f.raw.close();
 }
 {
  const f=fixture(SQL);f.order('base');
  f.raw.run(`INSERT INTO dreamiles_acquisition_rates(id,package_id,rate_milli,effective_at,reason)
   VALUES('future','${pid('prestige')}',2000,'2026-11-01T00:00:00.000Z','Synthetic dated rate')`);
  f.renewal('oldRate',{paid:'2026-10-31T23:59:59.999Z'});assert.equal(f.reward('oldRate'),22350);
  f.renewal('newRate',{paid:'2026-11-01T00:00:00.000Z'});assert.equal(f.reward('newRate'),29800);
  // Even after the source timestamp changes, replay cannot mutate prior earnings.
  f.raw.run("UPDATE subscription_renewals SET updated_at='2026-11-02T00:00:00.000Z' WHERE id='oldRate'");
  await acquisition.creditNewMemberDreamiles(f.db,'renewal','oldRate');assert.equal(f.reward('oldRate'),22350);
  assert.throws(()=>f.raw.run("UPDATE dreamiles_acquisition_rates SET rate_milli=9000 WHERE id='future'"),/dated rate/);
  assert.throws(()=>f.raw.run('DELETE FROM dreamiles_acquisition_rewards'),/immutable/);
  assert.throws(()=>f.raw.run('UPDATE dreamiles_acquisition_wallets SET balance_minor=1'),/journal/);
  assert.throws(()=>f.raw.run("UPDATE dreamiles_control SET phase='paused'"),/GLOBAL_RESET_CANCELLED/);
  assert.throws(()=>f.raw.run("INSERT INTO dreamiles_cutovers(period_id,cutover_at,operator_reference,backup_reference,luxia_confirmation,preview_digest) VALUES('forbidden','2026-10-18','operator','backup','luxia','digest')"),/GLOBAL_RESET_CANCELLED/);
  assert.throws(()=>f.raw.run("UPDATE dreamiles_acquisition_policy SET cohort_started_at='2020-01-01'"),/immutable/);
  assert.throws(()=>f.raw.run("INSERT INTO dreamiles_wallet(id,member_id,dreamiles,total_earned) VALUES('bad','at',1,1)"),/USE_DECIMAL/);
  f.raw.run("INSERT INTO dreamiles_wallet(id,member_id) VALUES('empty','at')");
  assert.throws(()=>f.raw.run("UPDATE dreamiles_wallet SET dreamiles=1 WHERE member_id='at'"),/USE_DECIMAL/);
  assert.throws(()=>f.raw.run("INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles) VALUES('bad','at','credit',1)"),/USE_DECIMAL/);
  f.raw.run("UPDATE dreamiles_wallet SET dreamiles=dreamiles+1 WHERE member_id='a'");
  assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),101,'legacy writes still function');
  await assert.rejects(()=>acquisition.scheduleAcquisitionRate(f.db,{package_id:pid('prestige'),dreamiles_per_usd:'1.500',effective_at:'2020-01-01T00:00:00.000Z',reason:'Backdating forbidden'},'test'),e=>e.code==='INVALID_EFFECTIVE_DATE');
  const scheduled=await acquisition.scheduleAcquisitionRate(f.db,{package_id:pid('prestige'),dreamiles_per_usd:'1.750',effective_at:new Date(Date.now()+86400000*100).toISOString(),reason:'Test future version'},'test');
  assert.equal(scheduled.rate_milli,1750);
  f.raw.close();
 }
 {
  const f=fixture(SQL);f.order('base');f.renewal('rollback',{status:'pending'});
  const before=f.dump('SELECT * FROM dreamiles_acquisition_wallets;SELECT * FROM dreamiles_acquisition_rewards;SELECT * FROM dreamiles_acquisition_delivery');
  f.raw.run("CREATE TRIGGER fail_delivery BEFORE INSERT ON dreamiles_acquisition_delivery BEGIN SELECT RAISE(ABORT,'injected delivery failure'); END");
  assert.throws(()=>f.raw.run("UPDATE subscription_renewals SET status='paid_wallet' WHERE id='rollback'"),/injected/);
  assert.equal(f.scalar("SELECT status FROM subscription_renewals WHERE id='rollback'"),'pending');
  assert.equal(f.dump('SELECT * FROM dreamiles_acquisition_wallets;SELECT * FROM dreamiles_acquisition_rewards;SELECT * FROM dreamiles_acquisition_delivery'),before);
  f.raw.run('DROP TRIGGER fail_delivery');
  f.raw.run("UPDATE subscription_renewals SET status='paid_wallet' WHERE id='rollback'");
  assert.equal(f.reward('rollback'),22350);f.raw.close();
 }
 // Exercise the actual shared renewal helper: old PRESTIGE keeps 224, new gets 223.50.
 {
  const f=fixture(SQL),{creditSubscriptionRewards}=load('src/lib/mlm.ts');
  f.order('base');f.order('legacyBase',{member:'a'});
  f.renewal('newMonthly');f.renewal('legacyMonthly',{member:'a',order:'legacyBase'});
  const legacyBefore=f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'");
  for(let retry=0;retry<2;retry++){
   await creditSubscriptionRewards(f.db,'newMonthly',{id:'base',member_id:'at',dreamiles_per_payment:224,bv_value:0});
   await creditSubscriptionRewards(f.db,'legacyMonthly',{id:'legacyBase',member_id:'a',dreamiles_per_payment:224,bv_value:0});
  }
  assert.equal(f.reward('newMonthly'),22350);
  assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='a'"),legacyBefore+224);
  assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE member_id='at'"),0);
  assert.equal(f.scalar("SELECT COUNT(*) FROM luxia_sync_outbox"),2,'only old credits enter legacy outbox');
  f.raw.close();
 }
 // The admin must have a direct, cache-busted entry to the store instead of
 // finding it only through the nested acquisition-rate modal.
 {
  const admin=fs.readFileSync('public/static/admin-app.js','utf8'),index=fs.readFileSync('src/index.tsx','utf8');
  assert.ok(index.includes('id="admin-dreamiles-store-nav"'),'admin sidebar must expose the DreamMiles store');
  assert.match(index,/admin-app\.js\?v=2026102[0-9]-[a-z0-9-]+/,'admin bundle URL must be date-versioned to invalidate the browser cache');
  assert.ok(index.includes("showAdminPage('dreamiles-store')"),'admin navigation must open a dedicated page');
  assert.ok(admin.includes('async function adminDreamilesStorePage(container)'),'DreamMiles settings must render as an admin page, not a modal');
 }
 // Execute the real rendering functions without a browser or network.
 {
  const vm=require('node:vm'),acorn=require('acorn');
  const code=fs.readFileSync('public/static/member-app.js','utf8');
  assert.ok(code.includes("window._dreamilesOfferMap=new Map"),'existing package catalogue must load enabled DreamMiles offers');
  assert.ok(code.includes('dreamilesPackageButton(e)'),'existing package cards must expose DreamMiles payment');
  assert.ok(code.includes('renderLicenseWithDreamiles'),'existing licence page must expose DreamMiles payment');
  assert.equal(code.includes("storeSection.id = 'dreamiles-store-section'"),false,'wallet must not duplicate the product catalogue');
  const ast=acorn.parse(code,{ecmaVersion:2022,sourceType:'script'});
  const names=['renderDreamilesStore','renderWallet','doConvertDreamiles','fmt$','fmtDate'];
  const functions=ast.body.filter(n=>n.type==='FunctionDeclaration'&&names.includes(n.id.name));
  assert.equal(functions.length,names.length);
  for(const decimal of [false,true]){
   let modal=false,toast=false;
   const ctx=vm.createContext({DREAMILES_LOGO_SM:'<img src="/static/dreamiles-symbol.jpg" alt="DreamMiles">',
    document:{createElement:()=>({innerHTML:''})},
    api:async(method,path)=>path==='/members/dreamiles' ? {program:decimal?'new_members_decimal':'legacy',conversion_enabled:!decimal,wallet:{dreamiles:decimal?223.5:224},credited_this_month:223.5} : path==='/members/dreamiles/store' ? {wallet:{balance:223.5},offers:[]} : {wallet:{balance:10},member:{},pendingWallet:{}},
    showModal:()=>{modal=true},showToast:()=>{toast=true}});
   vm.runInContext(functions.map(n=>code.slice(n.start,n.end)).join('\n'),ctx);
   const target={innerHTML:'',querySelector:()=>({appendChild:()=>{}})};await ctx.renderWallet(target);
   assert.ok(target.innerHTML.includes('Mon Portefeuille'),'wallet rendering must succeed');
   assert.ok(target.innerHTML.includes('/static/dreamiles-symbol.jpg'),'DreamMiles wallet must use the official symbol');
   assert.equal(target.innerHTML.includes('1 DRM = 1$'),!decimal);
   assert.equal(target.innerHTML.includes('valables 24 mois'),!decimal);
   if(decimal)assert.ok(target.innerHTML.includes('223,50'));
   await ctx.doConvertDreamiles();assert.equal(modal,!decimal);assert.equal(toast,decimal);
  }
 }
 console.log('Dreamiles acquisition: PASS (5 tiers, 3 payment methods, boundaries, exact decimals, immutable versions, retries, rollback, legacy isolation; no network)');
}
main().catch(e=>{console.error(e);process.exit(1)});
