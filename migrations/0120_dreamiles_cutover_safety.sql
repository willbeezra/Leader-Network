-- PREPARATION ONLY: additive schema, no pause, reset, replay or activation.
-- Apply this migration alone only after the coordinated release is approved.
CREATE TABLE IF NOT EXISTS dreamiles_control (
  id INTEGER PRIMARY KEY CHECK (id=1),
  phase TEXT NOT NULL DEFAULT 'legacy' CHECK (phase IN ('legacy','paused','resetting','reset_complete')),
  period_id TEXT,
  cutover_at TEXT,
  paused_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (phase IN ('legacy','paused') OR (period_id IS NOT NULL AND cutover_at IS NOT NULL))
);
INSERT OR IGNORE INTO dreamiles_control(id,phase) VALUES (1,'legacy');

CREATE TABLE IF NOT EXISTS dreamiles_cutovers (
  period_id TEXT PRIMARY KEY,
  cutover_at TEXT NOT NULL,
  operator_reference TEXT NOT NULL,
  backup_reference TEXT NOT NULL,
  luxia_confirmation TEXT NOT NULL,
  preview_digest TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS dreamiles_cutover_wallets (
  period_id TEXT NOT NULL REFERENCES dreamiles_cutovers(period_id),
  member_id TEXT NOT NULL REFERENCES members(id),
  balance_before INTEGER NOT NULL,
  total_earned_before INTEGER NOT NULL,
  total_converted_before INTEGER NOT NULL,
  total_expired_before INTEGER NOT NULL,
  reset_transaction_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (period_id,member_id)
);

-- Receipt and journal are committed in the same batch as the wallet mutation.
CREATE TABLE IF NOT EXISTS dreamiles_inbound_receipts (
  event_key TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE,
  member_id TEXT NOT NULL REFERENCES members(id),
  applied_amount INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Preserve the old queue's status, attempts and acknowledgement evidence.
-- Retired entries can never be delivered by the revised processor.
ALTER TABLE luxia_sync_outbox ADD COLUMN retired_at TEXT;
ALTER TABLE luxia_sync_outbox ADD COLUMN retired_period_id TEXT;

-- Control cannot be removed or reset to 'legacy' to revive historical balances.
CREATE TRIGGER dreamiles_control_no_delete BEFORE DELETE ON dreamiles_control
BEGIN SELECT RAISE(ABORT,'Dreamiles control cannot be deleted'); END;
CREATE TRIGGER dreamiles_control_transition BEFORE UPDATE ON dreamiles_control
WHEN NOT (
  (OLD.phase='legacy' AND NEW.phase='paused') OR
  (OLD.phase='paused' AND NEW.phase='resetting') OR
  (OLD.phase='resetting' AND NEW.phase='reset_complete') OR
  (OLD.phase=NEW.phase AND NEW.period_id IS OLD.period_id AND NEW.cutover_at IS OLD.cutover_at)
)
BEGIN SELECT RAISE(ABORT,'Invalid Dreamiles phase transition'); END;

-- Database-level barriers protect every legacy write path, not just HTTP APIs.
CREATE TRIGGER dreamiles_freeze_balance BEFORE UPDATE ON dreamiles_wallet
WHEN (SELECT phase FROM dreamiles_control WHERE id=1) != 'legacy'
 AND NOT (
   (SELECT phase FROM dreamiles_control WHERE id=1)='resetting'
   AND NEW.dreamiles=0
   AND NEW.total_earned=OLD.total_earned
   AND NEW.total_converted=OLD.total_converted
   AND NEW.total_expired=OLD.total_expired
   AND NEW.member_id=OLD.member_id AND NEW.id=OLD.id
   AND EXISTS (SELECT 1 FROM dreamiles_cutover_wallets s
     JOIN dreamiles_transactions t ON t.id=s.reset_transaction_id
     WHERE s.period_id=(SELECT period_id FROM dreamiles_control WHERE id=1)
       AND s.member_id=OLD.member_id AND s.balance_before=OLD.dreamiles
       AND t.type='cutover_reset' AND t.dreamiles=-s.balance_before)
 )
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;
CREATE TRIGGER dreamiles_freeze_new_wallet BEFORE INSERT ON dreamiles_wallet
WHEN (SELECT phase FROM dreamiles_control WHERE id=1) != 'legacy'
 AND (NEW.dreamiles!=0 OR NEW.total_earned!=0 OR NEW.total_converted!=0 OR NEW.total_expired!=0)
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;
CREATE TRIGGER dreamiles_freeze_delete_wallet BEFORE DELETE ON dreamiles_wallet
WHEN (SELECT phase FROM dreamiles_control WHERE id=1) != 'legacy'
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;
CREATE TRIGGER dreamiles_freeze_journal BEFORE INSERT ON dreamiles_transactions
WHEN (SELECT phase FROM dreamiles_control WHERE id=1) != 'legacy'
 AND NOT (
   (SELECT phase FROM dreamiles_control WHERE id=1)='resetting'
   AND NEW.type='cutover_reset' AND NEW.status='completed' AND NEW.usd_amount=0
   AND EXISTS (SELECT 1 FROM dreamiles_cutover_wallets s
     WHERE s.period_id=(SELECT period_id FROM dreamiles_control WHERE id=1)
       AND s.member_id=NEW.member_id AND s.reset_transaction_id=NEW.id
       AND NEW.dreamiles=-s.balance_before)
 )
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;
CREATE TRIGGER dreamiles_freeze_journal_update BEFORE UPDATE ON dreamiles_transactions
WHEN (SELECT phase FROM dreamiles_control WHERE id=1) != 'legacy'
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;
CREATE TRIGGER dreamiles_freeze_journal_delete BEFORE DELETE ON dreamiles_transactions
WHEN (SELECT phase FROM dreamiles_control WHERE id=1) != 'legacy'
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;

CREATE TRIGGER dreamiles_outbox_no_reclaim BEFORE UPDATE OF status ON luxia_sync_outbox
WHEN NEW.status='processing' AND (
 NEW.retired_at IS NOT NULL OR (SELECT phase FROM dreamiles_control WHERE id=1)!='legacy'
)
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;
CREATE TRIGGER dreamiles_outbox_no_unretire BEFORE UPDATE ON luxia_sync_outbox
WHEN OLD.retired_at IS NOT NULL AND (
 NEW.retired_at IS NOT OLD.retired_at OR NEW.retired_period_id IS NOT OLD.retired_period_id
)
BEGIN SELECT RAISE(ABORT,'Retired Dreamiles delivery is immutable'); END;

-- A cutover request is the last statement of an atomic D1 batch. Abort the
-- entire batch if its preconditions were invalidated since the preview.
CREATE TRIGGER dreamiles_cutover_precondition BEFORE INSERT ON dreamiles_cutovers
BEGIN
 SELECT CASE WHEN (SELECT phase FROM dreamiles_control WHERE id=1)!='paused'
   THEN RAISE(ABORT,'Dreamiles must be paused before cutover') END;
 SELECT CASE WHEN EXISTS (SELECT 1 FROM luxia_sync_outbox WHERE status='processing')
   THEN RAISE(ABORT,'Outstanding delivery must be reconciled before cutover') END;
 SELECT CASE WHEN EXISTS (
   SELECT 1 FROM dreamiles_wallet w LEFT JOIN
     (SELECT member_id,SUM(dreamiles) AS amount FROM dreamiles_transactions
       WHERE status='completed' GROUP BY member_id) t ON t.member_id=w.member_id
     WHERE w.dreamiles != COALESCE(t.amount,0) OR w.dreamiles<0
 ) THEN RAISE(ABORT,'Dreamiles wallet and ledger mismatch') END;
END;

CREATE TRIGGER dreamiles_cutover_apply AFTER INSERT ON dreamiles_cutovers
BEGIN
 UPDATE dreamiles_control SET phase='resetting',period_id=NEW.period_id,
   cutover_at=NEW.cutover_at,updated_at=datetime('now') WHERE id=1;
 INSERT INTO dreamiles_cutover_wallets
   (period_id,member_id,balance_before,total_earned_before,total_converted_before,total_expired_before,reset_transaction_id)
 SELECT NEW.period_id,member_id,dreamiles,total_earned,total_converted,total_expired,
   'dm_reset_' || NEW.period_id || '_' || member_id FROM dreamiles_wallet;
 INSERT INTO dreamiles_transactions
   (id,member_id,type,dreamiles,usd_amount,description,status,idempotency_key)
 SELECT reset_transaction_id,member_id,'cutover_reset',-balance_before,0,
   'Remise à zéro coordonnée Dreamiles : ' || NEW.period_id,'completed',reset_transaction_id
 FROM dreamiles_cutover_wallets WHERE period_id=NEW.period_id;
 UPDATE dreamiles_wallet SET dreamiles=0,updated_at=datetime('now');
 UPDATE luxia_sync_outbox SET retired_at=datetime('now'),retired_period_id=NEW.period_id
   WHERE retired_at IS NULL;
 UPDATE system_config SET value='0',updated_at=datetime('now') WHERE key='luxia_sync_delivery_enabled';
 UPDATE dreamiles_control SET phase='reset_complete',updated_at=datetime('now') WHERE id=1;
END;

CREATE TRIGGER dreamiles_cutovers_immutable_update BEFORE UPDATE ON dreamiles_cutovers
BEGIN SELECT RAISE(ABORT,'Dreamiles cutover is immutable'); END;
CREATE TRIGGER dreamiles_cutovers_immutable_delete BEFORE DELETE ON dreamiles_cutovers
BEGIN SELECT RAISE(ABORT,'Dreamiles cutover is immutable'); END;
CREATE TRIGGER dreamiles_cutover_wallets_immutable_update BEFORE UPDATE ON dreamiles_cutover_wallets
BEGIN SELECT RAISE(ABORT,'Dreamiles snapshot is immutable'); END;
CREATE TRIGGER dreamiles_cutover_wallets_immutable_delete BEFORE DELETE ON dreamiles_cutover_wallets
BEGIN SELECT RAISE(ABORT,'Dreamiles snapshot is immutable'); END;
