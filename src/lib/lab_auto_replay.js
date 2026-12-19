import {one,all,run,enqueueMany} from './db.js';
import {replayBoundaryUnit} from './human_boundary.js';
import {nowIso,sha256Hex} from './util.js';
export async function queueAutoReplay(env,r,studyHash,limit,cutoff){
 const cells=await all(env.DB,'SELECT candidate_id,environment,arm,result_hash FROM boundary_tasks WHERE project_id=? AND study_hash=? AND completed_at IS NOT NULL AND result_hash IS NOT NULL AND completed_at<=? ORDER BY candidate_id,environment,arm',[r.project_id,studyHash,cutoff]);
 // Deterministic spread across ordered grid; coverage disclosed; never claim complete when capped.
 const n=Math.min(cells.length,limit),selected=Array.from({length:n},(_,i)=>cells[Math.floor(i*cells.length/n)]);
 for(let i=0;i<selected.length;i+=40)await env.DB.batch(selected.slice(i,i+40).map(x=>env.DB.prepare('INSERT OR IGNORE INTO lab_auto_replays(run_id,study_hash,candidate_id,environment,arm,expected_hash) VALUES(?,?,?,?,?,?)').bind(r.id,studyHash,x.candidate_id,x.environment,x.arm,x.result_hash)));
 const todo=await all(env.DB,"SELECT candidate_id,environment,arm FROM lab_auto_replays WHERE run_id=? AND status='PENDING'",[r.id]);
 // Only queue a finite selection per registration; callers never requeue exhausted failed jobs automatically.
 for(let i=0;i<todo.length;i+=100)await enqueueMany(env,r.project_id,'lab_boundary_replay',todo.slice(i,i+100).map(x=>({run_id:r.id,hash:studyHash,candidate_id:x.candidate_id,environment:x.environment,arm:x.arm})),80);
 return {selected:n,total:cells.length,scope:'same-engine internal replay, not independent empirical replication'};
}
export async function executeAutoReplay(env,project,payload){
 const r=await one(env.DB,'SELECT id,project_id,status FROM lab_auto_runs WHERE id=? AND project_id=?',[payload.run_id,project]);if(!r||!['RUNNING','WAIT_HUMAN_REVIEW','PACKAGING'].includes(r.status))return {skipped:'autonomous_run_not_active'};
 const x=await one(env.DB,'SELECT * FROM lab_auto_replays WHERE run_id=? AND study_hash=? AND candidate_id=? AND environment=? AND arm=?',[r.id,payload.hash,payload.candidate_id,payload.environment,payload.arm]);
 if(!x||x.status!=='PENDING')return {skipped:'replay_not_pending'};
 const out=await replayBoundaryUnit(env,project,payload),status=out.expected===x.expected_hash?out.status:'MISMATCH';
 await run(env.DB,"UPDATE lab_auto_replays SET status=?,actual_hash=?,code_revision=?,completed_at=? WHERE run_id=? AND candidate_id=? AND environment=? AND arm=? AND status='PENDING'",[status,out.actual,out.code_revision,nowIso(),r.id,x.candidate_id,x.environment,x.arm]);
 return {status,scope:'internal same engine replay',hash:out.actual};
}
export async function autoReplaySummary(env,id){
 const counts=await all(env.DB,'SELECT status,COUNT(*) n FROM lab_auto_replays WHERE run_id=? GROUP BY status',[id]);
 return Object.fromEntries(counts.map(x=>[x.status,Number(x.n)]));
}
