-- One-time data fix: from ~2026-12-31 15:51:30 UTC the Marstek cloud account
-- started returning the new Venus E 3.0 (SN HVE362264004348, cloud name «Zal Venus E 3.0»)
-- as the first VNSE3-0 match. Polls wrote that unit under device_id = 'marstek'.
-- Those rows belong to device_id = 'marstek2' («Марстек 2»).
--
-- power_status does NOT store SN/devid, so we reassign by time window:
--   lower: 2026-12-31 15:51:30 UTC (inclusive)
--   upper: UTC_TIMESTAMP() at migration run (exclusive) — so after deploy the new
--          code can write the original unit under 'marstek' without those rows
--          being moved.
--
-- Applied automatically once at process startup via db.runStartupMigrations()
-- and recorded in schema_migrations (id = '012_reassign_marstek2_history').
-- Safe to re-run: no-op when already recorded; UPDATE is idempotent after move.
--
-- Manual equivalent (if needed):

CREATE TABLE IF NOT EXISTS schema_migrations (
    id VARCHAR(128) NOT NULL,
    applied_at DATETIME NOT NULL COMMENT 'UTC when migration finished',
    PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
COMMENT='Applied one-time SQL/data migrations';

-- Skip if already applied:
-- SELECT 1 FROM schema_migrations WHERE id = '012_reassign_marstek2_history';

UPDATE power_status
SET device_id = 'marstek2',
    device_name = 'Марстек 2'
WHERE device_id = 'marstek'
  AND `timestamp` >= '2026-12-31 15:51:30'
  AND `timestamp` < UTC_TIMESTAMP();

UPDATE power_status
SET device_name = 'Марстек'
WHERE device_id = 'marstek'
  AND (device_name IS NULL OR device_name <> 'Марстек');

-- daily_stats (optional / may be empty): UNIQUE(date, device_id)
DELETE ds FROM daily_stats ds
INNER JOIN daily_stats other
  ON other.date = ds.date AND other.device_id = 'marstek2'
WHERE ds.device_id = 'marstek'
  AND ds.date >= '2026-12-31';

UPDATE daily_stats
SET device_id = 'marstek2',
    device_name = 'Марстек 2'
WHERE device_id = 'marstek'
  AND date >= '2026-12-31';

INSERT INTO schema_migrations (id, applied_at)
VALUES ('012_reassign_marstek2_history', UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE id = id;
