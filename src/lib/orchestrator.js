import {executeAutoReplay} from './lab_auto_replay.js';
import {executeBoundaryTask} from './human_boundary.js';
import {finishResearchOutcome} from './research_outcome.js';
import {executeFinal} from './research_final.js';
import { claimJobs, finishJob, enqueue, enqueueOnce, enqueueMany, pruneJobs, wakeDueJobs, all, one, run, audit, latestReviewerFit, corePipelineOnActions } from './db.js';
import { nowIso, safeJson } from './util.js';
import { ensureFrozenProtocol } from './rigor.js';
import { defineProject } from './define.js';
import { collectProject } from './collectors.js';
import { measureProject } from './measure.js';
import { seedCandidates, computeCandidate, enqueueRobustValidation, enqueueExternalValidation } from './compute.js';
import { validateProject } from './validate.js';
import { fitReviewerModel } from './reviewer.js';
import { enqueueRecompute, finalizeRecompute } from './recompute.js';
import { approveProject } from './approve.js';
import { generateReport } from './report.js';
import { compareStudy } from './crosscase.js';
import { refitEmpiricalCalibration, seedBundledEmpiricalPanel } from './empirical.js';
import { approvalGates, registerEvidence, isHumanFrozen, flushDeferredHumanEvidence } from './evidence.js';
import {syncReplicationStatus} from './replication.js';
import { githubRunnerStatus } from './github_dispatch.js';
import { buildThesisSnapshot } from './thesis_snapshot.js';
import { refreshValidationMatrix, staleMatrixCandidates } from './validation_matrix.js';

// phase 컬럼(마이그레이션 0007)과 (project_id,type,status,phase) 인덱스로 존재 여부만 확인한다.
// 이전: 해당 프로젝트의 queued/running 행을 전부 읽어 JS 에서 payload_json 을 파싱.
async function jobExists(env,projectId,type,phase=null){
  const r=phase
    ? await one(env.DB,`SELECT 1 x FROM jobs WHERE project_id=? AND type=? AND status IN ('queued','running') AND phase=? LIMIT 1`,[projectId,type,phase])
    : await one(env.DB,`SELECT 1 x FROM jobs WHERE project_id=? AND type=? AND status IN ('queued','running') LIMIT 1`,[projectId,type]);
  return !!r;
}


// Per-isolate throttle for recovery sweeps (not cleared by memo.bust). advance_project runs every Cron tick;
// the sweeps read jobs/candidates and only need to run every few minutes.
const sweepStores=new WeakMap();
function sweepDue(env,projectId,name,ms){
  const db=env?.DB;if(!db||typeof db!=='object'||!(ms>0))return true;
  let m=sweepStores.get(db);if(!m){m=new Map();sweepStores.set(db,m);}
  const k=projectId+'|'+name,now=Date.now(),last=m.get(k)||0;if(now-last<ms)return false;m.set(k,now);return true;
}
const SWEEP_MS=env=>Math.max(0,Number(env?.RECOVERY_SWEEP_SECONDS??300))*1000;
// Durable variant (migration 0042). Falls back to the in-memory throttle when the table is missing.
export async function sweepDueDurable(env,projectId,name,ms){
  if(!(ms>0))return true;
  if(!sweepDue(env,projectId,name,ms))return false;          // same isolate: no D1 call at all
  const now=new Date(),cut=new Date(now.getTime()-ms).toISOString(),ts=now.toISOString();
  try{
    const u=await run(env.DB,`UPDATE maintenance_sweeps SET last_at=? WHERE project_id=? AND name=? AND last_at<?`,[ts,projectId,name,cut]);
    if(Number(u?.meta?.changes||0))return true;
    const i=await run(env.DB,`INSERT OR IGNORE INTO maintenance_sweeps(project_id,name,last_at) VALUES(?,?,?)`,[projectId,name,ts]);
    return Number(i?.meta?.changes||0)>0;
  }catch(_){return true;}
}

// v0.10.14 — stranded-candidate recovery.
// A candidate leaves 'pending' after exploration and becomes 'provisionally_feasible' or 'unresolved'.
// Its next step (confirmation / refinement) is a separate job. If that job is lost (superseded by an
// evidence revision, compute_scope_changed_during_run exhausting max_attempts, stale-lock cleanup, prune),
// the candidate stays "active" forever: older builds only re-queued status='pending', so advanceProject
// returned 'cdrs_boundary_search' on every tick and G3..G6 never started. Recovery replays the latest
// SAVED step (computeCandidate reuses the stored run by simulationUnitId, so no recomputation and no new
// evidence), which re-applies the transition rule and re-enqueues the lost next step.
export async function recoverStrandedCandidates(env,projectId,cycle,{limit=60,force=false}={}){
  if(!force&&!(await sweepDueDurable(env,projectId,'stranded',SWEEP_MS(env))))return {queued:0,throttled:true};
  // v0.10.16: three small indexed reads instead of one correlated query that, for every active candidate,
  // scanned the project's whole jobs table through json_extract (≈250k rows per sweep, every minute).
  const active=await all(env.DB,`SELECT id,boundary_score FROM design_candidates WHERE project_id=? AND research_cycle=? AND status IN ('provisionally_feasible','unresolved')`,[projectId,cycle]);
  if(!active.length)return {queued:0};
  const inflight=new Set((await all(env.DB,`SELECT json_extract(payload_json,'$.candidate_id') cid FROM jobs INDEXED BY idx_jobs_project_type_status WHERE project_id=? AND type='compute_candidate' AND status IN ('queued','running')`,[projectId])).map(r=>String(r.cid)));
  const failed=new Map((await all(env.DB,`SELECT json_extract(payload_json,'$.candidate_id') cid,COUNT(*) n FROM jobs INDEXED BY idx_jobs_project_type_status WHERE project_id=? AND type='compute_candidate' AND status='failed'
      AND COALESCE(last_error,'') NOT LIKE '%D1_RATE_LIMITED%' AND COALESCE(last_error,'') NOT LIKE '%D1_DAILY_LIMIT%' AND COALESCE(last_error,'') NOT LIKE '%D1_REQUEST_FAILED%' AND COALESCE(last_error,'') NOT LIKE '%429%' AND COALESCE(last_error,'') NOT LIKE '%rate_limit%'
      AND COALESCE(last_error,'') NOT LIKE '%stale_lock_recovered%' AND COALESCE(last_error,'') NOT LIKE '%superseded%' AND COALESCE(last_error,'') NOT LIKE '%compute_scope_changed_during_run%' GROUP BY cid`,[projectId])).map(r=>[String(r.cid),Number(r.n||0)]));
  const stranded=active.filter(c=>!inflight.has(String(c.id))&&(failed.get(String(c.id))||0)<3).sort((a,b)=>Number(b.boundary_score||0)-Number(a.boundary_score||0)).slice(0,Math.max(1,Number(limit)||60));
  if(!stranded.length)return {queued:0};
  const last=await all(env.DB,`SELECT j.value id,
      (SELECT r.phase FROM simulation_runs r WHERE r.candidate_id=j.value AND r.phase IN ('exploration','refinement','confirmation') ORDER BY r.created_at DESC LIMIT 1) last_phase,
      (SELECT CAST(COALESCE(json_extract(r.result_json,'$.cycle'),0) AS INTEGER) FROM simulation_runs r WHERE r.candidate_id=j.value AND r.phase IN ('exploration','refinement','confirmation') ORDER BY r.created_at DESC LIMIT 1) last_cycle
    FROM json_each(?) j`,[JSON.stringify(stranded.map(c=>c.id))]);
  const payloads=last.map(r=>({candidate_id:r.id,phase:r.last_phase||'exploration',cycle:r.last_phase?Number(r.last_cycle||0):0,recovery:'stranded_active_v1'}));
  if(payloads.length){await enqueueMany(env,projectId,'compute_candidate',payloads,38);await audit(env,projectId,'agent','compute.stranded_recovered','project',projectId,{cycle,queued:payloads.length,phases:payloads.reduce((m,x)=>(m[x.phase]=(m[x.phase]||0)+1,m),{})});}
  return {queued:payloads.length};
}

