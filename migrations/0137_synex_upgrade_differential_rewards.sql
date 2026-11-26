-- SYNEX upgrades only: credit the exact target-minus-source DreamMiles difference.
-- No package price, BV, commission, bonus, rank or historical row is modified.
-- No backfill is executed by this migration; interrupted orders are recovered
-- individually through the idempotent application helper after backup/audit.

-- A decimal reward must keep the immutable target package expiry. Extend only
-- the expiry source view with validated SYNEX upgrades; every existing source
-- branch is preserved verbatim.
DROP VIEW dreamiles_acquisition_expiry_sources;
CREATE VIEW dreamiles_acquisition_expiry_sources AS
 SELECT 'purchase' AS source_kind,po.id AS source_id,po.member_id,
   COALESCE(
     CASE WHEN length(po.package_expires_at)=10 THEN po.package_expires_at||'T23:59:59.999Z' ELSE po.package_expires_at END,
     strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(po.activated_at,po.validated_at,po.created_at),'+'||COALESCE(NULLIF(p.duration_years,0),3)||' years')
   ) AS expires_at
 FROM package_orders po JOIN packages p ON p.id=po.package_id
 WHERE po.status='validated' AND po.activation_done=1 AND COALESCE(po.currency,'USD')='USD'
   AND (COALESCE(po.product_type,'package') IN ('package','package_with_license')
     OR (po.product_type='upgrade' AND p.category_id='cat-synex'))
 UNION ALL
 SELECT 'renewal',sr.id,sr.member_id,
   COALESCE(
     CASE WHEN length(po.package_expires_at)=10 THEN po.package_expires_at||'T23:59:59.999Z' ELSE po.package_expires_at END,
     strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(po.activated_at,po.validated_at,po.created_at),'+'||COALESCE(NULLIF(p.duration_years,0),3)||' years')
   )
 FROM subscription_renewals sr JOIN package_orders po ON po.id=sr.package_order_id
   AND po.member_id=sr.member_id AND po.package_id=sr.package_id
 JOIN packages p ON p.id=po.package_id
 WHERE sr.status IN ('paid_wallet','paid_cb','trio_confirmed') AND po.status='validated' AND po.activation_done=1
 UNION ALL
 SELECT s.source_kind,s.id,s.member_id,c.ends_at
 FROM wbc_leader_dreamiles_schedule s JOIN wbc_leader_subscription_coverage c ON c.id=s.coverage_id
 WHERE c.status='active';

-- Decimal new-member rewards normally validate against the acquisition candidate
-- view. SYNEX upgrades are deliberately excluded from that generic view, so this
-- additive branch validates their immutable source/target snapshots directly.
DROP TRIGGER dm_reward_validate;
CREATE TRIGGER dm_reward_validate BEFORE INSERT ON dreamiles_acquisition_rewards
WHEN NOT EXISTS(
  SELECT 1 FROM dreamiles_acquisition_candidates c
  WHERE c.source_kind=NEW.source_kind AND c.source_id=NEW.source_id AND c.member_id=NEW.member_id
    AND c.package_id=NEW.package_id AND c.program_id=NEW.program_id AND c.rate_id=NEW.rate_id
    AND c.rate_milli=NEW.rate_milli AND c.eligible_usd_cents=NEW.eligible_usd_cents
    AND c.amount_minor=NEW.amount_minor AND c.paid_at=NEW.paid_at
) AND NOT EXISTS(
  SELECT 1
  FROM package_orders po
  JOIN package_orders src ON src.id=po.upgrade_from_package_id AND src.member_id=po.member_id
  JOIN packages target_pkg ON target_pkg.id=po.package_id AND target_pkg.category_id='cat-synex'
  JOIN packages source_pkg ON source_pkg.id=src.package_id AND source_pkg.category_id='cat-synex'
  JOIN dreamiles_new_members m ON m.member_id=po.member_id AND m.enabled=1
  JOIN synex_dreamiles_policy policy ON policy.id=1 AND policy.enabled=1
  JOIN dreamiles_acquisition_rates r ON r.package_id=po.package_id AND r.id=(
    SELECT r2.id FROM dreamiles_acquisition_rates r2
    WHERE r2.package_id=po.package_id AND julianday(r2.effective_at)<=julianday(po.validated_at)
    ORDER BY julianday(r2.effective_at) DESC LIMIT 1
  )
  WHERE po.id=NEW.source_id AND NEW.source_kind='purchase' AND NEW.id='purchase:'||po.id
    AND po.product_type='upgrade' AND po.status='validated' AND po.activation_done=1
    AND po.currency='USD' AND po.payment_method!='dreamiles'
    AND julianday(po.created_at)>=julianday(policy.launched_at)
    AND po.member_id=NEW.member_id AND po.package_id=NEW.package_id
    AND m.program_id=NEW.program_id AND r.id=NEW.rate_id AND r.rate_milli=NEW.rate_milli
    AND po.validated_at=NEW.paid_at
    AND CAST(ROUND(po.amount_usd*100) AS INTEGER)=CAST(ROUND(po.upgrade_diff_amount*100) AS INTEGER)
    AND CAST(ROUND((po.price_usd-COALESCE(src.price_usd,src.amount_usd))*100) AS INTEGER)=CAST(ROUND(po.amount_usd*100) AS INTEGER)
    AND NEW.eligible_usd_cents=(
      CASE po.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
        WHEN 'pkg-pinacle' THEN 75000 WHEN 'pkg-influence' THEN 100000 END
      - CASE src.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
        WHEN 'pkg-pinacle' THEN 75000 WHEN 'pkg-influence' THEN 100000 END
    )
    AND NEW.amount_minor=(
      CASE po.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
        WHEN 'pkg-pinacle' THEN 112500 WHEN 'pkg-influence' THEN 200000 END
      - CASE src.package_id WHEN 'pkg-production' THEN 30000 WHEN 'pkg-developpement' THEN 50000
        WHEN 'pkg-pinacle' THEN 112500 WHEN 'pkg-influence' THEN 200000 END
    )
)
BEGIN SELECT RAISE(ABORT,'Invalid prospective Dreamiles reward'); END;

-- Preserve the existing full-credit rule for normal SYNEX purchases unchanged.
DROP TRIGGER synex_dm_legacy_award;
CREATE TRIGGER synex_dm_legacy_award AFTER UPDATE OF status,activation_done ON package_orders
WHEN NEW.status='validated' AND NEW.activation_done=1
 AND COALESCE(NEW.product_type,'package')!='upgrade'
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

-- Legacy upgrades receive the same target-minus-source difference. The order id
-- remains the unique journal key, so retries cannot credit twice.
CREATE TRIGGER synex_dm_legacy_upgrade_award AFTER UPDATE OF status,activation_done ON package_orders
WHEN NEW.status='validated' AND NEW.activation_done=1 AND NEW.product_type='upgrade'
 AND NEW.package_id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
 AND COALESCE(NEW.payment_method,'')!='dreamiles'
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
