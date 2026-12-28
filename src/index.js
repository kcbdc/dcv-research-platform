import {freezeBoundaryStudy,attachBoundaryHuman,queueBoundaryStudy,boundarySummary,listBoundaryStudies,boundaryTaskDetail,recordBoundaryPolicy,boundaryReport} from './lib/human_boundary.js';
import {researchOutcome} from './lib/research_outcome.js';
import {freezeFinal,queueFinal,currentFinal} from './lib/research_final.js';
import {freezeStoppingRule} from './lib/research_followup.js';
import {researchDashboard} from './lib/research_decision.js';
import {applyRedesign,applyBalancedRedesign} from './lib/redesign.js';
import {createHumanTrial,recordHumanTrial,submitHumanQuiz,verifyHumanSession,issueHumanInvite,loginHumanInvite,LEGACY_PROTOCOL} from './lib/human_trials.js';
import { json, nowIso, uid, safeJson, APP_VERSION } from './lib/util.js';
import { requireAdmin, routeAccessClass } from './lib/auth.js';
import { all, one, run, enqueue, enqueueOnce, audit, corePipelineOnActions } from './lib/db.js';
import { bust } from './lib/memo.js';
import { processJobs, processFastLane, scheduleAll, advanceProject, sweepDueDurable, requestFdicCollection, workStatus } from './lib/orchestrator.js';
import { dispatchGithubActionsIfNeeded, githubRunnerStatus } from './lib/github_dispatch.js';
import { generateReport, upgradeStoredReport, patchLiveHumanChecklist, patchLiveOfficialTable, patchLiveHumanPool, patchLegacyMatrixLabels, patchLiveMatrixTable } from './lib/report.js';
import { buildThesisData, exportCsv, EXPORT_NAMES } from './lib/thesis.js';
import { aiJson } from './lib/ai.js';
import { empiricalReadiness, ensureEmpiricalProfile, importEmpiricalEpisodes, refitEmpiricalCalibration, loadEmpiricalCalibration, seedBundledEmpiricalPanel } from './lib/empirical.js';
import { scientificSignoff } from './lib/approve.js';
import { latestProtocol } from './lib/rigor.js';
import { serveThesis } from './lib/thesis_snapshot.js';
import { registerEvidence, approvalGates, assertNotHumanFrozen, setHumanFreeze, isHumanFrozen, deferHumanEvidence, flushDeferredHumanEvidence } from './lib/evidence.js';
import { humanPoolStatus, setHumanPool } from './lib/human_pool.js';
import { nextSubjectKeys, subjectKeyUsed, subjectOverview, separateSubject } from './lib/human_subjects.js';
import { issuePilot, pilotStatus, nextPilotTask, answerPilotTask, finishPilot } from './lib/human_pilot.js';
import { humanDiagnosis, startImprovedHumanProtocol } from './lib/human_improve.js';
import { SOURCE_PRESETS } from './lib/source_presets.js';
import { explainFdicError, resolveFdicLinks, confirmFdicLink, fdicStatus, enableFdicConnectors, buildFdicReverificationRankings, getFdicReverificationRankings, getFdicReverificationWorkbench, saveFdicReverificationReview, attachFdicReviewEvidenceRevision } from './lib/fdic.js';
import { OFFICIAL_CONNECTORS, enableOfficialConnector, officialSourceStatus, testOfficialConnectorSafe, collectDueOfficialSources } from './lib/official_sources.js';
import { getValidationMatrix, refreshValidationMatrix } from './lib/validation_matrix.js';
import {labApi,scheduleLab} from './lib/lab.js';
import {calibrateConstraintQuantiles,constraintSensitivityCurve} from './lib/constraint_calibration.js';
import {assessDoctoralRigor} from './lib/doctoral_rigor.js';
import {assessExternalValidity,registerExternalValidityDataset,recordExternalValidityEvaluation} from './lib/external_validity.js';
import {startIndependentReplication,replicationStatus} from './lib/replication.js';
import {buildReviewerGlmmPackage} from './lib/glmm_export.js';

async function bodyJson(request){ try{return await request.json();}catch{return {};} }
function pathParts(url){ return new URL(url).pathname.split('/').filter(Boolean); }

// Manual actions must wake the runner even when the job already existed (enqueueOnce then skips its own wake-up),
// and must tell the operator when GitHub rejected the request.
async function wakeRunner(env,reason){
  try{return await dispatchGithubActionsIfNeeded(env,{reason,heavyHint:true});}
  catch(e){return {status:'dispatch_error',error:String(e?.message||e).slice(0,200)};}
}

// Hybrid self-heal: heavy compute normally belongs to GitHub Actions. If queued work sits
// untouched while no external runner lease is active, first retry workflow dispatch. When
// dispatch is unavailable, or the same heavy job remains stranded for a long grace period,
// allow exactly one compute_candidate to run on the Worker. This breaks the queued/0-attempt
// deadlock without turning the Worker into the normal heavy executor.
export async function recoverHybridStall(env,{reason='self_heal'}={}){
  if(String(env.COMPUTE_EXECUTOR||'')!=='hybrid') return {status:'not_hybrid'};
  // v0.10.16: the Cron safety net counts every queued heavy job; once every HYBRID_STALL_CHECK_SECONDS (180)
  // is enough because a GitHub dispatch has a 180 s cooldown anyway.
  if(reason==='worker_cron'&&!(await sweepDueDurable(env,'_global','hybrid_stall',Math.max(60,Number(env.HYBRID_STALL_CHECK_SECONDS||180))*1000)))return {status:'throttled'};
  const status=await githubRunnerStatus(env);
  if(!status.heavy_due) return {status:'no_heavy_work',runner:status};
  if(status.runner_active) return {status:'runner_active',runner:status};
  const dispatch=await dispatchGithubActionsIfNeeded(env,{reason});
  if(corePipelineOnActions(env))return {status:'dispatch_only',dispatch,runner:status};
  const oldestMs=status.oldest_heavy_job?Date.parse(status.oldest_heavy_job):NaN;
  const ageSeconds=Number.isFinite(oldestMs)?Math.max(0,Math.floor((Date.now()-oldestMs)/1000)):0;
  const hardFailure=['not_configured','dispatch_failed','dispatch_network_error'].includes(dispatch?.status);
  // Give a successful/cooldown dispatch time to acquire the runner lease. If it still has not
  // started after 8 minutes, fall back regardless: a scheduled workflow/dispatch can be disabled
  // independently of the application, and queued jobs must not remain permanently unevaluated.
  const emergency=ageSeconds>=90&&hardFailure || ageSeconds>=480;
  if(!emergency) return {status:'dispatch_pending',dispatch,age_seconds:ageSeconds,runner:status};
  const fallbackEnv=Object.assign(Object.create(env),{
    EMERGENCY_WORKER_COMPUTE:'1',
    MAX_JOBS_PER_TICK:'1'
  });
  const results=await processFastLane(fallbackEnv,{rounds:1});
  return {status:'worker_emergency',dispatch,age_seconds:ageSeconds,results,runner:status};
}

// Runs due official connectors on the Worker and applies the same follow-up as the collect_project handler.
async function collectOfficialInline(env,{projectId=null,limit=2,force=false}={}){
  const r=await collectDueOfficialSources(env,{projectId,limit,force});
  const byProject=new Map();
  for(const x of r.attempted)if(x.ok&&x.inserted>0)byProject.set(x.project_id,(byProject.get(x.project_id)||0)+x.inserted);
  for(const [pid,inserted] of byProject){
    try{const ev=await registerEvidence(env,pid,{kind:'EXTERNAL_DATA',source:'official_inline_collector',detail:{inserted}});if(!ev?.deferred)await enqueueOnce(env,pid,'measure_project',{},30);}catch(_){}
  }
  return r;
}

