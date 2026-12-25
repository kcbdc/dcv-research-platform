import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import zlib from 'node:zlib';
import {makeDb} from './helpers/d1shim.mjs';
import {seedProject} from './helpers/seed.mjs';
import worker from '../src/index.js';
import {enableOfficialConnector,collectOfficialSource,collectDueOfficialSources,OFFICIAL_CONNECTORS} from '../src/lib/official_sources.js';
import {processJobs} from '../src/lib/orchestrator.js';
import {githubRunnerStatus,dispatchGithubActionsIfNeeded} from '../src/lib/github_dispatch.js';

const KEYS=OFFICIAL_CONNECTORS.bis_cpmi.default_config.series.map(s=>s.key);
const HYBRID={COMPUTE_EXECUTOR:'hybrid',CORE_PIPELINE_ON_ACTIONS:'true',ADMIN_TOKEN:'t'};
const GH=status=>({GITHUB_ACTIONS_TOKEN:'x',GITHUB_OWNER:'o',GITHUB_REPO:'r',GITHUB_FETCH:async()=>new Response(status===204?null:'bad credentials',{status})});
const project=async()=>{const DB=makeDb();return {DB,id:await seedProject(DB,{candidates:0,reviewer:0,episodes:0})};};
const call=(env,path,method='GET')=>worker.fetch(new Request('https://t'+path,{method,headers:{authorization:'Bearer t'},...(method==='POST'?{body:'{}'}:{})}),env,{waitUntil(){}});
async function withFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}

// minimal single-entry zip, deflated like the BIS file
function zip(name,text){
  const n=Buffer.from(name),raw=Buffer.from(text),c=zlib.deflateRawSync(raw),L=Buffer.alloc(30),C=Buffer.alloc(46),E=Buffer.alloc(22);
  L.writeUInt32LE(0x04034b50,0);L.writeUInt16LE(8,8);L.writeUInt32LE(c.length,18);L.writeUInt32LE(raw.length,22);L.writeUInt16LE(n.length,26);
  C.writeUInt32LE(0x02014b50,0);C.writeUInt16LE(8,10);C.writeUInt32LE(c.length,20);C.writeUInt32LE(raw.length,24);C.writeUInt16LE(n.length,28);
  E.writeUInt32LE(0x06054b50,0);E.writeUInt16LE(1,8);E.writeUInt16LE(1,10);E.writeUInt32LE(46+n.length,12);E.writeUInt32LE(30+n.length+c.length,16);
  return Buffer.concat([L,n,c,C,n,E]);
}
const dims=KEYS[0].split('.').map((_,i)=>i===0?'FREQ':i===1?'REP_CTY':`D${i}`);
const bulkCsv=(keys=KEYS,value=y=>y-2000)=>['STRUCTURE,STRUCTURE_ID,ACTION,'+dims.map(d=>`${d}:Label ${d}`).join(',')+',TIME_PERIOD:Time period,OBS_VALUE:Observation Value,TITLE:Title',
  ...keys.flatMap(k=>[2011,2023,2024].map(y=>`dataflow,"BIS:WS_CPMI_CASHLESS(1.0): Cashless, payments",I,${k.split('.').map(x=>`${x}: "x"`).map(x=>`"${x.replace(/"/g,'""')}"`).join(',')},${y},${value(y)},"KR, total"`)),
  `dataflow,X,I,${KEYS[0].replace('KR','US').split('.').join(',')},2024,999,US`].join('\r\n');
const apiCsv=key=>`TIME_PERIOD,OBS_VALUE,REP_CTY\n2023,23,KR\n2024,24,KR\n`;
const src=(DB,c='bis_cpmi')=>DB.raw.prepare('SELECT * FROM data_sources WHERE connector_id=?').get(c);

