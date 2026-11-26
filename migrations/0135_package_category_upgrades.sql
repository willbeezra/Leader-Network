-- Strict intra-category upgrade support for SYNEX, WBC and LEADER.
-- This migration is additive only: no historical order, coverage, reward, BV,
-- commission, bonus or rank row is modified.

ALTER TABLE package_orders ADD COLUMN price_eur REAL DEFAULT NULL;

-- A WBC upgrade keeps the immutable 36-month base coverage and records only an
-- entitlement override until the original expiry. It never creates a second
-- coverage period or a second WBC DreamMiles producer.
CREATE TABLE wbc_leader_coverage_upgrades (
  id TEXT PRIMARY KEY,
  upgrade_order_id TEXT NOT NULL UNIQUE REFERENCES package_orders(id),
  base_coverage_id TEXT NOT NULL REFERENCES wbc_leader_subscription_coverage(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  source_package_id TEXT NOT NULL REFERENCES packages(id),
  target_wbc_package_id TEXT NOT NULL REFERENCES wbc_leader_subscription_map(wbc_package_id),
  target_leader_package_id TEXT NOT NULL REFERENCES packages(id),
  paid_difference_eur_cents INTEGER NOT NULL CHECK(paid_difference_eur_cents>0),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(julianday(ends_at)>julianday(starts_at))
);
CREATE INDEX idx_wbc_coverage_upgrades_member_dates
  ON wbc_leader_coverage_upgrades(member_id,starts_at,ends_at);
CREATE INDEX idx_wbc_coverage_upgrades_base
  ON wbc_leader_coverage_upgrades(base_coverage_id,created_at);

CREATE TRIGGER wbc_coverage_upgrade_validate
BEFORE INSERT ON wbc_leader_coverage_upgrades
WHEN NOT EXISTS (
  SELECT 1
  FROM package_orders up
  JOIN package_orders src ON src.id=up.upgrade_from_package_id
  JOIN packages src_pkg ON src_pkg.id=src.package_id
  JOIN packages target_pkg ON target_pkg.id=up.package_id
  JOIN wbc_leader_subscription_map map ON map.wbc_package_id=up.package_id
  JOIN wbc_leader_subscription_coverage base ON base.id=NEW.base_coverage_id
  WHERE up.id=NEW.upgrade_order_id
    AND up.member_id=NEW.member_id AND src.member_id=NEW.member_id
    AND up.product_type='upgrade' AND up.status='validated' AND up.activation_done=1
    AND up.currency='EUR' AND up.amount_usd=0 AND up.admin_fee_amount=0
    AND up.linked_license_id IS NULL
    AND src_pkg.category_id='cat-will-be-coaching'
    AND target_pkg.category_id='cat-will-be-coaching'
    AND src.package_id=NEW.source_package_id
    AND up.package_id=NEW.target_wbc_package_id
    AND map.leader_package_id=NEW.target_leader_package_id
    AND base.member_id=NEW.member_id AND base.status='active'
    AND CAST(ROUND(up.amount_eur*100) AS INTEGER)=NEW.paid_difference_eur_cents
    AND CAST(ROUND((up.price_eur-COALESCE(src.price_eur,src.amount_eur))*100) AS INTEGER)=NEW.paid_difference_eur_cents
    AND up.activated_at=NEW.starts_at AND up.package_expires_at=NEW.ends_at
    AND base.ends_at=NEW.ends_at
)
BEGIN SELECT RAISE(ABORT,'Invalid WBC coverage upgrade'); END;

CREATE TRIGGER wbc_coverage_upgrade_no_update
BEFORE UPDATE ON wbc_leader_coverage_upgrades
BEGIN SELECT RAISE(ABORT,'WBC coverage upgrade history is immutable'); END;
CREATE TRIGGER wbc_coverage_upgrade_no_delete
BEFORE DELETE ON wbc_leader_coverage_upgrades
BEGIN SELECT RAISE(ABORT,'WBC coverage upgrade history is immutable'); END;
