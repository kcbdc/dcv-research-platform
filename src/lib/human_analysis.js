import {all,one,run} from './db.js';
import {latestDefinition} from './define.js';
import {selectPoolForCycle,isReplicationCycle,poolKey} from './human_pool.js';
import {sha256Hex,stableStringify,safeJson,nowIso} from './util.js';

export async function selectHumanAnalysis(env,projectId,p=null,def=null,{includeFlagged=false}={}){
  p=p||await one(env.DB,'SELECT * FROM projects WHERE id=?',[projectId]);
  def=def||await latestDefinition(env,projectId);
  const v=def?.content?.validation||{},protocol=String(v.human_protocol||'main_v2'),cycle=Number(p?.research_cycle||1);
  const fastMs=Number(v.human_fast_ms||800),slowMs=Number(v.human_slow_ms||60000),mainRequired=Number(v.human_main_n||30),attentionRequired=Number(v.human_attention_n||3);
  const poolOn=Number(p?.human_pool_prior_cycles||0)===1&&!(await isReplicationCycle(env,projectId));
  let completedIds,excludedIds,poolStats=null;
  if(poolOn){
    const {humanProtocolHash}=await import('./human_trials.js');
    const sel=await selectPoolForCycle(env,projectId,{protocol,cycle,hash:await humanProtocolHash(env,projectId),mainRequired,attentionRequired,includeFlagged});
    completedIds=sel.included;excludedIds=new Set();poolStats=sel.stats;
  }else{
    const state=await all(env.DB,`SELECT rt.participant_hash,
      SUM(CASE WHEN rt.trial_phase='main' AND rt.status='done' THEN 1 ELSE 0 END) main_n,
      SUM(CASE WHEN rt.trial_phase='attention' AND rt.status='done' THEN 1 ELSE 0 END) attention_n,
      EXISTS(SELECT 1 FROM reviewer_quality_flags q WHERE q.project_id=rt.project_id AND q.participant_hash=rt.participant_hash AND q.protocol_version=rt.protocol_version AND q.research_cycle=rt.research_cycle AND q.severity='EXCLUDE') excluded
    FROM reviewer_trials rt
    WHERE rt.project_id=? AND rt.protocol_version=? AND rt.research_cycle=?
    GROUP BY rt.participant_hash`,[projectId,protocol,cycle]);
    completedIds=new Set(state.filter(x=>Number(x.main_n||0)>=mainRequired&&Number(x.attention_n||0)>=attentionRequired).map(x=>String(x.participant_hash)));
    excludedIds=new Set(state.filter(x=>Number(x.excluded||0)===1).map(x=>String(x.participant_hash)));
  }
  let rows=await all(env.DB,`SELECT o.id observation_id,o.participant_hash,rt.research_cycle,o.ai_confidence,o.ai_correct,o.human_accept,o.response_ms,o.recovered,o.recovery_ms,o.created_at,o.context_json
    FROM reviewer_observations o JOIN reviewer_trials rt ON rt.id=o.trial_id
    WHERE o.project_id=? AND rt.project_id=? AND rt.protocol_version=? AND ${poolOn?'rt.research_cycle<=?':'rt.research_cycle=?'} AND rt.trial_phase='main' AND rt.attention_check=0 AND NULLIF(rt.participant_hash,'anonymous') IS NOT NULL
      AND o.response_ms>=? AND o.response_ms<=?
    ORDER BY o.created_at,o.id`,[projectId,projectId,protocol,cycle,fastMs,slowMs]);
  rows=rows.filter(r=>(poolOn?completedIds.has(poolKey(r.research_cycle,r.participant_hash)):completedIds.has(String(r.participant_hash)))&&(includeFlagged||!excludedIds.has(String(r.participant_hash))));
  // Participant-cluster inference must use a distinct identity for every validated person.
  // Only one cycle per cross-cycle subject enters the pooled model.
  if(poolOn)rows=rows.map(r=>({...r,participant_hash:poolKey(r.research_cycle,r.participant_hash)}));

  const flags=await all(env.DB,`SELECT flag_code,COUNT(DISTINCT CAST(research_cycle AS TEXT)||'|'||participant_hash) n FROM reviewer_quality_flags WHERE project_id=? AND protocol_version=? AND research_cycle<=? AND severity='EXCLUDE' GROUP BY flag_code`,[projectId,protocol,cycle]);
  return {rows,metadata:{protocol,cycle,revision:Number(p?.evidence_revision||0),pool:poolStats,completed:completedIds.size,excluded:excludedIds.size,exclusion_flags:flags,scope:'Eligible completed main trials; flags by reason may overlap and include historical cycles'}};
}

export async function snapshotHumanAnalysis(env,projectId,analysis){
 const {rows,metadata}=analysis;
 const id=await sha256Hex(stableStringify({projectId,metadata,rows}));
 const statements=[env.DB.prepare('INSERT OR IGNORE INTO human_analysis_snapshots(id,project_id,research_cycle,evidence_revision,metadata_json,created_at) VALUES(?,?,?,?,?,?)').bind(id,projectId,metadata.cycle,metadata.revision,JSON.stringify(metadata),nowIso())];
 for(let i=0;i<rows.length;i+=100)statements.push(env.DB.prepare('INSERT OR IGNORE INTO human_analysis_snapshot_parts(snapshot_id,part,rows_json) VALUES(?,?,?)').bind(id,i/100,JSON.stringify(rows.slice(i,i+100))));
 await env.DB.batch(statements);
 return id;
}
export async function readHumanAnalysis(env,projectId,{model=null}={}){
 const p=await one(env.DB,'SELECT * FROM projects WHERE id=?',[projectId]);
 const m=model||await one(env.DB,'SELECT model_json FROM reviewer_models WHERE project_id=? AND research_cycle=? AND evidence_revision=? ORDER BY version DESC LIMIT 1',[projectId,Number(p.research_cycle),Number(p.evidence_revision)]);
 const id=safeJson(m?.model_json,{})?.analysis_snapshot_id;
 if(id){
   const header=await one(env.DB,'SELECT metadata_json FROM human_analysis_snapshots WHERE id=? AND project_id=?',[id,projectId]);
   if(!header)throw Error('human_analysis_snapshot_missing');
   const parts=await all(env.DB,'SELECT rows_json FROM human_analysis_snapshot_parts WHERE snapshot_id=? ORDER BY part',[id]);
   return {id,metadata:safeJson(header.metadata_json,{}),rows:parts.flatMap(x=>safeJson(x.rows_json,[])),frozen:true};
 }
 return {...await selectHumanAnalysis(env,projectId,p),id:null,frozen:false};
}
