-- Restore documented service cards for validated historical package orders.
-- PINACLE follows the reviewed jeany457 grant (2026-10-30); Triomarkets
-- variants retain their original package IDs and equivalent documented services.
-- CPF grants only services explicitly named in their package features.
-- EZRA ELITE opens EZRA only. No licence, tier, course or financial grant.
-- Formation IA / Perfectionnement remain unchanged: entitlements unverified.
-- Existing non-target matrix rows and individual overrides remain untouched.

CREATE TABLE service_matrix_0153_guard (
  check_name TEXT PRIMARY KEY,
  ok INTEGER NOT NULL CHECK (ok=1)
);

INSERT INTO service_matrix_0153_guard(check_name,ok)
SELECT 'seven_documented_packages', CASE WHEN COUNT(*)=7 THEN 1 ELSE 0 END
FROM packages WHERE id IN (
  'pkg-pinacle','pkg-trio-pinacle','pkg-trio-influence',
  'pkg-cpf-premium','pkg-cpf-premium-plus','pkg-cpf-premium-executive',
  'pkg-ezra-expert'
);

INSERT INTO service_matrix_0153_guard(check_name,ok)
SELECT 'eleven_reviewed_services_active', CASE WHEN COUNT(*)=11 THEN 1 ELSE 0 END
FROM services WHERE status='active' AND slug IN (
  'campus','ezra','finstrategia','will-be-coaching','universite-ia',
  'luxia','elan','eventys','stars','entreprendre','leadx'
);

INSERT INTO package_service_access(package_id,service_id,is_enabled,updated_at,updated_by)
SELECT p.id,s.id,1,datetime('now'),'system:documented-service-matrix-0153'
FROM packages p CROSS JOIN services s
WHERE s.status='active' AND (
  (p.id IN ('pkg-pinacle','pkg-trio-pinacle','pkg-trio-influence')
    AND s.slug IN ('campus','ezra','finstrategia','will-be-coaching','universite-ia',
      'luxia','elan','eventys','stars','entreprendre','leadx'))
  OR (p.id='pkg-cpf-premium'
    AND s.slug IN ('campus','ezra','finstrategia','will-be-coaching','luxia','elan','leadx'))
  OR (p.id IN ('pkg-cpf-premium-plus','pkg-cpf-premium-executive')
    AND s.slug IN ('campus','ezra','finstrategia','will-be-coaching','luxia','elan','eventys','leadx'))
  OR (p.id='pkg-ezra-expert' AND s.slug='ezra')
)
ON CONFLICT(package_id,service_id) DO UPDATE SET
  is_enabled=1,
  updated_at=excluded.updated_at,
  updated_by=excluded.updated_by
WHERE package_service_access.is_enabled<>1;

INSERT INTO service_matrix_0153_guard(check_name,ok)
SELECT 'fifty_seven_documented_grants', CASE WHEN COUNT(*)=57 THEN 1 ELSE 0 END
FROM package_service_access a JOIN services s ON s.id=a.service_id
WHERE a.is_enabled=1 AND s.status='active' AND (
  (a.package_id IN ('pkg-pinacle','pkg-trio-pinacle','pkg-trio-influence')
    AND s.slug IN ('campus','ezra','finstrategia','will-be-coaching','universite-ia',
      'luxia','elan','eventys','stars','entreprendre','leadx'))
  OR (a.package_id='pkg-cpf-premium'
    AND s.slug IN ('campus','ezra','finstrategia','will-be-coaching','luxia','elan','leadx'))
  OR (a.package_id IN ('pkg-cpf-premium-plus','pkg-cpf-premium-executive')
    AND s.slug IN ('campus','ezra','finstrategia','will-be-coaching','luxia','elan','eventys','leadx'))
  OR (a.package_id='pkg-ezra-expert' AND s.slug='ezra')
);

DROP TABLE service_matrix_0153_guard;
