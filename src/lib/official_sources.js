import { all, one, run, audit, enqueueMany } from './db.js';
import { nowIso, uid, safeJson } from './util.js';
import { refreshOfficialMappings, getOfficialMappings } from './official_mapping.js';
import { githubRunnerStatus } from './github_dispatch.js';

export const OFFICIAL_CONNECTORS={
  bis_cpmi:{id:'bis_cpmi',name:'BIS CPMI Red Book — Retail Payments',case_layer:'A',data_role:'digital_payments',kind:'official_connector',cadence_minutes:10080,url:'https://stats.bis.org/api/v2',requires_secret:false,default_config:{dataset:'WS_CPMI_CASHLESS',agency:'BIS',version:'1.0',start_period:'2012',series:[
    {key:'A.KR.N.A.A.Z.Z.A.A.Z.A.A',metric_code:'cpmi.cashless.volume.total',jurisdiction:'KR',unit_hint:'million transactions'},
    {key:'A.KR.V.A.A.Z.Z.A.A.Z.A.A',metric_code:'cpmi.cashless.value.total',jurisdiction:'KR',unit_hint:'reported currency'},
    {key:'A.KR.N.A.A.Z.Z.A.A.A.F.A',metric_code:'cpmi.cashless.volume.fast',jurisdiction:'KR',unit_hint:'million transactions'}
  ]}},
  ecb_supervisory:{id:'ecb_supervisory',name:'ECB Supervisory Banking Statistics',case_layer:'A',data_role:'bank_resilience',kind:'official_connector',cadence_minutes:10080,url:'https://data-api.ecb.europa.eu/service/data/SUP',requires_secret:false,default_config:{start_period:'2015-Q1',series:[
    {key:'Q.B01.W0._Z.I3017._T.SII._Z._Z._Z.PCT.C',metric_code:'ecb.sup.lcr.si',jurisdiction:'SSM',unit_hint:'Percent'},
    {key:'Q.B01.W0._Z.I4008._T.SII._Z._Z._Z.PCT.C',metric_code:'ecb.sup.cet1.si',jurisdiction:'SSM',unit_hint:'Percent'}
  ]}},
  bok_ecos:{id:'bok_ecos',name:'한국은행 ECOS Open API · 102Y004',case_layer:'A',data_role:'korea_payments_macro',kind:'official_connector',cadence_minutes:1440,url:'https://ecos.bok.or.kr/api',requires_secret:true,secret_name:'ECOS_API_KEY',default_config:{status:'READY',stat_code:'102Y004',cycle:'M',start_period:'200310',end_period:'latest',item_code1:'ABA1',metric_code:'ecos.monetary_base.sa.avg',jurisdiction:'KR'}},
  openfiscal:{id:'openfiscal',name:'열린재정 OPFI156 · 재정수입구조',case_layer:'B',data_role:'public_fiscal_context',kind:'official_connector',cadence_minutes:1440,url:'https://openapi.openfiscaldata.go.kr/OPFI156',requires_secret:true,secret_name:'OPENFISCAL_API_KEY',default_config:{status:'READY',endpoint_url:'https://openapi.openfiscaldata.go.kr/OPFI156',auth_query_name:'Key',response_type:'xml',account_year:'latest',page_size:1000,metric_code:'openfiscal.revenue.structure',period_path:'ACNT_YR',value_path:'SUM_NASS_TREV_BDG_AMT',series_key_fields:['BDG_FND_DIV_NM','ACNT_DIV_NM','SMOK_DIV_NM'],unit:'source_reported',jurisdiction:'KR'}},
  bojo_openapi:{id:'bojo_openapi',name:'보조금통합포털(e나라도움) Open API',case_layer:'B',data_role:'subsidy_execution',kind:'official_connector',cadence_minutes:1440,url:'https://www.bojo.go.kr',requires_secret:true,secret_name:'BOJO_API_KEY',default_config:{status:'READY',endpoint_url:'https://apis.data.go.kr/1051000/MoefOpenAPI/T_OPD_PRMSCT_SBBGST',auth_query_name:'serviceKey',rows_path:'response.body.items.item',metric_code:'bojo.budget.by_sector',period_path:'BSNSYEAR',value_path:'BGAMT',series_key_fields:['REALM_CODE','SECT_CODE'],query:{resultType:'json',bsnsyear:'2021',pageNo:1,numOfRows:10},unit:'source_reported_budget_unit',jurisdiction:'KR'}}
};

function csvRecords(text){
  const rows=[];let row=[],cur='',q=false;
  for(let i=0;i<text.length;i++){const c=text[i];if(c==='"'){if(q&&text[i+1]==='"'){cur+='"';i++;}else q=!q;}else if(c===','&&!q){row.push(cur);cur='';}else if((c==='\n'||c==='\r')&&!q){if(c==='\r'&&text[i+1]==='\n')i++;row.push(cur);cur='';if(row.some(x=>x!==''))rows.push(row);row=[];}else cur+=c;}
  if(cur||row.length){row.push(cur);rows.push(row);}return rows;
}
function csvRows(text){
  const rows=csvRecords(text);if(rows.length<2)return [];
  const h=rows[0].map(x=>x.trim()); return rows.slice(1).map(r=>Object.fromEntries(h.map((k,i)=>[k,r[i]??''])));
}
function pathGet(o,p){if(!p)return o;return String(p).split('.').reduce((a,k)=>a?.[k],o);}
function num(v){if(v==null||String(v).trim()==='')return null;const n=Number(String(v).replace(/,/g,''));return Number.isFinite(n)?n:null;}
function pick(row,names){for(const n of names)if(row?.[n]!=null&&row[n]!=='')return row[n];return null;}
function sdmxPeriod(row){return String(pick(row,['TIME_PERIOD','TIME','time_period','Period'])||'');}
function sdmxValue(row){return num(pick(row,['OBS_VALUE','value','Value','DATA_VALUE']));}
function sdmxUnit(row,hint=''){return String(pick(row,['UNIT_MEASURE','UNIT','UNIT_NAME','unit'])||hint||'');}

// data.go.kr gateway errors ({OpenAPI_ServiceResponse:{cmmMsgHeader:{errMsg,returnAuthMsg,returnReasonCode}}} as JSON or XML) -> compact label that survives truncation.
function dataGoKrError(text,host){
  if(!/(^|\.)data\.go\.kr$/.test(String(host||'')))return null;
  const t=String(text||'');let msg='',code='',auth='';
  try{const h=JSON.parse(t)?.OpenAPI_ServiceResponse?.cmmMsgHeader;if(h){msg=h.errMsg||'';code=h.returnReasonCode||'';auth=h.returnAuthMsg||'';}}catch{}
  if(!msg&&!code){msg=xmlTag(t,'errMsg');code=xmlTag(t,'returnReasonCode');auth=xmlTag(t,'returnAuthMsg');}
  if(!msg&&!code)return null;
  return `DATAGO[${msg||'?'}/${code||'?'}]:${auth||''}`.slice(0,160);
}

