-- J+30 : la contrainte UNIQUE(member_id, period, package_id) du mode mensuel
-- refuse deux échéances dans un même mois (ex. 1er et 31 janvier).
-- Préserver intégralement les renouvellements et leurs références existants.
CREATE TABLE subscription_renewals_30d (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  package_order_id TEXT NOT NULL REFERENCES package_orders(id),
  package_id TEXT NOT NULL,
  period TEXT NOT NULL,
  amount_due REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid_wallet','paid_cb','trio_pending','trio_confirmed','failed','suspended')),
  payment_method TEXT DEFAULT NULL,
  wallet_tried_at DATETIME DEFAULT NULL,
  wallet_result TEXT DEFAULT NULL,
  cb_tried_at DATETIME DEFAULT NULL,
  cb_result TEXT DEFAULT NULL,
  cb_charge_id TEXT DEFAULT NULL,
  trio_listed_at DATETIME DEFAULT NULL,
  trio_confirmed_at DATETIME DEFAULT NULL,
  trio_confirmed_by TEXT DEFAULT NULL,
  trio_amount_received REAL DEFAULT NULL,
  grace_expires_at DATETIME DEFAULT NULL,
  suspended_at DATETIME DEFAULT NULL,
  notes TEXT DEFAULT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  cb_retry_count INTEGER NOT NULL DEFAULT 0,
  billing_mode TEXT NOT NULL DEFAULT 'fixed',
  billing_date TEXT DEFAULT NULL,
  processing_token TEXT DEFAULT NULL,
  processing_started_at DATETIME DEFAULT NULL
);
INSERT INTO subscription_renewals_30d (
  id,member_id,package_order_id,package_id,period,amount_due,status,payment_method,
  wallet_tried_at,wallet_result,cb_tried_at,cb_result,cb_charge_id,trio_listed_at,
  trio_confirmed_at,trio_confirmed_by,trio_amount_received,grace_expires_at,suspended_at,
  notes,created_at,updated_at,cb_retry_count,billing_mode,billing_date
) SELECT
  id,member_id,package_order_id,package_id,period,amount_due,status,payment_method,
  wallet_tried_at,wallet_result,cb_tried_at,cb_result,cb_charge_id,trio_listed_at,
  trio_confirmed_at,trio_confirmed_by,trio_amount_received,grace_expires_at,suspended_at,
  notes,created_at,updated_at,cb_retry_count,billing_mode,billing_date
FROM subscription_renewals;
DROP TABLE subscription_renewals;
ALTER TABLE subscription_renewals_30d RENAME TO subscription_renewals;
CREATE UNIQUE INDEX idx_subscription_renewals_fixed_unique ON subscription_renewals(member_id,period,package_id) WHERE billing_mode='fixed';
CREATE UNIQUE INDEX idx_subscription_renewals_rolling_unique ON subscription_renewals(package_order_id,billing_date) WHERE billing_mode='rolling';
CREATE INDEX idx_subscription_renewals_member ON subscription_renewals(member_id,period);
CREATE INDEX idx_subscription_renewals_status ON subscription_renewals(status,grace_expires_at);
CREATE INDEX idx_subscription_renewals_period ON subscription_renewals(period,status);
CREATE INDEX idx_subscription_renewals_due ON subscription_renewals(package_order_id,billing_date);
-- Aucun débit hors session sur une carte antérieure sans preuve d'accord explicite.
-- Les cartes déjà enregistrées doivent être reconfirmées via un SetupIntent consenti.
ALTER TABLE member_saved_payments ADD COLUMN off_session_consent_at DATETIME DEFAULT NULL;
-- Les références d'abonnement wallet sont uniques, indépendamment de l'état du cron.
CREATE UNIQUE INDEX idx_wallet_sub_renewal_ref ON wallet_transactions(reference_id)
WHERE transaction_type='subscription_renewal' AND reference_id LIKE 'sub-wallet-%';
