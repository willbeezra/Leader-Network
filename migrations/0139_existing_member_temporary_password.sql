-- Schema support for notices shown to existing members.
-- The historical credential operation is intentionally excluded from public
-- source: this migration must never reset or disclose member credentials.

ALTER TABLE members ADD COLUMN legacy_password_notice_pending INTEGER NOT NULL DEFAULT 0
  CHECK (legacy_password_notice_pending IN (0,1));
ALTER TABLE members ADD COLUMN legacy_password_notice_displayed_at TEXT;

-- Existing production execution records are preserved in its private audit.
-- New accounts retain their own password and the default notice state.
