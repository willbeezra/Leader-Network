-- Durcissement du mailing de masse : reprise, désabonnement, idempotence et permissions.
-- Migration additive ciblée. Aucun envoi, aucun recalcul et aucune modification membre/finance.
ALTER TABLE mass_email_campaigns ADD COLUMN request_key TEXT;
ALTER TABLE mass_email_campaigns ADD COLUMN send_started_by TEXT REFERENCES admin_users(id);
ALTER TABLE mass_email_campaigns ADD COLUMN cancelled_by TEXT REFERENCES admin_users(id);
ALTER TABLE mass_email_campaigns ADD COLUMN last_activity_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mass_email_campaigns_request_key ON mass_email_campaigns(request_key);

ALTER TABLE mass_email_recipients ADD COLUMN unsubscribe_token TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN processing_started_at TEXT;
ALTER TABLE mass_email_recipients ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_mass_email_recipient_unsubscribe ON mass_email_recipients(unsubscribe_token);

CREATE TABLE IF NOT EXISTS email_suppressions (
  email TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_email_suppressions_created ON email_suppressions(created_at DESC);

-- Les permissions sont cataloguées dans le code ; super_admin conserve le bypass.
INSERT OR IGNORE INTO admin_role_permissions(role_id,permission) VALUES
  ('super_admin','emails.view'),('super_admin','emails.send'),('super_admin','emails.config');
