// G4 diagnosis and the preregistered successor of the human task.
// Diagnosis reads stored answers only. The successor never edits the finished experiment: it opens a new research cycle with
// a different frozen task hash, so earlier answers cannot be pooled into it, and it keeps the 0.15 criterion.
import {all,one,audit} from './db.js';
import {safeJson,mulberry32,quantile} from './util.js';
import {latestDefinition} from './define.js';
import {registerEvidence,assertNotHumanFrozen} from './evidence.js';
import {isReplicationCycle} from './human_pool.js';
import {readHumanAnalysis} from './human_analysis.js';
import {humanProtocolSettings} from './human_trials.js';
import {bust} from './memo.js';

export const IMPROVED_MODE='calibration_explanation_v1';
export const PLANNED_PARTICIPANTS=40;
// Discrimination reached by always following the displayed cues (180,000 generated main trials, noise SD 0.18).
export const CUE_RULE_CEILING=0.587;
export const cueSuggestsStop=task=>task?.risk_band==='높음'||(task?.risk_band==='중간'&&task?.anomaly_indicator==='상승');

const share=(xs,f)=>xs.length?xs.filter(f).length/xs.length:null;
const diff=(a,b)=>a==null||b==null?null:a-b;
function effects(rows){
 const acc=r=>r.accept,conf=[...new Set(rows.map(r=>r.confidence))].sort((a,b)=>a-b),lo=conf[0],hi=conf.at(-1);
 const strata=conf.map(c=>{const x=rows.filter(r=>r.confidence===c);return {n:x.length,d:diff(share(x.filter(r=>r.correct),acc),share(x.filter(r=>!r.correct),acc))};}).filter(x=>x.d!=null),n=strata.reduce((a,x)=>a+x.n,0);
 return {discrimination:diff(share(rows.filter(r=>r.correct),acc),share(rows.filter(r=>!r.correct),acc)),
  within_confidence:n?strata.reduce((a,x)=>a+x.d*x.n,0)/n:null,
  cue_effect:diff(share(rows.filter(r=>r.cue_agrees===true),acc),share(rows.filter(r=>r.cue_agrees===false),acc)),
  confidence_effect:conf.length>1?diff(share(rows.filter(r=>r.confidence===hi),acc),share(rows.filter(r=>r.confidence===lo),acc)):null};
}
export function analyzeAnswers(rows,B=400){
 const point=effects(rows),groups=new Map();for(const r of rows){const g=groups.get(r.participant)||[];g.push(r);groups.set(r.participant,g);}
 const gs=[...groups.values()],rng=mulberry32(20261227),draws=[];
 if(gs.length>1)for(let b=0;b<B;b++){const x=[];for(let i=0;i<gs.length;i++)x.push(...gs[Math.floor(rng()*gs.length)]);draws.push(effects(x));}
 const out={};for(const k of Object.keys(point)){const v=draws.map(d=>d[k]).filter(Number.isFinite);out[k]={estimate:point[k],lo:v.length?quantile(v,.025):null,hi:v.length?quantile(v,.975):null};}
 return {trials:rows.length,participants:gs.length,effects:out,by_confidence:[...new Set(rows.map(r=>r.confidence))].sort((a,b)=>a-b).map(c=>{const x=rows.filter(r=>r.confidence===c);return {confidence:c,trials:x.length,ai_accuracy:share(x,r=>r.correct),accept_rate:share(x,r=>r.accept)};})};
}
export function classifyCause(a,status){
 const cue=a.effects.cue_effect,conf=a.effects.confidence_effect;
 if(!a.trials)return 'NO_DATA';
 if(status==='PASS')return 'CRITERION_MET';
 const usesCue=cue.lo!=null&&cue.lo>0,usesConfidence=conf.lo!=null&&conf.lo>0;
 return usesConfidence&&!usesCue?'CONFIDENCE_FOLLOWING':usesCue?'WEAK_CUE_USE':'NO_CUE_USE';
}
export async function humanDiagnosis(env,projectId){
 const p=await one(env.DB,'SELECT * FROM projects WHERE id=?',[projectId]);if(!p)throw Error('project_not_found');
 const def=await latestDefinition(env,projectId),v=def?.content?.validation||{},settings=humanProtocolSettings(def),cycle=Number(p.research_cycle||1);
 const rm=await one(env.DB,'SELECT model_json,created_at FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1',[projectId,cycle,Number(p.evidence_revision||0)]);
 const model=safeJson(rm?.model_json,{}),analysis=await readHumanAnalysis(env,projectId,{model:rm});
 const rec=new Map((await all(env.DB,`SELECT o.id,rt.recommendation FROM reviewer_observations o JOIN reviewer_trials rt ON rt.id=o.trial_id WHERE o.project_id=? AND rt.trial_phase='main'`,[projectId])).map(x=>[x.id,Number(x.recommendation)]));
 const rows=analysis.rows.map(r=>{const task=safeJson(r.context_json,{})?.task,x=rec.get(r.observation_id);return {participant:String(r.participant_hash),confidence:Number(r.ai_confidence),correct:Number(r.ai_correct)===1,accept:Number(r.human_accept)===1,cue_agrees:task?.risk_band&&x!=null?cueSuggestsStop(task)===(x===1):null};});
 const answers=analyzeAnswers(rows),status=model.performance_status||'NOT_EVALUATED',minimum=Number(v.human_min_discrimination_delta??.15),ci=model.cluster_bootstrap?.ci95?.discrimination_delta||null;
 const progress=await one(env.DB,`SELECT COUNT(*) started,COALESCE(SUM(main_n>=? AND attention_n>=?),0) completed,MAX(last_at) last_at FROM (SELECT SUM(trial_phase='main' AND status='done') main_n,SUM(trial_phase='attention' AND status='done') attention_n,MAX(completed_at) last_at FROM reviewer_trials WHERE project_id=? AND research_cycle=? AND protocol_version='main_v2' GROUP BY participant_hash)`,[Number(settings.main_n),Number(settings.attention_n),projectId,cycle]);
 const invites=await one(env.DB,"SELECT COALESCE(SUM(status='unused'),0) unused,COALESCE(SUM(status='used'),0) used FROM reviewer_invites WHERE project_id=? AND research_cycle=?",[projectId,cycle]);
 const improved=settings.experiment_mode===IMPROVED_MODE;
 return {research_cycle:cycle,evidence_revision:Number(p.evidence_revision||0),performance_status:status,criterion:{minimum,rule:'participant-cluster 95% lower bound >= minimum',estimate:model.discrimination_delta??null,lo:ci?.lo??null,hi:ci?.hi??null},
  // An upper bound below the criterion is evidence of a small effect, not of a small sample.
  more_of_the_same_can_pass:status==='FAIL'?false:status==='PASS'?null:true,
  cause:classifyCause(answers,status),cue_rule_ceiling:Number(settings.cue_noise_sd)===.18?CUE_RULE_CEILING:null,answers,
  sample:{required:Number(v.min_human_participants||32),current_cycle_started:Number(progress?.started||0),current_cycle_completed:Number(progress?.completed||0),last_answer_at:progress?.last_at||null,unused_invites:Number(invites?.unused||0),used_invites:Number(invites?.used||0)},
  protocol:{mode:settings.experiment_mode||'baseline',explanation_level:settings.explanation_level||'none',confidence_matches_accuracy:improved&&settings.confidence_condition==='calibrated'},
  improvement:{available:!improved,frozen:Number(p.human_freeze||0)===1,next_cycle:cycle+1,planned_participants:PLANNED_PARTICIPANTS,minimum},
  scope:'Exploratory explanation of a completed result. It does not change G4, and cue/confidence effects are associations.'};
}
export async function startImprovedHumanProtocol(env,projectId,{confirm}={}){
 if(confirm!=='NEW_HUMAN_CYCLE')throw Error('explicit_confirmation_required');
 await assertNotHumanFrozen(env,projectId);
 const cfg=await one(env.DB,'SELECT * FROM project_config WHERE project_id=?',[projectId]);if(!cfg)throw Error('project_not_found');
 const previous=safeJson(cfg.validation_json,{});
 if(previous.human_experiment_mode===IMPROVED_MODE)throw Error('improved_protocol_already_active');
 if(await isReplicationCycle(env,projectId))throw Error('improvement_not_allowed_in_replication_cycle');
 if(await one(env.DB,"SELECT 1 x FROM jobs WHERE project_id=? AND status='running' LIMIT 1",[projectId]))throw Error('wait_for_running_job');
 const before=await humanDiagnosis(env,projectId);
 if(before.performance_status==='PASS')throw Error('criterion_already_met');
 const validation={...previous,human_experiment_mode:IMPROVED_MODE,human_confidence_condition:'calibrated',human_explanation_level:'enhanced',min_human_participants:Math.max(PLANNED_PARTICIPANTS,Number(previous.min_human_participants||32)),human_min_discrimination_delta:before.criterion.minimum};
 let pilot=null;try{const {pilotStatus}=await import('./human_pilot.js'),x=await pilotStatus(env,projectId);pilot={completed:x.completed,usable:x.usable,decision:x.decision,cue_share:x.cue_share,rule:x.rule,pooled:false};}catch(_){}
 const registration={schema:'HUMAN-IMPROVEMENT-1',previous_result:{research_cycle:before.research_cycle,evidence_revision:before.evidence_revision,status:before.performance_status,...before.criterion,participants:before.answers.participants,cause:before.cause,retained:true},
  changes:['displayed AI confidence equals the scheduled accuracy (0.55/0.75/0.92; rounded to 6/8/9 correct of 10)','the meaning of the risk cues is explained','practice uses the same confidence-accuracy relation'],unchanged:['minimum discrimination','95% participant-cluster interval','cue noise','30 main and 3 attention trials','exclusion rules'],
  pilot,planned_participants:validation.min_human_participants,power:'simulation: about 95% if participants judge 40% of trials from the cues, about 48% at 30%',primary:'discrimination >= '+before.criterion.minimum+' (95% lower bound), first evaluated when the planned sample is complete',
  secondary:'confidence-stratified discrimination, because calibrated confidence alone raises the primary measure',claim_scope:'reviewers supported by calibrated confidence and cue explanation; not comparable with or poolable into the earlier task'};
 const ev=await registerEvidence(env,projectId,{kind:'DESIGN_CHANGE',force_new_cycle:true,source:'human_task_improvement',config_update:{design:safeJson(cfg.design_json,{}),constraints:safeJson(cfg.constraints_json,{}),benchmark:safeJson(cfg.benchmark_json,{}),validation},detail:registration});
 bust(env,projectId);await audit(env,projectId,'user','human.improvement.registered','project',projectId,{...registration,...ev});
 return {...ev,registration};
}
