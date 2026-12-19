import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import {fitReviewerModel} from '../src/lib/reviewer.js';
import {humanProtocolHash,__test as ht,humanProtocolSettings} from '../src/lib/human_trials.js';
import {readHumanAnalysis} from '../src/lib/human_analysis.js';
import {buildReviewerGlmmPackage} from '../src/lib/glmm_export.js';
import {buildThesisData} from '../src/lib/thesis.js';
import {finishResearchOutcome} from '../src/lib/research_outcome.js';
import {generateReport} from '../src/lib/report.js';
import {approveProject} from '../src/lib/approve.js';
import {enqueueRecompute} from '../src/lib/recompute.js';
const now=()=>new Date().toISOString();
async function fixture(){
 const DB=makeDb(),id=await seedProject(DB,{candidates:1,reviewer:0,episodes:0}),env={DB};
 DB.raw.exec("DELETE FROM approvals; DELETE FROM validations; UPDATE projects SET research_cycle=24,evidence_revision=4025,human_pool_prior_cycles=1,status='running',current_stage='validate'; UPDATE design_candidates SET research_cycle=24,status='confirmed_feasible',evidence_status='FEASIBLE';");
 const h=await humanProtocolHash(env,id),ts=now();
 for(let i=0;i<34;i++){
   const c=i===0?24:7,ph='participant-'+i;
   DB.raw.prepare('INSERT INTO reviewer_sessions(id,project_id,participant_hash,protocol_version,research_cycle,evidence_revision,started_at,updated_at,subject_hash) VALUES(?,?,?,?,?,?,?,?,?)').run('s'+i,id,ph,'main_v2',c,4025,ts,ts,'subject-'+i);
   for(let j=0;j<33;j++){
     const tr='trial-'+i+'-'+j,phase=j<30?'main':'attention',correct=j%5<3?1:0;
     DB.raw.prepare("INSERT INTO reviewer_trials(id,project_id,participant_hash,confidence,ai_correct,recommendation,task_json,status,created_at,research_cycle,evidence_revision,protocol_version,trial_phase,ordinal,attention_check,protocol_hash) VALUES(?,?,?,?,?,?,?,'done',?,?,?,?,?,?,?,?)").run(tr,id,ph,.75,correct,1,'{}',ts,c,4025,'main_v2',phase,j+1,Number(j>=30),h);
     if(j<30)DB.raw.prepare('INSERT INTO reviewer_observations(id,project_id,participant_hash,ai_confidence,ai_correct,human_accept,response_ms,context_json,created_at,trial_id) VALUES(?,?,?,?,?,?,?,?,?,?)').run('o-'+tr,id,ph,.75,correct,correct?0:1,1500,'{}',ts,tr);
   }
 }
 DB.raw.prepare("INSERT INTO reviewer_quality_flags(id,project_id,participant_hash,protocol_version,research_cycle,evidence_revision,flag_code,severity,detail_json,created_at) VALUES('flag',?,'participant-33','main_v2',7,4025,'STRAIGHTLINE_10','EXCLUDE','{}',?)").run(id,ts);
 return {DB,id,env};
}
test('33 pooled participants with inverse discrimination are fitted, frozen and never deployment eligible',async()=>{
 const {DB,id,env}=await fixture(),r=await fitReviewerModel(env,id);
 assert.equal(r.status,'CONFIRM');assert.equal(r.model.performance_status,'FAIL');assert.equal(r.model.deployment_eligible,false);assert.equal(r.model.n,990);assert.equal(r.model.participants,33);
 assert.equal(r.model.sensitivity.inclusive_participants,34);
 const snap=await readHumanAnalysis(env,id);assert.equal(snap.rows.length,990);assert.equal(snap.id,r.model.analysis_snapshot_id);
 const g=await buildReviewerGlmmPackage(env,id);assert.equal(g.metadata.n,990);assert.equal(g.metadata.participants,33);
 const t=await buildThesisData(env,id);assert.equal(t.reviewer.n,990);assert.equal(t.reviewer.participants,33);
 assert.equal(t.reviewer.analysis_snapshot_id,g.metadata.analysis_snapshot_id);
 await fitReviewerModel(env,id);assert.equal(DB.raw.prepare('SELECT COUNT(*) n FROM reviewer_models').get().n,1);
 assert.equal((await enqueueRecompute(env,id)).queued,1);assert.equal((await enqueueRecompute(env,id)).queued,0);
 DB.raw.prepare("INSERT INTO validations(id,project_id,candidate_id,validation_type,status,result_json,created_at,evidence_revision) VALUES('v',?,'cand_0','human_recompute','CONFIRM','{}',?,4025)").run(id,now());
 assert.equal((await approveProject(env,id)).decision,'HOLD');
 const o=await finishResearchOutcome(env,id,24,4025);assert.equal(o.deployment_eligibility,'NOT_ESTABLISHED');
 const before=DB.raw.prepare('SELECT status,current_stage FROM projects').get();
 const rep=await generateReport(env,id);assert.equal(rep.draft,false);assert.equal(rep.research_report_kind,'FINAL_RESEARCH');assert.match(rep.markdown,/인간 판별력 최소 효과를 입증하지 못했습니다/);
 assert.deepEqual(DB.raw.prepare('SELECT status,current_stage FROM projects').get(),before);
});
test('legacy task schedule unchanged and calibration/explanation design opt-in',()=>{
 const legacy=ht.mainSchedule('p'),s=humanProtocolSettings({content:{validation:{human_experiment_mode:'calibration_explanation_v1',human_confidence_condition:'calibrated',human_explanation_level:'enhanced'}}});
 assert.equal(legacy.filter(x=>x.ai_correct).length,18);
 const calibrated=ht.mainSchedule('p',s);assert.deepEqual([.55,.75,.92].map(c=>calibrated.filter(x=>x.confidence===c&&x.ai_correct).length),[6,8,9]);
 assert.match(ht.makeTask('p','main',1,s).task.evidence_note,/지급정지 필요성/);
});
