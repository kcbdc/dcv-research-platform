-- Reconcile existing hot indexes if an older deployment ledger marked them
-- applied without the actual indexes. Idempotent, index-only; no data changes.
CREATE INDEX IF NOT EXISTS idx_audit_project_action_time ON audit_log(project_id,action,created_at);
CREATE INDEX IF NOT EXISTS idx_runs_project_candidate_phase_created ON simulation_runs(project_id,candidate_id,phase,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_project_revision_phase ON simulation_runs(project_id,evidence_revision,phase,candidate_id);
CREATE INDEX IF NOT EXISTS idx_validations_candidate_revision_type_created ON validations(candidate_id,evidence_revision,validation_type,created_at DESC,status);
