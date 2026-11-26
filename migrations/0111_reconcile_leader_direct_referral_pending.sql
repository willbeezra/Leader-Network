-- Schema and safeguards for evidenced LEADER recommendation corrections.
-- Account-specific correction inputs remain private and are not replayed here.
-- Monetary target is rounded to cents; the complement retains three decimals
-- because the original erroneous commissions include fractions of a cent.
-- Existing eligibility dates, periods, and zero paid days remain unchanged.
CREATE TABLE IF NOT EXISTS vr_referral_corrections (
  id TEXT PRIMARY KEY,
  commission_id TEXT NOT NULL UNIQUE REFERENCES commissions(id),
  order_id TEXT NOT NULL UNIQUE REFERENCES package_orders(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  original_amount REAL NOT NULL CHECK(original_amount > 0),
  corrected_amount REAL NOT NULL CHECK(corrected_amount > original_amount),
  delta REAL NOT NULL CHECK(delta > 0),
  reason TEXT NOT NULL DEFAULT 'LEADER v2 direct rate 0.1% corrected to 10%',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TRIGGER IF NOT EXISTS vr_referral_correction_guard BEFORE INSERT ON vr_referral_corrections
BEGIN
  SELECT RAISE(ABORT, 'Referral correction preflight failed') WHERE NOT EXISTS (
    SELECT 1 FROM commissions c
    JOIN package_orders po ON po.id=c.reference_order_id
    JOIN packages p ON p.id=po.package_id
    JOIN wallets w ON w.member_id=c.member_id
    WHERE c.id=NEW.commission_id AND c.member_id=NEW.member_id AND po.id=NEW.order_id
      AND c.type='valorisation_recommandation' AND c.status='approved'
      AND po.status='validated' AND po.activation_done=1
      AND p.direct_commission_rate=10
      AND p.id IN ('pkg-leader-start-v2','pkg-leader-access-v2','pkg-leader-essentiel-v2',
                   'pkg-leader-prestige-v2','pkg-leader-infinity-v2')
      AND ABS(c.amount-NEW.original_amount)<0.000001
      AND ABS(NEW.corrected_amount-ROUND(
        (CASE WHEN po.product_type='upgrade' THEN po.amount_usd ELSE p.price_usd END)*0.10,2))<0.000001
      AND ABS(NEW.delta-ROUND(NEW.corrected_amount-NEW.original_amount,3))<0.000001
      AND w.pending_balance>=NEW.original_amount
      AND (SELECT COUNT(*) FROM pending_wallet_entries pw WHERE pw.commission_id=c.id
           AND pw.member_id=c.member_id AND pw.status='pending_release'
           AND pw.days_paid=0 AND pw.last_paid_at IS NULL
           AND ABS(pw.total_amount-c.amount)<0.000001)=1
  );
END;

CREATE TRIGGER IF NOT EXISTS vr_referral_correction_apply AFTER INSERT ON vr_referral_corrections
BEGIN
  UPDATE commissions SET amount=NEW.corrected_amount WHERE id=NEW.commission_id;
  UPDATE pending_wallet_entries SET total_amount=NEW.corrected_amount,
    amount_per_day=NEW.corrected_amount/days_in_month
    WHERE commission_id=NEW.commission_id AND member_id=NEW.member_id;
  UPDATE wallets SET pending_balance=pending_balance+NEW.delta,
    total_earned=total_earned+NEW.delta, updated_at=datetime('now')
    WHERE member_id=NEW.member_id;
  INSERT INTO wallet_transactions
    (id,member_id,wallet_type,transaction_type,amount,balance_before,balance_after,description,reference_id)
  SELECT 'wtx-'||NEW.id, NEW.member_id,'pending','vr_rate_correction_10pct',
    NEW.delta, pending_balance-NEW.delta,pending_balance,
    'Régularisation parrainage direct LEADER v2 : 0,1 % vers 10 %',NEW.id
    FROM wallets WHERE member_id=NEW.member_id;
END;


-- Historical commission identifiers and the one-time production correction
-- have intentionally been omitted from the public repository.
-- Do not backfill or recalculate historical commissions from this migration.