// Repair a missing fit job independently of candidate throughput. A recorded, current-scope
// sample HOLD remains a real WAIT until observations change; an old or missing audit is not proof of HOLD.
export async function ensureReviewerFit(env,projectId,cycle,rev){
  const p=await one(env.DB,`SELECT research_cycle,evidence_revision,reviewer_hold_marker,reviewer_last_observed_at FROM projects WHERE id=?`,[projectId]);
  if(!p||Number(p.research_cycle)!==cycle||Number(p.evidence_revision)!==rev)return {status:'scope_changed'};
  if(await one(env.DB,`SELECT 1 x FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? LIMIT 1`,[projectId,cycle,rev]))return {status:'fitted'};
  if(await jobExists(env,projectId,'fit_reviewer'))return {status:'in_flight'};
  const fit=await latestReviewerFit(env,projectId),detail=safeJson(fit?.detail_json,{});
  if(p.reviewer_hold_marker!=null&&p.reviewer_hold_marker===(p.reviewer_last_observed_at??'')&&fit?.action==='reviewer.fit.hold'&&Number(detail.cycle)===cycle&&Number(detail.revision)===rev&&detail.reason==='human_sample_or_interval_incomplete')return {status:'sample_hold'};
  // A permanent implementation error is not a sample HOLD. Retry at most once per hour after
  // exhausting job attempts; surface the failure in jobs instead of spinning every minute.
  const recentFailure=await one(env.DB,`SELECT 1 x FROM jobs WHERE project_id=? AND type='fit_reviewer' AND status='failed' AND updated_at>? LIMIT 1`,[projectId,new Date(Date.now()-3600000).toISOString()]);
  if(recentFailure)return {status:'failed_cooldown'};
  const id=await enqueueOnce(env,projectId,'fit_reviewer',{research_cycle:cycle,evidence_revision:rev},60);
  return {status:id?'queued':'in_flight'};
}

// v0.10.14 — rolling (interim) evidence gates.
// G3 Robust Validation is a per-candidate rule (confirmation+historical+stress all FEASIBLE). It used to
// run only after the WHOLE candidate pool finished exploring, so a few slow/stranded candidates froze
// G3..G5 for every already-confirmed candidate. Now validation/human-fit/recompute proceed for the
// confirmed candidates whose current-revision historical+stress runs exist. Approval stays
// gated on the full pool (approveProject refuses while candidates are still active), so the regret
// ranking used for the final selection is never taken from an incomplete pool.
export async function advanceInterimGates(env,projectId,cycle,rev,{force=false}={}){
  if(!force&&!(await sweepDueDurable(env,projectId,'interim',SWEEP_MS(env))))return {interim:null,throttled:true};
  const g=await one(env.DB,`SELECT
    EXISTS(SELECT 1 FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible') has_confirmed,
    EXISTS(SELECT 1 FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible'
      AND EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='historical' AND r.evidence_revision=?)
      AND EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='stress' AND r.evidence_revision=?)
      AND NOT EXISTS(SELECT 1 FROM validations v WHERE v.candidate_id=c.id AND v.validation_type='robust' AND v.evidence_revision=?
        AND COALESCE(json_extract(v.result_json,'$.reason'),'')<>'incomplete')) ready_unvalidated,
    EXISTS(SELECT 1 FROM validations v JOIN design_candidates c ON c.id=v.candidate_id WHERE v.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible' AND v.validation_type='robust' AND v.evidence_revision=? AND COALESCE(json_extract(v.result_json,'$.reason'),'')<>'incomplete'
      AND EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='historical' AND r.evidence_revision=v.evidence_revision)
      AND EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='stress' AND r.evidence_revision=v.evidence_revision)) has_validated,
    EXISTS(SELECT 1 FROM validations v WHERE v.project_id=? AND v.evidence_revision=? AND v.validation_type='robust' AND v.created_at>?) recent_validation,
    EXISTS(SELECT 1 FROM jobs j WHERE j.project_id=? AND j.status IN ('queued','running') AND j.type IN ('validate_project','fit_reviewer','recompute_project','finalize_recompute')) gate_job,
    EXISTS(SELECT 1 FROM jobs j WHERE j.project_id=? AND j.status IN ('queued','running') AND j.type='compute_candidate' AND j.phase='recompute') recompute_job,
    EXISTS(SELECT 1 FROM reviewer_models m WHERE m.project_id=? AND m.research_cycle=? AND m.evidence_revision=?) reviewer_ready,
    EXISTS(SELECT 1 FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible'
      AND NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='recompute' AND r.evidence_revision=?)) recompute_missing,
    EXISTS(SELECT 1 FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible'
      AND EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='recompute' AND r.evidence_revision=?)
      AND NOT EXISTS(SELECT 1 FROM validations v WHERE v.candidate_id=c.id AND v.validation_type IN ('human_recompute','human_screen') AND v.evidence_revision=?)) finalize_missing`,
    [projectId,cycle,projectId,cycle,rev,rev,rev,projectId,cycle,rev,projectId,rev,new Date(Date.now()-Math.max(0,Number(env.INTERIM_VALIDATE_MINUTES??60))*60000).toISOString(),projectId,projectId,projectId,cycle,rev,projectId,cycle,rev,projectId,cycle,rev,rev]);
  // v0.10.14b: do not wait until EVERY confirmed candidate has robust runs — new confirmations keep arriving
  // (100 -> 109), so that condition was a moving target and G3 never ran. Validate whichever confirmed
  // candidates are robust-complete, at most once per INTERIM_VALIDATE_MINUTES (validateProject writes one
  // row per candidate). Incomplete candidates are recorded as HOLD 'incomplete' and picked up next time.
  if(!g||!Number(g.has_confirmed)||Number(g.gate_job))return {interim:null};
  if(Number(g.ready_unvalidated)&&!Number(g.recent_validation)){await enqueueOnce(env,projectId,'validate_project',{interim:true},55);return {interim:'validate'};}
  if(!Number(g.reviewer_ready)){
    if(!Number(g.has_validated))return {interim:null,waiting:Number(g.ready_unvalidated)?'interim_validate_cooldown':'robust_evidence_pending'};
    const fit=await ensureReviewerFit(env,projectId,cycle,rev);
    return {interim:fit.status==='queued'?'fit_reviewer':null,waiting:fit.status};
  }
  if(Number(g.recompute_job))return {interim:null};
  if(Number(g.recompute_missing)){await enqueueOnce(env,projectId,'recompute_project',{interim:true},65);return {interim:'recompute'};}
  if(Number(g.finalize_missing)){await enqueueOnce(env,projectId,'finalize_recompute',{interim:true},80);return {interim:'finalize'};}
  return {interim:null};
}

