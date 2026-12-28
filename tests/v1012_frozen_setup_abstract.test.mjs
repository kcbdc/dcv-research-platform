import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import {defineProject} from '../src/lib/define.js';
import {setHumanFreeze} from '../src/lib/evidence.js';
import {startImprovedHumanProtocol} from '../src/lib/human_improve.js';
import {processJobs} from '../src/lib/orchestrator.js';
import {generateReport} from '../src/lib/report.js';

test('freezing right after a new cycle starts does not break the chain to candidate creation, and collects nothing',async()=>{
 const DB=makeDb(),id=await seedProject(DB,{candidates:3,reviewer:3,episodes:6}),env={DB,EXTERNAL_RUNTIME:'github-actions',COMPUTE_EXECUTOR:'hybrid',CORE_PIPELINE_ON_ACTIONS:'true',RUNNER_CODE_REVISION:'x',MAX_JOBS_PER_TICK:'1'};await defineProject(env,id);DB.raw.exec('DELETE FROM jobs');
 await startImprovedHumanProtocol(env,id,{confirm:'NEW_HUMAN_CYCLE'});await setHumanFreeze(env,id,{enabled:true});
 for(let i=0;i<4;i++){DB.raw.exec("UPDATE jobs SET run_after='2020-01-01T00:00:00.000Z'");await processJobs(env);} // define, collect, measure, seed: no scheduler tick in between
 const p=DB.raw.prepare('SELECT research_cycle c FROM projects').get();assert.ok(DB.raw.prepare('SELECT COUNT(*) n FROM design_candidates WHERE research_cycle=?').get(p.c).n>0);
 const out=JSON.parse(DB.raw.prepare("SELECT COUNT(*) n,0 z FROM jobs WHERE type='collect_project' AND status='done'").get().n);assert.equal(out,1);assert.equal(DB.raw.prepare('SELECT COUNT(*) n FROM projects WHERE human_freeze=1').get().n,1);
 // A periodic refresh under freeze still stops there.
 DB.raw.exec("DELETE FROM jobs");DB.raw.prepare("INSERT INTO jobs(id,project_id,type,status,priority,payload_json,run_after,created_at,updated_at) VALUES('c',?,'collect_project','queued',1,'{\"refresh\":true}','2020','2020','2020')").run(id);await processJobs(env);
 assert.equal(DB.raw.prepare("SELECT COUNT(*) n FROM jobs WHERE type='measure_project'").get().n,0);
});
test('the abstract reports no performance estimate below the planned sample and does not present missing candidates as 0%',async()=>{
 const DB=makeDb(),id=await seedProject(DB,{candidates:0,reviewer:30,episodes:0}),r=await generateReport({DB},id),a=r.content_markdown.split('## 0. 요약')[1].split('\n## ')[0];
 assert.match(a,/설계 후보가 아직 생성되지 않아/);assert.doesNotMatch(a,/0개 중 0개|추정되었다/);
});
