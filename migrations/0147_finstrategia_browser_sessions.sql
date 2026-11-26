-- Migration 0147 — Sessions navigateur SSO FINSTRATEGIA et reprise après connexion
-- Additive uniquement : aucune modification de membre, licence ou paiement.

CREATE TABLE IF NOT EXISTS finstrategia_sso_browser_sessions (
  id TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL UNIQUE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  impersonated_by TEXT,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  created_ip_hash TEXT,
  user_agent_hash TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fssbs_session_hash
  ON finstrategia_sso_browser_sessions(session_hash);
CREATE INDEX IF NOT EXISTS idx_fssbs_member_expiry
  ON finstrategia_sso_browser_sessions(member_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_fssbs_expiry
  ON finstrategia_sso_browser_sessions(expires_at);

CREATE TABLE IF NOT EXISTS finstrategia_sso_pending_authorizations (
  id TEXT PRIMARY KEY,
  resume_hash TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  member_id TEXT REFERENCES members(id) ON DELETE CASCADE,
  browser_session_id TEXT REFERENCES finstrategia_sso_browser_sessions(id) ON DELETE SET NULL,
  impersonated_by TEXT,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  request_id TEXT NOT NULL,
  created_ip_hash TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fsspa_resume_hash
  ON finstrategia_sso_pending_authorizations(resume_hash);
CREATE INDEX IF NOT EXISTS idx_fsspa_expiry
  ON finstrategia_sso_pending_authorizations(expires_at);
CREATE INDEX IF NOT EXISTS idx_fsspa_member
  ON finstrategia_sso_pending_authorizations(member_id, issued_at DESC);