// project_cycle_stats 는 파생 캐시다. 캐시가 실제 테이블과 어긋난 것이 확인된 프로젝트·주기만 권위 테이블에서 다시 계산한다.
async function repairCycleStats(env,projectId,cycle){
  await run(env.DB,'INSERT OR IGNORE INTO project_cycle_stats(project_id,research_cycle) VALUES(?,?)',[projectId,cycle]);
  await run(env.DB,`UPDATE project_cycle_stats SET
    candidate_total=(SELECT COUNT(*) FROM design_candidates WHERE project_id=? AND research_cycle=?),
    candidate_pending=(SELECT COUNT(*) FROM design_candidates WHERE project_id=? AND research_cycle=? AND status='pending'),
    candidate_active=(SELECT COUNT(*) FROM design_candidates WHERE project_id=? AND research_cycle=? AND status IN ('pending','unresolved','provisionally_feasible')),
    candidate_feasible=(SELECT COUNT(*) FROM design_candidates WHERE project_id=? AND research_cycle=? AND status='confirmed_feasible'),
    candidate_infeasible=(SELECT COUNT(*) FROM design_candidates WHERE project_id=? AND research_cycle=? AND status IN ('infeasible','confirmation_failed')),
    candidate_unresolved=(SELECT COUNT(*) FROM design_candidates WHERE project_id=? AND research_cycle=? AND evidence_status='UNRESOLVED')
    WHERE project_id=? AND research_cycle=?`,[...Array(6).fill([projectId,cycle]).flat(),projectId,cycle]);
  await audit(env,projectId,'agent','cycle_stats.repaired','project',projectId,{cycle,reason:'materialized_counter_disagreed_with_authoritative_tables'});
}

// 모든 자동 단계를 마친 프로젝트 상태. 이 상태에서는 Cron 이 15분마다 advance 를 돌려도 읽을 것이 없다.
const TERMINAL_STATUSES = new Set(['complete','report_ready']);

async function recoverProtocolCycle(env,projectId,reason){
  const p=await one(env.DB,`SELECT research_cycle FROM projects WHERE id=?`,[projectId]);
  if(!p)return null;
  // v0.10.12: never auto-open a new cycle while a human experiment is frozen.
  if(await isHumanFrozen(env,projectId))return {skipped:'human_freeze_active',reason};
  const ev=await registerEvidence(env,projectId,{
    kind:'DESIGN_CHANGE',impact_from:'define',force_new_cycle:true,source:'runtime_protocol_recovery_v0.8.9',
    detail:{reason,from_cycle:Number(p.research_cycle||1),action:'preserve prior cycle; start fresh cycle under current frozen runtime protocol'}
  });
  await audit(env,projectId,'agent','protocol.runtime_recovery','project',projectId,{reason,...ev});
  return ev;
}

async function setStage(env,p,stage){
  if(p.current_stage===stage) return;   // 같은 값이면 쓰기 생략
  p.current_stage=stage;
  await run(env.DB,`UPDATE projects SET current_stage=?,updated_at=datetime('now') WHERE id=?`,[stage,p.id]);
}

