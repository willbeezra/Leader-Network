-- Configurable DreamMiles store for the prospective decimal program only.
-- Earning rates and spending prices are deliberately independent. All offers
-- start disabled; an administrator must explicitly enable an item and set its
-- outgoing DreamMiles price. Legacy DreamMiles remain untouched.

CREATE TABLE dreamiles_store_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  dm_per_usd_milli INTEGER NOT NULL CHECK(typeof(dm_per_usd_milli)='integer' AND dm_per_usd_milli BETWEEN 1 AND 1000000000),
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO dreamiles_store_config(id,dm_per_usd_milli) VALUES(1,10000);

CREATE TABLE dreamiles_store_offers (
  id TEXT PRIMARY KEY,
  target_type TEXT NOT NULL CHECK(target_type IN ('package','license')),
  target_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cost_minor INTEGER NOT NULL CHECK(typeof(cost_minor)='integer' AND cost_minor>0),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  updated_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(target_type,target_id)
);
CREATE TRIGGER dm_store_offer_validate_insert BEFORE INSERT ON dreamiles_store_offers
WHEN (NEW.target_type='package' AND NOT EXISTS(SELECT 1 FROM packages p WHERE p.id=NEW.target_id AND p.deleted_at IS NULL))
 OR (NEW.target_type='license' AND NEW.target_id!='finstrategia')
BEGIN SELECT RAISE(ABORT,'Invalid DreamMiles store target'); END;
CREATE TRIGGER dm_store_offer_validate_update BEFORE UPDATE ON dreamiles_store_offers
WHEN NEW.id!=OLD.id OR NEW.target_type!=OLD.target_type OR NEW.target_id!=OLD.target_id OR NEW.created_at!=OLD.created_at
 OR NEW.cost_minor<=0 OR NEW.enabled NOT IN (0,1)
BEGIN SELECT RAISE(ABORT,'Invalid DreamMiles store offer update'); END;
CREATE TRIGGER dm_store_offer_no_delete BEFORE DELETE ON dreamiles_store_offers
BEGIN SELECT RAISE(ABORT,'DreamMiles store offers cannot be deleted; disable them'); END;

CREATE TABLE dreamiles_store_purchases (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  offer_id TEXT NOT NULL REFERENCES dreamiles_store_offers(id),
  target_type TEXT NOT NULL CHECK(target_type IN ('package','license')),
  target_id TEXT NOT NULL,
  title TEXT NOT NULL,
  cost_minor INTEGER NOT NULL CHECK(typeof(cost_minor)='integer' AND cost_minor>0),
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'paid_pending' CHECK(status IN ('paid_pending','fulfilled','needs_review')),
  package_order_id TEXT,
  license_id TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  fulfilled_at TEXT,
  UNIQUE(member_id,idempotency_key),
  CHECK((target_type='package' AND package_order_id IS NOT NULL AND license_id IS NULL) OR
        (target_type='license' AND license_id IS NOT NULL AND package_order_id IS NULL))
);
CREATE UNIQUE INDEX dm_store_one_package_purchase
  ON dreamiles_store_purchases(member_id,target_id) WHERE target_type='package';
CREATE UNIQUE INDEX dm_store_one_pending_license_purchase
  ON dreamiles_store_purchases(member_id) WHERE target_type='license' AND status='paid_pending';
