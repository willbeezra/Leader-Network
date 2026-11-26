-- New instruction supersedes the global reset. NO historical balance is reset,
-- recalculated, migrated, rounded or sent to Luxia by this migration.
CREATE TABLE dreamiles_acquisition_policy (
 id INTEGER PRIMARY KEY CHECK(id=1),
 cohort_started_at TEXT NOT NULL,
 program_id TEXT NOT NULL UNIQUE,
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
);
-- Do not silently hide credits earned on the live legacy code between the
-- fixed cutoff and the later publication. Such a case needs explicit review.
CREATE TRIGGER dm_acquisition_preflight BEFORE INSERT ON dreamiles_acquisition_policy
WHEN (SELECT phase FROM dreamiles_control WHERE id=1) IS NOT 'legacy'
 OR EXISTS(SELECT 1 FROM members m WHERE julianday(m.created_at)>=julianday(NEW.cohort_started_at)
   AND (EXISTS(SELECT 1 FROM dreamiles_transactions t WHERE t.member_id=m.id)
     OR EXISTS(SELECT 1 FROM dreamiles_wallet w WHERE w.member_id=m.id
       AND (w.dreamiles!=0 OR w.total_earned!=0 OR w.total_converted!=0 OR w.total_expired!=0))))
BEGIN SELECT RAISE(ABORT,'DREAMILES_COHORT_PREFLIGHT_REQUIRED_NO_AUTOMATIC_MIGRATION'); END;
INSERT INTO dreamiles_acquisition_policy VALUES(1,'2026-10-18T15:56:19.000Z','new-members-20261018T155619Z',1);
DROP TRIGGER dm_acquisition_preflight;
CREATE TRIGGER dm_policy_fixed BEFORE UPDATE ON dreamiles_acquisition_policy
WHEN NEW.cohort_started_at!=OLD.cohort_started_at OR NEW.program_id!=OLD.program_id OR NEW.id!=OLD.id
BEGIN SELECT RAISE(ABORT,'Dreamiles cohort boundary is immutable'); END;
CREATE TRIGGER dm_policy_no_delete BEFORE DELETE ON dreamiles_acquisition_policy
BEGIN SELECT RAISE(ABORT,'Dreamiles policy cannot be deleted'); END;
-- The abandoned global reset is permanently prohibited by the new policy.
CREATE TRIGGER dm_no_global_reset BEFORE INSERT ON dreamiles_cutovers
BEGIN SELECT RAISE(ABORT,'GLOBAL_RESET_CANCELLED_NEW_MEMBERS_ONLY'); END;
CREATE TRIGGER dm_no_global_pause BEFORE UPDATE OF phase ON dreamiles_control
WHEN NEW.phase!=OLD.phase
BEGIN SELECT RAISE(ABORT,'GLOBAL_RESET_CANCELLED_NEW_MEMBERS_ONLY'); END;

CREATE TABLE dreamiles_acquisition_rates (
 id TEXT PRIMARY KEY,
 package_id TEXT NOT NULL REFERENCES packages(id),
 rate_milli INTEGER NOT NULL CHECK(typeof(rate_milli)='integer' AND rate_milli BETWEEN 0 AND 1000000),
 effective_at TEXT NOT NULL,
 admin_id TEXT,
 reason TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(package_id,effective_at)
);
INSERT INTO dreamiles_acquisition_rates(id,package_id,rate_milli,effective_at,reason)
SELECT 'initial-'||p.id,p.id,CASE p.id WHEN 'pkg-leader-prestige-v2' THEN 1500
 WHEN 'pkg-leader-infinity-v2' THEN 2000 ELSE 1000 END,
 '2026-10-18T15:56:19.000Z','Taux validés pour les nouveaux membres uniquement'
FROM packages p WHERE p.id IN ('pkg-leader-start-v2','pkg-leader-access-v2','pkg-leader-essentiel-v2','pkg-leader-prestige-v2','pkg-leader-infinity-v2');
CREATE TRIGGER dm_rates_no_update BEFORE UPDATE ON dreamiles_acquisition_rates
BEGIN SELECT RAISE(ABORT,'Add a dated rate version instead of editing history'); END;
CREATE TRIGGER dm_rates_no_delete BEFORE DELETE ON dreamiles_acquisition_rates
BEGIN SELECT RAISE(ABORT,'Rate history is immutable'); END;

