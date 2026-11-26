-- Campagnes e-mail administratives : snapshot des destinataires et reprise par lots.
-- Migration additive ciblée, sans envoi automatique et sans modification des membres.
CREATE TABLE IF NOT EXISTS mass_email_campaigns (
  id TEXT PRIMARY KEY,
  created_by TEXT NOT NULL REFERENCES admin_users(id),
  subject TEXT NOT NULL,
  body_html TEXT NOT NULL,
  cta_label TEXT NOT NULL DEFAULT '',
  cta_url TEXT NOT NULL DEFAULT '',
  audience_filter TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','sending','completed','cancelled')),
  recipient_count INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS mass_email_recipients (
  campaign_id TEXT NOT NULL REFERENCES mass_email_campaigns(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  email TEXT NOT NULL,
  recipient_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','sent','failed')),
  resend_id TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  PRIMARY KEY(campaign_id,member_id)
);

CREATE INDEX IF NOT EXISTS idx_mass_email_campaigns_created ON mass_email_campaigns(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mass_email_recipients_queue ON mass_email_recipients(campaign_id,status);
