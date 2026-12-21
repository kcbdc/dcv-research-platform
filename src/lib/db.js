import { nowIso, uid } from './util.js';
import { dispatchGithubActionsIfNeeded } from './github_dispatch.js';

export async function one(db, sql, binds = []) { return db.prepare(sql).bind(...binds).first(); }
export async function all(db, sql, binds = []) { const r = await db.prepare(sql).bind(...binds).all(); return r.results || []; }
export async function run(db, sql, binds = []) { return db.prepare(sql).bind(...binds).run(); }

export async function audit(env, projectId, actor, action, entityType=null, entityId=null, detail={}) {
  await run(env.DB, `INSERT INTO audit_log(id,project_id,actor,action,entity_type,entity_id,detail_json,created_at) VALUES(?,?,?,?,?,?,?,?)`,
    [uid('audit'), projectId, actor, action, entityType, entityId, JSON.stringify(detail), nowIso()]);
}

// v0.10.14: latest reviewer-fit audit row via (project_id,action,created_at) index seeks (migration 0040).
// The old form (action IN (...) ORDER BY created_at DESC,id DESC) walked every audit row of the project
// (~53,000) on every matrix refresh — ~50k D1 rows read per compute job, exhausting the daily read quota.
const FIT_ACTIONS=['reviewer.fit.fail','reviewer.fit.hold','reviewer.fit.complete'];
export const LATEST_FIT_SQL=`SELECT action,detail_json FROM (${FIT_ACTIONS.map(a=>`SELECT * FROM (SELECT action,detail_json,created_at,id FROM audit_log INDEXED BY idx_audit_project_action_time WHERE project_id=? AND action='${a}' ORDER BY created_at DESC LIMIT 1)`).join(' UNION ALL ')}) ORDER BY created_at DESC,id DESC LIMIT 1`;
export async function latestReviewerFit(env,projectId){return one(env.DB,LATEST_FIT_SQL,[projectId,projectId,projectId]);}

const MAX_QUEUE_DELAY = 43200;   // Cloudflare Queues delaySeconds 상한(12시간)

// Hybrid executor lanes. v0.7.4 uses an aggressive fast-path: D1/state orchestration
// runs on Worker, heavy statistical/network work remains on GitHub Actions. Shared-fast
// transition jobs may be claimed by either runtime; the atomic status update prevents duplicates.
export const WORKER_FAST_JOB_TYPES = Object.freeze(['measure_project','seed_candidates']);
export const SHARED_FAST_JOB_TYPES = Object.freeze(['advance_project','recompute_project','finalize_recompute','approve_project']);
const WORKER_FAST_SET = new Set(WORKER_FAST_JOB_TYPES);
const SHARED_FAST_SET = new Set(SHARED_FAST_JOB_TYPES);
export function jobExecutionLane(type){
  const t=String(type);
  if(WORKER_FAST_SET.has(t)) return 'worker-fast';
  if(SHARED_FAST_SET.has(t)) return 'shared-fast';
  return 'github-heavy';
}
export function corePipelineOnActions(env){return String(env.COMPUTE_EXECUTOR||'')==='hybrid'&&String(env.CORE_PIPELINE_ON_ACTIONS||'')==='true';}
function runtimeLane(env){
  const mode=String(env.COMPUTE_EXECUTOR||'cloudflare');
  if(mode==='hybrid') return env.EXTERNAL_RUNTIME==='github-actions'?'github-hybrid':corePipelineOnActions(env)?'none':'worker-hybrid';
  if(mode==='github-actions') return env.EXTERNAL_RUNTIME==='github-actions'?'all':'none';
  return 'all';
}
function laneSqlFor(lane){
  const workerOnly=WORKER_FAST_JOB_TYPES.map(x=>`'${x}'`).join(',');
  const shared=SHARED_FAST_JOB_TYPES.map(x=>`'${x}'`).join(',');
  if(lane==='worker-hybrid') return ` AND type IN (${workerOnly},${shared})`;
  if(lane==='github-hybrid') return ` AND type NOT IN (${workerOnly})`;
  return '';
}
async function sendWake(env, bodies, delaySeconds=0) {
  if (!bodies.length) return;
  // Hybrid heavy jobs wake GitHub immediately. GitHub cron remains only a fallback.
  // Cooldown + active-runner lease inside the dispatcher prevents dispatch storms.
  if(env.COMPUTE_EXECUTOR==='hybrid' && env.EXTERNAL_RUNTIME!=='github-actions' && delaySeconds<=0 && (corePipelineOnActions(env)||bodies.some(b=>jobExecutionLane(b.type)==='github-heavy'))){
    // Successful enqueue is itself proof that due heavy work exists; pass a hint so
    // the dispatcher does not perform a redundant read-after-write queue query.
    try{ await dispatchGithubActionsIfNeeded(env,{reason:'heavy_job_enqueued',heavyHint:true}); }catch(_){}
  }
  if (env.COMPUTE_EXECUTOR==='github-actions' || corePipelineOnActions(env) || !env.CDRS_QUEUE) return;
  const wakeBodies=env.COMPUTE_EXECUTOR==='hybrid'?bodies.filter(b=>jobExecutionLane(b.type)!=='github-heavy'):bodies;
  if(!wakeBodies.length)return;
  const opts = delaySeconds > 0 ? { delaySeconds: Math.min(MAX_QUEUE_DELAY, Math.ceil(delaySeconds)) } : undefined;
  try {
    if (wakeBodies.length === 1) await env.CDRS_QUEUE.send(wakeBodies[0], opts);
    else for (let i=0;i<wakeBodies.length;i+=100) await env.CDRS_QUEUE.sendBatch(wakeBodies.slice(i,i+100).map(body=>({body})), opts);
  } catch (_) {}
}

