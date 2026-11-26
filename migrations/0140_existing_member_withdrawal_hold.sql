-- Existing-member withdrawal hold only.
-- Targeted one-time migration: do not run through the global Wrangler migration registry.
-- It snapshots the current principal-wallet balance without changing any balance,
-- commission, bonus, rank, BV, DreamMiles or historical transaction.

CREATE TABLE existing_member_withdrawal_holds (
  member_id TEXT PRIMARY KEY REFERENCES members(id),
  snapshot_balance REAL NOT NULL CHECK(snapshot_balance >= 0),
  new_commission_available REAL NOT NULL DEFAULT 0 CHECK(new_commission_available >= 0),
  snapshot_at TEXT NOT NULL DEFAULT (datetime('now')),
  initial_unlock_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE withdrawals
ADD COLUMN existing_member_new_commission_amount REAL NOT NULL DEFAULT 0
CHECK(existing_member_new_commission_amount >= 0);

CREATE UNIQUE INDEX idx_withdrawals_one_active_per_member
ON withdrawals(member_id)
WHERE status IN ('pending','processing');

INSERT INTO compensation_config (id,key,value,description,updated_at)
VALUES (
  lower(hex(randomblob(16))),
  'existing_member_balance_unlock_at',
  datetime('now','+6 months'),
  'Date administrable de fin du gel des soldes existants',
  datetime('now')
)
ON CONFLICT(key) DO UPDATE SET
  value=excluded.value,
  description=excluded.description,
  updated_at=excluded.updated_at;

INSERT INTO existing_member_withdrawal_holds (
  member_id,
  snapshot_balance,
  new_commission_available,
  snapshot_at,
  initial_unlock_at
)
SELECT
  m.id,
  ROUND(MAX(0,COALESCE(w.balance,m.wallet_balance,0)),2),
  0,
  datetime('now'),
  (SELECT value FROM compensation_config WHERE key='existing_member_balance_unlock_at')
FROM members m
LEFT JOIN wallets w ON w.member_id=m.id
WHERE m.unique_id!='ROOT';

-- Only new commission releases increase the withdrawable allowance of the
-- frozen cohort. Top-ups, transfers, admin credits and DreamMiles do not.
CREATE TRIGGER trg_existing_member_new_commission_credit
AFTER INSERT ON wallet_transactions
WHEN NEW.wallet_type='principal'
 AND NEW.amount>0
 AND (
   NEW.transaction_type='commission_credit'
   OR NEW.transaction_type='admin_release'
   OR NEW.transaction_type LIKE '%_daily'
 )
 AND EXISTS (
   SELECT 1 FROM existing_member_withdrawal_holds h
   WHERE h.member_id=NEW.member_id
 )
BEGIN
  UPDATE existing_member_withdrawal_holds
  SET new_commission_available=ROUND(new_commission_available+NEW.amount,2),
      updated_at=datetime('now')
  WHERE member_id=NEW.member_id;
END;

-- While the hold is active, reject any withdrawal allocation larger than the
-- new-commission allowance. The application also validates this for a clear UI.
CREATE TRIGGER trg_existing_member_withdrawal_guard
BEFORE INSERT ON withdrawals
WHEN EXISTS (
  SELECT 1
  FROM existing_member_withdrawal_holds h
  JOIN compensation_config c ON c.key='existing_member_balance_unlock_at'
  WHERE h.member_id=NEW.member_id
    AND datetime('now') < datetime(c.value)
    AND (
      ROUND(NEW.existing_member_new_commission_amount,2) != ROUND(NEW.amount,2)
      OR ROUND(NEW.existing_member_new_commission_amount,2) > ROUND(h.new_commission_available,2)
    )
 )
BEGIN
  SELECT RAISE(ABORT,'EXISTING_MEMBER_WITHDRAWAL_HOLD');
END;

-- Track the portion funded by post-snapshot commissions for every withdrawal,
-- even if the admin later changes the unlock date.
CREATE TRIGGER trg_existing_member_withdrawal_allocate
AFTER INSERT ON withdrawals
WHEN NEW.existing_member_new_commission_amount>0
BEGIN
  UPDATE existing_member_withdrawal_holds
  SET new_commission_available=ROUND(
        MAX(0,new_commission_available-NEW.existing_member_new_commission_amount),2
      ),
      updated_at=datetime('now')
  WHERE member_id=NEW.member_id;
END;

CREATE TRIGGER trg_existing_member_withdrawal_restore
AFTER UPDATE OF status ON withdrawals
WHEN NEW.status='rejected'
 AND OLD.status!='rejected'
 AND NEW.existing_member_new_commission_amount>0
BEGIN
  UPDATE existing_member_withdrawal_holds
  SET new_commission_available=ROUND(
        new_commission_available+NEW.existing_member_new_commission_amount,2
      ),
      updated_at=datetime('now')
  WHERE member_id=NEW.member_id;
END;
