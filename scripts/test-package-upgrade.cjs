// Isolated upgrade tests only: no credentials, production database, commissions, bonus or ranks.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const initSqlJs = require('sql.js')
const { adapter, load } = require('./test-dreamiles-cutover.cjs')
const upgrade = load('src/lib/package-upgrade.ts')

async function main() {
  const SQL = await initSqlJs()
  const raw = new SQL.Database()
  raw.run(`
    CREATE TABLE packages (
      id TEXT PRIMARY KEY, category_id TEXT, is_active INTEGER, deleted_at TEXT,
      price_usd REAL, price_eur REAL, bv_value REAL
    );
    CREATE TABLE package_orders (
      id TEXT PRIMARY KEY, member_id TEXT, package_id TEXT, price_usd REAL, price_eur REAL, bv_value REAL,
      amount_usd REAL, amount_eur REAL, currency TEXT, admin_fee_amount REAL, linked_license_id TEXT, product_type TEXT,
      upgrade_from_package_id TEXT, upgrade_diff_amount REAL, upgrade_diff_bv REAL,
      status TEXT, activation_done INTEGER, validated_at TEXT, created_at TEXT
    );
    INSERT INTO packages VALUES
      ('pkg-production','cat-synex',1,NULL,600,NULL,150),
      ('pkg-developpement','cat-synex',1,NULL,1000,NULL,250),
      ('pkg-other','cat-other',1,NULL,1200,NULL,300);
    INSERT INTO package_orders VALUES
      ('source','member-1','pkg-production',600,NULL,150,600,NULL,'USD',0,NULL,'package',NULL,NULL,NULL,'validated',1,'2026-10-20 10:00:00','2026-10-20 09:00:00'),
      ('upgrade','member-1','pkg-developpement',1000,NULL,250,400,NULL,'USD',0,NULL,'upgrade','source',400,100,'pending',0,NULL,'2026-10-20 11:00:00');
  `)
  raw.run(`ALTER TABLE package_orders ADD COLUMN payment_method TEXT`)
  const db = adapter(raw)
  const order = await db.prepare(`SELECT * FROM package_orders WHERE id='upgrade'`).first()

  assert.equal(await upgrade.validateUpgradeIntegrity(db, order), null)
  raw.run(`UPDATE package_orders SET payment_method='admin_grant' WHERE id='source'`)
  assert.match(await upgrade.validateUpgradeIntegrity(db, order), /attribution administrative gratuite/,
    'free access must never produce a paid upgrade discount')
  raw.run(`UPDATE package_orders SET payment_method='manual' WHERE id='source'`)
  assert.match(await upgrade.validateUpgradeIntegrity(db, {...order,payment_method:'admin_grant'}), /attribution administrative gratuite/,
    'the grant payment method cannot be used for a paid upgrade')
  assert.equal(upgrade.expectedOrderPaymentCents({ amount_usd: 400, admin_fee_amount: 49 }, 97), 54600)
  assert.equal(upgrade.isGovernedPackageCategory('cat-synex'), true)
  assert.equal(upgrade.isGovernedPackageCategory('cat-will-be-coaching'), true)
  assert.equal(upgrade.isGovernedPackageCategory('cat-leader'), true)
  assert.equal(upgrade.isGovernedPackageCategory('cat-other'), false)

  const sourceWbc={id:'wbc-source',member_id:'m',package_id:'pkg-wbc-1000',category_id:'cat-will-be-coaching',status:'validated',activation_done:1,currency:'EUR',price_eur:1000,bv_value:200}
  const targetWbc={id:'pkg-wbc-2000',category_id:'cat-will-be-coaching'}
  const orderWbc={id:'wbc-upgrade',member_id:'m',package_id:'pkg-wbc-2000',product_type:'upgrade',upgrade_from_package_id:'wbc-source',currency:'EUR',price_eur:2000,price_usd:0,amount_eur:1000,amount_usd:0,bv_value:400,upgrade_diff_amount:1000,upgrade_diff_bv:200}
  assert.equal(upgrade.validateUpgradeSnapshot(orderWbc,sourceWbc,targetWbc,'wbc-source'),null,'WBC same-category upgrade rejected')
  assert.equal(upgrade.validateUpgradeSnapshot(orderWbc,{...sourceWbc,bv_value:3740},targetWbc,'wbc-source'),null,
    'historical WBC BV scale must not block a higher current WBC level')
  assert.equal(upgrade.canonicalWbcUpgradeBv('pkg-wbc-4000'),800)
  assert.match(upgrade.validateUpgradeSnapshot({...orderWbc,package_id:'pkg-developpement'},sourceWbc,{id:'pkg-developpement',category_id:'cat-synex'},'wbc-source'),/même catégorie/)
  const sourceLeader={id:'leader-source',member_id:'m2',category_id:'cat-leader',status:'validated',activation_done:1,currency:'USD',price_usd:199,bv_value:100}
  const orderLeader={id:'leader-upgrade',member_id:'m2',package_id:'leader-target',product_type:'upgrade',upgrade_from_package_id:'leader-source',currency:'USD',price_usd:349,amount_usd:150,bv_value:200,upgrade_diff_amount:150,upgrade_diff_bv:100}
  assert.equal(upgrade.validateUpgradeSnapshot(orderLeader,sourceLeader,{id:'leader-target',category_id:'cat-leader'},'leader-source'),null,'LEADER same-category upgrade rejected')
  assert.equal(upgrade.isExpiredManualUpgrade({ product_type: 'upgrade', created_at: '2026-10-01 00:00:00' }, Date.parse('2026-10-20T00:00:00Z')), true)
  assert.equal(upgrade.isExpiredManualUpgrade({ product_type: 'upgrade', created_at: '2026-10-19 00:00:00' }, Date.parse('2026-10-20T00:00:00Z')), false)
  assert.equal(upgrade.isExpiredManualUpgrade({ product_type: 'upgrade', created_at: '2026-10-01', paypal_order_id: 'psp-1' }, Date.parse('2026-10-20T00:00:00Z')), false)

  raw.run(`UPDATE package_orders SET package_id='pkg-other',price_usd=1200,bv_value=300,amount_usd=600,upgrade_diff_amount=600,upgrade_diff_bv=150 WHERE id='upgrade'`)
  assert.match(await upgrade.validateUpgradeIntegrity(db, await db.prepare(`SELECT * FROM package_orders WHERE id='upgrade'`).first()), /même catégorie/)

  raw.run(`UPDATE package_orders SET package_id='pkg-developpement',price_usd=1000,bv_value=250,amount_usd=401,upgrade_diff_amount=400,upgrade_diff_bv=100 WHERE id='upgrade'`)
  assert.match(await upgrade.validateUpgradeIntegrity(db, await db.prepare(`SELECT * FROM package_orders WHERE id='upgrade'`).first()), /Différentiel/)

  raw.run(`UPDATE package_orders SET amount_usd=400 WHERE id='upgrade'; UPDATE packages SET price_usd=9999,bv_value=9999 WHERE id='pkg-production'`)
  assert.equal(await upgrade.validateUpgradeIntegrity(db, await db.prepare(`SELECT * FROM package_orders WHERE id='upgrade'`).first()), null,
    'catalogue source changes must not replace the historical source snapshot')
  raw.run(`UPDATE package_orders SET price_usd=NULL WHERE id='source'`)
  assert.equal(await upgrade.validateUpgradeIntegrity(db, await db.prepare(`SELECT * FROM package_orders WHERE id='upgrade'`).first()), null,
    'legacy orders without price_usd must use their immutable amount_usd snapshot')
  raw.run(`UPDATE packages SET is_active=0,deleted_at='2026-10-21' WHERE id='pkg-developpement'`)
  assert.equal(await upgrade.validateUpgradeIntegrity(db, await db.prepare(`SELECT * FROM package_orders WHERE id='upgrade'`).first()), null,
    'a paid order keeps its target snapshot even if the catalogue later changes')

  raw.run(`INSERT INTO package_orders VALUES
    ('newer','member-1','pkg-developpement',1000,NULL,250,1000,NULL,'USD',0,NULL,'package',NULL,NULL,NULL,'validated',1,'2026-10-20 12:00:00','2026-10-20 12:00:00','admin_grant')`)
  assert.equal(await upgrade.validateUpgradeIntegrity(db, await db.prepare(`SELECT * FROM package_orders WHERE id='upgrade'`).first()), null,
    'a later free grant must not replace an actual paid upgrade source')
  raw.run(`UPDATE package_orders SET payment_method='manual' WHERE id='newer'`)
  assert.match(await upgrade.validateUpgradeIntegrity(db, await db.prepare(`SELECT * FROM package_orders WHERE id='upgrade'`).first()), /package plus récent/)

  const memberRoute=fs.readFileSync('src/routes/members.ts','utf8')
  const wbcBlockStart=memberRoute.indexOf('if (isWbcUpgrade) {',memberRoute.indexOf('// 5. Créer la commande'))
  const sqlStart=memberRoute.indexOf('`INSERT INTO package_orders',wbcBlockStart)+1
  const sqlEnd=memberRoute.indexOf('`',sqlStart)
  assert.ok(wbcBlockStart>0&&sqlStart>0&&sqlEnd>sqlStart,'WBC upgrade INSERT must remain present')
  const wbcInsert=memberRoute.slice(sqlStart,sqlEnd)
  assert.match(wbcInsert,/VALUES \(\?,\?,\?,0,\?,0,\?,'EUR',\?,'pending','manual','upgrade',\?,\?,\?,0\)/)
  assert.doesNotThrow(()=>raw.run(wbcInsert,['wbc-created','member-wbc','pkg-wbc-3500',3500,2500,700,'wbc-source',2500,500]),
    'WBC upgrade INSERT columns, values and bindings must stay aligned')
  assert.equal(raw.exec("SELECT amount_eur,upgrade_diff_amount,upgrade_diff_bv,admin_fee_amount FROM package_orders WHERE id='wbc-created'")[0].values[0].join(','),'2500,2500,500,0')

  raw.close()
  console.log('Package upgrade safety: PASS (SYNEX/WBC/LEADER same-category, cross-category denial, snapshots, amount, active source, stale order)')
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
