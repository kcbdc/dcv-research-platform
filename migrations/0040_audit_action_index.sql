-- v0.10.14 — index for "latest audit row of action X" lookups (reviewer fit, sensitivity flags).
-- Without it each validation-matrix refresh walked the project's whole audit_log (~53k rows), i.e. ~50k D1
-- rows read per compute job, which can exhaust the D1 Free daily read allowance (5M rows) within one day.
-- Additive only: no audit rows are modified or removed.
CREATE INDEX IF NOT EXISTS idx_audit_project_action_time ON audit_log(project_id, action, created_at);
