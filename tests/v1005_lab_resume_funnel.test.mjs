import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import {createLabCampaign} from '../src/lib/lab.js';
import {startAutonomy,processAutonomyTick,autonomyApi} from '../src/lib/lab_autonomy.js';
import {readLabSnapshot,compactSnapshotRuns,SNAPSHOT_TARGET_BYTES} from '../src/lib/lab_evidence.js';
import {buildThesisData} from '../src/lib/thesis.js';
import {githubRunnerStatus} from '../src/lib/github_dispatch.js';

const now=()=>new Date().toISOString(),past=ms=>new Date(Date.now()-ms).toISOString();
async function fixture(settings={}){
 const DB=makeDb(),pid=await seedProject(DB,{candidates:4,reviewer:0,episodes:6}),env={DB,AI:{run:async()=>({response:'{}'})}};
 await createLabCampaign(env,pid,{deadline_at:new Date(Date.now()+864e5*20).toISOString()});const c=DB.raw.prepare('SELECT * FROM lab_campaigns').get();
 const r=await startAutonomy(env,c,{allow_interim:true,fetch_literature:false,...settings});
 const row=()=>DB.raw.prepare('SELECT * FROM lab_auto_runs WHERE id=?').get(r.id);
 const due=()=>DB.raw.prepare('UPDATE lab_auto_runs SET next_run_at=? WHERE id=?').run(past(1000),r.id);
 return {DB,pid,env,c,row,due,id:r.id};
}
// 240 complete run records the size produced by a fully validated project (about 6.5 KB each).
function addLargeRuns(DB,pid,n=240){
 const cands=DB.raw.prepare('SELECT id FROM design_candidates').all().map(x=>x.id),ins=DB.raw.prepare("INSERT INTO simulation_runs(id,project_id,candidate_id,phase,seed,n,loss_mean,loss_exceed_rate,fp_rate,fn_rate,review_burden,recovery_time,result_json,created_at,evidence_revision) VALUES(?,?,?,'stress',?,10,.1,.1,.1,.1,.1,.1,?,?,(SELECT evidence_revision FROM projects WHERE id=?))");
 for(let i=0;i<n;i++)ins.run('big'+i,pid,cands[i%cands.length],i,JSON.stringify({classification:'FEASIBLE',metrics:{loss:.1},raw:{episodes:10,decisions:200,detail:'x'.repeat(3000)},ci:{pad:'y'.repeat(3300)}}),now(),pid);
}
test('a fully validated project no longer stops the lab with evidence_snapshot_too_large',async()=>{
 const f=await fixture();addLargeRuns(f.DB,f.pid);
 const s=await readLabSnapshot(f.env,f.c,{force:true}),size=Buffer.byteLength(JSON.stringify(s));
 assert.ok(size<SNAPSHOT_TARGET_BYTES*1.05,String(size));assert.equal(s.runs.length,240);assert.equal(s.compaction.rows_read,240);assert.equal(s.sampled.runs,true);
 assert.equal(s.runs[0].result.raw.decisions,200);assert.equal(s.runs[0].result.raw.detail,undefined);assert.equal(s.diagnostics.raw_run_checks,240);
 assert.equal((await readLabSnapshot(f.env,f.c,{force:true})).data_digest,s.data_digest,'reduction is deterministic');
 await processAutonomyTick(f.env);assert.equal(f.row().status,'RUNNING',f.row().last_error||'');
 assert.ok(Buffer.byteLength(f.row().snapshot_json)<1.9e6);
});
test('small snapshots are untouched and extreme ones keep the newest runs',()=>{
 const small={runs:[{result:{a:1}}],sampled:{}};assert.equal(compactSnapshotRuns(small),small);
 const big=compactSnapshotRuns({runs:Array.from({length:240},(_,i)=>({i,result:{constraints:'z'.repeat(20000)}})),sampled:{}});assert.ok(big.runs.length>=30&&big.runs.length<240);assert.equal(big.runs[0].i,0);
});
test('a run paused by an internal error resumes; user pauses and integrity failures do not',async()=>{
 const f=await fixture();const pause=(err,at,event=true)=>{f.DB.raw.prepare("UPDATE lab_auto_runs SET status='PAUSED',last_error=?,updated_at=?,next_run_at=? WHERE id=?").run(err,at,at,f.id);if(event)f.DB.raw.prepare("INSERT INTO lab_auto_events(id,run_id,kind,detail_json,created_at) VALUES(?,?,'RUN_ERROR','{}',?)").run('e'+Math.random(),f.id,at);};
 // exactly the production state: error on 22 December, untouched since
 pause('evidence_snapshot_too_large: narrow the project or export offline',past(4*864e5));await processAutonomyTick(f.env);assert.equal(f.row().status,'RUNNING');
 pause('x',past(60000));await processAutonomyTick(f.env);assert.equal(f.row().status,'PAUSED','cooldown');
 pause('frozen_snapshot_integrity_failure',past(3600e3));await processAutonomyTick(f.env);assert.equal(f.row().status,'PAUSED');
 for(let i=0;i<6;i++)pause('boom',past(3600e3));await processAutonomyTick(f.env);assert.equal(f.row().status,'PAUSED','daily limit');
 f.DB.raw.prepare('DELETE FROM lab_auto_events').run();pause('boom',past(7200e3));f.DB.raw.prepare('UPDATE lab_auto_runs SET updated_at=?').run(past(3600e3));await processAutonomyTick(f.env);assert.equal(f.row().status,'PAUSED','paused later by the user');
 const post=a=>autonomyApi(new Request('https://t',{method:'POST',body:JSON.stringify({action:a})}),f.env,f.c,'autonomous');
 assert.equal((await post('resume')).status,200);assert.equal((await post('pause')).status,200);assert.equal(f.row().last_error,'USER_PAUSED');
 f.DB.raw.prepare('UPDATE lab_auto_runs SET updated_at=?').run(past(864e5));await processAutonomyTick(f.env);assert.equal(f.row().status,'PAUSED');
});
test('daily AI quota waits for the reset without failing the task or spending the budget',async()=>{
 const f=await fixture();f.env.AI.run=async()=>{throw Error('4006: you have used up your daily free allocation of 10,000 neurons');};
 for(let i=0;i<12;i++){f.due();await processAutonomyTick(f.env);if(/QUOTA/.test(f.row().last_error||''))break;}
 assert.equal(f.row().status,'RUNNING');assert.match(f.row().last_error,/^AI_DAILY_QUOTA/);assert.equal(f.row().call_count,0);assert.match(f.row().next_run_at,/T00:07:00/);
 assert.equal(f.DB.raw.prepare("SELECT COUNT(*) n FROM lab_auto_tasks WHERE status='FAILED'").get().n,0);
});
test('waiting for evidence names what is missing',async()=>{
 const f=await fixture({allow_interim:false});await processAutonomyTick(f.env);assert.equal(f.row().status,'WAIT_EVIDENCE');assert.match(f.row().last_error,/^WAITING_FOR: .*BOUNDARY_NOT_REGISTERED/);
});
test('Synthetic funnel counts candidates rejected in exploration as eliminated, not pending',async()=>{
 const DB=makeDb(),id=await seedProject(DB,{candidates:6,reviewer:0,episodes:6}),ids=DB.raw.prepare('SELECT id FROM design_candidates ORDER BY id').all().map(x=>x.id);
 DB.raw.prepare('DELETE FROM simulation_runs').run();const set=(i,s,e)=>DB.raw.prepare('UPDATE design_candidates SET status=?,evidence_status=? WHERE id=?').run(s,e,ids[i]);
 for(let i=0;i<3;i++){set(i,'confirmed_feasible','FEASIBLE');DB.raw.prepare("INSERT INTO simulation_runs(id,project_id,candidate_id,phase,seed,n,loss_mean,loss_exceed_rate,fp_rate,fn_rate,review_burden,recovery_time,result_json,created_at,evidence_revision) VALUES(?,?,?,'confirmation',1,10,.1,.1,.1,.1,.1,.1,?,?,0)").run('c'+i,id,ids[i],JSON.stringify({classification:'FEASIBLE'}),now());}
 set(3,'infeasible','INFEASIBLE');set(4,'infeasible','INFEASIBLE');set(5,'boundary_hold','UNRESOLVED');
 const st=(await buildThesisData({DB},id)).survival_funnel.stages.find(x=>x.key==='synthetic');
 assert.deepEqual([st.survivors,st.eliminated,st.pending],[3,2,1]);
});
test('runner target is visible and follows the deploying repository',async()=>{
 const s=await githubRunnerStatus({DB:makeDb(),COMPUTE_EXECUTOR:'hybrid',GITHUB_OWNER:'o',GITHUB_REPO:'r',GITHUB_ACTIONS_TOKEN:'secret-value'});assert.match(s.target,/^o\/r · /);assert.ok(!JSON.stringify(s).includes('secret-value'));
 const y=fs.readFileSync(new URL('../.github/workflows/deploy.yml',import.meta.url),'utf8');assert.match(y,/GITHUB_OWNER:\$GITHUB_REPOSITORY_OWNER/);assert.match(y,/GITHUB_REPO:\$\{GITHUB_REPOSITORY#\*\/\}/);
});
