-- Append-only research conclusions are independent of operational authorization.
CREATE TABLE IF NOT EXISTS human_analysis_snapshots (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, research_cycle INTEGER NOT NULL,
 evidence_revision INTEGER NOT NULL, metadata_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS human_analysis_snapshot_parts (
 snapshot_id TEXT NOT NULL, part INTEGER NOT NULL, rows_json TEXT NOT NULL,
 PRIMARY KEY(snapshot_id,part)
);
CREATE TABLE IF NOT EXISTS research_outcomes (
 project_id TEXT NOT NULL, research_cycle INTEGER NOT NULL, evidence_revision INTEGER NOT NULL,
 outcome_json TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(project_id,research_cycle,evidence_revision)
);
-- Preserve jobs and historical errors; change only their taxonomy.
UPDATE jobs SET status='superseded',locked_at=NULL WHERE status='failed' AND last_error='superseded_by_evidence_revision';
-- Retry the old FAIL gate without deleting or changing a single observation.
UPDATE projects SET reviewer_hold_marker=NULL WHERE reviewer_hold_marker IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM reviewer_models m WHERE m.project_id=projects.id AND m.research_cycle=projects.research_cycle AND m.evidence_revision=projects.evidence_revision);
-- Index the independent input identity used to reuse robust runs.
CREATE INDEX IF NOT EXISTS idx_runs_dependency ON simulation_runs(candidate_id,phase,json_extract(result_json,'$.input_dependency_hash'));
-- Legacy draft generation sometimes set report_ready without approval.
UPDATE projects SET status='running',current_stage='validate' WHERE status='report_ready'
 AND NOT EXISTS(SELECT 1 FROM approvals a WHERE a.project_id=projects.id AND a.research_cycle=projects.research_cycle AND a.evidence_revision=projects.evidence_revision AND a.stale_at IS NULL);
-- Also recover legacy terminal flags specifically where a current-cycle human FAIL halted analysis.
UPDATE projects SET status='running',current_stage='validate',reviewer_hold_marker=NULL
 WHERE status='complete'
 AND NOT EXISTS(SELECT 1 FROM approvals a WHERE a.project_id=projects.id AND a.research_cycle=projects.research_cycle AND a.evidence_revision=projects.evidence_revision AND a.stale_at IS NULL)
 AND EXISTS(SELECT 1 FROM audit_log l WHERE l.project_id=projects.id AND l.action='reviewer.fit.fail' AND json_valid(l.detail_json) AND json_extract(l.detail_json,'$.cycle')=projects.research_cycle AND json_extract(l.detail_json,'$.revision')=projects.evidence_revision);