CREATE VIEW dreamiles_new_members AS
 SELECT m.id AS member_id,p.program_id,p.cohort_started_at,p.enabled
 FROM members m JOIN dreamiles_acquisition_policy p ON p.id=1
 WHERE julianday(m.created_at)>=julianday(p.cohort_started_at);

-- Exact accounting in hundredths of a Dreamile. No USD cash equivalence.
CREATE TABLE dreamiles_acquisition_wallets (
 member_id TEXT PRIMARY KEY REFERENCES members(id),
 balance_minor INTEGER NOT NULL DEFAULT 0 CHECK(typeof(balance_minor)='integer' AND balance_minor BETWEEN 0 AND 9007199254740991),
 earned_minor INTEGER NOT NULL DEFAULT 0 CHECK(typeof(earned_minor)='integer' AND earned_minor BETWEEN 0 AND 9007199254740991),
 updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE dreamiles_acquisition_rewards (
 id TEXT PRIMARY KEY,
 member_id TEXT NOT NULL REFERENCES members(id),
 package_id TEXT NOT NULL REFERENCES packages(id),
 source_kind TEXT NOT NULL CHECK(source_kind IN ('purchase','renewal')),
 source_id TEXT NOT NULL,
 program_id TEXT NOT NULL,
 eligible_usd_cents INTEGER NOT NULL CHECK(eligible_usd_cents BETWEEN 0 AND 1000000000000),
 rate_id TEXT NOT NULL REFERENCES dreamiles_acquisition_rates(id),
 rate_milli INTEGER NOT NULL,
 amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>=0),
 paid_at TEXT NOT NULL,
 recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 UNIQUE(source_kind,source_id)
);
CREATE INDEX dm_rewards_member_history ON dreamiles_acquisition_rewards(member_id,recorded_at DESC,id DESC);
CREATE TABLE dreamiles_acquisition_delivery (
 reward_id TEXT PRIMARY KEY REFERENCES dreamiles_acquisition_rewards(id),
 status TEXT NOT NULL DEFAULT 'blocked_contract' CHECK(status IN ('blocked_contract','confirmed')),
 amount_minor INTEGER NOT NULL,
 scale INTEGER NOT NULL DEFAULT 100 CHECK(scale=100),
 program_id TEXT NOT NULL
);

-- Financial evidence is read from persisted paid orders, never an HTTP amount.
-- Fees, linked licences, WBC EUR, upgrades and unrelated purchases are excluded.
CREATE VIEW dreamiles_acquisition_sources AS
 SELECT 'purchase' AS source_kind,po.id AS source_id,po.member_id,po.package_id,
   po.amount_usd AS eligible_usd,po.validated_at AS paid_at
 FROM package_orders po JOIN dreamiles_new_members m ON m.member_id=po.member_id
 WHERE po.status='validated' AND po.activation_done=1
   AND COALESCE(po.product_type,'package') IN ('package','package_with_license')
   AND COALESCE(po.currency,'USD')='USD' AND m.enabled=1
   AND julianday(po.created_at)>=julianday(m.cohort_started_at)
 UNION ALL
 SELECT 'renewal',sr.id,sr.member_id,sr.package_id,
   CASE WHEN sr.status='trio_confirmed' THEN MIN(sr.amount_due,COALESCE(sr.trio_amount_received,0)) ELSE sr.amount_due END,
   COALESCE(sr.trio_confirmed_at,sr.updated_at,sr.created_at)
 FROM subscription_renewals sr JOIN dreamiles_new_members m ON m.member_id=sr.member_id
 JOIN package_orders po ON po.id=sr.package_order_id AND po.member_id=sr.member_id AND po.package_id=sr.package_id
 WHERE sr.status IN ('paid_wallet','paid_cb','trio_confirmed') AND m.enabled=1
   AND COALESCE(po.currency,'USD')='USD'
   AND COALESCE(po.product_type,'package') IN ('package','package_with_license')
   AND po.status='validated' AND po.activation_done=1
   AND julianday(sr.created_at)>=julianday(m.cohort_started_at);

