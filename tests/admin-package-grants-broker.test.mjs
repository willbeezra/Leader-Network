import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { fixture, rewardSnapshot } from './admin-package-grants-fixture.mjs';

const temp = mkdtempSync(join(tmpdir(), 'leader-grant-broker-tests-'));
const bundle = join(temp, 'app.mjs');
await build({ stdin: { contents: `
  export * from './src/lib/admin-package-grants.ts';
  export { createJWT } from './src/lib/auth.ts';
  export { default as broker } from './src/routes/broker.ts';
`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'silent' });
const app = await import(pathToFileURL(bundle));
after(() => rmSync(temp, { recursive: true, force: true }));

async function grant(f, packageId) {
  const body = { member_id: 'legacy', package_id: packageId, bv_value: 0,
    effective_at: new Date(Date.now() - 60000 + 14400000).toISOString().slice(0,16),
    reason: 'Accès broker offert pour vérification', idempotency_key: crypto.randomUUID() };
  const preview = await app.previewPackageGrant(f.db, body);
  return (await app.createPackageGrant(f.db, { ...body, preview_token: preview.preview_token }, 'admin')).grant;
}
async function request(f, broker, memberId = 'legacy') {
  const env = { DB: f.db, JWT_SECRET: 'broker-grant-fixture-secret' };
  const token = await app.createJWT({ sub: memberId, role: 'member' }, env.JWT_SECRET);
  return app.broker.fetch(new Request(`https://example.invalid/${broker}/redirect`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
  }), env);
}
function configure(f) {
  for (const broker of ['synex_libre', 'kronex']) {
    for (const [suffix, value] of [['enabled', '1'], ['url', `https://${broker}.example.invalid/join`]])
      f.raw.run('INSERT INTO system_config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [`broker_${broker}_${suffix}`, value]);
  }
}

for (const [packageId, synex, kronex] of [
  ['pkg-leader-prestige-v2', 200, 200],
  ['pkg-leader-essentiel-v2', 200, 403],
  ['pkg-leader-start-v2', 403, 403],
  ['pkg-leader-access-v2', 403, 403],
  ['pkg-wbc-3500', 200, 200],
  ['pkg-wbc-1000', 403, 403],
  ['pkg-wbc-2000', 403, 403],
]) test(`broker benefits follow the granted catalogue tier: ${packageId}`, async () => {
  const f = fixture();
  try {
    configure(f);
    await grant(f, packageId);
    const rewards = rewardSnapshot(f);
    for (const [broker, status] of [['synex-libre', synex], ['kronex', kronex]]) {
      const response = await request(f, broker);
      assert.equal(response.status, status, JSON.stringify(await response.json()));
    }
    assert.ok(f.query('SELECT package_id FROM broker_registrations').every(row => row.package_id === packageId));
    assert.deepEqual(rewardSnapshot(f), rewards);
  } finally { f.close(); }
});

for (const window of ['expired', 'future']) test(`${window} direct grant cannot open broker links`, async () => {
  const f = fixture();
  try {
    configure(f);
    const valid = await grant(f, 'pkg-leader-prestige-v2');
    const oldOrder = f.query('SELECT * FROM package_orders WHERE id=?', [valid.order_id])[0];
    const shift = window === 'expired' ? -366 : 366;
    const start = new Date(Date.now() + shift * 86400000).toISOString();
    const end = new Date(Date.parse(start) + 30 * 86400000).toISOString();
    f.insert('admin_package_grants', { ...f.query('SELECT * FROM admin_package_grants WHERE id=?', [valid.id])[0],
      id: `test-${window}`, idempotency_key: `test-${window}`, order_id: `test-order-${window}`,
      member_id: 'second', effective_at: start, expires_at: end });
    f.insert('package_orders', { ...oldOrder, id: `test-order-${window}`, member_id: 'second',
      created_at: start, validated_at: start, activated_at: start, package_expires_at: end });
    for (const broker of ['synex-libre', 'kronex']) assert.equal((await request(f, broker, 'second')).status, 403);
  } finally { f.close(); }
});
