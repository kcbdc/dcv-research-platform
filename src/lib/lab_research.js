// Evidence-facing deterministic checks; no AI-generated quantitative values are accepted as evidence.
import {one,all,run,enqueueOnce} from './db.js';
import {sha256Hex,stableStringify,safeJson,nowIso} from './util.js';
import {readHumanAnalysis} from './human_analysis.js';
import {MANUSCRIPT_SECTIONS} from './lab_policy.js';
import {clusterBootstrap} from './reviewer.js';
import {boundarySummary,queueBoundaryStudy,attachBoundaryHuman} from './human_boundary.js';

export async function readLabResearch(env,p){
 const id=p.id,cycle=Number(p.research_cycle),rev=Number(p.evidence_revision);
 const row=await one(env.DB,'SELECT id,model_json FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1',[id,cycle,rev]);
 const m=safeJson(row?.model_json,{});
 const analysis=await readHumanAnalysis(env,id,{model:row}),rows=analysis.rows;
 if(analysis.frozen&&await sha256Hex(stableStringify({projectId:id,metadata:analysis.metadata,rows}))!==analysis.id)throw Error('lab_human_snapshot_integrity_failure');
 const correct=rows.filter(r=>Number(r.ai_correct)===1),wrong=rows.filter(r=>Number(r.ai_correct)===0);
 const ca=correct.filter(r=>Number(r.human_accept)===1).length,wa=wrong.filter(r=>Number(r.human_accept)===1).length;
 const participants=new Set(rows.map(r=>r.participant_hash)).size,H=correct.length&&wrong.length?ca/correct.length-wa/wrong.length:null;
 const bootstrap=participants>=2&&correct.length&&wrong.length?clusterBootstrap(rows,Math.max(300,Math.min(1000,Number(m.cluster_bootstrap?.B||300))),Number(m.cluster_bootstrap?.seed||20261004)):null;
 const modelMatch=!analysis.frozen?null:m.fit_status==='FITTED'&&Number(m.n)===rows.length&&Number(m.participants)===participants&&H!==null&&Math.abs(Number(m.discrimination_delta)-H)<1e-12;
 const human={n:rows.length,participants,appropriate:ca+wrong.length-wa,correct_n:correct.length,wrong_n:wrong.length,correct_accept:correct.length?ca/correct.length:null,false_accept:wrong.length?wa/wrong.length:null,H,cluster_ci:bootstrap?.ci95?.discrimination_delta||null,model_id:row?.id||null,analysis_snapshot_id:analysis.id,frozen:analysis.frozen,model_match:modelMatch,fit_status:m.fit_status||'NOT_FITTED',performance_status:m.performance_status||'NOT_EVALUATED',deployment_eligible:m.deployment_eligible===true,pool:analysis.metadata?.pool||null,exclusion_flags:analysis.metadata?.exclusion_flags||[],scope:'Common eligible human-analysis population; independent aggregate arithmetic, same cluster-bootstrap implementation; not independent GLMM.'};
 const outcomeRow=await one(env.DB,'SELECT outcome_json FROM research_outcomes WHERE project_id=? AND research_cycle=? AND evidence_revision=?',[id,cycle,rev]);
 const study=await one(env.DB,'SELECT study_hash FROM boundary_studies WHERE project_id=? AND research_cycle=? ORDER BY (evidence_revision=?) DESC,created_at DESC,study_hash LIMIT 1',[id,cycle,rev]);
 let boundary=null;
 if(study){
  const b=await boundarySummary(env,id,study.study_hash);
  boundary={hash:b.hash,cycle:b.spec.cycle,revision:b.spec.revision,source_scope_current:b.source_scope_current,status:b.status,progress:{completed:b.progress.completed,total:b.progress.total},profiles:b.profiles,integrated:b.integrated,hypotheses:b.hypotheses,environment:b.environment,missing_environment:b.missing_environment,execution_code_revision:b.execution_code_revision,human:b.human,scope:b.scope};
 }
 return {human,outcome:safeJson(outcomeRow?.outcome_json,null),boundary};
}

