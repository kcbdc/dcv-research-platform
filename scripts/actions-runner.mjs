import {preflightD1,runnerCredentials,safeDiagnostic,RunnerError} from './lib/runner-diagnostics.mjs';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createD1Rest} from './lib/d1-rest.mjs';
import {acquireRunner,heartbeatRunner,releaseRunner} from './lib/actions-runtime.mjs';
import {scheduleAll,processJobs} from '../src/lib/orchestrator.js';
import {scheduleLab} from '../src/lib/lab.js';
import {processAutonomyTick} from '../src/lib/lab_autonomy.js';
export async function runActions(env,{seconds=240,maxJobs=5,maxCalls=220,maxRows=Infinity}={}){
 const token=await acquireRunner(env);if(!token)return {status:'runner_already_active',jobs:0};
 const started=Date.now();let completed=0,failures=0,primaryError=null,lastHeartbeat=0;
 const beat=async()=>{if(Date.now()-lastHeartbeat>=30000){await heartbeatRunner(env,token);lastHeartbeat=Date.now();}};
 try{
  // Set-level scheduling; one claimed job at a time. The same immutable protocol/seed engine runs here.
  await beat();
  // Event-driven wakeups usually arrive with durable work already queued. In that case skip the
  // scheduler-wide project/source probes and start consuming immediately; the fallback cron will
  // still run scheduleAll when the queue is empty.
  // Run the bounded scheduler even with a backlog: deferred evidence and missing gate jobs
  // cannot depend on the queue first becoming empty. D1 throttles still defer the whole run.
  const due=await env.DB.prepare(`SELECT 1 x FROM jobs WHERE status='queued' AND run_after<=? LIMIT 1`).bind(new Date().toISOString()).first();
  let scheduled=false;
  if(!due){await scheduleAll(env,{process:false});scheduled=true;}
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
  while(Date.now()-started<seconds*1000&&completed<maxJobs&&Number(env.DB.rowsRead||0)<maxRows&&!env.RUNNER_RATE_LIMIT_DEFERRED&&(typeof env.DB.remaining==='number'?env.DB.remaining>=60:env.DB.calls<maxCalls-80)){
   await beat();
   const results=await processJobs(env);if(!results.length){await labTick();break;}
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
  const pending=progress?.jobs.some(j=>j.status==='queued'||j.status==='running');
  return {status:failures?'completed_with_job_errors':env.RUNNER_RATE_LIMIT_DEFERRED?'rate_limit_deferred':env.RUNNER_BUDGET_DEFERRED?'budget_deferred':pending?'work_remaining':'completed',jobs:completed,failures,auxiliary_errors:auxiliaryErrors,progress,d1_api_calls:env.DB.calls,d1_rows_read:Number(env.DB.rowsRead||0),elapsed_seconds:Math.round((Date.now()-started)/1000)};
 }catch(error){if(error.code==='D1_DAILY_LIMIT'){console.error(JSON.stringify({...safeDiagnostic(error),stage:'processing_jobs'}));return {status:'d1_daily_limit_deferred',jobs:completed,failures,d1_api_calls:env.DB.calls,d1_rows_read:Number(env.DB.rowsRead||0)};}if(error.code==='D1_RATE_LIMITED')return {status:'rate_limit_deferred',jobs:completed,failures,d1_api_calls:env.DB.calls,d1_rows_read:Number(env.DB.rowsRead||0)};if(error.message==='runner_api_budget_exhausted')return {status:'budget_deferred',jobs:completed,failures,d1_api_calls:env.DB.calls,d1_rows_read:Number(env.DB.rowsRead||0)};primaryError=error;error.stage||='processing_jobs';throw error;}finally{try{if(env.DB.withControl)await env.DB.withControl(()=>releaseRunner(env,token,completed-failures));else await releaseRunner(env,token,completed-failures);}catch(error){if(primaryError||env.RUNNER_RATE_LIMIT_DEFERRED||error.code==='D1_RATE_LIMITED'||error.code==='D1_DAILY_LIMIT')console.error(JSON.stringify({...safeDiagnostic(error),stage:'release_runner_lease'}));else{error.stage='release_runner_lease';throw error;}}}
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
 const limits=runnerLimits();console.log(JSON.stringify({stage:'runner_limits',...limits}));
 const DB=createD1Rest({...credentials,maxCalls:limits.maxCalls});
 stage='preflight_d1';await preflightD1(DB);console.log('D1 preflight OK: connection and required tables verified.');
 const env={...cfg.vars,DB,COMPUTE_EXECUTOR:'hybrid',EXTERNAL_RUNTIME:'github-actions',MAX_JOBS_PER_TICK:'1',RUNNER_CODE_REVISION:process.env.GITHUB_SHA||'local',ECOS_API_KEY:process.env.ECOS_API_KEY,OPENFISCAL_API_KEY:process.env.OPENFISCAL_API_KEY,BOJO_API_KEY:process.env.BOJO_API_KEY,FDIC_API_KEY:process.env.FDIC_API_KEY};
 env.RUNNER_JOB_OBSERVER=(type,stage,error)=>console.log(JSON.stringify({stage,job_type:type,d1_api_calls:DB.calls,d1_rows_read:Number(DB.rowsRead||0),...(error?{diagnostic:safeDiagnostic(error)}:{})}));
 if(CF_AI_API_TOKEN)env.AI={run:async(model,input)=>{
  const r=await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${model}`,{method:'POST',headers:{authorization:`Bearer ${CF_AI_API_TOKEN}`,'content-type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(Math.min(160000,Math.max(130000,Number(env.LAB_AI_TIMEOUT_MS)||130000)))});
  const j=await r.json();if(!r.ok||j.success===false)throw new Error(`Workers AI REST failed (${r.status}): ${(j.errors||[]).map(x=>String(x.code||'')+' '+String(x.message||'').slice(0,160)).join('; ').slice(0,300)}`);return j.result;
 }};
 stage='acquire_and_process_jobs';const result=await runActions(env,limits);console.log(JSON.stringify(result));if(result.failures)process.exitCode=1;
 }catch(error){error.stage||=stage;throw error;}
}
if(process.argv[1]===fileURLToPath(import.meta.url))main().catch(error=>{console.error('Actions runner failed: '+JSON.stringify(safeDiagnostic(error)));process.exitCode=1;});
