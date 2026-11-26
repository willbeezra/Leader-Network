-- Each client-visible DreamMiles offer has its own outgoing conversion rate:
-- 1 USD = X DreamMiles. Existing purchases remain immutable snapshots.

ALTER TABLE dreamiles_store_offers
ADD COLUMN rate_milli INTEGER NOT NULL DEFAULT 10000
CHECK(typeof(rate_milli)='integer' AND rate_milli BETWEEN 1 AND 1000000000);

UPDATE dreamiles_store_offers
SET rate_milli=COALESCE((SELECT dm_per_usd_milli FROM dreamiles_store_config WHERE id=1),10000),
    cost_minor=CASE target_type
      WHEN 'package' THEN COALESCE((
        SELECT CAST((CAST(ROUND(p.price_usd*100) AS INTEGER)*COALESCE((SELECT dm_per_usd_milli FROM dreamiles_store_config WHERE id=1),10000)+500)/1000 AS INTEGER)
        FROM packages p WHERE p.id=dreamiles_store_offers.target_id
      ),cost_minor)
      WHEN 'license' THEN COALESCE((
        SELECT CAST((CAST(ROUND(CAST(v.value AS REAL)*100) AS INTEGER)*COALESCE((SELECT dm_per_usd_milli FROM dreamiles_store_config WHERE id=1),10000)+500)/1000 AS INTEGER)
        FROM compensation_config v WHERE v.key='license_price'
      ),cost_minor)
      ELSE cost_minor
    END,
    updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');

DROP TRIGGER dm_store_offer_validate_update;
CREATE TRIGGER dm_store_offer_validate_update BEFORE UPDATE ON dreamiles_store_offers
WHEN NEW.id!=OLD.id OR NEW.target_type!=OLD.target_type OR NEW.target_id!=OLD.target_id OR NEW.created_at!=OLD.created_at
 OR NEW.cost_minor<=0 OR NEW.enabled NOT IN (0,1)
 OR typeof(NEW.rate_milli)!='integer' OR NEW.rate_milli NOT BETWEEN 1 AND 1000000000
BEGIN SELECT RAISE(ABORT,'Invalid DreamMiles store offer update'); END;

DROP TRIGGER dm_store_purchase_validate;
CREATE TRIGGER dm_store_purchase_validate BEFORE INSERT ON dreamiles_store_purchases
WHEN NOT EXISTS(
  SELECT 1 FROM dreamiles_store_offers o
  WHERE o.id=NEW.offer_id AND o.enabled=1
    AND o.target_type=NEW.target_type AND o.target_id=NEW.target_id
    AND o.title=NEW.title
) OR NEW.cost_minor != COALESCE(
  CASE NEW.target_type
    WHEN 'package' THEN (
      SELECT CAST((CAST(ROUND(p.price_usd*100) AS INTEGER)*o.rate_milli+500)/1000 AS INTEGER)
      FROM dreamiles_store_offers o JOIN packages p ON p.id=o.target_id
      WHERE o.id=NEW.offer_id AND p.id=NEW.target_id
        AND p.is_active=1 AND p.deleted_at IS NULL AND p.price_usd>0
    )
    WHEN 'license' THEN (
      SELECT CAST((CAST(ROUND(CAST(v.value AS REAL)*100) AS INTEGER)*o.rate_milli+500)/1000 AS INTEGER)
      FROM dreamiles_store_offers o JOIN compensation_config v ON v.key='license_price'
      WHERE o.id=NEW.offer_id AND NEW.target_id='finstrategia'
    )
  END,
  -1
) OR NOT EXISTS(
  SELECT 1 FROM dreamiles_new_members m
  WHERE m.member_id=NEW.member_id AND m.enabled=1
)
BEGIN
  SELECT RAISE(ABORT,'Invalid, disabled or repriced DreamMiles store purchase');
END;
