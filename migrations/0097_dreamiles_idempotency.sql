-- ============================================================
-- MIGRATION 0097 : Ajout colonne idempotency_key sur dreamiles_transactions
-- Pour éviter les doublons lors de la sync Luxia ↔ Leader Network
-- ============================================================

ALTER TABLE dreamiles_transactions
ADD COLUMN idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dreamiles_tx_idempotency
ON dreamiles_transactions(idempotency_key)
WHERE idempotency_key IS NOT NULL;
