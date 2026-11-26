const assert = require('node:assert/strict')
const fs = require('node:fs')
const initSqlJs = require('sql.js')

async function main() {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE members (
      id TEXT PRIMARY KEY, unique_id TEXT UNIQUE NOT NULL, email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, first_name TEXT NOT NULL, last_name TEXT NOT NULL,
      wallet_balance REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE wallets (
      id TEXT PRIMARY KEY, member_id TEXT UNIQUE NOT NULL REFERENCES members(id),
      balance REAL NOT NULL DEFAULT 0, pending_balance REAL NOT NULL DEFAULT 0,
      total_earned REAL NOT NULL DEFAULT 0, total_withdrawn REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE compensation_config (
      id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, value TEXT NOT NULL,
      description TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE withdrawals (
      id TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id), amount REAL NOT NULL,
      fee REAL NOT NULL DEFAULT 0, net_amount REAL NOT NULL, paypal_email TEXT NOT NULL,
      pin_verified INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wallet_transactions (
      id TEXT PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id), wallet_type TEXT NOT NULL,
      transaction_type TEXT NOT NULL, amount REAL NOT NULL, balance_before REAL, balance_after REAL,
      description TEXT, reference_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    INSERT INTO members VALUES ('old','LDR000001','old@example.com','x:y','Old','Member',500);
    INSERT INTO members VALUES ('root','ROOT','root@example.com','x:y','Root','System',0);
    INSERT INTO wallets VALUES ('w-old','old',500,0,500,0);
  `)

  const migration = fs.readFileSync('migrations/0140_existing_member_withdrawal_hold.sql', 'utf8')
  db.run(migration)
  assert.equal(db.exec(`SELECT COUNT(*) FROM existing_member_withdrawal_holds`)[0].values[0][0], 1)
  assert.equal(db.exec(`SELECT snapshot_balance FROM existing_member_withdrawal_holds WHERE member_id='old'`)[0].values[0][0], 500)

  db.run(`INSERT INTO wallet_transactions
    (id,member_id,wallet_type,transaction_type,amount,balance_before,balance_after)
    VALUES ('commission','old','principal','prime_leadership_daily',200,500,700)`)
  assert.equal(db.exec(`SELECT new_commission_available FROM existing_member_withdrawal_holds WHERE member_id='old'`)[0].values[0][0], 200)

  db.run(`INSERT INTO withdrawals
    (id,member_id,amount,fee,net_amount,paypal_email,pin_verified,status,existing_member_new_commission_amount)
    VALUES ('allowed','old',200,0,200,'old@example.com',1,'pending',200)`)
  assert.equal(db.exec(`SELECT new_commission_available FROM existing_member_withdrawal_holds WHERE member_id='old'`)[0].values[0][0], 0)

  assert.throws(() => db.run(`INSERT INTO withdrawals
    (id,member_id,amount,fee,net_amount,paypal_email,pin_verified,status,existing_member_new_commission_amount)
    VALUES ('blocked','old',1,0,1,'old@example.com',1,'pending',0)`))

  db.run(`UPDATE withdrawals SET status='rejected' WHERE id='allowed'`)
  assert.equal(db.exec(`SELECT new_commission_available FROM existing_member_withdrawal_holds WHERE member_id='old'`)[0].values[0][0], 200)

  db.run(`UPDATE existing_member_withdrawal_holds SET new_commission_available=100 WHERE member_id='old'`)
  assert.throws(() => db.run(`INSERT INTO withdrawals
    (id,member_id,amount,fee,net_amount,paypal_email,pin_verified,status,existing_member_new_commission_amount)
    VALUES ('over-allocated','old',200,0,200,'old@example.com',1,'pending',200)`))

  db.run(`INSERT INTO members VALUES ('new','LDR000002','new@example.com','x:y','New','Member',300)`)
  db.run(`INSERT INTO wallets VALUES ('w-new','new',300,0,300,0)`)
  assert.equal(db.exec(`SELECT COUNT(*) FROM existing_member_withdrawal_holds WHERE member_id='new'`)[0].values[0][0], 0)

  const memberRoutes = fs.readFileSync('src/routes/members.ts', 'utf8')
  const adminRoutes = fs.readFileSync('src/routes/admin.ts', 'utf8')
  const memberApp = fs.readFileSync('public/static/member-app.js', 'utf8')
  const adminApp = fs.readFileSync('public/static/admin-app.js', 'utf8')
  assert.match(memberRoutes, /getExistingMemberWithdrawalState/)
  assert.match(memberRoutes, /existing_member_new_commission_amount/)
  assert.match(memberRoutes, /withdrawable_balance/)
  assert.match(adminRoutes, /existing_member_balance_unlock_at/)
  assert.match(memberApp, /wdConfig\.withdrawable_balance \?\? _wTotal/)
  assert.match(adminApp, /wd-cfg-existing-unlock/)

  console.log('Existing-member withdrawal hold: PASS (snapshot, new commissions, allocation guard, rejection, new-member exclusion)')
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
