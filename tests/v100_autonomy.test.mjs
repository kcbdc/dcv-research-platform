import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import {createLabCampaign} from '../src/lib/lab.js';
import {startAutonomy,processAutonomyTick,autonomyApi} from '../src/lib/lab_autonomy.js';
const prose='The available observations distinguish acceptance of correct advice from acceptance of incorrect advice. The analysis must preserve the eligible participant population and avoid treating simulated scenarios as empirical policy outcomes. The uncertainty surrounding the observed pattern warrants careful interpretation, and the proposed manuscript should acknowledge limits on identification and generalizability. A frozen protocol provides the appropriate basis for a conditional comparison, while independent assessment of the underlying model and historical evidence remains necessary before any practical recommendations can be defended. The authors should report unavailable information explicitly and describe the provenance of registered estimates.';
async function fixture(settings={}){
 const DB=makeDb(),pid=await seedProject(DB,{candidates:2,reviewer:0,episodes:6}),env={DB,AI:{run:async(_m,x)=>{const t=JSON.parse(x.messages[1].content),k=t.task;
 return {response:JSON.stringify(k.startsWith('write_')||k.startsWith('revise_')?{markdown:prose}:k==='challenge'?{objections:[{section:'results',reason:'Clarify the conditional interpretation of simulated outcomes.'}]}:k.startsWith('respond')?{responses:t.issues.map(i=>({issue_id:i.issue_id,response:'Clarified model conditional interpretation in the results section.'}))}:k.startsWith('verify')?{decisions:t.issues.map(i=>({issue_id:i.issue_id,decision:k.endsWith('_0')?'SUSTAINED':'CLEARED_AI_ONLY',note:'Reviewer checked the revised conditional interpretation against the recorded evidence.'}))}:{summary:'Review the actual evidence and its limits before any practical recommendation.',blockers:[]})};}}};
 await createLabCampaign(env,pid,{deadline_at:new Date(Date.now()+86400000).toISOString()});const c=DB.raw.prepare('SELECT * FROM lab_campaigns').get();
 const r=await startAutonomy(env,c,{allow_interim:true,fetch_literature:false,...settings});
 return {DB,pid,env,c,r};
}
const row=f=>f.DB.raw.prepare('SELECT * FROM lab_auto_runs WHERE id=?').get(f.r.id);
async function tick(f){f.DB.raw.prepare('UPDATE lab_auto_runs SET next_run_at=? WHERE id=?').run(new Date(0).toISOString(),f.r.id);return processAutonomyTick(f.env);}
test('autonomous DAG runs all ten roles, responds, revises and challenges again; draft output cannot approve policy',async()=>{
 const f=await fixture();assert.equal(f.DB.raw.prepare('SELECT status FROM lab_campaigns').get().status,'paused');
 await assert.rejects(()=>startAutonomy(f.env,f.c,{allow_interim:true}),/UNIQUE/);
 for(let i=0;i<65&&!['WAIT_HUMAN_REVIEW','PAUSED'].includes(row(f).status);i++)await tick(f);
 const r=row(f);assert.equal(r.status,'WAIT_HUMAN_REVIEW',r.last_error||'');
 const tasks=f.DB.raw.prepare('SELECT * FROM lab_auto_tasks WHERE run_id=?').all(r.id);
 assert.equal(new Set(tasks.map(x=>x.role_id)).size,10);assert.equal(tasks.filter(x=>x.status==='FAILED').length,0,JSON.stringify(tasks.filter(x=>x.status==='FAILED')));
 const issue=f.DB.raw.prepare('SELECT * FROM lab_auto_objections').get();assert.equal(issue.status,'CLEARED_AI_ONLY');assert.equal(issue.round,1);assert.notEqual(issue.responded_by,issue.reviewed_by);
 const pkg=f.DB.raw.prepare('SELECT * FROM lab_packages WHERE id=?').get(r.package_id),manifest=JSON.parse(pkg.manifest_json);assert.equal(pkg.status,'DRAFT_REQUIRES_REVIEW');assert.equal(manifest.autonomy.run_id,r.id);assert.equal(f.DB.raw.prepare('SELECT COUNT(*) n FROM lab_documents').get().n,0);
 const bad=await autonomyApi(new Request('https://example.org',{method:'POST',body:JSON.stringify({action:'signoff',document_hash:'wrong'})}),f.env,f.c,'autonomous');assert.equal(bad.status,409);
 const download=await autonomyApi(new Request('https://example.org'),f.env,f.c,'autonomous-download');assert.equal(download.status,200);assert.equal((await download.arrayBuffer()).byteLength,pkg.size_bytes);
});
test('waiting for empirical evidence does not fabricate a completed run; changed revision supersedes',async()=>{
 const f=await fixture({allow_interim:false});await tick(f);assert.equal(row(f).status,'WAIT_EVIDENCE');assert.equal(row(f).snapshot_json,null);
 f.DB.raw.prepare('UPDATE projects SET evidence_revision=evidence_revision+1 WHERE id=?').run(f.pid);await tick(f);assert.equal(row(f).status,'SUPERSEDED');
});
test('call budget and live lease are fail-closed',async()=>{
 const f=await fixture({ai_budget:20});await tick(f);f.DB.raw.prepare('UPDATE lab_auto_runs SET lease_until=?,lease_token=? WHERE id=?').run(new Date(Date.now()+60000).toISOString(),'other',f.r.id);
 assert.equal((await tick(f)).status,'idle');f.DB.raw.prepare('UPDATE lab_auto_runs SET lease_until=NULL,lease_token=NULL,call_count=20 WHERE id=?').run(f.r.id);
 for(let i=0;i<30&&!['WAIT_HUMAN_REVIEW','PAUSED'].includes(row(f).status);i++)await tick(f);
 assert.equal(row(f).call_count,20);assert.ok(f.DB.raw.prepare("SELECT COUNT(*) n FROM lab_auto_tasks WHERE error='AI_BUDGET_EXHAUSTED'").get().n>0);assert.notEqual(row(f).status,'FINALIZED');
});
