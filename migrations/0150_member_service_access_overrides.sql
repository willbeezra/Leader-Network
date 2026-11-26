-- Member-specific service access overrides.
-- This additive table does not change package_service_access for other members.
CREATE TABLE IF NOT EXISTS member_service_access_overrides (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by TEXT,
  PRIMARY KEY (member_id, service_id)
);

CREATE INDEX IF NOT EXISTS idx_member_service_access_overrides_member
  ON member_service_access_overrides(member_id, is_enabled);