export async function advanceProject(env,projectId){
  const p=await one(env.DB,`SELECT * FROM projects WHERE id=?`,[projectId]);
  if(!p||!p.auto_run) return {status:'disabled'};
  // 보고서까지 끝난 프로젝트: 이후 단계 점검 쿼리(전체 스캔 포함)를 전부 생략
  if(TERMINAL_STATUSES.has(p.status)) {
    const cycle=Number(p.research_cycle||1),revision=Number(p.evidence_revision||0);
    const pending=await one(env.DB,`SELECT 1 x FROM design_candidates WHERE project_id=? AND research_cycle=? AND status IN ('pending','unresolved','provisionally_feasible') LIMIT 1`,[projectId,cycle]);
    // A completed older revision must not suppress newly required historical/stress
    // work. This checks the actual current-revision evidence rather than a cached
    // project status. Do not reopen merely because Human observations are missing:
    // human collection requires real participant evidence, never synthetic PASS.
    const missingRobust=!pending?await one(env.DB,`SELECT 1 x FROM design_candidates c
      WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible'
        AND (NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='historical' AND r.evidence_revision=?)
          OR NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='stress' AND r.evidence_revision=?)) LIMIT 1`,[projectId,cycle,revision,revision]):null;
    const missingHuman=await one(env.DB,`SELECT 1 x FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible'
      AND (NOT EXISTS(SELECT 1 FROM reviewer_models m WHERE m.project_id=c.project_id AND m.research_cycle=? AND m.evidence_revision=?)
        OR NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='recompute' AND r.evidence_revision=?)
        OR NOT EXISTS(SELECT 1 FROM validations v WHERE v.candidate_id=c.id AND v.validation_type IN ('human_recompute','human_screen') AND v.evidence_revision=?)) LIMIT 1`,[projectId,cycle,cycle,revision,revision,revision]);
    if(!pending&&!missingRobust&&!missingHuman)return {stage:'complete'};
    await run(env.DB,`UPDATE projects SET status='running',reviewer_hold_marker=NULL WHERE id=?`,[projectId]);
    p.status='running';p.reviewer_hold_marker=null;
  }

  // A reviewer HOLD is evaluated only by ensureReviewerFit, after verifying current
  // candidate/robust evidence. A legacy marker (including a missing audit or a past
  // evidence revision) must never prevent definition, candidate recovery or gates.
  const cycle=Number(p.research_cycle||1),rev=Number(p.evidence_revision||0);
  // D1 read guard: expensive candidate/run aggregates are unnecessary while a downstream batch is still in flight.
  // One indexed jobs lookup replaces repeated 128-row candidate scans on every Cron tick during compute/robust/recompute.
  const busy=await one(env.DB,`SELECT type,phase FROM jobs WHERE project_id=? AND status IN ('queued','running') AND type IN ('compute_candidate','validate_project','recompute_project','finalize_recompute') AND COALESCE(phase,'')<>'external' LIMIT 1`,[projectId]);
  if(busy){
    const ph=String(busy.phase||''); const stage=busy.type==='compute_candidate'?(ph==='historical'||ph==='stress'?'validate':ph==='recompute'?'recompute':'compute'):busy.type==='validate_project'?'validate':'recompute';
    // A long queue of exploration/confirmation jobs must not starve robust evidence
    // for already-confirmed candidates. Older versions only did this AFTER all
    // candidate exploration had finished, leaving the funnel frozen on Synthetic.
    // enqueueRobustValidation is idempotent for queued/running phase jobs and
    // scoped to the current evidence revision.
    let robustQueued=0;
    // v0.10.16: event-driven advances follow every compute job; the robust probe (~1k D1 rows) runs at most
    // every ROBUST_SWEEP_SECONDS (120) from these branches.
    if(busy.type==='compute_candidate' && !['historical','stress','recompute'].includes(ph) && await sweepDueDurable(env,projectId,'robust_enqueue',Math.max(0,Number(env.ROBUST_SWEEP_SECONDS??120))*1000)){
      robustQueued=Number((await enqueueRobustValidation(env,projectId))?.queued||0);
    }
    // Exploration/confirmation in flight must not freeze the gates of already-confirmed candidates.
    let interim=null,stranded=0;
    if(busy.type==='compute_candidate'&&!['recompute'].includes(ph)){
      interim=(await advanceInterimGates(env,projectId,cycle,rev)).interim;
      stranded=Number((await recoverStrandedCandidates(env,projectId,cycle))?.queued||0);
    }
    await setStage(env,p,stage); return {stage,waiting:'jobs_in_flight',job_type:busy.type,phase:ph||null,robust_queued:robustQueued,interim,stranded_recovered:stranded};
  }
  let cand=await one(env.DB,`SELECT candidate_total total,candidate_feasible feasible,candidate_active active,candidate_pending pending FROM project_cycle_stats WHERE project_id=? AND research_cycle=?`,[projectId,cycle]);
  // No core job is in flight. This is the safe point to reconcile the bounded
  // current candidate pool with its materialized stats, including missing rows,
  // false-positive active totals and wrongly-zero feasible/total counts. Otherwise
  // an idle project can loop forever or even record a false no-feasible outcome.
  const real=await one(env.DB,`SELECT COUNT(*) total,
    COALESCE(SUM(CASE WHEN status='confirmed_feasible' THEN 1 ELSE 0 END),0) feasible,
    COALESCE(SUM(CASE WHEN status IN ('pending','unresolved','provisionally_feasible') THEN 1 ELSE 0 END),0) active,
    COALESCE(SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END),0) pending
    FROM design_candidates WHERE project_id=? AND research_cycle=?`,[projectId,cycle]);
  const statsRepaired=['total','feasible','active','pending'].some(k=>Number(cand?.[k]||0)!==Number(real?.[k]||0));
  if(statsRepaired){
    await repairCycleStats(env,projectId,cycle);
    cand=real;
  }
  const total=Number(cand?.total||0), feasible=Number(cand?.feasible||0), active=Number(cand?.active||0);
  await syncReplicationStatus(env,projectId);
  if(!total){
    const inFlight=await one(env.DB,`SELECT COUNT(*) n FROM jobs WHERE project_id=? AND type IN ('seed_empirical_panel','define_project','collect_project','refit_empirical','measure_project','seed_candidates') AND status IN ('queued','running')`,[projectId]);
    if(Number(inFlight?.n||0)>0){ await setStage(env,p,'measure'); return {stage:'waiting',reason:'setup_jobs_in_flight'}; }
    const doneDefine=await one(env.DB,`SELECT 1 x FROM jobs WHERE project_id=? AND type='define_project' AND status='done' LIMIT 1`,[projectId]);
    if(doneDefine){ await enqueue(env,projectId,'measure_project',{},30); await setStage(env,p,'measure'); return {stage:'measure',resumed:true}; }
    if(!(await jobExists(env,projectId,'define_project'))) await enqueue(env,projectId,'define_project',{},10);
    await setStage(env,p,'define');
    return {stage:'define'};
  }

  // active 후보가 남아 있으면 아직 탐색 중이므로 'unfinished' 작업 조회 없이 바로 반환(조회 1회 절약)
  if(active>0){
    // A protocol mismatch is permanent for the current frozen cycle. Older builds retried each
    // pending candidate until max_attempts, leaving UNEVALUATED candidates stranded forever.
    const poisoned=await one(env.DB,`SELECT 1 x FROM jobs j JOIN design_candidates c ON c.project_id=j.project_id AND c.research_cycle=?
      WHERE j.project_id=? AND j.type='compute_candidate' AND j.status='failed' AND c.status='pending' AND json_extract(j.payload_json,'$.candidate_id')=c.id
      AND (j.last_error LIKE '%protocol_integrity_failure%' OR j.last_error LIKE '%protocol_runtime_upgrade_required%' OR j.last_error LIKE '%protocol_drift_after_simulation_start%') LIMIT 1`,[cycle,projectId]);
    if(poisoned){const recovery=await recoverProtocolCycle(env,projectId,'stranded_pending_protocol_mismatch');return {stage:'protocol_recovery',recovery};}
    // Recover missing initial work in bounded batches. Never restart a completed run or retry permanent failures forever.
    // UNEVALUATED 정체 방지: status='pending' 후보 중 queued/running 작업이 없는 것은 전부 재예약 대상이다.
    //  - 이전 조건(exploration simulation_run 이 없을 것)은 '실행 결과는 저장됐지만 status UPDATE 전에 작업이 끊긴'
    //    후보(D1 429/Worker 종료)를 영구히 제외해 UNEVALUATED 숫자가 줄지 않게 했다.
    //    computeCandidate 는 simulationUnitId 로 저장된 결과를 재사용(saved)하므로 재실행은 재계산 없이 status 만 확정한다.
    //  - 실패 횟수 상한(3)은 영구 오류에만 적용한다. 속도제한/락 복구 같은 일시 오류가 3번 쌓였다고 후보를 포기하지 않는다.
    const missing=await all(env.DB,`SELECT c.id,CASE WHEN EXISTS(SELECT 1 FROM independent_replications ir WHERE ir.project_id=c.project_id AND ir.replication_cycle=c.research_cycle) THEN 'confirmation' ELSE 'exploration' END initial_phase FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='pending'
      AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.project_id=c.project_id AND j.type='compute_candidate' AND json_extract(j.payload_json,'$.candidate_id')=c.id AND j.status IN ('queued','running'))
      AND (SELECT COUNT(*) FROM jobs f WHERE f.project_id=c.project_id AND f.type='compute_candidate' AND json_extract(f.payload_json,'$.candidate_id')=c.id AND f.status='failed'
        AND COALESCE(f.last_error,'') NOT LIKE '%D1_RATE_LIMITED%' AND COALESCE(f.last_error,'') NOT LIKE '%429%' AND COALESCE(f.last_error,'') NOT LIKE '%rate_limit%' AND COALESCE(f.last_error,'') NOT LIKE '%stale_lock_recovered%')<3 LIMIT 100`,[projectId,cycle]);
    if(missing.length)await ensureFrozenProtocol(env,projectId);
    const queued=await enqueueMany(env,projectId,'compute_candidate',missing.map(c=>({candidate_id:c.id,phase:c.initial_phase||'exploration',cycle:0,evidence_revision:rev})),40);
    // Run robust gates for any already-confirmed candidates while the remaining
    // pool is still exploring. This recovers candidates confirmed by older
    // deployments which did not schedule Historical/Stress at confirmation.
    const robustQueued=(await sweepDueDurable(env,projectId,'robust_enqueue',Math.max(0,Number(env.ROBUST_SWEEP_SECONDS??120))*1000))?Number((await enqueueRobustValidation(env,projectId))?.queued||0):0;
    const stranded=Number((await recoverStrandedCandidates(env,projectId,cycle))?.queued||0);
    const interim=(await advanceInterimGates(env,projectId,cycle,rev)).interim;
    const externalQueued=(await sweepDueDurable(env,projectId,'external',SWEEP_MS(env)))?Number((await enqueueExternalValidation(env,projectId).catch(()=>null))?.queued||0):0;
    await setStage(env,p,'compute'); return {stage:'cdrs_boundary_search',active,queued,robust_queued:robustQueued,stranded_recovered:stranded,interim,external_queued:externalQueued,total,stats_repaired:statsRepaired,waiting:queued||stranded?'recovered_missing_jobs':interim?'interim_gates':'inspect_failed_jobs'};
  }
  const unfinished=await jobExists(env,projectId,'compute_candidate','exploration')||await jobExists(env,projectId,'compute_candidate','refinement')||await jobExists(env,projectId,'compute_candidate','confirmation');
  if(unfinished){ await setStage(env,p,'compute'); return {stage:'cdrs_boundary_search',active,queued:1,total}; }
  if(feasible===0){const outcome=await finishResearchOutcome(env,projectId,cycle,rev,{reason:'no_statistically_confirmed_feasible_candidates'});return {stage:'research_analysis_complete',outcome};}

  // 이전: simulation_runs 를 phase 별로 3번, validations 를 3번 — 모두 project_id 인덱스가 없어 전체 스캔.
  // 이후: 커버링 인덱스로 GROUP BY 1회씩.
  const runAgg=await all(env.DB,`SELECT r.phase,COUNT(DISTINCT r.candidate_id) n FROM simulation_runs r JOIN design_candidates c ON c.id=r.candidate_id WHERE r.project_id=? AND c.research_cycle=? AND r.evidence_revision=? AND r.phase IN ('historical','stress') GROUP BY r.phase`,[projectId,cycle,rev]);
  const rn=Object.fromEntries(runAgg.map(r=>[r.phase,Number(r.n||0)]));
  const recomputeNow=await one(env.DB,`SELECT COUNT(DISTINCT r.candidate_id) n FROM simulation_runs r JOIN design_candidates c ON c.id=r.candidate_id WHERE r.project_id=? AND c.research_cycle=? AND r.phase='recompute' AND r.evidence_revision=?`,[projectId,cycle,rev]);
  rn.recompute=Number(recomputeNow?.n||0);
  let robustGate=(rn.historical||0)<feasible || (rn.stress||0)<feasible;
  if(robustGate){
    let queuedRobust=0;
    // Always check current-revision missing work. A queued job from an older
    // revision must never suppress the new one; the enqueue helper filters
    // current-revision queued/running jobs by candidate and phase.
    {
      queuedRobust=Number((await enqueueRobustValidation(env,projectId))?.queued||0);
      // enqueueRobustValidation reads the authoritative design_candidates/simulation_runs tables.
      // If it finds nothing to run while the materialized counter still says work is missing, the
      // counter is stale (e.g. duplicated legacy triggers double-counted it). Waiting here would
      // re-enter this branch on every tick forever and never reach validate_project, the
      // External Validation Matrix or human review, so repair the cache and continue instead.
      if(!queuedRobust && !(await jobExists(env,projectId,'compute_candidate','historical')) && !(await jobExists(env,projectId,'compute_candidate','stress'))){
        await repairCycleStats(env,projectId,cycle);
        const stillMissing=await one(env.DB,`SELECT 1 x FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible' AND (NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='historical' AND r.evidence_revision=?) OR NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='stress' AND r.evidence_revision=?)) LIMIT 1`,[projectId,cycle,rev,rev]);
        robustGate=!!stillMissing;
      }
    }
    if(robustGate){
      await advanceInterimGates(env,projectId,cycle,rev);
      await setStage(env,p,'validate');
      return {stage:'robust',queued:queuedRobust};
    }
  }
  // Powered BIS/ECB evidence is additive (matrix/funnel only) and never blocks the gates below.
  if(await sweepDueDurable(env,projectId,'external',SWEEP_MS(env))){try{await enqueueExternalValidation(env,projectId);}catch(_){}}

  const valAgg=await all(env.DB,`SELECT v.validation_type t,v.status s,COUNT(*) c,COUNT(DISTINCT v.candidate_id) d FROM validations v LEFT JOIN design_candidates dc ON dc.id=v.candidate_id WHERE v.project_id=? AND dc.research_cycle=? AND v.validation_type IN ('robust','human_recompute','human_screen') AND v.evidence_revision=? AND NOT EXISTS(SELECT 1 FROM validations x WHERE x.project_id=v.project_id AND x.candidate_id=v.candidate_id AND x.validation_type=v.validation_type AND x.evidence_revision=v.evidence_revision AND (x.created_at>v.created_at OR (x.created_at=v.created_at AND x.id>v.id))) GROUP BY v.validation_type,v.status`,[projectId,cycle,rev]);
  const robustRows=valAgg.filter(v=>v.t==='robust').reduce((a,v)=>a+Number(v.d||0),0);
  const robustConfirmed=Number(valAgg.find(v=>v.t==='robust'&&v.s==='CONFIRM')?.d||0);
  const humanRows=valAgg.filter(v=>v.t==='human_recompute').reduce((a,v)=>a+Number(v.d||0),0);
  // Matrix-only Human verdicts for Synthetic-confirmed candidates that are not robust-confirmed (never used for approval).
  const humanScreenRows=valAgg.filter(v=>v.t==='human_screen').reduce((a,v)=>a+Number(v.d||0),0);
  // Every confirmed_feasible candidate gets a human-reviewer recompute so the Matrix Human column is populated.
  const humanTargets=Math.max(feasible,robustConfirmed);
  const unfinishedRobust=await one(env.DB,`SELECT 1 x FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible' AND NOT EXISTS(SELECT 1 FROM validations v WHERE v.candidate_id=c.id AND v.validation_type='robust' AND v.evidence_revision=? AND COALESCE(json_extract(v.result_json,'$.reason'),'')<>'incomplete') LIMIT 1`,[projectId,cycle,rev]);
  if(robustRows<total||unfinishedRobust){
    if(!(await jobExists(env,projectId,'validate_project'))) await enqueue(env,projectId,'validate_project',{},55);
    await setStage(env,p,'validate');
    return {stage:'validate'};
  }

  const reviewer=await one(env.DB,`SELECT id FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1`,[projectId,cycle,rev]);
  if(!reviewer){
    const fit=await ensureReviewerFit(env,projectId,cycle,rev);
    await setStage(env,p,'validate');
    return {stage:'human_review',waiting:fit.status==='sample_hold'?'no_new_reviewer_observations':fit.status};
  }

  if((rn.recompute||0)<humanTargets){
    if(!(await jobExists(env,projectId,'recompute_project'))) await enqueue(env,projectId,'recompute_project',{},65);
    await setStage(env,p,'recompute');
    return {stage:'recompute'};
  }

  const unfinishedHuman=await one(env.DB,`SELECT 1 x FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible' AND NOT EXISTS(SELECT 1 FROM validations v WHERE v.candidate_id=c.id AND v.evidence_revision=? AND v.validation_type=CASE WHEN EXISTS(SELECT 1 FROM validations rv WHERE rv.candidate_id=c.id AND rv.validation_type='robust' AND rv.evidence_revision=? AND rv.status='CONFIRM' AND NOT EXISTS(SELECT 1 FROM validations x WHERE x.candidate_id=rv.candidate_id AND x.evidence_revision=rv.evidence_revision AND x.validation_type=rv.validation_type AND (x.created_at>rv.created_at OR (x.created_at=rv.created_at AND x.id>rv.id)))) THEN 'human_recompute' ELSE 'human_screen' END ) LIMIT 1`,[projectId,cycle,rev,rev]);
  if(humanRows<robustConfirmed||(humanRows+humanScreenRows)<humanTargets||unfinishedHuman){
    if(!(await jobExists(env,projectId,'finalize_recompute'))) await enqueue(env,projectId,'finalize_recompute',{},80);
    await setStage(env,p,'recompute');
    return {stage:'recompute_finalize'};
  }

  const outcome=await finishResearchOutcome(env,projectId,cycle,rev);
  if(outcome?.deployment_eligibility==='NOT_ESTABLISHED')return {stage:'research_analysis_complete',outcome};
  const approval=await one(env.DB,`SELECT id FROM approvals WHERE project_id=? AND research_cycle=? AND evidence_revision=? AND stale_at IS NULL ORDER BY created_at DESC LIMIT 1`,[projectId,cycle,rev]);
  if(!approval){
    if(!(await jobExists(env,projectId,'approve_project'))) await enqueue(env,projectId,'approve_project',{},90);
    await setStage(env,p,'approved');
    return {stage:'approve'};
  }

  const report=await one(env.DB,`SELECT id FROM reports WHERE project_id=? AND research_cycle=? AND evidence_revision=? AND stale_at IS NULL AND created_at>=COALESCE((SELECT MAX(created_at) FROM approvals WHERE project_id=? AND research_cycle=? AND evidence_revision=? AND stale_at IS NULL),'') ORDER BY created_at DESC LIMIT 1`,[projectId,cycle,rev,projectId,cycle,rev]);
  if(!report){
    if(!(await jobExists(env,projectId,'generate_report'))) await enqueue(env,projectId,'generate_report',{},95);
    await setStage(env,p,'report');
    return {stage:'report'};
  }
  const signed=await one(env.DB,`SELECT id FROM approvals WHERE project_id=? AND research_cycle=? AND evidence_revision=? AND decision='SCIENTIFICALLY_APPROVED' AND stale_at IS NULL LIMIT 1`,[projectId,cycle,rev]);
  if(signed)await run(env.DB,`UPDATE projects SET status='complete',current_stage='complete',approval_stale=0,revalidation_from=NULL WHERE id=? AND research_cycle=? AND evidence_revision=?`,[projectId,cycle,rev]);
  return {stage:'complete',gates:await approvalGates(env,projectId)};
}

