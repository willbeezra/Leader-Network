-- Droits historiques de l'ancien « Package Permission » à 300 USD.
-- Attribution d'affichage uniquement aux 89 membres importés correspondants.
-- Aucun package vendable, aucune commande, aucun BV, rang, commission, Wallet
-- ou DreamMiles n'est créé, modifié ou recalculé.

CREATE TABLE IF NOT EXISTS legacy_package_entitlements (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  package_id TEXT NOT NULL REFERENCES packages(id),
  legacy_package_name TEXT NOT NULL,
  legacy_price_usd REAL NOT NULL,
  source TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(member_id, source)
);

CREATE INDEX IF NOT EXISTS idx_legacy_package_entitlements_member
  ON legacy_package_entitlements(member_id);
CREATE INDEX IF NOT EXISTS idx_legacy_package_entitlements_package
  ON legacy_package_entitlements(package_id);

-- Garde stricte : si la signature historique réelle ne correspond plus exactement
-- aux 89 lignes auditées, toute la migration échoue atomiquement.
CREATE TABLE _migration_0145_guard (
  candidate_count INTEGER NOT NULL CHECK(candidate_count = 89)
);
INSERT INTO _migration_0145_guard(candidate_count)
SELECT COUNT(*)
FROM members m
WHERE m.package_name = 'Package Permission'
  AND m.package_type = 'pkg-developpement'
  AND m.package_purchased = 1
  AND m.activation_done = 1
  AND EXISTS (
    SELECT 1
    FROM package_orders po
    WHERE po.member_id = m.id
      AND po.package_id = 'pkg-developpement'
      AND po.status = 'validated'
      AND po.activation_done = 1
      AND po.payment_method = 'import'
      AND po.amount_usd = 300
  );
DROP TABLE _migration_0145_guard;

INSERT OR IGNORE INTO legacy_package_entitlements(
  id, member_id, package_id, legacy_package_name,
  legacy_price_usd, source, granted_at
)
SELECT
  'legacy-permission-300:' || m.id,
  m.id,
  'pkg-developpement',
  'Package Permission',
  300,
  'legacy_backoffice_permission_300',
  COALESCE((
    SELECT MIN(po.created_at)
    FROM package_orders po
    WHERE po.member_id = m.id
      AND po.package_id = 'pkg-developpement'
      AND po.status = 'validated'
      AND po.activation_done = 1
      AND po.payment_method = 'import'
      AND po.amount_usd = 300
  ), m.created_at)
FROM members m
WHERE m.package_name = 'Package Permission'
  AND m.package_type = 'pkg-developpement'
  AND m.package_purchased = 1
  AND m.activation_done = 1
  AND EXISTS (
    SELECT 1
    FROM package_orders po
    WHERE po.member_id = m.id
      AND po.package_id = 'pkg-developpement'
      AND po.status = 'validated'
      AND po.activation_done = 1
      AND po.payment_method = 'import'
      AND po.amount_usd = 300
  );
