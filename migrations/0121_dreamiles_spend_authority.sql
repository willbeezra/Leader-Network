-- Preparation only. Does NOT enable authority, reset balances or send anything.
-- Requires 0120. Production activation needs the bilateral release checklist.
CREATE TABLE dreamiles_authority_control (
  id INTEGER PRIMARY KEY CHECK (id=1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  period_id TEXT REFERENCES dreamiles_cutovers(period_id),
  peer_ready_reference TEXT,
  security_ready_reference TEXT,
  CHECK(enabled=0 OR (period_id IS NOT NULL AND length(peer_ready_reference)>=8 AND length(security_ready_reference)>=8))
);
INSERT INTO dreamiles_authority_control(id,enabled) VALUES(1,0);
CREATE VIEW dreamiles_authority_runtime AS
 SELECT c.period_id,c.cutover_at FROM dreamiles_control c JOIN dreamiles_authority_control a ON a.id=c.id
 WHERE c.id=1 AND c.phase='reset_complete' AND a.enabled=1 AND a.period_id=c.period_id;

CREATE TABLE dreamiles_spend_authorizations (
  id TEXT PRIMARY KEY,
  period_id TEXT NOT NULL REFERENCES dreamiles_cutovers(period_id),
  source TEXT NOT NULL CHECK(source IN ('leader','luxia')),
  member_id TEXT NOT NULL REFERENCES members(id),
  idempotency_key TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(typeof(amount)='integer' AND amount>0 AND amount<=9007199254740991),
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('authorized','confirmed','cancelled','expired','rejected')),
  refunded_amount INTEGER NOT NULL DEFAULT 0 CHECK(refunded_amount>=0 AND refunded_amount<=amount),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL DEFAULT (unixepoch()+300),
  confirmed_at INTEGER,
  cancelled_at INTEGER,
  UNIQUE(period_id,source,idempotency_key),
  UNIQUE(period_id,source,source_event_id)
);
CREATE INDEX idx_dm_spend_holds ON dreamiles_spend_authorizations(member_id,period_id,status,expires_at);

CREATE TABLE dreamiles_authority_postings (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  period_id TEXT NOT NULL REFERENCES dreamiles_cutovers(period_id),
  source TEXT NOT NULL CHECK(source IN ('leader','luxia')),
  member_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK(kind IN ('credit','spend','refund')),
  authorization_id TEXT REFERENCES dreamiles_spend_authorizations(id),
  idempotency_key TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  delta INTEGER NOT NULL CHECK(typeof(delta)='integer' AND delta!=0 AND abs(delta)<=9007199254740991),
  description TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0 CHECK(applied IN (0,1)),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  CHECK((kind='credit' AND authorization_id IS NULL AND delta>0) OR
        (kind='spend' AND authorization_id IS NOT NULL AND delta<0) OR
        (kind='refund' AND authorization_id IS NOT NULL AND delta>0)),
  UNIQUE(period_id,source,kind,idempotency_key),
  UNIQUE(period_id,source,kind,source_event_id)
);
CREATE UNIQUE INDEX idx_dm_one_capture ON dreamiles_authority_postings(authorization_id) WHERE kind='spend';

-- Expired holds stop reducing available balance immediately; no cron needed.
CREATE VIEW dreamiles_authority_balances AS
 SELECT w.member_id,c.period_id,w.dreamiles AS ledger_balance,
   w.dreamiles-COALESCE((SELECT SUM(a.amount) FROM dreamiles_spend_authorizations a
     WHERE a.member_id=w.member_id AND a.period_id=c.period_id AND a.status='authorized'
       AND a.expires_at>unixepoch()),0) AS available_balance
 FROM dreamiles_wallet w JOIN dreamiles_control c ON c.id=1;

CREATE TRIGGER dreamiles_authorization_validate BEFORE INSERT ON dreamiles_spend_authorizations
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM dreamiles_authority_runtime WHERE period_id=NEW.period_id)
   THEN RAISE(ABORT,'DREAMILES_AUTHORITY_DISABLED') END;
 SELECT CASE WHEN NEW.created_at!=unixepoch() OR NEW.expires_at!=unixepoch()+300
   OR NEW.status NOT IN ('authorized','rejected') OR NEW.refunded_amount!=0
   OR NEW.confirmed_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL
   THEN RAISE(ABORT,'INVALID_AUTHORIZATION') END;
 SELECT CASE WHEN julianday(NEW.occurred_at) IS NULL OR julianday(NEW.occurred_at)<
   (SELECT julianday(cutover_at) FROM dreamiles_authority_runtime WHERE period_id=NEW.period_id)
   OR julianday(NEW.occurred_at)>julianday('now','+30 seconds')
   THEN RAISE(ABORT,'STALE_EVENT') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM dreamiles_authority_balances WHERE member_id=NEW.member_id)
   THEN RAISE(ABORT,'WALLET_NOT_FOUND') END;
 SELECT CASE WHEN (NEW.status='authorized')!=(NEW.amount <=
   (SELECT available_balance FROM dreamiles_authority_balances WHERE member_id=NEW.member_id))
   THEN RAISE(ABORT,'INVALID_AUTHORIZATION') END;
