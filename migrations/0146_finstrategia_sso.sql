-- Migration 0146 — SSO LEADER -> FINSTRATEGIA INTELLIGENCE
-- Codes opaques 90 s, anti-rejeu JWT, audit et statut de licence suspended.
-- Les lignes de licence existantes (Stripe, PayPal, wallet, manuelles, etc.)
-- sont recopiées à l'identique : le SSO reste strictement en lecture seule.

ALTER TABLE members ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0
  CHECK(email_verified IN (0,1));

PRAGMA foreign_keys = OFF;

CREATE TABLE finstrategia_licenses_sso_v146 (
  id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  member_id TEXT NOT NULL REFERENCES members(id),
  price_usd REAL NOT NULL DEFAULT 97,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','proof_submitted','validated','rejected','active','expired','suspended','cancelled')),
  payment_method TEXT NOT NULL DEFAULT 'manual',
  paypal_order_id TEXT,
  proof_url TEXT,
  validated_by TEXT,
  validated_at TEXT,
  starts_at TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  admin_fee_amount REAL NOT NULL DEFAULT 0,
  rejection_reason TEXT
);

INSERT INTO finstrategia_licenses_sso_v146 (
  id, member_id, price_usd, status, payment_method, paypal_order_id,
  proof_url, validated_by, validated_at, starts_at, expires_at,
  created_at, updated_at, admin_fee_amount, rejection_reason
)
SELECT
  id, member_id, price_usd, status, payment_method, paypal_order_id,
  proof_url, validated_by, validated_at, starts_at, expires_at,
  created_at, updated_at, admin_fee_amount, rejection_reason
FROM finstrategia_licenses;

DROP TABLE finstrategia_licenses;
ALTER TABLE finstrategia_licenses_sso_v146 RENAME TO finstrategia_licenses;

CREATE INDEX IF NOT EXISTS idx_lic_member_status
  ON finstrategia_licenses(member_id, status);
CREATE INDEX IF NOT EXISTS idx_lic_payment_method
  ON finstrategia_licenses(payment_method);
CREATE INDEX IF NOT EXISTS idx_lic_status
  ON finstrategia_licenses(status);
CREATE INDEX IF NOT EXISTS idx_lic_created
  ON finstrategia_licenses(created_at);
CREATE INDEX IF NOT EXISTS idx_lic_expires
  ON finstrategia_licenses(expires_at);
CREATE INDEX IF NOT EXISTS idx_lic_member
  ON finstrategia_licenses(member_id);

PRAGMA foreign_keys = ON;

CREATE TABLE finstrategia_sso_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  consumed_by_client_id TEXT,
  request_id TEXT NOT NULL,
  created_ip_hash TEXT,
  created_user_agent_hash TEXT
);

CREATE UNIQUE INDEX idx_fssoc_code_hash
  ON finstrategia_sso_codes(code_hash);
CREATE INDEX idx_fssoc_member
  ON finstrategia_sso_codes(member_id, issued_at DESC);
CREATE INDEX idx_fssoc_expiry
  ON finstrategia_sso_codes(expires_at);

CREATE TABLE finstrategia_sso_assertion_nonces (
  jti TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_fsson_expiry
  ON finstrategia_sso_assertion_nonces(expires_at);

CREATE TABLE finstrategia_sso_audit_events (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('success','failure')),
  client_id TEXT,
  code_id TEXT,
  member_id TEXT,
  error_code TEXT,
  source_ip_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_fssae_created
  ON finstrategia_sso_audit_events(created_at DESC);
CREATE INDEX idx_fssae_request
  ON finstrategia_sso_audit_events(request_id);
CREATE INDEX idx_fssae_client_created
  ON finstrategia_sso_audit_events(client_id, created_at DESC);
CREATE INDEX idx_fssae_source_created
  ON finstrategia_sso_audit_events(source_ip_hash, created_at DESC);