async function responseText(url,opts={}){
  const {timeoutMs=20000,retries=0,...fopts}=opts;
  const host=(()=>{try{return new URL(url).hostname;}catch{return 'unknown_host';}})();
  let last=null;
  for(let attempt=0;attempt<=retries;attempt++){
    const t0=Date.now();
    try{
      const r=await fetch(url,{...fopts,headers:{'User-Agent':'dcv-research-platform/0.10','Accept':'application/json, text/csv, application/xml, */*',...(fopts.headers||{})},signal:fopts.signal||AbortSignal.timeout(timeoutMs)});
      const text=await r.text();
      if(!r.ok){const dg=dataGoKrError(text,host);const e=new Error(`HTTP_${r.status}:${host}:${dg||text.replace(/\s+/g,' ').slice(0,120)}`);e.noRetry=r.status<500&&r.status!==429&&r.status!==408;throw e;}
      return {text,ct:r.headers.get('content-type')||'',status:r.status};
    }catch(e){
      if(String(e?.message||'').startsWith('HTTP_')){last=e;if(e.noRetry)throw e;}
      else{const name=String(e?.name||''),ms=Date.now()-t0;last=new Error(name==='TimeoutError'||name==='AbortError'?`FETCH_TIMEOUT:${host}:${ms}ms:attempt${attempt+1}/${retries+1}`:`FETCH_FAILED:${host}:${String(e?.message||e).slice(0,120)}`);}
      if(attempt<retries)await new Promise(r=>setTimeout(r,1000*(attempt+1)));
    }
  }
  throw last;
}
// Parse a JSON API body; a non-JSON body (HTML error page, XML, empty) becomes a labelled error instead of a bare SyntaxError.
function parseJsonBody(text,label){
  const t=String(text||'').trim();
  if(!t)throw new Error(`${label}_EMPTY_RESPONSE`);
  try{return JSON.parse(t);}catch{throw new Error(`${label}_NON_JSON_RESPONSE:${t.replace(/\s+/g,' ').slice(0,100)}`);}
}
// ECOS reports failures as {RESULT:{CODE,MESSAGE}} (or a top-level CODE/MESSAGE) with HTTP 200.
function ecosResult(j){
  if(j?.RESULT)return j.RESULT;
  if(j&&j.CODE&&j.MESSAGE&&!j.StatisticSearch&&!j.StatisticItemList)return {CODE:j.CODE,MESSAGE:j.MESSAGE};
  return null;
}

