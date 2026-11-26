-- DreamMiles store outgoing pricing is now derived at checkout from the global
-- administrator rate: 1 USD = X DreamMiles. Product toggles remain independent.
-- Historical purchases and spends are immutable and are never recalculated.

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
      SELECT CAST(
        (CAST(ROUND(p.price_usd*100) AS INTEGER)*c.dm_per_usd_milli+500)/1000
        AS INTEGER
      )
      FROM packages p CROSS JOIN dreamiles_store_config c
      WHERE p.id=NEW.target_id AND p.is_active=1 AND p.deleted_at IS NULL AND c.id=1
    )
    WHEN 'license' THEN (
      SELECT CAST(
        (CAST(ROUND(CAST(v.value AS REAL)*100) AS INTEGER)*c.dm_per_usd_milli+500)/1000
        AS INTEGER
      )
      FROM compensation_config v CROSS JOIN dreamiles_store_config c
      WHERE NEW.target_id='finstrategia' AND v.key='license_price' AND c.id=1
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

-- cost_minor remains a non-authoritative display cache for backward schema
-- compatibility. Checkout always snapshots the freshly calculated amount.
UPDATE dreamiles_store_offers
SET cost_minor = CASE target_type
  WHEN 'package' THEN COALESCE((
    SELECT CAST(
      (CAST(ROUND(p.price_usd*100) AS INTEGER)*c.dm_per_usd_milli+500)/1000
      AS INTEGER
    )
    FROM packages p CROSS JOIN dreamiles_store_config c
    WHERE p.id=dreamiles_store_offers.target_id AND c.id=1
  ), cost_minor)
  WHEN 'license' THEN COALESCE((
    SELECT CAST(
      (CAST(ROUND(CAST(v.value AS REAL)*100) AS INTEGER)*c.dm_per_usd_milli+500)/1000
      AS INTEGER
    )
    FROM compensation_config v CROSS JOIN dreamiles_store_config c
    WHERE v.key='license_price' AND c.id=1
  ), cost_minor)
  ELSE cost_minor
END,
updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');
