-- Production follow-up for 0140: harden the database guard against callers
-- that submit an allocation larger than the tracked new-commission allowance.
-- Targeted only; never run through the global Wrangler migration registry.

DROP TRIGGER IF EXISTS trg_existing_member_withdrawal_guard;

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