const precision=x=>Number.isFinite(x)?String(Number(x.toFixed(8))):'unavailable';
export function makeResearchClaims(s){
 const h=s.human||{},b=s.research?.boundary,o=s.research?.outcome,c=s.diagnostics?.counts||{};
 const claims={};
 const add=(key,value,source,scope)=>{claims[key]={value,source,scope};};
 for(const [k,v] of Object.entries(c))add('candidate_'+k,String(v),'project_cycle_stats','Cycle-wide candidate classification; not a population estimate.');
 for(const k of ['participants','n','correct_n','wrong_n','correct_accept','false_accept','H'])if(h[k]!=null)add('human_'+k,precision(h[k]),h.analysis_snapshot_id||'live eligible human analysis','Observed eligible sample; not a causal effect.');
 if(h.cluster_ci){add('human_H_lo',precision(h.cluster_ci.lo),h.analysis_snapshot_id||'eligible analysis','Participant cluster bootstrap');add('human_H_hi',precision(h.cluster_ci.hi),h.analysis_snapshot_id||'eligible analysis','Participant cluster bootstrap');}
 add('human_performance',h.performance_status||'NOT_EVALUATED',h.model_id||'no fitted model','Performance gate, not research completion.');
 if(o)add('research_status',o.status,'research_outcomes','Research completion, not deployment approval.');
 if(b&&b.source_scope_current){add('boundary_status',b.status,b.hash,'Registered simulation, not observed outcomes.');
  for(const [k,v] of Object.entries(b.integrated||{}))for(const field of ['pass','fail','hold','lower','upper'])if(v[field]!=null)add(k+'_'+field,precision(v[field]),b.hash,'Finite registered grid; simulated, conditional on available environments.');
  for(const [k,v] of Object.entries(b.hypotheses||{}))add(k+'_verdict',v.status,b.hash,'Registered contrast, not a policy decision.');
 }
 return claims;
}

// Machine-readable claims are rendered by the server; all other prose remains a draft.
// Fail closed for literal numbers, causal and approval assertions; DOI markers are validated separately.
export function auditLabNarrative(output,claims){
 const refs=new Set(),violations=[];
 const scrub=(s,path)=>{
  let t=s.replace(/\[SRC:[^\]]+\]/g,'[LITERATURE]').replace(/https?:\/\/[^\s)\]]+/g,'[URL]');
  t=t.replace(/\[EVID:([A-Za-z0-9_]+)\]/g,(_,k)=>{if(!Object.hasOwn(claims,k))violations.push(path+': unknown evidence '+k);else refs.add(k);return '[EVIDENCE]';});
  t=t.replace(/^\s*\d+[.)]\s+/gm,'').replace(/\bHB?[1-8]\b/g,'[CONDITION]').replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,'[EMAIL]');
  if(/(?:\b\d+(?:[.,]\d+)*\s*(?:%|percent|participants?|trials?|observations?|p\s*[-=<>]|percentage)|\bp\s*[<=>]\s*\d|\b(?:effect size|confidence interval|odds ratio|sample size)\s*(?:of|=|:)\s*\d|\b\d+(?:\.\d+)?\s*(?:fold|times)\b)/i.test(t))violations.push(path+': unlinked quantitative assertion');
  if(/(?:^|[^A-Za-z0-9_])[-+]?\d+(?:[.,]\d+)*(?=$|[^A-Za-z0-9_])/m.test(t))violations.push(path+': literal number outside registered evidence token');
  if(/\b(?:established|proved|demonstrated|confirmed|shows?|found)\b[^.!?\n]{0,70}\bcausal\b|\bcausally (?:improved|reduced|increased)\b|\b(?:journal accepted|approved for deployment|deployment is approved)\b/i.test(t))violations.push(path+': forbidden causal or approval assertion');
 };
 const walk=(v,path)=>{if(typeof v==='string')scrub(v,path);else if(Array.isArray(v))v.forEach((x,i)=>walk(x,path+'.'+i));else if(v&&typeof v==='object')for(const [k,x] of Object.entries(v))walk(x,path+'.'+k);};
 for(const key of ['summary','findings','markdown','documents','objections'])walk(output[key],key);
 if(output.markdown){const words=output.markdown.toLowerCase().match(/[a-z]+/g)||[];if(words.length>=80&&new Set(words).size<Math.max(12,Math.floor(words.length*.06)))violations.push('markdown: repetition / insufficient lexical diversity');}
 return {status:violations.length?'QUARANTINED':'DRAFT_UNVERIFIED',violations:[...new Set(violations)],evidence_keys:[...refs]};
}
export function renderEvidenceTokens(output,claims){
 const walk=v=>typeof v==='string'?v.replace(/\[EVID:([A-Za-z0-9_]+)\]/g,(_,k)=>claims[k]?'['+k+' = '+claims[k].value+'; source: '+claims[k].source+']':'[unavailable evidence]'):Array.isArray(v)?v.map(walk):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,walk(x)])):v;
 return walk(output);
}

