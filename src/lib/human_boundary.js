import {one,all,run,enqueueMany,audit} from './db.js';
import {sha256Hex,stableStringify,safeJson,nowIso,uid,hashString,mulberry32,clamp} from './util.js';
import {latestProtocol,buildProtocol,ENGINE_VERSION} from './rigor.js';
import {latestDefinition} from './define.js';
import {loadEmpiricalCalibration} from './empirical.js';
import {simulateEpisode,configFrom,loadScenarios} from './compute.js';
import {pairedIntervalSummary} from './research_effects.js';

export const STUDY_SCHEMA='DCV-HUMAN-BOUNDARY-1';
const axes=['sigma','tau','alpha','authority_k','delay_d','recovery_w','adjust_m','estimator'];
const groups=['confirmation','historical','stress','external_bis','external_ecb'];
const arms={reference:['H1','H2','H4','H5'],empirical:['H3','H6','H7','H8']};
const ids=['H1','H2','H3','H4','H5','H6','H7','H8'];
const metrics={loss_mean:'loss_max',loss_exceed_rate:'loss_exceed_max',fp_rate:'fp_max',fn_rate:'fn_max',review_burden:'review_burden_max',recovery_time:'recovery_time_max'};
const finite=x=>typeof x==='number'&&Number.isFinite(x);
const probability=x=>finite(x)&&x>=0&&x<=1;
const labels={H1:'AI 단독',H2:'역판별',H3:'실증 검토자',H4:'중간 판별',H5:'높은 판별',H6:'개인차',H7:'피로·시간제약',H8:'판단 지원'};
export function assumedProfiles(settings={}){
 const q=settings.acceptance_anchor??.6,low=settings.inverse_H??-.2,mid=settings.medium_H??.3,high=settings.high_H??.6;
 if(!probability(q)||!finite(low)||low>=0||!finite(mid)||mid<0||!finite(high)||high<=mid||[low,mid,high].some(h=>!probability(q+h/2)||!probability(q-h/2)))throw Error('invalid_boundary_H_range');
 const profile=(a,b)=>({correct_accept_rate:a,false_accept_rate:b,correct_override_rate:1-b,unnecessary_override_rate:1-a,mean_delay:2,participant_accept_sd:0});
 return {H1:{no_human:true,origin:'AI_ONLY'},H2:{...profile(q+low/2,q-low/2),origin:'ASSUMED'},H4:{...profile(q+mid/2,q-mid/2),origin:'ASSUMED'},H5:{...profile(q+high/2,q-high/2),origin:'ASSUMED'}};
}
function normalizeReviewer(m){
 const a=Number(m.correct_accept_rate??1-Number(m.unnecessary_override_rate)),b=Number(m.false_accept_rate??1-Number(m.correct_override_rate));
 if(!probability(a)||!probability(b))throw Error('invalid_human_probability');
 return {correct_accept_rate:a,false_accept_rate:b,correct_override_rate:1-b,unnecessary_override_rate:1-a};
}
export function empiricalProfiles(model,settings={}){
 const base={...normalizeReviewer(model),mean_delay:Number(model.mean_delay),participant_accept_sd:0,by_confidence:[]};
 if(!finite(base.mean_delay)||base.mean_delay<0)throw Error('invalid_human_delay');
 for(const r of model.by_confidence||[]){
   if(Number(r.correct_n||0)<=0||Number(r.wrong_n||0)<=0)continue;
   if(finite(Number(r.confidence)))base.by_confidence.push({confidence:Number(r.confidence),...normalizeReviewer(r)});
 }
 const sd=Number(model.participant_accept_sd??0);if(!finite(sd)||sd<0)throw Error('invalid_human_heterogeneity');
 const gain=settings.support_gain??.15,decay=settings.fatigue_decay??.5,growth=settings.fatigue_delay_growth??1,extra=settings.fatigue_extra_seconds??2;
 if(!probability(gain)||!probability(decay)||!finite(growth)||growth<0||growth>4||!finite(extra)||extra<0||extra>60)throw Error('invalid_scenario_assumption');
 const improve=r=>{const a=r.correct_accept_rate+(1-r.correct_accept_rate)*gain,b=r.false_accept_rate*(1-gain);return {...r,correct_accept_rate:a,false_accept_rate:b,correct_override_rate:1-b,unnecessary_override_rate:1-a};};
 return {H3:{...base,origin:'FITTED_AGGREGATE'},H6:{...base,participant_accept_sd:sd,origin:'FITTED_HETEROGENEITY_APPROXIMATION'},H7:{...base,participant_accept_sd:sd,fatigue:{accuracy_decay:decay,delay_growth:growth,extra_delay_seconds:extra},origin:'COUNTERFACTUAL_FATIGUE'},H8:{...improve(base),by_confidence:base.by_confidence.map(improve),origin:'COUNTERFACTUAL_SUPPORT'}};
}
export function profileInfo(p){
 if(!p)return null;
 return {origin:p.origin,correct_accept:p.correct_accept_rate??null,false_accept:p.false_accept_rate??null,H:p.no_human?null:p.correct_accept_rate-p.false_accept_rate,delay_seconds:p.mean_delay??0,participant_sd:p.participant_accept_sd??0,confidence_strata:p.by_confidence?.length||0,fatigue:p.fatigue||null};
}
const encode=v=>JSON.stringify(v);
async function putInput(env,project,kind,payload){
 const json=encode(payload);if(new TextEncoder().encode(json).length>1600000)throw Error('boundary_input_too_large:'+kind);
 const hash=await sha256Hex(stableStringify({kind,payload:JSON.parse(json)}));
 await run(env.DB,'INSERT OR IGNORE INTO boundary_inputs(project_id,input_hash,kind,payload_json,created_at) VALUES(?,?,?,?,?)',[project,hash,kind,json,nowIso()]);
 return hash;
}
async function getInput(env,project,hash,kind){
 const row=await one(env.DB,'SELECT kind,payload_json FROM boundary_inputs WHERE project_id=? AND input_hash=?',[project,hash]);
 if(!row||row.kind!==kind)throw Error('boundary_input_missing:'+kind);
 const payload=JSON.parse(row.payload_json);
 if(await sha256Hex(stableStringify({kind,payload}))!==hash)throw Error('boundary_input_integrity_failure');
 return payload;
}
async function getStudy(env,project,hash){
 const row=await one(env.DB,'SELECT * FROM boundary_studies WHERE project_id=? AND study_hash=?',[project,hash]);
 if(!row)throw Error('boundary_study_not_found');
 const spec=JSON.parse(row.spec_json);
 if(await sha256Hex(stableStringify(spec))!==hash)throw Error('boundary_spec_integrity_failure');
 return {...row,spec};
}
const current=async(env,project)=>one(env.DB,'SELECT research_cycle,evidence_revision FROM projects WHERE id=?',[project]);
export async function freezeBoundaryStudy(env,project,input={}){
 const p=await current(env,project);if(!p)throw Error('project_not_found');
 const protocol=await latestProtocol(env,project),def=await latestDefinition(env,project);
 if(!protocol?.protocol?.execution_config||!def||Number(protocol.protocol.research_cycle)!==Number(p.research_cycle))throw Error('current_frozen_protocol_required');
 if(protocol.protocol.execution_config.benchmark?.replication_mode==='independent_replication_v1')throw Error('boundary_study_requires_nonreplication_cycle');
 const sourceContentHash=await sha256Hex(stableStringify(protocol.protocol));
 if(sourceContentHash!==protocol.protocol_hash&&await sha256Hex(stableStringify(await buildProtocol(env,project)))!==protocol.protocol_hash)throw Error('boundary_source_protocol_integrity_failure');
 const blocks=Number(input.blocks??256),minimum=Number(input.minimum_region_gain??.05);
 if(!Number.isSafeInteger(blocks)||blocks<32||blocks>2048||!probability(minimum))throw Error('invalid_boundary_registration');
 const raw=await all(env.DB,`SELECT id,${axes.join(',')} FROM design_candidates WHERE project_id=? AND research_cycle=? ORDER BY id`,[project,Number(p.research_cycle)]);
 const grid=[...new Map(raw.map(c=>[JSON.stringify(axes.map(k=>c[k])),c])).values()];
 if(!grid.length||grid.length>512||grid.some(c=>axes.some(k=>k==='estimator'?!['ema','kalman','changepoint','adaptive'].includes(c[k]):!finite(c[k]))))throw Error('invalid_boundary_grid');
 const plan=protocol.protocol.actual_candidate_plan?.tuples;
 const keys=v=>[...new Set(v.map(x=>JSON.stringify(x)))].sort();
 if(!Array.isArray(plan)||JSON.stringify(keys(plan.map(x=>x.slice(0,8))))!==JSON.stringify(keys(grid.map(c=>axes.map(k=>c[k])))))throw Error('boundary_grid_differs_from_frozen_protocol');
 const execution=protocol.protocol.execution_config;
 const cal=await loadEmpiricalCalibration(env,project);
 const config=configFrom({...def,content:{...def.content,...execution}},env,cal);
 for(const k of Object.values(metrics))if(!finite(execution.constraints?.[k])||execution.constraints[k]<0)throw Error('missing_boundary_constraint:'+k);
 if(!Number.isSafeInteger(config.horizon)||config.horizon<1||config.horizon>3650)throw Error('invalid_horizon');
 const settings={acceptance_anchor:Number(input.acceptance_anchor??.6),inverse_H:Number(input.inverse_H??-.2),medium_H:Number(input.medium_H??.3),high_H:Number(input.high_H??.6),support_gain:Number(input.support_gain??.15),fatigue_decay:Number(input.fatigue_decay??.5),fatigue_delay_growth:Number(input.fatigue_delay_growth??1),fatigue_extra_seconds:Number(input.fatigue_extra_seconds??2)};
 empiricalProfiles({correct_accept_rate:.6,false_accept_rate:.4,mean_delay:2,participant_accept_sd:0},settings);
 const referenceProfiles=assumedProfiles(settings);
 const external=await loadScenarios(env,project,'external',cal);
 const envs={};
 for(const group of groups){
   const pack=group.startsWith('external_')?{...external,scenarios:external.scenarios.filter(x=>x.validation_group===group.slice(9).toUpperCase())}:await loadScenarios(env,project,group,cal);
   // Historical fallbacks are context only, not independent historical case data.
   envs[group]={hash:pack.scenarios.length?await putInput(env,project,'environment:'+group,pack.scenarios):null,count:pack.scenarios.length,source:pack.source,empirical_ready:!!pack.empirical_ready};
 }
 const active=groups.filter(g=>envs[g].count);
 const steps=grid.length*active.length*ids.length*blocks*config.horizon*(config.noninferiority?2:1);
 if(steps>300000000)throw Error('boundary_compute_budget_exceeded_reduce_blocks');
 // Grid includes EVERY registered candidate, including infeasible ones. No selection by outcomes.
 const refs={source_protocol:await putInput(env,project,'source_protocol',protocol.protocol),grid:await putInput(env,project,'grid',grid),config:await putInput(env,project,'config',config),constraints:await putInput(env,project,'constraints',execution.constraints),calibration:await putInput(env,project,'calibration',cal)};
 const alpha=.05,family=grid.length*active.length*ids.length*(6+(config.noninferiority?3:0));
 const spec={schema:STUDY_SCHEMA,engine:ENGINE_VERSION,algorithm:'episode-hoeffding-grid-v1',cycle:Number(p.research_cycle),revision:Number(p.evidence_revision),source_protocol_hash:protocol.protocol_hash,source_content_hash:sourceContentHash,protocol:refs,environment:envs,blocks,minimum_region_gain:minimum,settings,reference_profiles:referenceProfiles,alpha,family,seed_namespace:await sha256Hex(stableStringify({schema:STUDY_SCHEMA,project,source:protocol.protocol_hash,refs,environment:envs,settings,blocks,minimum})),grid_count:grid.length,estimated_steps:steps,question:'불완전한 인간 감독과 AI 판단이 결합된 환경에서 인간의 판별력, 개입 비용 및 정보 제약에 따라 안전한 의사결정 위임의 경계는 어떻게 변화하는가?',scope:'prospectively registered simulation extension; conditional on frozen data and assumptions; not external outcome validation or independent empirical replication'};
 if(input.new_execution_revision===true){if(!/^[0-9a-f]{40,64}$/i.test(env.RUNNER_CODE_REVISION||''))throw Error('attested_execution_revision_required');spec.registration_code_revision=env.RUNNER_CODE_REVISION;}
 const hash=await sha256Hex(stableStringify(spec));
 const existing=await one(env.DB,'SELECT study_hash FROM boundary_studies WHERE project_id=? AND study_hash=?',[project,hash]);
 if(existing)return {hash,spec,already_frozen:true};
 const check=await current(env,project);if(Number(check?.research_cycle)!==spec.cycle||Number(check?.evidence_revision)!==spec.revision)throw Error('boundary_source_scope_changed_retry');
 // Single atomic initialization; all tasks exist even if human data are not fitted yet.
 const stmts=[env.DB.prepare('INSERT OR IGNORE INTO boundary_studies(project_id,study_hash,research_cycle,evidence_revision,spec_json,created_at) VALUES(?,?,?,?,?,?)').bind(project,hash,spec.cycle,spec.revision,encode(spec),nowIso())];
 const tasks=grid.flatMap(c=>active.flatMap(g=>Object.keys(arms).map(arm=>({id:c.id,group:g,arm}))));
 for(let i=0;i<tasks.length;i+=100)stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO boundary_tasks(project_id,study_hash,candidate_id,environment,arm) SELECT ?,?,json_extract(value,'$.id'),json_extract(value,'$.group'),json_extract(value,'$.arm') FROM json_each(?)`).bind(project,hash,encode(tasks.slice(i,i+100))));
 await env.DB.batch(stmts);
 await audit(env,project,'admin','boundary.study.frozen','project',project,{hash,cycle:spec.cycle,revision:spec.revision,steps});
 return {hash,spec};
}
export async function attachBoundaryHuman(env,project,hash){
 const study=await getStudy(env,project,hash);
 if(study.human_input_hash)return {hash,human_hash:study.human_input_hash,already_frozen:true};
 const p=await current(env,project);
 if(Number(p?.research_cycle)!==study.spec.cycle)throw Error('boundary_human_cycle_mismatch');
 const protocol=await latestProtocol(env,project);
 if(protocol?.protocol_hash!==study.spec.source_protocol_hash)throw Error('boundary_human_protocol_mismatch');
 const row=await one(env.DB,'SELECT id,model_json,evidence_revision FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1',[project,study.spec.cycle,Number(p.evidence_revision)]);
 if(!row)throw Error('boundary_waiting_for_fitted_human_model');
 const model=JSON.parse(row.model_json);
 if(model.fit_status!=='FITTED'||!model.analysis_snapshot_id)throw Error('boundary_frozen_human_snapshot_required');
 const snapshot=await one(env.DB,'SELECT id FROM human_analysis_snapshots WHERE id=? AND project_id=? AND research_cycle=? AND evidence_revision=?',[model.analysis_snapshot_id,project,study.spec.cycle,Number(row.evidence_revision)]);
 if(!snapshot)throw Error('boundary_human_snapshot_missing');
 const payload={model_id:row.id,model_hash:await sha256Hex(stableStringify(model)),analysis_snapshot_id:model.analysis_snapshot_id,revision:Number(row.evidence_revision),performance:model.performance_status,eligible:model.deployment_eligible===true,observed_H:model.discrimination_delta,ci:model.cluster_bootstrap?.ci95?.discrimination_delta??null,participants:model.participants,trials:model.n,profiles:empiricalProfiles(model,study.spec.settings)};
 const humanHash=await putInput(env,project,'human',payload);
 await run(env.DB,'UPDATE boundary_studies SET human_input_hash=?,human_revision=? WHERE project_id=? AND study_hash=? AND human_input_hash IS NULL',[humanHash,payload.revision,project,hash]);
 const saved=await getStudy(env,project,hash);
 return {hash,human_hash:saved.human_input_hash,performance:payload.performance};
}
export async function queueBoundaryStudy(env,project,hash){
 const s=await getStudy(env,project,hash);
 const todo=await all(env.DB,`SELECT candidate_id,environment,arm FROM boundary_tasks WHERE project_id=? AND study_hash=? AND result_json IS NULL AND (arm='reference' OR ? IS NOT NULL) ORDER BY arm DESC,environment,candidate_id`,[project,hash,s.human_input_hash]);
 let queued=0;for(let i=0;i<todo.length;i+=100)queued+=await enqueueMany(env,project,'boundary_compute',todo.slice(i,i+100).map(x=>({hash,candidate_id:x.candidate_id,environment:x.environment,arm:x.arm})),75);
 return {hash,queued,waiting_human:!s.human_input_hash};
}
function bounds(c,sc,profile,config){
 const loss=config.empirical?.loss||{},w=config.loss_policy.weights;
 const fp=Number(loss.c_fp??.0592)*Number(sc.c_fp_multiplier??1),fn=Number(loss.c_fn??.0832)*Number(sc.c_fn_multiplier??1),T=Math.max(1,Number(loss.horizon??config.horizon));
 const mean=Number(profile.mean_delay||0)*(1+Number(profile.fatigue?.delay_growth||0))+Number(profile.fatigue?.extra_delay_seconds||0);
 const delay=Math.max(Number(config.autonomous_delay_days??.02),(Math.max(0,c.delay_d)+mean/86400)*Number(sc.delay_multiplier||1)*1.15);
 const lag=config.delay_mode==='queue_v1'?0:delay/T;
 const review=Number(loss.review_cost??fp/T),adj=Number(loss.adjustment_cost??fn/T);
 const cap=(fp*w.fp+fn*w.fn+fn*(1+lag)*w.exposure+lag*Math.max(fp,fn)*w.delay)*Number(sc.loss_multiplier||1)+review*w.review+adj*w.recovery;
 if(!finite(cap)||cap<0||!finite(delay)||delay<0)throw Error('invalid_boundary_metric_bound');
 return {loss_mean:Math.max(cap,1e-9),recovery_time:Math.max(delay,1e-9),loss_exceed_rate:1,fp_rate:1,fn_rate:1,review_burden:1};
}
function values(e){return {loss_mean:e.episodeLoss,loss_exceed_rate:Number(e.lossExceeded),fp_rate:e.fp/e.decisions,fn_rate:e.fn/e.decisions,review_burden:e.reviewN/e.decisions,recovery_time:e.recoveryTime};}
function accumulator(){return {n:0,sum:0,min:Infinity,max:-Infinity};}
function add(a,v){a.n++;a.sum+=v;a.min=Math.min(a.min,v);a.max=Math.max(a.max,v);}
export function runBoundaryUnit({spec,candidate,environment,scenarios,profiles,config,constraints}){
 if(!scenarios.length)throw Error('empty_boundary_environment');
 const episodeConfig={...config,human_boundary_mode:true,audit_participant_effect:true,audit_perfect_label:false};
 const seeds=Array.from({length:spec.blocks},(_,i)=>hashString(spec.seed_namespace+'|'+environment+'|'+i));
 if(new Set(seeds).size!==seeds.length)throw Error('boundary_seed_collision');
 const results={};
 for(const [id,profile] of Object.entries(profiles)){
   const a=Object.fromEntries(Object.keys(metrics).map(k=>[k,accumulator()]));
   const cap=Object.fromEntries(Object.keys(metrics).map(k=>[k,Math.max(...scenarios.map(sc=>bounds(candidate,sc,profile,config)[k]))]));
   const ni=config.noninferiority,niA=ni?Object.fromEntries(['loss_mean','fn_rate','fp_rate'].map(k=>[k,accumulator()])):null;
   const margin=ni?{loss_mean:Number(ni.loss_relative_margin),fn_rate:Number(ni.fn_absolute_margin),fp_rate:Number(ni.fp_absolute_margin)}:null;
   if(ni&&Object.values(margin).some(x=>!finite(x)||x<0))throw Error('invalid_boundary_noninferiority');
   for(const seed of seeds){
     const rng=mulberry32(seed^0x9e3779b9),sc=scenarios[Math.floor(rng()*scenarios.length)];
     const simulate=c=>values(simulateEpisode(c,constraints,mulberry32(seed),sc,profile,episodeConfig,mulberry32(seed^0x5a5a)));
     const x=simulate(candidate);
     for(const k of Object.keys(metrics))add(a[k],x[k]);
     if(ni){const y=simulate({...candidate,authority_k:0});for(const k of Object.keys(niA))add(niA[k],x[k]-(k==='loss_mean'?1+margin[k]:1)*y[k]);}
   }
   const ci={},tests=[];
   for(const [k,limit] of Object.entries(metrics)){
     const q=pairedIntervalSummary(a[k],{min:0,max:cap[k],alpha:spec.alpha,family:spec.family});ci[k]=q;tests.push({metric:k,limit:constraints[limit],...q});
   }
   if(ni)for(const k of Object.keys(niA)){
     const factor=k==='loss_mean'?1+margin[k]:1;
     const q=pairedIntervalSummary(niA[k],{min:-factor*cap[k],max:cap[k],alpha:spec.alpha,family:spec.family});ci['ni_'+k]=q;tests.push({metric:'ni_'+k,limit:k==='loss_mean'?0:margin[k],...q});
   }
   results[id]={status:tests.some(q=>q.lo>q.limit)?'FAIL':tests.every(q=>q.hi<=q.limit)?'PASS':'HOLD',ci,tests,profile:profileInfo(profile)};
 }
 return {environment,candidate_id:candidate.id,results,blocks:spec.blocks,seed_scope:'common random numbers by environment and block; independent episode draws, finite-grid simultaneous conservative bounds'};
}
export async function executeBoundaryTask(env,project,payload){
 const study=await getStudy(env,project,payload.hash),s=study.spec;
 if(s.schema!==STUDY_SCHEMA||s.engine!==ENGINE_VERSION||s.algorithm!=='episode-hoeffding-grid-v1')throw Error('boundary_engine_version_mismatch');
 const row=await one(env.DB,'SELECT result_json FROM boundary_tasks WHERE project_id=? AND study_hash=? AND candidate_id=? AND environment=? AND arm=?',[project,payload.hash,payload.candidate_id,payload.environment,payload.arm]);
 if(!row)throw Error('boundary_task_not_found');if(row.result_json)return {skipped:'already_complete'};
 const code=env.RUNNER_CODE_REVISION||'UNATTESTED_LOCAL';
 if(['hybrid','github-actions'].includes(env.COMPUTE_EXECUTOR)&&(!/^[0-9a-f]{40,64}$/i.test(env.RUNNER_CODE_REVISION||'')||env.EXTERNAL_RUNTIME!=='github-actions'))throw Error('boundary_requires_attested_github_runner');
 await run(env.DB,'UPDATE boundary_studies SET execution_code_revision=? WHERE project_id=? AND study_hash=? AND execution_code_revision IS NULL',[code,project,payload.hash]);
 const lock=await one(env.DB,'SELECT execution_code_revision FROM boundary_studies WHERE project_id=? AND study_hash=?',[project,payload.hash]);
 if(lock.execution_code_revision!==code)throw Error('boundary_runner_revision_changed_create_new_study');
 const grid=await getInput(env,project,s.protocol.grid,'grid'),candidate=grid.find(x=>x.id===payload.candidate_id);
 if(!candidate||!s.environment[payload.environment]?.hash||!arms[payload.arm])throw Error('invalid_boundary_task');
 const config=await getInput(env,project,s.protocol.config,'config'),constraints=await getInput(env,project,s.protocol.constraints,'constraints');
 const scenarios=await getInput(env,project,s.environment[payload.environment].hash,'environment:'+payload.environment);
 const human=payload.arm==='empirical'?await getInput(env,project,study.human_input_hash,'human'):null;
 const profiles=human?human.profiles:s.reference_profiles;
 const result=runBoundaryUnit({spec:s,candidate,environment:payload.environment,scenarios,profiles,config,constraints});
 result.study_hash=payload.hash;result.human_input_hash=human?study.human_input_hash:null;
 const resultHash=await sha256Hex(stableStringify(result));
 await run(env.DB,`UPDATE boundary_tasks SET result_json=?,result_hash=?,code_revision=?,completed_at=? WHERE project_id=? AND study_hash=? AND candidate_id=? AND environment=? AND arm=? AND result_json IS NULL`,[encode(result),resultHash,env.RUNNER_CODE_REVISION||'UNATTESTED_LOCAL',nowIso(),project,payload.hash,payload.candidate_id,payload.environment,payload.arm]);
 return {hash:payload.hash,candidate_id:candidate.id,environment:payload.environment,arm:payload.arm,result_hash:resultHash};
}

function counts(states){const n=states.length,pass=states.filter(s=>s==='PASS').length,fail=states.filter(s=>s==='FAIL').length,hold=n-pass-fail;return {n,pass,fail,hold,lower:n?pass/n:null,upper:n?(pass+hold)/n:null};}
const combine=states=>states.includes('FAIL')?'FAIL':states.length&&states.every(x=>x==='PASS')?'PASS':'HOLD';
export function contrastVerdict(a,b,minimum){
 if(!a?.n||!b?.n||a.n!==b.n)return {status:'INCONCLUSIVE',lower:null,upper:null,minimum};
 const lower=a.lower-b.upper,upper=a.upper-b.lower;
 return {status:lower>=minimum?'SUPPORTED':upper<minimum?'REFUTED':'INCONCLUSIVE',lower,upper,minimum,scope:'finite registered grid identification bounds; simultaneous episode intervals underlying each cell'};
}
export async function boundarySummary(env,project,hash){
 const s=await getStudy(env,project,hash),spec=s.spec,grid=await getInput(env,project,spec.protocol.grid,'grid'),human=s.human_input_hash?await getInput(env,project,s.human_input_hash,'human'):null;
 const active=groups.filter(g=>spec.environment[g].count),missing=groups.filter(g=>!spec.environment[g].count);
 const stateColumns=ids.map(id=>`json_extract(result_json,'$.results.${id}.status') AS ${id}`).join(',');
 const rows=await all(env.DB,`SELECT candidate_id,environment,arm,completed_at,code_revision,${stateColumns} FROM boundary_tasks WHERE project_id=? AND study_hash=?`,[project,hash]);
 const completed=rows.filter(r=>r.completed_at).length;
 const rowMap=new Map(rows.map(r=>[r.candidate_id+'|'+r.environment+'|'+r.arm,r]));
 const read=(candidate,g,id)=>rowMap.get(candidate+'|'+g+'|'+(arms.reference.includes(id)?'reference':'empirical'))?.[id]||'HOLD';
 const region=grid.map(c=>({candidate:c,states:Object.fromEntries(ids.map(id=>[id,combine(active.map(g=>read(c.id,g,id)))]))}));
 const byEnvironment=Object.fromEntries(groups.map(g=>[g,spec.environment[g].count?Object.fromEntries(ids.map(id=>[id,counts(grid.map(c=>read(c.id,g,id)))])):null]));
 const integrated=Object.fromEntries(ids.map(id=>[id,counts(region.map(r=>r.states[id]))]));
 const profileRegistry={...spec.reference_profiles,...human?.profiles};
 const profiles=ids.map(id=>({id,label:labels[id],...profileInfo(profileRegistry[id]),available:!!profileRegistry[id]}));
 const complete=completed===rows.length&&rows.length===grid.length*active.length*2&&!!human;
 const hypotheses=Object.fromEntries([['HB1','H5','H2'],['HB2','H3','H1'],['HB3','H8','H3'],['HB4','H6','H7']].map(([id,a,b])=>[id,{higher:a,lower:b,...(complete?contrastVerdict(integrated[a],integrated[b],spec.minimum_region_gain):{status:'INCONCLUSIVE',lower:null,upper:null,minimum:spec.minimum_region_gain})}]));
 const byAuthority=[...new Set(grid.map(c=>c.authority_k))].sort((a,b)=>a-b).map(k=>({authority_k:k,conditions:Object.fromEntries(ids.map(id=>[id,counts(region.filter(r=>r.candidate.authority_k===k).map(r=>r.states[id]))]))}));
 const byNoise=[...new Set(grid.map(c=>c.sigma))].sort((a,b)=>a-b).map(sigma=>({sigma,conditions:Object.fromEntries(ids.map(id=>[id,counts(region.filter(r=>r.candidate.sigma===sigma).map(r=>r.states[id]))]))}));
 const p=await current(env,project);
 const decisions=await all(env.DB,'SELECT id,candidate_id,decision,reviewer,rationale,created_at FROM boundary_policy_reviews WHERE project_id=? AND study_hash=? ORDER BY created_at DESC,id DESC LIMIT 20',[project,hash]);
 const pending=await one(env.DB,`SELECT SUM(CASE WHEN status='queued' THEN 1 ELSE 0 END) queued,SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) running,SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) failed FROM jobs WHERE project_id=? AND type='boundary_compute' AND json_extract(payload_json,'$.hash')=?`,[project,hash]);
 const errors=await all(env.DB,`SELECT last_error,COUNT(*) n FROM jobs WHERE project_id=? AND type='boundary_compute' AND status='failed' AND json_extract(payload_json,'$.hash')=? GROUP BY last_error ORDER BY n DESC LIMIT 5`,[project,hash]);
 return {hash,spec,errors,progress:{completed,total:rows.length,queued:Number(pending?.queued||0),running:Number(pending?.running||0),failed:Number(pending?.failed||0)},status:complete?'RESEARCH_ANALYSIS_COMPLETE':!human?'WAIT_HUMAN':'ANALYSIS_IN_PROGRESS',human:human?{model_id:human.model_id,snapshot:human.analysis_snapshot_id,revision:human.revision,participants:human.participants,trials:human.trials,observed_H:human.observed_H,ci:human.ci,performance:human.performance,eligible:human.eligible}:null,profiles,environment:byEnvironment,missing_environment:missing,integrated,byAuthority,byNoise,hypotheses,region,policy_reviews:decisions,execution_code_revision:s.execution_code_revision,source_scope_current:Number(p?.research_cycle)===spec.cycle&&Number(p?.evidence_revision)===spec.revision,scope:'Available environment groups only; absent groups are not passed. Historical fallback/partial data are conditional simulation only. Assumed/counterfactual profiles are simulation conditions, not measured changes in human behavior. The grid bounds are not population confidence intervals.'};
}
export async function listBoundaryStudies(env,project){
 const studies=await all(env.DB,`SELECT study_hash AS hash,research_cycle,evidence_revision,created_at,human_input_hash,execution_code_revision FROM boundary_studies WHERE project_id=? ORDER BY created_at DESC LIMIT 30`,[project]);
 return {studies};
}
export async function boundaryTaskDetail(env,project,hash,candidate,environment){
 await getStudy(env,project,hash);
 const rows=await all(env.DB,'SELECT arm,result_json,result_hash,code_revision,completed_at FROM boundary_tasks WHERE project_id=? AND study_hash=? AND candidate_id=? AND environment=?',[project,hash,candidate,environment]);
 return rows.map(r=>({...r,result:safeJson(r.result_json,null),result_json:undefined}));
}
export async function recordBoundaryPolicy(env,project,hash,input={}){
 const decision=String(input.decision||''),reviewer=String(input.reviewer||'').trim(),rationale=String(input.rationale||'').trim(),candidate=String(input.candidate_id||'');
 if(!['APPROVE','HOLD','REJECT'].includes(decision)||!reviewer||!rationale||reviewer.length>200||rationale.length>4000)throw Error('invalid_policy_review');
 const s=await boundarySummary(env,project,hash),cell=s.region.find(r=>r.candidate.id===candidate);
 if(candidate&&!cell)throw Error('boundary_candidate_not_in_grid');
 if(decision==='APPROVE'){
   if(!cell||s.status!=='RESEARCH_ANALYSIS_COMPLETE'||!s.source_scope_current||!s.human?.eligible||s.human.revision!==s.spec.revision||!/^[0-9a-f]{40,64}$/i.test(s.execution_code_revision||'')||s.missing_environment.length||!s.spec.environment.historical.empirical_ready||!['H3','H6','H7'].every(id=>cell.states[id]==='PASS'))throw Error('boundary_policy_approval_prerequisites_not_met');
   const approval=await one(env.DB,`SELECT id FROM approvals WHERE project_id=? AND candidate_id=? AND research_cycle=? AND evidence_revision=? AND decision='SCIENTIFICALLY_APPROVED' AND stale_at IS NULL ORDER BY created_at DESC LIMIT 1`,[project,candidate,s.spec.cycle,s.spec.revision]);
   // Explicit, matching independent observed-outcome evidence, never official summary data.
   const evidence=await one(env.DB,`SELECT e.id FROM external_validity_evaluations e JOIN external_validity_datasets d ON d.id=e.dataset_id AND d.project_id=e.project_id WHERE e.project_id=? AND e.candidate_id=? AND e.research_cycle=? AND e.status='PASS' AND e.n>=30 AND d.status='VERIFIED' AND d.actual_public_payment=1 AND d.outcome_ground_truth=1 AND d.independent_source=1 AND e.independent_implementation=1 AND lower(e.implementation_scope)<>'dcv_platform' AND length(e.analysis_code_hash)=64 AND length(e.result_hash)=64 AND json_extract(e.result_json,'$.boundary_study_hash')=? LIMIT 1`,[project,candidate,s.spec.cycle,hash]);
   if(!approval||!evidence)throw Error('matching_scientific_signoff_and_independent_outcome_validation_required');
 }
 const basis={study:hash,research_status:s.status,human:s.human,source_scope_current:s.source_scope_current,candidate_states:cell?.states??null,missing_environment:s.missing_environment,scope:'separate recorded policy suitability review; no automatic deployment or mutation of research verdicts'};
 const id=uid('boundarypolicy');await run(env.DB,'INSERT INTO boundary_policy_reviews(id,project_id,study_hash,candidate_id,decision,reviewer,rationale,basis_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',[id,project,hash,candidate||null,decision,reviewer,rationale,encode(basis),nowIso()]);
 return {id,decision,basis};
}
const pct=x=>x==null?'-':(100*x).toFixed(2)+'%';
const pp=x=>x==null?'-':(100*x).toFixed(2)+'%p';
export async function boundaryReport(env,project,hash){
 const s=await boundarySummary(env,project,hash);
 const lines=['# DCV 인간 판별력·위임 경계 연구보고서','',s.spec.question,'',`- 연구 ID: ${hash}`,`- 내부 분석 상태: ${s.status}`,`- 원본 Cycle / Revision: ${s.spec.cycle} / ${s.spec.revision}`,`- 후보: ${s.spec.grid_count} / 시나리오별 반복: ${s.spec.blocks}`,`- 실행 코드: ${s.execution_code_revision||'미실행'}`,`- 실제 인간 모형: ${s.human?.model_id||'미확보'} / H: ${pp(s.human?.observed_H)} / 성능: ${s.human?.performance||'미판정'}`,`- 실제 인간 스냅샷: ${s.human?.snapshot||'-'} / 참가자 ${s.human?.participants??'-'}명 / ${s.human?.trials??'-'}건`,`- 관측되지 않은 환경: ${s.missing_environment.join(', ')||'없음'}`,'','## 1. 등록된 인간 행동 조건','','| 조건 | 출처 | 판별력 H | 정답 수용 | 오답 수용 | 평균 판단초 | 개인차 SD |','|---|---|---:|---:|---:|---:|---:|',...s.profiles.map(p=>`| ${p.id} ${p.label} | ${p.origin||'WAIT_HUMAN'} | ${pp(p.H)} | ${pct(p.correct_accept)} | ${pct(p.false_accept)} | ${p.delay_seconds??'-'} | ${p.participant_sd??'-'} |`),'','## 2. 통합 후보 영역 (가용 시나리오 전체)','', '| 조건 | PASS | FAIL | HOLD | 가능 영역 하한~상한 |','|---|---:|---:|---:|---|',...ids.map(id=>{const c=s.integrated[id];return `| ${id} | ${c.pass} | ${c.fail} | ${c.hold} | ${pct(c.lower)} ~ ${pct(c.upper)} |`;}),'','## 3. 독립 가설 판정','','| 가설 | 등록 대비 | 차이 하한~상한 | 최소 효과 | 판정 |','|---|---|---|---|---|',...Object.entries(s.hypotheses).map(([id,h])=>`| ${id} | ${h.higher}-${h.lower} | ${pp(h.lower)} ~ ${pp(h.upper)} | ${pp(h.minimum)} | ${h.status} |`),'','## 4. 별도 정책적 판단','',...s.policy_reviews.map(r=>`- ${r.decision}: ${r.candidate_id||'전체'} / ${r.reviewer} / ${r.rationale.replace(/[\r\n]/g,' ')}`),'','## 5. 한계 및 재현성','',s.scope,'- 반복 단위는 episode이며 판단별 독립 가정을 사용하지 않았습니다. Hoeffding 동시구간 및 고정 격자 식별 구간을 사용했습니다.','- H2·H4·H5는 조건별 평균 수용 성향 고정 가정, H7·H8은 피로·지원 효과의 가상 민감도이며 실제 실험의 인과효과가 아닙니다.','- BIS/ECB는 외부 공식 통계 기반 시뮬레이션입니다. 독립 실증 검증이나 자동 도입 승인으로 해석하지 않습니다.','- 보고서 생성은 읽기 전용으로 연구 및 승인 상태를 변경하지 않습니다.'];
 lines.push('','## 6. 환경별 위임 가능 영역','', '| 환경 | 조건 | PASS | FAIL | HOLD | 영역 하한~상한 |','|---|---|---:|---:|---:|---|');
 for(const [g,reg] of Object.entries(s.environment)){if(!reg){lines.push('| '+g+' | 미확보 | - | - | - | - |');continue;}for(const id of ids){const c=reg[id];lines.push('| '+g+' | '+id+' | '+c.pass+' | '+c.fail+' | '+c.hold+' | '+pct(c.lower)+' ~ '+pct(c.upper)+' |');}}
 lines.push('','## 7. 위임권한·잡음별 격자 분포','','| 구분 | 값 | 조건 | PASS | FAIL | HOLD | 영역 하한~상한 |','|---|---|---|---:|---:|---:|---|');
 for(const [key,table] of [['authority_k',s.byAuthority],['sigma',s.byNoise]])for(const row of table)for(const id of ids){const c=row.conditions[id];lines.push('| '+key+' | '+row[key]+' | '+id+' | '+c.pass+' | '+c.fail+' | '+c.hold+' | '+pct(c.lower)+' ~ '+pct(c.upper)+' |');}
 lines.push('','## 8. 동결된 의존성','','- Source protocol: '+s.spec.source_protocol_hash,...Object.entries(s.spec.protocol).map(([k,v])=>'- '+k+': '+v),...Object.entries(s.spec.environment).map(([k,v])=>'- '+k+': '+(v.hash||'missing')+' ('+v.source+')'));
 return {hash,kind:s.status==='RESEARCH_ANALYSIS_COMPLETE'?'FINAL_RESEARCH':'INTERIM_RESEARCH',markdown:lines.join('\n')};
}

// Same-engine internal reproduction, NOT a claim of independent external validation.
export async function replayBoundaryUnit(env,project,payload){
 const study=await getStudy(env,project,payload.hash),s=study.spec;
 if(s.schema!==STUDY_SCHEMA||s.engine!==ENGINE_VERSION||s.algorithm!=='episode-hoeffding-grid-v1')throw Error('boundary_replay_engine_version_mismatch');
 const original=await one(env.DB,'SELECT result_json,result_hash FROM boundary_tasks WHERE project_id=? AND study_hash=? AND candidate_id=? AND environment=? AND arm=?',[project,payload.hash,payload.candidate_id,payload.environment,payload.arm]);
 if(!original?.result_hash||!original.result_json)throw Error('boundary_replay_missing_original');
 const originalHash=await sha256Hex(stableStringify(JSON.parse(original.result_json)));
 const grid=await getInput(env,project,s.protocol.grid,'grid'),candidate=grid.find(x=>x.id===payload.candidate_id);
 if(!candidate||!s.environment[payload.environment]?.hash||!arms[payload.arm])throw Error('boundary_replay_invalid_task');
 const config=await getInput(env,project,s.protocol.config,'config'),constraints=await getInput(env,project,s.protocol.constraints,'constraints');
 const scenarios=await getInput(env,project,s.environment[payload.environment].hash,'environment:'+payload.environment);
 const human=payload.arm==='empirical'?await getInput(env,project,study.human_input_hash,'human'):null;
 const result=runBoundaryUnit({spec:s,candidate,environment:payload.environment,scenarios,profiles:human?human.profiles:s.reference_profiles,config,constraints});
 result.study_hash=payload.hash;result.human_input_hash=human?study.human_input_hash:null;
 const actual=await sha256Hex(stableStringify(result));
 return {status:originalHash===original.result_hash&&actual===original.result_hash?'MATCH':'MISMATCH',expected:original.result_hash,actual,original_hash:originalHash,code_revision:env.RUNNER_CODE_REVISION||'UNATTESTED_LOCAL'};
}
