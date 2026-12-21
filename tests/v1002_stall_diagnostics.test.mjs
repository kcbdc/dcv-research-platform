import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import {advanceProject} from '../src/lib/orchestrator.js';
import {enqueue,claimJobs} from '../src/lib/db.js';
import {runActions} from '../scripts/actions-runner.mjs';
import {readStallDiagnostics,safeJobProgress} from '../scripts/lib/stall-diagnostics.mjs';
const now=()=>new Date().toISOString();
async function fixture(){
 const DB=makeDb(),id=await seedProject(DB,{candidates:2,reviewer:0,episodes:0});
 DB.raw.exec("DELETE FROM validations; DELETE FROM simulation_runs; DELETE FROM jobs; DELETE FROM approvals; UPDATE projects SET status='running',research_cycle=24,evidence_revision=4025; UPDATE design_candidates SET research_cycle=24,status='confirmed_feasible',evidence_status='FEASIBLE'");
 DB.raw.exec("UPDATE project_cycle_stats SET candidate_total=2,candidate_feasible=2,candidate_active=0,candidate_pending=0,candidate_infeasible=0 WHERE research_cycle=24");
 return {DB,id};
}
const addRobust=(DB,id)=>{for(const c of ['cand_0','cand_1']){
 for(const phase of ['historical','stress'])DB.raw.prepare("INSERT INTO simulation_runs(id,project_id,candidate_id,phase,seed,n,result_json,created_at,evidence_revision) VALUES(?,?,?,?,1,300,?,?,4025)").run(c+'_'+phase,id,c,phase,JSON.stringify({classification:'FEASIBLE'}),now());
 DB.raw.prepare("INSERT INTO validations(id,project_id,candidate_id,validation_type,status,result_json,created_at,evidence_revision) VALUES(?,?,?,'robust','CONFIRM','{}',?,4025)").run(c+'v',id,c,now());
}};
test('positive stale active counter with zero pending does not keep a finished candidate pool in compute',async()=>{
 const {DB,id}=await fixture();addRobust(DB,id);
 DB.raw.exec("UPDATE project_cycle_stats SET candidate_active=11,candidate_pending=0 WHERE research_cycle=24");
 const result=await advanceProject({DB,RECOVERY_SWEEP_SECONDS:'0'},id);
 assert.equal(DB.raw.prepare("SELECT candidate_active FROM project_cycle_stats WHERE research_cycle=24").get().candidate_active,0);
 assert.equal(result.stage,'human_review');
 assert.ok(DB.raw.prepare("SELECT 1 FROM jobs WHERE type='fit_reviewer' AND status='queued'").get());
});
test('current registered human sample HOLD is not cleared or converted to a pass',async()=>{
 const {DB,id}=await fixture();addRobust(DB,id);
 DB.raw.exec("UPDATE projects SET reviewer_hold_marker=''");
 DB.raw.prepare("INSERT INTO audit_log(id,project_id,actor,action,detail_json,created_at) VALUES('hold',?,'agent','reviewer.fit.hold',?,?)").run(id,JSON.stringify({cycle:24,revision:4025,reason:'human_sample_or_interval_incomplete',gate:{participants:{observed:12,required:32,pass:false}}}),now());
 const result=await advanceProject({DB},id);
 assert.equal(result.waiting,'no_new_reviewer_observations');
 assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM jobs WHERE type='fit_reviewer'").get().n,0);
 const diag=await readStallDiagnostics(DB);
 assert.ok(diag.projects[0].blockers.includes('CURRENT_HUMAN_SAMPLE_HOLD'));
 assert.equal(diag.projects[0].latest_fit_audit.sample_gate.participants.observed,12);
});
test('Actions recovers aged Worker-only job, but fresh setup job stays on normal Worker lane',async()=>{
 const {DB,id}=await fixture(),env={DB,COMPUTE_EXECUTOR:'hybrid',EXTERNAL_RUNTIME:'github-actions',RUNNER_RECOVER_WORKER_JOBS:true};
 const old=await enqueue(env,id,'measure_project',{},30),fresh=await enqueue(env,id,'seed_candidates',{},35);
 DB.raw.prepare("UPDATE jobs SET created_at='2000-01-01T00:00:00.000Z' WHERE id=?").run(old);
 const claimed=await claimJobs(env,2);
 assert.deepEqual(claimed.map(x=>x.id),[old]);
 assert.equal(DB.raw.prepare("SELECT status FROM jobs WHERE id=?").get(fresh).status,'queued');
});
test('only fresh Worker work due does not suppress Actions scheduler when it has no claim',async()=>{
 const {DB,id}=await fixture();
 await enqueue({DB},id,'seed_candidates',{},10);
 // Exercise the first claim returning empty, then the scheduler enqueuing advance.
 let scheduled=false,attempt=0;
 const wrapped={...DB,calls:0,prepare(sql){if(sql.includes("UPDATE jobs SET priority=90"))scheduled=true;if(sql.includes("SELECT * FROM jobs INDEXED BY"))attempt++;return DB.prepare(sql);}};
 const r=await runActions({DB:wrapped,COMPUTE_EXECUTOR:'hybrid',EXTERNAL_RUNTIME:'github-actions'},{seconds:60,maxJobs:1,maxCalls:900});
 assert.equal(scheduled,true);assert.ok(attempt>=2);assert.equal(r.jobs,1);
});
test('read-only diagnosis exposes scope, due/running counts, stale HOLD and incomplete evidence without raw error or payload',async()=>{
 const {DB,id}=await fixture();addRobust(DB,id);
 DB.raw.exec("UPDATE projects SET reviewer_hold_marker=''");
 DB.raw.prepare("INSERT INTO audit_log(id,project_id,actor,action,detail_json,created_at) VALUES('old',?,'agent','reviewer.fit.hold',?,?)").run(id,JSON.stringify({cycle:23,revision:4024,reason:'human_sample_or_interval_incomplete'}),now());
 await enqueue({DB},id,'fit_reviewer',{secret:'DO_NOT_LOG'},60);
 DB.raw.exec("UPDATE jobs SET last_error='D1_RATE_LIMITED DO_NOT_LOG'");
 const before=DB.raw.prepare("SELECT * FROM jobs").all();
 const result=await readStallDiagnostics(DB);const d=result.projects[0];
 assert.equal(d.scope.cycle,24);assert.equal(d.scope.revision,4025);
 assert.ok(d.blockers.includes('STALE_OR_UNPROVEN_REVIEWER_HOLD'));
 assert.ok(d.blockers.includes('CURRENT_REVIEWER_MODEL_MISSING'));
 assert.equal(d.queued_running_failed[0].due,1);
 assert.equal(d.queued_running_failed[0].error_class,'D1_RATE_LIMITED');
 assert.doesNotMatch(JSON.stringify(result),/DO_NOT_LOG/);
 assert.deepEqual(DB.raw.prepare("SELECT * FROM jobs").all(),before);
 assert.deepEqual(safeJobProgress({status:'HOLD',reason:'human_sample_or_interval_incomplete',model:{secret:'DO_NOT_LOG'}}),{status:'HOLD',reason:'human_sample_or_interval_incomplete'});
});
test('runner active lease is visible without lease token',async()=>{
 const {DB}=await fixture();
 DB.raw.prepare("INSERT INTO external_runner_leases(id,token,lease_until,updated_at) VALUES('research','DO_NOT_LOG',?,?)").run(new Date(Date.now()+60000).toISOString(),now());
 const r=await runActions({DB,COMPUTE_EXECUTOR:'hybrid',EXTERNAL_RUNTIME:'github-actions'});
 assert.equal(r.status,'runner_already_active');assert.equal(r.jobs,0);assert.ok(r.lease.lease_until);assert.doesNotMatch(JSON.stringify(r),/DO_NOT_LOG/);
});
test('absent materialized candidate row is rebuilt from persisted candidates, not treated as a missing definition',async()=>{
 const {DB,id}=await fixture();addRobust(DB,id);
 DB.raw.exec("DELETE FROM project_cycle_stats WHERE research_cycle=24");
 const result=await advanceProject({DB},id);
 assert.equal(result.stage,'human_review');
 assert.equal(DB.raw.prepare("SELECT candidate_total FROM project_cycle_stats WHERE research_cycle=24").get().candidate_total,2);
});
test('terminal report flag cannot suppress recovery of unresolved candidates',async()=>{
 const {DB,id}=await fixture();
 DB.raw.exec("UPDATE projects SET status='report_ready'; UPDATE design_candidates SET status='unresolved';");
 const {scheduleAll}=await import('../src/lib/orchestrator.js');
 await scheduleAll({DB},{process:false});
 assert.ok(DB.raw.prepare("SELECT 1 FROM jobs WHERE type='advance_project'").get());
 const r=await advanceProject({DB,RECOVERY_SWEEP_SECONDS:'0'},id);
 assert.notEqual(r.stage,'complete');
 assert.equal(DB.raw.prepare("SELECT status FROM projects WHERE id=?").get(id).status,'running');
});
test('public health endpoint includes actual version without DB or authentication',async()=>{
 const worker=(await import('../src/index.js')).default;
 const res=await worker.fetch(new Request('https://example.test/api/health'),{},{});
 const {APP_VERSION}=await import('../src/lib/util.js');assert.equal((await res.json()).version,APP_VERSION);
});
test('manual Actions execution bypasses the periodic advance cooldown, not scientific gating',async()=>{
 const {DB,id}=await fixture();addRobust(DB,id);
 DB.raw.prepare("INSERT INTO maintenance_sweeps(project_id,name,last_at) VALUES(?,'advance_tick',?)").run(id,now());
 const r=await runActions({DB,COMPUTE_EXECUTOR:'hybrid',EXTERNAL_RUNTIME:'github-actions',RUNNER_FORCE_ADVANCE:true},{seconds:60,maxJobs:2,maxCalls:900});
 assert.ok(r.jobs>=1);
 assert.ok(r.job_outcomes.some(x=>x.type==='advance_project'));
 assert.ok(DB.raw.prepare("SELECT 1 FROM jobs WHERE type='fit_reviewer'").get());
 assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM reviewer_models").get().n,0);
});
test('a per-query exceeded limit is not silently treated as the daily quota',async()=>{
 const {diagnoseD1}=await import('../scripts/lib/runner-diagnostics.mjs');
 assert.equal(diagnoseD1(400,{errors:[{message:'D1 DB exceeded maximum query execution time'}]}).code,'D1_REQUEST_FAILED');
 assert.equal(diagnoseD1(400,{errors:[{message:'D1 DB exceeded its daily rows read limit'}]}).code,'D1_DAILY_LIMIT');
});
