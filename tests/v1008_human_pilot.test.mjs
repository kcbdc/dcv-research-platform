import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import worker from '../src/index.js';
import {defineProject} from '../src/lib/define.js';
import {pilotDecision,pilotStatus} from '../src/lib/human_pilot.js';
import {startImprovedHumanProtocol,cueSuggestsStop} from '../src/lib/human_improve.js';
import {routeAccessClass} from '../src/lib/auth.js';

// Fixed ids: question schedules derive from them, and about 1% of genuine cue users trip the last-10-identical rule by chance.
let seq=0;const uuid=crypto.randomUUID;test.beforeEach(()=>{seq=0;crypto.randomUUID=()=>`00000000-0000-4000-8000-${(++seq).toString(16).padStart(12,'0')}`;});test.after(()=>{crypto.randomUUID=uuid;});
async function setup(){const DB=makeDb(),id=await seedProject(DB,{candidates:2,reviewer:3,episodes:4}),env={DB,ADMIN_TOKEN:'t'};await defineProject(env,id);DB.raw.exec('DELETE FROM jobs');return {DB,id,env};}
const req=async(env,path,{method='POST',body={},h={}}={})=>{const r=await worker.fetch(new Request('https://t'+path,{method,headers:h,...(method==='GET'?{}:{body:JSON.stringify(body)})}),env,{waitUntil(){}});return {status:r.status,j:await r.json()};};
const admin={authorization:'Bearer t'};
const issue=(env,id,label)=>req(env,`/api/projects/${id}/human-pilot`,{h:admin,body:{label}});
async function play({env,DB},token,choose,{ms=4000}={}){
 const h={'x-pilot-token':token};let n=0,t;
 for(;;){t=(await req(env,'/api/pilot/next',{h})).j;if(t.status!=='task')break;n++;
  DB.raw.prepare('UPDATE human_pilot_answers SET shown_at=? WHERE answered_at IS NULL').run(new Date(Date.now()-ms).toISOString());
  const r=await req(env,'/api/pilot/answer',{h,body:{position:t.position,human_accept:choose(t)}});assert.equal(r.status,200);assert.equal(!!r.j.practice_feedback,t.phase==='practice');}
 assert.equal(t.status,'feedback');assert.equal(n,43);
 return req(env,'/api/pilot/finish',{h,body:{high_risk_means:'stop',basis:['risk_cue','<x>'],comment:'좋음'}});
}
const byCue=t=>t.phase==='attention'?false:cueSuggestsStop(t.task)===t.recommendation,blind=t=>t.phase==='attention'?false:t.position%3!==0;
const snapshot=DB=>JSON.stringify(['projects','reviewer_trials','reviewer_observations','reviewer_sessions','reviewer_invites','reviewer_models','evidence_events','validations','jobs','project_config'].map(t=>DB.raw.prepare(`SELECT * FROM ${t}`).all()));

test('a pilot runs end to end without touching any study data',async()=>{
 const s=await setup(),before=snapshot(s.DB);
 for(let i=0;i<5;i++){const p=await issue(s.env,s.id,'예비-'+i);assert.equal(p.status,201);assert.equal((await play(s,p.j.token,byCue)).j.status,'done');}
 const d=(await req(s.env,`/api/projects/${s.id}/human-pilot`,{method:'GET',h:admin})).j;
 assert.equal(d.decision,'GO');assert.equal(d.usable,5);assert.equal(d.cue_share.estimate,1);assert.equal(d.understood_cue,5);assert.deepEqual(d.participants[0].feedback.basis,['risk_cue']);
 assert.equal(snapshot(s.DB),before);
 assert.ok(!JSON.stringify(s.DB.raw.prepare('SELECT * FROM human_pilots').all()).includes('pilot_"'),'no token stored');
});
test('participants who ignore the cues lead to REVISE, careless ones to ENGAGEMENT',async()=>{
 const a=await setup();for(let i=0;i<5;i++)await play(a,(await issue(a.env,a.id,'a'+i)).j.token,blind);assert.equal((await pilotStatus(a.env,a.id)).decision,'REVISE');
 const b=await setup();for(let i=0;i<5;i++)await play(b,(await issue(b.env,b.id,'b'+i)).j.token,i<2?()=>true:byCue);const d=await pilotStatus(b.env,b.id);assert.equal(d.decision,'ENGAGEMENT');assert.deepEqual(d.participants[0].flags,['ATTENTION','SAME_ANSWER']);
 assert.deepEqual([[4,4,1],[5,5,.4],[5,5,.35],[5,5,.29],[6,4,.9],[6,3,.9]].map(([completed,usable,cue_share])=>pilotDecision({completed,usable,cue_share})),['COLLECTING','GO','UNCERTAIN','REVISE','GO','ENGAGEMENT']);
});
test('links are private, resumable and single-answer; answers are not revealed',async()=>{
 const s=await setup(),{j:{token}}=await issue(s.env,s.id,'x'),h={'x-pilot-token':token};
 assert.equal((await req(s.env,'/api/pilot/next',{h:{'x-pilot-token':'pilot_'+'0'.repeat(64)}})).status,401);assert.equal((await req(s.env,`/api/projects/${s.id}/human-pilot`,{body:{label:'y'}})).status,401);assert.equal((await issue(s.env,s.id,'x')).status,409);
 const one=(await req(s.env,'/api/pilot/next',{h})).j,again=(await req(s.env,'/api/pilot/next',{h})).j;assert.deepEqual(again,one);assert.ok(!/ai_correct|cue_stop|expected/.test(JSON.stringify(one)));
 assert.equal((await req(s.env,'/api/pilot/answer',{h,body:{position:2,human_accept:true}})).status,400,'cannot skip ahead');
 assert.equal((await req(s.env,'/api/pilot/answer',{h,body:{position:1,human_accept:true}})).status,200);assert.equal((await req(s.env,'/api/pilot/answer',{h,body:{position:1,human_accept:false}})).status,409);
 assert.equal((await req(s.env,'/api/pilot/finish',{h,body:{high_risk_means:'stop'}})).status,400);
 assert.equal(routeAccessClass(['api','pilot','next'],'GET'),'admin');assert.equal(routeAccessClass(['api','pilot','other'],'POST'),'admin');
});
test('the new cycle records the pilot but does not pool it, and a missing table is explained',async()=>{
 const s=await setup();await play(s,(await issue(s.env,s.id,'x')).j.token,byCue);const r=await startImprovedHumanProtocol(s.env,s.id,{confirm:'NEW_HUMAN_CYCLE'});
 assert.equal(r.registration.pilot.completed,1);assert.equal(r.registration.pilot.pooled,false);assert.equal(s.DB.raw.prepare("SELECT COUNT(*) n FROM reviewer_trials WHERE participant_hash LIKE 'pilot%'").get().n,0);
 const t=await setup();t.DB.raw.exec('DROP TABLE human_pilots');assert.equal((await issue(t.env,t.id,'x')).j.error,'pilot_schema_pending');
});
test('phones do not pin the project header, and the participant page loads no admin code',()=>{
 const read=f=>fs.readFileSync(new URL('../public/'+f,import.meta.url),'utf8');assert.match(read('style.css'),/@media\(max-width:991\.98px\)\{#detailPanel \.panel-head\{position:static!important\}\}/);assert.doesNotMatch(read('pilot.html')+read('pilot.js'),/app\.js|admin|localStorage/i);
});
