const assert=require('node:assert/strict')
const fs=require('node:fs')
const initSqlJs=require('sql.js')
const {createFixture,load}=require('./test-dreamiles-cutover.cjs')
const acquisition=load('src/lib/dreamiles-acquisition.ts')

async function main(){
 const SQL=await initSqlJs(),f=createFixture(SQL),r=f.raw
 r.run(`CREATE TABLE packages(id TEXT PRIMARY KEY,name TEXT,price_usd REAL,price_eur REAL,price_monthly REAL,bv_value REAL,currency TEXT,dreamiles_rate REAL,dreamiles_per_payment INTEGER,duration_years INTEGER);
 CREATE TABLE package_orders(id TEXT PRIMARY KEY,member_id TEXT,package_id TEXT,amount_usd REAL,amount_eur REAL,bv_value REAL,status TEXT,activation_done INTEGER,product_type TEXT,currency TEXT,payment_method TEXT DEFAULT 'manual',created_at TEXT,validated_at TEXT,activated_at TEXT,package_expires_at TEXT);
 CREATE TABLE subscription_renewals(id TEXT PRIMARY KEY,member_id TEXT,package_id TEXT,package_order_id TEXT,amount_due REAL,status TEXT,trio_amount_received REAL,trio_confirmed_at TEXT,updated_at TEXT,created_at TEXT);
 CREATE TABLE compensation_config(key TEXT PRIMARY KEY,value TEXT);
 INSERT INTO compensation_config(key,value) VALUES('license_price','99');`)
 const leaders=[
  ['start',49,49,1,181300],
  ['access',199,99,1,376300],
  ['essentiel',349,149,1,571300],
  ['prestige',949,149,1.5,946950],
  ['infinity',1499,149,2,1372600],
 ]
 for(const [tier,initial,monthly,rate] of leaders)r.run('INSERT INTO packages VALUES(?,?,?,?,?,?,?,?,?,?)',[`pkg-leader-${tier}-v2`,tier,initial,null,monthly,0,'USD',rate,Math.round(monthly*rate),3])
 const wbcs=[[1000,'start',200,20000],[1500,'start',300,30000],[2000,'access',400,40000],
  [2500,'essentiel',500,50000],[3000,'essentiel',600,60000],[3500,'prestige',700,70000],
  [4000,'prestige',800,120000],[4500,'infinity',900,135000],[5000,'infinity',1000,200000]]
 for(const [price,tier,bv] of wbcs)r.run('INSERT INTO packages VALUES(?,?,?,?,?,?,?,?,?,?)',[`pkg-wbc-${price}`,`WBC ${tier}`,0,price,0,bv,'EUR',0,0,3])
 r.run("UPDATE members SET created_at='2026-10-17T00:00:00.000Z'")
 r.run(fs.readFileSync('migrations/0121_dreamiles_spend_authority.sql','utf8'))
 r.run(fs.readFileSync('migrations/0122_dreamiles_new_members_acquisition.sql','utf8'))
 r.run(fs.readFileSync('migrations/0124_wbc_leader_subscription_coverage.sql','utf8'))
 r.run(fs.readFileSync('migrations/0125_wbc_leader_dreamiles_schedule.sql','utf8'))

 // Reproduce the only production state seen before 0126: initial PRESTIGE paid,
 // 36 future monthly rows unpaid. Migration must consolidate only the remainder.
 r.run("INSERT INTO members(id,unique_id,email,created_at) VALUES('existing','NEW-WBC','new-wbc@example.com','2026-10-18T15:56:19.000Z')")
 const start='2026-10-18T15:56:19.000Z',end='2029-10-18T15:56:19.000Z'
 r.run(`INSERT INTO package_orders(id,member_id,package_id,amount_usd,amount_eur,bv_value,status,activation_done,product_type,currency,created_at,validated_at,activated_at,package_expires_at,wbc_leader_coverage_expected)
 VALUES('wbc-order','existing','pkg-wbc-3500',0,3500,700,'validated',1,'package','EUR',?,?,?,?,1)`,[start,start,start,end])
 r.run(`INSERT INTO wbc_leader_subscription_coverage(id,source_order_id,member_id,wbc_package_id,leader_package_id,funded_amount_eur_cents,covered_months,starts_at,ends_at,status)
 VALUES('coverage','wbc-order','existing','pkg-wbc-3500','pkg-leader-prestige-v2',350000,36,?,?,'active')`,[start,end])
 assert.equal(f.scalar("SELECT COUNT(*) FROM wbc_leader_dreamiles_schedule WHERE coverage_id='coverage'"),37)
 assert.equal(await acquisition.processDueWbcDreamiles(f.db,'coverage'),1)
 assert.equal(f.scalar("SELECT amount_minor FROM dreamiles_acquisition_rewards WHERE source_id='wbc-initial:coverage'"),142350)

 r.run(fs.readFileSync('migrations/0126_wbc_dreamiles_prepaid_36_months.sql','utf8'))
 r.run(fs.readFileSync('migrations/0127_dreamiles_package_expiry.sql','utf8'))
 r.run(fs.readFileSync('migrations/0128_dreamiles_store.sql','utf8'))
 r.run(fs.readFileSync('migrations/0129_dreamiles_store_rate_pricing.sql','utf8'))
 r.run(fs.readFileSync('migrations/0130_dreamiles_store_offer_rates.sql','utf8'))
 r.run(fs.readFileSync('migrations/0131_synex_dreamiles_prospective.sql','utf8'))
 r.run(fs.readFileSync('migrations/0133_wbc_dreamiles_bv_prospective.sql','utf8'))
 const launch=f.scalar("SELECT launched_at FROM wbc_dreamiles_policy WHERE id=1")
 assert.equal(f.scalar("SELECT COUNT(*) FROM wbc_leader_dreamiles_schedule WHERE coverage_id='coverage'"),2,'paid initial evidence plus one prepaid balance expected')
 assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_acquisition_reward_terms WHERE member_id='existing' AND expires_at='"+end+"'"),2,'existing WBC rewards inherit coverage end')
 assert.equal(f.scalar("SELECT unpaid_usd_cents FROM wbc_dreamiles_prepaid_migration_0126 WHERE coverage_id='coverage'"),536400)
 assert.equal(f.scalar("SELECT amount_minor FROM dreamiles_acquisition_rewards WHERE source_id='wbc-prepaid-36-balance:coverage'"),804600)
 assert.equal(f.scalar("SELECT balance_minor FROM dreamiles_acquisition_wallets WHERE member_id='existing'"),946950)
 assert.equal(await acquisition.processDueWbcDreamiles(f.db,'coverage'),0)
 assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_acquisition_rewards WHERE source_id LIKE 'wbc-month:%'"),0)

 // Every future WBC purchase awards only its own BV x level multiplier once.
 for(const [index,[price,tier,bv,expectedMinor]] of wbcs.entries()){
  const member=`future-${index}`,order=`order-${index}`,coverage=`coverage-${index}`
  r.run('INSERT INTO members(id,unique_id,email,created_at) VALUES(?,?,?,?)',[member,`LDR-WBC-${price}`,`${member}@example.com`,launch])
  r.run(`INSERT INTO package_orders(id,member_id,package_id,amount_usd,amount_eur,bv_value,status,activation_done,product_type,currency,created_at,validated_at,activated_at,package_expires_at,wbc_leader_coverage_expected)
   VALUES(?,?,?,0,?,?,'validated',1,'package','EUR',?,?,?,?,1)`,[order,member,`pkg-wbc-${price}`,price,bv,launch,launch,launch,end])
  r.run(`INSERT INTO wbc_leader_subscription_coverage(id,source_order_id,member_id,wbc_package_id,leader_package_id,funded_amount_eur_cents,covered_months,starts_at,ends_at,status)
   VALUES(?,?,?,?,?,?,36,?,?,'active')`,[coverage,order,member,`pkg-wbc-${price}`,`pkg-leader-${tier}-v2`,price*100,launch,end])
  assert.equal(f.scalar(`SELECT COUNT(*) FROM wbc_leader_dreamiles_schedule WHERE coverage_id='${coverage}'`),1)
  assert.equal(f.scalar(`SELECT id FROM wbc_leader_dreamiles_schedule WHERE coverage_id='${coverage}'`),`wbc-bv:${coverage}`)
  assert.equal(f.scalar(`SELECT eligible_usd_cents FROM wbc_leader_dreamiles_schedule WHERE coverage_id='${coverage}'`),bv*100)
  assert.equal(await acquisition.processDueWbcDreamiles(f.db,coverage),1)
  assert.equal(await acquisition.processDueWbcDreamiles(f.db,coverage),0,'retry credited WBC twice')
  assert.equal(f.scalar(`SELECT balance_minor FROM dreamiles_acquisition_wallets WHERE member_id='${member}'`),expectedMinor,`wrong BV award for WBC ${price}`)
  assert.equal(f.scalar(`SELECT COUNT(*) FROM dreamiles_acquisition_rewards WHERE member_id='${member}'`),1)
  assert.equal(f.scalar(`SELECT COUNT(*) FROM wbc_dreamiles_awards WHERE order_id='${order}'`),1)
  assert.equal(f.scalar(`SELECT expires_at FROM dreamiles_acquisition_reward_terms WHERE member_id='${member}'`),end,'WBC reward must expire with coverage')
 }

 // A WBC upgrade pays only a difference and never becomes a second DreamMiles source.
 r.run(`INSERT INTO package_orders(id,member_id,package_id,amount_usd,amount_eur,bv_value,status,activation_done,product_type,currency,payment_method,created_at,validated_at,activated_at,package_expires_at,wbc_leader_coverage_expected)
  VALUES('wbc-upgrade-no-dm','future-0','pkg-wbc-2000',0,1000,400,'validated',1,'upgrade','EUR','manual',?,?,?,?,0)`,[launch,launch,launch,end])
 assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_acquisition_sources WHERE source_id='wbc-upgrade-no-dm'"),0)
 assert.equal(await acquisition.creditNewMemberDreamiles(f.db,'purchase','wbc-upgrade-no-dm'),true,'new cohort must be handled without falling through to legacy rewards')
 assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_acquisition_rewards WHERE source_id='wbc-upgrade-no-dm'"),0)
 assert.equal(f.scalar("SELECT COUNT(*) FROM wbc_dreamiles_awards WHERE order_id='wbc-upgrade-no-dm'"),0)

 // A legacy member gets the same single direct award, never a linked-LEADER credit.
 r.run("INSERT INTO members(id,unique_id,email,created_at) VALUES('legacy-wbc','LEG-WBC','legacy-wbc@example.com','2026-10-01T00:00:00.000Z')")
 r.run(`INSERT INTO package_orders(id,member_id,package_id,amount_usd,amount_eur,bv_value,status,activation_done,product_type,currency,created_at,validated_at,activated_at,package_expires_at,wbc_leader_coverage_expected)
  VALUES('legacy-order','legacy-wbc','pkg-wbc-4000',0,4000,800,'validated',1,'package','EUR',?,?,?,?,1)`,[launch,launch,launch,end])
 r.run(`INSERT INTO wbc_leader_subscription_coverage(id,source_order_id,member_id,wbc_package_id,leader_package_id,funded_amount_eur_cents,covered_months,starts_at,ends_at,status)
  VALUES('legacy-coverage','legacy-order','legacy-wbc','pkg-wbc-4000','pkg-leader-prestige-v2',400000,36,?,?,'active')`,[launch,end])
 assert.equal(f.scalar("SELECT dreamiles FROM dreamiles_wallet WHERE member_id='legacy-wbc'"),1200)
 assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE member_id='legacy-wbc'"),1)
 assert.equal(f.scalar("SELECT COUNT(*) FROM wbc_dreamiles_awards WHERE order_id='legacy-order'"),1)
 assert.equal(await acquisition.processDueWbcDreamiles(f.db,'legacy-coverage'),0)

 const offers=await acquisition.acquisitionPackageOffers(f.db,'existing',(await f.db.prepare("SELECT * FROM packages WHERE id='pkg-wbc-3500'").all()).results)
 assert.equal(offers[0].dreamiles_equivalent_package_id,'pkg-leader-prestige-v2')
 assert.equal(offers[0].dreamiles_calculation,'wbc_bv_multiplier')
 assert.equal(offers[0].dreamiles_initial_exact,'700.00')
 assert.equal(offers[0].dreamiles_monthly_exact,'0.00')
 assert.equal(offers[0].dreamiles_prepaid_36_exact,'700.00')
 assert.equal(f.scalar("SELECT COUNT(*) FROM dreamiles_transactions WHERE member_id='existing'"),0,'WBC decimal credits leaked to legacy ledger')
 assert.throws(()=>r.run("UPDATE wbc_leader_dreamiles_schedule SET eligible_usd_cents=350000"),/immutable/)
 assert.throws(()=>r.run("DELETE FROM wbc_dreamiles_prepaid_migration_0126"),/immutable/)
 r.close()
 console.log('WBC DreamMiles: PASS (9 exact BV multipliers, one award per future order, linked LEADER coverage preserved, legacy/decimal isolation, no double credit)')
}
main().catch(e=>{console.error(e);process.exit(1)})
