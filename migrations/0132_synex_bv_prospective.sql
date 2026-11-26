-- Mise à jour strictement prospective des BV SYNEX.
-- Les commandes conservent leur propre snapshot package_orders.bv_value :
-- cette migration ne touche donc aucun achat, événement ou journal historique.
CREATE TRIGGER synex_bv_prospective_launch
AFTER INSERT ON system_config
WHEN NEW.key = 'synex_bv_prospective_started_at'
BEGIN
  SELECT RAISE(ABORT, 'Catalogue SYNEX inattendu avant mise à jour BV')
  WHERE (SELECT COUNT(*) FROM packages
    WHERE id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence')
      AND is_active = 1 AND deleted_at IS NULL) != 4
    OR EXISTS (
      SELECT 1 FROM packages
      WHERE (id = 'pkg-production' AND (price_usd != 600 OR bv_value != 240))
         OR (id = 'pkg-developpement' AND (price_usd != 1000 OR bv_value != 400))
         OR (id = 'pkg-pinacle' AND (price_usd != 1500 OR bv_value != 600))
         OR (id = 'pkg-influence' AND (price_usd != 2000 OR bv_value != 800))
    );

  UPDATE packages
  SET bv_value = CASE id
    WHEN 'pkg-production' THEN 150
    WHEN 'pkg-developpement' THEN 250
    WHEN 'pkg-pinacle' THEN 375
    WHEN 'pkg-influence' THEN 500
    ELSE bv_value
  END
  WHERE id IN ('pkg-production','pkg-developpement','pkg-pinacle','pkg-influence');
END;

-- Le marqueur et les quatre changements sont exécutés dans la même transaction
-- via le trigger. Un second passage ne réécrit rien.
INSERT OR IGNORE INTO system_config(key, value)
VALUES ('synex_bv_prospective_started_at', strftime('%Y-%m-%dT%H:%M:%fZ','now'));

DROP TRIGGER IF EXISTS synex_bv_prospective_launch;
