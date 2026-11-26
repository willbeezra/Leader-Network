-- Luxia account linking and dual-cohort DreamMiles spending.
-- Additive preparation only: all feature flags start disabled, no historical
-- balance, reward, transaction, commission, rank or Luxia outbox row is changed.

CREATE TABLE luxia_dreamiles_control (
  id INTEGER PRIMARY KEY CHECK(id=1),
  linking_enabled INTEGER NOT NULL DEFAULT 0 CHECK(linking_enabled IN (0,1)),
  balance_read_enabled INTEGER NOT NULL DEFAULT 0 CHECK(balance_read_enabled IN (0,1)),
  spending_enabled INTEGER NOT NULL DEFAULT 0 CHECK(spending_enabled IN (0,1)),
  activated_at TEXT,
  activated_by TEXT,
  CHECK(spending_enabled=0 OR balance_read_enabled=1)
);
INSERT INTO luxia_dreamiles_control(id) VALUES(1);

CREATE TABLE luxia_account_links (
  id TEXT PRIMARY KEY,
  luxia_user_id TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  luxia_email TEXT NOT NULL,
  leader_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked','manual_review')),
  linked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at TEXT,
  last_seen_at TEXT,
  CHECK(luxia_email=lower(trim(luxia_email))),
  CHECK(leader_email=lower(trim(leader_email))),
  CHECK((status='active' AND revoked_at IS NULL) OR status!='active')
);
CREATE INDEX idx_luxia_links_member_status ON luxia_account_links(member_id,status);
CREATE UNIQUE INDEX idx_luxia_one_active_user ON luxia_account_links(luxia_user_id) WHERE status='active';
CREATE UNIQUE INDEX idx_luxia_one_active_member ON luxia_account_links(member_id) WHERE status='active';

CREATE TABLE luxia_link_challenges (
  id TEXT PRIMARY KEY,
  luxia_user_id TEXT NOT NULL,
  luxia_email TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  leader_email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','expired','locked','superseded')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  confirmed_at TEXT,
  CHECK(luxia_email=lower(trim(luxia_email))),
  CHECK(leader_email=lower(trim(leader_email))),
  CHECK(julianday(expires_at)>julianday(created_at))
);
CREATE INDEX idx_luxia_challenges_user_status ON luxia_link_challenges(luxia_user_id,status,created_at DESC);
CREATE UNIQUE INDEX idx_luxia_one_pending_challenge ON luxia_link_challenges(luxia_user_id) WHERE status='pending';

CREATE TRIGGER luxia_link_identity_immutable BEFORE UPDATE ON luxia_account_links
WHEN NEW.id!=OLD.id OR NEW.luxia_user_id!=OLD.luxia_user_id OR NEW.member_id!=OLD.member_id
 OR NEW.luxia_email!=OLD.luxia_email OR NEW.leader_email!=OLD.leader_email OR NEW.linked_at!=OLD.linked_at
 OR NOT (OLD.status='active' AND NEW.status='revoked' AND NEW.revoked_at IS NOT NULL
   OR OLD.status=NEW.status AND NEW.revoked_at IS OLD.revoked_at)
BEGIN SELECT RAISE(ABORT,'Luxia account link identity is immutable'); END;
CREATE TRIGGER luxia_link_no_delete BEFORE DELETE ON luxia_account_links
BEGIN SELECT RAISE(ABORT,'Luxia account link history is immutable'); END;

CREATE TRIGGER luxia_challenge_immutable BEFORE UPDATE ON luxia_link_challenges
WHEN NEW.id!=OLD.id OR NEW.luxia_user_id!=OLD.luxia_user_id OR NEW.luxia_email!=OLD.luxia_email
 OR NEW.member_id!=OLD.member_id OR NEW.leader_email!=OLD.leader_email OR NEW.code_hash!=OLD.code_hash
 OR NEW.expires_at!=OLD.expires_at OR NEW.created_at!=OLD.created_at OR NOT (
   (OLD.status='pending' AND NEW.status IN ('pending','confirmed','expired','locked','superseded')) OR
   (OLD.status=NEW.status AND OLD.status!='pending'))
