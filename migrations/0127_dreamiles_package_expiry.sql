-- DreamMiles validity follows the package term that generated each reward.
-- A later payment never starts a new validity period: renewals inherit the
-- original package order end date, and WBC rewards inherit the prepaid
-- coverage end date. Historical members and the legacy integer ledger remain
-- untouched.

CREATE VIEW dreamiles_acquisition_expiry_sources AS
 SELECT 'purchase' AS source_kind,po.id AS source_id,po.member_id,
   COALESCE(
     CASE WHEN length(po.package_expires_at)=10 THEN po.package_expires_at||'T23:59:59.999Z'
          ELSE po.package_expires_at END,
     strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(po.activated_at,po.validated_at,po.created_at),
       '+'||COALESCE(NULLIF(p.duration_years,0),3)||' years')
   ) AS expires_at
 FROM package_orders po
 JOIN packages p ON p.id=po.package_id
 WHERE po.status='validated' AND po.activation_done=1
   AND COALESCE(po.currency,'USD')='USD'
   AND COALESCE(po.product_type,'package') IN ('package','package_with_license')
 UNION ALL
 SELECT 'renewal',sr.id,sr.member_id,
   COALESCE(
     CASE WHEN length(po.package_expires_at)=10 THEN po.package_expires_at||'T23:59:59.999Z'
          ELSE po.package_expires_at END,
     strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(po.activated_at,po.validated_at,po.created_at),
       '+'||COALESCE(NULLIF(p.duration_years,0),3)||' years')
   )
 FROM subscription_renewals sr
 JOIN package_orders po ON po.id=sr.package_order_id
   AND po.member_id=sr.member_id AND po.package_id=sr.package_id
 JOIN packages p ON p.id=po.package_id
 WHERE sr.status IN ('paid_wallet','paid_cb','trio_confirmed')
   AND po.status='validated' AND po.activation_done=1
 UNION ALL
 SELECT s.source_kind,s.id,s.member_id,c.ends_at
 FROM wbc_leader_dreamiles_schedule s
 JOIN wbc_leader_subscription_coverage c ON c.id=s.coverage_id
 WHERE c.status='active';

CREATE TABLE dreamiles_acquisition_reward_terms (
  reward_id TEXT PRIMARY KEY REFERENCES dreamiles_acquisition_rewards(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('purchase','renewal')),
  source_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(source_kind,source_id),
  CHECK(julianday(expires_at) IS NOT NULL)
);
CREATE INDEX dm_reward_terms_member_expiry
  ON dreamiles_acquisition_reward_terms(member_id,expires_at,reward_id);

-- Backfill only the prospective decimal rewards. No reward amount, wallet row
-- or historical transaction is rewritten.
INSERT INTO dreamiles_acquisition_reward_terms
  (reward_id,member_id,source_kind,source_id,expires_at)
SELECT r.id,r.member_id,r.source_kind,r.source_id,s.expires_at
FROM dreamiles_acquisition_rewards r
JOIN dreamiles_acquisition_expiry_sources s
  ON s.source_kind=r.source_kind AND s.source_id=r.source_id
 AND s.member_id=r.member_id;

-- Fail the migration if any prospective reward cannot be tied to one package
-- end date. The immutable guard records the checked precondition.
CREATE TABLE dreamiles_expiry_guard_0127 (
  id INTEGER PRIMARY KEY CHECK(id=1),
  missing_terms INTEGER NOT NULL CHECK(missing_terms=0),
  checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO dreamiles_expiry_guard_0127(id,missing_terms)
SELECT 1,COUNT(*)
FROM dreamiles_acquisition_rewards r
LEFT JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
WHERE t.reward_id IS NULL;
CREATE TRIGGER dm_expiry_guard_no_update
BEFORE UPDATE ON dreamiles_expiry_guard_0127
BEGIN SELECT RAISE(ABORT,'DreamMiles expiry guard is immutable'); END;
CREATE TRIGGER dm_expiry_guard_no_delete
BEFORE DELETE ON dreamiles_expiry_guard_0127
BEGIN SELECT RAISE(ABORT,'DreamMiles expiry guard is immutable'); END;

CREATE TRIGGER dm_reward_terms_no_update
BEFORE UPDATE ON dreamiles_acquisition_reward_terms
BEGIN SELECT RAISE(ABORT,'DreamMiles reward validity is immutable'); END;
CREATE TRIGGER dm_reward_terms_no_delete
BEFORE DELETE ON dreamiles_acquisition_reward_terms
BEGIN SELECT RAISE(ABORT,'DreamMiles reward validity is immutable'); END;

-- Every future reward must receive its immutable package end date in the same
-- transaction. A missing source aborts the reward and therefore its wallet
-- credit as well.
CREATE TRIGGER dm_reward_apply_term
AFTER INSERT ON dreamiles_acquisition_rewards
BEGIN
  INSERT INTO dreamiles_acquisition_reward_terms
    (reward_id,member_id,source_kind,source_id,expires_at)
  SELECT NEW.id,NEW.member_id,NEW.source_kind,NEW.source_id,s.expires_at
  FROM dreamiles_acquisition_expiry_sources s
  WHERE s.source_kind=NEW.source_kind AND s.source_id=NEW.source_id
    AND s.member_id=NEW.member_id;
  SELECT CASE WHEN NOT EXISTS(
    SELECT 1 FROM dreamiles_acquisition_reward_terms WHERE reward_id=NEW.id
  ) THEN RAISE(ABORT,'DreamMiles reward has no package expiry') END;
END;

-- Spendable balance is derived from unexpired immutable rewards. Gross earned
-- and expired totals stay independently auditable without mutating history.
CREATE VIEW dreamiles_acquisition_available_wallets AS
 SELECT r.member_id,
   COALESCE(SUM(CASE WHEN julianday(t.expires_at)>julianday('now') THEN r.amount_minor ELSE 0 END),0) AS balance_minor,
   COALESCE(SUM(r.amount_minor),0) AS earned_minor,
   COALESCE(SUM(CASE WHEN julianday(t.expires_at)<=julianday('now') THEN r.amount_minor ELSE 0 END),0) AS expired_minor
 FROM dreamiles_acquisition_rewards r
 JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
 GROUP BY r.member_id;
