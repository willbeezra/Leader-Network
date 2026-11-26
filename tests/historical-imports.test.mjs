import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const temp = mkdtempSync(join(tmpdir(), 'leader-import-integrity-'));
after(() => rmSync(temp, { recursive: true, force: true }));
await build({ stdin: { contents: `export * from './src/lib/license-entitlement.ts';
 export { readMemberAndLicense, isActiveFinstrategiaLicense } from './src/lib/finstrategia-sso.ts';
 export { runLicenseCheckExpired } from './src/routes/admin.ts';
 export { members } from './src/routes/members.ts';
 export { createJWT } from './src/lib/auth.ts';`, resolveDir: process.cwd() },
 bundle: true, platform: 'node', format: 'esm', outfile: join(temp, 'app.mjs'), logLevel: 'silent' });
const api = await import(pathToFileURL(join(temp, 'app.mjs')));
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Network forbidden in import tests'); };
after(() => { globalThis.fetch = originalFetch; });

function fixture(t) {
 const sqlite = new DatabaseSync(':memory:');
 t.after(() => sqlite.close());
 sqlite.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE members(id TEXT PRIMARY KEY, unique_id TEXT, email TEXT, first_name TEXT, last_name TEXT,
 country TEXT, account_status TEXT DEFAULT 'active', auth_version INTEGER DEFAULT 0, license_active INTEGER DEFAULT 1,
 license_expires_at TEXT DEFAULT '2090-01-01', member_status TEXT DEFAULT 'AMI', updated_at TEXT,
 left_bv_total REAL DEFAULT 100, right_bv_total REAL DEFAULT 200, wallet_balance REAL DEFAULT 99);
 CREATE TABLE finstrategia_licenses(id TEXT PRIMARY KEY, member_id TEXT REFERENCES members(id), status TEXT DEFAULT 'active',
 price_usd REAL DEFAULT 99, payment_method TEXT DEFAULT 'manual', starts_at TEXT DEFAULT '2024-01-01',
 expires_at TEXT DEFAULT '2090-01-01', created_at TEXT DEFAULT '2024-01-01', updated_at TEXT DEFAULT '2024-01-01');
 CREATE TABLE compensation_config(key TEXT PRIMARY KEY,value TEXT);
 CREATE TABLE packages(id TEXT PRIMARY KEY,slug TEXT);
 CREATE TABLE package_orders(id TEXT PRIMARY KEY,member_id TEXT,package_id TEXT,status TEXT,
 payment_method TEXT DEFAULT 'manual', activation_done INTEGER DEFAULT 1, activated_at TEXT, package_expires_at TEXT);
 CREATE TABLE notifications(id TEXT PRIMARY KEY,member_id TEXT,type TEXT,title TEXT,message TEXT,created_at TEXT DEFAULT CURRENT_TIMESTAMP);
 CREATE TABLE bv_logs(member_id TEXT,bv_amount REAL,bv_type TEXT);
 CREATE TABLE hidden_member_transactions(source_type TEXT, source_id TEXT, member_id TEXT, reason TEXT);
 INSERT INTO members(id,unique_id,email,first_name,last_name) VALUES('m','fixture','fixture@example.invalid','Test','Member');`);
 // Seed an old package row before enabling the migration; it is never a receipt.
 sqlite.exec(`INSERT INTO finstrategia_licenses(id,member_id,payment_method,price_usd) VALUES('ghost','m','import',1500);`);
 sqlite.exec(readFileSync('migrations/0154_historical_import_integrity.sql', 'utf8'));
 sqlite.exec(`INSERT INTO legacy_license_import_reviews(license_id,member_id,source_kind,original_snapshot)
 VALUES('ghost','m','package_import','{}');`);
 return { sqlite, prepare(sql) {
  return { args: [], bind(...args) { this.args=args; return this; },
   async first() { return sqlite.prepare(sql).get(...this.args)||null; },
   async all() { return { results:sqlite.prepare(sql).all(...this.args) }; },
   async run() { return {success:true,meta:{changes:Number(sqlite.prepare(sql).run(...this.args).changes)}}; }
  };
 }};
}

test('historical imports require matching original payment evidence, including INSERT OR IGNORE', t => {
 const db=fixture(t), s=db.sqlite;
 for (const insert of ['INSERT','INSERT OR IGNORE']) assert.throws(() => s.exec(`${insert} INTO finstrategia_licenses(id,member_id,payment_method,price_usd) VALUES('unproved','m','import',1500)`), /verified payment evidence/);
 s.exec(`INSERT INTO historical_license_payment_evidence(license_id,member_id,source_sha256,source_payment_id,paid_at,amount_usd,expires_at)
 VALUES('proved','m','${'a'.repeat(64)}','receipt-1','2024-01-01',50,'2025-01-01');`);
 assert.throws(()=>s.exec(`INSERT INTO finstrategia_licenses(id,member_id,payment_method,price_usd,expires_at) VALUES('proved','m','import',1500,'2025-01-01')`),/verified payment evidence/);
 s.exec(`INSERT INTO finstrategia_licenses(id,member_id,payment_method,price_usd,expires_at) VALUES('proved','m','import',50,'2025-01-01');
 INSERT INTO finstrategia_licenses(id,member_id,payment_method) VALUES('current','m','wallet');`);
 assert.equal(s.prepare('SELECT count(*) n FROM finstrategia_licenses').get().n,3);
});
test('restored BV survives a global reset and permits new volume', t => {
 const s=fixture(t).sqlite;
 s.exec(`INSERT INTO historical_bv_baselines(member_id,right_bv,evidence_reference) VALUES('m',200,'documented');`);
 assert.throws(()=>s.exec('UPDATE members SET left_bv_total=0,right_bv_total=0'),/baseline/);
 assert.equal(s.prepare('SELECT left_bv_total v FROM members').get().v,100);
 s.exec('UPDATE members SET right_bv_total=right_bv_total+10');
 assert.equal(s.prepare('SELECT right_bv_total v FROM members').get().v,210);
});
test('payment reports exclude imported packs and reviewed rows do not block existing deletions', t => {
 const s=fixture(t).sqlite;
 s.exec("INSERT INTO finstrategia_licenses(id,member_id,price_usd) VALUES('paid','m',99)");
 assert.equal(s.prepare('SELECT SUM(price_usd) amount FROM reportable_finstrategia_licenses').get().amount,99);
 s.exec("DELETE FROM finstrategia_licenses WHERE id='ghost'");
 assert.equal(s.prepare('SELECT count(*) n FROM legacy_license_import_reviews').get().n,0);
});
test('renewals extend actual member entitlement rather than the pack expiry', async t => {
 const db=fixture(t), now=new Date('2026-01-01T00:00:00Z');
 db.sqlite.exec("UPDATE members SET license_expires_at='2026-02-01T00:00:00Z'");
 assert.equal((await api.nextLicenseExpiry(db,'m',365,now)).toISOString(),'2027-02-01T00:00:00.000Z');
 for (const update of ["license_active=0", "license_active=1,license_expires_at='2025-01-01'", "license_active=1,license_expires_at='invalid'"]) {
  db.sqlite.exec('UPDATE members SET '+update);
  assert.equal((await api.nextLicenseExpiry(db,'m',365,now)).toISOString(),'2027-01-01T00:00:00.000Z');
 }
 await assert.rejects(api.nextLicenseExpiry(db,'m',0,now),/duration/);
});
test('SSO uses actual expiry for imported packs and never restores disabled rights', async t => {
 const db=fixture(t);
 db.sqlite.exec("UPDATE members SET license_expires_at='2080-01-01'");
 let data=await api.readMemberAndLicense(db,'m','annual');
 assert.equal(data.license.expires_at,'2080-01-01T00:00:00.000Z');
 assert.equal(api.isActiveFinstrategiaLicense(data.license,'annual'),true);
 for (const update of ["license_active=0", "license_active=1,license_expires_at='2020-01-01'", "license_active=1,license_expires_at=NULL"]) {
  db.sqlite.exec('UPDATE members SET '+update);
  data=await api.readMemberAndLicense(db,'m','annual');
  assert.equal(api.isActiveFinstrategiaLicense(data.license,'annual'),false);
 }
});
test('SSO prioritizes a real active renewal over a newer imported pack and pending payment', async t => {
 const db=fixture(t);
 db.sqlite.exec(`UPDATE finstrategia_licenses SET created_at='2030-01-01' WHERE id='ghost';
 INSERT INTO finstrategia_licenses(id,member_id,expires_at,created_at) VALUES('real','m','2085-01-01','2025-01-01');
 INSERT INTO finstrategia_licenses(id,member_id,status,created_at) VALUES('pending','m','pending','2040-01-01');`);
 const data=await api.readMemberAndLicense(db,'m','annual');
 assert.equal(data.license.status,'active');
 assert.equal(data.license.expires_at,'2085-01-01T00:00:00.000Z');
});
test('expiration ignores fake future pack dates, preserves actual renewals and leaves money/BV intact', async t => {
 const db=fixture(t), s=db.sqlite;
 s.exec(`UPDATE members SET license_expires_at='2020-01-01T12:00:00Z';
 INSERT INTO packages VALUES('pack','real-pack');
 INSERT INTO package_orders(id,member_id,package_id,status) VALUES('order','m','pack','validated');
 INSERT INTO members(id,unique_id,license_expires_at) VALUES('renewed','renewed','2020-01-01');
 INSERT INTO finstrategia_licenses(id,member_id,expires_at) VALUES('real','renewed','2090-01-01');`);
 assert.equal((await api.runLicenseCheckExpired(db)).status,200);
 const m=s.prepare("SELECT * FROM members WHERE id='m'").get();
 assert.equal(m.license_active,0); assert.equal(m.member_status,'Client');
 assert.equal(m.wallet_balance,99); assert.equal(m.left_bv_total,100); assert.equal(m.right_bv_total,200);
 assert.equal(s.prepare("SELECT license_active a FROM members WHERE id='renewed'").get().a,1);
 const notifications=s.prepare('SELECT count(*) n FROM notifications').get().n;
 await api.runLicenseCheckExpired(db);
 assert.equal(s.prepare('SELECT count(*) n FROM notifications').get().n,notifications);
});
test('member license API hides unproved payment while preserving entitlement', async t => {
 const db=fixture(t), secret='test-only';
 const token=await api.createJWT({sub:'m',role:'member'},secret);
 const response=await api.members.request('/license',{headers:{Authorization:'Bearer '+token}},{DB:db,JWT_SECRET:secret});
 assert.equal(response.status,200);
 const data=await response.json();
 assert.equal(data.license,null); assert.equal(data.member.license_active,1); assert.equal(data.member.license_expires_at,'2090-01-01');
});
test('retired bulk import entrypoints fail before touching files or databases', () => {
 for (const file of ['generate_import.py','generate_bv_logs.py','update_bv_totals.py','import_fk_and_data_prod.py','import_members_prod.py','preflight_legacy_package_license_links.py']) {
  const result=spawnSync('python3',[join(process.cwd(),'scripts',file)],{cwd:temp,encoding:'utf8'});
  assert.notEqual(result.status,0,file); assert.match(result.stderr,/désactivé/);
 }
});
test('historical audit reads a local copy without changing counters or payment history', t => {
 const db=fixture(t), file=join(temp,'read-only.sqlite'), report=join(temp,'report.json');
 db.sqlite.exec(`VACUUM INTO '${file.replaceAll("'","''")}'`);
 const before=readFileSync(file);
 const result=spawnSync('python3',['scripts/audit_historical_imports.py',file,'--output',report],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 assert.deepEqual(readFileSync(file),before);
 const data=JSON.parse(readFileSync(report));
 assert.equal(data.read_only,true); assert.equal(data.bv_review_candidates[0].stored_total,300);
 assert.match(data.warning,/not proof/);
});