BEGIN SELECT RAISE(ABORT,'Luxia link challenge is immutable'); END;
CREATE TRIGGER luxia_challenge_no_delete BEFORE DELETE ON luxia_link_challenges
BEGIN SELECT RAISE(ABORT,'Luxia link challenge history is immutable'); END;

CREATE TABLE luxia_dreamiles_authorizations (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  link_id TEXT NOT NULL REFERENCES luxia_account_links(id),
  program TEXT NOT NULL CHECK(program IN ('legacy','decimal')),
  idempotency_key TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>0 AND amount_minor<=9007199254740991),
  description TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('authorized','confirmed','cancelled','expired','rejected')),
  refunded_minor INTEGER NOT NULL DEFAULT 0 CHECK(refunded_minor>=0 AND refunded_minor<=amount_minor),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL DEFAULT (unixepoch()+300),
  confirmed_at INTEGER,
  cancelled_at INTEGER,
  UNIQUE(link_id,idempotency_key),
  UNIQUE(link_id,source_event_id)
);
CREATE INDEX idx_luxia_dm_holds ON luxia_dreamiles_authorizations(member_id,program,status,expires_at);

CREATE TABLE luxia_dreamiles_postings (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  authorization_id TEXT NOT NULL REFERENCES luxia_dreamiles_authorizations(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  link_id TEXT NOT NULL REFERENCES luxia_account_links(id),
  program TEXT NOT NULL CHECK(program IN ('legacy','decimal')),
  kind TEXT NOT NULL CHECK(kind IN ('spend','refund')),
  idempotency_key TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>0),
  description TEXT NOT NULL,
  applied INTEGER NOT NULL DEFAULT 0 CHECK(applied IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(link_id,kind,idempotency_key),
  UNIQUE(link_id,kind,source_event_id)
);
CREATE UNIQUE INDEX idx_luxia_dm_one_capture ON luxia_dreamiles_postings(authorization_id) WHERE kind='spend';

CREATE TABLE luxia_dreamiles_decimal_spends (
  id TEXT PRIMARY KEY REFERENCES luxia_dreamiles_postings(id),
  authorization_id TEXT NOT NULL UNIQUE REFERENCES luxia_dreamiles_authorizations(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>0),
  spent_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE luxia_dreamiles_decimal_allocations (
  spend_id TEXT NOT NULL REFERENCES luxia_dreamiles_decimal_spends(id),
  reward_id TEXT NOT NULL REFERENCES dreamiles_acquisition_rewards(id),
  amount_minor INTEGER NOT NULL CHECK(typeof(amount_minor)='integer' AND amount_minor>0),
  refunded_minor INTEGER NOT NULL DEFAULT 0 CHECK(refunded_minor>=0 AND refunded_minor<=amount_minor),
  PRIMARY KEY(spend_id,reward_id)
);
CREATE INDEX idx_luxia_dm_alloc_reward ON luxia_dreamiles_decimal_allocations(reward_id);

DROP VIEW dreamiles_acquisition_available_wallets;
CREATE VIEW dreamiles_acquisition_available_wallets AS
 WITH allocated AS (
   SELECT reward_id,COALESCE(SUM(amount_minor),0) AS amount_minor
   FROM dreamiles_acquisition_spend_allocations GROUP BY reward_id
 ), luxia_allocated AS (
   SELECT reward_id,COALESCE(SUM(amount_minor-refunded_minor),0) AS amount_minor
   FROM luxia_dreamiles_decimal_allocations GROUP BY reward_id
 ), reward_state AS (
   SELECT r.member_id,r.amount_minor,t.expires_at,
     MAX(r.amount_minor-COALESCE(a.amount_minor,0)-COALESCE(l.amount_minor,0),0) AS remaining_minor,
     COALESCE(a.amount_minor,0)+COALESCE(l.amount_minor,0) AS spent_minor
   FROM dreamiles_acquisition_rewards r
   JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
   LEFT JOIN allocated a ON a.reward_id=r.id
   LEFT JOIN luxia_allocated l ON l.reward_id=r.id
 )
 SELECT member_id,
   COALESCE(SUM(CASE WHEN julianday(expires_at)>julianday('now') THEN remaining_minor ELSE 0 END),0) AS balance_minor,
   COALESCE(SUM(amount_minor),0) AS earned_minor,
   COALESCE(SUM(CASE WHEN julianday(expires_at)<=julianday('now') THEN remaining_minor ELSE 0 END),0) AS expired_minor,
   COALESCE(SUM(spent_minor),0) AS spent_minor
 FROM reward_state GROUP BY member_id;

CREATE VIEW luxia_dreamiles_member_balances AS
 SELECT m.id AS member_id,
   CASE WHEN n.member_id IS NULL THEN 'legacy' ELSE 'decimal' END AS program,
   CASE WHEN n.member_id IS NULL THEN COALESCE(w.dreamiles,0)*100 ELSE COALESCE(a.balance_minor,0) END AS ledger_minor,
   CASE WHEN n.member_id IS NULL THEN COALESCE(w.total_earned,0)*100 ELSE COALESCE(a.earned_minor,0) END AS earned_minor,
   CASE WHEN n.member_id IS NULL THEN COALESCE(w.total_expired,0)*100 ELSE COALESCE(a.expired_minor,0) END AS expired_minor,
   CASE WHEN n.member_id IS NULL THEN COALESCE(w.total_converted,0)*100 ELSE COALESCE(a.spent_minor,0) END AS spent_minor
 FROM members m
 LEFT JOIN dreamiles_new_members n ON n.member_id=m.id
 LEFT JOIN dreamiles_wallet w ON w.member_id=m.id
 LEFT JOIN dreamiles_acquisition_available_wallets a ON a.member_id=m.id;

CREATE VIEW luxia_dreamiles_available_balances AS
 SELECT b.*,
   b.ledger_minor-COALESCE((SELECT SUM(h.amount_minor) FROM luxia_dreamiles_authorizations h
     WHERE h.member_id=b.member_id AND h.status='authorized' AND h.expires_at>unixepoch()),0) AS available_minor
 FROM luxia_dreamiles_member_balances b;

CREATE TRIGGER luxia_dm_authorization_validate BEFORE INSERT ON luxia_dreamiles_authorizations
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM luxia_dreamiles_control WHERE id=1 AND spending_enabled=1)
   THEN RAISE(ABORT,'LUXIA_SPENDING_DISABLED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM luxia_account_links l WHERE l.id=NEW.link_id
   AND l.member_id=NEW.member_id AND l.status='active') THEN RAISE(ABORT,'LUXIA_LINK_REQUIRED') END;
 SELECT CASE WHEN NEW.created_at!=unixepoch() OR NEW.expires_at!=unixepoch()+300
   OR NEW.status NOT IN ('authorized','rejected') OR NEW.refunded_minor!=0
   OR NEW.confirmed_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL
   THEN RAISE(ABORT,'INVALID_LUXIA_AUTHORIZATION') END;
 SELECT CASE WHEN julianday(NEW.occurred_at) IS NULL OR julianday(NEW.occurred_at)>julianday('now','+30 seconds')
   THEN RAISE(ABORT,'INVALID_LUXIA_EVENT_TIME') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM luxia_dreamiles_available_balances b
   WHERE b.member_id=NEW.member_id AND b.program=NEW.program)
   THEN RAISE(ABORT,'LUXIA_WALLET_NOT_FOUND') END;
 SELECT CASE WHEN NEW.program='legacy' AND NEW.amount_minor%100!=0
   THEN RAISE(ABORT,'LEGACY_DREAMILES_WHOLE_UNITS_ONLY') END;
 SELECT CASE WHEN (NEW.status='authorized')!=(NEW.amount_minor<=
   (SELECT available_minor FROM luxia_dreamiles_available_balances WHERE member_id=NEW.member_id))
   THEN RAISE(ABORT,'INVALID_LUXIA_AUTHORIZATION') END;
