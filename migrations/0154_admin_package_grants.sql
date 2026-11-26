-- Administrative access grants are not purchases. The immutable ledger must
-- exist before the corresponding free order is inserted in the same D1 batch.
CREATE TABLE admin_package_grants (
 id TEXT PRIMARY KEY,
 idempotency_key TEXT NOT NULL UNIQUE,
 request_hash TEXT NOT NULL,
 member_id TEXT NOT NULL REFERENCES members(id),
 package_id TEXT NOT NULL REFERENCES packages(id),
 order_id TEXT NOT NULL UNIQUE,
 bv_value REAL NOT NULL CHECK(bv_value>=0 AND bv_value<=1000000),
 effective_at TEXT NOT NULL,
 expires_at TEXT,
 license_id TEXT,
 license_expires_at TEXT,
 leader_package_id TEXT REFERENCES packages(id),
 reason TEXT NOT NULL,
 admin_id TEXT NOT NULL REFERENCES admin_users(id),
 admin_email TEXT NOT NULL,
 catalog_price_usd REAL,
 catalog_price_eur REAL,
 catalog_bv REAL,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 status TEXT NOT NULL DEFAULT 'active' CHECK(status='active'),
 CHECK(julianday(effective_at) IS NOT NULL),
 CHECK(expires_at IS NULL OR julianday(expires_at)>julianday(effective_at))
);
CREATE INDEX idx_admin_package_grants_member ON admin_package_grants(member_id,created_at);
CREATE TRIGGER admin_package_grants_no_update BEFORE UPDATE ON admin_package_grants
BEGIN SELECT RAISE(ABORT,'Administrative package grants are immutable'); END;
CREATE TRIGGER admin_package_grants_no_delete BEFORE DELETE ON admin_package_grants
BEGIN SELECT RAISE(ABORT,'Administrative package grants are immutable'); END;

DROP VIEW dreamiles_acquisition_sources;

CREATE VIEW dreamiles_acquisition_sources AS
 SELECT 'purchase' AS source_kind,po.id AS source_id,po.member_id,po.package_id,
   CASE WHEN po.package_id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
     THEN po.amount_usd/2.0 ELSE po.amount_usd END AS eligible_usd,po.validated_at AS paid_at
 FROM package_orders po JOIN dreamiles_new_members m ON m.member_id=po.member_id
 WHERE po.status='validated' AND po.activation_done=1
   AND COALESCE(po.product_type,'package') IN ('package','package_with_license')
   AND COALESCE(po.currency,'USD')='USD' AND COALESCE(po.payment_method,'') NOT IN ('dreamiles','admin_grant') AND m.enabled=1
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
   AND COALESCE(po.payment_method,'')!='admin_grant'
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
 WHERE po.wbc_leader_coverage_expected=1 AND COALESCE(po.payment_method,'') NOT IN ('dreamiles','admin_grant')
   AND julianday(s.due_at)<=julianday('now');

DROP TRIGGER synex_dm_legacy_award;

CREATE TRIGGER synex_dm_legacy_award AFTER UPDATE OF status,activation_done ON package_orders
WHEN NEW.status='validated' AND NEW.activation_done=1
 AND COALESCE(NEW.product_type,'package')!='upgrade'
 AND NEW.package_id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
 AND COALESCE(NEW.payment_method,'') NOT IN ('dreamiles','admin_grant')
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

DROP TRIGGER synex_dm_legacy_upgrade_award;

CREATE TRIGGER synex_dm_legacy_upgrade_award AFTER UPDATE OF status,activation_done ON package_orders
WHEN NEW.status='validated' AND NEW.activation_done=1 AND NEW.product_type='upgrade'
 AND NEW.package_id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
 AND COALESCE(NEW.payment_method,'') NOT IN ('dreamiles','admin_grant')
 AND NOT EXISTS(SELECT 1 FROM dreamiles_new_members m WHERE m.member_id=NEW.member_id)
 AND EXISTS(SELECT 1 FROM synex_dreamiles_policy s WHERE s.id=1 AND s.enabled=1
   AND julianday(NEW.created_at)>=julianday(s.launched_at))
