// v0.10.14 — thesis data snapshot (see migration 0041).
import { one, run, enqueueOnce } from './db.js';
import { buildThesisData } from './thesis.js';

export async function thesisFingerprint(env, projectId) {
  const r = await one(env.DB, `SELECT p.research_cycle c, p.evidence_revision v, COALESCE(p.reviewer_obs_count,0) h,
      (SELECT MAX(created_at) FROM simulation_runs WHERE project_id=p.id) sr,
      (SELECT MAX(created_at) FROM validations WHERE project_id=p.id) va,
      (SELECT MAX(created_at) FROM reviewer_models WHERE project_id=p.id) rm,
      (SELECT MAX(created_at) FROM research_outcomes WHERE project_id=p.id) ro
    FROM projects p WHERE p.id=?`, [projectId]);
  if (!r) throw new Error('project_not_found');
  return { cycle: Number(r.c || 1), revision: Number(r.v || 0), fingerprint: [r.c, r.v, r.h, r.sr || '', r.va || '',r.rm||'',r.ro||''].join('|') };
}

export async function buildThesisSnapshot(env, projectId) {
  const fp = await thesisFingerprint(env, projectId);
  const data = await buildThesisData(env, projectId);
  const text = JSON.stringify(data), ts = new Date().toISOString();
  await run(env.DB, `INSERT INTO thesis_snapshots(project_id,research_cycle,evidence_revision,fingerprint,data_json,bytes,built_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(project_id) DO UPDATE SET research_cycle=excluded.research_cycle,evidence_revision=excluded.evidence_revision,fingerprint=excluded.fingerprint,data_json=excluded.data_json,bytes=excluded.bytes,built_at=excluded.built_at`,
    [projectId, fp.cycle, fp.revision, fp.fingerprint, text, text.length, ts]);
  return { project_id: projectId, bytes: text.length, built_at: ts, cycle: fp.cycle, revision: fp.revision };
}

// Serve the stored snapshot without parsing it. Rebuild in the background when the evidence moved:
// immediately for a new cycle/revision, otherwise at most every THESIS_SNAPSHOT_MIN_AGE_MINUTES (default 30),
// so continuous compute does not rebuild the aggregate after every single run.
export async function serveThesis(env, projectId, { force = false } = {}) {
  let snap = null;
  try { snap = await one(env.DB, `SELECT research_cycle,evidence_revision,fingerprint,built_at,bytes FROM thesis_snapshots WHERE project_id=?`, [projectId]); }
  catch (e) { if (!/no such table/i.test(String(e?.message || e))) throw e; snap = undefined; }
  if (snap === undefined || String(env.THESIS_INLINE || '') === 'true') return { inline: await buildThesisData(env, projectId) };
  const fp = await thesisFingerprint(env, projectId);
  const minAge = Math.max(0, Number(env.THESIS_SNAPSHOT_MIN_AGE_MINUTES ?? 30)) * 60000;
  const changed = !snap || snap.fingerprint !== fp.fingerprint;
  const epochChanged = !snap || Number(snap.research_cycle) !== fp.cycle || Number(snap.evidence_revision) !== fp.revision;
  const old = !snap || Date.now() - Date.parse(snap.built_at) >= minAge;
  let queued = false;
  if (force || (changed && (epochChanged || old))) { await enqueueOnce(env, projectId, 'build_thesis_snapshot', {}, 85); queued = true; }
  if (!snap) return { building: true, queued };
  const row = await one(env.DB, `SELECT data_json FROM thesis_snapshots WHERE project_id=?`, [projectId]);
  const meta = { built_at: snap.built_at, research_cycle: Number(snap.research_cycle), evidence_revision: Number(snap.evidence_revision), stale: changed, rebuild_queued: queued };
  const body = String(row?.data_json || '{}');
  return { text: body.startsWith('{') && body.length > 2 ? `{"snapshot":${JSON.stringify(meta)},${body.slice(1)}` : body, meta };
}
