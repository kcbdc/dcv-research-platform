-- v0.10.16 — durable throttle for recovery sweeps. Worker isolates are short-lived, so an in-memory
-- "last ran" timestamp did not survive between Cron invocations and the sweeps ran every minute.
CREATE TABLE IF NOT EXISTS maintenance_sweeps (
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY(project_id, name)
);

-- Worker lanes claim by job type; seek those types instead of walking every queued heavy job.
CREATE INDEX IF NOT EXISTS idx_jobs_status_type_run ON jobs(status, type, run_after);