export async function enqueue(env, projectId, type, payload={}, priority=100, delaySeconds=0) {
  const t = new Date(Date.now()+delaySeconds*1000).toISOString();
  const id=uid('job'), now=nowIso();
  await run(env.DB, `INSERT INTO jobs(id,project_id,type,status,priority,payload_json,phase,run_after,created_at,updated_at) VALUES(?,?,?,'queued',?,?,?,?,?,?)`,
    [id, projectId, type, priority, JSON.stringify(payload), payload?.phase ?? null, t, now, now]);
  // Queue is the execution transport; D1 remains the durable source of truth and fallback queue.
  // 메시지도 run_after 와 같은 시각에 도착시킨다. 지연 없이 보내면 컨슈머가 아직 due 가 아닌 job 을 못 집고 ack 해,
  // 그 job 은 다음 메시지가 올 때까지 방치된다(enqueueOnce 가 중복 생성을 막으므로 되살릴 경로도 없다).
  await sendWake(env, [{ job_id:id, project_id:projectId, type }], delaySeconds);
  return id;
}

// 같은 (project,type)의 대기(queued) 작업이 이미 있으면 새로 만들지 않는다.
// compute_candidate 가 끝날 때마다 advance_project 를 무조건 enqueue 하던 것(후보 수만큼 중복)을 1건으로 합친다.
// 'running' 은 중복으로 보지 않는다: 실행 중인 작업은 이미 상태를 읽었을 수 있어 뒤따르는 1건이 필요하다.
export async function enqueueOnce(env, projectId, type, payload={}, priority=100, delaySeconds=0) {
  // Atomic insert-if-absent: avoids a SELECT round-trip for every enqueue attempt.
  const t = new Date(Date.now()+delaySeconds*1000).toISOString(), id=uid('job'), now=nowIso();
  const r = await run(env.DB, `INSERT INTO jobs(id,project_id,type,status,priority,payload_json,phase,run_after,created_at,updated_at)
    SELECT ?,?,?, 'queued',?,?,?,?,?,?
    WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE project_id IS ? AND type=? AND status='queued')`,
    [id,projectId,type,priority,JSON.stringify(payload),payload?.phase ?? null,t,now,now,projectId,type]);
  if ((r.meta?.changes || 0) <= 0) return null;
  await sendWake(env, [{ job_id:id, project_id:projectId, type }], delaySeconds);
  return id;
}