const tableColumnCache=new Map();
async function tableColumns(db, table){
  if(tableColumnCache.has(table)) return tableColumnCache.get(table);
  try{const cols=new Set((await all(db,`PRAGMA table_info(${table})`)).map(x=>x.name));tableColumnCache.set(table,cols);return cols;}catch{return new Set();}
}
async function cycleStats(env,projectId,cycle){
  try{
    const s=await one(env.DB,`SELECT candidate_total total,candidate_pending unevaluated,candidate_feasible feasible,candidate_infeasible infeasible,candidate_unresolved unresolved,boundary_sum,boundary_count,simulation_total,simulation_exploration,simulation_refinement,simulation_confirmation,simulation_robust,latest_simulation_at,regret_updated_at FROM project_cycle_stats WHERE project_id=? AND research_cycle=?`,[projectId,cycle]);
    if(s){
      const min=await one(env.DB,`SELECT max_regret,updated_at FROM design_candidates WHERE project_id=? AND research_cycle=? AND max_regret IS NOT NULL ORDER BY max_regret,id LIMIT 1`,[projectId,cycle]);
      const nn=v=>Math.max(0,Number(v||0));
      const clean={...s,total:nn(s.total),unevaluated:nn(s.unevaluated),feasible:nn(s.feasible),infeasible:nn(s.infeasible),unresolved:nn(s.unresolved),boundary_count:nn(s.boundary_count),boundary_sum:Math.max(0,Number(s.boundary_sum||0)),simulation_total:nn(s.simulation_total),simulation_exploration:nn(s.simulation_exploration),simulation_refinement:nn(s.simulation_refinement),simulation_confirmation:nn(s.simulation_confirmation),simulation_robust:nn(s.simulation_robust)};
      return {...clean,avg_boundary:clean.boundary_count>0?clean.boundary_sum/clean.boundary_count:null,min_regret:min?.max_regret??null,regret_updated_at:s.regret_updated_at||min?.updated_at||null};
    }
  }catch{}
  const fallback=await env.DB.batch([
    env.DB.prepare(`SELECT COUNT(*) total,SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) unevaluated,SUM(CASE WHEN status='confirmed_feasible' THEN 1 ELSE 0 END) feasible,SUM(CASE WHEN status IN ('infeasible','confirmation_failed') THEN 1 ELSE 0 END) infeasible,SUM(CASE WHEN evidence_status='UNRESOLVED' THEN 1 ELSE 0 END) unresolved,AVG(boundary_score) avg_boundary,MIN(max_regret) min_regret,MAX(CASE WHEN max_regret IS NOT NULL THEN updated_at END) regret_updated_at FROM design_candidates WHERE project_id=? AND research_cycle=?`).bind(projectId,cycle),
    env.DB.prepare(`SELECT COUNT(*) simulation_total,SUM(CASE WHEN r.phase='exploration' THEN 1 ELSE 0 END) simulation_exploration,SUM(CASE WHEN r.phase='refinement' THEN 1 ELSE 0 END) simulation_refinement,SUM(CASE WHEN r.phase='confirmation' THEN 1 ELSE 0 END) simulation_confirmation,SUM(CASE WHEN r.phase IN ('historical','stress') THEN 1 ELSE 0 END) simulation_robust,MAX(r.created_at) latest_simulation_at FROM simulation_runs r JOIN design_candidates c ON c.id=r.candidate_id WHERE r.project_id=? AND c.research_cycle=?`).bind(projectId,cycle)
  ]);
  return {...(fallback[0]?.results?.[0]||{}),...(fallback[1]?.results?.[0]||{})};
}
async function humanStats(env,projectId,cycle,humanProtocol='main_v2',settings={},opts={}){
  const protocol=humanProtocol||'main_v2',c=Number(cycle||1),mainN=Number(settings.main_n||30),attentionN=Number(settings.attention_n||3),withPublication=opts.publication!==false;
  // reviewer_trials is the normalized source for current-protocol/cycle counts; do not re-parse observation JSON on polling paths.
  const publicationSql=withPublication?`(SELECT COUNT(*) FROM (
      SELECT rt.participant_hash FROM reviewer_trials rt
      WHERE rt.project_id=p.id AND rt.protocol_version=? AND rt.research_cycle=? AND NULLIF(rt.participant_hash,'anonymous') IS NOT NULL
      GROUP BY rt.participant_hash
      HAVING SUM(CASE WHEN rt.trial_phase='main' AND rt.status='done' THEN 1 ELSE 0 END)>=?
         AND SUM(CASE WHEN rt.trial_phase='attention' AND rt.status='done' THEN 1 ELSE 0 END)>=?
         AND NOT EXISTS(SELECT 1 FROM reviewer_quality_flags q WHERE q.project_id=p.id AND q.participant_hash=rt.participant_hash AND q.protocol_version=? AND q.research_cycle=? AND q.severity='EXCLUDE')
    ))`:'NULL';
  const binds=[protocol,c];
  if(withPublication)binds.push(protocol,c,mainN,attentionN,protocol,c);
  binds.push(projectId);
  const row=await one(env.DB,`SELECT COALESCE(p.reviewer_obs_count,0) observations,
    COALESCE(p.reviewer_participant_count,0) participants,
    (SELECT COUNT(DISTINCT NULLIF(rt.participant_hash,'anonymous')) FROM reviewer_trials rt WHERE rt.project_id=p.id AND rt.protocol_version=? AND rt.research_cycle=? AND rt.status IN ('pending','done')) protocol_participants,
    ${publicationSql} publication_participants
    FROM projects p WHERE p.id=?`,binds);
  if(row){
    row.eligible_participants=Number(row.protocol_participants||0);
    // Frozen historical subjects are retained across research-cycle upgrades.
    // Never equate cumulative completed subjects with current-cycle QC eligibility.
    const history=await one(env.DB,`WITH completed AS (
      SELECT rt.protocol_version,rt.research_cycle,rt.participant_hash
      FROM reviewer_trials rt WHERE rt.project_id=? AND rt.status='done'
        AND NULLIF(rt.participant_hash,'anonymous') IS NOT NULL
      GROUP BY rt.protocol_version,rt.research_cycle,rt.participant_hash
      HAVING SUM(CASE WHEN rt.trial_phase='main' THEN 1 ELSE 0 END)>=?
        AND SUM(CASE WHEN rt.trial_phase='attention' THEN 1 ELSE 0 END)>=?
        AND NOT EXISTS (SELECT 1 FROM reviewer_quality_flags q WHERE q.project_id=?
          AND q.participant_hash=rt.participant_hash AND q.research_cycle=rt.research_cycle
          AND q.protocol_version=rt.protocol_version AND q.severity='EXCLUDE')
    ) SELECT COUNT(DISTINCT participant_hash) n,
       COUNT(DISTINCT CASE WHEN NOT EXISTS (
         SELECT 1 FROM reviewer_trials active WHERE active.project_id=?
           AND active.protocol_version=? AND active.research_cycle=?
           AND active.status IN ('pending','done') AND active.participant_hash=completed.participant_hash
       ) THEN participant_hash END) prior_only
    FROM completed`,[projectId,mainN,attentionN,projectId,projectId,protocol,c]);
    row.historical_completed_participants=Number(history?.n||0);
    // Never double count a person who has participated in both a previous and current cycle.
    // A completed historical record remains visible, but does not automatically pass the new QC gate.
    row.carried_forward_participants=Number(history?.prior_only||0);
    row.participant_roster_display=Number(row.protocol_participants||0)+row.carried_forward_participants;
  }
  return row;
}

