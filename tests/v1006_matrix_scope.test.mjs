import test from 'node:test';
import assert from 'node:assert/strict';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import {buildThesisData} from '../src/lib/thesis.js';
import {matrixEvidenceCell} from '../src/lib/report.js';
import {getValidationMatrix,refreshValidationMatrix} from '../src/lib/validation_matrix.js';
import {enqueueRobustValidation} from '../src/lib/compute.js';
import {figExternalValidationMatrix} from '../public/figures.js';
async function pool(){
 const DB=makeDb(),id=await seedProject(DB,{candidates:8,reviewer:0,episodes:6}),ids=DB.raw.prepare('SELECT id FROM design_candidates ORDER BY id').all().map(x=>x.id);DB.raw.exec('DELETE FROM simulation_runs; DELETE FROM validations');
 const st=['confirmed_feasible','confirmed_feasible','confirmed_feasible','infeasible','infeasible','confirmation_failed','boundary_hold','pending'];
 st.forEach((s,i)=>DB.raw.prepare('UPDATE design_candidates SET status=? WHERE id=?').run(s,ids[i]));
 const run=(i,phase,c)=>DB.raw.prepare("INSERT INTO simulation_runs(id,project_id,candidate_id,phase,seed,n,loss_mean,loss_exceed_rate,fp_rate,fn_rate,review_burden,recovery_time,result_json,created_at,evidence_revision) VALUES(?,?,?,?,1,10,.1,.1,.1,.1,.1,.1,?,?,(SELECT evidence_revision FROM projects WHERE id=?))").run(phase+i,id,ids[i],phase,JSON.stringify({classification:c}),new Date().toISOString(),id);
 for(const i of [0,1,2])run(i,'confirmation','FEASIBLE');run(5,'confirmation','INFEASIBLE');run(0,'historical','FEASIBLE');run(1,'historical','INFEASIBLE');
 return {DB,id,ids};
}
test('empty cells separate stopped candidates from work that is still due',async()=>{
 const {DB,id,ids}=await pool(),t=await buildThesisData({DB},id),vm=t.validation_matrix,row=i=>vm.rows.find(r=>r.candidate_id===ids[i]);
 assert.deepEqual(vm.pool_status,{eligible:3,rejected:3,boundary:1,open:1});
 assert.equal(row(3).statuses.historical.code,'MISSING','no verdict is invented');assert.equal(row(3).statuses.historical.not_applicable,'REJECTED');
 assert.equal(row(6).statuses.bis.not_applicable,'BOUNDARY');assert.equal(row(2).statuses.historical.not_applicable,undefined,'a confirmed candidate without a run is still due');assert.equal(row(7).statuses.synthetic.not_applicable,undefined);
 assert.equal(row(5).statuses.synthetic.code,'FAIL');
 const h=vm.summary.find(x=>x.stage_key==='historical');assert.deepEqual([h.PASS,h.FAIL,h.MISSING,h.not_applicable,h.pending],[1,1,6,4,2]);
 const svg=figExternalValidationMatrix(t);assert.match(svg,/이후 검증 대상 3 \+ 탐색 탈락 3 \+ 경계 보류 1 \+ 탐색 중 1/);assert.ok(svg.includes('#f6ddd3')&&svg.includes('#fbeecb')&&svg.includes('#c4c9cf'));
 assert.equal(matrixEvidenceCell(row(3).statuses.historical),'비대상 · 탐색 탈락');
});
test('the dashboard matrix uses the same rule and only confirmed candidates are queued for later layers',async()=>{
 const {DB,id,ids}=await pool();await refreshValidationMatrix({DB},id);const m=await getValidationMatrix({DB},id),by=new Map(m.rows.map(r=>[r.candidate_id,r]));
 assert.equal(by.get(ids[3]).stopped,'REJECTED');assert.equal(by.get(ids[3]).historical_status,'NA');assert.equal(by.get(ids[6]).stopped,'BOUNDARY');assert.equal(by.get(ids[0]).stopped,null);assert.equal(by.get(ids[7]).stopped,null);
 await enqueueRobustValidation({DB},id);const q=new Set(DB.raw.prepare("SELECT json_extract(payload_json,'$.candidate_id') c FROM jobs WHERE type='compute_candidate'").all().map(x=>x.c));
 assert.ok(q.size&&[...q].every(c=>ids.slice(0,3).includes(c)));
});
