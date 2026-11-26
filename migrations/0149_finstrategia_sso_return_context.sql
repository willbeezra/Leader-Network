-- Migration 0149 — Contexte serveur du retour final SSO FINSTRATEGIA
-- Additive uniquement : aucune modification de licence, paiement ou identité membre.

ALTER TABLE finstrategia_sso_browser_sessions
  ADD COLUMN return_path TEXT NOT NULL DEFAULT '/member-view';

CREATE TABLE IF NOT EXISTS finstrategia_sso_return_contexts (
  id TEXT PRIMARY KEY,
  browser_session_id TEXT NOT NULL
    REFERENCES finstrategia_sso_browser_sessions(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  impersonated_by TEXT,
  return_path TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  completed_at INTEGER,
  delivered_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fssrc_request
  ON finstrategia_sso_return_contexts(request_id);
CREATE INDEX IF NOT EXISTS idx_fssrc_browser_expiry
  ON finstrategia_sso_return_contexts(browser_session_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_fssrc_member_issued
  ON finstrategia_sso_return_contexts(member_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_fssrc_expiry
  ON finstrategia_sso_return_contexts(expires_at);