async function storageIntegrity(env,pcols=null,knownProjectCount=null){
  pcols=pcols||await tableColumns(env.DB,'projects');
  let projectCount=knownProjectCount==null?0:Number(knownProjectCount),lineage=null;
  if(knownProjectCount==null)try{projectCount=Number((await one(env.DB,`SELECT COUNT(*) n FROM projects`))?.n||0);}catch{}
  try{lineage=(await one(env.DB,`SELECT value FROM platform_meta WHERE key='storage_lineage_id'`))?.value||null;}catch{}
  return {project_count:projectCount,storage_lineage_id:lineage,projects_columns:[...pcols],schema:{candidate_count:pcols.has('candidate_count'),research_cycle:pcols.has('research_cycle'),evidence_revision:pcols.has('evidence_revision')}};
}
async function compatibleProjectList(env,pcols=null){
  pcols=pcols||await tableColumns(env.DB,'projects');
  if(!pcols.has('id')) return [];
  const rows=await all(env.DB,`SELECT * FROM projects ORDER BY created_at DESC`);
  const ccounts={};
  if(!pcols.has('candidate_count')){
    try{for(const r of await all(env.DB,`SELECT project_id,COUNT(*) n FROM design_candidates GROUP BY project_id`))ccounts[r.project_id]=Number(r.n||0);}catch{}
  }
  const acounts={};
  try{
    const acols=await tableColumns(env.DB,'approvals');
    let ar=[];
    if(acols.has('research_cycle')&&acols.has('evidence_revision')&&acols.has('stale_at')&&pcols.has('research_cycle')&&pcols.has('evidence_revision')){
      ar=await all(env.DB,`SELECT a.project_id,COUNT(*) n FROM approvals a JOIN projects p ON p.id=a.project_id WHERE a.research_cycle=p.research_cycle AND a.evidence_revision=p.evidence_revision AND a.stale_at IS NULL GROUP BY a.project_id`);
    }else ar=await all(env.DB,`SELECT project_id,COUNT(*) n FROM approvals GROUP BY project_id`);
    for(const r of ar)acounts[r.project_id]=Number(r.n||0);
  }catch{}
  return rows.map(r=>({...r,candidate_count:pcols.has('candidate_count')?Number(r.candidate_count||0):Number(ccounts[r.id]||0),reviewer_obs_count:pcols.has('reviewer_obs_count')?Number(r.reviewer_obs_count||0):Number(r.reviewer_obs_count||0),research_cycle:pcols.has('research_cycle')?Number(r.research_cycle||1):1,evidence_revision:pcols.has('evidence_revision')?Number(r.evidence_revision||0):0,approval_count:Number(acounts[r.id]||0)}));
}

