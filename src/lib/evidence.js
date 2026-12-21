import { one, all, run, audit, enqueueOnce } from './db.js';
import { nowIso, uid } from './util.js';
import { bust } from './memo.js';

const STAGES=['define','measure','compute','validate','recompute','approved','report'];
export function impactForEvidence(kind){
  const k=String(kind||'').toUpperCase();
  if(k==='HUMAN_TRIAL'||k==='HUMAN_REVIEW'||k==='REVERIFICATION_REVIEW') return 'validate';
  if(k==='RAW_OBSERVATION'||k==='EXTERNAL_DATA'||k==='EMPIRICAL_EPISODE') return 'measure';
  if(k==='SCENARIO'||k==='BENCHMARK_UPDATE') return 'compute';
  if(k==='DESIGN_CHANGE'||k==='CONSTRAINT_CHANGE'||k==='RQ_CHANGE') return 'define';
  return 'validate';
}
function earlierStage(a,b){
  const ia=STAGES.indexOf(a),ib=STAGES.indexOf(b); if(ia<0)return b;if(ib<0)return a;return ia<=ib?a:b;
}
async function snapshot(env,p,reason,nextRevision,nextCycle){
  // Snapshot is audit metadata, not an analytical aggregate. Reuse materialized cycle counters
  // instead of rescanning the two largest tables whenever evidence changes.
  const counts=await one(env.DB,`SELECT
    COALESCE(s.candidate_total,p.candidate_count,0) candidates,
    COALESCE(s.simulation_total,0) runs,
    (SELECT COUNT(*) FROM validations v WHERE v.project_id=p.id AND (v.evidence_revision IS NULL OR v.evidence_revision<=p.evidence_revision)) validations,
    (SELECT COUNT(*) FROM approvals a WHERE a.project_id=p.id) approvals,
    (SELECT COUNT(*) FROM reports r WHERE r.project_id=p.id) reports
    FROM projects p LEFT JOIN project_cycle_stats s ON s.project_id=p.id AND s.research_cycle=p.research_cycle
    WHERE p.id=?`,[p.id]);
  const snap={project_status:p.status,current_stage:p.current_stage,research_cycle:Number(p.research_cycle||1),evidence_revision:Number(p.evidence_revision||0),counts};
  await run(env.DB,`INSERT INTO evidence_snapshots(id,project_id,research_cycle,evidence_revision,reason,snapshot_json,created_at) VALUES(?,?,?,?,?,?,?)`,[uid('snapshot'),p.id,Number(p.research_cycle||1),nextRevision,reason,JSON.stringify(snap),nowIso()]);
}
export const AUTO_INGEST_SOURCES=new Set(['scheduled_collector','official_inline_collector']);
export async function isHumanFrozen(env,projectId){
  try{const r=await one(env.DB,`SELECT human_freeze FROM projects WHERE id=?`,[projectId]);return Number(r?.human_freeze||0)===1;}catch(_){return false;}
}
export async function assertNotHumanFrozen(env,projectId){
  if(await isHumanFrozen(env,projectId)){const e=new Error('human_freeze_active');e.code='human_freeze_active';throw e;}
}
export async function setHumanFreeze(env,projectId,{enabled,reason=null}={}){
  const p=await one(env.DB,`SELECT research_cycle,human_freeze FROM projects WHERE id=?`,[projectId]);if(!p)throw new Error('project_not_found');
  const on=enabled?1:0,ts=nowIso(),cycle=Number(p.research_cycle||1);
  await run(env.DB,`UPDATE projects SET human_freeze=?,human_freeze_at=?,human_freeze_reason=?,human_freeze_cycle=? WHERE id=?`,[on,on?ts:null,on?(reason?String(reason).slice(0,200):null):null,on?cycle:null,projectId]);
  bust(env,projectId);
  await audit(env,projectId,'admin',on?'human_freeze.enabled':'human_freeze.disabled','project',projectId,{research_cycle:cycle,reason:reason||null});
  return {human_freeze:!!on,research_cycle:cycle,human_freeze_at:on?ts:null};
}
export async function registerEvidence(env,projectId,{kind,impact_from=null,source='user',detail={},force_new_cycle=false,config_update=null}={}){
  const p=await one(env.DB,`SELECT * FROM projects WHERE id=?`,[projectId]);if(!p)throw new Error('project_not_found');
  const impact=impact_from||impactForEvidence(kind);
  const started=await one(env.DB,`SELECT 1 x FROM design_candidates WHERE project_id=? AND research_cycle=? LIMIT 1`,[projectId,Number(p.research_cycle||1)]);
  // v0.10.13: scheduled/inline collectors only append data. They must never open a new research cycle,
  // because a cycle change strands human participants, sessions and invite codes. The rows stay in the
  // raw tables; the next deliberate design/evidence change picks them up.
  if(started && AUTO_INGEST_SOURCES.has(String(source)) && ['EXTERNAL_DATA','EMPIRICAL_EPISODE'].includes(String(kind||'').toUpperCase())){
    await run(env.DB,`UPDATE projects SET deferred_data_events=COALESCE(deferred_data_events,0)+1,deferred_data_at=? WHERE id=?`,[nowIso(),projectId]);
    await audit(env,projectId,'agent','evidence.deferred','project',projectId,{kind,source,research_cycle:Number(p.research_cycle||1),detail});
    return{deferred:true,evidence_revision:Number(p.evidence_revision||0),research_cycle:Number(p.research_cycle||1),impact_from:impact,full_cycle:false};
  }
  const fullCycle=!!started && (force_new_cycle||['define','measure','compute'].includes(impact));
  // v0.10.12: a frozen human experiment must never be moved to a new research cycle.
  if(fullCycle && Number(p.human_freeze||0)===1){const e=new Error('human_freeze_active');e.code='human_freeze_active';throw e;}
  const nextRevision=Number(p.evidence_revision||0)+1,nextCycle=Number(p.research_cycle||1)+(fullCycle?1:0),ts=nowIso();
  if(fullCycle) await snapshot(env,p,`${kind}:${impact}`,nextRevision,nextCycle);
  const from=earlierStage(earlierStage(p.current_stage||impact,p.revalidation_from||impact),impact);
  await env.DB.batch([
    ...(config_update?[env.DB.prepare('UPDATE project_config SET design_json=?,constraints_json=?,benchmark_json=?,validation_json=? WHERE project_id=?').bind(JSON.stringify(config_update.design),JSON.stringify(config_update.constraints),JSON.stringify(config_update.benchmark),JSON.stringify(config_update.validation),projectId)]:[]),
    env.DB.prepare(`UPDATE projects SET evidence_revision=?,research_cycle=?,revalidation_from=?,approval_stale=1,last_evidence_at=?,status='revalidating',current_stage=?,reviewer_hold_marker=NULL,candidate_count=CASE WHEN ? THEN 0 ELSE candidate_count END,updated_at=? WHERE id=?`).bind(nextRevision,nextCycle,from,ts,from,fullCycle?1:0,ts,projectId),
    env.DB.prepare(`UPDATE approvals SET stale_at=COALESCE(stale_at,?),stale_reason=COALESCE(stale_reason,?) WHERE project_id=? AND stale_at IS NULL`).bind(ts,`${kind}:${impact}`,projectId),
    env.DB.prepare(`UPDATE reports SET stale_at=COALESCE(stale_at,?),stale_reason=COALESCE(stale_reason,?) WHERE project_id=? AND stale_at IS NULL`).bind(ts,`${kind}:${impact}`,projectId),
    env.DB.prepare(`INSERT INTO evidence_events(id,project_id,evidence_revision,research_cycle,evidence_kind,impact_from,source,detail_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)`).bind(uid('evidence'),projectId,nextRevision,nextCycle,String(kind||'UNKNOWN'),impact,String(source||''),JSON.stringify(detail||{}),ts)
  ]);
  if(fullCycle){
    await run(env.DB,`UPDATE jobs SET status='superseded',locked_at=NULL,last_error='superseded_by_evidence_revision',updated_at=? WHERE project_id=? AND status IN ('queued','running') AND type IN ('seed_candidates','compute_candidate','validate_project','fit_reviewer','recompute_project','finalize_recompute','approve_project','generate_report')`,[ts,projectId]);
  }
  // Human evidence reuses robust computation, but reviewer model + recompute must be refreshed.
  if(impact==='validate' && String(kind||'').toUpperCase()==='REVERIFICATION_REVIEW') await enqueueOnce(env,projectId,'validate_project',{},58,1);
  else if(impact==='validate') await enqueueOnce(env,projectId,'fit_reviewer',{},60,1);
  else if(impact==='measure') await enqueueOnce(env,projectId,'measure_project',{},30,1);
  else if(impact==='compute') await enqueueOnce(env,projectId,'seed_candidates',{},35,1);
  else await enqueueOnce(env,projectId,'define_project',{},10,1);
  bust(env,projectId);
  await audit(env,projectId,'agent','evidence.registered','project',projectId,{kind,impact,source,nextRevision,nextCycle,fullCycle,detail});
  return{evidence_revision:nextRevision,research_cycle:nextCycle,impact_from:impact,full_cycle:fullCycle};
}