// Evidence-driven work register is independent of the legacy 300-call editorial schedule.
export const WORK_ITEMS=[
 {key:'scope',role:'advisor_direction',title:'Protocol and research scope',deps:[]},
 {key:'population',role:'collector_data',title:'Shared human cohort and model lineage',deps:[]},
 {key:'literature',role:'collector_literature',title:'Literature claim support',deps:[]},
 {key:'statistics',role:'analyst_statistics',title:'Human discrimination recomputation',deps:['population']},
 {key:'boundary',role:'analyst_robustness',title:'Registered H1–H8 boundary results',deps:['population']},
 {key:'methods',role:'advisor_methods',title:'Independent methods challenge',deps:['statistics','boundary']},
 {key:'claims',role:'standardizer_claims',title:'Claim provenance and draft audit',deps:['methods','literature']},
 {key:'replay',role:'standardizer_repro',title:'Independent seed replay',deps:['boundary']},
 {key:'manuscript',role:'writer',title:'Current-evidence manuscript',deps:['claims']},
 {key:'decision',role:'leader',title:'Research conclusion and separate policy review',deps:['manuscript','replay']}
];
export function evaluateWork(s,inputs){
 const h=s.human||{},b=s.research?.boundary,o=s.research?.outcome,docs=inputs.documents||[],cfg=inputs.config||{},rep=inputs.replication;
 const validFull=new Set((cfg.full_text_verified_dois||[]).map(x=>x.toLowerCase()).filter(x=>(inputs.sources||[]).some(y=>y.doi.toLowerCase()===x))).size;
 const states={
 scope:[!!s.protocol?.hash,'A frozen protocol is required.'],
 population:[h.frozen&&h.model_match===true,'Fitted model and matching frozen common cohort are required.'],
 literature:[validFull>=10,'Human-confirmed full-text support is required; DOI metadata alone is insufficient.'],
 statistics:[h.frozen&&h.model_match===true&&h.H!=null&&!!h.cluster_ci,'Human discrimination and participant-cluster interval must be reproducible. Negative results are valid.'],
 boundary:[b?.source_scope_current&&b?.status==='RESEARCH_ANALYSIS_COMPLETE','Run a current registered boundary study. Missing environments remain explicitly unvalidated.'],
 methods:[inputs.substantive?.decision==='PASS','Independent methodological response to evidence-specific objections is required.'],
 claims:[inputs.substantive?.decision==='PASS','Draft claims require independent substantive verification; syntax checks are not certification.'],
 replay:[rep?.data_digest===s.data_digest&&safeJson(rep?.checks_json,{}).full_seed_replay===true,'External human-attested complete replay required.'],
 manuscript:[['abstract','introduction','related_work','methods','results','discussion','conclusion'].every(k=>docs.some(d=>d.section===k&&d.evidence_signature===s.data_digest&&d.markdown?.trim())),'All manuscript sections must match the frozen evidence.'],
 decision:[o?.status==='RESEARCH_ANALYSIS_COMPLETE'||b?.source_scope_current&&b?.status==='RESEARCH_ANALYSIS_COMPLETE','Research outcome is not established; policy approval remains separate.']
 };
 const result={};
 for(const item of WORK_ITEMS){const [pass,reason]=states[item.key],waiting=item.deps.filter(k=>result[k]?.status!=='COMPLETE');result[item.key]={...item,status:waiting.length?'WAIT_DEPENDENCY':pass?'COMPLETE':'OPEN',reason:waiting.length?'Waiting for '+waiting.join(', '):pass?'Evidence criterion met':reason};}
 return Object.values(result);
}
export async function syncResearchWork(env,c,s,inputs){
 const items=evaluateWork(s,{...inputs,config:safeJson(c.config_json,{})}),ts=nowIso();
 // Each change of evidence creates a new register; history and prior issues stay intact.
 await env.DB.batch(items.map(x=>env.DB.prepare(`INSERT INTO lab_research_work(campaign_id,evidence_digest,work_key,role_id,title,status,reason,dependencies_json,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(campaign_id,evidence_digest,work_key) DO UPDATE SET status=excluded.status,reason=excluded.reason,updated_at=excluded.updated_at WHERE lab_research_work.status<>excluded.status OR lab_research_work.reason<>excluded.reason`).bind(c.id,s.data_digest,x.key,x.role,x.title,x.status,x.reason,JSON.stringify(x.deps),ts,ts)));
 return items;
}
export async function executeResearchAction(env,c,action,body={}){
 const p=await one(env.DB,'SELECT id,research_cycle,evidence_revision FROM projects WHERE id=?',[c.project_id]);
 if(action==='fit-human'){await enqueueOnce(env,p.id,'fit_reviewer',{},70);return {status:'QUEUED',type:'fit_reviewer'};}
 if(action==='run-boundary'||action==='attach-human'){
 const h=String(body.study_hash||'');const b=await boundarySummary(env,p.id,h);if(!b.source_scope_current)throw Error('registered_current_boundary_study_required');
 return action==='attach-human'?attachBoundaryHuman(env,p.id,h):queueBoundaryStudy(env,p.id,h);
 }
 throw Error('unknown_research_action');
}

