import { readFileSync } from 'node:fs';
import initSqlJs from 'sql.js';

const schema = JSON.parse(readFileSync(new URL('./fixtures/admin-package-grants-schema.json', import.meta.url)));
const catalogue = JSON.parse(readFileSync(new URL('./fixtures/admin-package-grants-catalog.json', import.meta.url)));
const SQL = await initSqlJs();

export function fixture() {
  const raw = new SQL.Database();
  const query = (sql, params = []) => {
    const statement = raw.prepare(sql);
    try {
      statement.bind(params);
      const results = [];
      while (statement.step()) results.push(statement.getAsObject());
      return results;
    } finally { statement.free(); }
  };
  const insert = (table, row) => raw.run(`INSERT INTO "${table}" (${Object.keys(row).map(k => `"${k}"`).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`, Object.values(row));
  for (const object of schema) if (object.type !== 'trigger') raw.run(object.sql);
  for (const [table, rows] of Object.entries(catalogue)) for (const row of rows) insert(table, row);
  raw.run("UPDATE dreamiles_acquisition_policy SET cohort_started_at='2026-01-01T00:00:00Z'");
  raw.run("UPDATE synex_dreamiles_policy SET launched_at='2026-01-01T00:00:00Z'");
  raw.run("UPDATE wbc_dreamiles_policy SET launched_at='2026-01-01T00:00:00Z'");
  insert('admin_users', { id: 'admin', email: 'admin@example.invalid', password_hash: 'fixture', name: 'Test admin', role: 'super_admin' });
  insert('admin_users', { id: 'viewer', email: 'viewer@example.invalid', password_hash: 'fixture', name: 'Test viewer' });
  insert('admin_roles', { id: 'super_admin', label: 'Super admin', is_system: 1 });
  insert('admin_user_roles', { admin_user_id: 'admin', role_id: 'super_admin' });
  const member = (id, extras = {}) => insert('members', {
    id, unique_id: id, email: `${id}@example.invalid`, password_hash: 'fixture-only',
    first_name: 'Test', last_name: id, created_at: '2020-01-01 00:00:00',
    license_active: 1, license_expires_at: '2031-01-01T00:00:00Z', member_status: 'Partenaire',
    ...extras,
  });
  member('root', { unique_id: 'ROOT', license_active: 0 });
  member('grand', { binary_parent_id: 'root', binary_position: 'L' });
  member('inactive-parent', { binary_parent_id: 'grand', binary_position: 'R', license_active: 0 });
  for (const id of ['legacy', 'second', 'new', 'no-license']) member(id, {
    binary_parent_id: 'inactive-parent', binary_position: 'L',
    ...(id === 'new' ? { created_at: '2026-11-01 00:00:00' } : {}),
    ...(id === 'no-license' ? { license_active: 0, license_expires_at: null, member_status: 'Membre' } : {}),
  });
  member('holding', { in_holding_tank: 1 });
  member('cancelled', { account_status: 'cancelled' });
  // Catalogue-only fixture package to cover the optional included licence branch.
  const production = query("SELECT * FROM packages WHERE id='pkg-production'")[0];
  insert('packages', { ...production, id: 'test-with-license', name: 'Test package with licence', slug: 'test-with-license', includes_license: 1 });
  insert('packages', { ...production, id: 'test-perpetual', name: 'Test permanent access', slug: 'test-perpetual', duration_value: 0 });
  for (const object of schema) if (object.type === 'trigger') raw.run(object.sql);
  raw.run(readFileSync(new URL('../migrations/0154_admin_package_grants.sql', import.meta.url), 'utf8'));
  raw.run('PRAGMA foreign_keys=ON');
  const db = {
    failPattern: null,
    prepare(sql) {
      let params = [];
      const execute = () => {
        if (db.failPattern?.test(sql)) throw new Error('Injected batch failure');
        let results;
        try { results = query(sql, params); }
        catch (error) { error.message += ` [statement: ${sql.slice(0,180)}]`; throw error; }
        return { success: true, results, meta: { changes: raw.getRowsModified() } };
      };
      return {
        bind(...args) { params = args; return this; },
        async first(column) { const row = execute().results[0] || null; return column ? row?.[column] ?? null : row; },
        async all() { return execute(); },
        async run() { return execute(); },
        execute,
      };
    },
    async batch(statements) {
      raw.run('BEGIN');
      try {
        const results = statements.map(statement => statement.execute());
        raw.run('COMMIT');
        return results;
      } catch (error) { raw.run('ROLLBACK'); throw error; }
    },
  };
  return { db, raw, query, insert, close: () => raw.close() };
}

export const rewardTables = ['wallets', 'wallet_transactions', 'commissions', 'dreamiles_wallet',
  'dreamiles_transactions', 'dreamiles_acquisition_rewards', 'synex_dreamiles_awards',
  'wbc_leader_subscription_coverage', 'wbc_leader_dreamiles_schedule', 'wbc_dreamiles_awards',
  'subscription_renewals', 'luxia_sync_outbox'];
export function rewardSnapshot(f) {
  return Object.fromEntries(rewardTables.map(table => [table, f.query(`SELECT * FROM ${table}`)]));
}