const staleSweeps = new WeakMap();
export async function recoverStaleJobs(env, minutes=8) {
  // A Worker killed by a resource limit never reaches finishJob, leaving the job 'running' forever.
  if (Date.now()-(staleSweeps.get(env.DB)||0) < 120000) return;   // 큐 메시지마다가 아니라 isolate 당 2분에 1회만 점검

  const cutoff = new Date(Date.now()-minutes*60000).toISOString();
  await run(env.DB, `UPDATE jobs SET status=CASE WHEN attempts>=max_attempts THEN 'failed' ELSE 'queued' END, locked_at=NULL, run_after=?, last_error='stale_lock_recovered', updated_at=? WHERE status='running' AND locked_at IS NOT NULL AND locked_at<?`, [nowIso(), nowIso(), cutoff]);
  staleSweeps.set(env.DB,Date.now());
}

export async function enqueueMany(env, projectId, type, payloads=[], priority=100) {
  // One D1 batch + chunked queue sends instead of one round-trip per job (Free plan subrequest limit).
  if (!payloads.length) return 0;
  const now = nowIso(), ids = payloads.map(()=>uid('job'));
  const inserts=[];
  for(let offset=0;offset<payloads.length;offset+=100){const rows=payloads.slice(offset,offset+100).map((pl,i)=>({id:ids[offset+i],payload:pl,phase:pl?.phase??null}));
    inserts.push(env.DB.prepare(`INSERT INTO jobs(id,project_id,type,status,priority,payload_json,phase,run_after,created_at,updated_at)
      SELECT json_extract(value,'$.id'),?,?,'queued',?,json_extract(value,'$.payload'),json_extract(value,'$.phase'),?,?,? FROM json_each(?) AS incoming WHERE NOT EXISTS(SELECT 1 FROM jobs j WHERE j.project_id=? AND j.type=? AND j.status IN ('queued','running') AND j.payload_json=json_extract(incoming.value,'$.payload'))`).bind(projectId,type,priority,now,now,now,JSON.stringify(rows),projectId,type));}
  const results=await env.DB.batch(inserts);
  await sendWake(env, ids.map(id=>({ job_id:id, project_id:projectId, type })));
  return results.reduce((n,r)=>n+Number(r.meta?.changes||0),0);
}

