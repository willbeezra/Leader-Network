-- Prospective WBC DreamMiles are based only on the WBC order BV snapshot.
-- The WBC -> LEADER coverage remains unchanged for access rights, but it is no
-- longer a DreamMiles calculation source for orders created after this launch.
CREATE TABLE wbc_dreamiles_policy (
  id INTEGER PRIMARY KEY CHECK(id=1),
  launched_at TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1))
);
INSERT INTO wbc_dreamiles_policy(id,launched_at,enabled)
VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),1);
CREATE TRIGGER wbc_dm_policy_fixed BEFORE UPDATE ON wbc_dreamiles_policy
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles launch is immutable'); END;
CREATE TRIGGER wbc_dm_policy_no_delete BEFORE DELETE ON wbc_dreamiles_policy
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles policy cannot be deleted'); END;

-- Abort instead of activating against a different catalogue. This guard reads
-- only current configuration and never rewrites prices, BV or package links.
CREATE TABLE wbc_dreamiles_guard_0133 (
  id INTEGER PRIMARY KEY CHECK(id=1),
  package_count INTEGER NOT NULL CHECK(package_count=9),
  invalid_packages INTEGER NOT NULL CHECK(invalid_packages=0),
  checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO wbc_dreamiles_guard_0133(id,package_count,invalid_packages)
SELECT 1,COUNT(*),SUM(CASE
  WHEN id='pkg-wbc-1000' AND price_eur=1000 AND bv_value=200 THEN 0
  WHEN id='pkg-wbc-1500' AND price_eur=1500 AND bv_value=300 THEN 0
  WHEN id='pkg-wbc-2000' AND price_eur=2000 AND bv_value=400 THEN 0
  WHEN id='pkg-wbc-2500' AND price_eur=2500 AND bv_value=500 THEN 0
  WHEN id='pkg-wbc-3000' AND price_eur=3000 AND bv_value=600 THEN 0
  WHEN id='pkg-wbc-3500' AND price_eur=3500 AND bv_value=700 THEN 0
  WHEN id='pkg-wbc-4000' AND price_eur=4000 AND bv_value=800 THEN 0
  WHEN id='pkg-wbc-4500' AND price_eur=4500 AND bv_value=900 THEN 0
  WHEN id='pkg-wbc-5000' AND price_eur=5000 AND bv_value=1000 THEN 0
  ELSE 1 END)
FROM packages WHERE id LIKE 'pkg-wbc-%';
CREATE TRIGGER wbc_dm_guard_no_update BEFORE UPDATE ON wbc_dreamiles_guard_0133
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles guard is immutable'); END;
CREATE TRIGGER wbc_dm_guard_no_delete BEFORE DELETE ON wbc_dreamiles_guard_0133
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles guard is immutable'); END;

-- Versioned multipliers. eligible_usd_cents is reused as a generic exact base
-- in the decimal journal: for wbc-bv:* sources it contains BV x 100, not USD.
INSERT INTO dreamiles_acquisition_rates(id,package_id,rate_milli,effective_at,reason)
SELECT 'wbc-bv-launch-'||p.id,p.id,
 CASE p.id
  WHEN 'pkg-wbc-1000' THEN 1000 WHEN 'pkg-wbc-1500' THEN 1000
  WHEN 'pkg-wbc-2000' THEN 1000 WHEN 'pkg-wbc-2500' THEN 1000
  WHEN 'pkg-wbc-3000' THEN 1000 WHEN 'pkg-wbc-3500' THEN 1000
  WHEN 'pkg-wbc-4000' THEN 1500 WHEN 'pkg-wbc-4500' THEN 1500
  WHEN 'pkg-wbc-5000' THEN 2000
 END,s.launched_at,'WBC prospective: order BV snapshot x level multiplier'
FROM packages p CROSS JOIN wbc_dreamiles_policy s
WHERE p.id IN ('pkg-wbc-1000','pkg-wbc-1500','pkg-wbc-2000','pkg-wbc-2500',
 'pkg-wbc-3000','pkg-wbc-3500','pkg-wbc-4000','pkg-wbc-4500','pkg-wbc-5000');

CREATE TABLE wbc_dreamiles_awards (
  order_id TEXT PRIMARY KEY REFERENCES package_orders(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  package_id TEXT NOT NULL REFERENCES packages(id),
  cohort TEXT NOT NULL CHECK(cohort IN ('legacy','decimal')),
  bv_snapshot INTEGER NOT NULL CHECK(bv_snapshot>0),
  multiplier_milli INTEGER NOT NULL CHECK(multiplier_milli IN (1000,1500,2000)),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0),
  reward_id TEXT,
  legacy_transaction_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TRIGGER wbc_dm_award_no_update BEFORE UPDATE ON wbc_dreamiles_awards
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles award history is immutable'); END;
CREATE TRIGGER wbc_dm_award_no_delete BEFORE DELETE ON wbc_dreamiles_awards
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles award history is immutable'); END;

-- Replace the future schedule producer. Pre-launch orders keep the linked LEADER
-- formula; post-launch orders create one direct WBC BV source and no monthly row.
DROP TRIGGER wbc_dm_schedule_from_coverage;
CREATE TRIGGER wbc_dm_schedule_from_coverage
AFTER INSERT ON wbc_leader_subscription_coverage
BEGIN
  INSERT INTO wbc_leader_dreamiles_schedule
    (id,coverage_id,member_id,leader_package_id,source_kind,installment_index,eligible_usd_cents,due_at)
  SELECT
    CASE WHEN julianday(po.created_at)>=julianday(policy.launched_at)
      THEN 'wbc-bv:'||NEW.id ELSE 'wbc-prepaid-36:'||NEW.id END,
    NEW.id,NEW.member_id,NEW.leader_package_id,'purchase',0,
    CASE WHEN julianday(po.created_at)>=julianday(policy.launched_at)
      THEN CAST(ROUND(po.bv_value*100) AS INTEGER)
      ELSE CAST(ROUND((leader.price_usd+(leader.price_monthly*NEW.covered_months))*100) AS INTEGER) END,
    NEW.starts_at
  FROM package_orders po
  JOIN packages leader ON leader.id=NEW.leader_package_id
  CROSS JOIN wbc_dreamiles_policy policy
  WHERE po.id=NEW.source_order_id
    AND (CASE WHEN julianday(po.created_at)>=julianday(policy.launched_at)
      THEN po.bv_value
      ELSE leader.price_usd+(leader.price_monthly*NEW.covered_months) END)>0;
END;

-- The WBC source now resolves the WBC package/rate for direct BV rows and keeps
-- the linked LEADER package/rate for immutable historical schedule rows.
DROP VIEW dreamiles_acquisition_candidates;
DROP VIEW dreamiles_acquisition_sources;
CREATE VIEW dreamiles_acquisition_sources AS
 SELECT 'purchase' AS source_kind,po.id AS source_id,po.member_id,po.package_id,
   CASE WHEN po.package_id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
     THEN po.amount_usd/2.0 ELSE po.amount_usd END AS eligible_usd,po.validated_at AS paid_at
 FROM package_orders po JOIN dreamiles_new_members m ON m.member_id=po.member_id
 WHERE po.status='validated' AND po.activation_done=1
   AND COALESCE(po.product_type,'package') IN ('package','package_with_license')
   AND COALESCE(po.currency,'USD')='USD' AND COALESCE(po.payment_method,'')!='dreamiles' AND m.enabled=1
   AND julianday(po.created_at)>=julianday(m.cohort_started_at)
   AND (po.package_id NOT IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
     OR EXISTS(SELECT 1 FROM synex_dreamiles_policy sp WHERE sp.id=1 AND sp.enabled=1
       AND julianday(po.created_at)>=julianday(sp.launched_at)))
 UNION ALL
 SELECT 'renewal',sr.id,sr.member_id,sr.package_id,
   CASE WHEN sr.status='trio_confirmed' THEN MIN(sr.amount_due,COALESCE(sr.trio_amount_received,0)) ELSE sr.amount_due END,
   COALESCE(sr.trio_confirmed_at,sr.updated_at,sr.created_at)
 FROM subscription_renewals sr JOIN dreamiles_new_members m ON m.member_id=sr.member_id
 JOIN package_orders po ON po.id=sr.package_order_id AND po.member_id=sr.member_id AND po.package_id=sr.package_id
 WHERE sr.status IN ('paid_wallet','paid_cb','trio_confirmed') AND m.enabled=1
   AND COALESCE(po.currency,'USD')='USD' AND sr.package_id NOT IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
   AND COALESCE(po.product_type,'package') IN ('package','package_with_license')
   AND po.status='validated' AND po.activation_done=1
   AND julianday(sr.created_at)>=julianday(m.cohort_started_at)
 UNION ALL
 SELECT s.source_kind,s.id,s.member_id,
   CASE WHEN s.id LIKE 'wbc-bv:%' THEN c.wbc_package_id ELSE s.leader_package_id END,
   s.eligible_usd_cents/100.0,s.due_at
 FROM wbc_leader_dreamiles_schedule s
 JOIN wbc_leader_subscription_coverage c ON c.id=s.coverage_id AND c.status='active'
 JOIN package_orders po ON po.id=c.source_order_id AND po.status='validated' AND po.activation_done=1
 JOIN dreamiles_new_members m ON m.member_id=s.member_id AND m.enabled=1
 WHERE po.wbc_leader_coverage_expected=1 AND COALESCE(po.payment_method,'')!='dreamiles'
   AND julianday(s.due_at)<=julianday('now');
CREATE VIEW dreamiles_acquisition_candidates AS
 SELECT s.*,m.program_id,r.id AS rate_id,r.rate_milli,
  CAST(ROUND(s.eligible_usd*100) AS INTEGER) AS eligible_usd_cents,
  CAST((CAST(ROUND(s.eligible_usd*100) AS INTEGER)*r.rate_milli+500)/1000 AS INTEGER) AS amount_minor
 FROM dreamiles_acquisition_sources s JOIN dreamiles_new_members m ON m.member_id=s.member_id
 JOIN dreamiles_acquisition_rates r ON r.package_id=s.package_id
  AND r.id=(SELECT r2.id FROM dreamiles_acquisition_rates r2 WHERE r2.package_id=s.package_id
    AND julianday(r2.effective_at)<=julianday(s.paid_at) ORDER BY julianday(r2.effective_at) DESC LIMIT 1)
 WHERE s.eligible_usd>0 AND s.eligible_usd<=10000000000
  AND ABS(s.eligible_usd*100-ROUND(s.eligible_usd*100))<0.00001
  AND julianday(s.paid_at)>=julianday(m.cohort_started_at);

-- Legacy cohort: credit exactly once from the WBC order snapshot. The linked
-- LEADER schedule is not a producer for a post-launch order.
CREATE TRIGGER wbc_dm_legacy_award
AFTER INSERT ON wbc_leader_subscription_coverage
WHEN EXISTS(SELECT 1 FROM package_orders po JOIN wbc_dreamiles_policy p ON p.id=1 AND p.enabled=1
  WHERE po.id=NEW.source_order_id AND po.status='validated' AND po.activation_done=1
    AND po.payment_method!='dreamiles' AND julianday(po.created_at)>=julianday(p.launched_at))
 AND NOT EXISTS(SELECT 1 FROM dreamiles_new_members m WHERE m.member_id=NEW.member_id)
BEGIN
 INSERT OR IGNORE INTO dreamiles_wallet(id,member_id)
 VALUES(lower(hex(randomblob(16))),NEW.member_id);
 UPDATE dreamiles_wallet SET
  dreamiles=dreamiles+(SELECT CAST((CAST(ROUND(po.bv_value*100) AS INTEGER)*r.rate_milli+500)/100000 AS INTEGER)
    FROM package_orders po JOIN wbc_dreamiles_policy p ON p.id=1
    JOIN dreamiles_acquisition_rates r ON r.package_id=po.package_id AND r.effective_at=p.launched_at
    WHERE po.id=NEW.source_order_id),
  total_earned=total_earned+(SELECT CAST((CAST(ROUND(po.bv_value*100) AS INTEGER)*r.rate_milli+500)/100000 AS INTEGER)
    FROM package_orders po JOIN wbc_dreamiles_policy p ON p.id=1
    JOIN dreamiles_acquisition_rates r ON r.package_id=po.package_id AND r.effective_at=p.launched_at
    WHERE po.id=NEW.source_order_id),updated_at=datetime('now')
 WHERE member_id=NEW.member_id
   AND NOT EXISTS(SELECT 1 FROM dreamiles_transactions WHERE idempotency_key='wbc-bv:'||NEW.source_order_id);
 INSERT OR IGNORE INTO dreamiles_transactions
   (id,member_id,type,dreamiles,usd_amount,description,package_order_id,expires_at,status,idempotency_key)
 SELECT 'wbc-bv-legacy:'||po.id,po.member_id,'credit',
   CAST((CAST(ROUND(po.bv_value*100) AS INTEGER)*r.rate_milli+500)/100000 AS INTEGER),0,
   'Will Be Coaching — BV x multiplicateur',po.id,po.package_expires_at,'completed','wbc-bv:'||po.id
 FROM package_orders po JOIN wbc_dreamiles_policy p ON p.id=1
 JOIN dreamiles_acquisition_rates r ON r.package_id=po.package_id AND r.effective_at=p.launched_at
 WHERE po.id=NEW.source_order_id;
 INSERT OR IGNORE INTO wbc_dreamiles_awards
   (order_id,member_id,package_id,cohort,bv_snapshot,multiplier_milli,amount_minor,legacy_transaction_id)
 SELECT po.id,po.member_id,po.package_id,'legacy',CAST(ROUND(po.bv_value) AS INTEGER),r.rate_milli,
   CAST((CAST(ROUND(po.bv_value*100) AS INTEGER)*r.rate_milli+500)/1000 AS INTEGER),'wbc-bv-legacy:'||po.id
 FROM package_orders po JOIN wbc_dreamiles_policy p ON p.id=1
 JOIN dreamiles_acquisition_rates r ON r.package_id=po.package_id AND r.effective_at=p.launched_at
 WHERE po.id=NEW.source_order_id;
END;

-- Decimal cohort: the normal immutable decimal reward remains authoritative;
-- this trigger only records the one-per-order audit row.
CREATE TRIGGER wbc_dm_decimal_award
AFTER INSERT ON dreamiles_acquisition_rewards
WHEN NEW.source_id LIKE 'wbc-bv:%'
BEGIN
 INSERT OR IGNORE INTO wbc_dreamiles_awards
   (order_id,member_id,package_id,cohort,bv_snapshot,multiplier_milli,amount_minor,reward_id)
 SELECT c.source_order_id,NEW.member_id,c.wbc_package_id,'decimal',CAST(ROUND(po.bv_value) AS INTEGER),
   NEW.rate_milli,NEW.amount_minor,NEW.id
 FROM wbc_leader_dreamiles_schedule s
 JOIN wbc_leader_subscription_coverage c ON c.id=s.coverage_id
 JOIN package_orders po ON po.id=c.source_order_id
 WHERE s.id=NEW.source_id;
END;