test('BIS API outage on Actions falls back to the official bulk file; format switch is not new evidence',async()=>{
  const {DB,id}=await project(),env={DB,...HYBRID,EXTERNAL_RUNTIME:'github-actions'};await enableOfficialConnector(env,id,'bis_cpmi');
  let apiUp=false;const seen=[];
  await withFetch(async url=>{seen.push(String(url));return String(url).includes('/static/bulk/')?new Response(zip('WS_CPMI_CASHLESS_csv_flat.csv',bulkCsv())):apiUp?new Response(apiCsv()):new Response('Application is not available',{status:503});},async()=>{
    const r=await collectOfficialSource(env,id,src(DB));assert.equal(r.degraded,undefined);assert.equal(r.fetched,6,'2011 is before start_period');
    assert.ok(seen.some(u=>u==='https://data.bis.org/static/bulk/WS_CPMI_CASHLESS_csv_flat.zip'));
    assert.equal(src(DB).last_status,'ok');assert.equal(JSON.parse(src(DB).coverage_json).via,'bis_bulk_csv');
    assert.equal(DB.raw.prepare("SELECT value_num v FROM official_observations WHERE series_key=? AND period='2024'").get(KEYS[2]).v,24);
    apiUp=true;DB.raw.prepare('UPDATE official_observations SET unit=?').run('million transactions');
    DB.raw.prepare("UPDATE official_observations SET unit='reported currency' WHERE metric_code LIKE '%value%'").run();
    const back=await collectOfficialSource(env,id,src(DB));assert.equal(back.changed,0,'same values from the API must not register evidence');
  });
});
test('BIS bulk fallback fails closed on a missing series, contradicting values, or a non-zip body',async()=>{
  for(const [name,body,want] of [['missing',()=>zip('a.csv',bulkCsv(KEYS.slice(0,2))),/SERIES_NOT_FOUND/],['mismatch',()=>zip('a.csv',bulkCsv(KEYS,()=>7)),/BULK_MISMATCH/],['html',()=>'<html>maintenance page for the portal</html>',/NOT_A_ZIP/]]){
    const {DB,id}=await project(),env={DB,...HYBRID,EXTERNAL_RUNTIME:'github-actions'};await enableOfficialConnector(env,id,'bis_cpmi');
    let up=true;await withFetch(async url=>String(url).includes('/static/bulk/')?new Response(body()):up?new Response(apiCsv()):new Response('x',{status:503}),async()=>{
      await collectOfficialSource(env,id,src(DB));up=false;
      const r=await collectOfficialSource(env,id,src(DB));assert.equal(r.degraded,true,name);
    });
    assert.match(DB.raw.prepare("SELECT error_text e FROM official_source_sync_runs WHERE status='error'").get().e,want,name);
    assert.equal(src(DB).last_status,'degraded:upstream_unavailable');
    assert.equal(DB.raw.prepare("SELECT value_num v FROM official_observations WHERE series_key=? AND period='2024'").get(KEYS[0]).v,24,name);
  }
});
test('Worker 522 hands exactly the failed source to Actions, which runs it before its next_fetch_at',async()=>{
  const {DB,id}=await project(),env={DB,...HYBRID};await enableOfficialConnector(env,id,'bis_cpmi');
  await withFetch(async()=>new Response('522',{status:522}),async()=>{const r=await collectDueOfficialSources(env,{projectId:id});assert.equal(r.attempted[0].handed_off,true);});
  const jobs=()=>DB.raw.prepare("SELECT payload_json p,status s FROM jobs WHERE type='collect_project'").all();
  assert.equal(jobs().length,1);assert.deepEqual(JSON.parse(jobs()[0].p).connector_ids,['bis_cpmi']);
  assert.ok(Date.parse(src(DB).next_fetch_at)>Date.now());
  // the Worker leaves the next window to Actions
  DB.raw.prepare('UPDATE data_sources SET next_fetch_at=?').run(new Date(Date.now()-60000).toISOString());
  assert.equal((await collectDueOfficialSources(env,{projectId:id})).attempted.length,0);
  DB.raw.prepare('UPDATE data_sources SET next_fetch_at=?').run(new Date(Date.now()+1500000).toISOString());
  await withFetch(async()=>new Response(apiCsv()),async()=>{const out=await processJobs({...env,EXTERNAL_RUNTIME:'github-actions'});assert.equal(out[0].ok,true);});
  assert.equal(src(DB).last_status,'ok');
});

