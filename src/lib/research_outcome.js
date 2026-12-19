import {one,all,run,audit,enqueueOnce} from './db.js';
import {safeJson,nowIso} from './util.js';

// Research outcome is deliberately not a regulatory/deployment decision.
export async function researchOutcome(env,projectId,cycle,rev){
 const row=await one(env.DB,'SELECT outcome_json FROM research_outcomes WHERE project_id=? AND research_cycle=? AND evidence_revision=?',[projectId,cycle,rev]);
 return safeJson(row?.outcome_json,null);
}
export async function finishResearchOutcome(env,projectId,cycle,rev,{reason=null}={}){
 const existing=await researchOutcome(env,projectId,cycle,rev);
 if(existing)return existing;
 const p=await one(env.DB,'SELECT research_cycle,evidence_revision FROM projects WHERE id=?',[projectId]);
 if(Number(p?.research_cycle)!==cycle||Number(p?.evidence_revision)!==rev)return null;
 const model=await one(env.DB,'SELECT id,model_json FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1',[projectId,cycle,rev]);
 const m=safeJson(model?.model_json,{});
 const counts=await all(env.DB,`SELECT v.validation_type,v.status,COUNT(*) n FROM validations v JOIN design_candidates c ON c.id=v.candidate_id WHERE v.project_id=? AND c.research_cycle=? AND v.evidence_revision=? AND NOT EXISTS(SELECT 1 FROM validations x WHERE x.project_id=v.project_id AND x.candidate_id=v.candidate_id AND x.evidence_revision=v.evidence_revision AND x.validation_type=v.validation_type AND (x.created_at>v.created_at OR (x.created_at=v.created_at AND x.id>v.id))) GROUP BY v.validation_type,v.status`,[projectId,cycle,rev]);
 const accepted=counts.some(x=>x.validation_type==='human_recompute'&&x.status==='CONFIRM'&&Number(x.n)>0);
 const outcome={status:'RESEARCH_ANALYSIS_COMPLETE',cycle,revision:rev,reason,reviewer_model_id:model?.id||null,human_performance:m.performance_status||'NOT_EVALUATED',human_gate:m.sample_gate||null,validation_counts:counts,deployment_eligibility:reason||m.deployment_eligible===false||!accepted?'NOT_ESTABLISHED':'REQUIRES_SEPARATE_APPROVAL',scope:'Completion of the registered internal analysis, not proof of hypotheses or external validity'};
 const result=await run(env.DB,`INSERT OR IGNORE INTO research_outcomes(project_id,research_cycle,evidence_revision,outcome_json,created_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM projects WHERE id=? AND research_cycle=? AND evidence_revision=?)`,[projectId,cycle,rev,JSON.stringify(outcome),nowIso(),projectId,cycle,rev]);
 if(Number(result.meta?.changes||0)){await audit(env,projectId,'agent','research.analysis.complete','project',projectId,outcome);await enqueueOnce(env,projectId,'generate_report',{},95);}
 return outcome;
}
