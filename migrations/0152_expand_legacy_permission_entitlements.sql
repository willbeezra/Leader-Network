-- Étend le registre historique « Package Permission » aux 16 membres certains
-- identifiés dans master_historical_bv avec un achat validé et activé de 300 USD.
-- Affichage uniquement : aucun package_id, commande, BV, rang, Wallet, licence
-- ou accès Service n'est créé, modifié ou recalculé.

-- La cohorte reste déterminée indépendamment de cette migration : elle contient
-- les lignes historiques Permission qui ne figuraient pas dans la source initiale
-- legacy_backoffice_permission_300. La garde reste donc valide au second passage.
CREATE TABLE _migration_0152_guard (
  candidate_count INTEGER NOT NULL CHECK(candidate_count = 16),
  active_ami_count INTEGER NOT NULL CHECK(active_ami_count = 16),
  valid_order_count INTEGER NOT NULL CHECK(valid_order_count = 16),
  production_count INTEGER NOT NULL CHECK(production_count = 15),
  developpement_count INTEGER NOT NULL CHECK(developpement_count = 1)
);

INSERT INTO _migration_0152_guard(
  candidate_count, active_ami_count, valid_order_count,
  production_count, developpement_count
)
WITH candidates AS (
  SELECT DISTINCT
    m.id AS member_id,
    m.member_status,
    m.account_status,
    po.id AS order_id,
    po.package_id,
    p.slug,
    po.status,
    po.activation_done,
    po.amount_usd
  FROM master_historical_bv mhb
  JOIN members m
    ON lower(trim(m.unique_id)) = lower(trim(mhb.username))
  JOIN package_orders po
    ON po.id = (
      SELECT po2.id
      FROM package_orders po2
      WHERE po2.member_id = m.id
        AND po2.status = 'validated'
        AND po2.activation_done = 1
        AND po2.amount_usd = 300
      ORDER BY po2.created_at DESC, po2.id DESC
      LIMIT 1
    )
  JOIN packages p ON p.id = po.package_id
  WHERE lower(trim(mhb.package_name)) IN ('pack permission', 'package permission')
    AND mhb.plan_amount_paid = 300
    AND mhb.historical_bv = 100
    AND NOT EXISTS (
      SELECT 1
      FROM legacy_package_entitlements initial_lpe
      WHERE initial_lpe.member_id = m.id
        AND initial_lpe.source = 'legacy_backoffice_permission_300'
    )
)
SELECT
  COUNT(*),
  SUM(CASE WHEN member_status = 'AMI' AND account_status = 'active' THEN 1 ELSE 0 END),
  SUM(CASE WHEN status = 'validated' AND activation_done = 1 AND amount_usd = 300 THEN 1 ELSE 0 END),
  SUM(CASE WHEN slug = 'production' THEN 1 ELSE 0 END),
  SUM(CASE WHEN slug = 'developpement' THEN 1 ELSE 0 END)
FROM candidates;

DROP TABLE _migration_0152_guard;

INSERT OR IGNORE INTO legacy_package_entitlements(
  id, member_id, package_id, legacy_package_name,
  legacy_price_usd, source, granted_at
)
WITH candidates AS (
  SELECT DISTINCT
    m.id AS member_id,
    po.package_id,
    po.created_at AS order_created_at,
    mhb.plan_purchase_date
  FROM master_historical_bv mhb
  JOIN members m
    ON lower(trim(m.unique_id)) = lower(trim(mhb.username))
  JOIN package_orders po
    ON po.id = (
      SELECT po2.id
      FROM package_orders po2
      WHERE po2.member_id = m.id
        AND po2.status = 'validated'
        AND po2.activation_done = 1
        AND po2.amount_usd = 300
      ORDER BY po2.created_at DESC, po2.id DESC
      LIMIT 1
    )
  WHERE lower(trim(mhb.package_name)) IN ('pack permission', 'package permission')
    AND mhb.plan_amount_paid = 300
    AND mhb.historical_bv = 100
    AND NOT EXISTS (
      SELECT 1
      FROM legacy_package_entitlements initial_lpe
      WHERE initial_lpe.member_id = m.id
        AND initial_lpe.source = 'legacy_backoffice_permission_300'
    )
)
SELECT
  'legacy-permission-300-expanded:' || member_id,
  member_id,
  package_id,
  'Package Permission',
  300,
  'master_historical_bv_permission_300',
  COALESCE(plan_purchase_date, order_created_at)
FROM candidates;
