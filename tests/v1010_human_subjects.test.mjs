import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import worker from '../src/index.js';
import {defineProject} from '../src/lib/define.js';
import {humanPoolStatus} from '../src/lib/human_pool.js';
import {setHumanFreeze} from '../src/lib/evidence.js';

async function setup(){const DB=makeDb(),id=await seedProject(DB,{candidates:2,reviewer:0,episodes:4}),env={DB,ADMIN_TOKEN:'t'};await defineProject(env,id);DB.raw.exec('DELETE FROM jobs;DELETE FROM reviewer_sessions;DELETE FROM reviewer_invites;DELETE FROM reviewer_trials;UPDATE projects SET human_pool_prior_cycles=1');return {DB,id,env};}
const req=async(s,path,body,h={authorization:'Bearer t'},ua='a')=>{const r=await worker.fetch(new Request('https://t'+path,{method:body?'POST':'GET',headers:{...h,'user-agent':ua},...(body?{body:JSON.stringify(body)}:{})}),s.env,{waitUntil(){}});return {status:r.status,j:await r.json()};};
const invite=(s,b)=>req(s,`/api/projects/${s.id}/human-invites`,b),subjects=s=>req(s,`/api/projects/${s.id}/human-subjects`),separate=(s,b)=>req(s,`/api/projects/${s.id}/human-subjects`,b);
// Full participant flow through the public API.
async function participate(s,token,ua){
 const l=(await req(s,'/api/human-login',{invite_token:token},{},ua)).j,ph=l.participant_hash,q=(await req(s,`/api/projects/${s.id}/reviewer-quiz`,{participant_hash:ph,answers:[true,false,true,false,true],invite_token:token},{},ua)).j;assert.equal(q.status,'PASS');
 for(let i=0;i<43;i++){const h={'x-human-session':q.session_token},t=(await req(s,`/api/projects/${s.id}/reviewer-trials`,{participant_hash:ph},h,ua)).j;assert.ok(t.trial_id,JSON.stringify(t));
  s.DB.raw.prepare('UPDATE reviewer_trials SET created_at=? WHERE id=?').run(new Date(Date.now()-4000).toISOString(),t.trial_id);
  const r=await req(s,`/api/projects/${s.id}/reviewer-observations`,{participant_hash:ph,trial_id:t.trial_id,human_accept:!t.attention_check&&i%2===0,response_ms:4000},h,ua);assert.equal(r.status,201,JSON.stringify(r.j));}
 return ph;
}
test('three people sharing P001 count as one; separating them counts three, keeps answers, and is audited',async()=>{
 const s=await setup(),t=[];for(let i=0;i<3;i++)t.push((await invite(s,{subject_key:'P001',label:'본실험 참가자',reissue:true})).j.invite_token);
 for(let i=0;i<3;i++)await participate(s,t[i],'phone'+i);
 await setHumanFreeze(s.env,s.id,{enabled:true,reason:'x'});
 let pool=await humanPoolStatus(s.env,s.id);assert.equal(pool.poolable_total,1);assert.equal(pool.deduped_same_subject,2);
 const d=(await subjects(s)).j;assert.equal(d.eligible_sessions,3);assert.equal(d.distinct_people,1);assert.equal(d.next_key,'P002');assert.deepEqual(d.shared[0].members.map(m=>m.environment),[1,2,3]);assert.ok(!/accept|correct|discrimin|subject_hash|participant_hash/.test(JSON.stringify(d)),'blind to answers');
 const answers=()=>JSON.stringify(s.DB.raw.prepare('SELECT * FROM reviewer_observations').all())+JSON.stringify(s.DB.raw.prepare('SELECT * FROM reviewer_trials').all()),before=answers(),[a,b,c]=d.shared[0].members;
 assert.equal((await separate(s,{invite_id:b.invite_id,reason:'r'})).status,400);assert.equal((await separate(s,{invite_id:b.invite_id,confirm:'DIFFERENT_PERSON'})).j.error,'reason_required');assert.equal((await separate(s,{invite_id:a.invite_id,confirm:'DIFFERENT_PERSON',reason:'r'})).status,409);
 assert.equal((await separate(s,{invite_id:b.invite_id,confirm:'DIFFERENT_PERSON',reason:'명단 확인'})).j.subject_key,'P002');assert.equal((await separate(s,{invite_id:c.invite_id,confirm:'DIFFERENT_PERSON',reason:'명단 확인'})).j.subject_key,'P003');
 pool=await humanPoolStatus(s.env,s.id);assert.equal(pool.poolable_total,3);assert.equal(pool.deduped_same_subject,0);assert.equal(answers(),before);assert.equal((await subjects(s)).j.shared.length,0);
 assert.equal((await separate(s,{invite_id:c.invite_id,confirm:'DIFFERENT_PERSON',reason:'r'})).status,409);
 const log=s.DB.raw.prepare("SELECT detail_json d FROM audit_log WHERE action='human.subject.separated'").all().map(x=>JSON.parse(x.d));assert.equal(log.length,2);assert.equal(log[0].reason,'명단 확인');assert.notEqual(log[0].previous_subject_hash,log[0].new_subject_hash);
});
test('a used number is refused unless reissued on purpose, and bulk codes continue the sequence',async()=>{
 const s=await setup();assert.equal((await invite(s,{subject_key:'P001'})).status,201);const again=await invite(s,{subject_key:' P001 '});assert.equal(again.status,409);assert.equal(again.j.error,'subject_key_in_use');assert.equal((await invite(s,{subject_key:'P001',reissue:true})).status,201);
 assert.equal((await subjects(s)).j.next_key,'P002');assert.equal((await invite(s,{count:3})).j.count,3);assert.equal((await subjects(s)).j.next_key,'P005');assert.equal((await invite(s,{count:3})).j.count,3);
 assert.equal(s.DB.raw.prepare('SELECT COUNT(DISTINCT subject_hash) n FROM reviewer_invites').get().n,7);
 assert.equal((await req(s,`/api/projects/${s.id}/human-subjects`,null,{})).status,401);
});
