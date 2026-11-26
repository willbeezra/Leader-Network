-- Separate generated package-import rows from evidenced license payments.
-- No member rights, balances, purchases or BV are rewritten by this migration.
CREATE TABLE IF NOT EXISTS legacy_license_import_reviews (
  license_id TEXT PRIMARY KEY REFERENCES finstrategia_licenses(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('package_import','package_rebuild')),
  original_snapshot TEXT NOT NULL CHECK(json_valid(original_snapshot)),
  review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending','verified')),
  evidence_reference TEXT,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_legacy_license_review_member
  ON legacy_license_import_reviews(member_id,review_status);

-- Reports must not count a generated pack row as another license payment.
CREATE VIEW IF NOT EXISTS reportable_finstrategia_licenses AS
SELECT fl.* FROM finstrategia_licenses fl
WHERE NOT EXISTS(SELECT 1 FROM legacy_license_import_reviews r
  WHERE r.license_id=fl.id AND r.review_status='pending')
AND NOT EXISTS(SELECT 1 FROM hidden_member_transactions h
  WHERE h.source_type='license' AND h.source_id=fl.id);

CREATE TABLE IF NOT EXISTS historical_license_payment_evidence (
  license_id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64),
  source_payment_id TEXT NOT NULL,
  paid_at TEXT NOT NULL CHECK(datetime(paid_at) IS NOT NULL),
  amount_usd REAL NOT NULL CHECK(amount_usd>0),
  expires_at TEXT NOT NULL CHECK(datetime(expires_at)>datetime(paid_at)),
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source_sha256,source_payment_id)
);

-- Old INSERT OR IGNORE package-to-license imports must fail rather than
-- manufacture another annual payment. Only evidenced import rows are accepted.
CREATE TRIGGER IF NOT EXISTS historical_license_import_requires_payment
BEFORE INSERT ON finstrategia_licenses
WHEN NEW.payment_method='import' AND NOT EXISTS (
  SELECT 1 FROM historical_license_payment_evidence e
  WHERE e.license_id=NEW.id AND e.member_id=NEW.member_id
    AND e.amount_usd=NEW.price_usd
    AND datetime(e.paid_at)=datetime(NEW.created_at)
    AND datetime(e.expires_at)=datetime(NEW.expires_at)
)
BEGIN SELECT RAISE(ABORT,'Historical license import requires verified payment evidence'); END;

CREATE TABLE IF NOT EXISTS historical_bv_baselines (
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  left_bv REAL NOT NULL DEFAULT 0 CHECK(left_bv>=0),
  right_bv REAL NOT NULL DEFAULT 0 CHECK(right_bv>=0),
  evidence_reference TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A replay of an old all-member reset cannot erase a documented restored baseline.
CREATE TRIGGER IF NOT EXISTS historical_bv_baseline_preserved
BEFORE UPDATE OF left_bv_total,right_bv_total ON members
WHEN EXISTS(SELECT 1 FROM historical_bv_baselines b WHERE b.member_id=OLD.id
  AND (NEW.left_bv_total<b.left_bv OR NEW.right_bv_total<b.right_bv))
BEGIN SELECT RAISE(ABORT,'Historical BV baseline requires evidence review before reduction'); END;