CREATE VIEW dreamiles_acquisition_candidates AS
 SELECT s.*,m.program_id,r.id AS rate_id,r.rate_milli,
 CAST(ROUND(s.eligible_usd*100) AS INTEGER) AS eligible_usd_cents,
 CAST((CAST(ROUND(s.eligible_usd*100) AS INTEGER)*r.rate_milli+500)/1000 AS INTEGER) AS amount_minor
 FROM dreamiles_acquisition_sources s
 JOIN dreamiles_new_members m ON m.member_id=s.member_id
 JOIN dreamiles_acquisition_rates r ON r.package_id=s.package_id
   AND r.id=(SELECT r2.id FROM dreamiles_acquisition_rates r2 WHERE r2.package_id=s.package_id
     AND julianday(r2.effective_at)<=julianday(s.paid_at) ORDER BY julianday(r2.effective_at) DESC LIMIT 1)
 WHERE s.eligible_usd>0 AND s.eligible_usd<=10000000000
   AND ABS(s.eligible_usd*100-ROUND(s.eligible_usd*100))<0.00001
   AND julianday(s.paid_at)>=julianday(m.cohort_started_at);

CREATE TRIGGER dm_reward_validate BEFORE INSERT ON dreamiles_acquisition_rewards
WHEN NOT EXISTS(SELECT 1 FROM dreamiles_acquisition_candidates c
 WHERE c.source_kind=NEW.source_kind AND c.source_id=NEW.source_id AND c.member_id=NEW.member_id
 AND c.package_id=NEW.package_id AND c.program_id=NEW.program_id AND c.rate_id=NEW.rate_id
 AND c.rate_milli=NEW.rate_milli AND c.eligible_usd_cents=NEW.eligible_usd_cents
 AND c.amount_minor=NEW.amount_minor AND c.paid_at=NEW.paid_at)
BEGIN SELECT RAISE(ABORT,'Invalid prospective Dreamiles reward'); END;
CREATE TRIGGER dm_reward_apply AFTER INSERT ON dreamiles_acquisition_rewards
BEGIN
 INSERT INTO dreamiles_acquisition_wallets(member_id,balance_minor,earned_minor)
 VALUES(NEW.member_id,NEW.amount_minor,NEW.amount_minor)
 ON CONFLICT(member_id) DO UPDATE SET balance_minor=balance_minor+NEW.amount_minor,
   earned_minor=earned_minor+NEW.amount_minor,updated_at=datetime('now');
 INSERT INTO dreamiles_acquisition_delivery(reward_id,amount_minor,program_id)
 VALUES(NEW.id,NEW.amount_minor,NEW.program_id);
END;
CREATE TRIGGER dm_acquisition_wallet_validate_update BEFORE UPDATE ON dreamiles_acquisition_wallets
WHEN NEW.member_id!=OLD.member_id
 OR NEW.balance_minor!=(SELECT COALESCE(SUM(amount_minor),0) FROM dreamiles_acquisition_rewards WHERE member_id=OLD.member_id)
 OR NEW.earned_minor!=NEW.balance_minor
BEGIN SELECT RAISE(ABORT,'Dreamiles decimal wallet must equal its journal'); END;
CREATE TRIGGER dm_acquisition_wallet_validate_insert BEFORE INSERT ON dreamiles_acquisition_wallets
WHEN NOT EXISTS(SELECT 1 FROM dreamiles_new_members WHERE member_id=NEW.member_id)
 OR (NOT EXISTS(SELECT 1 FROM dreamiles_acquisition_wallets WHERE member_id=NEW.member_id)
 AND (NEW.balance_minor!=(SELECT COALESCE(SUM(amount_minor),0) FROM dreamiles_acquisition_rewards WHERE member_id=NEW.member_id)
 OR NEW.earned_minor!=NEW.balance_minor))
BEGIN SELECT RAISE(ABORT,'Invalid decimal Dreamiles wallet'); END;
CREATE TRIGGER dm_acquisition_wallet_no_delete BEFORE DELETE ON dreamiles_acquisition_wallets
BEGIN SELECT RAISE(ABORT,'Decimal wallet history is immutable'); END;
CREATE TRIGGER dm_reward_no_update BEFORE UPDATE ON dreamiles_acquisition_rewards
BEGIN SELECT RAISE(ABORT,'Dreamiles reward history is immutable'); END;
CREATE TRIGGER dm_reward_no_delete BEFORE DELETE ON dreamiles_acquisition_rewards
BEGIN SELECT RAISE(ABORT,'Dreamiles reward history is immutable'); END;

