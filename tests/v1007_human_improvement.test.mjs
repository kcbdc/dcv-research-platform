import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import worker from '../src/index.js';
import {humanDiagnosis,startImprovedHumanProtocol,cueSuggestsStop} from '../src/lib/human_improve.js';
import {humanProtocolSettings,humanProtocolHash,__test as ht} from '../src/lib/human_trials.js';
import {defineProject} from '../src/lib/define.js';
import {fitReviewerModel} from '../src/lib/reviewer.js';
import {approvalGates,setHumanFreeze} from '../src/lib/evidence.js';
import {selectHumanAnalysis} from '../src/lib/human_analysis.js';
import {setHumanPool} from '../src/lib/human_pool.js';

const NEW=humanProtocolSettings({content:{validation:{human_experiment_mode:'calibration_explanation_v1',human_confidence_condition:'calibrated',human_explanation_level:'enhanced'}}}),OLD=humanProtocolSettings(null);
const follow={.55:.3,.75:.65,.92:.95};
// strategy: 'confidence' follows the displayed number, 'cues' follows the displayed evidence.
async function study(strategy,N=33){
 const DB=makeDb(),env={DB},id=await seedProject(DB,{candidates:2,reviewer:0,episodes:6});DB.raw.exec('DELETE FROM reviewer_models; DELETE FROM reviewer_observations');
 await defineProject(env,id);const hash=await humanProtocolHash(env,id),p=DB.raw.prepare('SELECT * FROM projects').get(),cyc=p.research_cycle,rev=p.evidence_revision;
 const T=DB.raw.prepare("INSERT INTO reviewer_trials(id,project_id,participant_hash,confidence,ai_correct,recommendation,task_json,research_cycle,evidence_revision,created_at,completed_at,status,protocol_version,trial_phase,ordinal,attention_check,expected_accept,protocol_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,'done','main_v2',?,?,?,?,?)"),O=DB.raw.prepare('INSERT INTO reviewer_observations(id,project_id,participant_hash,ai_confidence,ai_correct,human_accept,response_ms,recovered,context_json,created_at,trial_id) VALUES(?,?,?,?,?,?,4000,0,?,?,?)');
 for(let i=0;i<N;i++)for(const [phase,n] of [['main',30],['attention',3]])for(let o=1;o<=n;o++){
  const who='participant_'+i,t=ht.makeTask(who,phase,o,OLD),k=`${i}_${phase}_${o}`,ts=new Date(Date.UTC(2026,11,1)+i*1e6+o*1000).toISOString();
  const y=phase==='attention'?0:strategy==='cues'?((cueSuggestsStop(t.task)?1:0)===t.recommendation?1:0):(((i*7+o*13)%20)/20<follow[t.confidence]?1:0);
  T.run('t'+k,id,who,t.confidence,t.ai_correct,t.recommendation,JSON.stringify(t.task),cyc,rev,ts,ts,phase,o,t.attention_check,t.expected_accept,hash);O.run('o'+k,id,who,t.confidence,t.ai_correct,y,JSON.stringify({task:t.task}),ts,'t'+k);
 }
 await fitReviewerModel(env,id);DB.raw.exec("DELETE FROM jobs");return {DB,env,id};
}
test('diagnosis reproduces the G4 FAIL and attributes it to following an uninformative confidence',async()=>{
 const {env,id,DB}=await study('confidence'),before=DB.raw.prepare('SELECT COUNT(*) n,(SELECT evidence_revision FROM projects) r FROM reviewer_models').get(),d=await humanDiagnosis(env,id);
 assert.equal((await approvalGates(env,id)).gates.find(g=>g.id==='G4').status,'FAIL');
 assert.equal(d.performance_status,'FAIL');assert.ok(d.criterion.hi<.15);assert.equal(d.more_of_the_same_can_pass,false);assert.equal(d.cause,'CONFIDENCE_FOLLOWING');
 assert.deepEqual(d.answers.by_confidence.map(x=>[x.confidence,Math.round(x.ai_accuracy*100)]),[[.55,60],[.75,60],[.92,60]]);assert.equal(d.answers.participants,33);assert.equal(d.sample.current_cycle_completed,33);
 assert.deepEqual(DB.raw.prepare('SELECT COUNT(*) n,(SELECT evidence_revision FROM projects) r FROM reviewer_models').get(),before,'read only');
});
test('participants who use the cues pass the unchanged criterion, near the stated ceiling',async()=>{
 const d=await (async()=>{const s=await study('cues');return humanDiagnosis(s.env,s.id);})();assert.equal(d.performance_status,'PASS');assert.equal(d.cause,'CRITERION_MET');assert.ok(Math.abs(d.criterion.estimate-d.cue_rule_ceiling)<.06);
 const e=await study('cues');await assert.rejects(startImprovedHumanProtocol(e.env,e.id,{confirm:'NEW_HUMAN_CYCLE'}),/criterion_already_met/);
});
test('the improved protocol needs confirmation, respects the freeze, and keeps criterion and old result',async()=>{
 const {DB,env,id}=await study('confidence');await setHumanPool(env,id,{enabled:true});DB.raw.exec('DELETE FROM jobs');
 await fitReviewerModel(env,id);DB.raw.exec('DELETE FROM jobs');const cycle=DB.raw.prepare('SELECT research_cycle c FROM projects').get().c,models=DB.raw.prepare('SELECT COUNT(*) n FROM reviewer_models').get().n,oldHash=await humanProtocolHash(env,id);
 await assert.rejects(startImprovedHumanProtocol(env,id,{}),/explicit_confirmation/);
 await setHumanFreeze(env,id,{enabled:true});await assert.rejects(startImprovedHumanProtocol(env,id,{confirm:'NEW_HUMAN_CYCLE'}),/human_freeze_active/);await setHumanFreeze(env,id,{enabled:false});
 assert.equal(DB.raw.prepare('SELECT research_cycle c FROM projects').get().c,cycle);
 const r=await startImprovedHumanProtocol(env,id,{confirm:'NEW_HUMAN_CYCLE'});assert.equal(r.research_cycle,cycle+1);assert.equal(r.registration.previous_result.status,'FAIL');assert.equal(DB.raw.prepare('SELECT COUNT(*) n FROM reviewer_models').get().n,models);
 await defineProject(env,id);const v=JSON.parse(DB.raw.prepare('SELECT content_json c FROM definitions ORDER BY version DESC LIMIT 1').get().c).validation;
 assert.equal(v.human_min_discrimination_delta??.15,.15);assert.equal(v.min_human_participants,40);assert.notEqual(await humanProtocolHash(env,id),oldHash);
 assert.equal((await selectHumanAnalysis(env,id)).rows.length,0,'earlier answers are never pooled into the new task');
 const d=await humanDiagnosis(env,id);assert.equal(d.improvement.available,false);assert.equal(d.cause,'NO_DATA');assert.equal(d.protocol.confidence_matches_accuracy,true);
 await assert.rejects(startImprovedHumanProtocol(env,id,{confirm:'NEW_HUMAN_CYCLE'}),/already_active/);
});
test('new tasks: confidence equals accuracy in practice and main trials; the baseline task is unchanged',()=>{
 const acc=(S,phase,n)=>{const m={};for(let o=1;o<=n;o++){const t=ht.makeTask('participant_x',phase,o,S);(m[t.confidence]??=[0,0])[0]++;m[t.confidence][1]+=t.ai_correct;}return m;};
 assert.deepEqual(acc(NEW,'main',30),{.55:[10,6],.75:[10,8],.92:[10,9]});assert.deepEqual(acc(NEW,'practice',10),{.55:[4,2],.75:[3,2],.92:[3,3]});
 assert.deepEqual(acc(OLD,'main',30),{.55:[10,6],.75:[10,6],.92:[10,6]});assert.equal(OLD.practice_version,undefined);
 assert.match(ht.makeTask('participant_x','main',1,NEW).task.evidence_note,/지급정지 필요성을 시사/);
});
test('diagnosis and improvement routes require the admin token',async()=>{
 const {env,id}=await study('confidence',3);env.ADMIN_TOKEN='t';const call=(m,p,h={})=>worker.fetch(new Request('https://t/api/projects/'+id+p,{method:m,headers:h,...(m==='POST'?{body:'{}'}:{})}),env,{waitUntil(){}});
 assert.equal((await call('POST','/human-improvement')).status,401);assert.equal((await call('POST','/human-improvement',{authorization:'Bearer t'})).status,400);assert.equal((await call('GET','/human-diagnosis',{authorization:'Bearer t'})).status,200);
});
