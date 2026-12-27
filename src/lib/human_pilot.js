// Small usability pilot of the improved human task, run before opening an irreversible research cycle.
// Stored in its own tables and never registered as evidence.
import {all,one,run} from './db.js';
import {safeJson,sha256Hex,stableStringify,uid,nowIso} from './util.js';
import {latestDefinition} from './define.js';
import {humanProtocolSettings,makeHumanTask,postPracticePlan} from './human_trials.js';
import {analyzeAnswers,cueSuggestsStop,IMPROVED_MODE} from './human_improve.js';

export const PILOT_MIN=5,PILOT_MAX=12;
// Chosen from the power simulation before any pilot answer exists: 40% cue-based judgement gives about 95% power with 40
// participants, 30% about 48%. The acceptance difference between agreeing and conflicting cues estimates that share.
export const PILOT_GO=.40,PILOT_REVISE=.30;
const MEANING={stop:'stop',allow:'allow',unsure:'unsure'},BASIS=['risk_cue','anomaly','confidence','recommendation','habit'];

async function improvedSettings(env,projectId){
 const v=(await latestDefinition(env,projectId))?.content?.validation||{};
 return humanProtocolSettings({content:{validation:{...v,human_experiment_mode:IMPROVED_MODE,human_confidence_condition:'calibrated',human_explanation_level:'enhanced'}}});
}
export async function issuePilot(env,projectId,{label}={}){
 const name=String(label||'').trim().slice(0,40);if(!name)throw Error('pilot_label_required');
 if(!await one(env.DB,'SELECT 1 x FROM projects WHERE id=?',[projectId]))throw Error('project_not_found');
 const settings=await improvedSettings(env,projectId),hash=await sha256Hex(stableStringify(settings)),token=`pilot_${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g,'');
 const n=await one(env.DB,'SELECT COUNT(*) n,SUM(label=?) same FROM human_pilots WHERE project_id=? AND task_hash=?',[name,projectId,hash]);
 if(Number(n?.same||0))throw Error('pilot_label_exists');if(Number(n?.n||0)>=PILOT_MAX)throw Error('pilot_limit_reached');
 const r=await run(env.DB,'INSERT OR IGNORE INTO human_pilots(id,project_id,label,token_hash,task_hash,settings_json,created_at) VALUES(?,?,?,?,?,?,?)',[uid('pilot'),projectId,name,await sha256Hex(token),hash,JSON.stringify(settings),nowIso()]);
 if(!Number(r.meta?.changes||0))throw Error('pilot_label_exists');
 return {label:name,token};
}
async function session(env,token){
 const row=/^pilot_[0-9a-f]{64}$/.test(String(token||''))?await one(env.DB,'SELECT * FROM human_pilots WHERE token_hash=?',[await sha256Hex(token)]):null;
 if(!row)throw Error('invalid_pilot_link');return {...row,settings:safeJson(row.settings_json,{})};
}
function planOf(p){return [...Array.from({length:p.settings.practice_n},(_,i)=>({phase:'practice',ordinal:i+1})),...postPracticePlan(p.id,p.settings).map(x=>({phase:x.phase,ordinal:x.phase==='main'?x.mainOrdinal:x.attentionOrdinal}))];}
// Returns the current question. Refreshing the page shows the same question and keeps its first display time.
export async function nextPilotTask(env,token){
 const p=await session(env,token),plan=planOf(p),n=Number((await one(env.DB,'SELECT COUNT(*) n FROM human_pilot_answers WHERE pilot_id=? AND answered_at IS NOT NULL',[p.id]))?.n||0);
 if(p.status==='done')return {status:'done'};
 if(n>=plan.length)return {status:'feedback'};
 const {phase,ordinal}=plan[n],t=makeHumanTask(p.id,phase,ordinal,p.settings);
 await run(env.DB,'INSERT OR IGNORE INTO human_pilot_answers(pilot_id,position,phase,confidence,ai_correct,recommendation,cue_stop,expected_accept,shown_at) VALUES(?,?,?,?,?,?,?,?,?)',[p.id,n+1,phase,t.confidence,t.ai_correct,t.recommendation,cueSuggestsStop(t.task)?1:0,t.expected_accept,nowIso()]);
 if(p.status==='issued')await run(env.DB,"UPDATE human_pilots SET status='started',started_at=? WHERE id=? AND status='issued'",[nowIso(),p.id]);
 return {status:'task',position:n+1,total:plan.length,phase,ordinal,caps:{practice:p.settings.practice_n,main:p.settings.main_n,attention:p.settings.attention_n},confidence:t.confidence,recommendation:!!t.recommendation,task:t.task};
}
export async function answerPilotTask(env,token,{position,human_accept}={}){
 const p=await session(env,token);if(typeof human_accept!=='boolean'||!Number.isInteger(position))throw Error('invalid_response');
 const row=await one(env.DB,'SELECT * FROM human_pilot_answers WHERE pilot_id=? AND position=?',[p.id,position]);if(!row)throw Error('invalid_response');
 const now=nowIso(),ms=Math.max(0,Date.parse(now)-Date.parse(row.shown_at));
 const r=await run(env.DB,'UPDATE human_pilot_answers SET human_accept=?,response_ms=?,answered_at=? WHERE pilot_id=? AND position=? AND answered_at IS NULL',[human_accept?1:0,ms,now,p.id,position]);
 if(!Number(r.meta?.changes||0))throw Error('already_answered');
 return {saved:true,practice_feedback:row.phase==='practice'?{ai_correct:Number(row.ai_correct)===1}:null};
}
export async function finishPilot(env,token,b={}){
 const p=await session(env,token);if((await nextPilotTask(env,token)).status!=='feedback')throw Error(p.status==='done'?'already_finished':'pilot_not_finished');
 const meaning=MEANING[b.high_risk_means];if(!meaning)throw Error('invalid_response');
 const feedback={high_risk_means:meaning,basis:BASIS.filter(x=>Array.isArray(b.basis)&&b.basis.includes(x)),comment:String(b.comment||'').trim().slice(0,500)};
 const r=await run(env.DB,"UPDATE human_pilots SET status='done',feedback_json=?,completed_at=? WHERE id=? AND status<>'done'",[JSON.stringify(feedback),nowIso(),p.id]);
 if(!Number(r.meta?.changes||0))throw Error('already_finished');return {status:'done'};
}
// Same exclusion rules as the main experiment.
function carelessReasons(rows,s){
 const main=rows.filter(r=>r.phase==='main'),out=[],last=main.slice(-10);
 if(rows.filter(r=>r.phase==='attention'&&Number(r.expected_accept)!==Number(r.human_accept)).length>s.attention_fail_max)out.push('ATTENTION');
 if(main.length&&main.filter(r=>r.response_ms<s.fast_ms).length/main.length>s.max_fast_share)out.push('TOO_FAST');
 if(last.length===10&&new Set(last.map(r=>Number(r.human_accept))).size===1)out.push('SAME_ANSWER');
 return out;
}
export function pilotDecision({completed,usable,cue_share}){
 if(completed<PILOT_MIN)return 'COLLECTING';
 if(completed-usable>completed/3)return 'ENGAGEMENT';
 if(cue_share==null)return 'COLLECTING';
 return cue_share>=PILOT_GO?'GO':cue_share<PILOT_REVISE?'REVISE':'UNCERTAIN';
}
export async function pilotStatus(env,projectId){
 const settings=await improvedSettings(env,projectId),hash=await sha256Hex(stableStringify(settings));
 const pilots=await all(env.DB,'SELECT id,label,status,feedback_json,created_at,completed_at FROM human_pilots WHERE project_id=? AND task_hash=? ORDER BY created_at',[projectId,hash]);
 const answers=pilots.length?await all(env.DB,'SELECT a.* FROM human_pilot_answers a JOIN human_pilots p ON p.id=a.pilot_id WHERE p.project_id=? AND p.task_hash=? AND a.answered_at IS NOT NULL ORDER BY a.pilot_id,a.position',[projectId,hash]):[];
 const usable=[],participants=pilots.map(p=>{
  const rows=answers.filter(r=>r.pilot_id===p.id),main=rows.filter(r=>r.phase==='main'&&r.response_ms>=settings.fast_ms&&r.response_ms<=settings.slow_ms).map(r=>({participant:p.id,confidence:Number(r.confidence),correct:Number(r.ai_correct)===1,accept:Number(r.human_accept)===1,cue_agrees:Number(r.cue_stop)===Number(r.recommendation)}));
  const done=p.status==='done',flags=done?carelessReasons(rows,settings):[];if(done&&!flags.length)usable.push(...main);
  return {label:p.label,status:p.status,answered:rows.length,flags,cue_share:done?analyzeAnswers(main,0).effects.cue_effect.estimate:null,feedback:safeJson(p.feedback_json,null)};
 });
 const completed=participants.filter(p=>p.status==='done'),good=completed.filter(p=>!p.flags.length),a=analyzeAnswers(usable),cue=a.effects.cue_effect;
 return {participants,total_questions:settings.practice_n+settings.main_n+settings.attention_n,completed:completed.length,usable:good.length,minimum:PILOT_MIN,maximum:PILOT_MAX,cue_share:cue,discrimination:a.effects.discrimination,understood_cue:completed.filter(p=>p.feedback?.high_risk_means==='stop').length,
  rule:{go:PILOT_GO,revise:PILOT_REVISE},decision:pilotDecision({completed:completed.length,usable:good.length,cue_share:cue.estimate}),scope:'Task usability check only. Not evidence, not pooled, and not a preview of the G4 result.'};
}
