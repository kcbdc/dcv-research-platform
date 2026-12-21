// Strictly read-only operational aggregates. Never select raw trial data, participant
// identifiers, source URLs/keys, job payloads, lease tokens or raw error bodies.
import {latestReviewerFit} from '../../src/lib/db.js';
import {safeJson,nowIso} from '../../src/lib/util.js';
import {WORKER_FAST_JOB_TYPES} from '../../src/lib/db.js';
const rows=r=>r?.results||[];
const asNumber=n=>Number(n||0);
const safeEnum=(v)=>typeof v==='string'&&/^[A-Za-z0-9_ .:-]{1,100}$/.test(v)?v:null;
export function safeJobProgress(out){
 if(!out||typeof out!=='object')return null;
 const result={};
 for(const k of ['status','stage','waiting','reason','skipped','interim','phase','job_type','fit_status','performance_status']){
   const value=safeEnum(out[k]);if(value!==null)result[k]=value;
 }
 for(const k of ['queued','active','total','inserted','empiricalRows','robust_queued','stranded_recovered','external_queued','remaining','rows','participants','n','confirmed','rejected','hold','screened']){
   if(typeof out[k]==='number'&&Number.isFinite(out[k]))result[k]=out[k];
 }
 if(out.outcome?.status)result.outcome_status=safeEnum(out.outcome.status);
 if(out.outcome?.deployment_eligibility)result.deployment_eligibility=safeEnum(out.outcome.deployment_eligibility);
 if(typeof out.stats_repaired==='boolean')result.stats_repaired=out.stats_repaired;
 if(out.gate)result.sample_gate=sampleGate(out.gate);
 return result;
}
function sampleGate(gate){
 const r={};
 for(const k of ['participants','correct_trials','wrong_trials','discrimination']){
  const g=gate?.[k];if(!g)continue;
  r[k]={pass:g.pass===true};
  for(const v of ['observed','required','estimate','minimum_effect'])if(typeof g[v]==='number')r[k][v]=g[v];
  if(g.ci95)r[k].ci95={lo:g.ci95.lo??null,hi:g.ci95.hi??null};
 }
 return r;
}
const ERROR_CLASS=`CASE
 WHEN last_error LIKE '%D1_DAILY_LIMIT%' THEN 'D1_DAILY_LIMIT'
 WHEN last_error LIKE '%D1_RATE_LIMITED%' OR last_error LIKE '%rate_limit%' OR last_error LIKE '%429%' THEN 'D1_RATE_LIMITED'
 WHEN last_error LIKE '%stale_lock%' THEN 'STALE_LOCK'
 WHEN last_error LIKE '%CPU%' OR last_error LIKE '%exceeded resource%' THEN 'WORKER_RESOURCE_LIMIT'
 WHEN last_error LIKE '%D1_REQUEST_FAILED%' OR last_error LIKE '%D1 request failed%' OR last_error LIKE '%D1_ERROR%' THEN 'D1_REQUEST_FAILED'
 WHEN last_error LIKE '%no such index%' THEN 'D1_HOT_INDEX_MISSING'
 WHEN last_error LIKE '%scope_changed%' OR last_error LIKE '%superseded%' THEN 'SCOPE_CHANGED'
 WHEN last_error LIKE '%api_budget%' THEN 'API_BUDGET'
 WHEN last_error LIKE '%protocol_%' THEN 'PROTOCOL'
 WHEN last_error LIKE '%522%' THEN 'UPSTREAM_522'
 WHEN last_error LIKE '%no such%' OR last_error LIKE '%D1_SCHEMA_MISSING%' THEN 'SCHEMA'
 WHEN last_error IS NOT NULL THEN 'OTHER_ERROR' ELSE NULL END`;
