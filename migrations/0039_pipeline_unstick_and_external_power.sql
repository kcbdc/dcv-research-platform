-- v0.10.14 — pipeline unstick, human-evidence batching, FDIC cadence repair, powered external validation.
-- Additive only. No data is deleted.

-- 1) Human answers are stored immediately but advance evidence_revision once per batch window.
ALTER TABLE projects ADD COLUMN deferred_human_events INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN deferred_human_first_at TEXT;

-- 2) FDIC sources created by early builds kept the schema default cadence (60 min). With 2 CERT links per
--    tick the whole FDIC pass (financials + SOD, 16 links) restarted every ~61 minutes, i.e. ~600 FDIC
--    collections and ~600 re-ranking passes per 2 days, all inserting 0 rows. Restore the declared cadence.
UPDATE data_sources SET cadence_minutes=10080 WHERE kind='fdic_financials' AND COALESCE(cadence_minutes,0)<10080;
UPDATE data_sources SET cadence_minutes=43200 WHERE kind='fdic_sod' AND COALESCE(cadence_minutes,0)<43200;
UPDATE data_sources
   SET next_fetch_at=strftime('%Y-%m-%dT%H:%M:%fZ', datetime(last_fetched_at, '+' || cadence_minutes || ' minutes'))
 WHERE kind IN ('fdic_financials','fdic_sod') AND last_fetched_at IS NOT NULL
   AND COALESCE(json_extract(mapping_json,'$.fdic_cursor'),0)=0;
