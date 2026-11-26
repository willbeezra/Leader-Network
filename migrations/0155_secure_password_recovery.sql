-- Additive migration. No existing password or account entitlement is rewritten.
ALTER TABLE members ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE members ADD COLUMN password_changed_at TEXT;
ALTER TABLE finstrategia_sso_browser_sessions ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE finstrategia_sso_codes ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0;

CREATE TABLE password_reset_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  email_hash TEXT NOT NULL,
  auth_version INTEGER NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_request_id TEXT UNIQUE
);
CREATE INDEX idx_password_reset_member ON password_reset_tokens(member_id,expires_at);
CREATE INDEX idx_password_reset_expiry ON password_reset_tokens(expires_at);
CREATE TABLE auth_rate_limits (
  key_hash TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_auth_rate_expiry ON auth_rate_limits(expires_at);
CREATE TABLE member_security_events (
  id TEXT PRIMARY KEY,
  member_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  actor_admin_id TEXT,
  event_type TEXT NOT NULL,
  outcome TEXT NOT NULL,
  provider_message_id TEXT,
  delivery_status TEXT,
  delivery_updated_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_security_member_date ON member_security_events(member_id,created_at);
CREATE INDEX idx_security_provider ON member_security_events(provider_message_id);

-- Prevent an in-flight SSO request from resurrecting a session after a reset.
CREATE TRIGGER sso_session_version_guard BEFORE INSERT ON finstrategia_sso_browser_sessions
WHEN NOT EXISTS(SELECT 1 FROM members WHERE id=NEW.member_id AND auth_version=NEW.auth_version AND account_status='active')
BEGIN SELECT RAISE(ABORT,'Stale authentication version'); END;
CREATE TRIGGER sso_code_version_guard BEFORE INSERT ON finstrategia_sso_codes
WHEN NOT EXISTS(SELECT 1 FROM members WHERE id=NEW.member_id AND auth_version=NEW.auth_version AND account_status='active')
BEGIN SELECT RAISE(ABORT,'Stale authentication version'); END;

-- All password writers, including existing admin tools, revoke the same rights.
CREATE TRIGGER member_password_revokes_sessions AFTER UPDATE OF password_hash ON members
WHEN NEW.password_hash IS NOT OLD.password_hash
BEGIN
  UPDATE members SET auth_version=OLD.auth_version+1,password_changed_at=datetime('now'),
    legacy_password_notice_pending=0 WHERE id=NEW.id;
  UPDATE password_reset_tokens SET expires_at=unixepoch() WHERE member_id=NEW.id AND consumed_at IS NULL;
  DELETE FROM finstrategia_sso_browser_sessions WHERE member_id=NEW.id;
  UPDATE finstrategia_sso_pending_authorizations SET expires_at=unixepoch() WHERE member_id=NEW.id AND consumed_at IS NULL;
  UPDATE finstrategia_sso_codes SET expires_at=unixepoch() WHERE member_id=NEW.id AND consumed_at IS NULL;
  INSERT INTO member_security_events(id,member_id,event_type,outcome)
    VALUES(lower(hex(randomblob(16))),NEW.id,'password_changed','success');
END;
CREATE TRIGGER member_email_revokes_recovery AFTER UPDATE OF email ON members
WHEN lower(trim(NEW.email)) IS NOT lower(trim(OLD.email))
BEGIN
  UPDATE members SET auth_version=auth_version+1 WHERE id=NEW.id;
  UPDATE password_reset_tokens SET expires_at=unixepoch() WHERE member_id=NEW.id AND consumed_at IS NULL;
  DELETE FROM finstrategia_sso_browser_sessions WHERE member_id=NEW.id;
  UPDATE finstrategia_sso_pending_authorizations SET expires_at=unixepoch() WHERE member_id=NEW.id AND consumed_at IS NULL;
  UPDATE finstrategia_sso_codes SET expires_at=unixepoch() WHERE member_id=NEW.id AND consumed_at IS NULL;
  INSERT INTO member_security_events(id,member_id,event_type,outcome)
    VALUES(lower(hex(randomblob(16))),NEW.id,'recovery_address_changed','success');
END;
INSERT OR IGNORE INTO system_config(key,value,updated_at)
VALUES('password_recovery_enabled','1',datetime('now'));
INSERT OR IGNORE INTO email_templates(id,name,subject,body_html,cta_label,cta_url,is_active,variables) VALUES
('password_recovery','Sécurité — Lien de récupération','Réinitialisez votre mot de passe LEADER',
 '<p>Bonjour {prenom},</p><p>Une réinitialisation de votre mot de passe LEADER a été demandée.</p><p>Le bouton ci-dessous permet de choisir un nouveau mot de passe. Ce lien personnel expire dans 30 minutes et ne peut être utilisé qu’une seule fois.</p><p>Si vous n’êtes pas à l’origine de cette demande, ignorez cet email. Votre mot de passe reste inchangé.</p>',
 'Choisir mon mot de passe','{reset_url}',1,'["prenom","reset_url"]'),
('password_changed','Sécurité — Mot de passe modifié','Votre mot de passe LEADER a été modifié',
 '<p>Bonjour {prenom},</p><p>Votre mot de passe LEADER vient d’être modifié. Vos anciennes connexions LEADER ont été invalidées.</p><p>Si vous n’êtes pas à l’origine de ce changement, utilisez immédiatement « Mot de passe oublié » et contactez le support.</p>',
 'Accéder à LEADER','https://willbeleader.com/login',1,'["prenom"]');
