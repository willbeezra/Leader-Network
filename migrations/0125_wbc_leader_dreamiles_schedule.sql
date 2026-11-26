-- New-member WBC DreamMiles use the linked LEADER USD package amounts, never
-- the WBC EUR price. One initial award is due at activation, then 36 monthly
-- awards are released progressively every 30 days. Historical WBC orders are
-- untouched because migration 0124 creates no coverage for them.
CREATE TABLE wbc_dreamiles_installment_numbers (
  installment_index INTEGER PRIMARY KEY CHECK(installment_index BETWEEN 0 AND 36)
);
INSERT INTO wbc_dreamiles_installment_numbers(installment_index) VALUES
 (0),(1),(2),(3),(4),(5),(6),(7),(8),(9),(10),(11),(12),
 (13),(14),(15),(16),(17),(18),(19),(20),(21),(22),(23),(24),
 (25),(26),(27),(28),(29),(30),(31),(32),(33),(34),(35),(36);
CREATE TRIGGER wbc_dm_numbers_no_update BEFORE UPDATE ON wbc_dreamiles_installment_numbers
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles installment numbers are immutable'); END;
CREATE TRIGGER wbc_dm_numbers_no_delete BEFORE DELETE ON wbc_dreamiles_installment_numbers
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles installment numbers are immutable'); END;

CREATE TABLE wbc_leader_dreamiles_schedule (
  id TEXT PRIMARY KEY,
  coverage_id TEXT NOT NULL REFERENCES wbc_leader_subscription_coverage(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  leader_package_id TEXT NOT NULL REFERENCES packages(id),
  source_kind TEXT NOT NULL CHECK(source_kind IN ('purchase','renewal')),
  installment_index INTEGER NOT NULL CHECK(installment_index BETWEEN 0 AND 36),
  eligible_usd_cents INTEGER NOT NULL CHECK(eligible_usd_cents>0),
  due_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(coverage_id,installment_index),
  UNIQUE(source_kind,id)
);
CREATE INDEX idx_wbc_dm_schedule_due ON wbc_leader_dreamiles_schedule(due_at,id);
CREATE INDEX idx_wbc_dm_schedule_member ON wbc_leader_dreamiles_schedule(member_id,due_at);

CREATE TRIGGER wbc_dm_schedule_from_coverage AFTER INSERT ON wbc_leader_subscription_coverage
BEGIN
  INSERT INTO wbc_leader_dreamiles_schedule
    (id,coverage_id,member_id,leader_package_id,source_kind,installment_index,eligible_usd_cents,due_at)
  SELECT CASE WHEN n.installment_index=0 THEN 'wbc-initial:'||NEW.id
              ELSE 'wbc-month:'||NEW.id||':'||printf('%02d',n.installment_index) END,
         NEW.id,NEW.member_id,NEW.leader_package_id,
         CASE WHEN n.installment_index=0 THEN 'purchase' ELSE 'renewal' END,
         n.installment_index,
         CAST(ROUND((CASE WHEN n.installment_index=0 THEN p.price_usd ELSE p.price_monthly END)*100) AS INTEGER),
         CASE WHEN n.installment_index=0 THEN NEW.starts_at
              ELSE strftime('%Y-%m-%dT%H:%M:%fZ',NEW.starts_at,'+'||(n.installment_index*30)||' days') END
  FROM wbc_dreamiles_installment_numbers n JOIN packages p ON p.id=NEW.leader_package_id
  WHERE (CASE WHEN n.installment_index=0 THEN p.price_usd ELSE p.price_monthly END)>0;
END;
CREATE TRIGGER wbc_dm_schedule_no_update BEFORE UPDATE ON wbc_leader_dreamiles_schedule
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles schedule is immutable'); END;
CREATE TRIGGER wbc_dm_schedule_no_delete BEFORE DELETE ON wbc_leader_dreamiles_schedule
BEGIN SELECT RAISE(ABORT,'WBC DreamMiles schedule is immutable'); END;

-- Extend the evidence view: WBC EUR is never an eligible amount. Each schedule
-- row exposes only the linked LEADER package's USD equivalent when it is due.
DROP VIEW dreamiles_acquisition_candidates;
DROP VIEW dreamiles_acquisition_sources;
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
   AND julianday(sr.created_at)>=julianday(m.cohort_started_at)
 UNION ALL
 SELECT s.source_kind,s.id,s.member_id,s.leader_package_id,s.eligible_usd_cents/100.0,s.due_at
 FROM wbc_leader_dreamiles_schedule s
 JOIN wbc_leader_subscription_coverage c ON c.id=s.coverage_id AND c.status='active'
 JOIN package_orders po ON po.id=c.source_order_id AND po.status='validated' AND po.activation_done=1
 JOIN dreamiles_new_members m ON m.member_id=s.member_id AND m.enabled=1
 WHERE po.wbc_leader_coverage_expected=1 AND julianday(s.due_at)<=julianday('now');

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
