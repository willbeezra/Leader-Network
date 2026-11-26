-- Forward-only Luxia delivery ledger. No historic movement is queued or replayed.
CREATE TABLE IF NOT EXISTS luxia_sync_outbox (
  id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES dreamiles_transactions(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  email TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  action TEXT NOT NULL CHECK (action IN ('credit','debit','expiry')),
  dreamiles INTEGER NOT NULL CHECK (dreamiles > 0),
  description TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','confirmed','retry','needs_review')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
  locked_until TEXT,
  last_http_status INTEGER,
  last_error_code TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  confirmed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_luxia_outbox_due ON luxia_sync_outbox(status, next_attempt_at);
-- Delivery is deliberately off until both platforms validate the contract and
-- the production outbox is reviewed. New movements remain safely queued.
INSERT OR IGNORE INTO system_config (key,value,updated_at)
VALUES ('luxia_sync_delivery_enabled','0',datetime('now'));

-- Enqueue in the same D1 transaction as the source ledger insert, including paths
-- not using the shared TypeScript helper. Webhooks from Luxia use lx_ ids and MUST
-- never be sent back. The exact historical LeadX outbound key is preserved.
CREATE TRIGGER IF NOT EXISTS dreamiles_enqueue_luxia AFTER INSERT ON dreamiles_transactions
WHEN NEW.id NOT LIKE 'lx_%' AND NEW.dreamiles != 0
 AND NEW.type IN ('credit','conversion','withdrawal','expiry')
BEGIN
  INSERT INTO luxia_sync_outbox
    (id,transaction_id,member_id,email,idempotency_key,action,dreamiles,description,status)
  SELECT lower(hex(randomblob(16))), NEW.id, NEW.member_id, LOWER(TRIM(m.email)),
    CASE WHEN NEW.idempotency_key LIKE 'leadx_%' THEN 'luxia_' || NEW.idempotency_key
         ELSE COALESCE(NULLIF(NEW.idempotency_key,''), 'ln_tx_' || NEW.id) END,
    CASE WHEN NEW.type='credit' THEN 'credit'
         WHEN NEW.type='expiry' THEN 'expiry' ELSE 'debit' END,
    ABS(NEW.dreamiles), NEW.description,
    CASE WHEN NEW.dreamiles=CAST(NEW.dreamiles AS INTEGER) AND NEW.dreamiles!=0 AND LENGTH(TRIM(m.email))>3
         THEN 'pending' ELSE 'needs_review' END
  FROM members m WHERE m.id=NEW.member_id;
END;

-- A negative balance is never silently allowed (also protects concurrent debits).
CREATE TRIGGER IF NOT EXISTS dreamiles_no_negative_balance BEFORE UPDATE OF dreamiles ON dreamiles_wallet
WHEN NEW.dreamiles < 0
BEGIN
  SELECT RAISE(ABORT, 'Insufficient Dreamiles balance');
END;
