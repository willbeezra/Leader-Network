-- Display-only historical transaction corrections.
-- These tables never mutate Wallet balances, commissions, licences, packages or BV.
CREATE TABLE IF NOT EXISTS legacy_member_transactions (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  tx_type TEXT NOT NULL,
  amount REAL NOT NULL,
  description TEXT NOT NULL,
  package_name TEXT,
  product_type TEXT,
  payment_method TEXT,
  status TEXT NOT NULL DEFAULT 'validated',
  created_at TEXT NOT NULL,
  correction_reason TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_legacy_member_transactions_member_date
  ON legacy_member_transactions(member_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hidden_member_transactions (
  source_type TEXT NOT NULL CHECK(source_type IN ('license','package')),
  source_id TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  hidden_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (source_type, source_id)
);

CREATE INDEX IF NOT EXISTS idx_hidden_member_transactions_member
  ON hidden_member_transactions(member_id, source_type);
