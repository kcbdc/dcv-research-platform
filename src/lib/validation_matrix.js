import { all, one, latestReviewerFit, enqueueOnce } from './db.js';
import { nowIso, uid, safeJson } from './util.js';

// Later layers are only run for Synthetic-confirmed candidates (enqueueRobustValidation). A candidate that was rejected or
// ended on the boundary before that has no later result by design: its empty cells are final, not work in the queue.
export function stoppedReason(candidateStatus){
  return ['infeasible','confirmation_failed'].includes(candidateStatus)?'REJECTED':candidateStatus==='boundary_hold'?'BOUNDARY':null;
}
const DIMS=['Synthetic','Historical','Adversarial','BIS','ECB','Human'];
const classStatus=v=>v==='FEASIBLE'?'PASS':v==='INFEASIBLE'?'FAIL':v==='UNRESOLVED'?'HOLD':'NA';
const validationStatus=v=>v==='CONFIRM'?'PASS':v==='REJECT'?'FAIL':v==='HOLD'?'HOLD':'NA';

// Bump when the status rules change so cached matrix rows are rebuilt once from stored evidence.
// v2: Human is evaluated for every Synthetic-passing candidate (human_screen) and phase-level
//     non-inferiority contrasts are no longer ignored by the per-group statuses.
// v5: BIS/ECB use the powered 'external' phase (EXTERNAL-POWER-v1) when present; a HOLD that comes only from
//     the ~21-episode stress subset is labelled UNDERPOWERED instead of being shown as a verdict.
export const MATRIX_RULES_VERSION=6;

// Phase-level non-inferiority (candidate vs matched K0 baseline) is stored in result.noninferiority and
// is already part of result.classification, but validation_groups[*].classification is computed before it.
// Without this gate a candidate that fails non-inferiority could still show PASS in a group cell.
function noninferiorityGate(result){
  const cmp=result?.noninferiority?.comparisons;
  if(!Array.isArray(cmp)||!cmp.length)return 'PASS';
  let fail=false,hold=false;
  for(const x of cmp){
    const lo=x?.lo==null?NaN:Number(x.lo),hi=x?.hi==null?NaN:Number(x.hi),lim=x?.limit==null?NaN:Number(x.limit);
    if(!Number.isFinite(lo)||!Number.isFinite(hi)||!Number.isFinite(lim)){hold=true;continue;}
    if(lo>lim)fail=true;else if(hi>lim)hold=true;
  }
  return fail?'FAIL':hold?'HOLD':'PASS';
}
// exact=true  : the group IS the whole phase (Synthetic, Historical) -> FAIL/HOLD apply directly.
// exact=false : the group is a subset of the stress phase; a pooled contrast cannot be attributed to one
//               subset, so it can only stop a PASS (-> HOLD), never create a FAIL.
export function withNoninferiority(status,result,{exact=false}={}){
  if(status!=='PASS'&&status!=='HOLD'&&status!=='FAIL')return status;
  const ni=noninferiorityGate(result);
  if(ni==='PASS')return status;
  if(exact){
    if(ni==='FAIL'||status==='FAIL')return 'FAIL';
    return 'HOLD';
  }
  return status==='PASS'?'HOLD':status;
}

// Match thesis.js scenario-level evidence fallback. Missing metrics/constraints are
// HOLD (insufficient evidence), never an invented PASS.
function scenarioGate(result,group,predicate,constraints){
  const explicit=result?.validation_groups?.[group]?.classification;
  if(explicit)return withNoninferiority(classStatus(explicit),result,{exact:false});
  const scenarios=Object.entries(result?.scenario_scores||{}).filter(([key])=>predicate(key));
  if(!scenarios.length)return 'NA';
  const codes=scenarios.map(([,score])=>{
    if(score?.classification)return classStatus(score.classification);
    // Legacy point estimates alone cannot establish a confidence-bound failure or pass.
    return 'HOLD';
  });
  if(codes.includes('FAIL'))return 'FAIL';
  if(codes.includes('HOLD')||codes.includes('NA'))return 'HOLD';
  return withNoninferiority(codes.every(c=>c==='PASS')?'PASS':'HOLD',result,{exact:false});
}

