-- Prospective WBC -> LEADER subscription association.
-- No historical order is backfilled: existing package_orders keep the default 0.
-- Coverage is prepaid for 36 months and never enters monthly billing,
-- subscription renewals, BV renewal rewards or payment retries. DreamMiles are
-- scheduled separately by migration 0125 from the linked LEADER equivalent.
ALTER TABLE package_orders ADD COLUMN wbc_leader_coverage_expected INTEGER NOT NULL DEFAULT 0
  CHECK(wbc_leader_coverage_expected IN (0,1));

CREATE TABLE wbc_leader_subscription_map (
  wbc_package_id TEXT PRIMARY KEY REFERENCES packages(id),
  leader_package_id TEXT NOT NULL REFERENCES packages(id),
  covered_months INTEGER NOT NULL CHECK(covered_months=36),
  expected_amount_eur_cents INTEGER NOT NULL CHECK(expected_amount_eur_cents>0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

INSERT INTO wbc_leader_subscription_map
  (wbc_package_id,leader_package_id,covered_months,expected_amount_eur_cents)
VALUES
  ('pkg-wbc-1000','pkg-leader-start-v2',36,100000),
  ('pkg-wbc-1500','pkg-leader-start-v2',36,150000),
  ('pkg-wbc-2000','pkg-leader-access-v2',36,200000),
  ('pkg-wbc-2500','pkg-leader-essentiel-v2',36,250000),
  ('pkg-wbc-3000','pkg-leader-essentiel-v2',36,300000),
  ('pkg-wbc-3500','pkg-leader-prestige-v2',36,350000),
  ('pkg-wbc-4000','pkg-leader-prestige-v2',36,400000),
  ('pkg-wbc-4500','pkg-leader-infinity-v2',36,450000),
  ('pkg-wbc-5000','pkg-leader-infinity-v2',36,500000);

CREATE TRIGGER wbc_leader_subscription_map_no_update BEFORE UPDATE ON wbc_leader_subscription_map
BEGIN SELECT RAISE(ABORT,'WBC LEADER subscription mapping is immutable'); END;
CREATE TRIGGER wbc_leader_subscription_map_no_delete BEFORE DELETE ON wbc_leader_subscription_map
BEGIN SELECT RAISE(ABORT,'WBC LEADER subscription mapping is immutable'); END;

CREATE TABLE wbc_leader_subscription_coverage (
  id TEXT PRIMARY KEY,
  source_order_id TEXT NOT NULL UNIQUE REFERENCES package_orders(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  wbc_package_id TEXT NOT NULL REFERENCES wbc_leader_subscription_map(wbc_package_id),
  leader_package_id TEXT NOT NULL REFERENCES packages(id),
  funded_amount_eur_cents INTEGER NOT NULL CHECK(funded_amount_eur_cents>0),
  covered_months INTEGER NOT NULL CHECK(covered_months=36),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status='active'),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK(julianday(ends_at)>julianday(starts_at))
);
CREATE INDEX idx_wbc_leader_coverage_member_dates
  ON wbc_leader_subscription_coverage(member_id,starts_at,ends_at);
CREATE INDEX idx_wbc_leader_coverage_leader_package
  ON wbc_leader_subscription_coverage(leader_package_id,member_id);

CREATE TRIGGER wbc_leader_coverage_validate BEFORE INSERT ON wbc_leader_subscription_coverage
WHEN NOT EXISTS (
  SELECT 1 FROM package_orders po
  JOIN wbc_leader_subscription_map map ON map.wbc_package_id=po.package_id
  WHERE po.id=NEW.source_order_id
    AND po.member_id=NEW.member_id
    AND po.package_id=NEW.wbc_package_id
    AND map.leader_package_id=NEW.leader_package_id
    AND map.covered_months=NEW.covered_months
    AND map.expected_amount_eur_cents=NEW.funded_amount_eur_cents
    AND po.wbc_leader_coverage_expected=1
    AND po.status='validated' AND po.activation_done=1
    AND po.currency='EUR' AND po.amount_usd=0
    AND CAST(ROUND(po.amount_eur*100) AS INTEGER)=NEW.funded_amount_eur_cents
    AND po.activated_at=NEW.starts_at AND po.package_expires_at=NEW.ends_at
    AND NEW.status='active'
)
BEGIN SELECT RAISE(ABORT,'Invalid WBC LEADER subscription coverage'); END;

CREATE TRIGGER wbc_leader_coverage_no_update BEFORE UPDATE ON wbc_leader_subscription_coverage
BEGIN SELECT RAISE(ABORT,'WBC LEADER subscription coverage is immutable'); END;
CREATE TRIGGER wbc_leader_coverage_no_delete BEFORE DELETE ON wbc_leader_subscription_coverage
BEGIN SELECT RAISE(ABORT,'WBC LEADER subscription coverage is immutable'); END;
