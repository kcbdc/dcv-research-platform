// G4 diagnosis and the preregistered successor of the human task.
// Diagnosis reads stored answers only. The successor never edits the finished experiment: it opens a new research cycle with
// a different frozen task hash, so earlier answers cannot be pooled into it, and it keeps the 0.15 criterion.
import {all,one,audit} from './db.js';
import {safeJson,mulberry32} from './util.js';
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
// Every effect depends only on trial and acceptance counts, so resampling participants sums a few integers per person
// instead of copying trials. This matters because the Workers Free plan stops a request at 10 ms CPU (seen as HTTP 503).
// Layout per person: [n,a] for wrong and right AI answers at each confidence level, then [n,a] for conflicting and agreeing cues.
function effectsOf(t,K,o=0){
 let n0=0,a0=0,n1=0,a1=0,total=0,within=0,first=0,last=0,present=0;
 for(let c=0;c<K;c++){const i=o+c*4,x0=t[i],y0=t[i+1],x1=t[i+2],y1=t[i+3],m=x0+x1;if(m===0)continue;
  last=(y0+y1)/m;if(present++===0)first=last;n0+=x0;a0+=y0;n1+=x1;a1+=y1;
  if(x0>0&&x1>0){within+=(y1/x1-y0/x0)*m;total+=m;}}
 const g=o+K*4;
 return [n0&&n1?a1/n1-a0/n0:null,total?within/total:null,t[g]&&t[g+2]?t[g+3]/t[g+2]-t[g+1]/t[g]:null,present>1?last-first:null];
}
const EFFECTS=['discrimination','within_confidence','cue_effect','confidence_effect'];
const tally=rows=>{const m=new Map();for(const r of rows){const cue=r.cue_agrees===true?1:r.cue_agrees===false?0:2,k=`${r.participant}|${r.confidence}|${r.correct}|${cue}`;let x=m.get(k);if(!x)m.set(k,x={participant:r.participant,confidence:r.confidence,correct:r.correct?1:0,cue,n:0,a:0});x.n++;if(r.accept)x.a++;}return [...m.values()];};
export const analyzeAnswers=(rows,B=400)=>analyzeCounts(tally(rows),B);
// counts: one entry per participant x confidence x correctness x cue agreement, participants in order of first answer.
export function analyzeCounts(counts,B=400){
 const levels=[...new Set(counts.map(r=>r.confidence))].sort((a,b)=>a-b),K=levels.length,W=K*4+4,index=new Map();
 for(const r of counts)if(!index.has(r.participant))index.set(r.participant,index.size);
 const G=index.size,people=new Int32Array(G*W),total=new Int32Array(W),sum=new Int32Array(W);
 const add=(o,j,r)=>{people[o+j]+=r.n;people[o+j+1]+=r.a;total[j]+=r.n;total[j+1]+=r.a;};
 for(const r of counts){const o=index.get(r.participant)*W;add(o,levels.indexOf(r.confidence)*4+(r.correct?2:0),r);if(r.cue<2)add(o,K*4+r.cue*2,r);}
 const point=effectsOf(total,K),rng=mulberry32(20261227),draws=EFFECTS.map(()=>[]);
 if(G>1)for(let b=0;b<B;b++){sum.fill(0);for(let i=0;i<G;i++){const o=Math.floor(rng()*G)*W;for(let j=0;j<W;j++)sum[j]+=people[o+j];}const e=effectsOf(sum,K);for(let j=0;j<4;j++)if(e[j]!==null)draws[j].push(e[j]);}
 const out={};EFFECTS.forEach((k,j)=>{const v=Float64Array.from(draws[j]).sort(),q=x=>{if(!v.length)return null;const p=(v.length-1)*x,lo=Math.floor(p),hi=Math.ceil(p);return lo===hi?v[lo]:v[lo]+(v[hi]-v[lo])*(p-lo);};out[k]={estimate:point[j],lo:q(.025),hi:q(.975)};});
 return {trials:counts.reduce((n,r)=>n+r.n,0),participants:G,effects:out,by_confidence:levels.map(c=>{let n=0,ok=0,a=0;for(const r of counts)if(r.confidence===c){n+=r.n;a+=r.a;if(r.correct)ok+=r.n;}return {confidence:c,trials:n,ai_accuracy:ok/n,accept_rate:a/n};})};
}
// The stored analysis rows are counted inside D1, so the Worker neither parses about 1,000 answer records nor spends CPU on them.
async function storedCounts(env,projectId,snapshotId){
 if(!await one(env.DB,'SELECT 1 x FROM human_analysis_snapshots WHERE id=? AND project_id=?',[snapshotId,projectId]))throw Error('human_analysis_snapshot_missing');
 return (await all(env.DB,`WITH r AS (SELECT s.part*1000+j.key pos,json_extract(j.value,'$.participant_hash') participant,json_extract(j.value,'$.ai_confidence') confidence,json_extract(j.value,'$.ai_correct') correct,json_extract(j.value,'$.human_accept') accept,json_extract(j.value,'$.observation_id') oid,json_extract(j.value,'$.context_json') ctx FROM human_analysis_snapshot_parts s,json_each(s.rows_json) j WHERE s.snapshot_id=?),
  c AS (SELECT r.*,rt.recommendation rec,CASE WHEN json_valid(ctx) THEN json_extract(ctx,'$.task.risk_band') END band,CASE WHEN json_valid(ctx) THEN json_extract(ctx,'$.task.anomaly_indicator') END anomaly FROM r LEFT JOIN reviewer_observations o ON o.id=r.oid LEFT JOIN reviewer_trials rt ON rt.id=o.trial_id AND rt.trial_phase='main')
  SELECT participant,confidence,correct,CASE WHEN band IS NULL OR band='' OR rec IS NULL THEN 2 WHEN (band='높음' OR (band='중간' AND COALESCE(anomaly,'')='상승'))=(rec=1) THEN 1 ELSE 0 END cue,COUNT(*) n,SUM(accept=1) a,MIN(MIN(pos)) OVER (PARTITION BY participant) first
  FROM c GROUP BY participant,confidence,correct,cue ORDER BY first`,[snapshotId])).map(x=>({participant:String(x.participant),confidence:Number(x.confidence),correct:Number(x.correct)===1?1:0,cue:Number(x.cue),n:Number(x.n),a:Number(x.a)}));
}
async function liveCounts(env,projectId,rm){
 const analysis=await readHumanAnalysis(env,projectId,{model:rm}),rec=new Map((await all(env.DB,`SELECT o.id,rt.recommendation FROM reviewer_observations o JOIN reviewer_trials rt ON rt.id=o.trial_id WHERE o.project_id=? AND rt.trial_phase='main'`,[projectId])).map(x=>[x.id,Number(x.recommendation)]));
 return tally(analysis.rows.map(r=>{const task=safeJson(r.context_json,{})?.task,x=rec.get(r.observation_id);return {participant:String(r.participant_hash),confidence:Number(r.ai_confidence),correct:Number(r.ai_correct)===1,accept:Number(r.human_accept)===1,cue_agrees:task?.risk_band&&x!=null?cueSuggestsStop(task)===(x===1):null};}));
}
export function classifyCause(a,status){
 const cue=a.effects.cue_effect,conf=a.effects.confidence_effect;
 if(!a.trials)return 'NO_DATA';
 if(status==='PASS')return 'CRITERION_MET';
 const usesCue=cue.lo!=null&&cue.lo>0,usesConfidence=conf.lo!=null&&conf.lo>0;
 return usesConfidence&&!usesCue?'CONFIDENCE_FOLLOWING':usesCue?'WEAK_CUE_USE':'NO_CUE_USE';
}
export async function humanDiagnosis(env,projectId,{resamples=400}={}){
 const p=await one(env.DB,'SELECT * FROM projects WHERE id=?',[projectId]);if(!p)throw Error('project_not_found');
 const def=await latestDefinition(env,projectId),v=def?.content?.validation||{},settings=humanProtocolSettings(def),cycle=Number(p.research_cycle||1);
 const rm=await one(env.DB,`SELECT json_extract(model_json,'$.performance_status') performance_status,json_extract(model_json,'$.discrimination_delta') estimate,json_extract(model_json,'$.cluster_bootstrap.ci95.discrimination_delta') ci,json_extract(model_json,'$.analysis_snapshot_id') snapshot FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1`,[projectId,cycle,Number(p.evidence_revision||0)]);
 const answers=analyzeCounts(rm?.snapshot?await storedCounts(env,projectId,rm.snapshot):await liveCounts(env,projectId,{model_json:'{}'}),resamples),status=rm?.performance_status||'NOT_EVALUATED',minimum=Number(v.human_min_discrimination_delta??.15),ci=safeJson(rm?.ci,null);
 const progress=await one(env.DB,`SELECT COUNT(*) started,COALESCE(SUM(main_n>=? AND attention_n>=?),0) completed,MAX(last_at) last_at FROM (SELECT SUM(trial_phase='main' AND status='done') main_n,SUM(trial_phase='attention' AND status='done') attention_n,MAX(completed_at) last_at FROM reviewer_trials WHERE project_id=? AND research_cycle=? AND protocol_version='main_v2' GROUP BY participant_hash)`,[Number(settings.main_n),Number(settings.attention_n),projectId,cycle]);
 const invites=await one(env.DB,"SELECT COALESCE(SUM(status='unused'),0) unused,COALESCE(SUM(status='used'),0) used FROM reviewer_invites WHERE project_id=? AND research_cycle=?",[projectId,cycle]);
 const improved=settings.experiment_mode===IMPROVED_MODE;
 return {research_cycle:cycle,evidence_revision:Number(p.evidence_revision||0),performance_status:status,criterion:{minimum,rule:'participant-cluster 95% lower bound >= minimum',estimate:rm?.estimate??null,lo:ci?.lo??null,hi:ci?.hi??null},
  // An upper bound below the criterion is evidence of a small effect, not of a small sample.
  more_of_the_same_can_pass:status==='FAIL'?false:status==='PASS'?null:true,
  cause:resamples?classifyCause(answers,status):'NOT_ESTIMATED',cue_rule_ceiling:Number(settings.cue_noise_sd)===.18?CUE_RULE_CEILING:null,answers,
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
 // The G4 interval below is the stored one. Cause intervals are not resampled again here, to keep this write inside the CPU limit.
 const before=await humanDiagnosis(env,projectId,{resamples:0});
 if(before.performance_status==='PASS')throw Error('criterion_already_met');
 const validation={...previous,human_experiment_mode:IMPROVED_MODE,human_confidence_condition:'calibrated',human_explanation_level:'enhanced',min_human_participants:Math.max(PLANNED_PARTICIPANTS,Number(previous.min_human_participants||32)),human_min_discrimination_delta:before.criterion.minimum};
 let pilot=null;try{const {pilotStatus}=await import('./human_pilot.js'),x=await pilotStatus(env,projectId);pilot={completed:x.completed,usable:x.usable,decision:x.decision,cue_share:x.cue_share,rule:x.rule,pooled:false};}catch(_){}
 const registration={schema:'HUMAN-IMPROVEMENT-1',previous_result:{research_cycle:before.research_cycle,evidence_revision:before.evidence_revision,status:before.performance_status,...before.criterion,participants:before.answers.participants,effects:{cue:before.answers.effects.cue_effect.estimate,confidence:before.answers.effects.confidence_effect.estimate},retained:true},
  changes:['displayed AI confidence equals the scheduled accuracy (0.55/0.75/0.92; rounded to 6/8/9 correct of 10)','the meaning of the risk cues is explained','practice uses the same confidence-accuracy relation'],unchanged:['minimum discrimination','95% participant-cluster interval','cue noise','30 main and 3 attention trials','exclusion rules'],
  pilot,planned_participants:validation.min_human_participants,power:'simulation: about 95% if participants judge 40% of trials from the cues, about 48% at 30%',primary:'discrimination >= '+before.criterion.minimum+' (95% lower bound), first evaluated when the planned sample is complete',
  secondary:'confidence-stratified discrimination, because calibrated confidence alone raises the primary measure',claim_scope:'reviewers supported by calibrated confidence and cue explanation; not comparable with or poolable into the earlier task'};
 const ev=await registerEvidence(env,projectId,{kind:'DESIGN_CHANGE',force_new_cycle:true,source:'human_task_improvement',config_update:{design:safeJson(cfg.design_json,{}),constraints:safeJson(cfg.constraints_json,{}),benchmark:safeJson(cfg.benchmark_json,{}),validation},detail:registration});
 bust(env,projectId);await audit(env,projectId,'user','human.improvement.registered','project',projectId,{...registration,...ev});
 return {...ev,registration};
}