END;

CREATE TRIGGER luxia_dm_authorization_immutable BEFORE UPDATE ON luxia_dreamiles_authorizations
WHEN NEW.id!=OLD.id OR NEW.member_id!=OLD.member_id OR NEW.link_id!=OLD.link_id OR NEW.program!=OLD.program
 OR NEW.idempotency_key!=OLD.idempotency_key OR NEW.source_event_id!=OLD.source_event_id
 OR NEW.occurred_at!=OLD.occurred_at OR NEW.payload_hash!=OLD.payload_hash OR NEW.amount_minor!=OLD.amount_minor
 OR NEW.description!=OLD.description OR NEW.created_at!=OLD.created_at OR NEW.expires_at!=OLD.expires_at OR NOT (
   (OLD.status='authorized' AND NEW.status IN ('cancelled','expired') AND NEW.refunded_minor=0
     AND NEW.confirmed_at IS NULL AND NEW.cancelled_at=unixepoch()) OR
   (OLD.status='authorized' AND NEW.status='confirmed' AND NEW.confirmed_at=unixepoch()
     AND NEW.refunded_minor=0 AND NEW.cancelled_at IS NULL
     AND EXISTS(SELECT 1 FROM luxia_dreamiles_postings p WHERE p.authorization_id=OLD.id AND p.kind='spend' AND p.applied=0)) OR
   (OLD.status='confirmed' AND NEW.status='confirmed' AND NEW.confirmed_at=OLD.confirmed_at
     AND NEW.cancelled_at IS OLD.cancelled_at AND EXISTS(SELECT 1 FROM luxia_dreamiles_postings p
       WHERE p.authorization_id=OLD.id AND p.kind='refund' AND p.applied=0
       AND NEW.refunded_minor=OLD.refunded_minor+p.amount_minor))
 )