function bisUrl(cfg,s){const q=new URLSearchParams();if(cfg.start_period)q.set('startPeriod',cfg.start_period);if(cfg.end_period)q.set('endPeriod',cfg.end_period);return `https://stats.bis.org/api/v2/data/dataflow/${encodeURIComponent(cfg.agency||'BIS')}/${encodeURIComponent(cfg.dataset||'WS_CPMI_CASHLESS')}/${encodeURIComponent(cfg.version||'1.0')}/${s.key}${q.size?'?'+q:''}`;}
const SDMX_FETCH={timeoutMs:30000,retries:1};
async function collectBis(cfg){
  const parts=await Promise.all((cfg.series||[]).map(async s=>{const {text}=await responseText(bisUrl(cfg,s),{...SDMX_FETCH,headers:{Accept:'application/vnd.sdmx.data+csv;version=1.0.0'}});const out=[];for(const r of csvRows(text)){const period=sdmxPeriod(r),v=sdmxValue(r);if(!period||v==null)continue;out.push({jurisdiction:s.jurisdiction||pick(r,['REPORTING_COUNTRY','REF_AREA'])||null,metric_code:s.metric_code||'bis.series',series_key:s.key,period,value_num:v,unit:sdmxUnit(r,s.unit_hint),dimensions:r,payload:r});}return out;}));
  return parts.flat();
}
// Official BIS bulk file for the same dataflow (data.bis.org/bulkdownload). It is served separately from the SDMX API and
// stays available while stats.bis.org is down. Only the Actions runner uses it: unzipping does not fit the Worker CPU limit.
export const BIS_BULK_VIA='bis_bulk_csv';
const BIS_BULK_MAX_BYTES=80*1024*1024;
const bisBulkUrl=cfg=>`https://data.bis.org/static/bulk/${encodeURIComponent(cfg.dataset||'WS_CPMI_CASHLESS')}_csv_flat.zip`;
async function unzipFirstCsv(buffer){
  const v=new DataView(buffer),u16=o=>v.getUint16(o,true),u32=o=>v.getUint32(o,true);
  let end=-1;for(let i=buffer.byteLength-22;i>=Math.max(0,buffer.byteLength-65557);i--)if(u32(i)===0x06054b50){end=i;break;}
  if(end<0)throw new Error('BIS_BULK_NOT_A_ZIP');
  let p=u32(end+16);
  for(let k=0;k<u16(end+10);k++){
    if(u32(p)!==0x02014b50)throw new Error('BIS_BULK_ZIP_DIRECTORY');
    const method=u16(p+10),size=u32(p+20),nameLen=u16(p+28),local=u32(p+42),name=new TextDecoder().decode(new Uint8Array(buffer,p+46,nameLen));
    if(/\.csv$/i.test(name)){
      const start=local+30+u16(local+26)+u16(local+28),body=new Blob([new Uint8Array(buffer,start,size)]);
      if(method===0)return body.stream();
      if(method!==8)throw new Error(`BIS_BULK_ZIP_METHOD:${method}`);
      return body.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    }
    p+=46+nameLen+u16(p+30)+u16(p+32);
  }
  throw new Error('BIS_BULK_CSV_MISSING');
}
async function eachLine(stream,onLine){
  const reader=stream.pipeThrough(new TextDecoderStream()).getReader();let rest='';
  for(;;){const {value,done}=await reader.read();if(done)break;const parts=(rest+value).split('\n');rest=parts.pop();for(const x of parts)onLine(x.replace(/\r$/,''));}
  if(rest)onLine(rest.replace(/\r$/,''));
}
// SDMX-CSV with labels: headers are "ID:Label", coded cells are "CODE: Label", and the dimensions sit between ACTION and
// TIME_PERIOD in key order. Every configured series must be found, otherwise the refresh fails instead of being partial.
async function collectBisBulk(cfg){
  const url=bisBulkUrl(cfg),host=new URL(url).hostname;let r;
  try{r=await fetch(url,{headers:{'User-Agent':'dcv-research-platform/1.0','Accept':'application/zip, */*'},signal:AbortSignal.timeout(90000)});}
  catch(e){throw new Error(`FETCH_FAILED:${host}:${String(e?.message||e).slice(0,120)}`);}
  if(!r.ok)throw new Error(`HTTP_${r.status}:${host}:bulk_csv`);
  if(Number(r.headers.get('content-length')||0)>BIS_BULK_MAX_BYTES)throw new Error('BIS_BULK_TOO_LARGE');
  const code=x=>String(x??'').split(':')[0].trim(),wanted=new Map((cfg.series||[]).map(s=>[s.key,s]));
  const areas=[...new Set([...wanted.keys()].map(k=>k.split('.')[1]).filter(Boolean))],out=[],found=new Set();
  const year=x=>String(x||'').slice(0,4);
  let header=null,ids=null,dims=null;
  await eachLine(await unzipFirstCsv(await r.arrayBuffer()),line=>{
    if(!header){header=line.replace(/^\uFEFF/,'');ids=(csvRecords(header)[0]||[]).map(code);const a=ids.indexOf('ACTION'),t=ids.indexOf('TIME_PERIOD');
      if(a<0||t<=a+1||!ids.includes('OBS_VALUE'))throw new Error('BIS_BULK_SCHEMA_MISMATCH');dims=[a+1,t];return;}
    if(!areas.some(x=>line.includes(x)))return;
    const cells=csvRecords(line)[0]||[],key=cells.slice(...dims).map(code).join('.'),s=wanted.get(key);if(!s)return;
    const row=Object.fromEntries(ids.map((id,i)=>[id,id==='OBS_VALUE'||id==='TIME_PERIOD'?String(cells[i]??'').trim():code(cells[i])])),period=sdmxPeriod(row),v=sdmxValue(row);
    if(!period||v==null||(cfg.start_period&&year(period)<year(cfg.start_period))||(cfg.end_period&&year(period)>year(cfg.end_period)))return;
    found.add(key);const payload={...row,_via:BIS_BULK_VIA};
    out.push({jurisdiction:s.jurisdiction||null,metric_code:s.metric_code||'bis.series',series_key:s.key,period,value_num:v,unit:sdmxUnit(row,s.unit_hint),dimensions:payload,payload});
  });
  const missing=[...wanted.keys()].filter(k=>!found.has(k));
  if(missing.length)throw new Error(`BIS_BULK_SERIES_NOT_FOUND:${missing.join(',')}`);
  return out;
}
// A file whose values contradict what the API already delivered must not replace it.
async function assertBulkMatchesStored(env,source,rows){
  const prior=new Map((await all(env.DB,`SELECT series_key,period,value_num FROM official_observations WHERE source_id=?`,[source.id])).map(x=>[`${x.series_key}|${x.period}`,Number(x.value_num)]));
  const overlap=rows.filter(x=>prior.has(`${x.series_key}|${x.period}`));if(!overlap.length)return;
  const same=overlap.filter(x=>{const p=prior.get(`${x.series_key}|${x.period}`);return Math.abs(p-x.value_num)<=1e-6*Math.max(1,Math.abs(p));}).length;
  if(same/overlap.length<0.5)throw new Error(`BIS_BULK_MISMATCH:${same}/${overlap.length}`);
}
async function collectBisWithFallback(env,cfg,source){
  try{return {rows:await collectBis(cfg),meta:{via:'sdmx_api'}};}
  catch(e){
    if(env.EXTERNAL_RUNTIME!=='github-actions'||!isTransientGatewayError(e))throw e;
    try{const rows=await collectBisBulk(cfg);await assertBulkMatchesStored(env,source,rows);return {rows,meta:{via:BIS_BULK_VIA,api_error:String(e?.message||e).slice(0,160)}};}
    catch(b){throw new Error(`${String(e?.message||e).slice(0,220)} | bulk: ${String(b?.message||b).slice(0,200)}`);}
  }
}
function ecbUrl(cfg,s){const q=new URLSearchParams({format:'csvdata'});if(cfg.start_period)q.set('startPeriod',cfg.start_period);if(cfg.end_period)q.set('endPeriod',cfg.end_period);return `https://data-api.ecb.europa.eu/service/data/SUP/${s.key}?${q}`;}
async function collectEcb(cfg){
  const parts=await Promise.all((cfg.series||[]).map(async s=>{const {text}=await responseText(ecbUrl(cfg,s),{...SDMX_FETCH,headers:{Accept:'text/csv'}});const out=[];for(const r of csvRows(text)){const period=sdmxPeriod(r),v=sdmxValue(r);if(!period||v==null)continue;out.push({jurisdiction:s.jurisdiction||pick(r,['REF_AREA'])||null,metric_code:s.metric_code||'ecb.sup.series',series_key:s.key,period,value_num:v,unit:sdmxUnit(r,s.unit_hint),dimensions:r,payload:r});}return out;}));
  return parts.flat();
}
function ecosItemListUrl(key,cfg){return `https://ecos.bok.or.kr/api/StatisticItemList/${encodeURIComponent(key)}/json/kr/1/1000/${encodeURIComponent(cfg.stat_code)}`;}
async function resolveEcosPeriods(key,cfg){
  if(cfg.end_period&&cfg.end_period!=='latest'&&cfg.start_period)return cfg;
  const {text}=await responseText(ecosItemListUrl(key,cfg));const j=parseJsonBody(text,'ECOS_ITEM');const res=ecosResult(j);if(res)throw new Error(`ECOS_ITEM:${res.CODE}:${res.MESSAGE}`);
  const rows=j.StatisticItemList?.row||[],hit=rows.find(r=>String(r.ITEM_CODE)===String(cfg.item_code1)&&String(r.CYCLE)===String(cfg.cycle))||rows.find(r=>String(r.ITEM_CODE)===String(cfg.item_code1));
  if(!hit)throw new Error(`ECOS_ITEM_NOT_FOUND:${cfg.stat_code}/${cfg.item_code1}/${cfg.cycle}`);return {...cfg,start_period:cfg.start_period||hit.START_TIME,end_period:cfg.end_period&&cfg.end_period!=='latest'?cfg.end_period:hit.END_TIME,item_name:hit.ITEM_NAME||cfg.item_name,unit_hint:hit.UNIT_NAME||cfg.unit_hint};
}
function ecosUrl(key,cfg){const seg=[cfg.stat_code,cfg.cycle,cfg.start_period,cfg.end_period,cfg.item_code1,cfg.item_code2,cfg.item_code3,cfg.item_code4].filter((x,i)=>i<4||(x!=null&&x!==''));return `https://ecos.bok.or.kr/api/StatisticSearch/${encodeURIComponent(key)}/json/kr/1/${Number(cfg.limit||1000)}/${seg.map(x=>encodeURIComponent(x)).join('/')}`;}
async function collectEcos(env,cfg){const key=secretValue(env,'ECOS_API_KEY');if(!key)throw new Error('ECOS_API_KEY_NOT_CONFIGURED');const resolved=await resolveEcosPeriods(key,cfg);const {text}=await responseText(ecosUrl(key,resolved));const j=parseJsonBody(text,'ECOS');const res=ecosResult(j);if(res)throw new Error(`ECOS:${res.CODE}:${res.MESSAGE}`);const rows=j.StatisticSearch?.row||[];const out=rows.map(r=>({jurisdiction:resolved.jurisdiction||'KR',metric_code:resolved.metric_code||`ecos.${r.STAT_CODE}`,series_key:[r.STAT_CODE,r.ITEM_CODE1,r.ITEM_CODE2,r.ITEM_CODE3,r.ITEM_CODE4].filter(Boolean).join(':'),period:String(r.TIME||''),value_num:num(r.DATA_VALUE),unit:String(r.UNIT_NAME||resolved.unit_hint||''),dimensions:r,payload:r})).filter(x=>x.period&&x.value_num!=null);return {rows:out,meta:{stat_code:resolved.stat_code,item_code:resolved.item_code1,item_name:resolved.item_name||null,cycle:resolved.cycle,start_period:resolved.start_period,end_period:resolved.end_period,total:out.length}};}
function xmlDecode(s=''){return String(s).replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;/g,"'");}
function xmlTag(block,tag){const m=String(block).match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`,'i'));return m?xmlDecode(m[1].trim()):'';}
function parseOpenFiscalXml(text){const root=String(text);const code=xmlTag(root,'CODE'),message=xmlTag(root,'MESSAGE'),total=Number(xmlTag(root,'list_total_count')||0);const rows=[...root.matchAll(/<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/gi)].map(m=>({ACNT_YR:xmlTag(m[1],'ACNT_YR'),BDG_FND_DIV_NM:xmlTag(m[1],'BDG_FND_DIV_NM'),ACNT_DIV_NM:xmlTag(m[1],'ACNT_DIV_NM'),SMOK_DIV_NM:xmlTag(m[1],'SMOK_DIV_NM'),SUM_NASS_TREV_BDG_AMT:xmlTag(m[1],'SUM_NASS_TREV_BDG_AMT')}));return {code,message,total,rows};}
function openFiscalUrl(key,cfg,year,page=1){const u=new URL(cfg.endpoint_url||'https://openapi.openfiscaldata.go.kr/OPFI156');u.searchParams.set(cfg.auth_query_name||'Key',key);u.searchParams.set('Type',cfg.response_type||'xml');u.searchParams.set('pIndex',String(page));u.searchParams.set('pSize',String(Math.min(1000,Number(cfg.page_size||1000))));u.searchParams.set('ACNT_YR',String(year));return u.toString();}
async function collectOpenFiscal(env,cfg){const key=secretValue(env,'OPENFISCAL_API_KEY');if(!key)throw new Error('OPENFISCAL_API_KEY_NOT_CONFIGURED');const nowY=new Date().getUTCFullYear(),years=cfg.account_year&&cfg.account_year!=='latest'?[Number(cfg.account_year)]:[nowY,nowY-1,nowY-2];let selected=null,meta=null;
  for(const y of years){const first=await responseText(openFiscalUrl(key,cfg,y,1),{timeoutMs:25000,retries:2});const parsed=parseOpenFiscalXml(first.text);if(parsed.code&&parsed.code!=='INFO-000'){if(parsed.code==='INFO-200'||/해당하는 데이터가 없습니다/.test(parsed.message))continue;throw new Error(`OPENFISCAL:${parsed.code}:${parsed.message}`);}if(!parsed.rows.length)continue;let rows=[...parsed.rows],page=1,size=Math.min(1000,Number(cfg.page_size||1000));while(rows.length<parsed.total){page++;if(page>100)throw new Error('OPENFISCAL_PAGINATION_LIMIT');const nxt=parseOpenFiscalXml((await responseText(openFiscalUrl(key,cfg,y,page),{timeoutMs:25000,retries:2})).text);if(nxt.code&&nxt.code!=='INFO-000')throw new Error(`OPENFISCAL:${nxt.code}:${nxt.message}`);if(!nxt.rows.length)break;rows.push(...nxt.rows);if(nxt.rows.length<size&&rows.length>=nxt.total)break;}selected=rows;meta={code:parsed.code||'INFO-000',message:parsed.message||'정상 처리되었습니다.',total:parsed.total||rows.length,year:String(y),pages:page};break;}
  if(!selected)throw new Error('OPENFISCAL:NO_DATA_FOR_LATEST_YEARS');const fields=cfg.series_key_fields||['BDG_FND_DIV_NM','ACNT_DIV_NM','SMOK_DIV_NM'];const rows=selected.map(r=>{const period=String(r.ACNT_YR||''),v=num(r.SUM_NASS_TREV_BDG_AMT);return {jurisdiction:cfg.jurisdiction||'KR',metric_code:cfg.metric_code||'openfiscal.revenue.structure',series_key:['OPFI156',...fields.map(k=>r[k]||'-')].join(':'),period,value_num:v,unit:cfg.unit||'source_reported',dimensions:r,payload:r};}).filter(x=>x.period&&x.value_num!=null);return {rows,meta:{...meta,fetched:rows.length}};}
function secretValue(env,name){let value=name?env[name]:null;if(!value)return value;value=String(value).trim().replace(/^["']|["']$/g,'').trim();if(!value)return null;try{return /%[0-9a-f]{2}/i.test(value)?decodeURIComponent(value):value;}catch{throw new Error('INVALID_KEY_ENCODING');}}

async function collectBojo(env,cfg){
  const key=secretValue(env,'BOJO_API_KEY');if(!key)throw new Error('BOJO_API_KEY_NOT_CONFIGURED');
  const u=new URL(cfg.endpoint_url);for(const [k,v] of Object.entries(cfg.query||{}))if(!u.searchParams.has(k))u.searchParams.set(k,String(v));
  u.searchParams.set('resultType','json');u.searchParams.set('serviceKey',key);const page=Number(cfg.sync_page||u.searchParams.get('pageNo')||1);u.searchParams.set('pageNo',String(page));
  const onWorker=env.COMPUTE_EXECUTOR==='hybrid'&&env.EXTERNAL_RUNTIME!=='github-actions';
  const {text}=await responseText(u.toString(),{timeoutMs:onWorker?15000:25000,retries:onWorker?0:2});const dg=dataGoKrError(text,u.hostname);if(dg)throw new Error('BOJO_API_ERROR:'+dg);if(text.trim().startsWith('<'))throw new Error('BOJO_XML_RESPONSE:check_key_and_JSON_access');
  const data=parseJsonBody(text,'BOJO'),response=data.response||data,code=response.header?.resultCode??data.resultCode;
  if(code!=null&&!['00','0','0000'].includes(String(code)))throw new Error('BOJO_API_ERROR:'+String(code));
  const body=response.body||response;let list=pathGet(data,cfg.rows_path);if(list==null)list=body.items?.item||body.items;
  if(list==null)throw new Error('BOJO_RESPONSE_SCHEMA_MISMATCH');list=Array.isArray(list)?list:[list];
  const rows=list.map(r=>{const fields=cfg.series_key_fields||['REALM_CODE','SECT_CODE'];const category=fields.map(k=>r[k]);const period=String(r[cfg.period_path||'BSNSYEAR']||'');const value=num(r[cfg.value_path||'BGAMT']);if(category.some(x=>x==null||x==='')||!period||value==null)throw new Error('BOJO_ROW_SCHEMA_MISMATCH');return{jurisdiction:'KR',metric_code:cfg.metric_code||'bojo.budget.by_sector',series_key:['T_OPD_PRMSCT_SBBGST',...category].join(':'),period,value_num:value,unit:cfg.unit||'source_reported_budget_unit',dimensions:r,payload:r};});
  const total=Number(body.totalCount),size=Number(body.numOfRows||cfg.query?.numOfRows||10);const partial=Number.isFinite(total)&&page*size<total;
  if(partial&&page>=500)throw new Error('BOJO_PAGINATION_LIMIT');return {rows,nextPage:partial?page+1:null,partial,meta:{page,total_rows:Number.isFinite(total)?total:null,page_rows:rows.length}};
}
async function collectConfigurable(env,connector,cfg){
  if(!cfg.endpoint_url)throw new Error('CONFIG_REQUIRED:endpoint_url');const u=new URL(cfg.endpoint_url);const sec=secretValue(env,connector.secret_name);if(connector.requires_secret&&!sec)throw new Error(`${connector.secret_name}_NOT_CONFIGURED`);if(sec&&cfg.auth_query_name)u.searchParams.set(cfg.auth_query_name,sec);
  for(const [k,v] of Object.entries(cfg.query||{}))u.searchParams.set(k,String(v));const {text,ct}=await responseText(u.toString(),{headers:cfg.headers||{}});let rows=[];
  if(ct.includes('json')||text.trim().startsWith('{')||text.trim().startsWith('[')){const j=JSON.parse(text);const a=pathGet(j,cfg.rows_path);rows=Array.isArray(a)?a:[a??j];}else rows=csvRows(text);
  return rows.map((r,i)=>{const raw=pathGet(r,cfg.value_path||'value'),v=num(raw),period=String(pathGet(r,cfg.period_path||'period')||pathGet(r,'year')||pathGet(r,'date')||i);return{jurisdiction:cfg.jurisdiction||'KR',metric_code:cfg.metric_code||connector.id,series_key:cfg.series_key||connector.id,period,value_num:v,value_text:v==null?String(raw??''):null,unit:cfg.unit||String(pathGet(r,cfg.unit_path||'unit')||''),dimensions:r,payload:r};}).filter(x=>x.period);
}

export async function enableOfficialConnector(env,projectId,connectorId,config={}){
  const d=OFFICIAL_CONNECTORS[connectorId];if(!d)throw new Error('unknown_connector');const ts=nowIso(),merged={...d.default_config,...config};
  const sourceEnabled=merged.status==='CONFIG_REQUIRED'?0:1;
  await run(env.DB,`INSERT INTO project_case_layers(project_id,layer_code,case_name,description,enabled,status,created_at,updated_at) VALUES(?,?,?,?,1,'configured',?,?) ON CONFLICT(project_id,layer_code) DO UPDATE SET enabled=1,updated_at=excluded.updated_at`,[projectId,d.case_layer,d.case_layer==='A'?'Case A · Public Payment / CBDC':'Case B · Fiscal / Subsidy Payment',d.case_layer==='A'?'CBDC·지급결제 외부검증 계층':'국고금·보조금 지급정지 일반화 계층',ts,ts]);
  const ex=await one(env.DB,`SELECT id FROM data_sources WHERE project_id=? AND connector_id=?`,[projectId,connectorId]);if(ex){await run(env.DB,`UPDATE data_sources SET name=?,kind='official_connector',url=?,case_layer=?,data_role=?,config_json=?,enabled=?,cadence_minutes=?,last_fetched_at=NULL,last_status=NULL,next_fetch_at=? WHERE id=?`,[d.name,d.url,d.case_layer,d.data_role,JSON.stringify(merged),sourceEnabled,d.cadence_minutes,sourceEnabled?ts:null,ex.id]);return{id:ex.id,updated:true,config_status:merged.status||'READY'};}
  const id=uid('source');await run(env.DB,`INSERT INTO data_sources(id,project_id,name,kind,url,method,headers_json,mapping_json,enabled,cadence_minutes,created_at,connector_id,case_layer,data_role,config_json,last_record_count,next_fetch_at,coverage_json) VALUES(?,?,?,?,?,'GET','{}','{}',?, ?,?,?,?,?,?,0,?,'{}')`,[id,projectId,d.name,'official_connector',d.url,sourceEnabled,d.cadence_minutes,ts,d.id,d.case_layer,d.data_role,JSON.stringify(merged),sourceEnabled?ts:null]);await audit(env,projectId,'user','official_source.enabled','data_source',id,{connector_id:d.id,case_layer:d.case_layer,data_role:d.data_role,config_status:merged.status||'READY'});return{id,created:true,config_status:merged.status||'READY'};
}

// The API and the bulk file describe one observation with different metadata columns. Switching between them is not new
// evidence, so an unchanged value and unit is left untouched.
const bulkMarked=json=>String(json||'').includes(`"_via":"${BIS_BULK_VIA}"`);
async function upsertObservations(env,projectId,source,rows){
  if(!rows.length)return 0;const ts=nowIso();
  // D1 N+1 제거: incoming row마다 SELECT 1회 + UPSERT 1회를 수행하던 구조를 source 단위 1회 prefetch + 변경행 batch write로 변경.
  const existing=await all(env.DB,`SELECT series_key,period,jurisdiction,metric_code,value_num,value_text,unit,payload_json FROM official_observations WHERE source_id=?`,[source.id]);
  const keyOf=x=>`${x.series_key}|${x.period}|${String(x.jurisdiction??'')}|${x.metric_code}`;
  const prior=new Map(existing.map(x=>[keyOf(x),x])),stmts=[];
  for(const x0 of rows){const x={...x0,jurisdiction:String(x0.jurisdiction??'')},payload=JSON.stringify(x.payload||{}),vtext=x.value_text??null,p=prior.get(keyOf(x));
    if(p&&Number(p.value_num)===Number(x.value_num)&&String(p.value_text??'')===String(vtext??'')&&String(p.unit??'')===String(x.unit??'')&&(String(p.payload_json??'')===payload||bulkMarked(p.payload_json)!==bulkMarked(payload)))continue;
    stmts.push(env.DB.prepare(`INSERT INTO official_observations(id,project_id,source_id,connector_id,case_layer,jurisdiction,metric_code,series_key,period,value_num,value_text,unit,dimensions_json,payload_json,observed_at,fetched_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,series_key,period,jurisdiction,metric_code) DO UPDATE SET value_num=excluded.value_num,value_text=excluded.value_text,unit=excluded.unit,dimensions_json=excluded.dimensions_json,payload_json=excluded.payload_json,observed_at=excluded.observed_at,fetched_at=excluded.fetched_at`).bind(uid('offobs'),projectId,source.id,source.connector_id,source.case_layer,x.jurisdiction,x.metric_code,x.series_key,x.period,x.value_num,vtext,x.unit||'',JSON.stringify(x.dimensions||{}),payload,x.period,ts));
  }
  for(let i=0;i<stmts.length;i+=80)await env.DB.batch(stmts.slice(i,i+80));
  return stmts.length;
}

export async function collectOfficialSource(env,projectId,source){
  const d=OFFICIAL_CONNECTORS[source.connector_id];if(!d)throw new Error(`unknown_connector:${source.connector_id}`);const cfg=safeJson(source.config_json,d.default_config),runId=uid('sync'),started=nowIso();const claim=await run(env.DB,`INSERT INTO official_source_sync_runs(id,project_id,source_id,connector_id,case_layer,started_at,status)
    SELECT ?,?,?,?,?,?,'running' WHERE NOT EXISTS(SELECT 1 FROM official_source_sync_runs WHERE project_id=? AND source_id=? AND status='running' AND started_at>?)`,[runId,projectId,source.id,d.id,d.case_layer,started,projectId,source.id,new Date(Date.now()-300000).toISOString()]);
  if(!Number(claim.meta?.changes||0))return {inserted:0,fetched:0,changed:0,skipped:'collection_in_flight',connector_id:d.id,case_layer:d.case_layer};
  try{let rows=[],pack=null;if(d.id==='bojo_openapi'&&cfg.endpoint_url?.includes('/T_OPD_PRMSCT_SBBGST')){pack=await collectBojo(env,cfg);rows=pack.rows;}else if(d.id==='bis_cpmi'){pack=await collectBisWithFallback(env,cfg,source);rows=pack.rows;}else if(d.id==='ecb_supervisory')rows=await collectEcb(cfg);else if(d.id==='bok_ecos'){pack=await collectEcos(env,cfg);rows=pack.rows;}else if(d.id==='openfiscal'){pack=await collectOpenFiscal(env,cfg);rows=pack.rows;}else rows=await collectConfigurable(env,d,cfg);if(!rows.length)throw new Error('NO_DATA_ROWS:check_series_key_and_period');const changed=await upsertObservations(env,projectId,source,rows);
    // A paged Bojo response contains only one page; coverage must describe all
    // unique observations accumulated in D1, not the latest page's ten rows.
    const bojoCoverage=d.id==='bojo_openapi'?await one(env.DB,`SELECT COUNT(*) rows,COUNT(DISTINCT metric_code) metrics,MIN(period) first_period,MAX(period) last_period FROM official_observations WHERE source_id=?`,[source.id]):null;
    const mapping=(d.id==='bis_cpmi'||d.id==='ecb_supervisory')?await refreshOfficialMappings(env,projectId,d.id):{updated:0,mappings:[]};await run(env.DB,`UPDATE official_source_sync_runs SET completed_at=?,status='ok',fetched_rows=?,changed_rows=?,detail_json=? WHERE id=?`,[nowIso(),rows.length,changed,JSON.stringify({connector_id:d.id,connector_meta:pack?.meta||null,mapping_updated:mapping.updated,mappings:mapping.mappings.map(x=>({key:x.mapping_key,status:x.status,period:x.period,value:x.value}))}),runId]);{
      const ts=nowIso(),periods=rows.map(x=>String(x.period||'')).filter(Boolean).sort();
      const coverage=bojoCoverage||{rows:rows.length,metrics:new Set(rows.map(x=>x.metric_code)).size,first_period:periods[0]||null,last_period:periods.at(-1)||null,...(pack?.meta?.via?{via:pack.meta.via}:{})};
      const bojo=d.id==='bojo_openapi',partial=bojo&&!!pack?.partial;
      // One write commits cursor, coverage and cadence together. Partial pages never mark a
      // full refresh complete; an earlier successful refresh timestamp is retained.
      await run(env.DB,`UPDATE data_sources SET config_json=CASE WHEN ? THEN ? ELSE config_json END,
        last_fetched_at=CASE WHEN ? THEN last_fetched_at ELSE ? END,last_status=?,last_record_count=?,coverage_json=?,
        next_fetch_at=CASE WHEN ? THEN ? ELSE strftime('%Y-%m-%dT%H:%M:%fZ',datetime(?,'+' || cadence_minutes || ' minutes')) END WHERE id=?`,
        [bojo?1:0,JSON.stringify({...cfg,sync_page:pack?.nextPage||1}),partial?1:0,ts,partial?'partial:resume_next_page':'ok',Number(coverage.rows||0),JSON.stringify(coverage),partial?1:0,ts,ts,source.id]);
    }return{inserted:changed,fetched:rows.length,changed,partial:!!pack?.partial,connector_id:d.id,case_layer:d.case_layer,mapping,meta:pack?.meta||null};}
  catch(e){
    const transient=isTransientGatewayError(e),cached=Number(source.last_record_count||0)>0;
    // Never mark a failed refresh as success. Previous observations and coverage remain untouched.
    const state=transient?(cached?'degraded:upstream_unavailable':'retry:upstream_unavailable'):`error:${String(e).slice(0,120)}`;
    await run(env.DB,`UPDATE official_source_sync_runs SET completed_at=?,status='error',error_text=?,detail_json=? WHERE id=?`,[nowIso(),String(e).slice(0,500),JSON.stringify({runtime:env.EXTERNAL_RUNTIME||'worker',retry_after_minutes:Math.min(Number(source.cadence_minutes||30),30),cached}),runId]);
    await run(env.DB,`UPDATE data_sources SET last_status=?,next_fetch_at=strftime('%Y-%m-%dT%H:%M:%fZ',datetime(?,'+' || MIN(cadence_minutes,30) || ' minutes')) WHERE id=?`,[state,nowIso(),source.id]);
    // Preserve the real failure in the sync audit, while giving collection callers a recoverable result.
    if(transient)return {inserted:0,fetched:0,changed:0,partial:false,degraded:true,cached,connector_id:d.id,case_layer:d.case_layer,error:explainConnectorError(e)};
    throw e;
  }
}

// Cloudflare 522 is an upstream connection timeout, not a bad API key or invalid stored observation.
// Keep historical coverage and expose a recoverable, explicitly stale state without pretending the refresh succeeded.
function isTransientGatewayError(error){
  return /(?:HTTP_(?:408|429|500|502|503|504|520|521|522|523|524|525|526)\b|FETCH_TIMEOUT:|FETCH_FAILED:)/.test(String(error?.message||error||''));
}

const ERROR_HINTS=[
  [/_NOT_CONFIGURED/,'secret_missing','API 키 시크릿이 Worker에 설정되지 않았습니다. `wrangler secret put <KEY_NAME>` 또는 Cloudflare 대시보드 > Settings > Variables and Secrets 에서 등록 후 재배포하세요.'],
  [/ECOS(?:_ITEM)?:(?:ERROR-100|INFO-100)/,'invalid_api_key','ECOS 인증키가 유효하지 않습니다. 키 값(공백·따옴표 포함 여부)과 ECOS 인증키 발급 상태를 확인하세요.'],
  [/ECOS(?:_ITEM)?:INFO-200/,'no_data','해당 통계표·항목·기간에 데이터가 없습니다. stat_code / item_code1 / cycle / start_period 를 확인하세요.'],
  [/ECOS(?:_ITEM)?:ERROR-(?:101|102|200|300|301|400|600)/,'bad_request','ECOS 요청 파라미터가 올바르지 않습니다. 통계표코드·주기(cycle)·기간 형식(M=YYYYMM, D=YYYYMMDD)을 확인하세요.'],
  [/ECOS(?:_ITEM)?:(?:ERROR-500|ERROR-601|ERROR-602)/,'upstream_error','ECOS 서버 오류 또는 호출 한도 초과입니다. 잠시 후 다시 시도하세요.'],
  [/ECOS_ITEM_NOT_FOUND/,'item_not_found','StatisticItemList에서 해당 item_code1/cycle 조합을 찾지 못했습니다. ECOS 통계표의 항목코드와 주기를 확인하세요.'],
  [/NON_JSON_RESPONSE|EMPTY_RESPONSE/,'non_json_response','상대 서버가 JSON이 아닌 응답(HTML/XML/빈 응답)을 반환했습니다. 인증키, 접근 차단 또는 점검 여부를 확인하세요.'],
  [/FETCH_TIMEOUT:data-api\.ecb\.europa\.eu/,'timeout_ecb','ECB 서버가 재시도 후에도 응답하지 않았습니다. ECB 데이터 API가 느리거나 Cloudflare Worker의 접속을 지연시키는 경우입니다. 브라우저에서 아래 URL이 바로 열리는지 확인하세요: https://data-api.ecb.europa.eu/service/data/SUP/Q.B01.W0._Z.I3017._T.SII._Z._Z._Z.PCT.C?format=csvdata&startPeriod=2015-Q1 — 열린다면 Worker 접속 차단이므로 GitHub Actions 러너로 수집하세요(Actions 탭 → Run workflow). 이 소스는 30분 뒤 자동 재시도됩니다.'],
  [/FETCH_TIMEOUT/,'timeout','상대 서버 응답이 제한 시간(재시도 포함) 내에 오지 않았습니다. 잠시 후 다시 시도하세요.'],
  [/FETCH_FAILED/,'network_error','상대 서버에 연결하지 못했습니다(Cloudflare Worker 외부 호출 실패). 도메인 차단/일시 장애 여부를 확인하세요.'],
  [/DATAGO\[APPLICATION_ERROR/,'datago_application_error','공공데이터포털 게이트웨이/기관 API 내부 오류(코드 01)입니다. 요청 형식은 명세와 일치하므로 상대 서버의 일시 장애일 가능성이 큽니다. 자동으로 3회 재시도했고 30분 뒤 이어서 다시 수집합니다. 반복되면 같은 조회를 bsnsyear=2021 등 다른 연도로 테스트해 연도별 문제인지 확인하고, 계속되면 활용지원센터(1566-0025, opendata_help@nia.or.kr)에 문의하세요.'],
  [/DATAGO\[SERVICETIMEOUT_ERROR/,'datago_timeout','기관 API 응답 시간이 초과되었습니다(코드 05). 잠시 후 자동 재시도됩니다.'],
  [/DATAGO\[INVALID_REQUEST_PARAMETER_ERROR/,'datago_bad_param','요청 파라미터가 올바르지 않습니다(코드 10). bsnsyear(사업연도 4자리), numOfRows, pageNo, resultType=json 설정을 확인하세요.'],
  [/DATAGO\[(?:SERVICE_KEY_IS_NOT_REGISTERED_ERROR|SERVICE_KEY_IS_NULL)/,'datago_key_invalid','등록되지 않았거나 비어 있는 인증키입니다(코드 30/20). 공공데이터포털의 일반 인증키(Decoding)를 BOJO_API_KEY로 다시 등록하고, 해당 API(국고보조금 정보)의 활용신청 승인 여부를 확인하세요.'],
  [/DATAGO\[(?:SERVICE_ACCESS_DENIED_ERROR|PERMISSION_DENIED)/,'datago_access_denied','이 API에 대한 이용 권한이 없습니다(코드 20). 공공데이터포털에서 "기획예산처_국고보조금 정보" 활용신청 및 승인 상태를 확인하세요.'],
  [/DATAGO\[DEADLINE_HAS_EXPIRED_ERROR/,'datago_key_expired','인증키 사용 기한이 만료되었습니다(코드 31). 공공데이터포털에서 이용 기간을 갱신하세요.'],
  [/DATAGO\[LIMITED_NUMBER_OF_SERVICE_REQUESTS/,'datago_rate_limited','호출 허용량(일/초당)을 초과했습니다(코드 22/23). 잠시 후 또는 호출량 초기화 후 다시 시도하세요.'],
  [/HTTP_(401|403)/,'forbidden','인증 실패 또는 접근 차단입니다. API 키와 서비스 이용 승인 상태를 확인하세요.'],
  [/HTTP_(429)/,'rate_limited','호출 한도를 초과했습니다. 잠시 후 다시 시도하세요.'],
  [/\| bulk: /,'upstream_and_bulk_unavailable','원격 통계 API와 공식 bulk 파일을 모두 읽지 못했습니다. 기존 수집 데이터는 유지되며 자동으로 다시 시도합니다.'],
  [/HTTP_522/,'upstream_timeout','원격 API 연결 시간 초과(HTTP 522)입니다. 기존 수집 데이터는 유지되며 GitHub Actions 러너가 이어서 수집합니다.'],
  [/HTTP_5\d\d/,'upstream_error','상대 서버 오류입니다. 잠시 후 다시 시도하세요.'],
  [/OPENFISCAL:/,'openfiscal_error','열린재정 API가 오류를 반환했습니다. 인증키(Key)와 ACNT_YR 설정을 확인하세요.'],
  [/INVALID_KEY_ENCODING/,'invalid_key_encoding','API 키의 퍼센트 인코딩이 잘못되었습니다. 원본 키 문자열을 그대로 다시 등록하세요.'],
  [/unknown_connector|connector_test_not_supported/,'unsupported','지원하지 않는 커넥터 테스트입니다.']
];
export function explainConnectorError(e){
  const msg=String(e?.message||e||'unknown_error').replace(/^Error:\s*/,'');
  const hit=ERROR_HINTS.find(([re])=>re.test(msg));
  return {error:msg,code:hit?hit[1]:'unexpected_error',hint:hit?hit[2]:'예상하지 못한 오류입니다. 메시지를 확인하고 Cloudflare 로그(wrangler tail)를 참고하세요.'};
}
// Never throws: the API route must always answer with JSON so the UI can show the real cause instead of a bare HTTP 500.
export async function testOfficialConnectorSafe(env,connectorId,config={}){
  try{return await testOfficialConnector(env,connectorId,config);}
  catch(e){return {ok:false,connector_id:connectorId,...explainConnectorError(e)};}
}

// Official connectors are light, I/O-bound HTTP pulls. Running them on the Worker keeps them independent of the
// GitHub Actions runner (hybrid mode queues `collect_project` for Actions only; when Actions is not dispatched the
// sources used to sit at QUEUED_OR_NOT_FETCHED forever). `force` ignores next_fetch_at (manual "collect now").
export async function collectDueOfficialSources(env,{projectId=null,limit=2,force=false,budgetMs=40000}={}){
  const now=nowIso(),where=["kind='official_connector'",'enabled=1'],binds=[];
  if(projectId){where.push('project_id=?');binds.push(projectId);}
  where.push('project_id NOT IN (SELECT id FROM projects WHERE human_freeze=1)'); // v0.10.12 human freeze
  if(!force){where.push("COALESCE(next_fetch_at,'1970-01-01T00:00:00.000Z')<=?");binds.push(now);}
  // On gateway failure the Actions runner gets the next due window before the Worker tries again: it leaves from another
  // network and, for BIS, can use the bulk file. If Actions is unavailable the inline retry resumes after ten minutes.
  if(!force&&env.COMPUTE_EXECUTOR==='hybrid'&&env.EXTERNAL_RUNTIME!=='github-actions'){
    where.push("(COALESCE(last_status,'') NOT IN ('retry:upstream_unavailable','degraded:upstream_unavailable') OR julianday(next_fetch_at)<=julianday(?))");binds.push(new Date(Date.now()-600000).toISOString());
  }
  const order=force?"COALESCE(last_fetched_at,'') ASC,id":"COALESCE(next_fetch_at,'1970-01-01T00:00:00.000Z'),id";
  const sources=await all(env.DB,`SELECT * FROM data_sources WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`,[...binds,Math.max(1,Math.min(8,Number(limit)||2))]);
  const attempted=[],t0=Date.now();
  for(const src of sources){
    if(attempted.length&&Date.now()-t0>budgetMs){attempted.push({connector_id:src.connector_id,project_id:src.project_id,ok:null,skipped:'time_budget'});continue;}
    try{const r=await collectOfficialSource(env,src.project_id,src);attempted.push({connector_id:src.connector_id,project_id:src.project_id,ok:r.skipped?null:!r.degraded,skipped:r.skipped||undefined,degraded:!!r.degraded,cached:!!r.cached,fetched:r.fetched,inserted:Number(r.inserted||0),partial:!!r.partial,...(r.error?{error:r.error}: {})});}
    catch(e){attempted.push({connector_id:src.connector_id,project_id:src.project_id,ok:false,...explainConnectorError(e)});}
  }
  // Hand failed upstreams to Actions as an explicit job. Waiting for its scheduler to notice a due source never worked,
  // because the five-minute Worker sweep always reached the source first and moved next_fetch_at again.
  if(env.COMPUTE_EXECUTOR==='hybrid'&&env.EXTERNAL_RUNTIME!=='github-actions'){
    const failed=new Map();
    for(const x of attempted)if(x.degraded)failed.set(x.project_id,[...(failed.get(x.project_id)||[]),x.connector_id]);
    for(const [pid,ids] of failed)for(const id of ids){
      try{await enqueueMany(env,pid,'collect_project',[{refresh:true,handoff:'worker_gateway_error',connector_ids:[id]}],24);for(const x of attempted)if(x.project_id===pid&&x.connector_id===id)x.handed_off=true;}catch(_){}
    }
  }
  return {attempted,processed:attempted.filter(x=>x.ok!==null).length};
}

export async function testOfficialConnector(env,connectorId,config={}){
  const d=OFFICIAL_CONNECTORS[connectorId];if(!d)throw new Error('unknown_connector');const cfg={...d.default_config,...config};let pack,rows;
  if(connectorId==='bok_ecos'){pack=await collectEcos(env,cfg);rows=pack.rows;}
  else if(connectorId==='openfiscal'){pack=await collectOpenFiscal(env,cfg);rows=pack.rows;}
  else if(connectorId==='bojo_openapi'&&cfg.endpoint_url?.includes('/T_OPD_PRMSCT_SBBGST')){pack=await collectBojo(env,cfg);rows=pack.rows;}
  else if(connectorId==='bis_cpmi'||connectorId==='ecb_supervisory'){const t0=Date.now();rows=connectorId==='bis_cpmi'?await collectBis(cfg):await collectEcb(cfg);pack={meta:{elapsed_ms:Date.now()-t0,series:(cfg.series||[]).length}};}
  else throw new Error('connector_test_not_supported');
  const periods=rows.map(x=>String(x.period||'')).filter(Boolean).sort();return {ok:true,connector_id:connectorId,fetched:rows.length,first_period:periods[0]||null,last_period:periods.at(-1)||null,metrics:[...new Set(rows.map(x=>x.metric_code))],meta:pack?.meta||null};
}

export async function officialSourceStatus(env,projectId){
  // Three dashboard reads are independent; batch them to one D1 round-trip.
  const b=await env.DB.batch([
    env.DB.prepare(`SELECT * FROM project_case_layers WHERE project_id=? ORDER BY layer_code`).bind(projectId),
    env.DB.prepare(`SELECT id,name,connector_id,case_layer,data_role,enabled,last_fetched_at,last_status,last_record_count,config_json,coverage_json,next_fetch_at FROM data_sources WHERE project_id=? AND connector_id IS NOT NULL ORDER BY case_layer,created_at`).bind(projectId),
    env.DB.prepare(`SELECT source_id,status,error_text,started_at FROM official_source_sync_runs WHERE project_id=? AND id IN (SELECT id FROM official_source_sync_runs r2 WHERE r2.project_id=official_source_sync_runs.project_id AND r2.source_id=official_source_sync_runs.source_id ORDER BY r2.started_at DESC LIMIT 1)`).bind(projectId)
  ]);
  const lastRun=new Map(((b[2]?.results)||[]).map(x=>[x.source_id,x]));
  let layers=b[0]?.results||[],sources=b[1]?.results||[];
  const mappings=await getOfficialMappings(env,projectId);
  let pipeline=null;
  try{
    const q=await env.DB.prepare(`SELECT COUNT(*) n,MIN(created_at) oldest FROM jobs WHERE project_id=? AND type='collect_project' AND status='queued'`).bind(projectId).first();
    const hybrid=String(env.COMPUTE_EXECUTOR||'')==='hybrid',gh=hybrid?await githubRunnerStatus(env):null;
    pipeline={executor:env.COMPUTE_EXECUTOR||'cloudflare',collect_jobs_queued:Number(q?.n||0),oldest_queued_at:q?.oldest||null,github_actions_configured:gh?gh.configured:null,github_runner_active:gh?gh.runner_active:null,github_last_completed_at:gh?gh.last_completed_at:null};
  }catch{pipeline=null;}
  return{layers,mappings,pipeline,sources:sources.map(s=>{const config=safeJson(s.config_json,{}),coverage={rows:Number(s.last_record_count||0),metrics:0,...safeJson(s.coverage_json,{})},d=OFFICIAL_CONNECTORS[s.connector_id];const configMissing=['openfiscal','bojo_openapi'].includes(s.connector_id)&&!config.endpoint_url,secretConfigured=!d?.requires_secret||!!secretValue(env,d?.secret_name);const lr=lastRun.get(s.id),lastError=lr?.status==='error'&&s.last_status!=='ok'?explainConnectorError(lr.error_text):null;return {...s,config,last_error:lastError,using_cached_data:String(s.last_status||'').startsWith('degraded:'),readiness:configMissing?'CONFIG_REQUIRED':!s.enabled?'DISABLED':!secretConfigured?'SECRET_MISSING':s.last_status||(lastError?`LAST_RUN_ERROR:${lastError.code}`:'QUEUED_OR_NOT_FETCHED'),requires_secret:!!d?.requires_secret,secret_name:d?.secret_name||null,secret_configured:secretConfigured,coverage};})};
}

// Pure/internal hooks for regression tests; not used by API routing.
export const __test={upsertObservations,parseOpenFiscalXml,collectOpenFiscal,collectEcos};
