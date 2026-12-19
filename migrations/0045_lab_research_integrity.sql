-- Preserve the historical campaign, documents and task results. Separate rebuild and review records.
ALTER TABLE lab_campaigns ADD COLUMN rebuild_requested INTEGER NOT NULL DEFAULT 0;
ALTER TABLE lab_campaigns ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS lab_research_work(
 campaign_id TEXT NOT NULL REFERENCES lab_campaigns(id), evidence_digest TEXT NOT NULL, work_key TEXT NOT NULL, role_id TEXT NOT NULL,
 title TEXT NOT NULL,status TEXT NOT NULL,reason TEXT NOT NULL,dependencies_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
 PRIMARY KEY(campaign_id,evidence_digest,work_key)
);
CREATE INDEX IF NOT EXISTS idx_lab_work_digest ON lab_research_work(campaign_id,evidence_digest,status);
CREATE TABLE IF NOT EXISTS lab_claim_reviews(
 campaign_id TEXT NOT NULL REFERENCES lab_campaigns(id), evidence_digest TEXT NOT NULL, task_seq INTEGER NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL,
 audit_json TEXT NOT NULL,created_at TEXT NOT NULL, PRIMARY KEY(campaign_id,evidence_digest,task_seq,attempt)
);
CREATE TABLE IF NOT EXISTS lab_objections(
 id TEXT PRIMARY KEY,campaign_id TEXT NOT NULL REFERENCES lab_campaigns(id),evidence_digest TEXT NOT NULL,
 work_key TEXT NOT NULL,raised_by TEXT NOT NULL,assigned_role TEXT NOT NULL,reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'OPEN',
 response TEXT, responded_by TEXT, reviewed_by TEXT,review_note TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_objection_scope ON lab_objections(campaign_id,evidence_digest,status);
CREATE TRIGGER IF NOT EXISTS lab_campaign_state_version AFTER UPDATE OF status,lease_token,lease_until,next_run_at,cursor,completed_tasks,failed_tasks,package_revision,last_error,rebuild_requested,config_json ON lab_campaigns
BEGIN UPDATE lab_campaigns SET state_version=state_version+1 WHERE id=NEW.id; END;
CREATE TRIGGER IF NOT EXISTS lab_task_state_version AFTER UPDATE OF status,attempts,summary,error ON lab_tasks
BEGIN UPDATE lab_campaigns SET state_version=state_version+1 WHERE id=NEW.campaign_id; END;
CREATE TABLE IF NOT EXISTS lab_substantive_reviews(
 id TEXT PRIMARY KEY,campaign_id TEXT NOT NULL REFERENCES lab_campaigns(id),evidence_digest TEXT NOT NULL,document_hash TEXT NOT NULL,
 reviewer TEXT NOT NULL,note TEXT NOT NULL,decision TEXT NOT NULL,created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_substantive_scope ON lab_substantive_reviews(campaign_id,evidence_digest,created_at DESC);
CREATE TABLE IF NOT EXISTS lab_recovery_events(
 id TEXT PRIMARY KEY,campaign_id TEXT NOT NULL REFERENCES lab_campaigns(id),old_cursor INTEGER NOT NULL,new_cursor INTEGER NOT NULL,
 prior_failed_json TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL
);