END;

CREATE TRIGGER dreamiles_authorization_immutable BEFORE UPDATE ON dreamiles_spend_authorizations
WHEN NEW.id!=OLD.id OR NEW.period_id!=OLD.period_id OR NEW.source!=OLD.source OR NEW.member_id!=OLD.member_id
 OR NEW.idempotency_key!=OLD.idempotency_key OR NEW.source_event_id!=OLD.source_event_id
 OR NEW.occurred_at!=OLD.occurred_at OR NEW.payload_hash!=OLD.payload_hash OR NEW.amount!=OLD.amount
 OR NEW.description!=OLD.description OR NEW.created_at!=OLD.created_at OR NEW.expires_at!=OLD.expires_at
 OR NOT (
   (OLD.status='authorized' AND NEW.status IN ('cancelled','expired') AND NEW.refunded_amount=0
    AND NEW.confirmed_at IS NULL AND NEW.cancelled_at=unixepoch()
    AND ((NEW.status='expired')=(OLD.expires_at<=unixepoch()))) OR
   (OLD.status='authorized' AND NEW.status='confirmed' AND NEW.confirmed_at=unixepoch()
    AND NEW.refunded_amount=0 AND NEW.cancelled_at IS NULL
    AND EXISTS(SELECT 1 FROM dreamiles_authority_postings p WHERE p.authorization_id=OLD.id
      AND p.kind='spend' AND p.applied=0 AND p.delta=-OLD.amount)) OR
   (OLD.status='confirmed' AND NEW.status='confirmed' AND NEW.confirmed_at=OLD.confirmed_at
    AND NEW.cancelled_at IS OLD.cancelled_at AND EXISTS(SELECT 1 FROM dreamiles_authority_postings p
      WHERE p.authorization_id=OLD.id AND p.kind='refund' AND p.applied=0
      AND NEW.refunded_amount=OLD.refunded_amount+p.delta))
 )
BEGIN SELECT RAISE(ABORT,'INVALID_AUTHORIZATION_TRANSITION'); END;
CREATE TRIGGER dreamiles_authorization_no_delete BEFORE DELETE ON dreamiles_spend_authorizations
BEGIN SELECT RAISE(ABORT,'Authorization history is immutable'); END;

CREATE TRIGGER dreamiles_posting_validate BEFORE INSERT ON dreamiles_authority_postings
BEGIN
 SELECT CASE WHEN NEW.applied!=0 OR NOT EXISTS(SELECT 1 FROM dreamiles_authority_runtime WHERE period_id=NEW.period_id)
   THEN RAISE(ABORT,'DREAMILES_AUTHORITY_DISABLED') END;
 SELECT CASE WHEN julianday(NEW.occurred_at) IS NULL OR julianday(NEW.occurred_at)<
   (SELECT julianday(cutover_at) FROM dreamiles_authority_runtime WHERE period_id=NEW.period_id)
   OR julianday(NEW.occurred_at)>julianday('now','+30 seconds')
   THEN RAISE(ABORT,'STALE_EVENT') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM dreamiles_wallet WHERE member_id=NEW.member_id)
   THEN RAISE(ABORT,'WALLET_NOT_FOUND') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM dreamiles_wallet WHERE member_id=NEW.member_id AND
   (dreamiles+NEW.delta<0 OR dreamiles+NEW.delta>9007199254740991 OR
    (NEW.kind='credit' AND total_earned+NEW.delta>9007199254740991)))
   THEN RAISE(ABORT,'INVALID_BALANCE') END;
 SELECT CASE WHEN NEW.kind='spend' AND NOT EXISTS(
   SELECT 1 FROM dreamiles_spend_authorizations a WHERE a.id=NEW.authorization_id
    AND a.period_id=NEW.period_id AND a.source=NEW.source AND a.member_id=NEW.member_id
    AND a.status='authorized' AND a.expires_at>unixepoch() AND a.amount=-NEW.delta
 ) THEN RAISE(ABORT,'AUTHORIZATION_NOT_CAPTURABLE') END;
 SELECT CASE WHEN NEW.kind='refund' AND NOT EXISTS(
   SELECT 1 FROM dreamiles_spend_authorizations a WHERE a.id=NEW.authorization_id
    AND a.period_id=NEW.period_id AND a.source=NEW.source AND a.member_id=NEW.member_id
    AND a.status='confirmed' AND NEW.delta<=a.amount-a.refunded_amount
 ) THEN RAISE(ABORT,'REFUND_NOT_ALLOWED') END;
END;

