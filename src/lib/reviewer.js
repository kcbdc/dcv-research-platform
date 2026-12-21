import {heterogeneity} from './research_followup.js';
import { one, run, audit, enqueueOnce } from './db.js';
import { nowIso, mulberry32, quantile } from './util.js';
import { latestDefinition } from './define.js';
import { bust } from './memo.js';
import { selectHumanAnalysis,snapshotHumanAnalysis } from './human_analysis.js';

function metrics(rows){
  const correct=rows.filter(r=>Number(r.ai_correct)===1), wrong=rows.filter(r=>Number(r.ai_correct)===0);
  const n=Math.max(1,rows.length), wc=Math.max(1,wrong.length), cc=Math.max(1,correct.length);
  const correctAccept=correct.filter(r=>Number(r.human_accept)===1).length/cc;
  const correctOverride=wrong.filter(r=>Number(r.human_accept)===0).length/wc;
  const falseAccept=wrong.filter(r=>Number(r.human_accept)===1).length/wc;
  const unnecessaryOverride=correct.filter(r=>Number(r.human_accept)===0).length/cc;
  const meanDelay=rows.reduce((a,r)=>a+Number(r.response_ms||0),0)/n/1000;
  const recovered=wrong.filter(r=>Number(r.recovered)===1), recoveryTime=recovered.length?recovered.reduce((a,r)=>a+Number(r.recovery_ms||0),0)/recovered.length/1000:null;
  const arr=(correct.filter(r=>Number(r.human_accept)===1).length+wrong.filter(r=>Number(r.human_accept)===0).length)/n;
  return {n:rows.length,correct_n:correct.length,wrong_n:wrong.length,appropriate_reliance_rate:arr,correct_accept_rate:correctAccept,correct_override_rate:correctOverride,false_accept_rate:falseAccept,unnecessary_override_rate:unnecessaryOverride,discrimination_delta:correctAccept-falseAccept,mean_delay:meanDelay,error_recovery_time:recoveryTime};
}
// Resample participant sufficient statistics, not individual trial arrays.
export function clusterBootstrap(rows,B=300,seed=20260930){
  const groups=new Map();
  for(const r of rows){const k=String(r.participant_hash||'anon'),g=groups.get(k)||[0,0,0,0,0,0];
    g[0]++; const correct=Number(r.ai_correct)===1,wrong=Number(r.ai_correct)===0,accept=Number(r.human_accept)===1;
    if(correct){g[1]++;if(accept)g[2]++;} if(wrong){g[3]++;if(accept)g[4]++;} g[5]+=Number(r.response_ms||0);groups.set(k,g);}
  const gs=[...groups.values()];if(gs.length<2)return {status:'HOLD',participants:gs.length,B:0};
  const rng=mulberry32(seed),draws=[];
  for(let b=0;b<B;b++){const s=[0,0,0,0,0,0];for(let i=0;i<gs.length;i++){const g=gs[Math.floor(rng()*gs.length)];for(let j=0;j<6;j++)s[j]+=g[j];}
    const ca=s[2]/Math.max(1,s[1]),fa=s[4]/Math.max(1,s[3]);draws.push({appropriate_reliance_rate:(s[2]+s[3]-s[4])/s[0],false_accept_rate:fa,correct_override_rate:(s[3]-s[4])/Math.max(1,s[3]),unnecessary_override_rate:(s[1]-s[2])/Math.max(1,s[1]),discrimination_delta:ca-fa,mean_delay:s[5]/s[0]/1000});}
  const interval=k=>{const xs=draws.map(x=>x[k]).filter(Number.isFinite);return {lo:quantile(xs,.025),median:quantile(xs,.5),hi:quantile(xs,.975)};};
  return {status:'CONFIRM',participants:gs.length,B,seed,ci95:Object.fromEntries(Object.keys(draws[0]).map(k=>[k,interval(k)]))};
}