async function fdicProject(links=2){
  const {DB,id}=await project(),now=new Date().toISOString(),later=new Date(Date.now()+5*86400000).toISOString();
  for(const k of ['fdic_financials','fdic_sod'])DB.raw.prepare("INSERT INTO data_sources(id,project_id,name,kind,url,method,headers_json,mapping_json,enabled,cadence_minutes,created_at,last_fetched_at,last_status,next_fetch_at) VALUES(?,?,?,?,'x','GET','{}','{}',1,10080,?,?,'ok',?)").run(k,id,k,k,now,'2026-12-01T00:00:00.000Z',later);
  const cols=DB.raw.prepare("SELECT name,type,\"notnull\" nn,dflt_value d,pk FROM pragma_table_info('empirical_episodes')").all(),lc=DB.raw.prepare("SELECT name,type,\"notnull\" nn,dflt_value d,pk FROM pragma_table_info('fdic_episode_links')").all();
  const ins=(t,cs,v)=>{const use=cs.filter(c=>c.name in v||(c.nn&&c.d==null));DB.raw.prepare(`INSERT INTO ${t}(${use.map(c=>c.name)}) VALUES(${use.map(()=>'?')})`).run(...use.map(c=>v[c.name]??(/INT|REAL/.test(c.type)?0:now)));};
  for(let i=0;i<links;i++){ins('empirical_episodes',cols,{id:'e'+i,project_id:id,episode_name:'Bank '+i,year:1990});ins('fdic_episode_links',lc,{id:'l'+i,project_id:id,episode_id:'e'+i,cert:100+i,match_status:'confirmed'});}
  return {DB,id};
}
test('manual FDIC collection runs both sources to completion even when neither is due and a generic refresh is queued',async()=>{
  const {DB,id}=await fdicProject(),env={DB,...HYBRID,...GH(204)};
  DB.raw.prepare("INSERT INTO jobs(id,project_id,type,status,priority,payload_json,run_after,created_at,updated_at) VALUES('g',?,'collect_project','queued',25,'{\"refresh\":true}',?,?,?)").run(id,...Array(3).fill(new Date(Date.now()-1000).toISOString()));
  const first=await (await call(env,`/api/projects/${id}/fdic/collect`,'POST')).json();assert.equal(first.status,'queued');
  assert.equal((await (await call(env,`/api/projects/${id}/fdic/collect`,'POST')).json()).status,'already_queued');
  const actions={...env,EXTERNAL_RUNTIME:'github-actions'};let ran=0;
  for(let i=0;i<20;i++){const out=await processJobs(actions);if(!out.length)break;assert.equal(out[0].ok,true);ran++;}
  assert.equal(ran,5,'one generic job plus two episodes for each of the two FDIC sources');
  for(const s of DB.raw.prepare("SELECT last_status,last_fetched_at,mapping_json m FROM data_sources WHERE kind LIKE 'fdic%'").all()){assert.equal(s.last_status,'ok');assert.ok(s.last_fetched_at>'2026-12-01T00:00:00.000Z');assert.equal(JSON.parse(s.m).fdic_cursor,0);}
  const w=await (await call(env,`/api/projects/${id}/work-status`)).json();assert.equal(w.fdic.active,null);assert.equal(w.fdic.last_done.count,4);assert.equal(w.collect.last_done.count,1);
  const f=await (await call(env,`/api/projects/${id}/fdic/status`)).json();assert.equal(f.sync_sources.length,2);
});
test('an FDIC pass in progress keeps the previous completion time',async()=>{
  const {DB,id}=await fdicProject(3),env={DB,...HYBRID};await call(env,`/api/projects/${id}/fdic/collect`,'POST');
  await processJobs({...env,EXTERNAL_RUNTIME:'github-actions'});
  const s=DB.raw.prepare("SELECT * FROM data_sources WHERE kind='fdic_financials'").get();assert.equal(s.last_status,'partial:resume_next_tick');assert.equal(s.last_fetched_at,'2026-12-01T00:00:00.000Z');
});
test('auto-run wakes the runner for an already queued job and reports a rejected token, also during cooldown',async()=>{
  const {DB,id}=await project(),env={DB,...HYBRID,...GH(401)};
  DB.raw.prepare("INSERT INTO jobs(id,project_id,type,status,priority,payload_json,run_after,created_at,updated_at) VALUES('a',?,'advance_project','queued',90,'{}',?,?,?)").run(id,...Array(3).fill(new Date(Date.now()-1000).toISOString()));
  const r=await (await call(env,`/api/projects/${id}/run`,'POST')).json();assert.equal(r.status,'already_queued');assert.equal(r.dispatch.http_status,401);
  const again=await dispatchGithubActionsIfNeeded(env,{heavyHint:true});assert.equal(again.status,'dispatch_cooldown');assert.equal(again.last_dispatch.http_status,401);
  assert.equal((await githubRunnerStatus(env)).last_dispatch.status,'dispatch_failed');
  assert.ok(!JSON.stringify(r).includes('"x"'),'the token never leaves the Worker');
});

