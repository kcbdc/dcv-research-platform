-- Separate immutable autonomous research runs. Do not mutate legacy task history or research evidence.
CREATE TABLE IF NOT EXISTS lab_auto_runs(
 id TEXT PRIMARY KEY,campaign_id TEXT NOT NULL REFERENCES lab_campaigns(id),project_id TEXT NOT NULL,
 cycle INTEGER NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,settings_json TEXT NOT NULL,config_json TEXT NOT NULL,
 next_run_at TEXT NOT NULL,deadline_at TEXT NOT NULL,lease_token TEXT,lease_until TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 snapshot_json TEXT,evidence_digest TEXT,source_manifest_json TEXT,source_manifest_hash TEXT,
 call_count INTEGER NOT NULL DEFAULT 0,round INTEGER NOT NULL DEFAULT 0,package_id TEXT,last_error TEXT,
 document_hash TEXT,review_json TEXT,prep_json TEXT NOT NULL DEFAULT '{}'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_lab_auto_live ON lab_auto_runs(campaign_id) WHERE status IN ('PREPARING','RUNNING','WAIT_EVIDENCE','PAUSED','WAIT_HUMAN_REVIEW','PACKAGING');
CREATE INDEX IF NOT EXISTS idx_lab_auto_due ON lab_auto_runs(status,next_run_at);
CREATE TABLE IF NOT EXISTS lab_auto_tasks(
 run_id TEXT NOT NULL REFERENCES lab_auto_runs(id),task_key TEXT NOT NULL,role_id TEXT NOT NULL,kind TEXT NOT NULL,
 round INTEGER NOT NULL DEFAULT 0,deps_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'PENDING',
 attempts INTEGER NOT NULL DEFAULT 0,artifact_json TEXT,artifact_hash TEXT,error TEXT,started_at TEXT,completed_at TEXT,
 PRIMARY KEY(run_id,task_key)
);
CREATE TABLE IF NOT EXISTS lab_auto_events(
 id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES lab_auto_runs(id),task_key TEXT,kind TEXT NOT NULL,
 detail_json TEXT NOT NULL,created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_auto_event_run ON lab_auto_events(run_id,created_at);
CREATE TABLE IF NOT EXISTS lab_auto_objections(
 run_id TEXT NOT NULL REFERENCES lab_auto_runs(id),issue_id TEXT NOT NULL,section TEXT NOT NULL,reason TEXT NOT NULL,
 raised_by TEXT NOT NULL,status TEXT NOT NULL,response TEXT,responded_by TEXT,review_note TEXT,reviewed_by TEXT,round INTEGER NOT NULL,
 PRIMARY KEY(run_id,issue_id)
);
CREATE TABLE IF NOT EXISTS lab_auto_replays(
 run_id TEXT NOT NULL REFERENCES lab_auto_runs(id),study_hash TEXT NOT NULL,candidate_id TEXT NOT NULL,environment TEXT NOT NULL,arm TEXT NOT NULL,
 expected_hash TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'PENDING',actual_hash TEXT,code_revision TEXT,completed_at TEXT,
 PRIMARY KEY(run_id,candidate_id,environment,arm)
);
CREATE TABLE IF NOT EXISTS lab_auto_signoffs(
 id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES lab_auto_runs(id),evidence_digest TEXT NOT NULL,
 document_hash TEXT NOT NULL,source_manifest_hash TEXT NOT NULL,reviewer TEXT NOT NULL,note TEXT NOT NULL,
 decision TEXT NOT NULL,created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_auto_signoff_run ON lab_auto_signoffs(run_id,created_at DESC);
