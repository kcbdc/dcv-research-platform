-- Independent registered studies, immutable content-addressed dependency inputs, and append-only policy decisions.
CREATE TABLE IF NOT EXISTS boundary_inputs (
 project_id TEXT NOT NULL, input_hash TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(project_id,input_hash)
);
CREATE TABLE IF NOT EXISTS boundary_studies (
 project_id TEXT NOT NULL, study_hash TEXT NOT NULL, research_cycle INTEGER NOT NULL, evidence_revision INTEGER NOT NULL,
 spec_json TEXT NOT NULL, human_input_hash TEXT, human_revision INTEGER, execution_code_revision TEXT, created_at TEXT NOT NULL,
 PRIMARY KEY(project_id,study_hash)
);
CREATE INDEX IF NOT EXISTS idx_boundary_studies_latest ON boundary_studies(project_id,created_at DESC);
CREATE TABLE IF NOT EXISTS boundary_tasks (
 project_id TEXT NOT NULL, study_hash TEXT NOT NULL, candidate_id TEXT NOT NULL, environment TEXT NOT NULL,
 arm TEXT NOT NULL, result_json TEXT, code_revision TEXT, result_hash TEXT, completed_at TEXT,
 PRIMARY KEY(project_id,study_hash,candidate_id,environment,arm)
);
CREATE TABLE IF NOT EXISTS boundary_policy_reviews (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, study_hash TEXT NOT NULL, candidate_id TEXT,
 decision TEXT NOT NULL, reviewer TEXT NOT NULL, rationale TEXT NOT NULL, basis_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_boundary_policy_latest ON boundary_policy_reviews(project_id,study_hash,created_at DESC);