// v0.10.14 — human-evidence batching.
// Every participant answer used to call registerEvidence(HUMAN_TRIAL) directly, i.e. bump evidence_revision
// (r4,024 → r4,025 …), mark approvals STALE and — because historical/stress/recompute runs are keyed on the
// revision — invalidate every robust run of every confirmed candidate. With ~4,000 answers the robust
// queue could never catch up. Answers are now stored immediately (reviewer_trials is the source of truth)
// and the revision is advanced once per batch window by flushDeferredHumanEvidence().
export function humanBatchMinutes(env){const v=Number(env?.HUMAN_EVIDENCE_BATCH_MINUTES??360);return Number.isFinite(v)&&v>=0?v:360;}
export async function deferHumanEvidence(env,projectId,{kind='HUMAN_TRIAL',source='human_qc_main_v2',detail={}}={}){
  if(humanBatchMinutes(env)===0)return registerEvidence(env,projectId,{kind,source,detail});
  try{
    const ts=nowIso();
    const r=await run(env.DB,`UPDATE projects SET deferred_human_events=COALESCE(deferred_human_events,0)+1,deferred_human_first_at=COALESCE(deferred_human_first_at,?) WHERE id=?`,[ts,projectId]);
    if(!Number(r?.meta?.changes||0))throw new Error('project_not_found');
    const p=await one(env.DB,`SELECT research_cycle,evidence_revision,deferred_human_events,deferred_human_first_at FROM projects WHERE id=?`,[projectId]);
    const due=new Date(Date.parse(p?.deferred_human_first_at||ts)+humanBatchMinutes(env)*60000).toISOString();
    return {deferred:true,kind,pending_human_events:Number(p?.deferred_human_events||1),evidence_revision:Number(p?.evidence_revision||0),research_cycle:Number(p?.research_cycle||1),batch_due_at:due};
  }catch(e){
    if(String(e.message||e)==='project_not_found')throw e;
    // Migration 0039 not applied yet: keep the legacy per-answer behaviour rather than losing evidence.
    return registerEvidence(env,projectId,{kind,source,detail});
  }
}
export async function flushDeferredHumanEvidence(env,{projectId=null,force=false,limit=4}={}){
  const minutes=humanBatchMinutes(env),cutoff=new Date(Date.now()-minutes*60000).toISOString();
  let rows=[];
  try{
    rows=projectId
      ? await all(env.DB,`SELECT id,deferred_human_events n,deferred_human_first_at first_at FROM projects WHERE id=? AND COALESCE(deferred_human_events,0)>0 ${force?'':'AND deferred_human_first_at<=?'}`,force?[projectId]:[projectId,cutoff])
      : await all(env.DB,`SELECT id,deferred_human_events n,deferred_human_first_at first_at FROM projects WHERE COALESCE(deferred_human_events,0)>0 ${force?'':'AND deferred_human_first_at<=?'} ORDER BY deferred_human_first_at LIMIT ?`,force?[limit]:[cutoff,limit]);
  }catch(_){return {flushed:0,unavailable:true};}
  const out=[];
  for(const r of rows){
    const n=Number(r.n||0);
    // Reset first so answers arriving during registerEvidence start a new window instead of being lost.
    const claim=await run(env.DB,`UPDATE projects SET deferred_human_events=MAX(0,COALESCE(deferred_human_events,0)-?),deferred_human_first_at=CASE WHEN COALESCE(deferred_human_events,0)-?>0 THEN ? ELSE NULL END WHERE id=? AND COALESCE(deferred_human_events,0)>=?`,[n,n,nowIso(),r.id,n]);
    if(!Number(claim?.meta?.changes||0))continue;
    const ev=await registerEvidence(env,r.id,{kind:'HUMAN_TRIAL',source:'human_batch_coalescer',detail:{batched_observations:n,first_at:r.first_at,window_minutes:minutes}});
    out.push({project_id:r.id,observations:n,evidence_revision:ev.evidence_revision});
  }
  return {flushed:out.length,projects:out};
}