// BIS/ECB layer: powered external run first; stress subset only as a fallback.
function externalLayer(ext,stress,group,predicate,constraints){
  const g=ext?.validation_groups?.[group];
  if(g?.classification){
    const status=withNoninferiority(classStatus(g.classification),ext,{exact:false});
    return {status,detail:{source:'external_powered',method:ext.external_power?.method||'EXTERNAL-POWER-v1',episodes:Number(g.metrics?.n||0),per_group_target:ext.external_power?.per_group_target??null,mapping:ext.external_power?.groups?.[group]?.mapping||null,classification:g.classification,metrics:g.metrics||null,constraints:g.constraints||null}};
  }
  const status=scenarioGate(stress,group,predicate,constraints);
  const sg=stress?.validation_groups?.[group]||null;
  const n=Number(sg?.metrics?.n||0);
  return {status,detail:sg?{source:'stress_subset',episodes:n,classification:sg.classification,metrics:sg.metrics||null,constraints:sg.constraints||null,reason:status==='HOLD'?'UNDERPOWERED_STRESS_SUBSET':undefined}:(status==='NA'?null:{source:'stress_subset',reason:status==='HOLD'?'UNDERPOWERED_STRESS_SUBSET':undefined})};
}
function overall(row){
  const xs=DIMS.map(k=>row[k.toLowerCase()+'_status']).filter(x=>x&&x!=='NA');
  if(xs.includes('FAIL'))return 'FAIL';
  if(xs.includes('HOLD'))return 'HOLD';
  if(xs.length===DIMS.length&&xs.every(x=>x==='PASS'))return 'PASS';
  if(xs.length)return 'PARTIAL';
  return 'NA';
}
// Candidates whose cached matrix row is missing, older than their newest run/human verdict, or built by
// older rules. Pure SQL plus the small detail_json of cached rows; no result_json is read here.
export async function staleMatrixCandidates(env,projectId,{cycle=null,rev=null,rows=null}={}){
  if(cycle==null||rev==null){const p=await one(env.DB,`SELECT research_cycle,evidence_revision FROM projects WHERE id=?`,[projectId]);cycle=Number(p?.research_cycle||1);rev=Number(p?.evidence_revision||0);}
  if(!rows)rows=await matrixRows(env,projectId,cycle,rev);
  const legacyRuleIds=rows.filter(r=>Number(safeJson(r.detail_json,{}).rules_version||0)!==MATRIX_RULES_VERSION).map(r=>r.candidate_id);
  const staleRows=await all(env.DB,`SELECT c.id FROM design_candidates c
    LEFT JOIN candidate_validation_matrix m ON m.project_id=c.project_id AND m.candidate_id=c.id AND m.research_cycle=? AND m.evidence_revision=?
    WHERE c.project_id=? AND c.research_cycle=? AND (m.candidate_id IS NULL
      OR EXISTS(SELECT 1 FROM simulation_runs r INDEXED BY idx_runs_project_candidate_phase_created WHERE r.project_id=c.project_id AND r.candidate_id=c.id AND r.phase='confirmation' AND r.created_at>m.updated_at)
      OR EXISTS(SELECT 1 FROM simulation_runs r INDEXED BY idx_runs_project_revision_phase WHERE r.project_id=c.project_id AND r.candidate_id=c.id AND r.evidence_revision=? AND r.phase IN ('historical','stress','external') AND r.created_at>m.updated_at)
      OR EXISTS(SELECT 1 FROM validations v INDEXED BY idx_validations_candidate_revision_type_created WHERE v.project_id=c.project_id AND v.candidate_id=c.id AND v.evidence_revision=? AND v.validation_type IN ('human_recompute','human_screen') AND v.created_at>m.updated_at)
      OR (m.synthetic_status='PASS' AND EXISTS(SELECT 1 FROM reviewer_models rm WHERE rm.project_id=c.project_id AND rm.research_cycle=c.research_cycle AND rm.evidence_revision=m.evidence_revision AND rm.created_at>m.updated_at)))
    LIMIT 500`,[cycle,rev,projectId,cycle,rev,rev]);
  return [...new Set([...staleRows.map(r=>r.id),...legacyRuleIds])];
}
export async function refreshValidationMatrix(env,projectId,{candidateId=null,candidateIds=null}={}){
  const scoped=candidateId?[candidateId]:Array.isArray(candidateIds)?[...new Set(candidateIds.map(String))]:null;
  const scopeJson=scoped?JSON.stringify(scoped):null;
  const p=await one(env.DB,`SELECT research_cycle,evidence_revision FROM projects WHERE id=?`,[projectId]);
  if(!p)throw new Error('project_not_found');
  const cycle=Number(p.research_cycle||1),rev=Number(p.evidence_revision||0);
  const cands=scoped
    ?await all(env.DB,`SELECT id FROM design_candidates WHERE project_id=? AND research_cycle=? AND id IN (SELECT value FROM json_each(?)) ORDER BY id`,[projectId,cycle,scopeJson])
    :await all(env.DB,`SELECT id FROM design_candidates WHERE project_id=? AND research_cycle=? ORDER BY id`,[projectId,cycle]);
  const config=await one(env.DB,`SELECT constraints_json FROM project_config WHERE project_id=?`,[projectId]);
  const constraints=safeJson(config?.constraints_json,{});
  if(!cands.length)return {rows:0,cycle,revision:rev};
  // The SQLite optimizer previously drove the json_each JOIN from ALL project
  // runs, then scanned the candidate list once per run. On the live system this
  // consumed ~100k rows per 60-candidate matrix task. Use a bounded candidate
  // list as the outer loop and indexed, exact-key latest-row probes instead.
  // No scientific verdict rules are changed; confirmation may still come from
  // an earlier evidence revision of the SAME candidate/current cycle.
  const runMap=new Map(),humanMap=new Map();
  for(let offset=0;offset<cands.length;offset+=60){
    const ids=JSON.stringify(cands.slice(offset,offset+60).map(c=>c.id));
    const [rr,hh]=await env.DB.batch([
      env.DB.prepare(`WITH target AS (SELECT value id FROM json_each(?)), phases(phase) AS (VALUES('historical'),('stress'),('external'))
        SELECT r.candidate_id,r.phase,r.result_json FROM target t
        CROSS JOIN simulation_runs r ON r.id=(SELECT x.id FROM simulation_runs x INDEXED BY idx_runs_project_candidate_phase_created
          WHERE x.project_id=? AND x.candidate_id=t.id AND x.phase='confirmation' ORDER BY x.created_at DESC,x.id DESC LIMIT 1)
        UNION ALL
        SELECT r.candidate_id,r.phase,r.result_json FROM target t CROSS JOIN phases ph
        CROSS JOIN simulation_runs r ON r.id=(SELECT x.id FROM simulation_runs x INDEXED BY idx_runs_project_revision_phase
          WHERE x.project_id=? AND x.evidence_revision=? AND x.phase=ph.phase AND x.candidate_id=t.id ORDER BY x.created_at DESC,x.id DESC LIMIT 1)`).bind(ids,projectId,projectId,rev),
      env.DB.prepare(`WITH target AS (SELECT value id FROM json_each(?)), types(type) AS (VALUES('human_recompute'),('human_screen'))
        SELECT v.candidate_id,v.validation_type,v.status,v.result_json FROM target t CROSS JOIN types ty
        CROSS JOIN validations v ON v.id=(SELECT x.id FROM validations x INDEXED BY idx_validations_candidate_revision_type_created
          WHERE x.project_id=? AND x.candidate_id=t.id AND x.evidence_revision=? AND x.validation_type=ty.type
          ORDER BY x.created_at DESC,x.id DESC LIMIT 1)`).bind(ids,projectId,rev)
    ]);
    for(const r of rr.results||[])runMap.set(`${r.candidate_id}|${r.phase}`,r);
    for(const h of hh.results||[]){const cur=humanMap.get(h.candidate_id);if(!cur||(cur.validation_type==='human_screen'&&h.validation_type==='human_recompute'))humanMap.set(h.candidate_id,h);}
  }
  // Read lazily: only needed to explain why a Synthetic-passing candidate has no Human verdict yet.
  let reviewerModelReady=null;
  const hasReviewerModel=async()=>{
    if(reviewerModelReady===null)reviewerModelReady=!!(await one(env.DB,`SELECT 1 x FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? LIMIT 1`,[projectId,cycle,rev]));
    return reviewerModelReady;
  };
  const fit=await latestReviewerFit(env,projectId);
  const fitDetail=safeJson(fit?.detail_json,{});
  const humanFailed=fit?.action==='reviewer.fit.fail'&&fitDetail.cycle===cycle&&fitDetail.revision===rev;
  const ts=nowIso(),stmts=[];let pass=0,fail=0,hold=0,partial=0;
  for(const c of cands){
    const conf=safeJson(runMap.get(`${c.id}|confirmation`)?.result_json,{}),hist=safeJson(runMap.get(`${c.id}|historical`)?.result_json,{}),stress=safeJson(runMap.get(`${c.id}|stress`)?.result_json,{}),extRun=runMap.get(`${c.id}|external`),ext=extRun?safeJson(extRun.result_json,{}):null,h=humanMap.get(c.id);
    const bisLayer=externalLayer(ext,stress,'BIS',k=>/^official_bis_/i.test(k),constraints),ecbLayer=externalLayer(ext,stress,'ECB',k=>/^official_ecb_/i.test(k),constraints);
    const groups=stress.validation_groups||{};
    const row={
      synthetic_status:withNoninferiority(classStatus(conf.validation_groups?.Synthetic?.classification||conf.classification),conf,{exact:true}),
      historical_status:withNoninferiority(classStatus(hist.validation_groups?.Historical?.classification||hist.classification),hist,{exact:true}),
      adversarial_status:scenarioGate(stress,'Adversarial',k=>!/^official_(bis|ecb)_/i.test(k),constraints),
      bis_status:bisLayer.status,
      ecb_status:ecbLayer.status,
      human_status:'NA'
    };
    // Human: real verdict when a recompute/screen row exists. A Synthetic-passing candidate without one is
    // HOLD (insufficient human evidence), never NA and never an invented PASS. Candidates that did not pass
    // Synthetic confirmation are never sent to the human gate, so they stay NA.
    let humanDetail=null;
    if(humanFailed&&row.synthetic_status==='PASS'){row.human_status='FAIL';humanDetail={status:'FAIL',source:'reviewer_fit',reason:fitDetail.reason,result:fitDetail};}
    else if(h){row.human_status=validationStatus(h.status);const hr=safeJson(h.result_json,{});humanDetail={status:h.status,source:h.validation_type,result:hr,reviewer_performance_status:hr.reviewer_performance_status||'UNKNOWN',scope:'candidate_simulation_not_deployment_approval'};}
    else if(row.synthetic_status==='PASS'){
      row.human_status='HOLD';
      humanDetail={status:'HOLD',source:'pending',reason:(await hasReviewerModel())?'HUMAN_RECOMPUTE_PENDING':'HUMAN_REVIEWER_MODEL_PENDING',result:{}};
    }
    row.overall_status=overall(row);
    if(row.overall_status==='PASS')pass++;else if(row.overall_status==='FAIL')fail++;else if(row.overall_status==='HOLD')hold++;else partial++;
    const detail={failed_dimensions:DIMS.filter(k=>row[k.toLowerCase()+'_status']==='FAIL'),pending_dimensions:DIMS.filter(k=>['HOLD','NA'].includes(row[k.toLowerCase()+'_status'])),synthetic:conf.validation_groups?.Synthetic||null,historical:hist.validation_groups?.Historical||null,adversarial:groups.Adversarial||null,bis:bisLayer.detail,ecb:ecbLayer.detail,human:humanDetail,rules_version:MATRIX_RULES_VERSION};
    stmts.push(env.DB.prepare(`INSERT INTO candidate_validation_matrix(id,project_id,candidate_id,research_cycle,evidence_revision,synthetic_status,historical_status,adversarial_status,bis_status,ecb_status,human_status,overall_status,detail_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,candidate_id,research_cycle,evidence_revision) DO UPDATE SET synthetic_status=excluded.synthetic_status,historical_status=excluded.historical_status,adversarial_status=excluded.adversarial_status,bis_status=excluded.bis_status,ecb_status=excluded.ecb_status,human_status=excluded.human_status,overall_status=excluded.overall_status,detail_json=excluded.detail_json,updated_at=excluded.updated_at`).bind(uid('vmat'),projectId,c.id,cycle,rev,row.synthetic_status,row.historical_status,row.adversarial_status,row.bis_status,row.ecb_status,row.human_status,row.overall_status,JSON.stringify(detail),ts));
  }
  for(let i=0;i<stmts.length;i+=50)await env.DB.batch(stmts.slice(i,i+50));
  return {rows:cands.length,pass,fail,hold,partial,cycle,revision:rev};
}
async function matrixRows(env,projectId,cycle,rev){
  return all(env.DB,`SELECT m.*,c.estimator,c.sigma,c.alpha,c.authority_k,c.delay_d,c.max_regret,c.status candidate_status FROM candidate_validation_matrix m JOIN design_candidates c ON c.id=m.candidate_id WHERE m.project_id=? AND m.research_cycle=? AND m.evidence_revision=? ORDER BY CASE m.overall_status WHEN 'PASS' THEN 1 WHEN 'PARTIAL' THEN 2 WHEN 'HOLD' THEN 3 WHEN 'FAIL' THEN 4 ELSE 5 END, COALESCE(c.max_regret,999999),c.authority_k DESC,c.sigma`,[projectId,cycle,rev]);
}
export async function getValidationMatrix(env,projectId){
  const p=await one(env.DB,`SELECT name,research_cycle,evidence_revision FROM projects WHERE id=?`,[projectId]);if(!p)throw new Error('project_not_found');
  const currentCycle=Number(p.research_cycle||1),currentRev=Number(p.evidence_revision||0);
  let cycle=currentCycle,rev=currentRev,rows=await matrixRows(env,projectId,cycle,rev),stale=false,snapshotUpdatedAt=null;
  // Matrix is a derived D1 cache, not the source of truth. A migration (0024), interrupted G3, or new run
  // arriving before G3 can leave it empty/stale.
  // v0.10.14 (503 fix): staleness is decided PER CANDIDATE in SQL. Older builds compared the newest run with
  // the OLDEST cached row (per-candidate refreshes never advance that minimum), so practically every GET
  // rebuilt all 192 rows, and a "legacy NA" probe loaded every stress result_json into the Worker. Both blew
  // the CPU limit (intermittent 503). Now at most MATRIX_INLINE_REFRESH candidates are rebuilt per request.
  // v0.10.16: the dashboard polls this endpoint. The per-candidate staleness probe (~600 D1 rows) runs at most
  // every MATRIX_STALE_CHECK_SECONDS (default 300) per project; rows written by compute jobs are already fresh.
  let staleIds=[];
  const legacyOnly=rows.some(r=>Number(safeJson(r.detail_json,{}).rules_version||0)!==MATRIX_RULES_VERSION);
  const checkMs=Math.max(0,Number(env.MATRIX_STALE_CHECK_SECONDS??300))*1000;
  let checkDue=true;
  const total=Number((await one(env.DB,`SELECT candidate_total n FROM project_cycle_stats WHERE project_id=? AND research_cycle=?`,[projectId,currentCycle]).catch(()=>null))?.n??-1);
  if(checkMs>0&&rows.length&&!legacyOnly&&(total<0||rows.length>=total)){try{const {sweepDueDurable}=await import('./orchestrator.js');checkDue=await sweepDueDurable(env,projectId,'matrix_stale_check',checkMs);}catch(_){checkDue=true;}}
  if(checkDue)staleIds=await staleMatrixCandidates(env,projectId,{cycle:currentCycle,rev:currentRev,rows});
  // On the production Worker (hybrid/github-actions executor) rebuilding even a few rows can exceed the CPU
  // limit, so the default there is 0: cached rows are served and a background job rebuilds the rest.
  const onWorker=['hybrid','github-actions'].includes(String(env.COMPUTE_EXECUTOR||''))&&env.EXTERNAL_RUNTIME!=='github-actions';
  const inlineLimit=Math.max(0,Number(env.MATRIX_INLINE_REFRESH??(onWorker?0:40)));
  let pendingRefresh=staleIds.length;
  if(staleIds.length&&inlineLimit>0){
    const batch=staleIds.slice(0,inlineLimit);pendingRefresh=staleIds.length-batch.length;
    await refreshValidationMatrix(env,projectId,{candidateIds:batch});
    rows=await matrixRows(env,projectId,currentCycle,currentRev);
  }
  if(pendingRefresh>0){try{await enqueueOnce(env,projectId,'refresh_validation_matrix',{},86);}catch(_){}}
  // A new revision can contain placeholder NA rows. Treat them as not yet validated,
  // retaining the last informative snapshot instead of rendering a wiped figure.
  const noObservedGates = rs => !rs.some(r=>DIMS.some(k=>['PASS','FAIL','HOLD'].includes(r[k.toLowerCase()+'_status'])));
  // A carried-forward confirmation alone is not an informative *new revision* snapshot.
  // Preserve the last known full matrix until any genuinely new result arrives.
  const inheritedOnly=rows.length&&rows.every(r=>['NA','HOLD'].includes(r.historical_status)&&['NA','HOLD'].includes(r.adversarial_status)&&['NA','HOLD'].includes(r.bis_status)&&['NA','HOLD'].includes(r.ecb_status)&&['NA','HOLD'].includes(r.human_status));
  const hasCurrentResult=inheritedOnly?await one(env.DB,`SELECT 1 x FROM simulation_runs r JOIN design_candidates c ON c.id=r.candidate_id WHERE r.project_id=? AND c.research_cycle=? AND r.evidence_revision=? AND r.phase IN ('confirmation','historical','stress','external','recompute') LIMIT 1`,[projectId,currentCycle,currentRev]):null;
  if(!rows.length || noObservedGates(rows) || (inheritedOnly&&!hasCurrentResult)){
    const snap=await one(env.DB,`SELECT research_cycle,evidence_revision,MAX(updated_at) updated_at FROM candidate_validation_matrix WHERE project_id=? AND (research_cycle<? OR (research_cycle=? AND evidence_revision<?)) GROUP BY research_cycle,evidence_revision ORDER BY research_cycle DESC,evidence_revision DESC LIMIT 1`,[projectId,currentCycle,currentCycle,currentRev]);
    if(snap){ cycle=Number(snap.research_cycle||1);rev=Number(snap.evidence_revision||0);snapshotUpdatedAt=snap.updated_at||null;rows=await matrixRows(env,projectId,cycle,rev);stale=rows.length>0; }
  }
  if(!snapshotUpdatedAt&&rows.length)snapshotUpdatedAt=rows.reduce((m,r)=>String(r.updated_at||'')>String(m||'')?r.updated_at:m,null);
  const summary={total:rows.length,PASS:0,PARTIAL:0,HOLD:0,FAIL:0,NA:0,dimensions:{}};
  for(const k of DIMS)summary.dimensions[k]={PASS:0,HOLD:0,FAIL:0,NA:0};
  for(const r of rows){summary[r.overall_status]=(summary[r.overall_status]||0)+1;for(const k of DIMS){const s=r[k.toLowerCase()+'_status']||'NA';summary.dimensions[k][s]=(summary.dimensions[k][s]||0)+1;}}
  return {refresh_pending:pendingRefresh,project_id:projectId,project_name:p.name||projectId,cycle,revision:rev,current_cycle:currentCycle,current_revision:currentRev,stale,stale_reason:stale?'CURRENT_REVISION_REVALIDATION_PENDING':null,snapshot_updated_at:snapshotUpdatedAt,served_at:nowIso(),generated_at:snapshotUpdatedAt||nowIso(),basis:stale?'LAST_KNOWN_VALID_SNAPSHOT':'CURRENT_PROJECT_ONLY',dimensions:DIMS,summary,rows:rows.map(r=>({...r,stopped:stoppedReason(r.candidate_status),detail:safeJson(r.detail_json,{})}))};
}