async function execute(env,job){
  const payload=JSON.parse(job.payload_json||'{}'); const id=job.project_id;
  switch(job.type){
    case 'lab_boundary_replay': return executeAutoReplay(env,id,payload);
    case 'boundary_compute': return executeBoundaryTask(env,id,payload);
    case 'research_confirm_final': return executeFinal(env,id,payload.hash);
    case 'seed_empirical_panel': return seedBundledEmpiricalPanel(env,id);
    case 'define_project': { const r=await defineProject(env,id); if(r.status==='CONFIRM') await enqueue(env,id,'collect_project',{},20); return r; }
    case 'collect_project': {
      // Freeze blocks new outside data, not the calculation of a cycle that already started: continue the setup chain
      // with stored data. Only the setup request (no refresh, no targeted kinds) carries the chain.
      if(await isHumanFrozen(env,id)){
        if(payload.refresh||payload.kinds?.length||payload.connector_ids?.length)return {skipped:'human_freeze_active'};
        const empty=!await one(env.DB,'SELECT 1 x FROM design_candidates c JOIN projects p ON p.id=c.project_id AND p.research_cycle=c.research_cycle WHERE c.project_id=? LIMIT 1',[id]);
        if(empty)await enqueueOnce(env,id,'measure_project',{},30);
        return {skipped:'human_freeze_active',continued:empty};
      } const kinds=Array.isArray(payload.kinds)&&payload.kinds.length?payload.kinds:null,connectorIds=Array.isArray(payload.connector_ids)&&payload.connector_ids.length?payload.connector_ids:null;
      // Targeted requests run now; next_fetch_at only throttles the periodic refresh.
      const r=await collectProject(env,id,{dueOnly:!!payload.refresh&&!kinds&&!connectorIds,kinds:kinds?[kinds[0]]:null,connectorIds});
      // One FDIC episode per job keeps each job inside the D1 budget. Continue the same request until every kind has
      // completed a pass. A source error never repeats the same episode here: the next kind proceeds instead.
      if(kinds){const rest=r.partial&&!r.errors.length?kinds:kinds.slice(1);if(rest.length)await enqueue(env,id,'collect_project',{...payload,kinds:rest},25);}
      let ev=null; if(Number(r.inserted||0)+Number(r.empiricalRows||0)>0) ev=await registerEvidence(env,id,{kind:Number(r.empiricalRows||0)>0?'EMPIRICAL_EPISODE':'EXTERNAL_DATA',source:'scheduled_collector',detail:{inserted:r.inserted,empiricalRows:r.empiricalRows}}); if(ev?.deferred) return {...r,deferred:true}; if(Number(r.empiricalRows||0)>0) await enqueueOnce(env,id,'refit_empirical',{},22);
      // 주기 갱신(refresh)에서 새로 들어온 행이 없으면 측정 → 후보 재시드 연쇄를 건너뛴다. 최초 실행은 항상 진행.
      if(!(payload.refresh && Number(r.inserted||0)===0 && Number(r.empiricalRows||0)===0)) await enqueue(env,id,'measure_project',{},30);
      return r; }
    case 'measure_project': { const r=await measureProject(env,id); await enqueue(env,id,'seed_candidates',{},35); return r; }
    case 'seed_candidates': return seedCandidates(env,id);
    case 'refit_empirical': { const r=await refitEmpiricalCalibration(env,id,{promote:true}); await enqueueOnce(env,id,'advance_project',{},98,0); return r; }
    case 'compute_candidate': {
      if(payload.evidence_revision!==undefined){
        const cur=await one(env.DB,`SELECT evidence_revision FROM projects WHERE id=?`,[id]);
        if(Number(cur?.evidence_revision||0)!==Number(payload.evidence_revision))return {skipped:'superseded_evidence_revision'};
      }
      const r=await computeCandidate(env,id,payload.candidate_id,payload.phase,payload.cycle||0);
      await enqueueOnce(env,id,'advance_project',{},98,0); return r;
    }
    case 'advance_project': return advanceProject(env,id);
    case 'validate_project': { const r=await validateProject(env,id); await enqueueOnce(env,id,'advance_project',{},98,0); return r; }
    case 'fit_reviewer': {
      if(payload.evidence_revision!==undefined){const cur=await one(env.DB,'SELECT research_cycle,evidence_revision FROM projects WHERE id=?',[id]);if(Number(cur?.evidence_revision)!==Number(payload.evidence_revision)||Number(cur?.research_cycle)!==Number(payload.research_cycle))return {skipped:'superseded_evidence_revision'};}
      const r=await fitReviewerModel(env,id);if(r.status!=='HOLD')await enqueueOnce(env,id,'advance_project',{},98);return r;
    }   // HOLD 시 자기 재예약(900초 폴링) 제거: 새 관측이 오면 API 가 advance 를 깨운다
    case 'recompute_project': return enqueueRecompute(env,id);
    case 'finalize_recompute': { const r=await finalizeRecompute(env,id); await enqueueOnce(env,id,'advance_project',{},98,0); return r; }
    case 'approve_project': return approveProject(env,id);
    case 'generate_report': return generateReport(env,id);
    case 'build_thesis_snapshot': return buildThesisSnapshot(env,id);
    case 'refresh_validation_matrix': {
      const ids=await staleMatrixCandidates(env,id);
      const batch=ids.slice(0,Math.max(1,Number(env.MATRIX_JOB_BATCH||60)));
      const r=batch.length?await refreshValidationMatrix(env,id,{candidateIds:batch}):{rows:0};
      if(ids.length>batch.length)await enqueueOnce(env,id,'refresh_validation_matrix',{},86);
      return {...r,remaining:Math.max(0,ids.length-batch.length)};
    }
    case 'compare_study': return compareStudy(env,payload.study_id);
    default: throw new Error(`unknown_job:${job.type}`);
  }
}

