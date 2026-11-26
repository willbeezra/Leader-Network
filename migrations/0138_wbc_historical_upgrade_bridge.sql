-- Historical WBC upgrade bridge only.
-- Existing WBC orders, BV snapshots, DreamMiles, commissions, ranks and base
-- coverages are never updated or backfilled. A bridge is created only when one
-- explicitly paid historical WBC upgrade is validated and activated.

CREATE TABLE wbc_historical_coverage_upgrades (
  id TEXT PRIMARY KEY,
  upgrade_order_id TEXT NOT NULL UNIQUE REFERENCES package_orders(id),
  source_order_id TEXT NOT NULL REFERENCES package_orders(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  source_package_id TEXT NOT NULL REFERENCES wbc_leader_subscription_map(wbc_package_id),
  source_leader_package_id TEXT NOT NULL REFERENCES packages(id),
  target_wbc_package_id TEXT NOT NULL REFERENCES wbc_leader_subscription_map(wbc_package_id),
  target_leader_package_id TEXT NOT NULL REFERENCES packages(id),
  paid_difference_eur_cents INTEGER NOT NULL CHECK(paid_difference_eur_cents>0),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(julianday(ends_at)>julianday(starts_at))
);
CREATE INDEX idx_wbc_historical_upgrade_member_dates
  ON wbc_historical_coverage_upgrades(member_id,starts_at,ends_at);

CREATE TRIGGER wbc_historical_upgrade_validate
BEFORE INSERT ON wbc_historical_coverage_upgrades
WHEN NOT EXISTS (
  SELECT 1
  FROM package_orders up
  JOIN package_orders src ON src.id=up.upgrade_from_package_id AND src.member_id=up.member_id
  JOIN packages src_pkg ON src_pkg.id=src.package_id AND src_pkg.category_id='cat-will-be-coaching'
  JOIN packages target_pkg ON target_pkg.id=up.package_id AND target_pkg.category_id='cat-will-be-coaching'
  JOIN wbc_leader_subscription_map source_map ON source_map.wbc_package_id=src.package_id
  JOIN wbc_leader_subscription_map target_map ON target_map.wbc_package_id=up.package_id
  WHERE up.id=NEW.upgrade_order_id
    AND src.id=NEW.source_order_id
    AND up.member_id=NEW.member_id
    AND src.member_id=NEW.member_id
    AND src.package_id=NEW.source_package_id
    AND source_map.leader_package_id=NEW.source_leader_package_id
    AND up.package_id=NEW.target_wbc_package_id
    AND target_map.leader_package_id=NEW.target_leader_package_id
    AND up.product_type='upgrade' AND up.status='validated' AND up.activation_done=1
    AND src.status='validated' AND src.activation_done=1
    AND COALESCE(src.wbc_leader_coverage_expected,0)=0
    AND NOT EXISTS(SELECT 1 FROM wbc_leader_subscription_coverage c WHERE c.source_order_id=src.id)
    AND (
      COALESCE(src.product_type,'package')!='upgrade'
      OR EXISTS(SELECT 1 FROM wbc_historical_coverage_upgrades prior WHERE prior.upgrade_order_id=src.id)
    )
    AND up.currency='EUR' AND up.amount_usd=0 AND up.admin_fee_amount=0
    AND up.linked_license_id IS NULL
    AND CAST(ROUND(up.amount_eur*100) AS INTEGER)=NEW.paid_difference_eur_cents
    AND CAST(ROUND(up.upgrade_diff_amount*100) AS INTEGER)=NEW.paid_difference_eur_cents
    AND CAST(ROUND((up.price_eur-COALESCE(src.price_eur,src.amount_eur))*100) AS INTEGER)=NEW.paid_difference_eur_cents
    AND CAST(ROUND(up.upgrade_diff_bv) AS INTEGER)=(
      CASE up.package_id
        WHEN 'pkg-wbc-1000' THEN 200 WHEN 'pkg-wbc-1500' THEN 300
        WHEN 'pkg-wbc-2000' THEN 400 WHEN 'pkg-wbc-2500' THEN 500
        WHEN 'pkg-wbc-3000' THEN 600 WHEN 'pkg-wbc-3500' THEN 700
        WHEN 'pkg-wbc-4000' THEN 800 WHEN 'pkg-wbc-4500' THEN 900
        WHEN 'pkg-wbc-5000' THEN 1000 END
      - CASE src.package_id
        WHEN 'pkg-wbc-1000' THEN 200 WHEN 'pkg-wbc-1500' THEN 300
        WHEN 'pkg-wbc-2000' THEN 400 WHEN 'pkg-wbc-2500' THEN 500
        WHEN 'pkg-wbc-3000' THEN 600 WHEN 'pkg-wbc-3500' THEN 700
        WHEN 'pkg-wbc-4000' THEN 800 WHEN 'pkg-wbc-4500' THEN 900
        WHEN 'pkg-wbc-5000' THEN 1000 END
    )
    AND up.activated_at=NEW.starts_at
    AND src.package_expires_at=NEW.ends_at
    AND up.package_expires_at=NEW.ends_at
    AND datetime(NEW.ends_at)>datetime('now')
)
BEGIN SELECT RAISE(ABORT,'Invalid historical WBC coverage upgrade'); END;

CREATE TRIGGER wbc_historical_upgrade_no_update
BEFORE UPDATE ON wbc_historical_coverage_upgrades
BEGIN SELECT RAISE(ABORT,'Historical WBC coverage upgrade is immutable'); END;
CREATE TRIGGER wbc_historical_upgrade_no_delete
BEFORE DELETE ON wbc_historical_coverage_upgrades
BEGIN SELECT RAISE(ABORT,'Historical WBC coverage upgrade is immutable'); END;
