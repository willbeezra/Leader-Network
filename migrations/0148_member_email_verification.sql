-- Migration 0148 — Vérification réelle de l'adresse email membre
-- Aucun membre existant n'est marqué vérifié automatiquement : la preuve repose
-- exclusivement sur la consommation d'un jeton opaque reçu dans la boîte email.

ALTER TABLE members ADD COLUMN email_verified_at TEXT;

CREATE TABLE IF NOT EXISTS member_email_verification_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  email_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  requested_ip_hash TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mevt_token_hash
  ON member_email_verification_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_mevt_member_issued
  ON member_email_verification_tokens(member_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_mevt_expiry
  ON member_email_verification_tokens(expires_at);

INSERT OR REPLACE INTO email_templates (
  id, name, description, subject, body_html,
  cta_label, cta_url, is_active, variables, updated_at
) VALUES (
  'member_email_verification',
  'Sécurité — Vérification email membre',
  'Confirme que le membre contrôle réellement son adresse email avant un SSO partenaire.',
  'Confirmez votre adresse email — {brand_name}',
  '<h2 style="margin:0 0 16px;color:#111827;">Confirmez votre adresse email</h2><p>Bonjour {prenom},</p><p>Une connexion à FINSTRATEGIA a été demandée depuis votre espace LEADER. Pour continuer, confirmez que cette adresse email vous appartient.</p><p style="color:#6b7280;font-size:13px;">Ce lien est personnel, à usage unique et expire dans 30 minutes. Si vous n’êtes pas à l’origine de cette demande, ignorez cet email.</p>',
  'Vérifier mon adresse email',
  '{verification_url}',
  1,
  '["prenom","verification_url"]',
  datetime('now')
);
