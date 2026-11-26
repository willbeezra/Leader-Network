// Isolated SQLite only: validates prospective WBC -> LEADER prepaid coverage.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const initSqlJs = require('sql.js')
const {createFixture,load} = require('./test-dreamiles-cutover.cjs')
const wbc = load('src/lib/wbc.ts')
const {checkSubscriptionAccess} = load('src/lib/mlm.ts')

const mapping = [
  [1000,'start'],[1500,'start'],[2000,'access'],[2500,'essentiel'],[3000,'essentiel'],
  [3500,'prestige'],[4000,'prestige'],[4500,'infinity'],[5000,'infinity'],
]
const leader = tier => `pkg-leader-${tier}-v2`
const wbcId = price => `pkg-wbc-${price}`

async function main() {
  const SQL = await initSqlJs()
  const f = createFixture(SQL), db = f.db, raw = f.raw
  raw.run(`
    CREATE TABLE packages(id TEXT PRIMARY KEY,name TEXT,payment_mode TEXT,price_monthly REAL,
      category_id TEXT,price_eur REAL,bv_value REAL);
    CREATE TABLE package_orders(
      id TEXT PRIMARY KEY,member_id TEXT NOT NULL,package_id TEXT NOT NULL,status TEXT,
      activation_done INTEGER DEFAULT 0,currency TEXT DEFAULT 'USD',amount_usd REAL DEFAULT 0,
      amount_eur REAL,bv_value REAL,product_type TEXT DEFAULT 'package',upgrade_from_package_id TEXT,
      upgrade_diff_amount REAL,upgrade_diff_bv REAL,admin_fee_amount REAL DEFAULT 0,linked_license_id TEXT,
      validated_at TEXT,activated_at TEXT,package_expires_at TEXT,created_at TEXT,
      subscription_suspended_at TEXT,subscription_next_billing_date TEXT
    );
    CREATE TABLE subscription_renewals(id TEXT PRIMARY KEY,member_id TEXT,package_order_id TEXT,
      package_id TEXT,period TEXT,status TEXT,billing_date TEXT,grace_expires_at TEXT,created_at TEXT);
    CREATE TABLE bv_events(id TEXT PRIMARY KEY,package_order_id TEXT,bv_amount REAL);
  `)
  for (const [,tier] of mapping) raw.run('INSERT OR IGNORE INTO packages VALUES(?,?,?,?,?,?,?)',
    [leader(tier),`LEADER ${tier.toUpperCase()}`,'subscription',tier==='start'?49:tier==='access'?99:149,'cat-leader',null,0])
  for (const [price] of mapping) raw.run('INSERT INTO packages VALUES(?,?,?,?,?,?,?)',
    [wbcId(price),`WBC ${price}`,'one_time',0,'cat-will-be-coaching',price,price/5])

  // This validated historical order exists before migration and must never be associated.
  raw.run(`INSERT INTO package_orders(id,member_id,package_id,status,activation_done,currency,amount_usd,amount_eur,activated_at,package_expires_at,created_at)
    VALUES('historical','a','pkg-wbc-1000','validated',1,'EUR',0,1000,'2026-01-01T00:00:00.000Z','2029-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')`)
  raw.run(fs.readFileSync('migrations/0124_wbc_leader_subscription_coverage.sql','utf8'))
  raw.run(fs.readFileSync('migrations/0135_package_category_upgrades.sql','utf8'))
  raw.run(fs.readFileSync('migrations/0138_wbc_historical_upgrade_bridge.sql','utf8'))

  assert.equal(f.scalar('SELECT COUNT(*) FROM wbc_leader_subscription_map'),9)
  assert.equal(f.scalar("SELECT wbc_leader_coverage_expected FROM package_orders WHERE id='historical'"),0)
  assert.equal(await wbc.ensureWbcLeaderCoverage(db,'historical'),null)
  assert.equal(f.scalar('SELECT COUNT(*) FROM wbc_leader_subscription_coverage'),0)

  for (const [price,tier] of mapping) {
    const order=`new-${price}`
    const start='2026-10-18T12:00:00.000Z'
    const end=wbc.expiresAfter36Months(new Date(start))
    raw.run(`INSERT INTO package_orders(id,member_id,package_id,status,activation_done,currency,amount_usd,amount_eur,activated_at,package_expires_at,created_at,wbc_leader_coverage_expected)
      VALUES(?,?,?,?,0,'EUR',0,?,NULL,NULL,?,0)`,[order,'a',wbcId(price),'validated',price,start])
    await db.batch([
      db.prepare(`UPDATE package_orders SET activation_done=1,activated_at=?,package_expires_at=?,wbc_leader_coverage_expected=1 WHERE id=?`).bind(start,end,order),
      wbc.prepareWbcLeaderCoverage(db,order),
    ])
    const coverage=await wbc.ensureWbcLeaderCoverage(db,order)
    assert.ok(coverage,order)
    assert.equal(coverage.leader_package_id,leader(tier))
    assert.equal(coverage.funded_amount_eur_cents,price*100)
    assert.equal(coverage.covered_months,36)
    assert.equal(coverage.ends_at,end)
    assert.equal((await wbc.ensureWbcLeaderCoverage(db,order)).id,coverage.id,'retry changed coverage')
    const access=await checkSubscriptionAccess(db,'a',leader(tier))
    assert.equal(access.active,true)
    assert.equal(access.coverage.leader_package_id,leader(tier))
  }

  assert.equal(f.scalar('SELECT COUNT(*) FROM wbc_leader_subscription_coverage'),9)
  // The source activation and coverage are committed as a single D1 batch.
  assert.equal(f.scalar('SELECT SUM(activation_done) FROM package_orders WHERE id LIKE \'new-%\''),9)
  assert.equal(f.scalar('SELECT COUNT(*) FROM subscription_renewals'),0,'prepaid coverage created monthly renewals')
  assert.equal(f.scalar('SELECT COUNT(*) FROM bv_events'),0,'prepaid coverage created BV')

  raw.run(`INSERT INTO package_orders(id,member_id,package_id,status,activation_done,currency,amount_usd,amount_eur,activated_at,package_expires_at,created_at,wbc_leader_coverage_expected)
    VALUES('wrong-amount','a','pkg-wbc-1000','validated',1,'EUR',0,999,'2026-10-18T12:00:00.000Z','2029-10-18T12:00:00.000Z','2026-10-18T12:00:00.000Z',1)`)
  assert.equal(await wbc.ensureWbcLeaderCoverage(db,'wrong-amount'),null)
  assert.throws(()=>raw.run("UPDATE wbc_leader_subscription_coverage SET ends_at='2030-01-01'"),/immutable/)
  assert.throws(()=>raw.run('DELETE FROM wbc_leader_subscription_map'),/immutable/)

  // WBC upgrade: pay only the EUR difference, retain the original expiry and
  // override only the mapped LEADER entitlement. No second base coverage.
  raw.run(`INSERT INTO members(id,unique_id,email,created_at) VALUES
    ('upgrade-wbc','WBC-UPGRADE','upgrade-wbc@example.com','2026-10-20T00:00:00.000Z')`)
  const upgradeStart='2026-10-20T10:00:00.000Z'
  const upgradeEnd=wbc.expiresAfter36Months(new Date(upgradeStart))
  raw.run(`INSERT INTO package_orders
    (id,member_id,package_id,status,activation_done,currency,amount_usd,amount_eur,price_eur,bv_value,
     product_type,validated_at,activated_at,package_expires_at,created_at,wbc_leader_coverage_expected)
    VALUES('wbc-base','upgrade-wbc','pkg-wbc-1000','validated',1,'EUR',0,1000,1000,200,
      'package',?,?,?,?,1)`,[upgradeStart,upgradeStart,upgradeEnd,upgradeStart])
  raw.run(`INSERT INTO wbc_leader_subscription_coverage
    (id,source_order_id,member_id,wbc_package_id,leader_package_id,funded_amount_eur_cents,
     covered_months,starts_at,ends_at,status)
    VALUES('upgrade-base-coverage','wbc-base','upgrade-wbc','pkg-wbc-1000','pkg-leader-start-v2',
      100000,36,?,?,'active')`,[upgradeStart,upgradeEnd])
  const upgradedAt='2026-10-20T12:00:00.000Z'
  raw.run(`INSERT INTO package_orders
    (id,member_id,package_id,status,activation_done,currency,amount_usd,amount_eur,price_eur,bv_value,
     product_type,upgrade_from_package_id,upgrade_diff_amount,upgrade_diff_bv,admin_fee_amount,
     validated_at,activated_at,package_expires_at,created_at,wbc_leader_coverage_expected)
    VALUES('wbc-upgrade','upgrade-wbc','pkg-wbc-2000','validated',1,'EUR',0,1000,2000,400,
      'upgrade','wbc-base',1000,200,0,?,?,?,?,0)`,[upgradedAt,upgradedAt,upgradeEnd,upgradedAt])
  const override=await wbc.ensureWbcCoverageUpgrade(db,'wbc-upgrade')
  assert.ok(override)
  assert.equal(override.target_leader_package_id,'pkg-leader-access-v2')
  assert.equal(override.paid_difference_eur_cents,100000)
  assert.equal(override.ends_at,upgradeEnd,'WBC upgrade restarted the 36-month term')
  assert.equal(f.scalar("SELECT COUNT(*) FROM wbc_leader_subscription_coverage WHERE member_id='upgrade-wbc'"),1)
  assert.equal((await wbc.getActiveWbcLeaderCoverage(db,'upgrade-wbc')).leader_package_id,'pkg-leader-access-v2')
  assert.equal((await wbc.getActiveWbcLeaderCoverage(db,'upgrade-wbc','pkg-leader-access-v2')).upgrade_order_id,'wbc-upgrade')
  assert.equal((await wbc.getActiveWbcLeaderCoverage(db,'upgrade-wbc','pkg-leader-start-v2')).leader_package_id,'pkg-leader-start-v2','higher WBC level must retain lower prepaid access')
  assert.throws(()=>raw.run("UPDATE wbc_leader_coverage_upgrades SET ends_at='2035-01-01'"),/immutable/)

  // A historical WBC order keeps its old BV snapshot and receives no retroactive
  // base coverage. Only its explicitly paid upgrade creates an immutable bridge.
  raw.run(`INSERT INTO members(id,unique_id,email,created_at) VALUES
    ('historical-upgrade','WBC-HISTORICAL-UPGRADE','historical-upgrade@example.com','2026-10-16T00:00:00.000Z')`)
  const historicalEnd='2029-10-16T11:23:41.611Z'
  raw.run(`INSERT INTO package_orders
    (id,member_id,package_id,status,activation_done,currency,amount_usd,amount_eur,price_eur,bv_value,
     product_type,validated_at,activated_at,package_expires_at,created_at,wbc_leader_coverage_expected)
    VALUES('historical-wbc-4000','historical-upgrade','pkg-wbc-4000','validated',1,'EUR',0,4000,NULL,3740,
      'package','2026-10-16T11:23:38.000Z','2026-10-16T11:23:41.611Z',?,'2026-10-16T11:23:00.000Z',0)`,[historicalEnd])
  const anchor=await wbc.getWbcUpgradeCoverageAnchor(db,'historical-upgrade','historical-wbc-4000')
  assert.ok(anchor)
  assert.equal(anchor.leader_package_id,'pkg-leader-prestige-v2')
  assert.equal(anchor.ends_at,historicalEnd)
  assert.equal(f.scalar("SELECT COUNT(*) FROM wbc_leader_subscription_coverage WHERE member_id='historical-upgrade'"),0)
  const historicalUpgradeAt='2026-10-21T10:00:00.000Z'
  raw.run(`INSERT INTO package_orders
    (id,member_id,package_id,status,activation_done,currency,amount_usd,amount_eur,price_eur,bv_value,
     product_type,upgrade_from_package_id,upgrade_diff_amount,upgrade_diff_bv,admin_fee_amount,
     validated_at,activated_at,package_expires_at,created_at,wbc_leader_coverage_expected)
    VALUES('historical-wbc-upgrade','historical-upgrade','pkg-wbc-4500','validated',1,'EUR',0,500,4500,900,
      'upgrade','historical-wbc-4000',500,100,0,?,?,?,?,0)`,
    [historicalUpgradeAt,historicalUpgradeAt,historicalEnd,historicalUpgradeAt])
  const historicalBridge=await wbc.ensureWbcHistoricalCoverageUpgrade(db,'historical-wbc-upgrade')
  assert.ok(historicalBridge)
  assert.equal(historicalBridge.source_leader_package_id,'pkg-leader-prestige-v2')
  assert.equal(historicalBridge.target_leader_package_id,'pkg-leader-infinity-v2')
  assert.equal(historicalBridge.paid_difference_eur_cents,50000)
  assert.equal(historicalBridge.ends_at,historicalEnd)
  assert.equal(f.scalar("SELECT COUNT(*) FROM wbc_leader_subscription_coverage WHERE member_id='historical-upgrade'"),0,
    'historical bridge must not create a retroactive base coverage')
  assert.equal((await wbc.getActiveWbcLeaderCoverage(db,'historical-upgrade')).leader_package_id,'pkg-leader-infinity-v2')
  assert.equal((await wbc.getActiveWbcLeaderCoverage(db,'historical-upgrade','pkg-leader-prestige-v2')).leader_package_id,'pkg-leader-prestige-v2')
  assert.equal((await wbc.ensureWbcHistoricalCoverageUpgrade(db,'historical-wbc-upgrade')).id,historicalBridge.id)
  assert.equal(f.scalar("SELECT COUNT(*) FROM wbc_historical_coverage_upgrades WHERE upgrade_order_id='historical-wbc-upgrade'"),1)
  assert.throws(()=>raw.run("UPDATE wbc_historical_coverage_upgrades SET ends_at='2035-01-01'"),/immutable/)

  f.raw.close()
  console.log('WBC LEADER coverage: PASS (9 mappings, 36 months, exact funding, historical bridge, immutable upgrade override, no restart/billing/BV)')
}
main().catch(error=>{console.error(error);process.exit(1)})
