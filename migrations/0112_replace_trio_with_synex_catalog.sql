-- Forward-only catalogue cutover. Existing orders, broker registrations, terms,
-- BV, commissions and renewals remain linked to their original package IDs.
-- In-flight Trio registrations may be fulfilled by the broker route using this
-- timestamp, but the retired offers are no longer available for new purchases.
CREATE TRIGGER IF NOT EXISTS synex_trio_catalog_cutover_guard
AFTER INSERT ON system_config
WHEN NEW.key = 'synex_trio_catalog_retired_at'
BEGIN
  SELECT RAISE(ABORT, 'Unexpected Synex/Trio catalogue state') WHERE
    (SELECT COUNT(*) FROM packages WHERE id IN (
      'pkg-production','pkg-developpement','pkg-pinacle','pkg-influence',
      'pkg-trio-production','pkg-trio-developpement','pkg-trio-pinacle','pkg-trio-influence'
    )) != 8
    OR (SELECT COUNT(*) FROM packages WHERE id IN (
      'pkg-production','pkg-developpement','pkg-pinacle','pkg-influence'
    ) AND is_active = 0 AND deleted_at IS NULL
      AND payment_mode = 'one_time' AND category_id = 'cat-synex') != 4
    OR (SELECT COUNT(*) FROM packages WHERE id IN (
      'pkg-trio-production','pkg-trio-developpement','pkg-trio-pinacle','pkg-trio-influence'
    ) AND is_active = 1 AND deleted_at IS NULL
      AND payment_mode = 'broker' AND category_id = 'cat-synex-triomarkets') != 4
    OR EXISTS (
      SELECT 1 FROM (
        SELECT 'pkg-production' old_id, 'pkg-trio-production' new_id UNION ALL
        SELECT 'pkg-developpement', 'pkg-trio-developpement' UNION ALL
        SELECT 'pkg-pinacle', 'pkg-trio-pinacle' UNION ALL
        SELECT 'pkg-influence', 'pkg-trio-influence'
      ) pair
      JOIN packages old ON old.id = pair.old_id
      JOIN packages trio ON trio.id = pair.new_id
      WHERE old.price_usd != trio.price_usd OR old.bv_value != trio.bv_value
    );

  UPDATE packages SET is_active = CASE
    WHEN category_id = 'cat-synex' THEN 1 ELSE 0 END
  WHERE id IN (
    'pkg-production','pkg-developpement','pkg-pinacle','pkg-influence',
    'pkg-trio-production','pkg-trio-developpement','pkg-trio-pinacle','pkg-trio-influence'
  );
END;

-- The INSERT and the eight-card toggle run together inside the trigger.
-- If the marker exists already, rerunning the migration changes nothing.
INSERT OR IGNORE INTO system_config (key, value)
VALUES ('synex_trio_catalog_retired_at', datetime('now'));

DROP TRIGGER IF EXISTS synex_trio_catalog_cutover_guard;