CREATE TRIGGER dm_store_purchase_validate BEFORE INSERT ON dreamiles_store_purchases
WHEN NOT EXISTS(
  SELECT 1 FROM dreamiles_store_offers o
  WHERE o.id=NEW.offer_id AND o.enabled=1 AND o.target_type=NEW.target_type
    AND o.target_id=NEW.target_id AND o.title=NEW.title AND o.cost_minor=NEW.cost_minor
) OR NOT EXISTS(SELECT 1 FROM dreamiles_new_members m WHERE m.member_id=NEW.member_id AND m.enabled=1)
BEGIN SELECT RAISE(ABORT,'Invalid or disabled DreamMiles store purchase'); END;
CREATE TRIGGER dm_store_purchase_immutable BEFORE UPDATE ON dreamiles_store_purchases
WHEN NEW.id!=OLD.id OR NEW.member_id!=OLD.member_id OR NEW.offer_id!=OLD.offer_id
 OR NEW.target_type!=OLD.target_type OR NEW.target_id!=OLD.target_id OR NEW.title!=OLD.title
 OR NEW.cost_minor!=OLD.cost_minor OR NEW.idempotency_key!=OLD.idempotency_key
 OR NEW.package_order_id IS NOT OLD.package_order_id OR NEW.license_id IS NOT OLD.license_id
 OR NEW.created_at!=OLD.created_at OR NOT (
   (OLD.status='paid_pending' AND NEW.status IN ('fulfilled','needs_review')) OR
   (OLD.status='needs_review' AND NEW.status IN ('needs_review','fulfilled'))
 )
BEGIN SELECT RAISE(ABORT,'DreamMiles store purchase is immutable'); END;
CREATE TRIGGER dm_store_purchase_no_delete BEFORE DELETE ON dreamiles_store_purchases
BEGIN SELECT RAISE(ABORT,'DreamMiles store purchase history is immutable'); END;

CREATE TABLE dreamiles_acquisition_spends (
  id TEXT PRIMARY KEY,
  purchase_id TEXT NOT NULL UNIQUE REFERENCES dreamiles_store_purchases(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>0),
  description TEXT NOT NULL,
  spent_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE dreamiles_acquisition_spend_allocations (
  spend_id TEXT NOT NULL REFERENCES dreamiles_acquisition_spends(id),
  reward_id TEXT NOT NULL REFERENCES dreamiles_acquisition_rewards(id),
  amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>0),
  PRIMARY KEY(spend_id,reward_id)
);
CREATE INDEX dm_spend_alloc_reward ON dreamiles_acquisition_spend_allocations(reward_id);

DROP VIEW dreamiles_acquisition_available_wallets;
CREATE VIEW dreamiles_acquisition_available_wallets AS
 WITH allocated AS (
   SELECT reward_id,COALESCE(SUM(amount_minor),0) AS amount_minor
   FROM dreamiles_acquisition_spend_allocations GROUP BY reward_id
 ), reward_state AS (
   SELECT r.member_id,r.amount_minor,t.expires_at,
     MAX(r.amount_minor-COALESCE(a.amount_minor,0),0) AS remaining_minor,
     COALESCE(a.amount_minor,0) AS spent_minor
   FROM dreamiles_acquisition_rewards r
   JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
   LEFT JOIN allocated a ON a.reward_id=r.id
 )
 SELECT member_id,
   COALESCE(SUM(CASE WHEN julianday(expires_at)>julianday('now') THEN remaining_minor ELSE 0 END),0) AS balance_minor,
   COALESCE(SUM(amount_minor),0) AS earned_minor,
   COALESCE(SUM(CASE WHEN julianday(expires_at)<=julianday('now') THEN remaining_minor ELSE 0 END),0) AS expired_minor,
   COALESCE(SUM(spent_minor),0) AS spent_minor
 FROM reward_state GROUP BY member_id;

