import { all, one, run, audit, enqueue, enqueueMany } from './db.js';
import { nowIso, uid, safeJson, sha256Hex, stableStringify } from './util.js';
import { refreshValidationMatrix } from './validation_matrix.js';

// Human-reviewer recompute targets: every Synthetic-confirmed candidate (status='confirmed_feasible') of the
// current cycle, not only robust-CONFIRMed ones. Otherwise the External Validation Matrix Human column stays
// N/A until a candidate has already passed every other gate. Approval still requires a robust CONFIRM: only
// robust-confirmed candidates get 'human_recompute'; the rest get display-only 'human_screen' (see finalize).
export async function enqueueRecompute(env,projectId){
  const p=await one(env.DB,`SELECT research_cycle,evidence_revision FROM projects WHERE id=?`,[projectId]); const cycle=Number(p?.research_cycle||1),rev=Number(p?.evidence_revision||0);
  const rm=await one(env.DB,'SELECT id FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1',[projectId,cycle,rev]);
  if(!rm)return {queued:0,reason:'empirical_reviewer_model_required'};
  const targets=await all(env.DB,`SELECT c.id id FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible' AND NOT EXISTS(SELECT 1 FROM simulation_runs r WHERE r.candidate_id=c.id AND r.phase='recompute' AND r.evidence_revision=?) ORDER BY c.id`,[projectId,cycle,rev]);
  const queued=await enqueueMany(env,projectId,'compute_candidate',targets.map(c=>({candidate_id:c.id,phase:'recompute',cycle:0,evidence_revision:rev})),70);   // 루프 안 개별 enqueue → 배치
  await audit(env,projectId,'agent','recompute.queued','project',projectId,{queued,model:'empirical_reviewer',evidence_revision:rev,scope:'confirmed_feasible'});
  return{queued};
}
export async function finalizeRecompute(env,projectId){
  const p=await one(env.DB,`SELECT research_cycle,evidence_revision FROM projects WHERE id=?`,[projectId]); const cycle=Number(p?.research_cycle||1),rev=Number(p?.evidence_revision||0);
  const ids=await all(env.DB,`SELECT c.id id FROM design_candidates c WHERE c.project_id=? AND c.research_cycle=? AND c.status='confirmed_feasible'`,[projectId,cycle]);
  const robust=new Set((await all(env.DB,`SELECT DISTINCT v.candidate_id id FROM validations v JOIN design_candidates c ON c.id=v.candidate_id WHERE v.project_id=? AND c.research_cycle=? AND v.validation_type='robust' AND v.status='CONFIRM' AND v.evidence_revision=? AND NOT EXISTS(SELECT 1 FROM validations x WHERE x.candidate_id=v.candidate_id AND x.validation_type=v.validation_type AND x.evidence_revision=v.evidence_revision AND (x.created_at>v.created_at OR (x.created_at=v.created_at AND x.id>v.id)))`,[projectId,cycle,rev])).map(x=>x.id));  // same scope as orchestrator robustConfirmed (keeps finalize/advance counts aligned)
  // 후보마다 recompute 실행 1건을 조회하던 N+1 루프 → 프로젝트 단위 1회 조회 후 후보별 최신값 선택
  const runs=await all(env.DB,`SELECT candidate_id,result_json FROM simulation_runs WHERE project_id=? AND phase='recompute' AND evidence_revision=? ORDER BY created_at DESC`,[projectId,rev]);
  const latest=new Map(); for(const r of runs) if(!latest.has(r.candidate_id)) latest.set(r.candidate_id,r);
  // Idempotent: a candidate that already has its current-revision verdict is only rewritten when a recompute run changes it.
  const prior=await all(env.DB,`SELECT candidate_id,validation_type,status,result_json FROM validations WHERE project_id=? AND evidence_revision=? AND validation_type IN ('human_recompute','human_screen') ORDER BY created_at DESC`,[projectId,rev]);
  const have=new Map(); for(const v of prior){const k=v.candidate_id+'|'+v.validation_type; if(!have.has(k))have.set(k,v);}
  let confirmed=0,rejected=0,hold=0,screened=0; const stmts=[],ts=nowIso();
  for(const x of ids){
    const r=latest.get(x.id)||null;
    if(!r)continue; // incomplete candidates remain pending, not a recorded recomputation verdict
    const ev=r?safeJson(r.result_json,{}):null;
    const status=!ev?'HOLD':ev.classification==='FEASIBLE'?'CONFIRM':ev.classification==='INFEASIBLE'?'REJECT':'HOLD';
    const type=robust.has(x.id)?'human_recompute':'human_screen';
    const prev=have.get(x.id+'|'+type),prevDetail=safeJson(prev?.result_json,{});
    // A placeholder HOLD written before a run existed is not a completed result.
    // Only coalesce if both the verdict and the actual classification/model agree.
    if(prev&&prev.status===status&&prevDetail.classification===(ev?.classification||null)&&prevDetail.reviewer_model_id===(ev?.reviewer_model_id||null)){
      if(type==='human_recompute'){if(prev.status==='CONFIRM')confirmed++;else if(prev.status==='REJECT')rejected++;else hold++;}
      continue;
    }
    if(type==='human_recompute'){if(status==='CONFIRM')confirmed++;else if(status==='REJECT')rejected++;else hold++;}
    else screened++;
    stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO validations(id,project_id,candidate_id,validation_type,status,result_json,created_at,evidence_revision) VALUES(?,?,?,?,?,?,?,?)`).bind('val_'+await sha256Hex(stableStringify({projectId,cycle,rev,candidate:x.id,type,status,ev})),projectId,x.id,type,status,JSON.stringify({classification:ev?.classification||null,metrics:ev?.metrics||null,ci:ev?.ci||null,boundary_score:ev?.boundary_score||null,reviewer_used:ev?.reviewer_used||false,reviewer_model_id:ev?.reviewer_model_id||null,reviewer_performance_status:ev?.reviewer_performance_status||'LEGACY',scope:type==='human_recompute'?'robust_confirmed':'matrix_screen_only'}),ts,rev));
  }
  for(let i=0;i<stmts.length;i+=50)await env.DB.batch(stmts.slice(i,i+50));
  const result={confirmed,rejected,hold,screened,total:ids.length,robust_confirmed:robust.size};await refreshValidationMatrix(env,projectId);await audit(env,projectId,'agent','recompute.finalize','project',projectId,result);if(confirmed>0){const rm=await one(env.DB,'SELECT model_json FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1',[projectId,cycle,rev]);if(rm&&safeJson(rm.model_json,{}).deployment_eligible!==false)await enqueue(env,projectId,'approve_project',{},90);}return result;
}