BEGIN SELECT RAISE(ABORT,'INVALID_LUXIA_AUTHORIZATION_TRANSITION'); END;
CREATE TRIGGER luxia_dm_authorization_no_delete BEFORE DELETE ON luxia_dreamiles_authorizations
BEGIN SELECT RAISE(ABORT,'Luxia authorization history is immutable'); END;

CREATE TRIGGER luxia_dm_posting_validate BEFORE INSERT ON luxia_dreamiles_postings
BEGIN
 SELECT CASE WHEN NEW.applied!=0 OR NOT EXISTS(SELECT 1 FROM luxia_dreamiles_control WHERE id=1 AND spending_enabled=1)
   THEN RAISE(ABORT,'LUXIA_SPENDING_DISABLED') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM luxia_dreamiles_authorizations a WHERE a.id=NEW.authorization_id
   AND a.member_id=NEW.member_id AND a.link_id=NEW.link_id AND a.program=NEW.program)
   THEN RAISE(ABORT,'INVALID_LUXIA_POSTING') END;
 SELECT CASE WHEN NEW.kind='spend' AND NOT EXISTS(SELECT 1 FROM luxia_dreamiles_authorizations a
   WHERE a.id=NEW.authorization_id AND a.status='authorized' AND a.expires_at>unixepoch()
     AND a.amount_minor=NEW.amount_minor) THEN RAISE(ABORT,'LUXIA_AUTHORIZATION_NOT_CAPTURABLE') END;
 SELECT CASE WHEN NEW.kind='refund' AND NOT EXISTS(SELECT 1 FROM luxia_dreamiles_authorizations a
   WHERE a.id=NEW.authorization_id AND a.status='confirmed'
     AND NEW.amount_minor<=a.amount_minor-a.refunded_minor) THEN RAISE(ABORT,'LUXIA_REFUND_NOT_ALLOWED') END;