-- Existing freeze guards remain closed to ALL legacy mutation paths. Only a
-- validated, not-yet-applied authority posting can change the stored mirror.
DROP TRIGGER dreamiles_freeze_journal;
CREATE TRIGGER dreamiles_freeze_journal BEFORE INSERT ON dreamiles_transactions
WHEN (SELECT phase FROM dreamiles_control WHERE id=1)!='legacy' AND NOT (
  ((SELECT phase FROM dreamiles_control WHERE id=1)='resetting'
   AND NEW.type='cutover_reset' AND NEW.status='completed' AND NEW.usd_amount=0
   AND EXISTS(SELECT 1 FROM dreamiles_cutover_wallets s
     WHERE s.period_id=(SELECT period_id FROM dreamiles_control WHERE id=1)
      AND s.member_id=NEW.member_id AND s.reset_transaction_id=NEW.id AND NEW.dreamiles=-s.balance_before))
  OR (NEW.status='completed' AND NEW.usd_amount=0 AND EXISTS(
    SELECT 1 FROM dreamiles_authority_postings p JOIN dreamiles_authority_runtime r ON r.period_id=p.period_id
    WHERE p.id=NEW.id AND p.member_id=NEW.member_id AND p.applied=0
      AND NEW.type='authority_'||p.kind AND NEW.dreamiles=p.delta
      AND NEW.idempotency_key='authority:'||p.id))
)
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;

DROP TRIGGER dreamiles_freeze_balance;
CREATE TRIGGER dreamiles_freeze_balance BEFORE UPDATE ON dreamiles_wallet
WHEN (SELECT phase FROM dreamiles_control WHERE id=1)!='legacy' AND NOT (
  (NEW.id=OLD.id AND NEW.member_id=OLD.member_id AND NEW.created_at=OLD.created_at) AND (
    ((SELECT phase FROM dreamiles_control WHERE id=1)='resetting' AND NEW.dreamiles=0
     AND NEW.total_earned=OLD.total_earned AND NEW.total_converted=OLD.total_converted
     AND NEW.total_expired=OLD.total_expired AND EXISTS(
       SELECT 1 FROM dreamiles_cutover_wallets s JOIN dreamiles_transactions t ON t.id=s.reset_transaction_id
       WHERE s.period_id=(SELECT period_id FROM dreamiles_control WHERE id=1) AND s.member_id=OLD.member_id
        AND s.balance_before=OLD.dreamiles AND t.type='cutover_reset' AND t.dreamiles=-s.balance_before))
    OR EXISTS(SELECT 1 FROM dreamiles_authority_postings p
      JOIN dreamiles_authority_runtime r ON r.period_id=p.period_id
      JOIN dreamiles_transactions t ON t.id=p.id
      WHERE p.member_id=OLD.member_id AND p.applied=0
        AND NEW.dreamiles=OLD.dreamiles+p.delta
        AND NEW.total_earned=OLD.total_earned+CASE WHEN p.kind='credit' THEN p.delta ELSE 0 END
        AND NEW.total_converted=OLD.total_converted+CASE WHEN p.kind IN ('spend','refund') THEN -p.delta ELSE 0 END
        AND NEW.total_expired=OLD.total_expired)
  )
)
BEGIN SELECT RAISE(ABORT,'DREAMILES_MAINTENANCE'); END;

CREATE TRIGGER dreamiles_posting_apply AFTER INSERT ON dreamiles_authority_postings
BEGIN
 INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles,usd_amount,description,status,idempotency_key)
 VALUES(NEW.id,NEW.member_id,'authority_'||NEW.kind,NEW.delta,0,NEW.description,'completed','authority:'||NEW.id);
 UPDATE dreamiles_wallet SET dreamiles=dreamiles+NEW.delta,
   total_earned=total_earned+CASE WHEN NEW.kind='credit' THEN NEW.delta ELSE 0 END,
   total_converted=total_converted+CASE WHEN NEW.kind IN ('spend','refund') THEN -NEW.delta ELSE 0 END,
   updated_at=datetime('now') WHERE member_id=NEW.member_id;
 UPDATE dreamiles_spend_authorizations SET status='confirmed',confirmed_at=unixepoch()
   WHERE id=NEW.authorization_id AND NEW.kind='spend';
 UPDATE dreamiles_spend_authorizations SET refunded_amount=refunded_amount+NEW.delta
   WHERE id=NEW.authorization_id AND NEW.kind='refund';
 UPDATE dreamiles_authority_postings SET applied=1 WHERE id=NEW.id;
END;
CREATE TRIGGER dreamiles_posting_immutable BEFORE UPDATE ON dreamiles_authority_postings
WHEN NOT (OLD.applied=0 AND NEW.applied=1 AND NEW.sequence=OLD.sequence AND NEW.id=OLD.id
 AND NEW.period_id=OLD.period_id AND NEW.source=OLD.source AND NEW.member_id=OLD.member_id
 AND NEW.kind=OLD.kind AND NEW.authorization_id IS OLD.authorization_id
 AND NEW.idempotency_key=OLD.idempotency_key AND NEW.source_event_id=OLD.source_event_id
 AND NEW.occurred_at=OLD.occurred_at AND NEW.payload_hash=OLD.payload_hash AND NEW.delta=OLD.delta
 AND NEW.description=OLD.description AND NEW.created_at=OLD.created_at)
BEGIN SELECT RAISE(ABORT,'Posting history is immutable'); END;
CREATE TRIGGER dreamiles_posting_no_delete BEFORE DELETE ON dreamiles_authority_postings
BEGIN SELECT RAISE(ABORT,'Posting history is immutable'); END;
