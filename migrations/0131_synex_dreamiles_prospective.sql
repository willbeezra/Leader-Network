-- Prospective SYNEX DreamMiles only. The immutable cutover timestamp is set when
-- this migration is applied. No historical order, package, BV or commission is updated.
CREATE TABLE synex_dreamiles_policy (
  id INTEGER PRIMARY KEY CHECK(id=1),
  launched_at TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1))
);
INSERT INTO synex_dreamiles_policy(id,launched_at,enabled)
VALUES(1,strftime('%Y-%m-%dT%H:%M:%fZ','now'),1);
CREATE TRIGGER synex_dm_policy_fixed BEFORE UPDATE ON synex_dreamiles_policy
WHEN NEW.id!=OLD.id OR NEW.launched_at!=OLD.launched_at
BEGIN SELECT RAISE(ABORT,'SYNEX DreamMiles launch is immutable'); END;
CREATE TRIGGER synex_dm_policy_no_delete BEFORE DELETE ON synex_dreamiles_policy
BEGIN SELECT RAISE(ABORT,'SYNEX DreamMiles policy cannot be deleted'); END;

-- Multipliers apply to the eligible ecosystem half, not the full package price.
INSERT INTO dreamiles_acquisition_rates(id,package_id,rate_milli,effective_at,reason)
SELECT 'synex-launch-'||p.id,p.id,
  CASE p.id WHEN 'pkg-production' THEN 1000 WHEN 'pkg-developpement' THEN 1000
    WHEN 'pkg-pinacle' THEN 1500 WHEN 'pkg-influence' THEN 2000 END,
  s.launched_at,'SYNEX prospective: 50% ecosystem share × package multiplier'
FROM packages p CROSS JOIN synex_dreamiles_policy s
WHERE p.id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence');

CREATE TABLE synex_dreamiles_awards (
  order_id TEXT PRIMARY KEY REFERENCES package_orders(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  package_id TEXT NOT NULL REFERENCES packages(id),
  cohort TEXT NOT NULL CHECK(cohort IN ('legacy','decimal')),
  eligible_usd_cents INTEGER NOT NULL,
  multiplier_milli INTEGER NOT NULL,
  amount_minor INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','reversed','needs_review')),
  reward_id TEXT,
  legacy_transaction_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reversed_at TEXT,
  review_reason TEXT
);
CREATE TRIGGER synex_dm_award_validate_update BEFORE UPDATE ON synex_dreamiles_awards
WHEN NEW.order_id!=OLD.order_id OR NEW.member_id!=OLD.member_id OR NEW.package_id!=OLD.package_id
 OR NEW.cohort!=OLD.cohort OR NEW.eligible_usd_cents!=OLD.eligible_usd_cents
 OR NEW.multiplier_milli!=OLD.multiplier_milli OR NEW.amount_minor!=OLD.amount_minor
 OR NEW.reward_id IS NOT OLD.reward_id OR NEW.legacy_transaction_id IS NOT OLD.legacy_transaction_id
 OR NEW.created_at!=OLD.created_at OR NOT (
   (OLD.status='active' AND NEW.status IN ('reversed','needs_review')) OR
   (OLD.status='needs_review' AND NEW.status='needs_review') OR
   (OLD.status='reversed' AND NEW.status='reversed')
 )
BEGIN SELECT RAISE(ABORT,'SYNEX DreamMiles award history is immutable'); END;
CREATE TRIGGER synex_dm_award_no_delete BEFORE DELETE ON synex_dreamiles_awards
BEGIN SELECT RAISE(ABORT,'SYNEX DreamMiles award history is immutable'); END;

-- Legacy-cohort credits are also database-driven so the cutover does not depend
-- on a Worker deployment race. The immutable transaction key is the order id.
CREATE TRIGGER synex_dm_legacy_award AFTER UPDATE OF status,activation_done ON package_orders
WHEN NEW.status='validated' AND NEW.activation_done=1
 AND NEW.package_id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
 AND COALESCE(NEW.payment_method,'')!='dreamiles'
 AND NOT EXISTS(SELECT 1 FROM dreamiles_new_members m WHERE m.member_id=NEW.member_id)
 AND EXISTS(SELECT 1 FROM synex_dreamiles_policy s WHERE s.id=1 AND s.enabled=1 AND julianday(NEW.created_at)>=julianday(s.launched_at))
BEGIN
 INSERT OR IGNORE INTO dreamiles_wallet(id,member_id) VALUES(lower(hex(randomblob(16))),NEW.member_id);
 UPDATE dreamiles_wallet SET
  dreamiles=dreamiles+(CASE NEW.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500 WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END),
  total_earned=total_earned+(CASE NEW.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500 WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END),updated_at=datetime('now')
 WHERE member_id=NEW.member_id AND NOT EXISTS(SELECT 1 FROM dreamiles_transactions WHERE idempotency_key='synex-dm:'||NEW.id);
 INSERT OR IGNORE INTO dreamiles_transactions(id,member_id,type,dreamiles,usd_amount,description,expires_at,status,idempotency_key)
 SELECT 'synex-dm:'||NEW.id,NEW.member_id,'credit',
  CASE NEW.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500 WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END,
  NEW.amount_usd/2.0,'Achat SYNEX — part écosystème 50 %',datetime('now','+24 months'),'completed','synex-dm:'||NEW.id;
 INSERT OR IGNORE INTO synex_dreamiles_awards(order_id,member_id,package_id,cohort,eligible_usd_cents,multiplier_milli,amount_minor,legacy_transaction_id)
 SELECT NEW.id,NEW.member_id,NEW.package_id,'legacy',CAST(ROUND(NEW.amount_usd*50) AS INTEGER),
  CASE NEW.package_id WHEN 'pkg-production' THEN 1000 WHEN 'pkg-developpement' THEN 1000 WHEN 'pkg-pinacle' THEN 1500 WHEN 'pkg-influence' THEN 2000 END,
  CASE NEW.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000 WHEN 'pkg-pinacle' THEN 112500 WHEN 'pkg-influence' THEN 200000 END,'synex-dm:'||NEW.id;
END;

CREATE TABLE synex_dreamiles_reversals (
  order_id TEXT PRIMARY KEY REFERENCES synex_dreamiles_awards(order_id),
  member_id TEXT NOT NULL REFERENCES members(id),
  amount_minor INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('completed','needs_review')),
  refund_reference TEXT NOT NULL UNIQUE,
  reason TEXT NOT NULL,
  admin_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE synex_dreamiles_reversal_allocations (
  order_id TEXT PRIMARY KEY REFERENCES synex_dreamiles_reversals(order_id),
  reward_id TEXT NOT NULL REFERENCES dreamiles_acquisition_rewards(id),
  amount_minor INTEGER NOT NULL CHECK(amount_minor>0)
);
CREATE TRIGGER synex_dm_reversal_no_update BEFORE UPDATE ON synex_dreamiles_reversals
BEGIN SELECT RAISE(ABORT,'SYNEX DreamMiles reversal history is immutable'); END;
CREATE TRIGGER synex_dm_reversal_no_delete BEFORE DELETE ON synex_dreamiles_reversals
BEGIN SELECT RAISE(ABORT,'SYNEX DreamMiles reversal history is immutable'); END;

-- New-account decimal candidates use exactly 50% as eligible USD. All other
-- acquisition sources retain their existing rules.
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
     OR (EXISTS(SELECT 1 FROM synex_dreamiles_policy s WHERE s.id=1 AND s.enabled=1
          AND julianday(po.created_at)>=julianday(s.launched_at))))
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
 SELECT s.source_kind,s.id,s.member_id,s.leader_package_id,s.eligible_usd_cents/100.0,s.due_at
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

