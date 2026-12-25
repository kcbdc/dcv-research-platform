import { nowIso, uid } from './util.js';

const HEAVY_EXCLUSIONS = [
  'measure_project','seed_candidates',
  'advance_project','recompute_project','finalize_recompute','approve_project'
];
const HEAVY_EXCLUSION_SQL = HEAVY_EXCLUSIONS.map(x=>`'${x}'`).join(',');
// A shared transition can be too expensive for the Worker or interrupted by its CPU limit.
// An aged due shared job must wake the Actions runner even when there are no ordinary heavy jobs.
const ACTIONS_DUE_SQL=`(type NOT IN (${HEAVY_EXCLUSION_SQL}) OR (type IN ('advance_project','recompute_project','finalize_recompute','approve_project') AND julianday(created_at)<=julianday('now','-5 minutes')))`;

const dueSql=env=>String(env.CORE_PIPELINE_ON_ACTIONS||'')==='true'?'1=1':ACTIONS_DUE_SQL;

const DISPATCH_LEASE_ID = 'github-dispatch';
const RUNNER_LEASE_ID = 'research';

function cfg(env){
  return {
    token:String(env.GITHUB_ACTIONS_TOKEN||'').trim(),
    owner:String(env.GITHUB_OWNER||'').trim(),
    repo:String(env.GITHUB_REPO||'').trim(),
    workflow:String(env.GITHUB_WORKFLOW||'dcv-research.yml').trim(),
    ref:String(env.GITHUB_REF||'main').trim(),
    cooldownSeconds:Math.max(60,Number(env.GITHUB_DISPATCH_COOLDOWN_SECONDS||180)||180)
  };
}

// The dispatch lease token has no owner check, so it also carries the last outcome (no schema change).
// Without it an expired GITHUB_ACTIONS_TOKEN only looked like a permanent cooldown.
const RESULT_PREFIX='result:';
function parseLastDispatch(row){
  const m=/^result:([a-z_]+)(?::(\d{3}))?$/.exec(String(row?.token||''));
  return m?{status:m[1],http_status:m[2]?Number(m[2]):null,at:row.updated_at||null}:null;
}
async function rememberDispatch(env,token,status,httpStatus=null){
  try{await run(env,`UPDATE external_runner_leases SET token=? WHERE id=? AND token=?`,[RESULT_PREFIX+status+(httpStatus?`:${httpStatus}`:''),DISPATCH_LEASE_ID,token]);}catch(_){}
}

async function first(env,sql,binds=[]){ return env.DB.prepare(sql).bind(...binds).first(); }
async function run(env,sql,binds=[]){ return env.DB.prepare(sql).bind(...binds).run(); }

export async function githubRunnerStatus(env){
  const c=cfg(env), now=nowIso();
  const runner=await first(env,`SELECT lease_until,last_completed_at,jobs_completed FROM external_runner_leases WHERE id=?`,[RUNNER_LEASE_ID]);
  // v0.10.16: while the Actions runner holds its lease the exact backlog size is not needed every minute;
  // a 1-row probe replaces COUNT(*) over every queued heavy job.
  const active=!!(runner?.lease_until&&runner.lease_until>now);
  const heavy=active
    ? await first(env,`SELECT 1 n,NULL oldest FROM jobs WHERE status='queued' AND run_after<=? AND ${dueSql(env)} LIMIT 1`,[now])
    : await first(env,`SELECT COUNT(*) n,MIN(created_at) oldest FROM jobs WHERE status='queued' AND run_after<=? AND ${dueSql(env)}`,[now]);
  const dispatch=await first(env,`SELECT token,lease_until,updated_at FROM external_runner_leases WHERE id=?`,[DISPATCH_LEASE_ID]);
  return {
    configured:!!(c.token&&c.owner&&c.repo&&c.workflow&&c.ref),target:`${c.owner}/${c.repo} · ${c.workflow} · ${c.ref}`,
    owner:c.owner||null,repo:c.repo||null,workflow:c.workflow||null,ref:c.ref||null,
    heavy_due:Number(heavy?.n||0),oldest_heavy_job:heavy?.oldest||null,
    runner_active:!!(runner?.lease_until&&runner.lease_until>now),runner_lease_until:runner?.lease_until||null,
    last_completed_at:runner?.last_completed_at||null,jobs_completed:Number(runner?.jobs_completed||0),
    dispatch_cooldown_active:!!(dispatch?.lease_until&&dispatch.lease_until>now),dispatch_cooldown_until:dispatch?.lease_until||null,
    dispatch_updated_at:dispatch?.updated_at||null,last_dispatch:parseLastDispatch(dispatch)
  };
}

