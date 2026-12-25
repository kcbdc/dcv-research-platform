import {safeJson,sha256Hex,nowIso} from './util.js';
import {fitReducedForm} from './empirical.js';
import {readLabResearch,makeResearchClaims} from './lab_research.js';
import {wilson} from './stats.js';

export const LAB_SNAPSHOT_SCHEMA='DCV-LAB-EVIDENCE-5';
// v0.9.5: a lab snapshot is intentionally bounded. Full candidate/run totals come
// from project_cycle_stats; representative rows are sampled for AI writing context.
// This prevents the autonomous lab from repeatedly reading hundreds/thousands of
// D1 rows whenever unrelated project metadata changes.
// The snapshot shares one D1 row (2 MB limit) with the source manifest. 240 complete run records alone exceed the limit
// once a project has a full robust layer, which stopped every lab task. Size is reduced in fixed steps, the applied step
// is recorded in the snapshot, and nothing but the bounded run sample is reduced (complete totals are in cycle_stats).
export const SNAPSHOT_TARGET_BYTES=1_000_000,SNAPSHOT_MAX_BYTES=1_500_000;
const RUN_CORE=['classification','boundary_score','metrics','constraints','result_hash','input_dependency_hash','cycle','engine_version','runner_code_revision','reviewer_source','reviewer_model_id','protocol_hash','scenario_hash'];
const bytesOf=x=>new TextEncoder().encode(JSON.stringify(x)??'').length;
const coreRun=r=>({...r,result:{...Object.fromEntries(RUN_CORE.filter(k=>r.result?.[k]!==undefined).map(k=>[k,r.result[k]])),...(r.result?.raw?{raw:{episodes:r.result.raw.episodes,decisions:r.result.raw.decisions}}:{})}});
export function compactSnapshotRuns(snapshot,target=SNAPSHOT_TARGET_BYTES){
 const {runs,...rest}=snapshot,budget=target-bytesOf(rest);
 if(bytesOf(runs)<=budget)return snapshot;
 let kept=runs.map(coreRun);
 while(kept.length>30&&bytesOf(kept)>budget)kept=kept.slice(0,Math.max(30,Math.floor(kept.length/2)));
 return {...snapshot,runs:kept,sampled:{...snapshot.sampled,runs:true},compaction:{runs:'core_fields_v1',rows_kept:kept.length,rows_read:runs.length}};
}
export async function readLabSnapshot(env,campaign,{force=false}={}){
 const p=await env.DB.prepare(`SELECT p.id,p.name,p.status,p.research_cycle,p.evidence_revision,p.reviewer_obs_count,p.candidate_count,
   COALESCE(cs.candidate_total,0) candidate_total,COALESCE(cs.candidate_pending,0) candidate_pending,
   COALESCE(cs.candidate_active,0) candidate_active,COALESCE(cs.candidate_feasible,0) candidate_feasible,
   COALESCE(cs.candidate_infeasible,0) candidate_infeasible,COALESCE(cs.candidate_unresolved,0) candidate_unresolved,
   COALESCE(cs.simulation_total,0) simulation_total,COALESCE(cs.simulation_exploration,0) simulation_exploration,
   COALESCE(cs.simulation_refinement,0) simulation_refinement,COALESCE(cs.simulation_confirmation,0) simulation_confirmation,
   COALESCE(cs.simulation_robust,0) simulation_robust,cs.latest_simulation_at,cs.regret_updated_at,
   (SELECT id FROM reviewer_models m WHERE m.project_id=p.id AND m.research_cycle=p.research_cycle AND m.evidence_revision=p.evidence_revision ORDER BY version DESC LIMIT 1) model_id,
   (SELECT outcome_json FROM research_outcomes o WHERE o.project_id=p.id AND o.research_cycle=p.research_cycle AND o.evidence_revision=p.evidence_revision) outcome_signature,
   COALESCE((SELECT study_hash FROM boundary_studies b WHERE b.project_id=p.id AND b.research_cycle=p.research_cycle AND b.evidence_revision=p.evidence_revision ORDER BY b.created_at DESC,b.study_hash LIMIT 1),(SELECT study_hash FROM boundary_studies b WHERE b.project_id=p.id AND b.research_cycle=p.research_cycle ORDER BY b.created_at DESC,b.study_hash LIMIT 1)) boundary_hash,
   (SELECT COUNT(*) FROM validations v WHERE v.project_id=p.id AND v.evidence_revision=p.evidence_revision) validation_count
   FROM projects p LEFT JOIN project_cycle_stats cs ON cs.project_id=p.id AND cs.research_cycle=p.research_cycle WHERE p.id=?`).bind(campaign.project_id).first();
 if(!p)throw new Error('project_not_found');
 const boundaryVersion=p.boundary_hash?await env.DB.prepare(`SELECT human_input_hash,execution_code_revision,(SELECT COUNT(*) FROM boundary_tasks t WHERE t.project_id=b.project_id AND t.study_hash=b.study_hash AND t.completed_at IS NOT NULL) completed,(SELECT MAX(completed_at) FROM boundary_tasks t WHERE t.project_id=b.project_id AND t.study_hash=b.study_hash) last_completed FROM boundary_studies b WHERE project_id=? AND study_hash=?`).bind(p.id,p.boundary_hash).first():null;
 const signature=[LAB_SNAPSHOT_SCHEMA,p.id,p.research_cycle,p.evidence_revision,p.reviewer_obs_count,p.candidate_total,p.simulation_total,p.latest_simulation_at||'',p.regret_updated_at||'',p.model_id||'',p.outcome_signature||'',p.boundary_hash||'',p.validation_count,JSON.stringify(boundaryVersion)].join('|');
 const cachedSnapshot=safeJson(campaign.snapshot_json,null);
 if(!force&&campaign.snapshot_signature===signature&&cachedSnapshot?.schema===LAB_SNAPSHOT_SCHEMA&&Date.now()-Date.parse(campaign.snapshot_at)<86400000)return cachedSnapshot;
 const pid=p.id,cycle=Number(p.research_cycle||1),rev=Number(p.evidence_revision||0);
 const queries=[
  ['config','SELECT research_question,design_json,constraints_json,benchmark_json,validation_json FROM project_config WHERE project_id=?',[pid]],
  // Representative design rows only. Full classification totals are supplied by materialized cycle stats.
  ['candidates',`SELECT id,base_id,candidate_role,pair_seed_key,sigma,tau,alpha,authority_k,delay_d,recovery_w,adjust_m,estimator,status,evidence_status,max_regret,objective_score
    FROM design_candidates WHERE project_id=? AND research_cycle=?
    ORDER BY CASE status WHEN 'confirmed_feasible' THEN 0 WHEN 'provisionally_feasible' THEN 1 WHEN 'unresolved' THEN 2 WHEN 'infeasible' THEN 3 ELSE 4 END,
      CASE WHEN max_regret IS NULL THEN 1 ELSE 0 END,max_regret,id LIMIT 40`,[pid,cycle]],
  ['episodes','SELECT episode_name,year,country,peak_outflow,concentration,digital_adoption,severity,failed,provenance_type,source_note FROM empirical_episodes WHERE project_id=? ORDER BY year,episode_name LIMIT 1001',[pid]],
  ['protocol','SELECT protocol_json,protocol_hash FROM research_protocols WHERE project_id=? AND research_cycle=? ORDER BY version DESC LIMIT 1',[pid,cycle]],
  ['validation','SELECT validation_type,status,COUNT(*) n FROM validations WHERE project_id=? AND evidence_revision=? GROUP BY validation_type,status',[pid,rev]],
  // Latest bounded run evidence is enough for writing context; total run count is materialized above.
  ['runs',`SELECT r.candidate_id,r.phase,r.seed,r.n,r.loss_mean,r.loss_exceed_rate,r.fp_rate,r.fn_rate,r.review_burden,r.recovery_time,
    json_remove(r.result_json,'$.raw.scenarios','$.raw.groups','$.scenario_scores','$.validation_groups') result_json
    FROM simulation_runs r JOIN design_candidates dc ON dc.id=r.candidate_id
    WHERE r.project_id=? AND dc.research_cycle=? AND r.evidence_revision=? ORDER BY r.created_at DESC LIMIT 240`,[pid,cycle,rev]],
  ['sources','SELECT name,kind,last_status,last_fetched_at FROM data_sources WHERE project_id=? AND enabled=1 ORDER BY id LIMIT 101',[pid]]
 ];
 const results=await env.DB.batch(queries.map(([,sql,args])=>env.DB.prepare(sql).bind(...args)));
 const data=Object.fromEntries(queries.map(([key],i)=>[key,results[i].results||[]]));
 const limits={episodes:1000,sources:100};
 const truncated=Object.entries(limits).filter(([key,n])=>data[key].length>n).map(([key])=>key);
 for(const [key,n] of Object.entries(limits))data[key]=data[key].slice(0,n);
 const cycleStats={candidate_total:Number(p.candidate_total||0),candidate_pending:Number(p.candidate_pending||0),candidate_active:Number(p.candidate_active||0),candidate_feasible:Number(p.candidate_feasible||0),candidate_infeasible:Number(p.candidate_infeasible||0),candidate_unresolved:Number(p.candidate_unresolved||0),simulation_total:Number(p.simulation_total||0),simulation_exploration:Number(p.simulation_exploration||0),simulation_refinement:Number(p.simulation_refinement||0),simulation_confirmation:Number(p.simulation_confirmation||0),simulation_robust:Number(p.simulation_robust||0),latest_simulation_at:p.latest_simulation_at||null,regret_updated_at:p.regret_updated_at||null};
 const project={id:p.id,name:p.name,status:p.status,research_cycle:p.research_cycle,evidence_revision:p.evidence_revision,reviewer_obs_count:p.reviewer_obs_count,candidate_count:p.candidate_count};
 let snapshot={schema:LAB_SNAPSHOT_SCHEMA,signature,project,cycle_stats:cycleStats,captured_at:nowIso(),truncated,sampled:{candidates:data.candidates.length<cycleStats.candidate_total,runs:data.runs.length<cycleStats.simulation_total},...data,
  config:data.config[0]||{},human:{},protocol:data.protocol[0]||{}};
 snapshot.config={research_question:snapshot.config.research_question,design:safeJson(snapshot.config.design_json),constraints:safeJson(snapshot.config.constraints_json),benchmark:safeJson(snapshot.config.benchmark_json),validation:safeJson(snapshot.config.validation_json)};
 snapshot.protocol={hash:snapshot.protocol.protocol_hash,content:safeJson(snapshot.protocol.protocol_json)};
 snapshot.runs=snapshot.runs.map(r=>({...r,result:safeJson(r.result_json),result_json:undefined}));
 snapshot.research=await readLabResearch(env,p);snapshot.human=snapshot.research.human;
 snapshot=compactSnapshotRuns(snapshot);
 snapshot.diagnostics=diagnoseSnapshot(snapshot);snapshot.claims=makeResearchClaims(snapshot);
 snapshot.data_digest=await sha256Hex({project:{id:p.id,cycle,revision:rev},cycle_stats:cycleStats,config:snapshot.config,candidates:snapshot.candidates,episodes:snapshot.episodes,human:snapshot.human,protocol:snapshot.protocol,validation:snapshot.validation,runs:snapshot.runs,research:snapshot.research});
 snapshot.digest=await sha256Hex(JSON.stringify(snapshot));
 const serialized=JSON.stringify(snapshot);
 const size=new TextEncoder().encode(serialized).length;
 if(size>SNAPSHOT_MAX_BYTES)throw new Error('evidence_snapshot_too_large: '+Math.round(size/1000)+' KB ('+Object.entries(snapshot).map(([k,v])=>[k,bytesOf(v)]).sort((a,b)=>b[1]-a[1]).slice(0,4).map(([k,n])=>k+' '+Math.round(n/1000)+' KB').join(', ')+')');
 return snapshot;
}
export function diagnoseSnapshot(s){
 const cs=s.candidates||[],eps=s.episodes||[],human=s.human||{},st=s.cycle_stats||{};
 const total=Number(st.candidate_total||cs.length),pending=Number(st.candidate_pending||0),active=Number(st.candidate_active||0),feasible=Number(st.candidate_feasible||0),infeasible=Number(st.candidate_infeasible||0);
 const counts={confirmed_feasible:feasible,infeasible_or_confirmation_failed:infeasible,pending,active_nonpending:Math.max(0,active-pending),other:Math.max(0,total-feasible-infeasible-active),total};
 const verified=eps.filter(e=>e.provenance_type==='verified');
 let calibration=null,verified_calibration=null,errors=[];
 try{if(eps.length>=6)calibration=fitReducedForm(eps);}catch(e){errors.push('Calibration: '+e.message);}
 try{if(verified.length>=6)verified_calibration=fitReducedForm(verified);}catch(e){errors.push('Verified subset: '+e.message);}
 const n=Number(human.n||0),appropriate=Number(human.appropriate||0);
 const runChecks=(s.runs||[]).filter(r=>r.result?.raw).map(r=>({candidate_id:r.candidate_id,phase:r.phase,seed:r.seed,episodes:r.result.raw.episodes,decisions:r.result.raw.decisions}));
 const blockers=[];
 if(!s.protocol?.hash)blockers.push('Frozen research protocol missing');
 if(Number(st.candidate_total||0)<1&&!cs.length)blockers.push('No candidate results');
 if(eps.length<81)blockers.push('Historical panel incomplete (target 81)');
 const hv=s.config?.validation||{},minP=Number(hv.min_human_participants||32),minC=Number(hv.min_human_correct_trials||300),minW=Number(hv.min_human_wrong_trials||200);
 if(Number(human.participants||0)<minP)blockers.push(`Fewer than ${minP} quality-controlled main_v2 human participants`);
 if(Number(human.correct_n||0)<minC||Number(human.wrong_n||0)<minW)blockers.push('Quality-controlled human correct/error strata below predeclared minimum');
 if(!human.frozen||human.model_match!==true)blockers.push('Common frozen human model and population not verified');
 const b=s.research?.boundary;if(!b?.source_scope_current||b.status!=='RESEARCH_ANALYSIS_COMPLETE')blockers.push('Current registered H1–H8 research analysis incomplete');
 if(b?.missing_environment?.length)blockers.push('Boundary environments unavailable: '+b.missing_environment.join(', '));
 if(s.truncated?.length)blockers.push('Snapshot truncated: '+s.truncated.join(', '));
 if(Number(st.simulation_total||0)>0&&!runChecks.length)blockers.push('Raw simulation aggregates missing for reproduction');
 return {counts,episodes:eps.length,verified_episodes:verified.length,reconstructed_episodes:eps.length-verified.length,
  calibration,verified_calibration,human:{n,participants:Number(human.participants||0),appropriate_reliance:n?wilson(appropriate,n):null,scope:'Wilson interval is descriptive trial-level only; discrimination uses participant-cluster interval',H:human.H,cluster_ci:human.cluster_ci,model_id:human.model_id,performance_status:human.performance_status},
  simulation_total:Number(st.simulation_total||s.runs?.length||0),simulation_sample_rows:(s.runs||[]).length,
  raw_run_checks:runChecks.length,seed_replay_verified:false,
  replication_scope:'Independent reduced-form re-estimation and aggregate checks; complete simulation seed replay requires the supplied engine and full scenario/configuration audit.',
  evidence_unresolved_count:Number(st.candidate_unresolved||0),blockers,errors};
}
export function promptEvidence(s){
 return {digest:s.digest,project:{id:s.project.id,name:s.project.name,cycle:s.project.research_cycle,revision:s.project.evidence_revision},
  protocol:{hash:s.protocol.hash,content:{...s.protocol.content,actual_candidate_plan:{count:s.protocol.content.actual_candidate_plan?.count}}},config:s.config,diagnostics:s.diagnostics,validation:s.validation,sources:s.sources,research:s.research,claims:s.claims,
  candidates:s.candidates.slice(0,20),scope:'Candidate examples and simulation rows are bounded writing-context samples; complete totals come from materialized cycle counters. Metadata-only literature is not full-text verification.'};
}
export async function collectLabLiterature(campaign,config,fetcher=fetch){
 const url=new URL('https://api.crossref.org/works');
 const angle=['public sector algorithmic oversight','human oversight accountability','robust optimization decision uncertainty','public payment governance','algorithmic delegation boundaries'][Math.floor(campaign.cursor/10)%5];
 url.searchParams.set('query',[config.literature_query,angle].filter(Boolean).join(' '));url.searchParams.set('rows','12');
 url.searchParams.set('filter','type:journal-article,from-pub-date:2010-01-01');
 url.searchParams.set('select','DOI,title,author,container-title,published,URL,abstract');
 const response=await fetcher(url,{headers:{'user-agent':'DCVResearchLab/1.0 (bounded scholarly metadata collection)','accept':'application/json'},signal:AbortSignal.timeout(15000)});
 if(!response.ok)throw new Error('Crossref HTTP '+response.status);
 const json=await response.json();
 return (json.message?.items||[]).slice(0,12).filter(r=>r.DOI&&r.title?.[0]).map(r=>({doi:String(r.DOI).toLowerCase(),title:String(r.title[0]).slice(0,1000),
  authors:(r.author||[]).slice(0,20).map(a=>[a.given,a.family].filter(Boolean).join(' ')),journal:String(r['container-title']?.[0]||'').slice(0,300),
  published_year:Number(r.published?.['date-parts']?.[0]?.[0]||0),url:'https://doi.org/'+r.DOI,abstract:String(r.abstract||'').replace(/<[^>]*>/g,' ').slice(0,2500),retrieved_at:nowIso()}));
}
