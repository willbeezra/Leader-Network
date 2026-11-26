-- Migration 0099 — Table leadx_webhook_events (idempotence webhooks LeadX entrants)
-- Chaque événement reçu de LeadX est stocké ici pour éviter le double-traitement.
-- La combinaison (event_type, idempotency_key) est unique.

CREATE TABLE IF NOT EXISTS leadx_webhook_events (
  id                TEXT    PRIMARY KEY,          -- ID interne LN (generateId())
  event_type        TEXT    NOT NULL,              -- 'order.paid' | 'order.refunded' | 'order.delivered' | 'order.cancelled'
  idempotency_key   TEXT    NOT NULL,              -- Clé fournie par LeadX (ex: order_abc123)
  leadx_order_id    TEXT,                          -- ID commande LeadX (pour référence)
  member_id         TEXT,                          -- ID membre LN résolu
  payload           TEXT,                          -- JSON brut du payload reçu (audit)
  status            TEXT    NOT NULL DEFAULT 'processed',  -- 'processed' | 'ignored' | 'error'
  error_message     TEXT,                          -- Message d'erreur si status='error'
  created_at        DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- Index d'idempotence : bloque le double-traitement du même événement
CREATE UNIQUE INDEX IF NOT EXISTS idx_leadx_webhook_idempotency
  ON leadx_webhook_events(event_type, idempotency_key);

-- Index pour retrouver les événements par commande LeadX
CREATE INDEX IF NOT EXISTS idx_leadx_webhook_order_id
  ON leadx_webhook_events(leadx_order_id);

-- Index pour retrouver les événements par membre LN
CREATE INDEX IF NOT EXISTS idx_leadx_webhook_member_id
  ON leadx_webhook_events(member_id);