BEGIN
 INSERT OR IGNORE INTO dreamiles_wallet(id,member_id) VALUES(lower(hex(randomblob(16))),NEW.member_id);
 UPDATE dreamiles_wallet SET
  dreamiles=dreamiles+(
    CASE NEW.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500
      WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END
    - COALESCE((SELECT CASE src.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500
      WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END
      FROM package_orders src WHERE src.id=NEW.upgrade_from_package_id AND src.member_id=NEW.member_id),0)
  ),
  total_earned=total_earned+(
    CASE NEW.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500
      WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END
    - COALESCE((SELECT CASE src.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500
      WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END
      FROM package_orders src WHERE src.id=NEW.upgrade_from_package_id AND src.member_id=NEW.member_id),0)
  ),updated_at=datetime('now')
 WHERE member_id=NEW.member_id
   AND NOT EXISTS(SELECT 1 FROM dreamiles_transactions WHERE idempotency_key='synex-dm:'||NEW.id);
 INSERT OR IGNORE INTO dreamiles_transactions
   (id,member_id,type,dreamiles,usd_amount,description,expires_at,status,idempotency_key)
 SELECT 'synex-dm:'||NEW.id,NEW.member_id,'credit',
   (CASE NEW.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500
      WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END)
   -(CASE src.package_id WHEN 'pkg-production' THEN 300 WHEN 'pkg-developpement' THEN 500
      WHEN 'pkg-pinacle' THEN 1125 WHEN 'pkg-influence' THEN 2000 END),
   ((CASE NEW.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
      WHEN 'pkg-pinacle' THEN 75000 WHEN 'pkg-influence' THEN 100000 END)
   -(CASE src.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
      WHEN 'pkg-pinacle' THEN 75000 WHEN 'pkg-influence' THEN 100000 END))/100.0,
   'Upgrade SYNEX — différence DreamMiles',datetime('now','+24 months'),'completed','synex-dm:'||NEW.id
 FROM package_orders src WHERE src.id=NEW.upgrade_from_package_id AND src.member_id=NEW.member_id;
 INSERT OR IGNORE INTO synex_dreamiles_awards
   (order_id,member_id,package_id,cohort,eligible_usd_cents,multiplier_milli,amount_minor,legacy_transaction_id)
 SELECT NEW.id,NEW.member_id,NEW.package_id,'legacy',
   (CASE NEW.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
      WHEN 'pkg-pinacle' THEN 75000 WHEN 'pkg-influence' THEN 100000 END)
   -(CASE src.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
      WHEN 'pkg-pinacle' THEN 75000 WHEN 'pkg-influence' THEN 100000 END),
   CASE NEW.package_id WHEN 'pkg-production' THEN 1000 WHEN 'pkg-developpement' THEN 1000
      WHEN 'pkg-pinacle' THEN 1500 WHEN 'pkg-influence' THEN 2000 END,
   (CASE NEW.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
      WHEN 'pkg-pinacle' THEN 112500 WHEN 'pkg-influence' THEN 200000 END)
   -(CASE src.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
      WHEN 'pkg-pinacle' THEN 112500 WHEN 'pkg-influence' THEN 200000 END),
   'synex-dm:'||NEW.id
 FROM package_orders src WHERE src.id=NEW.upgrade_from_package_id AND src.member_id=NEW.member_id;
END;

CREATE TRIGGER admin_grant_no_renewal_insert BEFORE INSERT ON subscription_renewals
WHEN EXISTS(SELECT 1 FROM package_orders po WHERE po.id=NEW.package_order_id AND po.payment_method='admin_grant')
BEGIN SELECT RAISE(ABORT,'Administrative access cannot be billed automatically'); END;

CREATE TRIGGER admin_grant_no_renewal_update BEFORE UPDATE ON subscription_renewals
WHEN EXISTS(SELECT 1 FROM package_orders po WHERE po.id=NEW.package_order_id AND po.payment_method='admin_grant')
BEGIN SELECT RAISE(ABORT,'Administrative access cannot be billed automatically'); END;

CREATE TRIGGER admin_grant_no_direct_commission BEFORE INSERT ON commissions
WHEN EXISTS(SELECT 1 FROM package_orders po WHERE po.id=NEW.reference_order_id AND po.payment_method='admin_grant')
BEGIN SELECT RAISE(ABORT,'Administrative access does not pay purchase commissions'); END;

CREATE TRIGGER admin_grant_order_guard_insert BEFORE INSERT ON package_orders
WHEN NEW.payment_method='admin_grant' AND NOT EXISTS(
 SELECT 1 FROM admin_package_grants g WHERE g.order_id=NEW.id
   AND g.member_id=NEW.member_id AND g.package_id=NEW.package_id
   AND g.bv_value=NEW.bv_value AND g.bv_value=NEW.bv_snapshot
   AND NEW.amount_usd=0 AND COALESCE(NEW.amount_eur,0)=0 AND NEW.admin_fee_amount=0
   AND NEW.product_type='package' AND NEW.wbc_leader_coverage_expected=0
   AND NEW.activated_at=g.effective_at AND NEW.package_expires_at IS g.expires_at
)
BEGIN SELECT RAISE(ABORT,'Administrative order must match its authorized grant'); END;

CREATE TRIGGER admin_grant_order_guard_update BEFORE UPDATE ON package_orders
WHEN NEW.payment_method='admin_grant' AND NOT EXISTS(
 SELECT 1 FROM admin_package_grants g WHERE g.order_id=NEW.id
   AND g.member_id=NEW.member_id AND g.package_id=NEW.package_id
   AND g.bv_value=NEW.bv_value AND g.bv_value=NEW.bv_snapshot
   AND NEW.amount_usd=0 AND COALESCE(NEW.amount_eur,0)=0 AND NEW.admin_fee_amount=0
   AND NEW.product_type='package' AND NEW.wbc_leader_coverage_expected=0
   AND NEW.activated_at=g.effective_at AND NEW.package_expires_at IS g.expires_at
)
BEGIN SELECT RAISE(ABORT,'Administrative order must match its authorized grant'); END;

CREATE TRIGGER admin_grant_order_provenance BEFORE UPDATE OF payment_method ON package_orders
WHEN OLD.payment_method='admin_grant' AND NEW.payment_method!='admin_grant'
BEGIN SELECT RAISE(ABORT,'Administrative order provenance is immutable'); END;