END;

CREATE TRIGGER luxia_dm_decimal_allocate AFTER INSERT ON luxia_dreamiles_decimal_spends
BEGIN
 INSERT INTO luxia_dreamiles_decimal_allocations(spend_id,reward_id,amount_minor)
 WITH capacities AS (
   SELECT r.id AS reward_id,t.expires_at,
     r.amount_minor
       -COALESCE((SELECT SUM(a.amount_minor) FROM dreamiles_acquisition_spend_allocations a WHERE a.reward_id=r.id),0)
       -COALESCE((SELECT SUM(a.amount_minor-a.refunded_minor) FROM luxia_dreamiles_decimal_allocations a WHERE a.reward_id=r.id),0) AS capacity
   FROM dreamiles_acquisition_rewards r
   JOIN dreamiles_acquisition_reward_terms t ON t.reward_id=r.id
   WHERE r.member_id=NEW.member_id AND julianday(t.expires_at)>julianday('now')
 ), ordered AS (
   SELECT reward_id,expires_at,capacity,
     COALESCE(SUM(capacity) OVER (ORDER BY julianday(expires_at),reward_id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS before_amount
   FROM capacities WHERE capacity>0
 )
 SELECT NEW.id,reward_id,MIN(capacity,NEW.amount_minor-before_amount)
 FROM ordered WHERE NEW.amount_minor>before_amount;
 SELECT CASE WHEN COALESCE((SELECT SUM(amount_minor) FROM luxia_dreamiles_decimal_allocations WHERE spend_id=NEW.id),0)!=NEW.amount_minor
   THEN RAISE(ABORT,'Luxia DreamMiles allocation mismatch') END;
END;

CREATE TRIGGER luxia_dm_posting_apply AFTER INSERT ON luxia_dreamiles_postings
BEGIN
 INSERT INTO luxia_dreamiles_decimal_spends(id,authorization_id,member_id,amount_minor)
 SELECT NEW.id,NEW.authorization_id,NEW.member_id,NEW.amount_minor
 WHERE NEW.kind='spend' AND NEW.program='decimal';
 INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles,usd_amount,description,status,idempotency_key)
 SELECT NEW.id,NEW.member_id,'luxia_spend',-(NEW.amount_minor/100),0,NEW.description,'completed','luxia:'||NEW.id
 WHERE NEW.kind='spend' AND NEW.program='legacy';
 UPDATE dreamiles_wallet SET dreamiles=dreamiles-(NEW.amount_minor/100),
   total_converted=total_converted+(NEW.amount_minor/100),updated_at=datetime('now')
 WHERE member_id=NEW.member_id AND NEW.kind='spend' AND NEW.program='legacy';

 UPDATE luxia_dreamiles_decimal_allocations SET refunded_minor=refunded_minor+
   MIN(amount_minor-refunded_minor,MAX(0,NEW.amount_minor-COALESCE((SELECT SUM(a2.amount_minor-a2.refunded_minor)
     FROM luxia_dreamiles_decimal_allocations a2 WHERE a2.spend_id=luxia_dreamiles_decimal_allocations.spend_id
       AND a2.reward_id<luxia_dreamiles_decimal_allocations.reward_id),0)))
 WHERE spend_id=(SELECT id FROM luxia_dreamiles_postings WHERE authorization_id=NEW.authorization_id AND kind='spend')
   AND NEW.kind='refund' AND NEW.program='decimal';
 INSERT INTO dreamiles_transactions(id,member_id,type,dreamiles,usd_amount,description,status,idempotency_key)
 SELECT NEW.id,NEW.member_id,'luxia_refund',NEW.amount_minor/100,0,NEW.description,'completed','luxia:'||NEW.id
 WHERE NEW.kind='refund' AND NEW.program='legacy';
 UPDATE dreamiles_wallet SET dreamiles=dreamiles+(NEW.amount_minor/100),
   total_converted=MAX(total_converted-(NEW.amount_minor/100),0),updated_at=datetime('now')
 WHERE member_id=NEW.member_id AND NEW.kind='refund' AND NEW.program='legacy';

 UPDATE luxia_dreamiles_authorizations SET status='confirmed',confirmed_at=unixepoch()
   WHERE id=NEW.authorization_id AND NEW.kind='spend';
 UPDATE luxia_dreamiles_authorizations SET refunded_minor=refunded_minor+NEW.amount_minor
   WHERE id=NEW.authorization_id AND NEW.kind='refund';
 UPDATE luxia_dreamiles_postings SET applied=1 WHERE id=NEW.id;
END;

CREATE TRIGGER luxia_dm_posting_immutable BEFORE UPDATE ON luxia_dreamiles_postings
WHEN NOT (OLD.applied=0 AND NEW.applied=1 AND NEW.sequence=OLD.sequence AND NEW.id=OLD.id
 AND NEW.authorization_id=OLD.authorization_id AND NEW.member_id=OLD.member_id AND NEW.link_id=OLD.link_id
 AND NEW.program=OLD.program AND NEW.kind=OLD.kind AND NEW.idempotency_key=OLD.idempotency_key
 AND NEW.source_event_id=OLD.source_event_id AND NEW.occurred_at=OLD.occurred_at
 AND NEW.payload_hash=OLD.payload_hash AND NEW.amount_minor=OLD.amount_minor
 AND NEW.description=OLD.description AND NEW.created_at=OLD.created_at)
BEGIN SELECT RAISE(ABORT,'Luxia posting history is immutable'); END;
CREATE TRIGGER luxia_dm_posting_no_delete BEFORE DELETE ON luxia_dreamiles_postings
BEGIN SELECT RAISE(ABORT,'Luxia posting history is immutable'); END;
CREATE TRIGGER luxia_dm_decimal_spend_no_update BEFORE UPDATE ON luxia_dreamiles_decimal_spends
BEGIN SELECT RAISE(ABORT,'Luxia decimal spend history is immutable'); END;
CREATE TRIGGER luxia_dm_decimal_spend_no_delete BEFORE DELETE ON luxia_dreamiles_decimal_spends
BEGIN SELECT RAISE(ABORT,'Luxia decimal spend history is immutable'); END;
CREATE TRIGGER luxia_dm_decimal_allocation_no_delete BEFORE DELETE ON luxia_dreamiles_decimal_allocations
BEGIN SELECT RAISE(ABORT,'Luxia allocation history is immutable'); END;
CREATE TRIGGER luxia_dm_decimal_allocation_update BEFORE UPDATE ON luxia_dreamiles_decimal_allocations
WHEN NEW.spend_id!=OLD.spend_id OR NEW.reward_id!=OLD.reward_id OR NEW.amount_minor!=OLD.amount_minor
 OR NEW.refunded_minor<OLD.refunded_minor OR NEW.refunded_minor>NEW.amount_minor
BEGIN SELECT RAISE(ABORT,'Invalid Luxia allocation refund'); END;

INSERT OR IGNORE INTO email_templates(id,name,description,subject,body_html,cta_label,cta_url,is_active,variables)
VALUES('luxia_account_link_code','Luxia — Code de liaison','Code à usage unique pour relier un compte Luxia à LEADER',
 'Votre code de connexion Luxia — {brand_name}',
 '<p>Bonjour <strong>{prenom}</strong>,</p><p>Une demande de connexion entre votre compte LEADER et Luxia a été effectuée.</p><p style="font-size:28px;font-weight:800;letter-spacing:8px;text-align:center;">{code}</p><p>Ce code expire dans <strong>15 minutes</strong>. Ne le partagez avec personne.</p><p style="color:#6b7280;font-size:13px;">Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail.</p>',
 'Ouvrir Luxia','https://luxia-elite-flow.base44.app/dashboard/wallet',1,
 '["prenom","code","brand_name"]');