const app=fs.readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
function reportHarness(responses){
  const start=app.indexOf('let reportPollTimer;'),end=app.indexOf('\n}',app.indexOf('async function showReport('))+2;
  const nodes={'#reportStatus':{textContent:''},'#reportRegenBtn':{},'#reportText':{textContent:''},'#reportModal':{classList:{contains:()=>true}}};const timers=[];
  const ctx={current:'p',$:s=>nodes[s],modal:()=>({show(){}}),toast(){},window:{},clearTimeout(){},setTimeout:f=>timers.push(f),api:async(p,o)=>p.endsWith('/work-status')?responses.work:o?{status:'queued'}:responses.report};
  vm.runInNewContext(app.slice(start,end)+';globalThis.showReport=showReport;',ctx);return {ctx,nodes,timers};
}
test('report modal shows the creation date and does not call an unchanged report regenerated',async()=>{
  const old={id:'r1',content_markdown:'old',stale:false,created_at:'2026-12-20T03:00:00.000Z',research_cycle:24,evidence_revision:4025},res={report:old,work:{report_job:{active:{status:'queued'}}}};
  const {ctx,nodes,timers}=reportHarness(res);const st=()=>nodes['#reportStatus'].textContent;
  await ctx.showReport(false);assert.match(st(),/준비 완료 · 생성 2026.*Cycle 24 · Evidence r4025/);assert.equal(timers.length,0);
  await ctx.showReport(true);assert.match(st(),/대기 중 · 생성 2026/);
  await timers.pop()();assert.match(st(),/대기 중/);assert.equal(timers.length,1,'still waiting while the same report is returned');
  res.report={...old,id:'r2',content_markdown:'new'};await timers.pop()();assert.match(st(),/준비 완료/);assert.equal(nodes['#reportText'].textContent,'new');assert.equal(timers.length,0);
  res.work={report_job:{active:null,last_failed:{updated_at:new Date().toISOString(),last_error:'D1_X'}}};
  await ctx.showReport(true);await timers.pop()();assert.match(st(),/생성 실패: D1_X/);
});
test('G4 FAIL is not displayed as WAIT',()=>{assert.ok(!app.includes("'G4 PASS · G5 WAIT':'G4 WAIT'"));assert.ok(app.includes('`G4 ${g4}`'));});
