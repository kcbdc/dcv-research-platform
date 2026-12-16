import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeDb } from './helpers/d1shim.mjs';
import { deferHumanEvidence, flushDeferredHumanEvidence } from '../src/lib/evidence.js';
import { recoverStrandedCandidates, advanceInterimGates, processJobs } from '../src/lib/orchestrator.js';
import { approveProject } from '../src/lib/approve.js';
import { externalGroupEpisodes, externalPlan } from '../src/lib/compute.js';
import { refreshValidationMatrix, getValidationMatrix } from '../src/lib/validation_matrix.js';
import { collectProject } from '../src/lib/collectors.js';
import { wilson } from '../src/lib/stats.js';
import { seedProject } from './helpers/seed.mjs';
import { seedCandidates, computeCandidate } from '../src/lib/compute.js';

const now = () => new Date().toISOString();
async function base({ status = 'running' } = {}) {
  const DB = makeDb(), env = { DB };
  await DB.prepare(`INSERT INTO projects(id,name,status,current_stage,auto_run,auto_approve,created_at,updated_at,candidate_count,reviewer_obs_count,research_cycle,evidence_revision) VALUES('p','x',?,'compute',1,1,?,?,3,0,1,5)`).bind(status, now(), now()).run();
  await DB.prepare(`INSERT INTO project_config(project_id,research_question,design_json,constraints_json,benchmark_json,validation_json) VALUES('p','q','{}',?,'{}','{}')`).bind(JSON.stringify({ loss_max: .18, loss_exceed_max: .1, fp_max: .055, fn_max: .08, review_burden_max: .3, recovery_time_max: 2.5 })).run();
  return env;
}
async function cand(env, id, status) {
  await env.DB.prepare(`INSERT INTO design_candidates(id,project_id,sigma,tau,alpha,authority_k,delay_d,recovery_w,adjust_m,status,estimator,evidence_status,created_at,research_cycle,boundary_score) VALUES(?,'p',.05,0,.35,2,1,.1,.1,?,'ema','FEASIBLE',?,1,1)`).bind(id, status, now()).run();
}
async function simRun(env, cid, phase, rev, result, cycle = 0) {
  await env.DB.prepare(`INSERT INTO simulation_runs(id,project_id,candidate_id,phase,seed,n,loss_mean,loss_exceed_rate,fp_rate,fn_rate,review_burden,recovery_time,regret,result_json,created_at,evidence_revision) VALUES(?,?,?,?,1,300,0,0,0,0,0,0,NULL,?,?,?)`)
    .bind(`sim_${cid}_${phase}_${rev}`, 'p', cid, phase, JSON.stringify({ cycle, ...result }), now(), rev).run();
}

test('v0.10.14 stranded provisionally_feasible candidate is replayed from its last saved step', async () => {
  const env = await base();
  await cand(env, 'c1', 'provisionally_feasible');
  await cand(env, 'c2', 'unresolved');
  await cand(env, 'c3', 'provisionally_feasible');
  await simRun(env, 'c1', 'exploration', 3, { classification: 'FEASIBLE' });
  await simRun(env, 'c2', 'refinement', 3, { classification: 'UNRESOLVED' }, 2);
  // c3 still has an in-flight job -> must not be duplicated
  await env.DB.prepare(`INSERT INTO jobs(id,project_id,type,status,priority,payload_json,phase,run_after,created_at,updated_at) VALUES('j3','p','compute_candidate','queued',45,'{"candidate_id":"c3","phase":"confirmation","cycle":0}','confirmation',?,?,?)`).bind(now(), now(), now()).run();
  const r = await recoverStrandedCandidates(env, 'p', 1, { force: true });
  assert.equal(r.queued, 2);
  const jobs = env.DB.raw.prepare(`SELECT payload_json FROM jobs WHERE type='compute_candidate' AND id<>'j3' ORDER BY payload_json`).all().map(x => JSON.parse(x.payload_json));
  const byId = Object.fromEntries(jobs.map(j => [j.candidate_id, j]));
  assert.deepEqual([byId.c1.phase, byId.c1.cycle], ['exploration', 0]);
  assert.deepEqual([byId.c2.phase, byId.c2.cycle], ['refinement', 2]);
  assert.equal(byId.c3, undefined);
  // idempotent: a second sweep does not queue again while the replay is in flight
  assert.equal((await recoverStrandedCandidates(env, 'p', 1, { force: true })).queued, 0);
});

