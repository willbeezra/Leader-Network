-- Mise à jour ciblée des seuls seuils BV par jambe utilisés par :
-- 1) le statut de rang à vie (min_bv_leg),
-- 2) la qualification mensuelle Leadership (min_monthly_bv_leg).
-- Directs, packages, primes, plafonds, commissions et bonus restent inchangés.

CREATE TABLE rank_bv_threshold_guard_0134 (
  id INTEGER PRIMARY KEY CHECK(id=1),
  rank_count INTEGER NOT NULL CHECK(rank_count=11),
  invalid_current_values INTEGER NOT NULL CHECK(invalid_current_values=0),
  checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO rank_bv_threshold_guard_0134(id,rank_count,invalid_current_values)
SELECT 1,COUNT(*),SUM(CASE
  WHEN rank_name='Administrator' AND min_bv_leg=400 AND min_monthly_bv_leg=400 THEN 0
  WHEN rank_name='Manager' AND min_bv_leg=2000 AND min_monthly_bv_leg=2000 THEN 0
  WHEN rank_name='Captain' AND min_bv_leg=6000 AND min_monthly_bv_leg=6000 THEN 0
  WHEN rank_name='Leader' AND min_bv_leg=12500 AND min_monthly_bv_leg=12500 THEN 0
  WHEN rank_name='Mentor' AND min_bv_leg=35000 AND min_monthly_bv_leg=35000 THEN 0
  WHEN rank_name='Superviseur' AND min_bv_leg=80000 AND min_monthly_bv_leg=80000 THEN 0
  WHEN rank_name='Executive' AND min_bv_leg=170000 AND min_monthly_bv_leg=170000 THEN 0
  WHEN rank_name='President' AND min_bv_leg=350000 AND min_monthly_bv_leg=350000 THEN 0
  WHEN rank_name='Director' AND min_bv_leg=700000 AND min_monthly_bv_leg=700000 THEN 0
  WHEN rank_name='Boss' AND min_bv_leg=1400000 AND min_monthly_bv_leg=1400000 THEN 0
  WHEN rank_name='Visionary' AND min_bv_leg=2800000 AND min_monthly_bv_leg=2800000 THEN 0
  ELSE 1 END)
FROM rank_config;

CREATE TABLE rank_bv_threshold_changes_0134 (
  rank_name TEXT PRIMARY KEY,
  previous_lifetime_bv REAL NOT NULL,
  previous_monthly_bv REAL NOT NULL,
  new_lifetime_bv REAL NOT NULL,
  new_monthly_bv REAL NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
INSERT INTO rank_bv_threshold_changes_0134
  (rank_name,previous_lifetime_bv,previous_monthly_bv,new_lifetime_bv,new_monthly_bv)
SELECT rank_name,min_bv_leg,min_monthly_bv_leg,
 CASE rank_name
  WHEN 'Administrator' THEN 300 WHEN 'Manager' THEN 1500
  WHEN 'Captain' THEN 4000 WHEN 'Leader' THEN 8000
  WHEN 'Mentor' THEN 25000 WHEN 'Superviseur' THEN 50000
  WHEN 'Executive' THEN 100000 WHEN 'President' THEN 200000
  WHEN 'Director' THEN 500000 WHEN 'Boss' THEN 1000000
  WHEN 'Visionary' THEN 2000000 END,
 CASE rank_name
  WHEN 'Administrator' THEN 300 WHEN 'Manager' THEN 1500
  WHEN 'Captain' THEN 4000 WHEN 'Leader' THEN 8000
  WHEN 'Mentor' THEN 25000 WHEN 'Superviseur' THEN 50000
  WHEN 'Executive' THEN 100000 WHEN 'President' THEN 200000
  WHEN 'Director' THEN 500000 WHEN 'Boss' THEN 1000000
  WHEN 'Visionary' THEN 2000000 END
FROM rank_config;

UPDATE rank_config SET
 min_bv_leg=CASE rank_name
  WHEN 'Administrator' THEN 300 WHEN 'Manager' THEN 1500
  WHEN 'Captain' THEN 4000 WHEN 'Leader' THEN 8000
  WHEN 'Mentor' THEN 25000 WHEN 'Superviseur' THEN 50000
  WHEN 'Executive' THEN 100000 WHEN 'President' THEN 200000
  WHEN 'Director' THEN 500000 WHEN 'Boss' THEN 1000000
  WHEN 'Visionary' THEN 2000000 END,
 min_monthly_bv_leg=CASE rank_name
  WHEN 'Administrator' THEN 300 WHEN 'Manager' THEN 1500
  WHEN 'Captain' THEN 4000 WHEN 'Leader' THEN 8000
  WHEN 'Mentor' THEN 25000 WHEN 'Superviseur' THEN 50000
  WHEN 'Executive' THEN 100000 WHEN 'President' THEN 200000
  WHEN 'Director' THEN 500000 WHEN 'Boss' THEN 1000000
  WHEN 'Visionary' THEN 2000000 END
WHERE rank_name IN ('Administrator','Manager','Captain','Leader','Mentor','Superviseur',
 'Executive','President','Director','Boss','Visionary');

CREATE TRIGGER rank_bv_guard_no_update_0134 BEFORE UPDATE ON rank_bv_threshold_guard_0134
BEGIN SELECT RAISE(ABORT,'Rank BV threshold guard is immutable'); END;
CREATE TRIGGER rank_bv_guard_no_delete_0134 BEFORE DELETE ON rank_bv_threshold_guard_0134
BEGIN SELECT RAISE(ABORT,'Rank BV threshold guard is immutable'); END;
CREATE TRIGGER rank_bv_changes_no_update_0134 BEFORE UPDATE ON rank_bv_threshold_changes_0134
BEGIN SELECT RAISE(ABORT,'Rank BV threshold history is immutable'); END;
CREATE TRIGGER rank_bv_changes_no_delete_0134 BEFORE DELETE ON rank_bv_threshold_changes_0134
BEGIN SELECT RAISE(ABORT,'Rank BV threshold history is immutable'); END;