export async function readStallDiagnostics(DB,{limit=8}={}){
 const now=nowIso();
 const projects=await DB.prepare(`SELECT p.id,p.auto_run,p.status,p.current_stage,p.research_cycle cycle,p.evidence_revision revision,p.human_freeze,
 p.reviewer_obs_count observations,p.reviewer_participant_count participants,
 p.reviewer_last_observed_at,CASE WHEN p.reviewer_hold_marker IS NOT NULL AND p.reviewer_hold_marker=COALESCE(p.reviewer_last_observed_at,'') THEN 1 ELSE 0 END marker_matches,
 cs.candidate_total,cs.candidate_active,cs.candidate_pending,cs.candidate_feasible,cs.candidate_infeasible,cs.simulation_total,cs.latest_simulation_at
 FROM projects p LEFT JOIN project_cycle_stats cs ON cs.project_id=p.id AND cs.research_cycle=p.research_cycle
 ORDER BY p.auto_run DESC,p.updated_at DESC LIMIT ?`).bind(Math.min(20,Math.max(1,limit))).all();
 const lease=await DB.prepare("SELECT lease_until,updated_at,last_completed_at,jobs_completed FROM external_runner_leases WHERE id='research'").first();
 const report={generated_at:now,lease:lease||null,projects:[]};
 for(const p of rows(projects)){
  const {id,cycle,revision}=p;
  const r=await DB.batch([
   DB.prepare(`SELECT status,COUNT(*) n FROM design_candidates WHERE project_id=? AND research_cycle=? GROUP BY status`).bind(id,cycle),
   DB.prepare(`SELECT r.phase,COUNT(*) batches,COUNT(DISTINCT r.candidate_id) candidates,COUNT(DISTINCT CASE WHEN c.status='confirmed_feasible' THEN r.candidate_id END) confirmed_candidates,MAX(r.created_at) last_at
     FROM simulation_runs r JOIN design_candidates c ON c.id=r.candidate_id WHERE r.project_id=? AND c.research_cycle=? AND r.evidence_revision=? GROUP BY r.phase`).bind(id,cycle,revision),
   DB.prepare(`SELECT v.validation_type,v.status,COUNT(DISTINCT v.candidate_id) n FROM validations v JOIN design_candidates c ON c.id=v.candidate_id
     WHERE v.project_id=? AND c.research_cycle=? AND v.evidence_revision=? AND NOT EXISTS(SELECT 1 FROM validations x WHERE x.project_id=v.project_id AND x.candidate_id=v.candidate_id AND x.validation_type=v.validation_type AND x.evidence_revision=v.evidence_revision AND (x.created_at>v.created_at OR (x.created_at=v.created_at AND x.id>v.id))) GROUP BY v.validation_type,v.status`).bind(id,cycle,revision),
   DB.prepare(`SELECT type,phase,status,COUNT(*) n,SUM(CASE WHEN status='queued' AND julianday(run_after)<=julianday(?) THEN 1 ELSE 0 END) due,MIN(run_after) next_at,MIN(locked_at) oldest_lock,MAX(updated_at) last_update,${ERROR_CLASS} error_class FROM jobs WHERE project_id=? AND status IN ('queued','running','failed') GROUP BY type,phase,status,error_class`).bind(now,id),
   DB.prepare(`SELECT type,phase,status,attempts,updated_at,${ERROR_CLASS} error_class FROM jobs WHERE project_id=? ORDER BY created_at DESC LIMIT 12`).bind(id),
   DB.prepare(`SELECT created_at,json_extract(model_json,'$.fit_status') fit_status,json_extract(model_json,'$.performance_status') performance_status,json_extract(model_json,'$.deployment_eligible') deployment_eligible,json_extract(model_json,'$.participants') participants,json_extract(model_json,'$.n') observations FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1`).bind(id,cycle,revision),
   DB.prepare(`SELECT s.connector_id,CASE WHEN s.last_status LIKE 'retry:%' THEN 'RETRY' WHEN s.last_status LIKE 'degraded:%' THEN 'DEGRADED' WHEN s.last_status='ok' THEN 'OK' WHEN s.last_status LIKE 'partial:%' THEN 'PARTIAL' WHEN s.last_status LIKE 'error:%' THEN 'ERROR' ELSE 'OTHER_OR_PENDING' END status,s.last_fetched_at,s.next_fetch_at,s.last_record_count,
      (SELECT CASE WHEN q.status='ok' THEN 'OK' WHEN q.error_text LIKE '%HTTP_522%' THEN 'UPSTREAM_522' WHEN q.error_text LIKE '%FETCH_TIMEOUT%' THEN 'UPSTREAM_TIMEOUT' WHEN q.status='error' THEN 'OTHER_ERROR' ELSE 'RUNNING' END FROM official_source_sync_runs q WHERE q.project_id=s.project_id AND q.source_id=s.id ORDER BY q.started_at DESC LIMIT 1) latest_sync_code
      FROM data_sources s WHERE s.project_id=? AND s.enabled=1 ORDER BY s.connector_id LIMIT 30`).bind(id),
   DB.prepare(`SELECT created_at,json_extract(outcome_json,'$.status') status,json_extract(outcome_json,'$.deployment_eligibility') deployment_eligibility FROM research_outcomes WHERE project_id=? AND research_cycle=? AND evidence_revision=?`).bind(id,cycle,revision)
  ]);
  const fit=await latestReviewerFit({DB},id),detail=safeJson(fit?.detail_json,{});
  const fitAudit=fit?{action:safeEnum(fit.action),cycle:detail.cycle??null,revision:detail.revision??null,reason:safeEnum(detail.reason),sample_gate:sampleGate(detail.gate||detail.sample_gate)}:null;
  const currentHold=!!p.marker_matches&&fitAudit?.action==='reviewer.fit.hold'&&Number(fitAudit.cycle)===cycle&&Number(fitAudit.revision)===revision&&fitAudit.reason==='human_sample_or_interval_incomplete';
  const jobs=rows(r[3]),actual=rows(r[0]),model=rows(r[5])[0]||null,outcome=rows(r[7])[0]||null;
  const active=actual.filter(a=>['pending','unresolved','provisionally_feasible'].includes(a.status)).reduce((n,a)=>n+asNumber(a.n),0);
  const confirmed=asNumber(actual.find(a=>a.status==='confirmed_feasible')?.n);
  const runCounts=Object.fromEntries(rows(r[1]).map(a=>[a.phase,asNumber(a.confirmed_candidates)]));
  const due=jobs.filter(j=>j.status==='queued').reduce((n,j)=>n+asNumber(j.due),0);
  const running=jobs.filter(j=>j.status==='running').reduce((n,j)=>n+asNumber(j.n),0);
  const dueWorkerOnly=jobs.filter(j=>j.status==='queued'&&WORKER_FAST_JOB_TYPES.includes(j.type)).reduce((n,j)=>n+asNumber(j.due),0);
  let blockers=[];
  if(!p.auto_run)blockers.push('AUTO_RUN_DISABLED');
  if(p.human_freeze)blockers.push('HUMAN_CYCLE_FROZEN');
  if(p.candidate_active==null||asNumber(p.candidate_active)!==active||asNumber(p.candidate_feasible)!==confirmed)blockers.push('CANDIDATE_CACHE_MISMATCH');
  if(currentHold)blockers.push('CURRENT_HUMAN_SAMPLE_HOLD');
  else if(p.marker_matches&&!model)blockers.push('STALE_OR_UNPROVEN_REVIEWER_HOLD');
  if(confirmed&&!model&&!currentHold)blockers.push('CURRENT_REVIEWER_MODEL_MISSING');
  if(confirmed>asNumber(runCounts.historical)||confirmed>asNumber(runCounts.stress))blockers.push('ROBUST_RUNS_INCOMPLETE');
  if(model&&confirmed>asNumber(runCounts.recompute))blockers.push('RECOMPUTE_RUNS_INCOMPLETE');
  if(dueWorkerOnly&&due===dueWorkerOnly)blockers.push('ONLY_WORKER_SETUP_JOBS_DUE');
  if(running)blockers.push('JOBS_RUNNING_CHECK_OLDEST_LOCK');
  if(!due&&!running&&jobs.some(j=>j.status==='queued'))blockers.push('JOBS_WAITING_UNTIL_RUN_AFTER');
  if(!due&&!running&&!outcome&&!currentHold&&p.auto_run)blockers.push('NO_DUE_JOBS_CHECK_SCHEDULER');
  if(outcome)blockers.push('CURRENT_RESEARCH_OUTCOME_RECORDED');
  report.projects.push({project_id:id,scope:p,actual_candidates:actual,current_runs:rows(r[1]),current_validations:rows(r[2]),reviewer_model:model,latest_fit_audit:fitAudit,queued_running_failed:jobs,recent_jobs:rows(r[4]),sources:rows(r[6]),outcome,blockers});
 }
 return report;
}

// Bounded aggregate of persisted failed-job classes; no raw error text/parameters.
export async function readFailedJobClasses(DB){
 const r=await DB.prepare(`SELECT type,phase,${ERROR_CLASS} error_class,COUNT(*) n,MAX(updated_at) latest_failure FROM jobs WHERE status='failed' GROUP BY type,phase,error_class ORDER BY latest_failure DESC LIMIT 40`).all();
 return rows(r);
}