test('v0.10.14 interim G3 runs for the confirmed subset while other candidates explore; approval waits for the pool', async () => {
  const env = await base();
  await cand(env, 'ok', 'confirmed_feasible');
  await cand(env, 'open', 'provisionally_feasible');
  await simRun(env, 'ok', 'historical', 5, { classification: 'FEASIBLE' });
  assert.equal((await advanceInterimGates(env, 'p', 1, 5, { force: true })).interim, null, 'stress still missing');
  await simRun(env, 'ok', 'stress', 5, { classification: 'FEASIBLE' });
  assert.equal((await advanceInterimGates(env, 'p', 1, 5, { force: true })).interim, 'validate');
  assert.equal(env.DB.raw.prepare(`SELECT COUNT(*) n FROM jobs WHERE type='validate_project' AND status='queued'`).get().n, 1);
  const a = await approveProject(env, 'p');
  assert.equal(a.decision, 'HOLD'); assert.equal(a.reason, 'candidate_pool_incomplete');
});

test('v0.10.14 compute_scope_changed_during_run requeue path exists; ordinary errors still fail', async () => {
  const env = await base();
  Object.assign(env, { COMPUTE_EXECUTOR: 'github-actions', EXTERNAL_RUNTIME: 'github-actions' });
  // unknown candidate -> computeCandidate throws; emulate scope change by monkeypatching via payload phase that throws
  await env.DB.prepare(`INSERT INTO jobs(id,project_id,type,status,priority,payload_json,phase,run_after,created_at,updated_at,attempts,max_attempts) VALUES('jx','p','compute_candidate','queued',40,'{"candidate_id":"none","phase":"exploration","cycle":0}','exploration','2000-01-01T00:00:00.000Z',?,?,0,1)`).bind(now(), now()).run();
  const src = fs.readFileSync('src/lib/orchestrator.js', 'utf8');
  assert.match(src, /e\.message==='compute_scope_changed_during_run'/);
  assert.match(src, /attempts=MAX\(0,attempts-1\)[^`]*requeued_scope_changed/);
  const out = await processJobs(env);
  assert.equal(out[0].ok, false, 'ordinary errors still fail normally');
});

test('v0.10.14 human answers are batched: one evidence revision per window, not one per answer', async () => {
  const env = await base();
  env.HUMAN_EVIDENCE_BATCH_MINUTES = '360';
  for (let i = 0; i < 25; i++) {
    const r = await deferHumanEvidence(env, 'p', { detail: { observation_id: 'o' + i } });
    assert.equal(r.deferred, true); assert.equal(r.evidence_revision, 5);
  }
  let p = env.DB.raw.prepare(`SELECT evidence_revision,deferred_human_events,approval_stale FROM projects WHERE id='p'`).get();
  assert.equal(p.evidence_revision, 5); assert.equal(p.deferred_human_events, 25);
  assert.equal((await flushDeferredHumanEvidence(env)).flushed, 0, 'window not elapsed');
  env.DB.raw.prepare(`UPDATE projects SET deferred_human_first_at='2000-01-01T00:00:00.000Z'`).run();
  const f = await flushDeferredHumanEvidence(env);
  assert.equal(f.flushed, 1); assert.equal(f.projects[0].observations, 25);
  p = env.DB.raw.prepare(`SELECT evidence_revision,deferred_human_events,deferred_human_first_at FROM projects WHERE id='p'`).get();
  assert.equal(p.evidence_revision, 6); assert.equal(p.deferred_human_events, 0); assert.equal(p.deferred_human_first_at, null);
  assert.equal(env.DB.raw.prepare(`SELECT COUNT(*) n FROM jobs WHERE type='fit_reviewer'`).get().n, 1);
  // window 0 keeps the legacy immediate behaviour
  env.HUMAN_EVIDENCE_BATCH_MINUTES = '0';
  const legacy = await deferHumanEvidence(env, 'p', {});
  assert.equal(legacy.evidence_revision, 7);
});

test('v0.10.14 BIS stress subset (~21 episodes) cannot clear loss_exceed_max; the powered external plan can', () => {
  const config = { familywise_confidence: .95, multiplicity_method: 'bonferroni', family_size: 192, noninferiority: { margin: .01 } };
  const constraints = { loss_max: .18, loss_exceed_max: .1, fp_max: .055, fn_max: .08, review_burden_max: .3, recovery_time_max: 2.5 };
  const need = externalGroupEpisodes(config, constraints);
  assert.ok(need.z > 4, 'familywise z');
  assert.ok(wilson(0, 21, need.z).hi > .1, 'stress subset is structurally HOLD');
  assert.ok(wilson(0, need.zero_event_required, need.z).hi <= .1 + 1e-9, 'zero-event bound clears at the computed n');
  const scen = ['level_only', 'fast_only', 'equal_weight'].map(k => ({ key: 'official_bis_D_' + k, validation_group: 'BIS' }))
    .concat(['lcr_only', 'cet1_only', 'equal_weight'].map(k => ({ key: 'official_ecb_R_' + k, validation_group: 'ECB' })));
  const plan = externalPlan(scen, config, constraints);
  for (const g of ['BIS', 'ECB']) assert.ok(plan.meta.groups[g].episodes >= need.per_group, g);
  assert.equal(plan.schedule.length, plan.meta.groups.BIS.episodes + plan.meta.groups.ECB.episodes);
  assert.equal(plan.meta.method, 'EXTERNAL-POWER-v1');
});

test('v0.10.14 matrix: powered external run decides BIS; stress-only HOLD is labelled UNDERPOWERED', async () => {
  const env = await base();
  await cand(env, 'a', 'confirmed_feasible'); await cand(env, 'b', 'confirmed_feasible');
  const stress = { classification: 'FEASIBLE', validation_groups: { Adversarial: { classification: 'FEASIBLE' }, BIS: { classification: 'UNRESOLVED', metrics: { n: 21 } }, ECB: { classification: 'UNRESOLVED', metrics: { n: 21 } } } };
  for (const c of ['a', 'b']) { await simRun(env, c, 'confirmation', 5, { classification: 'FEASIBLE' }); await simRun(env, c, 'historical', 5, { classification: 'FEASIBLE' }); await simRun(env, c, 'stress', 5, stress); }
  await simRun(env, 'a', 'external', 5, { classification: 'FEASIBLE', external_power: { method: 'EXTERNAL-POWER-v1', per_group_target: 326 }, validation_groups: { BIS: { classification: 'FEASIBLE', metrics: { n: 327 } }, ECB: { classification: 'INFEASIBLE', metrics: { n: 327 } } } });
  await refreshValidationMatrix(env, 'p');
  const rows = Object.fromEntries(env.DB.raw.prepare(`SELECT candidate_id,bis_status,ecb_status,detail_json FROM candidate_validation_matrix`).all().map(r => [r.candidate_id, r]));
  assert.equal(rows.a.bis_status, 'PASS'); assert.equal(rows.a.ecb_status, 'FAIL');
  assert.equal(JSON.parse(rows.a.detail_json).bis.source, 'external_powered');
  assert.equal(rows.b.bis_status, 'HOLD');
  assert.equal(JSON.parse(rows.b.detail_json).bis.reason, 'UNDERPOWERED_STRESS_SUBSET');
  const vm = await getValidationMatrix(env, 'p');
  assert.equal(vm.refresh_pending, 0);
});

test('v0.10.14 matrix GET rebuilds only stale candidates, bounded per request', async () => {
  const env = await base();
  for (let i = 0; i < 6; i++) await cand(env, 'k' + i, 'confirmed_feasible');
  env.MATRIX_INLINE_REFRESH = '4';
  const first = await getValidationMatrix(env, 'p');
  assert.equal(first.refresh_pending, 2);
  const second = await getValidationMatrix(env, 'p');
  assert.equal(second.refresh_pending, 0);
  const before = env.DB.raw.prepare(`SELECT MAX(updated_at) t FROM candidate_validation_matrix`).get().t;
  await new Promise(r => setTimeout(r, 5));
  const third = await getValidationMatrix(env, 'p');
  assert.equal(third.refresh_pending, 0);
  assert.equal(env.DB.raw.prepare(`SELECT MAX(updated_at) t FROM candidate_validation_matrix`).get().t, before, 'no rebuild without new evidence');
});

test('v0.10.14 FDIC sources honour a 7/30-day cadence floor even when the row kept the 60-minute default', async () => {
  const env = await base();
  const sql = fs.readFileSync('src/lib/collectors.js', 'utf8');
  assert.match(sql, /WHEN 'fdic_sod' THEN 43200 WHEN 'fdic_financials' THEN 10080/);
  const mig = fs.readFileSync('migrations/0039_pipeline_unstick_and_external_power.sql', 'utf8');
  assert.match(mig, /cadence_minutes=10080 WHERE kind='fdic_financials'/);
  // no confirmed links -> source completes immediately (non-partial) and must be scheduled >= 7 days out
  await env.DB.prepare(`INSERT INTO data_sources(id,project_id,name,kind,url,method,headers_json,mapping_json,enabled,cadence_minutes,created_at) VALUES('fs','p','FDIC fin','fdic_financials','x','GET','{}','{}',1,60,?)`).bind(now()).run();
  await collectProject(env, 'p', { dueOnly: true });
  const next = env.DB.raw.prepare(`SELECT next_fetch_at FROM data_sources WHERE id='fs'`).get().next_fetch_at;
  assert.ok(Date.parse(next) - Date.now() > 6.9 * 86400000, next);
  // an empty due-scan writes no audit row
  const n0 = env.DB.raw.prepare(`SELECT COUNT(*) n FROM audit_log WHERE action='collect.complete'`).get().n;
  await collectProject(env, 'p', { dueOnly: true });
  assert.equal(env.DB.raw.prepare(`SELECT COUNT(*) n FROM audit_log WHERE action='collect.complete'`).get().n, n0);
});

test('v0.10.14 funnel distinguishes all-HOLD from eliminated', () => {
  const app = fs.readFileSync('public/app.js', 'utf8');
  assert.match(app, /state:pool\.length===0\?\(failN\?'zero':'hold'\)/);
  assert.match(app, /전원 보류/);
  assert.match(fs.readFileSync('public/style.css', 'utf8'), /\.funnel-step\.funnel-hold\{/);
});

test('v0.10.14 external phase runs only official scenarios with a powered per-group sample', async () => {
  const DB = makeDb(), id = await seedProject(DB, { candidates: 0, reviewer: 0, episodes: 81 });
  const d = JSON.parse(DB.raw.prepare('SELECT content_json FROM definitions').get().content_json);
  d.constraints = { loss_max: .18, loss_exceed_max: .1, fp_max: .055, fn_max: .08, review_burden_max: .3, recovery_time_max: 2.5, confidence: .95 };
  d.benchmark = { horizon: 12 }; d.validation = { exploration_n: 8, confirmation_n: 8, refinement_n: 8, robust_n: 8 };
  DB.raw.prepare('UPDATE definitions SET content_json=?').run(JSON.stringify(d));
  const env = { DB, COMPUTE_EXECUTOR: 'github-actions', EXTERNAL_RUNTIME: 'github-actions' };
  await seedCandidates(env, id);
  const ts = now();
  DB.raw.prepare(`INSERT INTO external_validation_metrics(id,project_id,connector_id,mapping_key,method_version,period,value_num,components_json,sensitivity_json,payload_json,created_at,updated_at) VALUES('m1',?,'bis_cpmi','D_CPMI','BIS-CPMI-D-v1','2024',.61,'{}',?,'{}',?,?)`).run(id, JSON.stringify({ level_only: 1, fast_only: .22, equal_weight: .61 }), ts, ts);
  const c = DB.raw.prepare('SELECT id FROM design_candidates LIMIT 1').get().id;
  await computeCandidate(env, id, c, 'external', 0);
  const row = DB.raw.prepare(`SELECT n,result_json FROM simulation_runs WHERE candidate_id=? AND phase='external'`).get(c);
  const r = JSON.parse(row.result_json);
  assert.equal(r.external_power.method, 'EXTERNAL-POWER-v1');
  assert.ok(r.validation_groups.BIS.metrics.n >= r.external_power.per_group_target);
  assert.ok(Object.keys(r.scenario_scores).every(k => /^official_bis_/.test(k)));
  assert.equal(row.n, r.validation_groups.BIS.metrics.n);
  // Worker without opt-in must not run it
  await assert.rejects(computeCandidate({ DB, COMPUTE_EXECUTOR: 'hybrid' }, id, c, 'external', 0), /compute_requires_github_actions/);
});

test('v0.10.14 end-to-end: lost confirmation jobs no longer freeze the pipeline before G3', async () => {
  const { scheduleAll } = await import('../src/lib/orchestrator.js');
  const { approvalGates } = await import('../src/lib/evidence.js');
  const DB = makeDb(), id = await seedProject(DB, { candidates: 0, reviewer: 0, episodes: 81 });
  const d = JSON.parse(DB.raw.prepare('SELECT content_json FROM definitions').get().content_json);
  d.design = { sigma: [0.03, 0.05], tau: [0], alpha: [0.35, 0.55], K: [2, 3], d: [0, 1], W: [0.12], m: [0.15], estimators: ['ema', 'kalman'], max_candidates: 12 };
  d.constraints = { loss_max: .5, loss_exceed_max: .5, fp_max: .5, fn_max: .5, review_burden_max: 1, recovery_time_max: 10, confidence: .95 };
  d.benchmark = { horizon: 10 }; d.validation = { exploration_n: 30, confirmation_n: 30, refinement_n: 30, robust_n: 30 };
  DB.raw.prepare('UPDATE definitions SET content_json=?').run(JSON.stringify(d));
  const env = { DB, COMPUTE_EXECUTOR: 'github-actions', EXTERNAL_RUNTIME: 'github-actions', RECOVERY_SWEEP_SECONDS: '0' };
  await seedCandidates(env, id);
  DB.raw.exec(`UPDATE projects SET status='running',current_stage='compute'`);
  // Run exploration only, then lose every follow-up job (what evidence-revision churn did in production).
  for (let i = 0; i < 400; i++) {
    const pending = DB.raw.prepare(`SELECT COUNT(*) n FROM design_candidates WHERE status='pending'`).get().n;
    if (!pending) break;
    DB.raw.exec(`DELETE FROM jobs WHERE type='compute_candidate' AND phase<>'exploration'`);
    DB.raw.exec(`UPDATE jobs SET run_after='2000-01-01T00:00:00.000Z'`);
    const out = await processJobs(env); if (!out.length) await scheduleAll(env, { process: false });
  }
  DB.raw.exec(`DELETE FROM jobs WHERE type='compute_candidate' AND status IN ('queued','running')`);
  const stranded = DB.raw.prepare(`SELECT COUNT(*) n FROM design_candidates WHERE status IN ('provisionally_feasible','unresolved')`).get().n;
  assert.ok(stranded > 0, 'fixture must contain stranded candidates');
  for (let i = 0; i < 900; i++) {
    DB.raw.exec(`UPDATE jobs SET run_after='2000-01-01T00:00:00.000Z' WHERE status='queued'`);
    const out = await processJobs(env); if (!out.length) await scheduleAll(env, { process: false });
    const g = await approvalGates(env, id);
    if (g.gates.find(x => x.id === 'G3').status === 'PASS') break;
  }
  assert.equal(DB.raw.prepare(`SELECT COUNT(*) n FROM design_candidates WHERE status IN ('provisionally_feasible','unresolved','pending')`).get().n, 0);
  const g = await approvalGates(env, id);
  assert.equal(g.gates.find(x => x.id === 'G3').status, 'PASS');
});

test('v0.10.14 Actions runner limits are raised and configurable', async () => {
  const { runnerLimits } = await import('../scripts/actions-runner.mjs');
  assert.deepEqual(runnerLimits({}), { seconds: 840, maxJobs: 30, maxCalls: 900, maxRows: 400000 });
  assert.deepEqual(runnerLimits({ DCV_RUNNER_SECONDS: '300', DCV_RUNNER_MAX_JOBS: '10', DCV_RUNNER_MAX_CALLS: '400' }), { seconds: 300, maxJobs: 10, maxCalls: 400, maxRows: 400000 });
  assert.deepEqual(runnerLimits({ DCV_RUNNER_SECONDS: '99999', DCV_RUNNER_MAX_JOBS: 'x' }), { seconds: 3300, maxJobs: 30, maxCalls: 900, maxRows: 400000 });
  const wf = fs.readFileSync('.github/workflows/dcv-research.yml', 'utf8');
  assert.match(wf, /timeout-minutes: 20/);
  assert.match(wf, /DCV_RUNNER_SECONDS: \$\{\{ vars\.DCV_RUNNER_SECONDS \|\| '840' \}\}/);
});

test('v0.10.14 lab self-heal: old deadline, permanent attention and daily AI quota no longer stop the lab', async () => {
  const { selfHealLabCampaigns, labDiagnosis, nextAiQuotaReset, processLabTick } = await import('../src/lib/lab.js');
  const DB = makeDb(), env = { DB, LAB_DEADLINE_AT: '2027-01-30T14:59:59.000Z' };
  const t = now();
  DB.raw.prepare(`INSERT INTO projects(id,name,status,current_stage,auto_run,auto_approve,created_at,updated_at) VALUES('p','x','running','compute',1,1,?,?)`).run(t, t);
  DB.raw.exec('PRAGMA foreign_keys=OFF');
  const ins = (id, status, deadline, cursor, updated, err = null) => DB.raw.prepare(`INSERT INTO lab_campaigns(id,project_id,status,title,starts_at,deadline_at,next_run_at,config_json,created_at,updated_at,cursor,total_tasks,last_error,error_count) VALUES(?,?,?,?,?,?,?,?,?,?,?,300,?,5)`)
    .run(id, 'p_' + id, status, 't', t, deadline, '2099-01-01T00:00:00.000Z', '{}', t, updated, cursor, err);
  ins('early', 'completed', '2026-12-10T14:59:59.000Z', 140, t);
  ins('att', 'attention', '2027-01-30T14:59:59.000Z', 50, '2026-01-01T00:00:00.000Z', 'lab_ai_timeout:120s:writer');
  ins('done', 'completed', '2026-12-10T14:59:59.000Z', 300, t);
  ins('paused', 'paused', '2026-12-10T14:59:59.000Z', 10, t);
  const r = await selfHealLabCampaigns(env);
  assert.equal(r.deadline_synced, 1); assert.equal(r.attention_resumed, 1);
  const st = Object.fromEntries(DB.raw.prepare(`SELECT id,status,deadline_at,error_count FROM lab_campaigns`).all().map(x => [x.id, x]));
  assert.equal(st.early.status, 'active'); assert.equal(st.early.deadline_at, '2027-01-30T14:59:59.000Z');
  assert.equal(st.att.status, 'active'); assert.equal(st.att.error_count, 0);
  assert.equal(st.done.status, 'completed'); assert.equal(st.paused.status, 'paused');
  assert.equal(nextAiQuotaReset(Date.parse('2026-12-16T20:00:00Z')), '2026-12-17T00:07:00.000Z');
  assert.equal(labDiagnosis({ status: 'active', cursor: 5, total_tasks: 300, last_error: 'AI_DAILY_QUOTA: 4006', next_run_at: '2099-01-01T00:00:00.000Z' }).state, 'ai_quota');
  // daily quota error schedules the next attempt at the UTC reset instead of polling every 30 min
  DB.raw.exec(`DELETE FROM lab_campaigns`);
  const { createLabCampaign } = await import('../src/lib/lab.js');
  await createLabCampaign(env, 'p');
  env.AI = { run: async () => { throw new Error('4006: you have used up your daily free allocation of 10,000 neurons'); } };
  const out = await processLabTick(env);
  assert.equal(out.status, 'rate_limited');
  const c = DB.raw.prepare(`SELECT next_run_at,last_error,status FROM lab_campaigns`).get();
  assert.match(c.last_error, /^AI_DAILY_QUOTA/); assert.equal(c.status, 'active');
  assert.equal(c.next_run_at, nextAiQuotaReset());
});

test('v0.10.14 reviewer-fit lookup uses the (project_id,action,created_at) index, not a full audit scan', async () => {
  const { LATEST_FIT_SQL, latestReviewerFit } = await import('../src/lib/db.js');
  const DB = makeDb();
  const plan = DB.raw.prepare('EXPLAIN QUERY PLAN ' + LATEST_FIT_SQL).all('p', 'p', 'p').map(x => x.detail).join(' | ');
  assert.match(plan, /idx_audit_project_action_time \(project_id=\? AND action=\?\)/);
  assert.doesNotMatch(plan, /SEARCH audit_log USING INDEX idx_audit_project \(project_id=\?\)/);
  const ins = DB.raw.prepare(`INSERT INTO audit_log(id,project_id,actor,action,entity_type,entity_id,detail_json,created_at) VALUES(?,?,?,?,?,?,?,?)`);
  ins.run('a1', 'p', 'agent', 'reviewer.fit.hold', 'p', 'p', '{"n":1}', '2026-11-01T00:00:00.000Z');
  ins.run('a2', 'p', 'agent', 'reviewer.fit.complete', 'p', 'p', '{"n":2}', '2026-11-02T00:00:00.000Z');
  ins.run('a3', 'p', 'agent', 'collect.complete', 'p', 'p', '{}', '2026-12-01T00:00:00.000Z');
  assert.equal((await latestReviewerFit({ DB }, 'p')).action, 'reviewer.fit.complete');
  const { diagnoseD1 } = await import('../scripts/lib/runner-diagnostics.mjs');
  const e = diagnoseD1(400, { success: false, errors: [{ code: 7500, message: 'D1 DB exceeded its daily rows read limit' }] });
  assert.equal(e.code, 'D1_DAILY_LIMIT');
});

test('v0.10.14b interim G3 validates robust-complete candidates even while other confirmed ones still lack runs', async () => {
  const env = await base();
  await cand(env, 'done', 'confirmed_feasible'); await cand(env, 'late', 'confirmed_feasible');
  await simRun(env, 'done', 'historical', 5, { classification: 'FEASIBLE' }); await simRun(env, 'done', 'stress', 5, { classification: 'FEASIBLE' });
  assert.equal((await advanceInterimGates(env, 'p', 1, 5, { force: true })).interim, 'validate');
  env.DB.raw.exec(`UPDATE jobs SET status='done' WHERE type='validate_project'`);
  env.DB.raw.prepare(`INSERT INTO validations(id,project_id,candidate_id,validation_type,status,result_json,created_at,evidence_revision) VALUES('v1','p','late','robust','HOLD','{}',?,5)`).run(now());
  const again = await advanceInterimGates(env, 'p', 1, 5, { force: true });
  assert.equal(again.interim, null); assert.equal(again.waiting, 'interim_validate_cooldown');
});

test('v0.10.14b /thesis is served from a background snapshot; matrix rebuild moves to a job on the Worker', async () => {
  const { serveThesis, buildThesisSnapshot } = await import('../src/lib/thesis_snapshot.js');
  const env = await base();
  await cand(env, 'm1', 'confirmed_feasible');
  const first = await serveThesis(env, 'p');
  assert.equal(first.building, true);
  assert.equal(env.DB.raw.prepare(`SELECT COUNT(*) n FROM jobs WHERE type='build_thesis_snapshot'`).get().n, 1);
  await buildThesisSnapshot(env, 'p');
  const second = await serveThesis(env, 'p');
  const parsed = JSON.parse(second.text);
  assert.equal(parsed.snapshot.stale, false); assert.ok(parsed.snapshot.built_at);
  // evidence moves -> stale snapshot still served immediately, rebuild queued
  env.DB.raw.exec(`UPDATE projects SET evidence_revision=6`);
  env.DB.raw.exec(`DELETE FROM jobs`);
  const third = await serveThesis(env, 'p');
  assert.equal(JSON.parse(third.text).snapshot.stale, true);
  assert.equal(env.DB.raw.prepare(`SELECT COUNT(*) n FROM jobs WHERE type='build_thesis_snapshot'`).get().n, 1);
  // Worker matrix GET: no inline rebuild, background job instead
  const wenv = { ...env, COMPUTE_EXECUTOR: 'hybrid' };
  const vm = await getValidationMatrix(wenv, 'p');
  assert.ok(vm.refresh_pending >= 1);
  assert.equal(env.DB.raw.prepare(`SELECT COUNT(*) n FROM candidate_validation_matrix`).get().n, 0);
  assert.equal(env.DB.raw.prepare(`SELECT COUNT(*) n FROM jobs WHERE type='refresh_validation_matrix'`).get().n, 1);
  const out = await processJobs({ ...env, COMPUTE_EXECUTOR: 'github-actions', EXTERNAL_RUNTIME: 'github-actions' });
  assert.ok(out.length >= 1);
});

test('v0.10.16 recovery sweeps are throttled durably (survive isolate restarts) and claims seek by job type', async () => {
  const { sweepDueDurable } = await import('../src/lib/orchestrator.js');
  const env = await base();
  assert.equal(await sweepDueDurable(env, 'p', 'x', 300000), true);
  // a new isolate = new in-memory store; emulate by a fresh env object wrapping a different DB handle on the same data
  const env2 = { DB: { ...env.DB, prepare: env.DB.prepare, batch: env.DB.batch, raw: env.DB.raw } };
  assert.equal(await sweepDueDurable(env2, 'p', 'x', 300000), false, 'D1 row blocks the second isolate');
  env.DB.raw.exec(`UPDATE maintenance_sweeps SET last_at='2000-01-01T00:00:00.000Z'`);
  const env3 = { DB: { ...env.DB, prepare: env.DB.prepare, batch: env.DB.batch, raw: env.DB.raw } };
  assert.equal(await sweepDueDurable(env3, 'p', 'x', 300000), true);
  const plan = env.DB.raw.prepare(`EXPLAIN QUERY PLAN SELECT * FROM jobs INDEXED BY idx_jobs_status_type_run WHERE status='queued' AND run_after<=? AND type IN ('advance_project','validate_project') ORDER BY priority`).all('z').map(x => x.detail).join('|');
  assert.match(plan, /idx_jobs_status_type_run \(status=\? AND type=\? AND run_after<\?\)/);
  const src = fs.readFileSync('src/lib/orchestrator.js', 'utf8');
  assert.doesNotMatch(src.slice(src.indexOf('export async function recoverStrandedCandidates'), src.indexOf('// v0.10.14 — rolling')), /SELECT COUNT\(\*\) FROM jobs f WHERE/);
});