-- Register every decimal SYNEX reward in the dedicated audit ledger.
CREATE TRIGGER synex_dm_decimal_award AFTER INSERT ON dreamiles_acquisition_rewards
WHEN NEW.package_id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
 AND EXISTS(SELECT 1 FROM synex_dreamiles_policy s WHERE s.id=1 AND julianday(NEW.paid_at)>=julianday(s.launched_at))
BEGIN
 INSERT INTO synex_dreamiles_awards(order_id,member_id,package_id,cohort,eligible_usd_cents,multiplier_milli,amount_minor,reward_id)
 VALUES(NEW.source_id,NEW.member_id,NEW.package_id,'decimal',NEW.eligible_usd_cents,NEW.rate_milli,NEW.amount_minor,NEW.id)
 ON CONFLICT(order_id) DO NOTHING;
END;

-- Decimal refunds are allocations against the original immutable credit.
DROP VIEW dreamiles_acquisition_available_wallets;
CREATE VIEW dreamiles_acquisition_available_wallets AS
 WITH allocated AS (
   SELECT reward_id,SUM(amount_minor) amount_minor FROM (
     SELECT reward_id,amount_minor FROM dreamiles_acquisition_spend_allocations
     UNION ALL SELECT reward_id,amount_minor FROM synex_dreamiles_reversal_allocations
   ) GROUP BY reward_id
 ), reward_state AS (
   SELECT r.member_id,r.amount_minor,t.expires_at,
    MAX(r.amount_minor-COALESCE(a.amount_minor,0),0) remaining_minor,COALESCE(a.amount_minor,0) spent_minor
   FROM dreamiles_acquisition_rewards r JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
   LEFT JOIN allocated a ON a.reward_id=r.id
 )
 SELECT member_id,
  COALESCE(SUM(CASE WHEN julianday(expires_at)>julianday('now') THEN remaining_minor ELSE 0 END),0) balance_minor,
  COALESCE(SUM(amount_minor),0) earned_minor,
  COALESCE(SUM(CASE WHEN julianday(expires_at)<=julianday('now') THEN remaining_minor ELSE 0 END),0) expired_minor,
  COALESCE(SUM(spent_minor),0) spent_minor
 FROM reward_state GROUP BY member_id;
