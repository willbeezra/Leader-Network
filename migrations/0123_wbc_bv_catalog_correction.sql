-- Prospective catalogue correction approved from the WBC commercial grid.
-- Only package catalogue BV values change. Existing package_orders, bv_events,
-- bv_attributions, commissions, wallets and member totals remain untouched.
UPDATE packages
SET bv_value = CASE id
  WHEN 'pkg-wbc-1000' THEN 200
  WHEN 'pkg-wbc-1500' THEN 300
  WHEN 'pkg-wbc-2000' THEN 400
  WHEN 'pkg-wbc-2500' THEN 500
  WHEN 'pkg-wbc-3000' THEN 600
  WHEN 'pkg-wbc-3500' THEN 700
  WHEN 'pkg-wbc-4000' THEN 800
  WHEN 'pkg-wbc-4500' THEN 900
  WHEN 'pkg-wbc-5000' THEN 1000
  ELSE bv_value
END
WHERE id IN (
  'pkg-wbc-1000','pkg-wbc-1500','pkg-wbc-2000',
  'pkg-wbc-2500','pkg-wbc-3000','pkg-wbc-3500',
  'pkg-wbc-4000','pkg-wbc-4500','pkg-wbc-5000'
);