-- At the payment transition the applicable rate is frozen in the same SQL
-- transaction. A later rate edit/retry cannot change an earned reward.
CREATE TRIGGER dm_purchase_reward AFTER UPDATE OF status,activation_done ON package_orders
WHEN NEW.status='validated' AND NEW.activation_done=1
BEGIN
 INSERT INTO dreamiles_acquisition_rewards(id,member_id,package_id,source_kind,source_id,program_id,
   eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at)
 SELECT 'purchase:'||source_id,member_id,package_id,source_kind,source_id,program_id,
   eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at
 FROM dreamiles_acquisition_candidates WHERE source_kind='purchase' AND source_id=NEW.id
 ON CONFLICT(source_kind,source_id) DO NOTHING;
END;
CREATE TRIGGER dm_renewal_reward AFTER UPDATE OF status ON subscription_renewals
WHEN NEW.status IN ('paid_wallet','paid_cb','trio_confirmed')
BEGIN
 INSERT INTO dreamiles_acquisition_rewards(id,member_id,package_id,source_kind,source_id,program_id,
   eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at)
 SELECT 'renewal:'||source_id,member_id,package_id,source_kind,source_id,program_id,
   eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at
 FROM dreamiles_acquisition_candidates WHERE source_kind='renewal' AND source_id=NEW.id
 ON CONFLICT(source_kind,source_id) DO NOTHING;
END;

CREATE TRIGGER dm_purchase_reward_insert AFTER INSERT ON package_orders
WHEN NEW.status='validated' AND NEW.activation_done=1
BEGIN
 INSERT INTO dreamiles_acquisition_rewards(id,member_id,package_id,source_kind,source_id,program_id,
   eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at)
 SELECT 'purchase:'||source_id,member_id,package_id,source_kind,source_id,program_id,
   eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at
 FROM dreamiles_acquisition_candidates WHERE source_kind='purchase' AND source_id=NEW.id
 ON CONFLICT(source_kind,source_id) DO NOTHING;
END;
CREATE TRIGGER dm_renewal_reward_insert AFTER INSERT ON subscription_renewals
WHEN NEW.status IN ('paid_wallet','paid_cb','trio_confirmed')
BEGIN
 INSERT INTO dreamiles_acquisition_rewards(id,member_id,package_id,source_kind,source_id,program_id,
   eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at)
 SELECT 'renewal:'||source_id,member_id,package_id,source_kind,source_id,program_id,
   eligible_usd_cents,rate_id,rate_milli,amount_minor,paid_at
 FROM dreamiles_acquisition_candidates WHERE source_kind='renewal' AND source_id=NEW.id
 ON CONFLICT(source_kind,source_id) DO NOTHING;
END;

-- Catch every legacy write path for the new cohort only. Old members' wallets,
-- rates, ledger, outbox and behaviour remain untouched.
CREATE TRIGGER dm_new_member_no_legacy_balance BEFORE UPDATE ON dreamiles_wallet
WHEN EXISTS(SELECT 1 FROM dreamiles_new_members WHERE member_id=NEW.member_id)
BEGIN SELECT RAISE(ABORT,'USE_DECIMAL_DREAMILES_PROGRAM'); END;
CREATE TRIGGER dm_new_member_no_legacy_insert BEFORE INSERT ON dreamiles_wallet
WHEN EXISTS(SELECT 1 FROM dreamiles_new_members WHERE member_id=NEW.member_id)
 AND (NEW.dreamiles!=0 OR NEW.total_earned!=0 OR NEW.total_converted!=0 OR NEW.total_expired!=0)
BEGIN SELECT RAISE(ABORT,'USE_DECIMAL_DREAMILES_PROGRAM'); END;
CREATE TRIGGER dm_new_member_no_legacy_credit BEFORE INSERT ON dreamiles_transactions
WHEN EXISTS(SELECT 1 FROM dreamiles_new_members WHERE member_id=NEW.member_id)
BEGIN SELECT RAISE(ABORT,'USE_DECIMAL_DREAMILES_PROGRAM'); END;