export function clusterBootstrapGrouped(rows,B=300){
 const groups=new Map();for(const r of rows){const id=r.ph||'anon',g=groups.get(id)||{n:0,appropriate:0,wrong_n:0,acc_w:0,correct_n:0,right_override:0,rt:0};for(const k of Object.keys(g))g[k]+=Number(r[k]||0);groups.set(id,g);}
 const gs=[...groups.values()];if(gs.length<2)return {status:'HOLD',B:0,participants:gs.length};
 const rng=mulberry32(20261002),draws=[];
 for(let b=0;b<B;b++){const s={n:0,appropriate:0,wrong_n:0,acc_w:0,correct_n:0,right_override:0,rt:0};for(let i=0;i<gs.length;i++){const g=gs[Math.floor(rng()*gs.length)];for(const k of Object.keys(s))s[k]+=g[k];}draws.push({appropriate_reliance_rate:s.appropriate/s.n,false_accept_rate:s.wrong_n?s.acc_w/s.wrong_n:null,correct_override_rate:s.wrong_n?1-s.acc_w/s.wrong_n:null,unnecessary_override_rate:s.correct_n?s.right_override/s.correct_n:null,mean_delay:s.rt/s.n/1000});}
 const ci95={};for(const k of Object.keys(draws[0])){const values=draws.map(d=>d[k]).filter(v=>v!=null&&Number.isFinite(v));ci95[k]={lo:quantile(values,.025),hi:quantile(values,.975)};}
 return {status:'DESCRIPTIVE_ONLY',B,participants:gs.length,ci95,scope:'Participant-resampled descriptive intervals; sample-size gates and design validity are separate'};
}


