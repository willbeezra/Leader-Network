import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { fixture, rewardSnapshot } from './admin-package-grants-fixture.mjs';

const temp = mkdtempSync(join(tmpdir(), 'leader-grant-tests-'));
const bundle = join(temp, 'app.mjs');
await build({ stdin: { contents: `
  export * from './src/lib/admin-package-grants.ts';
  export { activateAndReward, checkSubscriptionAccess, processMonthlySubscriptions, processPendingBVEvents } from './src/lib/mlm.ts';
  export { getActiveWbcLeaderCoverage } from './src/lib/wbc.ts';
  export { creditNewMemberDreamiles, processDueWbcDreamiles } from './src/lib/dreamiles-acquisition.ts';
  export { creditSynexDreamiles } from './src/lib/synex-dreamiles.ts';
  export { createJWT } from './src/lib/auth.ts';
  export { admin } from './src/routes/admin.ts';
  export { members } from './src/routes/members.ts';
  export { validateUpgradeSnapshot } from './src/lib/package-upgrade.ts';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'silent' });
const app = await import(pathToFileURL(bundle));
after(() => rmSync(temp, { recursive: true, force: true }));

function input(overrides = {}) {
  return { member_id: 'legacy', package_id: 'pkg-wbc-3500', bv_value: 0,
    effective_at: '2026-07-17T09:08', reason: 'Attribution autorisée de test',
    idempotency_key: crypto.randomUUID(), ...overrides };
}
const currentLocal = () => new Date(Date.now() - 60000 + 4 * 3600000).toISOString().slice(0,16);
async function create(f, overrides = {}) {
  const body = input(overrides);
  const preview = await app.previewPackageGrant(f.db, body);
  const request = { ...body, preview_token: preview.preview_token };
  const result = await app.createPackageGrant(f.db, request, 'admin');
  return { body, preview, request, result, order: f.query('SELECT * FROM package_orders WHERE id=?', [result.grant.order_id])[0] };
}
function withFixture(name, fn) {
  test(name, async () => { const f = fixture(); try { await fn(f); } finally { f.close(); } });
}

withFixture('historical WBC zero-BV grant is active, dated in Mauritius and creates no payment/reward', async f => {
  const rewards = rewardSnapshot(f), catalogue = f.query('SELECT * FROM packages');
  const uplines = f.query("SELECT * FROM members WHERE id IN ('root','grand','inactive-parent')");
  const { result, order, preview } = await create(f);
  assert.equal(result.success, true);
  assert.equal(order.created_at, '2026-07-17T05:08:00.000Z');
  assert.equal(order.activated_at, order.created_at);
  assert.equal(order.validated_at, order.created_at);
  assert.equal(order.package_expires_at, '2029-07-17T05:08:00.000Z');
  assert.equal(order.bv_value, 0); assert.equal(order.bv_snapshot, 0);
  assert.equal(order.bv_propagated, 1); assert.equal(order.amount_usd, 0); assert.equal(order.amount_eur, 0);
  assert.equal(order.price_eur, 3500); assert.equal(order.payment_method, 'admin_grant');
  assert.equal(preview.package.catalog_bv, 700);
  const coverage = await app.getActiveWbcLeaderCoverage(f.db, 'legacy', 'pkg-leader-prestige-v2');
  assert.equal(coverage.funding_source, 'admin_grant'); assert.equal(coverage.funded_amount_eur_cents, 0);
  assert.equal(coverage.ends_at, order.package_expires_at);
  assert.equal((await app.checkSubscriptionAccess(f.db, 'legacy', 'pkg-leader-prestige-v2')).active, true);
  assert.deepEqual(f.query('SELECT * FROM bv_events'), []);
  assert.deepEqual(f.query('SELECT * FROM rank_queue'), []);
  assert.deepEqual(f.query("SELECT * FROM members WHERE id IN ('root','grand','inactive-parent')"), uplines);
  assert.deepEqual(rewardSnapshot(f), rewards);
  assert.deepEqual(f.query('SELECT * FROM packages'), catalogue);
  const audit = f.query("SELECT * FROM admin_audit_log WHERE action='admin_package_grant'");
  assert.equal(audit.length, 1); assert.equal(audit[0].admin_id, 'admin');
  assert.equal(JSON.parse(audit[0].metadata).effective_local, '2026-07-17T09:08');
  const history = await app.listPackageGrants(f.db, 'legacy');
  assert.equal(history.grants.length, 1); assert.equal(history.grants[0].bv_value, 0);
});

for (const packageId of ['pkg-production', 'pkg-leader-prestige-v2', 'pkg-wbc-3500']) {
  for (const memberId of ['legacy', 'new']) {
    withFixture(`zero grant and paid-activation retry remain reward-free: ${packageId}/${memberId}`, async f => {
      const rewards = rewardSnapshot(f);
      const { order, request } = await create(f, { member_id: memberId, package_id: packageId, effective_at: currentLocal() });
      await app.activateAndReward(f.db, order.id, 'admin-validate', {});
      await app.creditNewMemberDreamiles(f.db, 'purchase', order.id);
      await app.creditSynexDreamiles(f.db, order.id);
      await app.processDueWbcDreamiles(f.db);
      f.raw.run("UPDATE package_orders SET status='validated',activation_done=1 WHERE id=?", [order.id]);
      await app.createPackageGrant(f.db, request, 'admin');
      for (const mode of ['fixed', 'rolling']) {
        f.raw.run("INSERT INTO system_config(key,value) VALUES('subscription_billing_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [mode]);
        const billing = await app.processMonthlySubscriptions(f.db, {});
        assert.equal(billing.processed, 0); assert.equal(billing.paid_wallet, 0);
      }
      assert.deepEqual(rewardSnapshot(f), rewards);
      assert.deepEqual(f.query('SELECT * FROM bv_events'), []);
      assert.equal(f.query('SELECT * FROM package_orders').length, 1);
      assert.equal(f.query('SELECT * FROM admin_package_grants').length, 1);
    });
  }
}

withFixture('custom fractional BV propagates exactly once to eligible ancestors and skips unlicensed ancestor', async f => {
  const rewards = rewardSnapshot(f);
  const { order, request, result } = await create(f, { bv_value: 12.5, effective_at: currentLocal() });
  assert.equal(result.grant.bv_status, 'completed');
  assert.deepEqual(f.query('SELECT ancestor_id,side,bv_amount FROM bv_attributions ORDER BY ancestor_id'), [
    { ancestor_id: 'grand', side: 'R', bv_amount: 12.5 }, { ancestor_id: 'root', side: 'L', bv_amount: 12.5 },
  ]);
  assert.equal(f.query("SELECT right_bv_total AS bv FROM members WHERE id='grand'")[0].bv, 12.5);
  assert.equal(f.query("SELECT left_bv_total AS bv FROM members WHERE id='inactive-parent'")[0].bv, 0);
  assert.equal(f.query("SELECT personal_bv_total AS bv FROM members WHERE id='legacy'")[0].bv, 0);
  await app.createPackageGrant(f.db, request, 'admin');
  await app.activateAndReward(f.db, order.id, 'admin-validate', {});
  await app.processPendingBVEvents(f.db);
  assert.equal(f.query('SELECT * FROM bv_events').length, 1);
  assert.equal(f.query('SELECT * FROM bv_attributions').length, 2);
  assert.equal(f.query("SELECT right_bv_total AS bv FROM members WHERE id='grand'")[0].bv, 12.5);
  assert.deepEqual(rewardSnapshot(f), rewards);
  await assert.rejects(app.createPackageGrant(f.db, { ...request, bv_value: 14 }, 'admin'), /autre demande/);
  await assert.rejects(app.createPackageGrant(f.db, request, 'viewer'), /autre demande/);
});

withFixture('holding tank retains one pending event then resumes after placement', async f => {
  const { request, result } = await create(f, { member_id: 'holding', bv_value: 15, effective_at: currentLocal() });
  assert.equal(result.grant.bv_status, 'pending'); assert.equal(f.query('SELECT * FROM bv_attributions').length, 0);
  f.raw.run("UPDATE members SET binary_parent_id='grand',binary_position='L',in_holding_tank=0 WHERE id='holding'");
  const retry = await app.createPackageGrant(f.db, request, 'admin');
  assert.equal(retry.grant.bv_status, 'completed');
  assert.equal(f.query('SELECT * FROM bv_attributions').length, 2);
});

withFixture('included licence follows grant date and preserves an already-active licence', async f => {
  const first = await create(f, { package_id: 'test-with-license', member_id: 'no-license' });
  assert.equal(first.preview.license_expires_at, '2027-07-17T05:08:00.000Z');
  const licence = f.query("SELECT * FROM finstrategia_licenses WHERE member_id='no-license'")[0];
  assert.equal(licence.price_usd, 0); assert.equal(licence.status, 'active');
  assert.equal(licence.starts_at, first.order.activated_at); assert.equal(licence.created_at, first.order.created_at);
  const member = f.query("SELECT license_active,license_expires_at,member_status FROM members WHERE id='no-license'")[0];
  assert.deepEqual(member, { license_active: 1, license_expires_at: licence.expires_at, member_status: 'AMI' });
  const second = await create(f, { package_id: 'test-with-license', member_id: 'legacy' });
  assert.equal(second.preview.license_included, false);
  assert.equal(f.query("SELECT * FROM finstrategia_licenses WHERE member_id='legacy'").length, 0);
  assert.equal(f.query("SELECT license_expires_at FROM members WHERE id='legacy'")[0].license_expires_at, '2031-01-01T00:00:00Z');
});

withFixture('preview is read-only and confirmation rejects missing/stale preview, duplicate active access and inactive members', async f => {
  const before = f.query('SELECT * FROM members');
  const body = input({ package_id: 'pkg-production' });
  const preview = await app.previewPackageGrant(f.db, body);
  assert.equal(f.query('SELECT * FROM package_orders').length, 0);
  assert.deepEqual(f.query('SELECT * FROM members'), before);
  await assert.rejects(app.createPackageGrant(f.db, body, 'admin'), /récapitulatif/);
  f.raw.run("UPDATE packages SET bv_value=bv_value+1 WHERE id='pkg-production'");
  await assert.rejects(app.createPackageGrant(f.db, { ...body, preview_token: preview.preview_token }, 'admin'), /récapitulatif/);
  await create(f, { package_id: 'pkg-production' });
  await assert.rejects(app.previewPackageGrant(f.db, input({ package_id: 'pkg-production' })), /déjà ce package actif/);
  await assert.rejects(app.previewPackageGrant(f.db, input({ member_id: 'unknown' })), /introuvable/);
  await assert.rejects(app.previewPackageGrant(f.db, input({ member_id: 'cancelled' })), /doit être actif/);
  await assert.rejects(app.previewPackageGrant(f.db, input({ member_id: 'root' })), /doit être actif/);
  await assert.rejects(app.previewPackageGrant(f.db, input({ effective_at: '2001-01-01T00:00' })), /déjà expiré/);
});

withFixture('atomic D1 batch rolls back access, member changes, licence and ledger when audit fails', async f => {
  const body = input({ package_id: 'test-with-license', member_id: 'no-license', bv_value: 12 });
  const preview = await app.previewPackageGrant(f.db, body), before = f.query('SELECT * FROM members');
  f.db.failPattern = /INSERT INTO admin_audit_log/;
  await assert.rejects(app.createPackageGrant(f.db, { ...body, preview_token: preview.preview_token }, 'admin'), /Injected batch failure/);
  for (const table of ['admin_package_grants', 'package_orders', 'finstrategia_licenses', 'bv_events']) assert.equal(f.query(`SELECT * FROM ${table}`).length, 0);
  assert.deepEqual(f.query('SELECT * FROM members'), before);
});

withFixture('database rejects automatic billing, purchase commission and provenance/BV changes for grants', async f => {
  const { order } = await create(f);
  assert.throws(() => f.raw.run('UPDATE package_orders SET bv_value=700 WHERE id=?', [order.id]), /authorized grant/);
  assert.throws(() => f.raw.run("UPDATE package_orders SET payment_method='manual' WHERE id=?", [order.id]), /provenance/);
  assert.throws(() => f.raw.run("INSERT INTO subscription_renewals(id,member_id,package_id,package_order_id,period,amount_due,status) VALUES ('renewal','legacy','pkg-wbc-3500',?,'2026-11',100,'pending')", [order.id]), /cannot be billed/);
  assert.throws(() => f.raw.run("INSERT INTO commissions(id,member_id,source_member_id,type,amount,reference_order_id,period) VALUES ('commission','grand','legacy','direct',100,?,'2026-11')", [order.id]), /purchase commissions/);
  assert.throws(() => f.raw.run("UPDATE admin_package_grants SET bv_value=1"), /immutable/);
});

test('numeric/date input validation preserves explicit zero and handles Mauritius leap/month boundaries', () => {
  assert.equal(app.normalizeGrantInput(input()).bv_value, 0);
  for (const bv of [undefined, null, '', '0', -1, NaN, Infinity, 0.001, 1000001])
    assert.throws(() => app.normalizeGrantInput(input({ bv_value: bv })), /BV requis/);
  for (const date of ['', '2026-02-30T09:08', '2026-13-17T09:08', '2026-07-17', '3000-01-01T09:08'])
    assert.throws(() => app.normalizeGrantInput(input({ effective_at: date })), /[Dd]ate/);
  assert.equal(app.addGrantDuration('2024-02-29T05:08:00.000Z', 1, 'years'), '2025-02-28T05:08:00.000Z');
  assert.equal(app.addGrantDuration('2026-01-31T05:08:00.000Z', 1, 'months'), '2026-02-28T05:08:00.000Z');
  assert.equal(app.addGrantDuration('2026-07-17T05:08:00.000Z', 36, 'months'), '2029-07-17T05:08:00.000Z');
  assert.equal(app.addGrantDuration('2026-01-30T21:00:00.000Z', 1, 'months'), '2026-02-27T21:00:00.000Z');
  assert.equal(app.addGrantDuration('2024-02-28T21:00:00.000Z', 1, 'years'), '2025-02-27T21:00:00.000Z');
});

async function memberGet(f, path, memberId = 'legacy') {
  const env = { DB: f.db, JWT_SECRET: 'test-member-secret' };
  const token = await app.createJWT({ sub: memberId, role: 'member', email: memberId + '@example.invalid' }, env.JWT_SECRET);
  const response = await app.members.fetch(new Request('https://fixture.invalid' + path, {
    headers: { Authorization: 'Bearer ' + token },
  }), env);
  assert.equal(response.status, 200, `GET ${path}`);
  return response.json();
}

withFixture('member API shows selected BV and free subscription, and grant cannot become a paid upgrade', async f => {
  const { order } = await create(f, { package_id: 'pkg-leader-prestige-v2', bv_value: 12.5, effective_at: currentLocal() });
  const packages = await memberGet(f, '/packages');
  assert.equal(packages.myOrders[0].bv_value, 12.5);
  assert.equal(packages.myOrders[0].amount_usd, 0);
  const subscriptions = await memberGet(f, '/subscription');
  const free = subscriptions.subscriptions.find(row => row.funding_source === 'admin_grant');
  assert.ok(free); assert.equal(free.price_monthly, 0); assert.equal(free.access_status, 'active');
  assert.equal(free.subscription_next_billing_date, null);
  assert.equal((await app.checkSubscriptionAccess(f.db, 'legacy', 'pkg-leader-prestige-v2')).active, true);
  assert.match(app.validateUpgradeSnapshot({ product_type: 'upgrade' }, order, {}), /attribution administrative/);
});

withFixture('expired free access is refused by service and subscription checks without billing', async f => {
  f.raw.run("UPDATE packages SET duration_value=1,duration_unit='days' WHERE id='pkg-leader-prestige-v2'");
  f.insert('services', { id: 1, name: 'Fixture service', slug: 'fixture-service' });
  f.insert('package_service_access', { package_id: 'pkg-leader-prestige-v2', service_id: 1, is_enabled: 1 });
  const NativeDate = Date;
  const now = new NativeDate('2026-07-17T06:00:00Z').getTime();
  globalThis.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  try { await create(f, { package_id: 'pkg-leader-prestige-v2' }); }
  finally { globalThis.Date = NativeDate; }
  const subscription = await app.checkSubscriptionAccess(f.db, 'legacy', 'pkg-leader-prestige-v2');
  assert.equal(subscription.active, false);
  const services = await memberGet(f, '/services');
  assert.equal(services.services.find(row => row.id === 1).is_accessible, false);
  const billing = await app.processMonthlySubscriptions(f.db, {});
  assert.equal(billing.processed, 0);
  assert.equal(f.query('SELECT * FROM subscription_renewals').length, 0);
});

withFixture('grant API rejects unauthenticated/member/viewer sessions and accepts authorized admin preview', async f => {
  const env = { DB: f.db, JWT_SECRET: 'test-secret-for-isolated-fixture' };
  const req = token => new Request('https://fixture.invalid/packages/grants/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(input()),
  });
  assert.equal((await app.admin.fetch(req(), env)).status, 401);
  for (const [sub, role] of [['legacy', 'member'], ['viewer', 'admin'], ['unknown', 'admin']]) {
    const token = await app.createJWT({ sub, role, email: sub + '@example.invalid' }, env.JWT_SECRET);
    const response = await app.admin.fetch(req(token), env);
    assert.ok([401,403].includes(response.status));
  }
  const token = await app.createJWT({ sub: 'admin', role: 'admin', email: 'admin@example.invalid' }, env.JWT_SECRET);
  const response = await app.admin.fetch(req(token), env);
  assert.equal(response.status, 200); assert.ok((await response.json()).preview_token);
  assert.equal(f.query('SELECT * FROM admin_package_grants').length, 0);
});
