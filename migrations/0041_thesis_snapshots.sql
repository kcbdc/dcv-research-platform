-- v0.10.14 — precomputed thesis data. GET /thesis used to rebuild an ~830 KB aggregate (thousands of D1 rows,
-- every result_json parsed) inside the request, exceeding the Workers CPU limit (intermittent 503, figure
-- preview failure). The aggregate is now built by a background job and served as stored text.
CREATE TABLE IF NOT EXISTS thesis_snapshots (
  project_id TEXT PRIMARY KEY,
  research_cycle INTEGER NOT NULL,
  evidence_revision INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  data_json TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  built_at TEXT NOT NULL,
  FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
);
