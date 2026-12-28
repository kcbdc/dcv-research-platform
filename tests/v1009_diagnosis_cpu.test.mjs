import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import worker from '../src/index.js';
import {analyzeAnswers,humanDiagnosis,startImprovedHumanProtocol,cueSuggestsStop} from '../src/lib/human_improve.js';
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
import {safeJson as parse} from '../src/lib/util.js';
import {readHumanAnalysis as read} from '../src/lib/human_analysis.js';
test('counting inside D1 gives exactly the trial-level result, without shipping answers to the Worker',async()=>{
 const {DB,env,id}=await study('confidence'),rec=new Map(DB.raw.prepare('SELECT o.id,t.recommendation r FROM reviewer_observations o JOIN reviewer_trials t ON t.id=o.trial_id').all().map(x=>[x.id,x.r]));
 const rows=(await read(env,id)).rows.map(r=>{const task=parse(r.context_json,{}).task;return {participant:r.participant_hash,confidence:r.ai_confidence,correct:r.ai_correct===1,accept:r.human_accept===1,cue_agrees:cueSuggestsStop(task)===(rec.get(r.observation_id)===1)};});
 let sent=0;const wrap=s=>({bind:(...b)=>wrap(s.bind(...b)),first:()=>s.first(),run:()=>s.run(),all:async()=>{const r=await s.all();sent+=r.results.length;return r;}}),spy={...env,DB:{...DB,prepare:q=>wrap(DB.prepare(q))}};
 const d=await humanDiagnosis(spy,id);assert.deepEqual(d.answers,analyzeAnswers(rows));assert.ok(d.answers.trials>900);assert.ok(sent<d.answers.trials/2,'rows sent '+sent);
});
test('the light path keeps the stored G4 result and does not guess a cause',async()=>{
 const {env,id}=await study('confidence'),a=await humanDiagnosis(env,id),q=await humanDiagnosis(env,id,{resamples:0});
 assert.deepEqual(q.criterion,a.criterion);assert.equal(q.performance_status,'FAIL');assert.equal(q.cause,'NOT_ESTIMATED');assert.equal(q.answers.effects.cue_effect.estimate,a.answers.effects.cue_effect.estimate);assert.equal(q.answers.effects.cue_effect.lo,null);assert.equal(q.improvement.available,true);
 const r=await startImprovedHumanProtocol(env,id,{confirm:'NEW_HUMAN_CYCLE'});assert.equal(r.registration.previous_result.lo,a.criterion.lo);assert.equal(r.registration.previous_result.effects.cue,a.answers.effects.cue_effect.estimate);
});
