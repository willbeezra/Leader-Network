const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const initSqlJs = require('sql.js')

const root = path.resolve(__dirname, '..')
const migration = fs.readFileSync(path.join(root, 'migrations/0145_legacy_permission_entitlements.sql'), 'utf8')
const expansionMigration = fs.readFileSync(path.join(root, 'migrations/0152_expand_legacy_permission_entitlements.sql'), 'utf8')
const membersRoute = fs.readFileSync(path.join(root, 'src/routes/members.ts'), 'utf8')
const adminRoute = fs.readFileSync(path.join(root, 'src/routes/admin.ts'), 'utf8')
const memberUi = fs.readFileSync(path.join(root, 'public/static/member-app.js'), 'utf8')
const index = fs.readFileSync(path.join(root, 'src/index.tsx'), 'utf8')

assert.match(migration, /candidate_count = 89/)
assert.match(migration, /legacy_backoffice_permission_300/)
assert.match(migration, /package_name = 'Package Permission'/)
assert.match(migration, /package_id = 'pkg-developpement'/)
assert.match(migration, /payment_method = 'import'/)
assert.match(migration, /amount_usd = 300/)
assert.doesNotMatch(migration, /UPDATE\s+(?:members|package_orders|packages|commissions|wallets|ranks?)/i)
assert.doesNotMatch(migration, /INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+(?:package_orders|commissions|wallets|dreamiles)/i)
assert.match(expansionMigration, /candidate_count = 16/)
assert.match(expansionMigration, /production_count = 15/)
assert.match(expansionMigration, /developpement_count = 1/)
assert.match(expansionMigration, /master_historical_bv_permission_300/)
assert.doesNotMatch(expansionMigration, /UPDATE\s+(?:members|package_orders|packages|commissions|wallets|ranks?)/i)
assert.doesNotMatch(expansionMigration, /INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+(?:package_orders|commissions|wallets|dreamiles)/i)
assert.match(membersRoute, /legacy_package_entitlements/)
assert.match(membersRoute, /legacyEntitlements/)
assert.match(membersRoute, /COALESCE\(lpe\.legacy_package_name, p\.name\)/)
assert.match(membersRoute, /Achat package : ' \|\| COALESCE\(lpe\.legacy_package_name, p\.name, 'Package'\)/)
assert.match(membersRoute, /Upgrade → ' \|\| COALESCE\(lpe\.legacy_package_name, p\.name, 'Package'\)/)
assert.match(membersRoute, /master_historical_bv_permission_300/)
assert.match(adminRoute, /lpe\.legacy_package_name \|\| ' — ' \|\| printf\('\%\.0f USD', lpe\.legacy_price_usd\)/)
assert.match(memberUi, /Mon pack historique/)
assert.match(memberUi, /non disponible à la vente/)
assert.match(memberUi, /renderLegacyPackageEntitlements/)
assert.match(index, /member-app\.js\?v=20261113-password-recovery/)
assert.doesNotMatch(memberUi, /legacyEntitlements[^\n]{0,200}(?:wizardStart|order|acheter)/i)

async function main() {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE members(
      id TEXT PRIMARY KEY, unique_id TEXT, email TEXT, package_name TEXT, package_type TEXT,
      package_purchased INTEGER, activation_done INTEGER, member_status TEXT,
      account_status TEXT, created_at TEXT
    );
    CREATE TABLE packages(id TEXT PRIMARY KEY,name TEXT,slug TEXT);
    CREATE TABLE package_orders(
      id TEXT PRIMARY KEY,member_id TEXT,package_id TEXT,status TEXT,
      activation_done INTEGER,payment_method TEXT,amount_usd REAL,created_at TEXT,
      FOREIGN KEY(member_id) REFERENCES members(id),
      FOREIGN KEY(package_id) REFERENCES packages(id)
    );
    CREATE TABLE commissions(id TEXT PRIMARY KEY,amount REAL);
    CREATE TABLE wallets(member_id TEXT PRIMARY KEY,balance REAL);
    CREATE TABLE dreamiles_wallet(member_id TEXT PRIMARY KEY,dreamiles INTEGER);
    CREATE TABLE master_historical_bv(
      username TEXT, package_name TEXT, plan_purchase_date TEXT,
      plan_amount_paid REAL, historical_bv REAL
    );
    INSERT INTO packages VALUES('pkg-developpement','DÉVELOPPEMENT','developpement');
    INSERT INTO packages VALUES('pkg-production','PRODUCTION','production');
    INSERT INTO commissions VALUES('c1',123.45);
    INSERT INTO wallets VALUES('financial-control',999.99);
    INSERT INTO dreamiles_wallet VALUES('financial-control',777);
  `)
  for (let i = 1; i <= 89; i++) {
    db.run(`INSERT INTO members VALUES(?,?,?,?,?,?,?,?,?,?)`, [`m${i}`,`m${i}`,`m${i}@example.test`,'Package Permission','pkg-developpement',1,1,'AMI','active','2025-01-01'])
    db.run(`INSERT INTO package_orders VALUES(?,?,?,?,?,?,?,?)`, [`o${i}`,`m${i}`,'pkg-developpement','validated',1,'import',300,`2025-01-${String((i % 28) + 1).padStart(2,'0')}`])
  }
  db.run(`INSERT INTO members VALUES('other','other','other@example.test','Package DÉVELOPPEMENT','pkg-developpement',1,1,'AMI','active','2025-01-01')`)
  db.run(`INSERT INTO package_orders VALUES('other-order','other','pkg-developpement','validated',1,'import',300,'2025-01-01')`)
  for (let i = 1; i <= 16; i++) {
    const memberId = `expanded${i}`
    const packageId = i === 16 ? 'pkg-developpement' : 'pkg-production'
    db.run(`INSERT INTO members VALUES(?,?,?,?,?,?,?,?,?,?)`, [memberId,memberId,`${memberId}@example.test`,'Pack Permission',packageId,1,1,'AMI','active','2025-08-01'])
    db.run(`INSERT INTO package_orders VALUES(?,?,?,?,?,?,?,?)`, [`expanded-order${i}`,memberId,packageId,'validated',1,'import',300,`2025-08-${String(i).padStart(2,'0')}`])
    db.run(`INSERT INTO master_historical_bv VALUES(?,?,?,?,?)`, [memberId,'Pack Permission',`2025-08-${String(i).padStart(2,'0')}`,300,100])
  }
  const financialBefore = db.exec(`SELECT (SELECT SUM(amount) FROM commissions),(SELECT SUM(balance) FROM wallets),(SELECT SUM(dreamiles) FROM dreamiles_wallet)`)[0].values[0]
  db.run(migration)
  const count = db.exec(`SELECT COUNT(*) FROM legacy_package_entitlements`)[0].values[0][0]
  const wrong = db.exec(`SELECT COUNT(*) FROM legacy_package_entitlements WHERE legacy_package_name!='Package Permission' OR legacy_price_usd!=300 OR package_id!='pkg-developpement'`)[0].values[0][0]
  const financialAfter = db.exec(`SELECT (SELECT SUM(amount) FROM commissions),(SELECT SUM(balance) FROM wallets),(SELECT SUM(dreamiles) FROM dreamiles_wallet)`)[0].values[0]
  assert.equal(count, 89)
  assert.equal(wrong, 0)
  assert.deepEqual(financialAfter, financialBefore)
  db.run(expansionMigration)
  assert.equal(db.exec(`SELECT COUNT(*) FROM legacy_package_entitlements`)[0].values[0][0], 105)
  assert.equal(db.exec(`SELECT COUNT(*) FROM legacy_package_entitlements WHERE source='master_historical_bv_permission_300'`)[0].values[0][0], 16)
  assert.equal(db.exec(`SELECT COUNT(*) FROM legacy_package_entitlements WHERE source='master_historical_bv_permission_300' AND package_id='pkg-production'`)[0].values[0][0], 15)
  assert.equal(db.exec(`SELECT COUNT(*) FROM legacy_package_entitlements WHERE source='master_historical_bv_permission_300' AND package_id='pkg-developpement'`)[0].values[0][0], 1)
  assert.deepEqual(db.exec(`SELECT (SELECT SUM(amount) FROM commissions),(SELECT SUM(balance) FROM wallets),(SELECT SUM(dreamiles) FROM dreamiles_wallet)`)[0].values[0], financialBefore)
  db.run(migration)
  db.run(expansionMigration)
  assert.equal(db.exec(`SELECT COUNT(*) FROM legacy_package_entitlements`)[0].values[0][0], 105)
  assert.deepEqual(db.exec(`SELECT (SELECT SUM(amount) FROM commissions),(SELECT SUM(balance) FROM wallets),(SELECT SUM(dreamiles) FROM dreamiles_wallet)`)[0].values[0], financialBefore)
  db.close()
  console.log('Legacy Permission entitlements (105 members): PASS')
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