export const FDIC_KINDS=Object.freeze(['fdic_financials','fdic_sod']);
// Manual FDIC request. enqueueOnce() coalesces by job type only, so a generic refresh already in the queue silently
// swallowed the request; look for an FDIC request instead.
export async function requestFdicCollection(env,projectId){
  const active=await one(env.DB,`SELECT id,status FROM jobs WHERE project_id=? AND type='collect_project' AND status IN ('queued','running') AND json_extract(payload_json,'$.fdic_manual')=1 AND json_extract(payload_json,'$.kinds') IS NOT NULL LIMIT 1`,[projectId]);
  if(active)return {status:'already_queued',job_id:active.id,job_status:active.status};
  return {status:'queued',job_id:await enqueue(env,projectId,'collect_project',{refresh:true,fdic_manual:true,kinds:[...FDIC_KINDS]},20)};
}

const WORK_TYPES=['advance_project','collect_project','generate_report'];
// Queue rows are recreated every few minutes, so "queued" alone never says whether earlier work finished.
// Report the active job together with the most recent completion and failure of each kind of work.
export async function workStatus(env,projectId){
  const rows=await all(env.DB,`SELECT type,CASE WHEN json_extract(payload_json,'$.fdic_manual')=1 THEN 1 ELSE 0 END fdic,status,COUNT(*) n,attempts,last_error,created_at,run_after,MAX(updated_at) updated_at
    FROM jobs WHERE project_id=? AND type IN (${WORK_TYPES.map(()=>'?').join(',')}) AND status IN ('queued','running','done','failed') GROUP BY type,fdic,status`,[projectId,...WORK_TYPES]);
  const brief=r=>r?{status:r.status,count:Number(r.n||0),attempts:Number(r.attempts||0),last_error:r.last_error||null,created_at:r.created_at,run_after:r.run_after,updated_at:r.updated_at}:null;
  const pickWork=(type,fdic=0)=>{const xs=rows.filter(r=>r.type===type&&Number(r.fdic)===fdic),by=s=>brief(xs.find(r=>r.status===s));
    return {active:by('running')||by('queued'),last_done:by('done'),last_failed:by('failed')};};
  const report=await one(env.DB,`SELECT created_at,research_cycle,evidence_revision,stale_at FROM reports WHERE project_id=? ORDER BY created_at DESC LIMIT 1`,[projectId]);
  let runner=null;try{runner=await githubRunnerStatus(env);}catch(_){}
  return {advance:pickWork('advance_project'),fdic:pickWork('collect_project',1),collect:pickWork('collect_project',0),report_job:pickWork('generate_report'),report:report||null,runner,executor:env.COMPUTE_EXECUTOR||'cloudflare',checked_at:nowIso()};
}

