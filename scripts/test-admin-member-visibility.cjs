const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const initSqlJs = require('sql.js')

const root = path.resolve(__dirname, '..')
const adminRoute = fs.readFileSync(path.join(root, 'src/routes/admin.ts'), 'utf8')

function routeBlock(startMarker, endMarker) {
  const start = adminRoute.indexOf(startMarker)
  assert.notEqual(start, -1, `Route absente: ${startMarker}`)
  const end = adminRoute.indexOf(endMarker, start + startMarker.length)
  assert.notEqual(end, -1, `Fin de route absente: ${endMarker}`)
  return adminRoute.slice(start, end)
}

const dashboard = routeBlock("admin.get('/dashboard'", '// ── MEMBRES')
const members = routeBlock("admin.get('/members'", '// GET /api/admin/members/:id/sponsorship')
const fullList = routeBlock("admin.get('/members/list-full'", "admin.get('/members/:id'")
const growthReport = routeBlock("admin.get('/reports/members-growth'", '// ── R-04b')
const monthlyReport = routeBlock("admin.get('/reports/members-monthly'", '// ── R-04c')

const deletedFilter = /COALESCE\([^)]*unique_id[^)]*\)\s+NOT LIKE\s+'DELETED-%'/
assert.match(members, deletedFilter, 'La liste paginée doit exclure les comptes supprimés')
assert.match(fullList, deletedFilter, 'La recherche complète doit exclure les comptes supprimés')
assert.match(dashboard, deletedFilter, 'Le compteur global doit exclure les comptes supprimés')
assert.match(growthReport, deletedFilter, 'Le rapport de croissance doit exclure les comptes supprimés')
assert.match(monthlyReport, deletedFilter, 'Le rapport mensuel doit exclure les comptes supprimés')

assert.match(
  members,
  /SELECT COUNT\(\*\) as cnt FROM members m \$\{where\}/,
  'La pagination doit réutiliser exactement le filtre de la liste'
)
assert.match(
  fullList,
  /if \(search\.trim\(\)\) \{\s*sql \+= ` AND /,
  'La recherche doit compléter le filtre de visibilité au lieu de le remplacer'
)

async function main() {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.run(`
    CREATE TABLE members (
      id TEXT PRIMARY KEY,
      unique_id TEXT NOT NULL,
      account_status TEXT,
      created_at TEXT NOT NULL
    );
    INSERT INTO members VALUES ('active', 'LDR-ACTIVE', 'active', '2026-10-26');
    INSERT INTO members VALUES ('legacy', 'LEGACY-NULL', NULL, '2026-10-25');
    INSERT INTO members VALUES ('cancelled', 'MEMBER-CANCELLED', 'cancelled', '2026-10-24');
    INSERT INTO members VALUES ('deleted', 'DELETED-123', 'cancelled', '2026-10-23');
  `)

  const rows = db.exec(`
    SELECT unique_id FROM members
    WHERE COALESCE(unique_id, '') NOT LIKE 'DELETED-%'
    ORDER BY unique_id
  `)[0].values.flat()
  assert.deepEqual(rows, ['LDR-ACTIVE', 'LEGACY-NULL', 'MEMBER-CANCELLED'])
  assert.equal(db.exec(`SELECT COUNT(*) FROM members`)[0].values[0][0], 4)
  assert.equal(db.exec(`SELECT COUNT(*) FROM members WHERE unique_id LIKE 'DELETED-%'`)[0].values[0][0], 1)
  db.close()
  console.log('Admin member visibility: PASS')
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
