-- ============================================================
-- Migration 0103 — Mode de facturation "rolling" pour les abonnements
-- 
-- En mode "fixed"   : prélèvement le 1er de chaque mois calendaire (comportement actuel)
-- En mode "rolling" : prélèvement tous les 30 jours à partir de la date d'activation
--
-- Ajoute :
--   package_orders.subscription_next_billing_date  — prochaine date de prélèvement
--   package_orders.subscription_last_billed_date   — dernière date de prélèvement réussie
--   system_config  'subscription_billing_mode'      — 'fixed' | 'rolling' (défaut: 'fixed')
-- ============================================================

-- ── 1. Colonnes rolling sur package_orders ───────────────────────────────────
-- subscription_next_billing_date : DATE 'YYYY-MM-DD' du prochain prélèvement
--   NULL → mode fixed (non concerné) ou pas encore calculé
ALTER TABLE package_orders ADD COLUMN subscription_next_billing_date TEXT DEFAULT NULL;

-- subscription_last_billed_date : DATE 'YYYY-MM-DD' du dernier prélèvement réussi
--   Permet de calculer la prochaine date après un paiement rolling réussi
ALTER TABLE package_orders ADD COLUMN subscription_last_billed_date TEXT DEFAULT NULL;

-- ── 2. Clé system_config billing_mode (si absente) ──────────────────────────
INSERT OR IGNORE INTO system_config (key, value, updated_at)
VALUES ('subscription_billing_mode', 'fixed', datetime('now'));

-- ── 3. Index pour la requête quotidienne en mode rolling ─────────────────────
-- "Tous les abonnements rolling dont next_billing_date <= aujourd'hui"
CREATE INDEX IF NOT EXISTS idx_po_rolling_billing
  ON package_orders(subscription_next_billing_date)
  WHERE subscription_next_billing_date IS NOT NULL;

-- ── 4. Colonnes sur subscription_renewals pour tracer le mode ────────────────
-- billing_mode : 'fixed' | 'rolling' — snapshotte le mode au moment du renouvellement
ALTER TABLE subscription_renewals ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'fixed';

-- billing_date : DATE du prélèvement effectif (= period en fixed, = next_billing_date en rolling)
ALTER TABLE subscription_renewals ADD COLUMN billing_date TEXT DEFAULT NULL;