export async function dispatchGithubActionsIfNeeded(env,{force=false,reason='heavy_queue',heavyHint=false}={}){
  if(String(env.COMPUTE_EXECUTOR||'')!=='hybrid') return {status:'not_hybrid'};
  if(env.EXTERNAL_RUNTIME==='github-actions') return {status:'already_in_github_actions'};
  const c=cfg(env);
  if(!(c.token&&c.owner&&c.repo&&c.workflow&&c.ref)) return {status:'not_configured'};
  const now=nowIso();
  if(!force){
    // An enqueue event is authoritative: the heavy job was just durably inserted.
    // Avoid an immediate read-after-write re-query here; Node/D1 adapters and remote
    // replicas can make that redundant check flaky. Cron/API callers still query D1.
    if(!heavyHint){
      const heavy=await first(env,`SELECT COUNT(*) n,MIN(created_at) oldest FROM jobs WHERE status='queued' AND run_after<=? AND ${dueSql(env)}`,[now]);
      if(Number(heavy?.n||0)===0) return {status:'no_heavy_work'};
    }
    const active=await first(env,`SELECT lease_until FROM external_runner_leases WHERE id=?`,[RUNNER_LEASE_ID]);
    if(active?.lease_until&&active.lease_until>now) return {status:'runner_active',lease_until:active.lease_until};
  }
  const token=uid('dispatch');
  const until=new Date(Date.now()+c.cooldownSeconds*1000).toISOString();
  const lock=await run(env,`INSERT INTO external_runner_leases(id,token,lease_until,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET token=excluded.token,lease_until=excluded.lease_until,updated_at=excluded.updated_at
    WHERE external_runner_leases.lease_until<?`,[DISPATCH_LEASE_ID,token,until,now,now]);
  if(!Number(lock.meta?.changes||0)){
    const prior=await first(env,`SELECT token,lease_until,updated_at FROM external_runner_leases WHERE id=?`,[DISPATCH_LEASE_ID]);
    return {status:'dispatch_cooldown',cooldown_until:prior?.lease_until||null,last_dispatch:parseLastDispatch(prior)};
  }
  const f=env.GITHUB_FETCH||fetch;
  const url=`https://api.github.com/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}/actions/workflows/${encodeURIComponent(c.workflow)}/dispatches`;
  let response;
  try{
    response=await f(url,{method:'POST',headers:{
      authorization:`Bearer ${c.token}`,
      accept:'application/vnd.github+json',
      'content-type':'application/json',
      'user-agent':'dcv-research-platform',
      'x-github-api-version':'2022-11-28'
    },body:JSON.stringify({ref:c.ref,inputs:{}})});
  }catch(error){
    // Keep the bounded dispatch cooldown after failure; Cron may retry next window.
    await rememberDispatch(env,token,'dispatch_network_error');
    return {status:'dispatch_network_error',error:String(error?.message||error).slice(0,300)};
  }
  if(response.status===204){
    await rememberDispatch(env,token,'dispatched',204);
    return {status:'dispatched',reason,cooldown_until:until};
  }
  const body=await response.text().catch(()=>'');
  await rememberDispatch(env,token,'dispatch_failed',response.status);
  // Keep the bounded dispatch cooldown after failure; Cron may retry next window.
  return {status:'dispatch_failed',http_status:response.status,error:body.slice(0,500)};
}