export async function manuscriptHash(documents){return sha256Hex(stableStringify(documents.map(d=>({section:d.section,markdown:d.markdown,evidence_signature:d.evidence_signature})).sort((a,b)=>a.section.localeCompare(b.section))));}
export async function substantiveReview(env,c,s,docs){
 const hash=await manuscriptHash(docs);
 const r=await one(env.DB,'SELECT * FROM lab_substantive_reviews WHERE campaign_id=? AND evidence_digest=? ORDER BY created_at DESC,id DESC LIMIT 1',[c.id,s.data_digest]);
 if(!r||r.document_hash!==hash)return null;
 const open=await one(env.DB,"SELECT COUNT(*) n FROM lab_objections WHERE campaign_id=? AND evidence_digest=? AND status!='RESOLVED'",[c.id,s.data_digest]);
 return open?.n?null:r;
}
export async function registerSubstantiveReview(env,c,s,docs,b){
 const hash=await manuscriptHash(docs),reviewer=String(b.reviewer||'').trim(),note=String(b.note||'').trim();
 if(!reviewer||reviewer.length>120||!note||note.length>4000||b.evidence_digest!==s.data_digest||b.document_hash!==hash||!['PASS','HOLD','FAIL'].includes(b.decision))throw Error('current_evidence_document_hash_reviewer_decision_required');
 if(b.decision==='PASS'){
  if(!b.methods_reviewed||!b.claims_reviewed||!b.citations_reviewed||!MANUSCRIPT_SECTIONS.every(k=>docs.some(d=>d.section===k&&d.evidence_signature===s.data_digest&&d.markdown?.trim())))throw Error('complete_current_manuscript_and_independent_review_checklist_required');
  const open=await one(env.DB,"SELECT COUNT(*) n FROM lab_objections WHERE campaign_id=? AND evidence_digest=? AND status!='RESOLVED'",[c.id,s.data_digest]);if(open?.n)throw Error('unresolved_research_objections');
 }
 const id=crypto.randomUUID();await run(env.DB,'INSERT INTO lab_substantive_reviews(id,campaign_id,evidence_digest,document_hash,reviewer,note,decision,created_at) VALUES(?,?,?,?,?,?,?,?)',[id,c.id,s.data_digest,hash,reviewer,note,b.decision,nowIso()]);
 return {id,decision:b.decision,scope:'Administrator-recorded human reviewer attestation, not automated certification or policy approval'};
}
