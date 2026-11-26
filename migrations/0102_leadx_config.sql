-- Migration 0102 — Configuration LeadX depuis le BackOffice
-- Toutes les actions déclenchées par les webhooks LeadX sont configurables ici.
-- Aucune valeur n'est hardcodée dans le code — tout est lu depuis cette table.
--
-- Clés booléennes : '1' = activé, '0' = désactivé
-- Clés numériques : valeur décimale en string (ex: '1.0', '0.10')

-- ─── order.paid ──────────────────────────────────────────────────────────────

-- Créditer des BV au membre acheteur (1 = actif)
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_bv_credit_enabled', '1');

-- Taux de conversion USD → BV (ex: 1.0 = 1 USD = 1 BV)
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_bv_rate', '1.0');

-- Créer une commission pour le parrain direct (1 = actif, 0 = désactivé par défaut)
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_commission_enabled', '0');

-- Taux de la commission parrain (ex: 0.10 = 10%)
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_commission_rate', '0.10');

-- Notifier le membre acheteur (1 = actif)
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_notify_member_enabled', '1');

-- Notifier le parrain direct (1 = actif)
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_notify_sponsor_enabled', '1');

-- ─── order.delivered ─────────────────────────────────────────────────────────

-- Valider les commissions pending → approved sur livraison (lié à leadx_commission_enabled)
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_commission_validate_on_delivery', '1');

-- ─── order.refunded / order.cancelled ────────────────────────────────────────

-- Retirer les BV crédités lors du remboursement/annulation
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_bv_debit_on_refund', '1');

-- Annuler les commissions pending lors du remboursement/annulation
INSERT OR IGNORE INTO system_config (key, value) VALUES ('leadx_commission_cancel_on_refund', '1');