async function api(request,env,ctx=null){
  const url=new URL(request.url), parts=pathParts(request.url), method=request.method.toUpperCase();
  if(url.pathname==='/api/health') return json({ok:true,app:env.APP_NAME||'DCV Research Platform',version:APP_VERSION,core_pipeline:corePipelineOnActions(env)?'github-actions':String(env.COMPUTE_EXECUTOR||'cloudflare'),time:nowIso()});
  const access=routeAccessClass(parts,method);

  if(parts[0]==='api'&&parts[1]==='human-login'&&method==='POST'){
    try{const b=await bodyJson(request),fp=`${request.headers.get('cf-connecting-ip')||'no-ip'}|${request.headers.get('user-agent')||'no-ua'}`;return json(await loginHumanInvite(env,b.invite_token,fp),200);}catch(e){const code=String(e.message||'');const status=code==='human_invite_device_mismatch'?409:400;return json({error:code},status);}
  }

  if(parts[0]==='api'&&parts[1]==='projects'&&parts[2]&&parts[3]==='reviewer-login'&&method==='POST'){
    try{const b=await bodyJson(request),fp=`${request.headers.get('cf-connecting-ip')||'no-ip'}|${request.headers.get('user-agent')||'no-ua'}`;return json(await loginHumanInvite(env,b.invite_token,fp,parts[2]),200);}catch(e){const code=String(e.message||'');const status=code==='human_invite_device_mismatch'?409:400;return json({error:code},status);}
  }

  // Pilot participants hold a random one-person link token; every handler verifies it before touching data.
  if(access==='pilot-session'){
    const token=request.headers.get('x-pilot-token')||'';
    try{const b=await bodyJson(request);return json(await (parts[2]==='next'?nextPilotTask(env,token):parts[2]==='answer'?answerPilotTask(env,token,b):finishPilot(env,token,b)));}
    catch(e){const m=String(e.message||e);return json({error:/no such table/i.test(m)?'pilot_schema_pending':m},m==='invalid_pilot_link'?401:/already/.test(m)?409:400);}
  }

  // Participant-facing human-study endpoints are deliberately outside admin auth.
  // Quiz is the bootstrap step; successful completion issues an opaque session token.
  if(parts[0]==='api'&&parts[1]==='projects'&&parts[2]&&parts[3]==='reviewer-quiz'&&method==='POST'){
    try{const b=await bodyJson(request),fp=`${request.headers.get('cf-connecting-ip')||'no-ip'}|${request.headers.get('user-agent')||'no-ua'}`;return json(await submitHumanQuiz(env,parts[2],b.participant_hash,b.answers,b.invite_token,fp),201);}catch(e){return json({error:e.message},400);}
  }
  if(parts[0]==='api'&&parts[1]==='projects'&&parts[2]&&parts[3]==='reviewer-trials'&&method==='POST'){
    const b=await bodyJson(request),hs=request.headers.get('x-human-session')||'';
    if(!(await verifyHumanSession(env,parts[2],b.participant_hash,hs)))return json({error:'invalid_human_session'},401);
    try{return json(await createHumanTrial(env,parts[2],b.participant_hash,hs),201);}catch(e){return json({error:e.message},400);}
  }
  if(parts[0]==='api'&&parts[1]==='projects'&&parts[2]&&parts[3]==='reviewer-observations'&&method==='POST'){
    const b=await bodyJson(request);if(!b.trial_id)return json({error:'legacy_path_disabled_use_admin_legacy_endpoint'},410);
    const hs=request.headers.get('x-human-session')||'';
    if(!(await verifyHumanSession(env,parts[2],b.participant_hash,hs)))return json({error:'invalid_human_session'},401);
    try{const saved=await recordHumanTrial(env,parts[2],b,hs);const ev=await deferHumanEvidence(env,parts[2],{kind:'HUMAN_TRIAL',source:'human_qc_main_v2',detail:{observation_id:saved.id}});return json({...saved,revalidation:ev},201);}catch(e){return json({error:e.message},400);}
  }

  if(access!=='admin') return json({error:'route_access_misclassified'},500);
  const auth=requireAdmin(request,env); if(auth) return auth;

  if(url.pathname==='/api/source-presets' && method==='GET') return json({presets:SOURCE_PRESETS,official_connectors:Object.values(OFFICIAL_CONNECTORS)});
  if(url.pathname==='/api/system/integrity' && method==='GET') return json(await storageIntegrity(env));

  if(url.pathname==='/api/projects' && method==='GET'){
    const pcols=await tableColumns(env.DB,'projects'),rows=await compatibleProjectList(env,pcols);
    return json({projects:rows,integrity:await storageIntegrity(env,pcols,rows.length)});
  }
  if(url.pathname==='/api/projects' && method==='POST'){
    const b=await bodyJson(request), id=uid('project'), now=nowIso();
    const design=b.design||{sigma:[0.03,0.05,0.10],tau:[0,1,2],alpha:[0.15,0.35,0.55,0.75],K:[0,1,2,3],d:[0,1,2,4],W:[0.05,0.12,0.22],m:[0.08,0.15,0.25],estimators:['ema','kalman','changepoint','adaptive'],max_candidates:128};
    const constraints=b.constraints||{loss_max:0.18,loss_exceed_max:0.10,fp_max:0.055,fn_max:0.08,review_burden_max:0.30,recovery_time_max:2.5,confidence:0.95,constraint_basis:'queue_v1_exploratory_boundary_targets_v1'};
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO projects(id,name,description,status,current_stage,auto_run,auto_approve,created_at,updated_at) VALUES(?,?,?,'draft','define',1,1,?,?)`).bind(id,b.name||'DCV 연구 프로젝트',b.description||'',now,now),
      env.DB.prepare(`INSERT INTO project_config(project_id,research_question,design_json,constraints_json,benchmark_json,validation_json) VALUES(?,?,?,?,?,?)`).bind(id,b.research_question||'잡음과 승인 지연 하에서 알고리즘 위임 가능 영역은 어떻게 변화하는가?',JSON.stringify(design),JSON.stringify(constraints),JSON.stringify(b.benchmark||{}),JSON.stringify(b.validation||{}))
    ]);
    await audit(env,id,'user','project.created','project',id,b);
    await enqueue(env,id,'seed_empirical_panel',{},5);
    await enqueue(env,id,'define_project',{},10);
    return json({id,status:'queued',empirical_panel:'bundled_n81'},201);
  }

  if(parts[0]==='api' && parts[1]==='projects' && parts[2]){
    const projectId=parts[2];
    if(parts[3]==='redesign'&&method==='POST'){try{await assertNotHumanFrozen(env,projectId);return json(await applyRedesign(env,projectId,await bodyJson(request)),201);}catch(e){return json({error:e.message},400);}}
    if(parts[3]==='rebalance-v2'&&method==='POST'){try{await assertNotHumanFrozen(env,projectId);return json(await applyBalancedRedesign(env,projectId),201);}catch(e){return json({error:e.message},400);}}
    if(parts[3]==='lab'){
      try{return await labApi(request,env,projectId,parts);}
      catch(e){return json({error:String(e.message||e)},/project_not_found/.test(String(e))?404:/human_freeze_active/.test(String(e))?409:400);}
    }
    if(parts.length===3 && method==='GET'){
      const [pRes,defRes,measRes]=await env.DB.batch([
        env.DB.prepare(`SELECT * FROM projects WHERE id=?`).bind(projectId),
        env.DB.prepare(`SELECT status,version,gate_json,content_json,ai_note,created_at FROM definitions WHERE project_id=? ORDER BY version DESC LIMIT 1`).bind(projectId),
        env.DB.prepare(`SELECT metrics_json,quality_json,measured_at FROM measurements WHERE project_id=? ORDER BY measured_at DESC LIMIT 1`).bind(projectId)
      ]);
      const p=pRes?.results?.[0]||null;if(!p)return json({error:'not_found'},404);
      const def=defRes?.results?.[0]||null,meas=measRes?.results?.[0]||null;
      const cycle=Number(p.research_cycle||1),rev=Number(p.evidence_revision||0);
      const counts=await cycleStats(env,projectId,cycle);

      let regretMeta={basis:'Historical + Stress (Adversarial + BIS + ECB)',scenario_count:0,historical_scenarios:0,stress_scenarios:0,adversarial_scenarios:0,bis_scenarios:0,ecb_scenarios:0,last_updated_at:counts?.regret_updated_at||null,human_included:false};
      if(counts?.min_regret!=null){
        const rc=await one(env.DB,`SELECT id FROM design_candidates WHERE project_id=? AND research_cycle=? AND max_regret IS NOT NULL ORDER BY max_regret ASC,id LIMIT 1`,[projectId,cycle]);
        if(rc?.id){
          const rr=await all(env.DB,`SELECT phase,result_json,created_at FROM simulation_runs WHERE project_id=? AND candidate_id=? AND phase IN ('historical','stress') ORDER BY created_at DESC LIMIT 20`,[projectId,rc.id]);
          const latest={}; for(const r of rr) if(!latest[r.phase]) latest[r.phase]=r;
          const hs=safeJson(latest.historical?.result_json,{}).scenario_scores||{}, ss=safeJson(latest.stress?.result_json,{}).scenario_scores||{};
          const sk=Object.keys(ss), hk=Object.keys(hs); const bis=sk.filter(k=>k.startsWith('official_bis_')).length,ecb=sk.filter(k=>k.startsWith('official_ecb_')).length;
          regretMeta={...regretMeta,scenario_count:hk.length+sk.length,historical_scenarios:hk.length,stress_scenarios:sk.length,adversarial_scenarios:Math.max(0,sk.length-bis-ecb),bis_scenarios:bis,ecb_scenarios:ecb,last_updated_at:[counts?.regret_updated_at,latest.historical?.created_at,latest.stress?.created_at].filter(Boolean).sort().pop()||null};
        }
      }
      regretMeta.evidence_available=regretMeta.scenario_count>0;if(!regretMeta.evidence_available)counts.min_regret=null;
      const [appRes,staleRes,reviewerRes,jobsRes,scenarioRes,fitRes]=await env.DB.batch([
        env.DB.prepare(`SELECT * FROM approvals WHERE project_id=? AND research_cycle=? AND evidence_revision=? AND stale_at IS NULL ORDER BY created_at DESC LIMIT 1`).bind(projectId,cycle,rev),
        env.DB.prepare(`SELECT * FROM approvals WHERE project_id=? AND stale_at IS NOT NULL ORDER BY stale_at DESC LIMIT 1`).bind(projectId),
        env.DB.prepare(`SELECT model_json,version,created_at FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1`).bind(projectId,cycle,rev),
        env.DB.prepare(`SELECT type,status,attempts,last_error,created_at,updated_at FROM jobs WHERE project_id=? ORDER BY created_at DESC LIMIT 20`).bind(projectId),
        env.DB.prepare(`SELECT COUNT(*) total,SUM(CASE WHEN scenario_type='historical' THEN 1 ELSE 0 END) historical,SUM(CASE WHEN scenario_type='adversarial' THEN 1 ELSE 0 END) adversarial FROM scenarios WHERE project_id=?`).bind(projectId),
        env.DB.prepare(`SELECT type,status,attempts,last_error,created_at,updated_at,run_after FROM jobs WHERE project_id=? AND type='fit_reviewer' ORDER BY created_at DESC LIMIT 1`).bind(projectId)
      ]);
      const app=appRes?.results?.[0]||null,staleApproval=staleRes?.results?.[0]||null,reviewer=reviewerRes?.results?.[0]||null,jobs=jobsRes?.results||[],scenarios=scenarioRes?.results?.[0]||null;
      // Self-heal only when the data already fetched for the UI proves a heavy job is stranded.
      // The previous version ran githubRunnerStatus() on every detail poll, multiplying D1 reads.
      if(ctx&&String(env.COMPUTE_EXECUTOR||'')==='hybrid'){
        const stranded=jobs.find(j=>j.type==='compute_candidate'&&j.status==='queued'&&Number(j.attempts||0)===0&&Date.now()-Date.parse(j.created_at||0)>=90000);
        if(stranded)ctx.waitUntil(recoverHybridStall(env,{reason:'project_detail_stranded'}).catch(()=>null));
      }
      const runs={total:Number(counts?.simulation_total||0),exploration:Number(counts?.simulation_exploration||0),refinement:Number(counts?.simulation_refinement||0),confirmation:Number(counts?.simulation_confirmation||0),robust:Number(counts?.simulation_robust||0)};
      const humanProtocol=safeJson(def?.content_json,{}).validation?.human_protocol||null;
      const [empirical,protocol,gates,human]=await Promise.all([
        empiricalReadiness(env,projectId),latestProtocol(env,projectId),approvalGates(env,projectId),humanStats(env,projectId,cycle,humanProtocol,{},{publication:false})
      ]);

      return json({project:p,definition:def?{...def,gate:safeJson(def.gate_json,{}),content:safeJson(def.content_json,{}),ai:safeJson(def.ai_note,{})}:null,measurement:meas?{...meas,metrics:safeJson(meas.metrics_json,{}),quality:safeJson(meas.quality_json,{})}:null,candidates:{...counts,regret_meta:regretMeta},approval:app?{...app,basis:safeJson(app.basis_json,{})}:null,stale_approval:staleApproval?{...staleApproval,basis:safeJson(staleApproval.basis_json,{})}:null,approval_gates:gates,reviewer:reviewer?{...reviewer,model:safeJson(reviewer.model_json,{})}:null,reviewer_fit_job:fitRes?.results?.[0]||null,jobs,runs,scenarios,human_reviews:Number(human?.observations||0),human_participants:Number(human?.participants||0),human_eligible_participants:Number(human?.eligible_participants||0),human_historical_completed_participants:Number(human?.historical_completed_participants||0),human_carried_forward_participants:Number(human?.carried_forward_participants||0),human_participant_roster_display:Number(human?.participant_roster_display||0),empirical,protocol});
    }
    if(parts[3]==='run' && method==='POST'){ await run(env.DB,`UPDATE projects SET reviewer_hold_marker=NULL WHERE id=?`,[projectId]); if(env.COMPUTE_EXECUTOR==='github-actions'||corePipelineOnActions(env)){const jobId=await enqueueOnce(env,projectId,'advance_project',{},98);return json({status:jobId?'queued':'already_queued',transport:'github-actions',dispatch:await wakeRunner(env,'manual_project_run')});} const r=await advanceProject(env,projectId); const recovery=env.COMPUTE_EXECUTOR==='hybrid'?await recoverHybridStall(env,{reason:'manual_project_run'}):null; return json({advance:r,recovery,transport:env.COMPUTE_EXECUTOR==='hybrid'?'hybrid-self-heal':env.CDRS_QUEUE?'cloudflare-queue':'d1-fallback'}); }
    if(parts[3]==='sources' && method==='GET'){ return json({sources:await all(env.DB,`SELECT * FROM data_sources WHERE project_id=? ORDER BY created_at DESC`,[projectId])}); }
    if(parts[3]==='official-sources' && parts[4]==='status' && method==='GET'){ return json(await officialSourceStatus(env,projectId)); }
    if(parts[3]==='official-sources' && parts[4]==='enable' && method==='POST'){ const b=await bodyJson(request); const ids=Array.isArray(b.connector_ids)?b.connector_ids:[b.connector_id].filter(Boolean); const out=[]; for(const id of ids) out.push({connector_id:id,...await enableOfficialConnector(env,projectId,id,(b.configs||{})[id]||b.config||{})}); await enqueueOnce(env,projectId,'collect_project',{refresh:true,official_enable:true},20,1); return json({enabled:out,status:await officialSourceStatus(env,projectId),collection:'queued'},201); }
    if(parts[3]==='official-sources' && parts[4]==='collect' && method==='POST'){ await enqueueOnce(env,projectId,'collect_project',{refresh:true,official_manual:true},20,1); let inline=null; try{inline=await collectOfficialInline(env,{projectId,limit:5,force:true});}catch(e){inline={attempted:[],error:String(e?.message||e)};} return json({status:'collected',queued:true,inline,status_after:await officialSourceStatus(env,projectId)}); }
    if(parts[3]==='official-sources' && parts[4]==='test' && method==='POST'){ const b=await bodyJson(request); return json(await testOfficialConnectorSafe(env,b.connector_id,b.config||{})); }
    if(parts[3]==='fdic' && parts[4]==='status' && method==='GET'){ return json(await fdicStatus(env,projectId)); }
    if(parts[3]==='fdic' && parts[4]==='enable' && method==='POST'){ const enabled=await enableFdicConnectors(env,projectId); let links;try{links=await resolveFdicLinks(env,projectId,{autoConfirm:true,maxEpisodes:81});}catch(e){links={ok:false,...explainFdicError(e)};} const collection=await requestFdicCollection(env,projectId); return json({status:'enabled',...enabled,links,collection}); }
    if(parts[3]==='fdic' && parts[4]==='resolve' && method==='POST'){ const b=await bodyJson(request); try{return json(await resolveFdicLinks(env,projectId,{autoConfirm:b.auto_confirm!==false,maxEpisodes:Number(b.max_episodes||81)}));}catch(e){const x=explainFdicError(e);return json({ok:false,...x},/^fdic_(upstream|timeout|network|rate|non_json)/.test(x.code)?502:500);} }
    if(parts[3]==='fdic' && parts[4]==='link' && method==='POST'){ const b=await bodyJson(request); const r=await confirmFdicLink(env,projectId,b); return json(r,201); }
    if(parts[3]==='fdic' && parts[4]==='collect' && method==='POST'){
      if(await isHumanFrozen(env,projectId))return json({error:'human_freeze_active',hint:'인간실험 동결 중에는 외부 데이터를 수집하지 않습니다.'},409);
      const requested=await requestFdicCollection(env,projectId); return json({...requested,dispatch:await wakeRunner(env,'manual_fdic_collect')}); }
    if(parts[3]==='work-status' && method==='GET') return json(await workStatus(env,projectId));
    if(parts[3]==='fdic' && parts[4]==='reverification' && method==='POST'){ return json(await buildFdicReverificationRankings(env,projectId)); }
    if(parts[3]==='fdic' && parts[4]==='reverification' && method==='GET'){ return json(await getFdicReverificationRankings(env,projectId,{limit:Number(url.searchParams.get('limit')||81)})); }
    if(parts[3]==='fdic' && parts[4]==='workbench' && parts[5] && method==='GET'){ try{return json(await getFdicReverificationWorkbench(env,projectId,parts[5]));}catch(e){return json({error:String(e.message||e)},404);} }
    if(parts[3]==='fdic' && parts[4]==='workbench' && parts[5] && method==='POST'){ const b=await bodyJson(request); try{const saved=await saveFdicReverificationReview(env,projectId,parts[5],b); let ev=null; if(saved.needs_evidence_registration){ ev=await registerEvidence(env,projectId,{kind:'REVERIFICATION_REVIEW',impact_from:'validate',source:'fdic_workbench',detail:{episode_id:parts[5],review_status:saved.review_status,recommended_action:saved.recommended_action,cause_code:b.cause_code||''}}); await attachFdicReviewEvidenceRevision(env,projectId,parts[5],ev.evidence_revision); } return json({...saved,revalidation:ev});}catch(e){return json({error:String(e.message||e)},400);} }
    if(parts[3]==='sources' && method==='POST'){
      const b=await bodyJson(request), id=uid('source');
      await run(env.DB,`INSERT INTO data_sources(id,project_id,name,kind,url,method,headers_json,mapping_json,enabled,cadence_minutes,created_at,connector_id,case_layer,data_role,config_json,last_record_count) VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?,?,?,0)`,[id,projectId,b.name||'External Source',b.kind||'json',b.url,b.method||'GET',JSON.stringify(b.headers||{}),JSON.stringify(b.mapping||{}),Number(b.cadence_minutes||60),nowIso(),b.connector_id||null,b.case_layer||'A',b.data_role||null,JSON.stringify(b.config||{})]);
      await audit(env,projectId,'user','source.created','data_source',id,b); return json({id},201);
    }
    if(parts[3]==='observations' && method==='POST'){
      await assertNotHumanFrozen(env,projectId);
      const b=await bodyJson(request), rows=Array.isArray(b)?b:(b.rows||[b]), stmts=[];
      for(const r of rows.slice(0,1000)) stmts.push(env.DB.prepare(`INSERT INTO raw_observations(id,project_id,source_id,observed_at,ingested_at,key,value_num,value_text,payload_json,quality_json) VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(uid('obs'),projectId,null,r.observed_at||nowIso(),nowIso(),r.key||'signal',Number.isFinite(Number(r.value))?Number(r.value):null,Number.isFinite(Number(r.value))?null:String(r.value??''),JSON.stringify(r),JSON.stringify({manual:true})));
      if(stmts.length) await env.DB.batch(stmts); const ev=stmts.length?await registerEvidence(env,projectId,{kind:'RAW_OBSERVATION',source:'manual_api',detail:{inserted:stmts.length}}):null; return json({inserted:stmts.length,revalidation:ev});
    }
    if(parts[3]==='reviewer-observations-legacy' && method==='POST'){
      const b=await bodyJson(request),id=uid('review'),context={...(b.context||{}),protocol:LEGACY_PROTOCOL,protocol_version:LEGACY_PROTOCOL,legacy_import:true};
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO reviewer_observations(id,project_id,participant_hash,ai_confidence,ai_correct,human_accept,response_ms,recovered,recovery_ms,context_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(id,projectId,String(b.participant_hash||'anon'),Number(b.ai_confidence),b.ai_correct?1:0,b.human_accept?1:0,Number(b.response_ms||0),b.recovered?1:0,b.recovery_ms==null?null:Number(b.recovery_ms),JSON.stringify(context),nowIso())
      ]);
      const ev=await registerEvidence(env,projectId,{kind:'HUMAN_TRIAL_LEGACY',source:'admin_legacy_import',detail:{observation_id:id}});return json({id,protocol:LEGACY_PROTOCOL,revalidation:ev},201);
    }
    if(parts[3]==='human-evidence' && parts[4]==='flush' && method==='POST'){ return json(await flushDeferredHumanEvidence(env,{projectId,force:true})); }
    if(parts[3]==='validation-matrix' && method==='GET'){ return json(await getValidationMatrix(env,projectId)); }
    if(parts[3]==='validation-matrix' && method==='POST'){ return json(await refreshValidationMatrix(env,projectId)); }
    if(parts[3]==='scenarios' && method==='GET'){ return json({scenarios:await all(env.DB,`SELECT * FROM scenarios WHERE project_id=? ORDER BY scenario_type,name`,[projectId])}); }
    if(parts[3]==='scenarios' && method==='POST'){
      await assertNotHumanFrozen(env,projectId);
      const b=await bodyJson(request), rows=Array.isArray(b)?b:(b.rows||[b]), stmts=[];
      for(const r of rows.slice(0,500)) stmts.push(env.DB.prepare(`INSERT INTO scenarios(id,project_id,name,scenario_type,severity,volatility,delay_multiplier,loss_multiplier,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(uid('scenario'),projectId,r.name||'scenario',r.scenario_type||'historical',Number(r.severity||1),Number(r.volatility||1),Number(r.delay_multiplier||1),Number(r.loss_multiplier||1),JSON.stringify(r.metadata||{}),nowIso()));
      if(stmts.length) await env.DB.batch(stmts); bust(env,projectId); const ev=stmts.length?await registerEvidence(env,projectId,{kind:'SCENARIO',source:'manual_api',detail:{inserted:stmts.length}}):null; return json({inserted:stmts.length,revalidation:ev},201);
    }
    if(parts[3]==='empirical' && parts.length===4 && method==='GET'){
      const readiness=await empiricalReadiness(env,projectId),cal=await loadEmpiricalCalibration(env,projectId);
      const params=await all(env.DB,`SELECT parameter_key,value_num,low_num,high_num,unit,parameter_role,provenance_type,source_note FROM empirical_parameters WHERE project_id=? ORDER BY parameter_role,parameter_key`,[projectId]);
      return json({readiness,profile:cal.profile,parameters:params,coefficients:cal.coeff,local_refit:cal.local_refit});
    }
    if(parts[3]==='empirical' && parts[4]==='seed' && method==='POST'){
      const profile=await ensureEmpiricalProfile(env,projectId); return json({profile,readiness:await empiricalReadiness(env,projectId)});
    }
    if(parts[3]==='empirical' && parts[4]==='seed-panel' && method==='POST'){
      await assertNotHumanFrozen(env,projectId);
      const result=await seedBundledEmpiricalPanel(env,projectId); const ev=await registerEvidence(env,projectId,{kind:'EMPIRICAL_EPISODE',source:'bundled_panel_manual',detail:{rows:result.rows}}); await enqueueOnce(env,projectId,'measure_project',{},30,2); return json({...result,revalidation:ev},201);
    }
    if(parts[3]==='empirical' && parts[4]==='episodes' && method==='POST'){
      await assertNotHumanFrozen(env,projectId);
      const b=await bodyJson(request),rows=Array.isArray(b)?b:(b.rows||[]),result=await importEmpiricalEpisodes(env,projectId,rows); const ev=result.inserted?await registerEvidence(env,projectId,{kind:'EMPIRICAL_EPISODE',source:'manual_import',detail:{inserted:result.inserted}}):null; await enqueueOnce(env,projectId,'refit_empirical',{},22); return json({...result,revalidation:ev},201);
    }
    if(parts[3]==='empirical' && parts[4]==='refit' && method==='POST'){
      const b=await bodyJson(request); return json(await refitEmpiricalCalibration(env,projectId,{promote:!!b.promote}));
    }
    if(parts[3]==='doctoral-rigor' && method==='GET'){ return json(await assessDoctoralRigor(env,projectId)); }
    if(parts[3]==='external-validity' && parts.length===4 && method==='GET'){ return json(await assessExternalValidity(env,projectId)); }
    if(parts[3]==='external-validity' && parts[4]==='datasets' && method==='POST'){ try{return json(await registerExternalValidityDataset(env,projectId,await bodyJson(request)),201);}catch(e){return json({error:String(e.message||e)},400);} }
    if(parts[3]==='external-validity' && parts[4]==='evaluations' && method==='POST'){ try{return json(await recordExternalValidityEvaluation(env,projectId,await bodyJson(request)),201);}catch(e){return json({error:String(e.message||e)},400);} }
    if(parts[3]==='human-boundary'){
      try{
        const hash=parts[4],action=parts[5];
        if(!hash&&method==='GET')return json(await listBoundaryStudies(env,projectId));
        if(hash==='freeze'&&method==='POST')return json(await freezeBoundaryStudy(env,projectId,await bodyJson(request)),201);
        if(hash&&!action&&method==='GET')return json(await boundarySummary(env,projectId,hash));
        if(hash&&action==='attach-human'&&method==='POST')return json(await attachBoundaryHuman(env,projectId,hash));
        if(hash&&action==='run'&&method==='POST')return json(await queueBoundaryStudy(env,projectId,hash),202);
        if(hash&&action==='policy'&&method==='POST')return json(await recordBoundaryPolicy(env,projectId,hash,await bodyJson(request)),201);
        if(hash&&action==='report'&&method==='GET')return json(await boundaryReport(env,projectId,hash));
        if(hash&&action==='detail'&&method==='GET'){const q=new URL(request.url).searchParams;return json(await boundaryTaskDetail(env,projectId,hash,q.get('candidate_id'),q.get('environment')));}
        return json({error:'boundary_route_not_found'},404);
      }catch(e){return json({error:String(e.message||e)},400);}
    }
    if(parts[3]==='research-outcome' && method==='GET'){const p=await one(env.DB,'SELECT research_cycle,evidence_revision FROM projects WHERE id=?',[projectId]);return json(await researchOutcome(env,projectId,Number(p.research_cycle),Number(p.evidence_revision))||{status:'IN_PROGRESS'});}
    if(parts[3]==='reviewer-glmm-package' && method==='GET'){ return json(await buildReviewerGlmmPackage(env,projectId)); }
    if(parts[3]==='research-stopping' && method==='POST'){ return json(await freezeStoppingRule(env,projectId,await bodyJson(request)),201); }
    if(parts[3]==='research-confirm' && method==='GET')return json(await currentFinal(env,projectId));
    if(parts[3]==='research-confirm' && parts[4]==='freeze' && method==='POST')return json(await freezeFinal(env,projectId,await bodyJson(request)),201);
    if(parts[3]==='research-confirm' && parts[4]==='run' && method==='POST')return json(await queueFinal(env,projectId),202);
    if(parts[3]==='research-decision' && method==='GET'){ return json(await researchDashboard(env,projectId)); }
    if(parts[3]==='replication' && method==='GET'){ return json(await replicationStatus(env,projectId)); }
    if(parts[3]==='replication' && parts[4]==='start' && method==='POST'){ await assertNotHumanFrozen(env,projectId); const b=await bodyJson(request); return json(await startIndependentReplication(env,projectId,b),201); }
    if(parts[3]==='human-freeze' && method==='GET'){ const r=await one(env.DB,`SELECT human_freeze,human_freeze_at,human_freeze_reason,human_freeze_cycle,research_cycle FROM projects WHERE id=?`,[projectId]); return r?json({human_freeze:Number(r.human_freeze||0)===1,human_freeze_at:r.human_freeze_at,human_freeze_reason:r.human_freeze_reason,human_freeze_cycle:r.human_freeze_cycle,research_cycle:Number(r.research_cycle||1)}):json({error:'project_not_found'},404); }
    if(parts[3]==='human-diagnosis' && method==='GET')return json(await humanDiagnosis(env,projectId,{resamples:url.searchParams.get('quick')==='1'?0:400}));
    if(parts[3]==='human-pilot' && (method==='GET'||method==='POST')){
      try{return method==='GET'?json(await pilotStatus(env,projectId)):json(await issuePilot(env,projectId,await bodyJson(request)),201);}
      catch(e){const m=String(e.message||e);return json({error:/no such table/i.test(m)?'pilot_schema_pending':m},/project_not_found/.test(m)?404:/exists|limit/.test(m)?409:400);}
    }
    if(parts[3]==='human-improvement' && method==='POST'){
      try{return json(await startImprovedHumanProtocol(env,projectId,await bodyJson(request)),201);}
      catch(e){const m=String(e.message||e);return json({error:m},/project_not_found/.test(m)?404:/human_freeze_active|already|wait_for|not_allowed/.test(m)?409:400);}
    }
    if(parts[3]==='human-pool' && method==='GET'){ try{return json(await humanPoolStatus(env,projectId));}catch(e){return json({error:String(e.message||e)},/project_not_found/.test(String(e))?404:400);} }
    if(parts[3]==='human-pool' && method==='POST'){ const b=await bodyJson(request); try{return json(await setHumanPool(env,projectId,{enabled:!!b.enabled}));}catch(e){return json({error:String(e.message||e)},/project_not_found/.test(String(e))?404:/pool_not_allowed/.test(String(e))?409:400);} }
    if(parts[3]==='human-freeze' && method==='POST'){ const b=await bodyJson(request); try{return json(await setHumanFreeze(env,projectId,{enabled:!!b.enabled,reason:b.reason}));}catch(e){return json({error:String(e.message||e)},/project_not_found/.test(String(e))?404:/human_freeze_active/.test(String(e))?409:400);} }
  if(parts[3]==='human-invites' && method==='POST'){ const b=await bodyJson(request);const count=Math.max(1,Math.min(50,Number(b.count||1)));if(count>1){const prefix=String(b.subject_prefix||'P').slice(0,40),invites=[],keys=prefix==='P'?await nextSubjectKeys(env,projectId,count):null;if(!keys&&await subjectKeyUsed(env,projectId,`${prefix}001`))return json({error:'subject_key_in_use'},409);for(let i=0;i<count;i++)invites.push(await issueHumanInvite(env,projectId,{label:b.label?`${b.label} ${i+1}`:null,subject_key:keys?keys[i]:`${prefix}${String(i+1).padStart(3,'0')}`}));return json({count:invites.length,invites},201);}if(!b.subject_key)return json({error:'subject_key_required',message:'Use a stable external respondent/recruitment ID; it is hashed server-side and never stored in plaintext.'},400);const subjectKey=String(b.subject_key).trim();if(!subjectKey)return json({error:'subject_key_required'},400);if(b.reissue!==true&&await subjectKeyUsed(env,projectId,subjectKey))return json({error:'subject_key_in_use',message:'This number already belongs to a participant. Reissue only to the same person.'},409);return json(await issueHumanInvite(env,projectId,{label:b.label||null,subject_key:subjectKey}),201); }
  if(parts[3]==='human-subjects' && (method==='GET'||method==='POST')){
    try{return json(method==='GET'?await subjectOverview(env,projectId):await separateSubject(env,projectId,await bodyJson(request)));}
    catch(e){const m=String(e.message||e);return json({error:m},/not_found/.test(m)?404:/already|not_shared/.test(m)?409:400);}
  }
    if(parts[3]==='constraint-sensitivity' && method==='GET'){
      const p=await one(env.DB,`SELECT pr.research_cycle,pc.constraints_json FROM projects pr JOIN project_config pc ON pc.project_id=pr.id WHERE pr.id=?`,[projectId]);if(!p)return json({error:'project_not_found'},404);
      const cycle=Number(p.research_cycle||1),rows=await all(env.DB,`SELECT r.candidate_id,r.phase,r.loss_mean,r.loss_exceed_rate,r.fp_rate,r.fn_rate,r.review_burden,r.recovery_time,r.created_at FROM simulation_runs r JOIN design_candidates c ON c.id=r.candidate_id WHERE r.project_id=? AND c.research_cycle=? AND r.phase IN ('exploration','refinement')`,[projectId,cycle]);
      const result=constraintSensitivityCurve(rows,{baseConstraints:safeJson(p.constraints_json,{})});await audit(env,projectId,'user','constraints.sensitivity.generated','project',projectId,{cycle,candidate_n:result.candidate_n});return json({research_cycle:cycle,...result});
    }
    if(parts[3]==='constraint-calibration' && method==='GET'){
      const p=await one(env.DB,`SELECT research_cycle FROM projects WHERE id=?`,[projectId]);if(!p)return json({error:'project_not_found'},404);
      const current=Number(p.research_cycle||1);if(current<=1)return json({error:'no_prior_cycle_for_constraint_calibration'},409);
      const prior=current-1,rows=await all(env.DB,`SELECT r.phase,r.loss_mean,r.loss_exceed_rate,r.fp_rate,r.fn_rate,r.review_burden,r.recovery_time FROM simulation_runs r JOIN design_candidates c ON c.id=r.candidate_id WHERE r.project_id=? AND c.research_cycle=? AND r.phase IN ('confirmation','historical','stress')`,[projectId,prior]);
      return json({source_cycle:prior,...calibrateConstraintQuantiles(rows)});
    }
    if(parts[3]==='constraint-calibration' && method==='POST'){
      return json({error:'quantile_auto_threshold_disabled',message:'Prior-cycle quantiles are exploratory diagnostics only. Use /constraint-sensitivity and freeze externally justified policy/regulatory/SLA thresholds in a new research cycle.'},409);
    }
    if(parts[3]==='candidates' && method==='GET'){
      const p=await one(env.DB,`SELECT research_cycle,evidence_revision FROM projects WHERE id=?`,[projectId]); const rows=await all(env.DB,`SELECT c.*, (SELECT status FROM validations v WHERE v.candidate_id=c.id AND v.validation_type='human_recompute' AND v.evidence_revision=? ORDER BY created_at DESC LIMIT 1) final_status FROM design_candidates c WHERE project_id=? AND research_cycle=? ORDER BY sigma,authority_k,delay_d LIMIT 500`,[Number(p?.evidence_revision||0),projectId,Number(p?.research_cycle||1)]); return json({candidates:rows});
    }
    if(parts[3]==='protocol' && method==='GET'){ const p=await latestProtocol(env,projectId); return p?json(p):json({error:'protocol_not_frozen'},404); }
    if(parts[3]==='scientific-signoff' && method==='POST'){ const b=await bodyJson(request); return json(await scientificSignoff(env,projectId,{reviewer_name:b.reviewer_name||'PI',rationale:b.rationale||''})); }
    if(parts[3]==='report' && method==='GET'){
      const [pRes,hpRes]=await env.DB.batch([
        env.DB.prepare(`SELECT research_cycle,evidence_revision FROM projects WHERE id=?`).bind(projectId),
        env.DB.prepare(`SELECT json_extract(content_json,'$.validation.human_protocol') human_protocol,COALESCE(json_extract(content_json,'$.validation.human_main_n'),30) human_main_n,COALESCE(json_extract(content_json,'$.validation.human_attention_n'),3) human_attention_n,COALESCE(json_extract(content_json,'$.validation.min_human_participants'),32) min_human_participants FROM definitions WHERE project_id=? ORDER BY version DESC LIMIT 1`).bind(projectId)
      ]);
      const p=pRes?.results?.[0]||null,hp=hpRes?.results?.[0]||null;
      const loadReport=async()=>{
        let r=await one(env.DB,`SELECT * FROM reports WHERE project_id=? AND research_cycle=? AND evidence_revision=? AND stale_at IS NULL ORDER BY created_at DESC LIMIT 1`,[projectId,Number(p?.research_cycle||1),Number(p?.evidence_revision||0)]);
        const stale=!r;if(!r)r=await one(env.DB,`SELECT * FROM reports WHERE project_id=? ORDER BY created_at DESC LIMIT 1`,[projectId]);
        if(r&&!stale){try{r=await upgradeStoredReport(env,projectId,r);}catch(e){/* 구버전 보고서는 그대로 반환 */}}
        return {r,stale};
      };
      const [{r,stale},liveHuman,liveOfficial,livePool]=await Promise.all([loadReport(),humanStats(env,projectId,Number(p?.research_cycle||1),hp?.human_protocol||null,{main_n:hp?.human_main_n,attention_n:hp?.human_attention_n}),
        officialSourceStatus(env,projectId).catch(()=>({sources:[]})),humanPoolStatus(env,projectId).catch(()=>null)]);
      const minHuman=Number(hp?.min_human_participants||32);
      if((stale && Number(liveHuman?.protocol_participants||0)>=minHuman) || (stale&&livePool?.enabled&&Number(livePool.poolable_total||0)>=minHuman)) await enqueueOnce(env,projectId,'generate_report',{},105,1);
      const n0=x=>Number(x||0).toLocaleString('en-US'),analysed=livePool?.enabled?Number(livePool.poolable_total||0):Number(liveHuman?.publication_participants||0),shared=livePool?.enabled?Number(livePool.deduped_same_subject||0):0;
      const liveNotice=`> 인간실험 현황(조회 시점, Cycle ${Number(p?.research_cycle||1)}): 참여 시작 ${n0(liveHuman?.protocol_participants)}명 → 완료·품질 충족 ${n0(liveHuman?.publication_participants)}명 → 분석 적격 ${n0(analysed)}명 / 사전 기준 ${n0(minHuman)}명(${analysed>=minHuman?'충족':`${n0(minHuman-analysed)}명 부족`}).${shared?` 참가자 번호가 같은 완료 ${n0(shared)}건은 한 사람으로 계산했습니다.`:''}${livePool?.enabled&&livePool.prior_included?` 분석 적격에는 같은 규약의 이전 주기 ${n0(livePool.prior_included)}명이 포함됩니다.`:''} 전체 주기 누적: 등록 ${n0(liveHuman?.participants)}명, 관측 ${n0(liveHuman?.observations)}건, 완료 기록 ${n0(liveHuman?.historical_completed_participants)}명(주기 간 중복 가능).
> 아래 본문의 수치·표는 보고서 작성 당시의 증거 스냅샷(Cycle ${r?.research_cycle||'-'} · Evidence r${r?.evidence_revision??'-'})입니다.${stale?' 현재 보고서는 이전 증거 스냅샷이며 최신 보고서 재생성을 자동 요청했습니다.':''} 단, 논문 사용 전 점검 사항의 인간 참가자 현황은 현재 DB 상태를 반영해 표시합니다.

`;
      const immutableReport=!!safeJson(r?.data_json,{}).research_report_kind;
      const matrixLive=(!stale&&r&&!immutableReport)?await buildThesisData(env,projectId).then(x=>x.validation_matrix).catch(()=>null):null;
      const md=r?(immutableReport?r.content_markdown:patchLegacyMatrixLabels(patchLiveOfficialTable(patchLiveHumanPool(patchLiveHumanChecklist(r.content_markdown,{
        ...liveHuman,
        publication_participants:livePool?.enabled?Number(livePool.poolable_total||0):liveHuman.publication_participants,
        min_participants:minHuman,research_cycle:Number(p?.research_cycle||1)
      }),livePool),liveOfficial))):'';
      return r?json({...r,stale,live_human:liveHuman,live_pool:livePool,live_official:liveOfficial,current_cycle:Number(p?.research_cycle||1),current_revision:Number(p?.evidence_revision||0),content_markdown:(immutableReport?liveNotice.replace('단, 논문 사용 전 점검 사항의 인간 참가자 현황은 현재 DB 상태를 반영해 표시합니다.','본문의 인간 참가자 수도 작성 당시 값이므로, 최신 인원은 위 현황을 보십시오.'):liveNotice)+(!stale&&!immutableReport?patchLiveMatrixTable(md,matrixLive):md),data:safeJson(r.data_json,{})}):json({error:'report_not_ready'},404);
    }
    if(parts[3]==='report' && method==='POST'){ if(['github-actions','hybrid'].includes(env.COMPUTE_EXECUTOR)){await enqueueOnce(env,projectId,'generate_report',{},95);return json({status:'queued',transport:'github-actions',dispatch:await wakeRunner(env,'manual_report')},202);} return json(await generateReport(env,projectId)); }
    if(parts[3]==='thesis' && method==='GET'){ try{
      const out=await serveThesis(env,projectId,{force:url.searchParams.get('rebuild')==='1'});
      if(out.inline)return json(out.inline);
      if(out.building)return json({building:true,queued:out.queued,message:'thesis_snapshot_building'},202);
      return new Response(out.text,{status:200,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-thesis-snapshot':out.meta.stale?'stale':'fresh','x-thesis-built-at':out.meta.built_at}});
    }catch(e){ return json({error:String(e.message||e)},e.message==='project_not_found'?404:500); } }
    if(parts[3]==='export' && parts[4] && method==='GET'){
      const name=parts[4].replace(/\.csv$/,'');
      if(!EXPORT_NAMES.includes(name)) return json({error:'unknown_export',available:EXPORT_NAMES},404);
      const body=await exportCsv(env,projectId,name);
      return new Response(body,{headers:{'content-type':'text/csv; charset=utf-8','content-disposition':`attachment; filename="${name}.csv"`}});
    }
    if(parts[3]==='evidence' && method==='GET'){ return json({events:await all(env.DB,`SELECT * FROM evidence_events WHERE project_id=? ORDER BY evidence_revision DESC LIMIT 100`,[projectId]),gates:await approvalGates(env,projectId)}); }
    if(parts[3]==='audit' && method==='GET'){ return json({audit:await all(env.DB,`SELECT * FROM audit_log WHERE project_id=? ORDER BY created_at DESC LIMIT 300`,[projectId])}); }
  }

  if(url.pathname==='/api/runner/status' && method==='GET') return json(await githubRunnerStatus(env));
  if(url.pathname==='/api/runner/dispatch' && method==='POST') return json(await dispatchGithubActionsIfNeeded(env,{force:false,reason:'manual_api'}));
  if(url.pathname==='/api/runner/recover' && method==='POST') return json(await recoverHybridStall(env,{reason:'manual_recover'}));

  if(url.pathname==='/api/ai/test' && method==='GET'){
    const r=await aiJson(env,'You are a test assistant.','Say hello in Korean.',{ok:false},{schemaHint:'{"ok":true,"message":"string"}',maxTokens:100});
    return json({binding:!!env.AI,configured_model:env.AI_MODEL||null,result:r});
  }
  if(url.pathname==='/api/jobs/process' && method==='POST') return json({results:await processJobs(env)});
  if(url.pathname==='/api/schedule' && method==='POST'){ const scheduled=await scheduleAll(env,{process:false}); const fast=env.COMPUTE_EXECUTOR==='hybrid'?await processFastLane(env,{rounds:3}):await processJobs(env); const recovery=env.COMPUTE_EXECUTOR==='hybrid'?await recoverHybridStall(env,{reason:'api_schedule'}):null; return json({scheduled,fast,recovery}); }

  if(url.pathname==='/api/studies' && method==='POST'){
    const b=await bodyJson(request), id=uid('study'); await run(env.DB,`INSERT INTO study_groups(id,name,created_at) VALUES(?,?,?)`,[id,b.name||'DCV Study',nowIso()]); return json({id},201);
  }
  if(parts[0]==='api'&&parts[1]==='studies'&&parts[2]&&parts[3]==='cases'&&method==='POST'){
    const b=await bodyJson(request); await run(env.DB,`INSERT OR REPLACE INTO study_cases(study_id,project_id,case_role) VALUES(?,?,?)`,[parts[2],b.project_id,b.case_role||'replication']); return json({ok:true});
  }
  if(parts[0]==='api'&&parts[1]==='studies'&&parts[2]&&parts[3]==='compare'&&method==='POST'){
    await enqueue(env,null,'compare_study',{study_id:parts[2]},90); return json({status:'queued'});
  }

  return json({error:'not_found'},404);
}

export default {
  async fetch(request,env,ctx){
    const url=new URL(request.url);
    if(url.pathname.startsWith('/api/')) return api(request,env,ctx);
    return env.ASSETS.fetch(request);
  },
  async scheduled(controller,env,ctx){ ctx.waitUntil((async()=>{
    const report=(stage,error)=>console.error(JSON.stringify({stage,code:error?.code||'scheduled_error',name:error?.name||'Error'}));
    // Independent lanes: a scheduler failure must not suppress the GitHub wake-up, and LAB/network
    // exceptions cannot prevent the next research queue heartbeat.
    const lanes=await Promise.allSettled([scheduleLab(env),(async()=>{
      try{await scheduleAll(env,{process:false});}catch(e){report('schedule_all',e);}
      try{await processFastLane(env,{rounds:3});}catch(e){report('fast_lane',e);}
      try{await recoverHybridStall(env,{reason:'worker_cron'});}catch(e){report('hybrid_dispatch',e);}
    })()]);
    if(lanes[0].status==='rejected')report('lab_tick',lanes[0].reason);
    if(new Date(controller.scheduledTime||Date.now()).getUTCMinutes()%5===0)await collectOfficialInline(env,{limit:2}).catch(e=>report('official_collection',e));
  })()); },
  async queue(batch,env,ctx){
    for(const message of batch.messages){
      try{ const out=await processJobs(env); if(!out.length&&String(env.COMPUTE_EXECUTOR||'')==='hybrid')await recoverHybridStall(env,{reason:'queue_wake'}); message.ack(); }
      catch(e){ message.retry(); }
    }
  }
};