export async function claimJobs(env, limit=4) {
  const lane=runtimeLane(env); if(lane==='none')return [];
  await recoverStaleJobs(env);
  const remaining=env.EXTERNAL_RUNTIME==='github-actions'&&typeof env.DB.remaining==='number'?env.DB.remaining:1000000;
  let laneSql=laneSqlFor(lane);
  // If the Worker did not consume setup jobs for five minutes, the Actions
  // safety net may claim them atomically. Normal hybrid lane isolation remains.
  if(lane==='github-hybrid'&&corePipelineOnActions(env)){laneSql='';}
  else if(lane==='github-hybrid'&&env.RUNNER_RECOVER_WORKER_JOBS===true){
    const workerTypes=WORKER_FAST_JOB_TYPES.map(x=>`'${x}'`).join(',');
    laneSql=` AND (type NOT IN (${workerTypes}) OR (type IN (${workerTypes}) AND julianday(created_at)<=julianday('now','-5 minutes')))`;
  }
  // v0.10.14: on a Workers Paid plan (30 s CPU) the Worker can run the heavy lane itself. One compute job is
  // ~60-100 ms CPU, far above the Free plan's 10 ms, so this stays opt-in. The atomic claim below prevents
  // double execution when GitHub Actions is also running.
  if(lane==='worker-hybrid'&&String(env.WORKER_HEAVY_COMPUTE||'')==='true')laneSql='';
  // recoverHybridStall() sets EMERGENCY_WORKER_COMPUTE when GitHub Actions never picked up queued work. The flag was
  // previously ignored, so the fallback claimed nothing. Light I/O-bound collectors may now run on the Worker.
  if(lane==='worker-hybrid'&&env.EMERGENCY_WORKER_COMPUTE==='1')laneSql=laneSql.replace(/ AND type IN \((.*)\)$/,` AND (type IN ($1) OR type='collect_project' OR (type='compute_candidate' AND phase='exploration'))`);
  // An oversized collector must not block smaller compute jobs behind it. In hybrid mode,
  // the same indexed queue is partitioned by job type so Worker and Actions never steal each other's work.
  // Once a candidate has passed confirmation, process its actual evidence gates
  // before draining hundreds of unrelated exploration jobs. Keep the priority
  // within each lane, and never claim a phase that is not already durably queued.
  // This is scheduling only: no change to scientific PASS/FAIL criteria.
  const laneOrder=lane==='github-hybrid'
    ? `CASE
      WHEN type IN ('advance_project','validate_project','fit_reviewer','recompute_project','finalize_recompute','approve_project') AND julianday(created_at)<=julianday('now','-15 minutes') THEN -1
      WHEN type IN ('measure_project','seed_candidates') AND julianday(created_at)<=julianday('now','-5 minutes') THEN -1
      WHEN type='compute_candidate' AND phase='exploration' AND julianday(created_at)<=julianday('now','-15 minutes') THEN 0
      WHEN type='compute_candidate' AND phase IN ('historical','stress') THEN 1
      WHEN type='compute_candidate' AND phase='confirmation' THEN 2
      WHEN type='compute_candidate' AND phase='refinement' THEN 3
      WHEN type IN ('validate_project','fit_reviewer') THEN 4
      WHEN type='compute_candidate' AND phase='recompute' THEN 4
      WHEN type='compute_candidate' THEN 5
      WHEN type='refresh_validation_matrix' THEN 9
      WHEN type='generate_report' AND julianday(created_at)>julianday('now','-12 hours') THEN 8
      WHEN type='collect_project' THEN 7
      WHEN type IN (${SHARED_FAST_JOB_TYPES.map(x=>`'${x}'`).join(',')}) THEN 6
      ELSE 5 END,`
    : '';
  // v0.10.16: Worker lanes claim a handful of job TYPES; walking idx_jobs_claim read every queued heavy job
  // (hundreds) on each of the ~4 claims per minute. idx_jobs_status_type_run (migration 0042) seeks only the
  // claimable types. Actions (github-hybrid, NOT IN filter) keeps the original index.
  const claimSql=idx=>`SELECT * FROM jobs INDEXED BY ${idx} WHERE status='queued' AND run_after<=?${laneSql}
    AND CASE type WHEN 'collect_project' THEN 180 WHEN 'generate_report' THEN 100 WHEN 'advance_project' THEN 90 ELSE 60 END<=?
    ORDER BY ${laneOrder} priority ASC, created_at ASC LIMIT ?`;
  const typed=/ AND \(?type IN \(/.test(laneSql)&&!/NOT IN/.test(laneSql);
  let jobs;
  if(typed){try{jobs=await all(env.DB,claimSql('idx_jobs_status_type_run'),[nowIso(),remaining,limit]);}catch(e){if(!/no such index/i.test(String(e?.message||e)))throw e;}}
  if(!jobs)jobs=await all(env.DB,claimSql('idx_jobs_claim'),[nowIso(),remaining,limit]);
  if(!jobs.length&&remaining<180){const waiting=await one(env.DB,`SELECT 1 x FROM jobs WHERE status='queued' AND run_after<=? LIMIT 1`,[nowIso()]);if(waiting)env.RUNNER_BUDGET_DEFERRED=true;}
  const claimed=[];
  for (const j of jobs) {
    const needed=j.type==='collect_project'?180:j.type==='generate_report'?100:j.type==='advance_project'?90:60;
    if(env.EXTERNAL_RUNTIME==='github-actions'&&typeof env.DB.remaining==='number'&&env.DB.remaining<needed){env.RUNNER_BUDGET_DEFERRED=true;break;}
    const locked=nowIso();
    const r = await run(env.DB, `UPDATE jobs SET status='running', locked_at=?, attempts=attempts+1, updated_at=? WHERE id=? AND status='queued' AND attempts=? AND run_after<=?`, [locked, locked, j.id,j.attempts||0,locked]);
    if ((r.meta?.changes || 0) > 0) claimed.push({...j,locked_at:locked, attempts:(j.attempts||0)+1});
  }
  return claimed;
}

export async function finishJob(env, job, error=null) {
  if (!error) {
    await run(env.DB, `UPDATE jobs SET status='done', locked_at=NULL, updated_at=?, last_error=NULL WHERE id=? AND status='running' AND attempts=? AND locked_at=?`, [nowIso(), job.id,job.attempts,job.locked_at]);
    return;
  }
  const max = job.max_attempts || 5;
  const retry = (job.attempts || 1) < max;
  const backoff = Math.min(3600, 30*Math.pow(2, job.attempts || 1));
  const next = new Date(Date.now() + backoff*1000).toISOString();
  const result=await run(env.DB, `UPDATE jobs SET status=?, run_after=?, locked_at=NULL, last_error=?, updated_at=? WHERE id=? AND status='running' AND attempts=? AND locked_at=?`,
    [retry?'queued':'failed', next, (typeof error?.code==='string'&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code+': ':'')+String(error).slice(0,1900), nowIso(), job.id,job.attempts,job.locked_at]);
  // 재시도 job 에도 깨우기 메시지를 예약(이전에는 다음 무관한 메시지가 올 때까지 방치될 수 있었다)
  if (retry && result.meta?.changes) await sendWake(env, [{ job_id:job.id, project_id:job.project_id, type:job.type }], backoff);
}

// 끝난 job 행은 더 이상 쓰이지 않지만 jobs 테이블을 계속 키워 모든 jobs 스캔/집계의 비용을 올린다.
export async function pruneJobs(env, days=3) {
  const cutoff = new Date(Date.now()-days*86400000).toISOString();
  const r = await run(env.DB, `DELETE FROM jobs WHERE status='done' AND updated_at<?`, [cutoff]);
  return r.meta?.changes || 0;
}

// 안전망: due 상태인데 깨우는 메시지가 없는 queued job(메시지 유실, 지연 메시지 이전 배포분 등)에 메시지를 다시 보낸다.
// 인덱스(idx_jobs_claim) 순서로 최대 limit 행만 읽으므로 Cron 1회당 읽기는 많아야 limit 행.
export async function wakeDueJobs(env, limit=10) {
  if (!env.CDRS_QUEUE) return 0;
  const lane=runtimeLane(env); if(lane==='none'||lane==='github-hybrid')return 0;
  const laneSql=laneSqlFor(lane);
  const rows = await all(env.DB, `SELECT id,project_id,type FROM jobs WHERE status='queued' AND run_after<=?${laneSql} ORDER BY priority ASC, created_at ASC LIMIT ?`, [nowIso(), limit]);
  await sendWake(env, rows.map(r=>({ job_id:r.id, project_id:r.project_id, type:r.type })));
  return rows.length;
}

export async function enqueueComputeOnce(env,projectId,payload,priority){
 const id=uid('job'),ts=nowIso(),body=JSON.stringify(payload);
 const r=await run(env.DB,`INSERT INTO jobs(id,project_id,type,status,priority,payload_json,phase,run_after,created_at,updated_at) SELECT ?,?,'compute_candidate','queued',?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE project_id=? AND type='compute_candidate' AND payload_json=? AND status IN ('queued','running','done'))`,[id,projectId,priority,body,payload.phase,ts,ts,ts,projectId,body]);
 if(r.meta?.changes)await sendWake(env,[{job_id:id,project_id:projectId,type:'compute_candidate'}]);return r.meta?.changes?id:null;
}