export async function processJobs(env){
  if(env.COMPUTE_EXECUTOR==='github-actions'&&env.EXTERNAL_RUNTIME!=='github-actions')return [{status:'waiting_for_github_actions'}];
  const jobs=await claimJobs(env,1); const results=[];
  for(const job of jobs){ env.RUNNER_JOB_OBSERVER?.(job.type,'job_started');try{ const out=await execute(env,job); if(out?.skipped==='superseded_evidence_revision'){await run(env.DB,"UPDATE jobs SET status='superseded',locked_at=NULL,last_error='superseded_by_evidence_revision',updated_at=? WHERE id=? AND status='running' AND attempts=? AND locked_at=?",[nowIso(),job.id,job.attempts,job.locked_at]);}else await finishJob(env,job);env.RUNNER_JOB_OBSERVER?.(job.type,'job_completed',null,out); results.push({id:job.id,type:job.type,ok:true,out}); } catch(e){
    if((e.code==='D1_RATE_LIMITED'||e.code==='D1_DAILY_LIMIT')&&env.DB.withControl){
      // Rate limiting is transient. Never call finishJob (which spends failure attempts).
      // Try to return the claimed job to the queue using the cleanup reserve. If D1 is
      // still throttled, leave it running for the existing stale-lock recovery mechanism.
      try{
        await env.DB.withControl(()=>run(env.DB,`UPDATE jobs SET status='queued',locked_at=NULL,attempts=MAX(0,attempts-1),run_after=?,updated_at=?,last_error='deferred_d1_rate_limit' WHERE id=? AND status='running' AND attempts=? AND locked_at=?`,[new Date(Date.now()+120000).toISOString(),new Date().toISOString(),job.id,job.attempts,job.locked_at]));
      }catch(requeueError){env.RUNNER_JOB_OBSERVER?.(job.type,'rate_limit_requeue_pending',requeueError);}
      env.RUNNER_RATE_LIMIT_DEFERRED=true;
      env.RUNNER_JOB_OBSERVER?.(job.type,'job_rate_limit_deferred',e);
      results.push({id:job.id,type:job.type,ok:null,deferred:true,reason:'d1_rate_limited'});
      break;
    }
    if(e.message==='runner_api_budget_exhausted'&&env.DB.withControl){await env.DB.withControl(()=>run(env.DB,`UPDATE jobs SET status='queued',locked_at=NULL,attempts=MAX(0,attempts-1),run_after=?,updated_at=?,last_error='deferred_api_budget' WHERE id=? AND status='running' AND attempts=? AND locked_at=?`,[new Date().toISOString(),new Date().toISOString(),job.id,job.attempts,job.locked_at]));results.push({id:job.id,type:job.type,ok:null,deferred:true});break;}
    if(['protocol_runtime_upgrade_required','protocol_integrity_failure','protocol_drift_after_simulation_start'].includes(e.message)){
      env.RUNNER_JOB_OBSERVER?.(job.type,'job_protocol_recovery',e);
      const recovery=await recoverProtocolCycle(env,job.project_id,e.message);
      if(recovery?.skipped==='human_freeze_active'){env.RUNNER_JOB_OBSERVER?.(job.type,'job_failed',e);await finishJob(env,job,e);results.push({id:job.id,type:job.type,ok:false,error:String(e),frozen:true});continue;}
      // registerEvidence already superseded the running/queued jobs in the old cycle. Do not call
      // finishJob here, otherwise it would requeue this obsolete job and recreate the deadlock.
      results.push({id:job.id,type:job.type,ok:true,recovered:true,recovery});break;
    }
    // The evidence revision moved while this job was computing. That is not a fault of the job: requeue it
    // without spending an attempt (older builds burned max_attempts during human-trial bursts and stranded
    // candidates as provisionally_feasible).
    if(e.message==='compute_scope_changed_during_run'){
      try{await run(env.DB,`UPDATE jobs SET status='queued',locked_at=NULL,attempts=MAX(0,attempts-1),run_after=?,updated_at=?,last_error='requeued_scope_changed' WHERE id=? AND status='running' AND attempts=? AND locked_at=?`,[new Date(Date.now()+30000).toISOString(),new Date().toISOString(),job.id,job.attempts,job.locked_at]);}catch(_){}
      results.push({id:job.id,type:job.type,ok:null,deferred:true,reason:'scope_changed'});continue;
    }
    env.RUNNER_JOB_OBSERVER?.(job.type,'job_failed',e);await finishJob(env,job,e); results.push({id:job.id,type:job.type,ok:false,error:String(e)}); } }
  return results;
}

export async function processFastLane(env,{rounds=3}={}){
  const out=[];
  // Worker fast-path intentionally runs a short chain in one scheduled/request event.
  // Newly-enqueued heavy jobs remain queued for GitHub; shared transition jobs can be
  // consumed immediately by whichever runtime is already active.
  for(let i=0;i<Math.max(1,Math.min(4,Number(rounds)||1));i++){
    const batch=await processJobs(env);
    if(!Array.isArray(batch)||!batch.length)break;
    out.push(...batch);
    if(batch.some(x=>x?.ok===false))break;
  }
  return out;
}

