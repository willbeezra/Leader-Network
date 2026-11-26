-- New-member WBC DreamMiles are fully prepaid at activation. The EUR WBC price
-- is never used: the single award equals the linked LEADER entry amount plus
-- 36 linked LEADER monthly amounts, all evaluated with the effective LEADER
-- DreamMiles rate at activation. Historical WBC orders still have no coverage
-- and remain untouched.

-- Refuse an ambiguous conversion if a progressive monthly WBC installment was
-- already rewarded. This permanent immutable row also records the migration
-- precondition; D1 does not authorize temporary schema objects in remote files.
CREATE TABLE wbc_dreamiles_prepaid_guard_0126 (
  id INTEGER PRIMARY KEY CHECK(id=1),
  paid_monthly_rewards INTEGER NOT NULL CHECK(paid_monthly_rewards=0),
  checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO wbc_dreamiles_prepaid_guard_0126(id,paid_monthly_rewards)
SELECT 1,COUNT(*)
FROM wbc_leader_dreamiles_schedule s
JOIN dreamiles_acquisition_rewards r
  ON r.source_kind=s.source_kind AND r.source_id=s.id
WHERE s.installment_index>0;
CREATE TRIGGER wbc_dm_prepaid_guard_no_update
BEFORE UPDATE ON wbc_dreamiles_prepaid_guard_0126
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles prepaid guard is immutable'); END;
CREATE TRIGGER wbc_dm_prepaid_guard_no_delete
BEFORE DELETE ON wbc_dreamiles_prepaid_guard_0126
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles prepaid guard is immutable'); END;

-- Preserve an immutable audit of the progressive schedules being consolidated.
CREATE TABLE wbc_dreamiles_prepaid_migration_0126 (
  coverage_id TEXT PRIMARY KEY REFERENCES wbc_leader_subscription_coverage(id),
  prior_schedule_rows INTEGER NOT NULL CHECK(prior_schedule_rows>0),
  prior_reward_rows INTEGER NOT NULL CHECK(prior_reward_rows>=0),
  unpaid_usd_cents INTEGER NOT NULL CHECK(unpaid_usd_cents>0),
  migrated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TRIGGER wbc_dm_prepaid_audit_no_update
BEFORE UPDATE ON wbc_dreamiles_prepaid_migration_0126
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles prepaid audit is immutable'); END;
CREATE TRIGGER wbc_dm_prepaid_audit_no_delete
BEFORE DELETE ON wbc_dreamiles_prepaid_migration_0126
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles prepaid audit is immutable'); END;

INSERT INTO wbc_dreamiles_prepaid_migration_0126
  (coverage_id,prior_schedule_rows,prior_reward_rows,unpaid_usd_cents)
SELECT c.id,
       COUNT(s.id),
       SUM(CASE WHEN r.id IS NOT NULL THEN 1 ELSE 0 END),
       SUM(CASE WHEN r.id IS NULL THEN s.eligible_usd_cents ELSE 0 END)
FROM wbc_leader_subscription_coverage c
JOIN wbc_leader_dreamiles_schedule s ON s.coverage_id=c.id
LEFT JOIN dreamiles_acquisition_rewards r
  ON r.source_kind=s.source_kind AND r.source_id=s.id
GROUP BY c.id
HAVING SUM(CASE WHEN r.id IS NULL THEN s.eligible_usd_cents ELSE 0 END)>0;

-- Replace all unrewarded progressive rows by one immediately due balance row.
DROP TRIGGER wbc_dm_schedule_from_coverage;
DROP TRIGGER wbc_dm_schedule_no_update;
DROP TRIGGER wbc_dm_schedule_no_delete;

DELETE FROM wbc_leader_dreamiles_schedule
WHERE NOT EXISTS (
  SELECT 1 FROM dreamiles_acquisition_rewards r
  WHERE r.source_kind=wbc_leader_dreamiles_schedule.source_kind
    AND r.source_id=wbc_leader_dreamiles_schedule.id
);

INSERT INTO wbc_leader_dreamiles_schedule
  (id,coverage_id,member_id,leader_package_id,source_kind,installment_index,eligible_usd_cents,due_at)
SELECT 'wbc-prepaid-36-balance:'||c.id,c.id,c.member_id,c.leader_package_id,
       'purchase',1,a.unpaid_usd_cents,c.starts_at
FROM wbc_leader_subscription_coverage c
JOIN wbc_dreamiles_prepaid_migration_0126 a ON a.coverage_id=c.id;

-- Every future WBC coverage now creates exactly one immediately due source.
CREATE TRIGGER wbc_dm_schedule_from_coverage
AFTER INSERT ON wbc_leader_subscription_coverage
BEGIN
  INSERT INTO wbc_leader_dreamiles_schedule
    (id,coverage_id,member_id,leader_package_id,source_kind,installment_index,eligible_usd_cents,due_at)
  SELECT 'wbc-prepaid-36:'||NEW.id,NEW.id,NEW.member_id,NEW.leader_package_id,
         'purchase',0,
         CAST(ROUND((p.price_usd+(p.price_monthly*NEW.covered_months))*100) AS INTEGER),
         NEW.starts_at
  FROM packages p
  WHERE p.id=NEW.leader_package_id
    AND (p.price_usd+(p.price_monthly*NEW.covered_months))>0;
END;
CREATE TRIGGER wbc_dm_schedule_no_update
BEFORE UPDATE ON wbc_leader_dreamiles_schedule
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles schedule is immutable'); END;
CREATE TRIGGER wbc_dm_schedule_no_delete
BEFORE DELETE ON wbc_leader_dreamiles_schedule
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles schedule is immutable'); END;

-- Credit the consolidated balance for existing prospective coverages now. The
-- reward triggers update the decimal wallet and delivery journal atomically.
INSERT INTO dreamiles_acquisition_rewards
  (id,member_id,package_id,source_kind,source_id,program_id,eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at)
SELECT 'wbc-reward:'||c.source_kind||':'||c.source_id,c.member_id,c.package_id,
       c.source_kind,c.source_id,c.program_id,c.eligible_usd_cents,c.rate_id,
       c.rate_milli,c.amount_minor,c.paid_at
FROM dreamiles_acquisition_candidates c
JOIN wbc_leader_dreamiles_schedule s
  ON s.id=c.source_id AND s.source_kind=c.source_kind
WHERE s.id LIKE 'wbc-prepaid-36-balance:%'
  AND NOT EXISTS (
    SELECT 1 FROM dreamiles_acquisition_rewards r
    WHERE r.source_kind=c.source_kind AND r.source_id=c.source_id
  );
