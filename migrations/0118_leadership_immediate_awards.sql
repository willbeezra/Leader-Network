-- Forward-only register for an immediate Leadership award or same-month top-up.
-- Claim BEFORE financial writes. An interrupted claim must be examined, never
-- automatically retried, because the commission/wallet/schedule may be partial.
-- No member balance or historical award is changed by this migration.
CREATE TABLE IF NOT EXISTS leadership_immediate_awards (
  member_id TEXT NOT NULL REFERENCES members(id),
  period TEXT NOT NULL,
  rank_name TEXT NOT NULL,
  commission_id TEXT UNIQUE REFERENCES commissions(id),
  target_amount REAL NOT NULL DEFAULT 0 CHECK (target_amount >= 0),
  delta_amount REAL NOT NULL DEFAULT 0 CHECK (delta_amount >= 0),
  status TEXT NOT NULL DEFAULT 'processing'
    CHECK (status IN ('processing', 'completed', 'needs_review')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (member_id, period, rank_name)
);
CREATE INDEX IF NOT EXISTS idx_leadership_immediate_period_status
  ON leadership_immediate_awards(period, status);
