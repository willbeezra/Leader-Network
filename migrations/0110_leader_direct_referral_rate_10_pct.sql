-- Forward-only correction: the compensation engine expects a PERCENT (10),
-- not a fraction (0.10). Only the five monthly LEADER v2 package records.
-- Historic commissions, pending-wallet entries and already paid balances are
-- deliberately left unchanged pending per-order reconciliation and approval.
UPDATE packages
SET direct_commission_rate = 10
WHERE id IN (
  'pkg-leader-start-v2',
  'pkg-leader-access-v2',
  'pkg-leader-essentiel-v2',
  'pkg-leader-prestige-v2',
  'pkg-leader-infinity-v2'
)
AND direct_commission_rate = 0.1;