function sigmoid(x){return x>30?1:x<-30?0:1/(1+Math.exp(-x));}
function logit(p){p=Math.min(.999,Math.max(.001,Number(p)));return Math.log(p/(1-p));}
// Penalized random-intercept logistic approximation: accept ~ ai_correct * confidence + (1|participant).
// Participant intercepts receive an L2 penalty, equivalent to a Gaussian random-effect MAP approximation.
export function fitMixedLogitApprox(rows,{iterations=220,lambda=4}={}){
 if(!rows?.length)return {status:'HOLD',method:'penalized_random_intercept_logit_v1',n:0};
 const ids=[...new Set(rows.map(r=>String(r.participant_hash||'anon')))],u=Object.fromEntries(ids.map(id=>[id,0]));let b=[0,0,0,0];
 for(let it=0;it<iterations;it++){
  const gb=[0,0,0,0],gu=Object.fromEntries(ids.map(id=>[id,0])),gn=Object.fromEntries(ids.map(id=>[id,0]));
  for(const r of rows){const id=String(r.participant_hash||'anon'),c=(Number(r.ai_confidence||.75)-.75)/.2,a=Number(r.ai_correct)===1?1:0,x=[1,a,c,a*c],p=sigmoid(b.reduce((z,v,j)=>z+v*x[j],u[id])),e=Number(r.human_accept)-p;for(let j=0;j<4;j++)gb[j]+=e*x[j];gu[id]+=e;gn[id]++;}
  const rate=.12/Math.sqrt(1+it/20);for(let j=0;j<4;j++)b[j]+=rate*gb[j]/rows.length;for(const id of ids)u[id]+=rate*gu[id]/Math.max(1,gn[id]+lambda);
 }
 const us=Object.values(u),mu=us.reduce((a,x)=>a+x,0)/Math.max(1,us.length),sd=Math.sqrt(us.reduce((a,x)=>a+(x-mu)**2,0)/Math.max(1,us.length));
 return {status:'CONFIRM',method:'penalized_random_intercept_logit_v1',n:rows.length,participants:ids.length,coefficients:{intercept:b[0],ai_correct:b[1],confidence_z:b[2],ai_correct_x_confidence:b[3]},participant_intercept_sd:sd,confidence_center:.75,confidence_scale:.2,penalty_lambda:lambda,scope:'Operational MAP approximation of the preregistered random-intercept logistic model; confirmatory publication inference should use the exported trial-level data in a full GLMM implementation.'};
}
export async function fitReviewerModel(env,projectId){
  const p=await one(env.DB,`SELECT research_cycle,evidence_revision,human_pool_prior_cycles,reviewer_last_observed_at FROM projects WHERE id=?`,[projectId]);
  const def=await latestDefinition(env,projectId),v=def?.content?.validation||{},protocol=String(v.human_protocol||'main_v2'),cycle=Number(p?.research_cycle||1);
  if(await one(env.DB,'SELECT 1 x FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? LIMIT 1',[projectId,cycle,Number(p.evidence_revision)])){await enqueueOnce(env,projectId,'recompute_project',{},65);return {status:'ALREADY_FITTED_OR_SUPERSEDED'};}
  const fastMs=Number(v.human_fast_ms||800),slowMs=Number(v.human_slow_ms||60000),mainRequired=Number(v.human_main_n||30),attentionRequired=Number(v.human_attention_n||3);
  // Current-cycle, normalized trial metadata is authoritative. This prevents old-cycle rows with the
  // same protocol string from leaking into the current reviewer model and avoids JSON-expression scans.
  // v0.10.13: opt-in pooling of completed main_v2 participants from earlier cycles (same task-settings hash,
  // one session per subject). Never used for independent-replication cycles (fresh sample required).
  const analysis=await selectHumanAnalysis(env,projectId,p,def);
  const rows=analysis.rows,poolStats=analysis.metadata.pool;
  const lastObserved=rows.at(-1)?.created_at??'';
  const marker=p;
  const minParticipants=Number(v.min_human_participants||32),minCorrect=Number(v.min_human_correct_trials||300),minWrong=Number(v.min_human_wrong_trials||200),B=Math.max(300,Math.min(1000,Number(v.cluster_bootstrap_n||300)));
  const participantN=new Set(rows.map(r=>String(r.participant_hash))).size,correctN=rows.filter(r=>Number(r.ai_correct)===1).length,wrongN=rows.filter(r=>Number(r.ai_correct)===0).length;
  const gate={participants:{observed:participantN,required:minParticipants,pass:participantN>=minParticipants},correct_trials:{observed:correctN,required:minCorrect,pass:correctN>=minCorrect},wrong_trials:{observed:wrongN,required:minWrong,pass:wrongN>=minWrong}};
  const cluster=clusterBootstrap(rows,B,20261004),disc=cluster?.ci95?.discrimination_delta||null;
  const minDelta=Number(v.human_min_discrimination_delta??.15);gate.discrimination={estimate:metrics(rows).discrimination_delta,ci95:disc,required:`cluster-bootstrap lower bound >= ${minDelta}`,minimum_effect:minDelta,pass:!!disc&&Number(disc.lo)>=minDelta};
  gate.quality={excluded_participants:analysis.metadata.excluded,completed_participants:analysis.metadata.completed,protocol,pass:true,human_pool:poolStats};
  gate.heterogeneity=heterogeneity(rows);
  const sampleReady=gate.participants.pass&&gate.correct_trials.pass&&gate.wrong_trials.pass;
  if(!sampleReady||!disc||disc.lo==null||!Number.isFinite(Number(disc.lo))){
    const status='HOLD',reason='human_sample_or_interval_incomplete';
    await run(env.DB,`UPDATE projects SET reviewer_hold_marker=? WHERE id=? AND research_cycle=? AND evidence_revision=?`,[marker?.reviewer_last_observed_at??'',projectId,cycle,Number(p.evidence_revision)]);
    await audit(env,projectId,'agent','reviewer.fit.hold','project',projectId,{cycle,revision:Number(p?.evidence_revision||0),n:rows.length,gate,reason,cluster_bootstrap:cluster});
    return {status,n:rows.length,participants:participantN,gate,reason,cluster_bootstrap:cluster};
  }
  const point=metrics(rows),byConfidence=[...new Set(rows.map(r=>Number(r.ai_confidence)))].sort((a,b)=>a-b).map(confidence=>({confidence,...metrics(rows.filter(r=>Number(r.ai_confidence)===confidence))})),mixed=fitMixedLogitApprox(rows),model={...point,by_confidence:byConfidence,mixed_effects:mixed,participant_accept_sd:Number(mixed.participant_intercept_sd||0),participants:participantN,human_protocol:protocol,last_observed_at:lastObserved,cluster_bootstrap:cluster,sample_gate:gate,quality_control:{fast_ms:Number(v.human_fast_ms||800),slow_ms:Number(v.human_slow_ms||60000),max_fast_share:Number(v.human_max_fast_share||.30),attention_fail_max:Number(v.human_attention_fail_max||1),min_discrimination_delta:Number(v.human_min_discrimination_delta||.15),excluded_participants:analysis.metadata.excluded},analysis_plan:'Operational reviewer model fits penalized random-intercept logistic accept ~ ai_correct * confidence + (1|participant), stores confidence-stratified rates, and gates promotion with participant-cluster bootstrap plus a preregistered minimum discrimination effect. Full confirmatory GLMM inference remains reproducible from exported trial-level data.',unit_of_inference:'participant cluster'};
  const sensitivity=await selectHumanAnalysis(env,projectId,p,def,{includeFlagged:true});
  model.sensitivity={scope:'Exploratory only: completed participants including EXCLUDE-flagged; same timing, hash and identity rules; never used for deployment gate',primary:point,inclusive:metrics(sensitivity.rows),inclusive_cluster:clusterBootstrap(sensitivity.rows,B,20261004),inclusive_participants:new Set(sensitivity.rows.map(r=>r.participant_hash)).size};
  model.human_pool=poolStats;
  model.fit_status='FITTED';
  model.performance_status=gate.discrimination.pass?'PASS':Number(disc.hi)<minDelta?'FAIL':'HOLD';
  model.deployment_eligible=gate.discrimination.pass;
  model.analysis_scope=analysis.metadata;
  model.analysis_snapshot_id=await snapshotHumanAnalysis(env,projectId,analysis);
  model.exploratory_only=!model.deployment_eligible;
  const id='reviewermodel_'+model.analysis_snapshot_id;
  const inserted=await run(env.DB,`INSERT OR IGNORE INTO reviewer_models(id,project_id,version,model_json,created_at,research_cycle,evidence_revision)
    SELECT ?,?,(SELECT COALESCE(MAX(version),0)+1 FROM reviewer_models WHERE project_id=?),?,?,?,?
    WHERE EXISTS(SELECT 1 FROM projects WHERE id=? AND research_cycle=? AND evidence_revision=?)
    AND NOT EXISTS(SELECT 1 FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=?)`,[id,projectId,projectId,JSON.stringify(model),nowIso(),cycle,Number(p.evidence_revision),projectId,cycle,Number(p.evidence_revision),projectId,cycle,Number(p.evidence_revision)]);
  if(!Number(inserted.meta?.changes||0))return {status:'ALREADY_FITTED_OR_SUPERSEDED'};
  bust(env,projectId); await run(env.DB,'UPDATE projects SET reviewer_hold_marker=NULL WHERE id=? AND research_cycle=? AND evidence_revision=?',[projectId,cycle,Number(p.evidence_revision)]);
  await audit(env,projectId,'agent','reviewer.fit.complete','reviewer_model',id,{...model,cycle,revision:Number(p.evidence_revision)});
  await enqueueOnce(env,projectId,'recompute_project',{},65);
  return {status:'CONFIRM',fit_status:'FITTED',performance_status:model.performance_status,id,model};
}

export const __test={metrics,clusterBootstrap};
