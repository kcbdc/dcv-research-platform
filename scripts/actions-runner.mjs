import {preflightD1,preflightMatrixIndexes,runnerCredentials,safeDiagnostic,RunnerError} from './lib/runner-diagnostics.mjs';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createD1Rest} from './lib/d1-rest.mjs';
import {acquireRunner,heartbeatRunner,releaseRunner} from './lib/actions-runtime.mjs';
import {scheduleAll,processJobs} from '../src/lib/orchestrator.js';
import {scheduleLab} from '../src/lib/lab.js';
import {processAutonomyTick} from '../src/lib/lab_autonomy.js';
import {readStallDiagnostics,safeJobProgress,readFailedJobClasses} from './lib/stall-diagnostics.mjs';
import {APP_VERSION} from '../src/lib/util.js';
export async function runActions(env,{seconds=240,maxJobs=5,maxCalls=220,maxRows=Infinity}={}){
 env.RUNNER_RECOVER_WORKER_JOBS=true;
 const token=await acquireRunner(env);if(!token){
   const lease=await env.DB.prepare("SELECT lease_until,updated_at,last_completed_at,jobs_completed FROM external_runner_leases WHERE id='research'").first();
   return {status:'runner_already_active',jobs:0,lease};
 }
 const started=Date.now();let completed=0,failures=0,primaryError=null,lastHeartbeat=0,skipped=0;const jobOutcomes=[];
 const beat=async()=>{if(Date.now()-lastHeartbeat>=30000){await heartbeatRunner(env,token);lastHeartbeat=Date.now();}};
 try{
  // Set-level scheduling; one claimed job at a time. The same immutable protocol/seed engine runs here.
  await beat();
  // Event-driven wakeups usually arrive with durable work already queued. In that case skip the
  // scheduler-wide project/source probes and start consuming immediately; the fallback cron will
  // still run scheduleAll when the queue is empty.
  // Run the bounded scheduler even with a backlog: deferred evidence and missing gate jobs
  // cannot depend on the queue first becoming empty. D1 throttles still defer the whole run.
  const due=await env.DB.prepare(`SELECT 1 x FROM jobs WHERE status='queued' AND run_after<=? AND type<>'refresh_validation_matrix' LIMIT 1`).bind(new Date().toISOString()).first();
  let scheduled=false;
  if(!due||env.RUNNER_FORCE_ADVANCE===true){await scheduleAll(env,{process:false});scheduled=true;}
  let auxiliaryErrors=0,autonomousHandled=false,labChecked=false;
  const labTick=async()=>{
    if(labChecked||!env.AI||seconds<180||Date.now()-started>(seconds-170)*1000||(typeof env.DB.remaining==='number'&&env.DB.remaining<150))return;
    labChecked=true;
    try{
      const a=await processAutonomyTick(env);autonomousHandled=a.status!=='idle';
      if(!autonomousHandled&&env.LAB_RUN_ON_WORKER!=='true'){const lab=await scheduleLab(env);if(lab.error)auxiliaryErrors++;}
    }catch(e){
      if(['D1_DAILY_LIMIT','D1_RATE_LIMITED'].includes(e.code)||e.message==='runner_api_budget_exhausted')throw e;
      auxiliaryErrors++;console.error(JSON.stringify({...safeDiagnostic(e),stage:'lab_tick_isolated'}));
    }
    await beat();
  };
  while(Date.now()-started<seconds*1000&&completed<maxJobs&&Number(env.DB.rowsRead||0)<maxRows&&!env.RUNNER_RATE_LIMIT_DEFERRED&&(typeof env.DB.remaining==='number'?env.DB.remaining>=60:Number(env.DB.calls||0)<maxCalls-80)){
   await beat();
   const results=await processJobs(env);
   if(!results.length){
     // Due workers, a lost atomic claim, or an unaffordable job are not proof
     // that the research scheduler has no work. Give it one bounded pass.
     if(!scheduled&&!env.RUNNER_RATE_LIMIT_DEFERRED&&!env.RUNNER_BUDGET_DEFERRED&&Date.now()-started<(seconds-1)*1000&&(typeof env.DB.remaining!=='number'||env.DB.remaining>=120)){
       await scheduleAll(env,{process:false});scheduled=true;continue;
     }
     await labTick();break;
   }
   for(const r of results){
     if(r.out?.skipped)skipped++;
     jobOutcomes.push({type:r.type,ok:r.ok,deferred:r.deferred||false,result:safeJobProgress(r.out)});
   }
   completed+=results.filter(r=>!r.deferred).length;failures+=results.filter(r=>!r.ok&&!r.deferred).length;if(results.some(r=>r.deferred&&r.reason!=='scope_changed')){env.RUNNER_BUDGET_DEFERRED=true;break;}
   if(!scheduled&&completed>=1&&Date.now()-started<(seconds-30)*1000&&(typeof env.DB.remaining!=='number'||env.DB.remaining>=120)){
     await scheduleAll(env,{process:false});scheduled=true;
   }
   if(completed>=1)await labTick();
  }
  if(typeof env.DB.remaining==='number'&&env.DB.remaining<60)env.RUNNER_BUDGET_DEFERRED=true;
  // Legacy LAB remains on the Worker; its failures must not consume core research budget.
  let progress=null;
  if(typeof env.DB.remaining!=='number'||env.DB.remaining>0){
   const result=await env.DB.batch([
    env.DB.prepare(`SELECT j.type,j.phase,j.status,COUNT(*) n FROM jobs j WHERE j.status IN ('queued','running','failed') GROUP BY j.type,j.phase,j.status`),
    env.DB.prepare(`SELECT SUM(cs.candidate_pending) pending,SUM(cs.candidate_feasible) confirmed_feasible,SUM(cs.candidate_infeasible) infeasible,SUM(MAX(cs.candidate_total-cs.candidate_pending-cs.candidate_feasible-cs.candidate_infeasible,0)) other FROM project_cycle_stats cs JOIN projects p ON p.id=cs.project_id AND p.research_cycle=cs.research_cycle`)
   ]);const c=result[1].results?.[0]||{};const candidates=[['pending',c.pending],['confirmed_feasible',c.confirmed_feasible],['infeasible',c.infeasible],['other',c.other]].filter(([,n])=>Number(n||0)>0).map(([status,n])=>({status,n:Number(n)}));progress={jobs:result[0].results||[],candidates};
  }
  if(progress&&(progress.jobs.some(j=>j.status==='failed')||!jobOutcomes.some(j=>j.type!=='refresh_validation_matrix'&&j.ok&&!j.deferred)||failures>0)){
    try{progress.failure_diagnostics=await readFailedJobClasses(env.DB);}catch(error){progress.failure_diagnostics_unavailable=safeDiagnostic(error).code;}
  }
  const pending=progress?.jobs.some(j=>j.status==='queued'||j.status==='running');
  return {status:failures?'completed_with_job_errors':env.RUNNER_RATE_LIMIT_DEFERRED?'rate_limit_deferred':env.RUNNER_BUDGET_DEFERRED?'budget_deferred':pending?'work_remaining':completed?'completed':'idle_no_claimable_jobs',jobs:completed,core_jobs:jobOutcomes.filter(j=>j.type!=='refresh_validation_matrix'&&j.ok&&!j.deferred).length,matrix_jobs:jobOutcomes.filter(j=>j.type==='refresh_validation_matrix'&&j.ok&&!j.deferred).length,skipped,job_outcomes:jobOutcomes,failures,auxiliary_errors:auxiliaryErrors,progress,d1_api_calls:env.DB.calls,d1_rows_read:Number(env.DB.rowsRead||0),elapsed_seconds:Math.round((Date.now()-started)/1000)};
 }catch(error){if(error.code==='D1_DAILY_LIMIT'){console.error(JSON.stringify({...safeDiagnostic(error),stage:'processing_jobs'}));return {status:'d1_daily_limit_deferred',jobs:completed,skipped,job_outcomes:jobOutcomes,failures,d1_api_calls:env.DB.calls,d1_rows_read:Number(env.DB.rowsRead||0)};}if(error.code==='D1_RATE_LIMITED')return {status:'rate_limit_deferred',jobs:completed,skipped,job_outcomes:jobOutcomes,failures,d1_api_calls:env.DB.calls,d1_rows_read:Number(env.DB.rowsRead||0)};if(error.message==='runner_api_budget_exhausted')return {status:'budget_deferred',jobs:completed,skipped,job_outcomes:jobOutcomes,failures,d1_api_calls:env.DB.calls,d1_rows_read:Number(env.DB.rowsRead||0)};primaryError=error;error.stage||='processing_jobs';throw error;}finally{try{if(env.DB.withControl)await env.DB.withControl(()=>releaseRunner(env,token,completed-failures));else await releaseRunner(env,token,completed-failures);}catch(error){if(primaryError||env.RUNNER_RATE_LIMIT_DEFERRED||error.code==='D1_RATE_LIMITED'||error.code==='D1_DAILY_LIMIT')console.error(JSON.stringify({...safeDiagnostic(error),stage:'release_runner_lease'}));else{error.stage='release_runner_lease';throw error;}}}
}
// v0.10.14: runner throughput is configurable (GitHub repository Variables → workflow env).
// Defaults raised from 240 s / 5 jobs / 220 D1 calls (≈5 compute jobs per run) to 840 s / 30 jobs / 900 calls.
// D1 pacing (1 call per 1.25 s) and the 429 back-off are unchanged; the run simply lasts longer when work is queued
// and still exits immediately when the queue is empty.
export function runnerLimits(e=process.env){
 const n=(v,d,lo,hi)=>{const x=Number(v);return Number.isFinite(x)&&x>0?Math.max(lo,Math.min(hi,Math.floor(x))):d;};
 // maxRows protects the D1 Free daily read allowance (5M rows/day) shared with the Worker.
 return {seconds:n(e.DCV_RUNNER_SECONDS,840,60,3300),maxJobs:n(e.DCV_RUNNER_MAX_JOBS,30,1,500),maxCalls:n(e.DCV_RUNNER_MAX_CALLS,900,100,5000),maxRows:n(e.DCV_RUNNER_MAX_ROWS,400000,10000,5000000)};
}
async function main(){
 let stage='load_configuration';try{
 const cfg=JSON.parse(fs.readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8'));
 stage='validate_secrets';
 const credentials=runnerCredentials(process.env,cfg.d1_databases[0].database_id);
 const {accountId:CF_ACCOUNT_ID,aiToken:CF_AI_API_TOKEN}=credentials;
 const limits=runnerLimits();console.log(JSON.stringify({stage:'runner_version',app_version:APP_VERSION,code_revision:process.env.GITHUB_SHA||'local',core_pipeline:cfg.vars.CORE_PIPELINE_ON_ACTIONS==='true'?'github-actions':'hybrid'}));console.log(JSON.stringify({stage:'runner_limits',...limits}));
 const DB=createD1Rest({...credentials,maxCalls:limits.maxCalls});
 stage='preflight_d1';await preflightD1(DB);await preflightMatrixIndexes(DB);console.log('D1 preflight OK: connection, required tables and hot indexes verified.');
 const env={...cfg.vars,DB,COMPUTE_EXECUTOR:'hybrid',EXTERNAL_RUNTIME:'github-actions',MAX_JOBS_PER_TICK:'1',RUNNER_CODE_REVISION:process.env.GITHUB_SHA||'local',RUNNER_FORCE_ADVANCE:process.env.DCV_DIAG_ON_STALL==='true',ECOS_API_KEY:process.env.ECOS_API_KEY,OPENFISCAL_API_KEY:process.env.OPENFISCAL_API_KEY,BOJO_API_KEY:process.env.BOJO_API_KEY,FDIC_API_KEY:process.env.FDIC_API_KEY};
 env.RUNNER_JOB_OBSERVER=(type,stage,error,out)=>console.log(JSON.stringify({stage,job_type:type,d1_api_calls:DB.calls,d1_rows_read:Number(DB.rowsRead||0),...(error?{diagnostic:safeDiagnostic(error)}:{}),...(out?{result:safeJobProgress(out)}:{})}));
 if(CF_AI_API_TOKEN)env.AI={run:async(model,input)=>{
  const r=await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${model}`,{method:'POST',headers:{authorization:`Bearer ${CF_AI_API_TOKEN}`,'content-type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(Math.min(160000,Math.max(130000,Number(env.LAB_AI_TIMEOUT_MS)||130000)))});
  const j=await r.json();if(!r.ok||j.success===false)throw new Error(`Workers AI REST failed (${r.status}): ${(j.errors||[]).map(x=>String(x.code||'')+' '+String(x.message||'').slice(0,160)).join('; ').slice(0,300)}`);return j.result;
 }};
 stage='acquire_and_process_jobs';const result={...await runActions(env,limits),app_version:APP_VERSION,code_revision:env.RUNNER_CODE_REVISION};console.log(JSON.stringify(result));
 const summary=process.env.GITHUB_STEP_SUMMARY;
 if(summary)fs.appendFileSync(summary,'## DCV compute result (v'+APP_VERSION+')\n'+'- Runner status: '+result.status+'\n- Jobs finalized by runner: '+result.jobs+' (skipped: '+(result.skipped||0)+')\n- Job failures: '+(result.failures||0)+'\n- D1 API calls: '+(result.d1_api_calls??DB.calls)+'\n- D1 rows read: '+(result.d1_rows_read??DB.rowsRead)+'\n\n~~~json\n'+JSON.stringify(result,null,2)+'\n~~~\n');
 if(!result.core_jobs||String(result.status).includes('deferred'))console.log('::warning::DCV runner status: '+result.status+'; jobs='+result.jobs+'; core_jobs='+(result.core_jobs||0)+'. A successful workflow does not imply research progress. Check the run summary.');
 // Only explicit manual runs opt into a deeper read-only snapshot to avoid
 // spending the shared daily D1 read allowance on every repeated cron HOLD.
 if(process.env.DCV_DIAG_ON_STALL==='true'&&!['d1_daily_limit_deferred','rate_limit_deferred'].includes(result.status)&&DB.remaining>=24){
   try{const snapshot=await readStallDiagnostics(DB);console.log(JSON.stringify({stage:'research_stall_snapshot',...snapshot}));if(summary)fs.appendFileSync(summary,'\n## Current D1 evidence and blockers\n~~~json\n'+JSON.stringify(snapshot,null,2)+'\n~~~\n');}
   catch(e){const d=safeDiagnostic(e);console.error(JSON.stringify({...d,stage:'stall_snapshot'}));if(summary)fs.appendFileSync(summary,'\nDiagnostic snapshot unavailable: '+d.code+'\n');}
 }
 if(result.failures)process.exitCode=1;
 }catch(error){error.stage||=stage;throw error;}
}
if(process.argv[1]===fileURLToPath(import.meta.url))main().catch(error=>{console.error('Actions runner failed: '+JSON.stringify(safeDiagnostic(error)));process.exitCode=1;});
