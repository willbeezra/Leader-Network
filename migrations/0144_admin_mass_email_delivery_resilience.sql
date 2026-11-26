-- Résilience du mailing administrateur : idempotence fournisseur, reprise temporisée
-- et suivi signé des événements Resend. Migration additive ciblée uniquement.
-- Aucun envoi, aucune campagne et aucune donnée membre/financière ne sont créés.
ALTER TABLE mass_email_recipients ADD COLUMN send_key TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN delivery_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE mass_email_recipients ADD COLUMN first_attempt_at TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN next_attempt_at TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN accepted_at TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN delivered_at TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN bounced_at TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN complained_at TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN failed_at TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN last_event_type TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN last_event_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_mass_email_recipient_send_key
  ON mass_email_recipients(send_key)
  WHERE send_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mass_email_recipient_resend_id
  ON mass_email_recipients(resend_id)
  WHERE resend_id != '';
CREATE INDEX IF NOT EXISTS idx_mass_email_recipient_retry
  ON mass_email_recipients(campaign_id,status,next_attempt_at);

CREATE TABLE IF NOT EXISTS resend_webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  resend_id TEXT,
  recipient_email TEXT,
  event_created_at TEXT,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_resend_webhook_events_email
  ON resend_webhook_events(recipient_email,event_created_at DESC);
