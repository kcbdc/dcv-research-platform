import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import {advanceInterimGates,advanceProject,ensureReviewerFit,processJobs,scheduleAll} from '../src/lib/orchestrator.js';
import {approvalGates} from '../src/lib/evidence.js';
import {claimJobs,enqueue} from '../src/lib/db.js';
import {enableOfficialConnector,collectDueOfficialSources,collectOfficialSource} from '../src/lib/official_sources.js';
import {refreshValidationMatrix,getValidationMatrix} from '../src/lib/validation_matrix.js';
import {runActions} from '../scripts/actions-runner.mjs';
const now=()=>new Date().toISOString();
async function fixture(){
 const DB=makeDb(),id=await seedProject(DB,{candidates:2,reviewer:0,episodes:0});
 DB.raw.exec("DELETE FROM validations; DELETE FROM simulation_runs; DELETE FROM jobs; DELETE FROM approvals; UPDATE projects SET status='running',research_cycle=24,evidence_revision=4025; UPDATE design_candidates SET research_cycle=24,status='confirmed_feasible',evidence_status='FEASIBLE'");
 const env={DB,RECOVERY_SWEEP_SECONDS:'0'};
 const sim=(cid,phase,rev=4025)=>DB.raw.prepare("INSERT INTO simulation_runs(id,project_id,candidate_id,phase,seed,n,result_json,created_at,evidence_revision) VALUES(?,?,?,?,1,300,?,?,?)").run(cid+'_'+phase,id,cid,phase,JSON.stringify({classification:'FEASIBLE'}),now(),rev);
 const val=(cid,status,reason)=>DB.raw.prepare("INSERT INTO validations(id,project_id,candidate_id,validation_type,status,result_json,created_at,evidence_revision) VALUES(?,?,?,'robust',?,?,?,4025)").run(cid+'_robust',id,cid,status,JSON.stringify({reason}),now());
 const model=()=>DB.raw.prepare("INSERT INTO reviewer_models(id,project_id,version,model_json,created_at,research_cycle,evidence_revision) VALUES('rm',?,1,?,?,24,4025)").run(id,JSON.stringify({n:3000,fit_status:'FITTED',performance_status:'FAIL',deployment_eligible:false}),now());
 return {DB,id,env,sim,val,model};
}
test('current validated subset repairs a lost fit job, without duplicate fit jobs',async()=>{
 const {DB,id,env,sim,val}=await fixture();for(const phase of ['historical','stress'])sim('cand_0',phase);
 val('cand_0','CONFIRM','all_robust_phases_confirmed');
 assert.equal((await advanceInterimGates(env,id,24,4025,{force:true})).interim,'fit_reviewer');
 assert.equal((await advanceInterimGates(env,id,24,4025,{force:true})).interim,null);
 assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM jobs WHERE type='fit_reviewer'").get().n,1);
});
test('current sample HOLD is respected; missing or stale HOLD audit cannot suppress fit',async()=>{
 const {DB,id,env}=await fixture();
 DB.raw.exec("UPDATE projects SET reviewer_hold_marker=''");
 const log=(cycle,rev)=>DB.raw.prepare("INSERT INTO audit_log(id,project_id,actor,action,detail_json,created_at) VALUES(?,?,'agent','reviewer.fit.hold',?,?)").run('audit'+rev,id,JSON.stringify({cycle,revision:rev,reason:'human_sample_or_interval_incomplete'}),now());
 log(24,4025);assert.equal((await ensureReviewerFit(env,id,24,4025)).status,'sample_hold');
 DB.raw.exec("DELETE FROM audit_log WHERE action='reviewer.fit.hold'");log(24,4024);
 assert.equal((await ensureReviewerFit(env,id,24,4025)).status,'queued');
});
test('G4 FAIL fitted model still schedules recomputation, not repeated model fitting or approval',async()=>{
 const {DB,id,env,sim,val,model}=await fixture();
 for(const cid of ['cand_0','cand_1']){for(const phase of ['historical','stress'])sim(cid,phase);val(cid,'CONFIRM','all_robust_phases_confirmed');}model();
 assert.equal((await approvalGates(env,id)).gates.find(x=>x.id==='G4').status,'FAIL');
 assert.equal((await advanceInterimGates(env,id,24,4025,{force:true})).interim,'recompute');
 assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM jobs WHERE type='fit_reviewer'").get().n,0);
 await processJobs(env);
 assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM jobs WHERE phase='recompute' AND status='queued'").get().n,2);
 assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM jobs WHERE type='approve_project'").get().n,0);
 assert.match(fs.readFileSync('public/app.js','utf8'),/FITTED · FAIL/);
});
test('a prior incomplete robust verdict is revalidated once actual runs arrive',async()=>{
 const {DB,id,env,sim,val}=await fixture();
 for(const phase of ['historical','stress'])sim('cand_0',phase);val('cand_0','HOLD','incomplete');
 env.INTERIM_VALIDATE_MINUTES='0';
 assert.equal((await advanceInterimGates(env,id,24,4025,{force:true})).interim,'validate');
});
test('report-ready with fitted negative model and missing recomputes remains recoverable',async()=>{
 const {DB,id,env,sim,val,model}=await fixture();
 for(const cid of ['cand_0','cand_1']){for(const phase of ['historical','stress'])sim(cid,phase);val(cid,'CONFIRM','all_robust_phases_confirmed');}model();
 DB.raw.exec("UPDATE projects SET status='report_ready'");
 await scheduleAll(env,{process:false});
 assert.ok(DB.raw.prepare("SELECT 1 FROM jobs WHERE type='advance_project'").get());
 assert.notEqual((await advanceProject(env,id)).stage,'complete');
});
test('an aged reviewer fit cannot starve behind exploration',async()=>{
 const {DB,id,env}=await fixture();
 env.COMPUTE_EXECUTOR='hybrid';env.EXTERNAL_RUNTIME='github-actions';
 await enqueue(env,id,'compute_candidate',{candidate_id:'cand_0',phase:'exploration'},40);
 await enqueue(env,id,'fit_reviewer',{},60);
 DB.raw.exec("UPDATE jobs SET created_at='2000-01-01T00:00:00.000Z'");
 assert.equal((await claimJobs(env,1))[0].type,'fit_reviewer');
});
test('BOJO 522 -> retry via Actions; final page restores regular cadence, no duplicate refresh',async()=>{
 const {DB,id,env}=await fixture();Object.assign(env,{COMPUTE_EXECUTOR:'hybrid',BOJO_API_KEY:'test'});
 await enableOfficialConnector(env,id,'bojo_openapi',{query:{bsnsyear:'2025',numOfRows:1}});
 const src=()=>DB.raw.prepare("SELECT * FROM data_sources WHERE connector_id='bojo_openapi'").get();
 const old=globalThis.fetch;let calls=0,fail=true;
 globalThis.fetch=async()=>{calls++;return fail?new Response('gateway timeout',{status:522}):Response.json({response:{header:{resultCode:'00'},body:{pageNo:1,numOfRows:1,totalCount:1,items:{item:{REALM_CODE:'010',SECT_CODE:'011',BSNSYEAR:'2025',BGAMT:'123'}}}}});};
 try{
   assert.equal((await collectOfficialSource(env,id,src())).degraded,true);assert.equal(calls,1);
   DB.raw.prepare("UPDATE data_sources SET next_fetch_at=?").run(new Date(Date.now()-60000).toISOString()); 
   assert.equal((await collectDueOfficialSources(env,{projectId:id})).processed,0);
   fail=false;
   const r=await collectDueOfficialSources({...env,EXTERNAL_RUNTIME:'github-actions'},{projectId:id});
   assert.equal(r.attempted[0].ok,true);
   assert.ok(Date.parse(src().next_fetch_at)>Date.now()+23*3600000);
   assert.equal((await collectDueOfficialSources(env,{projectId:id})).processed,0);
   assert.equal(src().last_record_count,1);
 }finally{globalThis.fetch=old;}
});
test('frozen same-cycle confirmation survives human revision change without importing old historical/stress',async()=>{
 const {id,env,sim}=await fixture();sim('cand_0','confirmation',4024);sim('cand_0','historical',4024);
 await refreshValidationMatrix(env,id);const vm=await getValidationMatrix(env,id);
 const row=vm.rows.find(x=>x.candidate_id==='cand_0');
 assert.equal(row.synthetic_status,'PASS');assert.equal(row.historical_status,'NA');assert.equal(row.human_status,'HOLD');
});
test('AI lab schema/processing exception after a core job does not block subsequent core jobs',async()=>{
 const {DB,id}=await fixture();
 await enqueue({DB},id,'fit_reviewer',{research_cycle:23,evidence_revision:4024},1);
 await enqueue({DB},id,'fit_reviewer',{research_cycle:23,evidence_revision:4024},2);
 const wrapped={...DB,calls:0,prepare(sql){if(sql.startsWith('UPDATE lab_auto_runs SET lease_token='))throw Error('injected auxiliary error');return DB.prepare(sql);}};
 const result=await runActions({DB:wrapped,EXTERNAL_RUNTIME:'github-actions',COMPUTE_EXECUTOR:'github-actions',AI:{},LAB_RUN_ON_WORKER:'true'},{seconds:200,maxJobs:2,maxCalls:900});
 assert.equal(result.jobs,2);assert.equal(result.auxiliary_errors,1);assert.equal(result.failures,0);
});
test('aged shared recompute/finalize work wakes GitHub even when there is no heavy job',async()=>{
 const {DB,id}=await fixture();
 const {githubRunnerStatus,dispatchGithubActionsIfNeeded}=await import('../src/lib/github_dispatch.js');
 await enqueue({DB},id,'finalize_recompute',{},80);
 DB.raw.exec("UPDATE jobs SET created_at='2000-01-01T00:00:00.000Z'");
 let dispatches=0;const env={DB,COMPUTE_EXECUTOR:'hybrid',GITHUB_ACTIONS_TOKEN:'test',GITHUB_OWNER:'test',GITHUB_REPO:'test',GITHUB_FETCH:async()=>{dispatches++;return new Response(null,{status:204});}};
 assert.equal((await githubRunnerStatus(env)).heavy_due,1);
 assert.equal((await dispatchGithubActionsIfNeeded(env)).status,'dispatched');
 assert.equal(dispatches,1);
});

test('actual recompute HOLD supersedes an old incomplete HOLD placeholder',async()=>{
 const {DB,id,env,sim,val,model}=await fixture();
 const {finalizeRecompute}=await import('../src/lib/recompute.js');model();val('cand_0','CONFIRM','all_robust_phases_confirmed');
 sim('cand_0','recompute');
 DB.raw.exec("UPDATE simulation_runs SET result_json='{\"classification\":\"UNRESOLVED\",\"reviewer_model_id\":\"rm\"}' WHERE phase='recompute'");
 DB.raw.prepare("INSERT INTO validations(id,project_id,candidate_id,validation_type,status,result_json,created_at,evidence_revision) VALUES('placeholder',?,'cand_0','human_recompute','HOLD','{}','2000-01-01T00:00:00.000Z',4025)").run(id);
 await finalizeRecompute(env,id);
 const latest=DB.raw.prepare("SELECT status,result_json FROM validations WHERE candidate_id='cand_0' AND validation_type='human_recompute' ORDER BY created_at DESC LIMIT 1").get();
 assert.equal(latest.status,'HOLD');assert.equal(JSON.parse(latest.result_json).classification,'UNRESOLVED');
});