export async function approvalGates(env,projectId){
  // One indexed statement replaces the former 7 D1 round-trips. EXISTS stops at the first hit.
  const g=await one(env.DB,`SELECT p.research_cycle,p.evidence_revision,p.approval_stale,p.revalidation_from,
    EXISTS(SELECT 1 FROM research_protocols rp WHERE rp.project_id=p.id AND rp.research_cycle=p.research_cycle LIMIT 1) protocol_ok,
    EXISTS(SELECT 1 FROM design_candidates c WHERE c.project_id=p.id AND c.research_cycle=p.research_cycle AND c.status='confirmed_feasible' LIMIT 1) compute_ok,
    EXISTS(SELECT 1 FROM validations v JOIN design_candidates c ON c.id=v.candidate_id WHERE v.project_id=p.id AND c.research_cycle=p.research_cycle AND v.evidence_revision=p.evidence_revision AND v.validation_type='robust' AND v.status='CONFIRM' AND NOT EXISTS(SELECT 1 FROM validations x WHERE x.candidate_id=v.candidate_id AND x.validation_type=v.validation_type AND x.evidence_revision=v.evidence_revision AND (x.created_at>v.created_at OR (x.created_at=v.created_at AND x.id>v.id))) LIMIT 1) robust_ok,
    EXISTS(SELECT 1 FROM reviewer_models rm WHERE rm.project_id=p.id AND rm.research_cycle=p.research_cycle AND rm.evidence_revision=p.evidence_revision AND COALESCE(json_extract(rm.model_json,'$.deployment_eligible'),1)=1 LIMIT 1) reviewer_ok,
    EXISTS(SELECT 1 FROM reviewer_models rm WHERE rm.project_id=p.id AND rm.research_cycle=p.research_cycle AND rm.evidence_revision=p.evidence_revision LIMIT 1) reviewer_fitted,
    (SELECT json_extract(rm.model_json,'$.performance_status') FROM reviewer_models rm WHERE rm.project_id=p.id AND rm.research_cycle=p.research_cycle AND rm.evidence_revision=p.evidence_revision ORDER BY version DESC LIMIT 1) reviewer_performance_status,
    EXISTS(SELECT 1 FROM validations v JOIN design_candidates c ON c.id=v.candidate_id WHERE v.project_id=p.id AND c.research_cycle=p.research_cycle AND v.evidence_revision=p.evidence_revision AND v.validation_type='human_recompute' AND v.status='CONFIRM' LIMIT 1) recompute_ok,
    EXISTS(SELECT 1 FROM approvals a WHERE a.project_id=p.id AND a.research_cycle=p.research_cycle AND a.evidence_revision=p.evidence_revision AND a.decision='SCIENTIFICALLY_APPROVED' AND a.stale_at IS NULL LIMIT 1) signoff_ok
    FROM projects p WHERE p.id=?`,[projectId]);
  if(!g)return null;
  const cycle=Number(g.research_cycle||1),rev=Number(g.evidence_revision||0);
  const gates=[
    {id:'G1',name:'Protocol Frozen',status:Number(g.protocol_ok)?'PASS':'WAIT'},
    {id:'G2',name:'Compute Confirmed',status:Number(g.compute_ok)?'PASS':'WAIT'},
    {id:'G3',name:'Robust Validation',status:Number(g.robust_ok)?'PASS':'WAIT'},
    {id:'G4',name:'Human Validation',status:Number(g.reviewer_ok)?'PASS':Number(g.reviewer_fitted)?(g.reviewer_performance_status==='FAIL'?'FAIL':'HOLD'):'WAIT'},
    {id:'G5',name:'Recompute Confirmed',status:Number(g.recompute_ok)?'PASS':'WAIT'},
    {id:'G6',name:'Scientific Sign-off',status:Number(g.signoff_ok)?'PASS':'WAIT'}
  ];
  return{research_cycle:cycle,evidence_revision:rev,stale:!!g.approval_stale,revalidation_from:g.revalidation_from,gates,passed:gates.filter(x=>x.status==='PASS').length,total:gates.length};
}
