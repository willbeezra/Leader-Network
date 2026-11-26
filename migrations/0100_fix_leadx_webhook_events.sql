-- Migration 0100 — Ajout colonnes manquantes dans leadx_webhook_events
-- La migration 0099 a créé la table avec des colonnes différentes du code leadx.ts.
-- On ajoute les colonnes utilisées par le code INSERT.

ALTER TABLE leadx_webhook_events ADD COLUMN leader_member_id TEXT;
ALTER TABLE leadx_webhook_events ADD COLUMN order_total REAL DEFAULT 0;

-- Recréer l'index d'idempotence sur la seule colonne idempotency_key
-- (le code INSERT fait INSERT OR IGNORE sur idempotency_key uniquement — pas sur (event_type, idempotency_key))
-- Note : on ne peut pas DROP INDEX en SQLite sans recréer la table — l'index existant reste
-- mais on ajoute un index simple sur idempotency_key seul pour l'idempotence par clé brute
CREATE UNIQUE INDEX IF NOT EXISTS idx_leadx_webhook_idem_key
  ON leadx_webhook_events(idempotency_key);
