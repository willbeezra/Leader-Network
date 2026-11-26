-- Forward-only ledger for purchases and paid renewals. No historic counters are rewritten.
CREATE TABLE IF NOT EXISTS bv_events (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  package_order_id TEXT NOT NULL REFERENCES package_orders(id),
  renewal_id TEXT UNIQUE REFERENCES subscription_renewals(id),
  bv_amount REAL NOT NULL CHECK(bv_amount > 0),
  period TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','completed','cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_bv_events_pending ON bv_events(status, created_at);
CREATE INDEX IF NOT EXISTS idx_bv_events_order ON bv_events(package_order_id);

CREATE TABLE IF NOT EXISTS bv_attributions (
  event_id TEXT NOT NULL REFERENCES bv_events(id),
  ancestor_id TEXT NOT NULL REFERENCES members(id),
  side TEXT NOT NULL CHECK(side IN ('L','R')),
  bv_amount REAL NOT NULL CHECK(bv_amount > 0),
  period TEXT NOT NULL,
  reversed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY(event_id, ancestor_id)
);
CREATE INDEX IF NOT EXISTS idx_bv_attributions_ancestor ON bv_attributions(ancestor_id, period);

-- SQLite triggers guarantee one counter increment per unique attribution, including
-- concurrent retries and partial ancestor-chain failures. ROOT is included in ledger.
CREATE TRIGGER IF NOT EXISTS bv_attribution_credit AFTER INSERT ON bv_attributions
BEGIN
  SELECT RAISE(ABORT, 'BV event not pending or order not validated') WHERE
    (SELECT e.status FROM bv_events e WHERE e.id=NEW.event_id)!='pending'
    OR (SELECT po.status FROM package_orders po JOIN bv_events e ON e.package_order_id=po.id
        WHERE e.id=NEW.event_id)!='validated'
    OR EXISTS (SELECT 1 FROM bv_events e JOIN subscription_renewals sr ON sr.id=e.renewal_id
      WHERE e.id=NEW.event_id AND sr.status NOT IN ('paid_wallet','paid_cb','trio_confirmed'));
  UPDATE members SET
    left_bv_total = left_bv_total + CASE WHEN NEW.side='L' THEN NEW.bv_amount ELSE 0 END,
    right_bv_total = right_bv_total + CASE WHEN NEW.side='R' THEN NEW.bv_amount ELSE 0 END,
    left_bv_monthly = left_bv_monthly + CASE WHEN NEW.side='L' AND NEW.period=strftime('%Y-%m','now','+4 hours') THEN NEW.bv_amount ELSE 0 END,
    right_bv_monthly = right_bv_monthly + CASE WHEN NEW.side='R' AND NEW.period=strftime('%Y-%m','now','+4 hours') THEN NEW.bv_amount ELSE 0 END,
    updated_at=datetime('now') WHERE id=NEW.ancestor_id;
  INSERT INTO bv_logs (id,member_id,source_member_id,bv_amount,bv_type,package_order_id,propagated,period)
    SELECT 'bve-'||NEW.event_id||'-'||NEW.ancestor_id, NEW.ancestor_id,
           e.member_id, NEW.bv_amount, 'propagated', e.package_order_id, 1, NEW.period
    FROM bv_events e JOIN members m ON m.id=NEW.ancestor_id
    WHERE e.id=NEW.event_id AND m.unique_id != 'ROOT';
  INSERT INTO rank_queue (id,member_id,trigger_event,status)
    SELECT lower(hex(randomblob(16))), NEW.ancestor_id, 'bv_propagation', 'pending'
    FROM members m WHERE m.id=NEW.ancestor_id AND m.unique_id != 'ROOT';
END;

-- Fast Start remains a separate sponsor-only balance; the deterministic new
-- log key prevents two concurrent activation retries from incrementing it twice.
CREATE TRIGGER IF NOT EXISTS bv_fast_start_credit_once AFTER INSERT ON bv_logs
WHEN NEW.bv_type='fast_start_contribution' AND NEW.id LIKE 'fs-%'
BEGIN
  UPDATE members SET fast_start_bv=fast_start_bv+NEW.bv_amount,updated_at=datetime('now')
  WHERE id=NEW.member_id;
END;

CREATE TRIGGER IF NOT EXISTS bv_attribution_reverse AFTER UPDATE OF reversed_at ON bv_attributions
WHEN OLD.reversed_at IS NULL AND NEW.reversed_at IS NOT NULL
BEGIN
  UPDATE members SET
    left_bv_total=MAX(0,left_bv_total-CASE WHEN OLD.side='L' THEN OLD.bv_amount ELSE 0 END),
    right_bv_total=MAX(0,right_bv_total-CASE WHEN OLD.side='R' THEN OLD.bv_amount ELSE 0 END),
    left_bv_monthly=MAX(0,left_bv_monthly-CASE WHEN OLD.side='L' AND OLD.period=strftime('%Y-%m','now','+4 hours') THEN OLD.bv_amount ELSE 0 END),
    right_bv_monthly=MAX(0,right_bv_monthly-CASE WHEN OLD.side='R' AND OLD.period=strftime('%Y-%m','now','+4 hours') THEN OLD.bv_amount ELSE 0 END),
    updated_at=datetime('now') WHERE id=OLD.ancestor_id;
  DELETE FROM bv_logs WHERE id='bve-'||OLD.event_id||'-'||OLD.ancestor_id;
  INSERT INTO rank_queue (id,member_id,trigger_event,status)
    SELECT lower(hex(randomblob(16))), OLD.ancestor_id, 'bv_reversal', 'pending'
    FROM members m WHERE m.id=OLD.ancestor_id AND m.unique_id != 'ROOT';
END;