export async function scheduleAll(env,{process=true}={}){
  if((env.COMPUTE_EXECUTOR==='github-actions'||corePipelineOnActions(env))&&env.EXTERNAL_RUNTIME!=='github-actions')return {transport:'github-actions',status:'waiting_for_runner'};
  // v0.7.5 starvation repair: a queued advance_project from older builds may still have
  // priority 5. Demote it before selecting projects so GitHub can claim compute_candidate
  // first even when the existing advance job causes the project to be omitted below.
  await run(env.DB,`UPDATE jobs SET priority=90,updated_at=? WHERE type='advance_project' AND status='queued' AND priority<90
    AND EXISTS(SELECT 1 FROM projects p JOIN project_cycle_stats cs ON cs.project_id=p.id AND cs.research_cycle=p.research_cycle
      WHERE p.id=jobs.project_id AND cs.candidate_pending>0)`,[new Date().toISOString()]);
  // v0.10.14: advance evidence_revision once per human-evidence batch window (not once per answer).
  try{await flushDeferredHumanEvidence(env);}catch(_){}
  // 완료된 프로젝트는 대상에서 제외(이전: 모든 auto_run 프로젝트에 15분마다 advance + 데이터소스 집계)
  // Two indexed EXISTS probes inside ONE bounded set query replace N per-project reads.
  const dueNow=new Date().toISOString();
  const ps=await all(env.DB,`SELECT p.id,
    CASE WHEN COALESCE(cs.candidate_pending,0)>0 THEN 1 ELSE 0 END pending_compute,
    EXISTS(SELECT 1 FROM data_sources s WHERE s.project_id=p.id AND s.enabled=1 AND COALESCE(s.next_fetch_at,'1970-01-01T00:00:00.000Z')<=?) due,
    EXISTS(SELECT 1 FROM jobs j WHERE j.project_id=p.id AND j.type='collect_project' AND j.status IN ('queued','running')) collecting
    FROM projects p LEFT JOIN project_cycle_stats cs ON cs.project_id=p.id AND cs.research_cycle=p.research_cycle
    WHERE p.auto_run=1 AND (p.status NOT IN ('complete','report_ready') OR COALESCE(cs.candidate_active,0)>0
      OR EXISTS(SELECT 1 FROM design_candidates c WHERE c.project_id=p.id AND c.research_cycle=p.research_cycle AND c.status IN ('pending','unresolved','provisionally_feasible'))
      OR EXISTS(SELECT 1 FROM design_candidates c WHERE c.project_id=p.id AND c.research_cycle=p.research_cycle
        AND c.status='confirmed_feasible' AND (NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='historical' AND r.evidence_revision=p.evidence_revision)
          OR NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='stress' AND r.evidence_revision=p.evidence_revision)
          OR NOT EXISTS(SELECT 1 FROM reviewer_models m WHERE m.project_id=p.id AND m.research_cycle=p.research_cycle AND m.evidence_revision=p.evidence_revision)
          OR NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='recompute' AND r.evidence_revision=p.evidence_revision)
          OR NOT EXISTS(SELECT 1 FROM validations v WHERE v.candidate_id=c.id AND v.evidence_revision=p.evidence_revision AND v.validation_type IN ('human_recompute','human_screen')))))
    AND (NOT EXISTS(SELECT 1 FROM jobs a WHERE a.project_id=p.id AND a.type='advance_project' AND a.status IN ('queued','running'))
      OR (NOT EXISTS(SELECT 1 FROM jobs b WHERE b.project_id=p.id AND b.type='collect_project' AND b.status IN ('queued','running'))
        AND EXISTS(SELECT 1 FROM data_sources d WHERE d.project_id=p.id AND d.enabled=1 AND COALESCE(d.next_fetch_at,'1970-01-01T00:00:00.000Z')<=?)))
    ORDER BY p.updated_at,p.id LIMIT 4`,[dueNow,dueNow]);
  for(const p of ps){
    // v0.10.16: the periodic (Cron) advance used to run EVERY minute for any project not 'complete' — about
    // 3k D1 rows each, ~4M rows/day on its own. Event-driven advances (enqueued after every job) are unchanged;
    // the Cron safety-net advance now runs at most every ADVANCE_TICK_MINUTES (default 10).
    const advanceDue=(env.EXTERNAL_RUNTIME==='github-actions'&&env.RUNNER_FORCE_ADVANCE===true)||await sweepDueDurable(env,p.id,'advance_tick',Math.max(1,Number(env.ADVANCE_TICK_MINUTES??10))*60000);
    if(advanceDue)await enqueueOnce(env,p.id,'advance_project',{},p.pending_compute?90:99);
    if(p.due&&!p.collecting)await enqueueOnce(env,p.id,'collect_project',{refresh:true},25);
  }
  // Progress reports are available before human/sign-off gates pass; coalesce pending work.
  const missingReports=await all(env.DB,`SELECT p.id FROM projects p
    LEFT JOIN project_cycle_stats cs ON cs.project_id=p.id AND cs.research_cycle=p.research_cycle
    WHERE p.auto_run=1
    AND EXISTS(SELECT 1 FROM definitions d WHERE d.project_id=p.id)
    AND NOT EXISTS(SELECT 1 FROM reports r WHERE r.project_id=p.id AND r.research_cycle=p.research_cycle AND r.evidence_revision=p.evidence_revision AND r.stale_at IS NULL
      AND r.created_at>=COALESCE(cs.latest_simulation_at,r.created_at)
      AND r.created_at>=COALESCE((SELECT MAX(created_at) FROM research_outcomes ro WHERE ro.project_id=p.id AND ro.research_cycle=p.research_cycle AND ro.evidence_revision=p.evidence_revision),r.created_at)
      AND r.created_at>=COALESCE((SELECT MAX(created_at) FROM reviewer_models m WHERE m.project_id=p.id AND m.research_cycle=p.research_cycle AND m.evidence_revision=p.evidence_revision),r.created_at)
      AND r.created_at>=COALESCE((SELECT MAX(created_at) FROM approvals a WHERE a.project_id=p.id AND a.research_cycle=p.research_cycle AND a.evidence_revision=p.evidence_revision AND a.stale_at IS NULL),r.created_at))
    AND (NOT EXISTS(SELECT 1 FROM jobs h WHERE h.project_id=p.id AND h.status IN ('queued','running')
      AND h.type IN ('compute_candidate','validate_project','recompute_project','finalize_recompute'))
      -- v0.10.14: a permanently non-empty compute queue starved the report (stuck at an old cycle for weeks).
      -- Allow a progress checkpoint when the newest report is older than REPORT_MAX_AGE_HOURS.
      OR (p.created_at<? AND NOT EXISTS(SELECT 1 FROM reports r3 WHERE r3.project_id=p.id AND r3.created_at>=?)))
    AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.project_id=p.id AND j.type='generate_report' AND j.status IN ('queued','running'))
    ORDER BY p.updated_at,p.id LIMIT 4`,(()=>{const t=new Date(Date.now()-Math.max(1,Number(env.REPORT_MAX_AGE_HOURS||12))*3600000).toISOString();return [t,t];})());
  for(const p of missingReports)await enqueueOnce(env,p.id,'generate_report',{},105);
  // 끝난 job 정리는 하루 4회(UTC 0/6/12/18시 첫 Cron)만 — 전용 인덱스를 두면 매 job 상태 변경마다 쓰기가 늘어난다.
  { const t=new Date(); if(t.getUTCHours()%6===0 && t.getUTCMinutes()<15){ try{ await pruneJobs(env); }catch(_){} } }
  if(env.CDRS_QUEUE){ const woke=await wakeDueJobs(env); return {scheduled:ps.length,woke,transport:'cloudflare-queue'}; }
  return process?processJobs(env):{scheduled:ps.length,transport:env.COMPUTE_EXECUTOR==='hybrid'?'hybrid-fast-path':'github-actions'};
}
