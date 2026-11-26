-- Forward-only idempotency claim for monthly Leadership. Never rewrites earlier awards.
-- A claim with no matching commission indicates an interrupted run and needs review,
-- not an automatic retry that might double-credit a wallet.
CREATE TABLE IF NOT EXISTS leadership_monthly_awards (
  member_id TEXT NOT NULL REFERENCES members(id),
  period TEXT NOT NULL,
  rank_name TEXT NOT NULL,
  commission_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (member_id, period)
);
