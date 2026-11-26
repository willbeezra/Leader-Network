const assert = require('node:assert/strict')
const fs = require('node:fs')
const initSqlJs = require('sql.js')

const expected = new Map([
  ['pkg-wbc-1000', 200],
  ['pkg-wbc-1500', 300],
  ['pkg-wbc-2000', 400],
  ['pkg-wbc-2500', 500],
  ['pkg-wbc-3000', 600],
  ['pkg-wbc-3500', 700],
  ['pkg-wbc-4000', 800],
  ['pkg-wbc-4500', 900],
  ['pkg-wbc-5000', 1000],
])
const expectedSynex = new Map([
  ['pkg-production', [600, 150]],
  ['pkg-developpement', [1000, 250]],
  ['pkg-pinacle', [1500, 375]],
  ['pkg-influence', [2000, 500]],
])

async function main() {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run(`
    CREATE TABLE packages (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      price_usd REAL,
      price_eur REAL,
      bv_value REAL,
      is_active INTEGER,
      currency TEXT,
      dreamiles_rate REAL,
      deleted_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE system_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE package_orders (
      id TEXT PRIMARY KEY,
      package_id TEXT NOT NULL,
      bv_value REAL NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE bv_events (
      id TEXT PRIMARY KEY,
      package_order_id TEXT NOT NULL,
      bv_amount REAL NOT NULL
    );
  `)

  for (const [id] of expected) {
    const price = Number(id.slice('pkg-wbc-'.length))
    db.run('INSERT INTO packages VALUES (?,?,?,?,?,?,?,?,?,?)', [id, `WBC ${price}`, null, price, 9999, 1, 'EUR', 0, null, null])
  }
  for (const [id, [price, targetBv]] of expectedSynex) {
    db.run('INSERT INTO packages VALUES (?,?,?,?,?,?,?,?,?,?)', [id, id, price, null, targetBv * 1.6, 1, 'USD', 0, null, null])
  }
  db.run("INSERT INTO packages VALUES ('pkg-leader-start-v2','LEADER START',NULL,NULL,30,1,'USD',1,NULL,NULL)")
  db.run("INSERT INTO package_orders VALUES ('historical-order','pkg-wbc-1000',1110,'validated')")
  db.run("INSERT INTO bv_events VALUES ('historical-event','historical-order',1110)")
  db.run("INSERT INTO package_orders VALUES ('historical-synex-order','pkg-production',240,'validated')")
  db.run("INSERT INTO bv_events VALUES ('historical-synex-event','historical-synex-order',240)")

  const migration = fs.readFileSync('migrations/0123_wbc_bv_catalog_correction.sql', 'utf8')
  const synexMigration = fs.readFileSync('migrations/0132_synex_bv_prospective.sql', 'utf8')
  const beforeNonBv = db.exec("SELECT id,name,price_usd,price_eur,is_active,currency,dreamiles_rate,deleted_at FROM packages ORDER BY id")[0].values
  db.run(migration)
  db.run(migration)
  db.run(synexMigration)
  db.run(synexMigration)

  const rows = db.exec("SELECT id,bv_value FROM packages WHERE id LIKE 'pkg-wbc-%' ORDER BY id")[0].values
  assert.equal(rows.length, expected.size)
  for (const [id, bv] of rows) assert.equal(bv, expected.get(id), id)

  for (const [id, [price, bv]] of expectedSynex) {
    const row = db.exec(`SELECT price_usd,bv_value FROM packages WHERE id='${id}'`)[0].values[0]
    assert.deepEqual(row, [price, bv], id)
  }

  assert.equal(db.exec("SELECT bv_value FROM packages WHERE id='pkg-leader-start-v2'")[0].values[0][0], 30)
  assert.deepEqual(db.exec("SELECT id,name,price_usd,price_eur,is_active,currency,dreamiles_rate,deleted_at FROM packages ORDER BY id")[0].values, beforeNonBv)
  assert.equal(db.exec("SELECT bv_value FROM package_orders WHERE id='historical-order'")[0].values[0][0], 1110)
  assert.equal(db.exec("SELECT bv_amount FROM bv_events WHERE id='historical-event'")[0].values[0][0], 1110)
  assert.equal(db.exec("SELECT bv_value FROM package_orders WHERE id='historical-synex-order'")[0].values[0][0], 240)
  assert.equal(db.exec("SELECT bv_amount FROM bv_events WHERE id='historical-synex-event'")[0].values[0][0], 240)
  assert.equal(db.exec("SELECT COUNT(*) FROM system_config WHERE key='synex_bv_prospective_started_at'")[0].values[0][0], 1)

  db.close()
  console.log('BV catalogues: PASS (WBC + prospective SYNEX exact values, idempotent, historical records unchanged)')
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