CREATE TRIGGER dm_store_spend_validate BEFORE INSERT ON dreamiles_acquisition_spends
WHEN NOT EXISTS(
  SELECT 1 FROM dreamiles_store_purchases p
  WHERE p.id=NEW.purchase_id AND p.member_id=NEW.member_id AND p.cost_minor=NEW.amount_minor
) OR NEW.amount_minor>COALESCE((SELECT balance_minor FROM dreamiles_acquisition_available_wallets WHERE member_id=NEW.member_id),0)
BEGIN SELECT RAISE(ABORT,'Insufficient or invalid DreamMiles store spend'); END;
CREATE TRIGGER dm_store_spend_allocate AFTER INSERT ON dreamiles_acquisition_spends
BEGIN
  INSERT INTO dreamiles_acquisition_spend_allocations(spend_id,reward_id,amount_minor)
  WITH capacities AS (
    SELECT r.id AS reward_id,t.expires_at,
      r.amount_minor-COALESCE((SELECT SUM(a.amount_minor) FROM dreamiles_acquisition_spend_allocations a WHERE a.reward_id=r.id),0) AS capacity
    FROM dreamiles_acquisition_rewards r
    JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
    WHERE r.member_id=NEW.member_id AND julianday(t.expires_at)>julianday('now')
  ), ordered AS (
    SELECT reward_id,expires_at,capacity,
      COALESCE(SUM(capacity) OVER (ORDER BY julianday(expires_at),reward_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS before_amount
    FROM capacities WHERE capacity>0
  )
  SELECT NEW.id,reward_id,MIN(capacity,NEW.amount_minor-before_amount)
  FROM ordered WHERE NEW.amount_minor>before_amount;
  SELECT CASE WHEN COALESCE((SELECT SUM(amount_minor) FROM dreamiles_acquisition_spend_allocations WHERE spend_id=NEW.id),0)!=NEW.amount_minor
    THEN RAISE(ABORT,'DreamMiles spend allocation mismatch') END;
END;
CREATE TRIGGER dm_store_spend_no_update BEFORE UPDATE ON dreamiles_acquisition_spends
BEGIN SELECT RAISE(ABORT,'DreamMiles spend history is immutable'); END;
CREATE TRIGGER dm_store_spend_no_delete BEFORE DELETE ON dreamiles_acquisition_spends
BEGIN SELECT RAISE(ABORT,'DreamMiles spend history is immutable'); END;
CREATE TRIGGER dm_store_allocation_no_update BEFORE UPDATE ON dreamiles_acquisition_spend_allocations
BEGIN SELECT RAISE(ABORT,'DreamMiles spend allocation is immutable'); END;
CREATE TRIGGER dm_store_allocation_no_delete BEFORE DELETE ON dreamiles_acquisition_spend_allocations
BEGIN SELECT RAISE(ABORT,'DreamMiles spend allocation is immutable'); END;

-- Purchases paid entirely in DreamMiles never mint DreamMiles again. BV,
-- commissions and product rights continue through the normal activation path.
DROP VIEW dreamiles_acquisition_candidates;
DROP VIEW dreamiles_acquisition_sources;
CREATE VIEW dreamiles_acquisition_sources AS
 SELECT 'purchase' AS source_kind,po.id AS source_id,po.member_id,po.package_id,
   po.amount_usd AS eligible_usd,po.validated_at AS paid_at
 FROM package_orders po JOIN dreamiles_new_members m ON m.member_id=po.member_id
 WHERE po.status='validated' AND po.activation_done=1
   AND COALESCE(po.product_type,'package') IN ('package','package_with_license')
   AND COALESCE(po.currency,'USD')='USD' AND COALESCE(po.payment_method,'')!='dreamiles' AND m.enabled=1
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
 FROM dreamiles_acquisition_sources s
 JOIN dreamiles_new_members m ON m.member_id=s.member_id
 JOIN dreamiles_acquisition_rates r ON r.package_id=s.package_id
   AND r.id=(SELECT r2.id FROM dreamiles_acquisition_rates r2 WHERE r2.package_id=s.package_id
     AND julianday(r2.effective_at)<=julianday(s.paid_at) ORDER BY julianday(r2.effective_at) DESC LIMIT 1)
 WHERE s.eligible_usd>0 AND s.eligible_usd<=10000000000
   AND ABS(s.eligible_usd*100-ROUND(s.eligible_usd*100))<0.00001
   AND julianday(s.paid_at)>=julianday(m.cohort_started_at);
