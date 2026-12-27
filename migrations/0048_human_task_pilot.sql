-- Pilot of the improved human task. Deliberately separate from reviewer_trials / reviewer_observations:
-- nothing here is read by the reviewer model, gates, reports or evidence revisions.
CREATE TABLE IF NOT EXISTS human_pilots(
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  label TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  task_hash TEXT NOT NULL,
  settings_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued',
  feedback_json TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  completed_at TEXT,
  UNIQUE(project_id,label)
);
CREATE TABLE IF NOT EXISTS human_pilot_answers(
  pilot_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  phase TEXT NOT NULL,
  confidence REAL NOT NULL,
  ai_correct INTEGER NOT NULL,
  recommendation INTEGER NOT NULL,
  cue_stop INTEGER NOT NULL,
  expected_accept INTEGER,
  shown_at TEXT NOT NULL,
  human_accept INTEGER,
  response_ms INTEGER,
  answered_at TEXT,
  PRIMARY KEY(pilot_id,position)
);
