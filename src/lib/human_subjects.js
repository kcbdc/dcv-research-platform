// Recruitment numbers. Two completed sessions with the same number are one person in the analysis, so a number typed twice
// by mistake silently removes a real participant. This module proposes unused numbers and corrects a mistyped one.
import {all,one,audit} from './db.js';
import {sha256Hex,nowIso} from './util.js';
import {latestDefinition} from './define.js';
import {humanProtocolSettings,HUMAN_PROTOCOL} from './human_trials.js';
import {deferHumanEvidence} from './evidence.js';
import {bust} from './memo.js';

const code=n=>`P${String(n).padStart(3,'0')}`;
async function usedHashes(env,projectId){return new Set((await all(env.DB,'SELECT subject_hash h FROM reviewer_invites WHERE project_id=? AND subject_hash IS NOT NULL UNION SELECT subject_hash FROM reviewer_sessions WHERE project_id=? AND subject_hash IS NOT NULL',[projectId,projectId])).map(x=>x.h));}
// Next n numbers never used in this project (any cycle). Only hashes are stored, so candidates are hashed and compared.
export async function nextSubjectKeys(env,projectId,n=1){
 const used=await usedHashes(env,projectId),out=[];
 for(let i=1;out.length<n&&i<=5000;i++){const k=code(i);if(!used.has(await sha256Hex(k)))out.push(k);}
 return out;
}
export async function subjectKeyUsed(env,projectId,key){
 const h=await sha256Hex(String(key));
 return !!await one(env.DB,'SELECT 1 x FROM reviewer_invites WHERE project_id=? AND subject_hash=? UNION ALL SELECT 1 FROM reviewer_sessions WHERE project_id=? AND subject_hash=? LIMIT 1',[projectId,h,projectId,h]);
}
// Never returns answers or performance: the correction must be decided without knowing its effect on the result.
export async function subjectOverview(env,projectId){
 const p=await one(env.DB,'SELECT research_cycle FROM projects WHERE id=?',[projectId]);if(!p)throw Error('project_not_found');
 const cycle=Number(p.research_cycle||1),s=humanProtocolSettings(await latestDefinition(env,projectId));
 const rows=await all(env.DB,`SELECT i.id,i.label,i.subject_hash,i.request_fingerprint_hash fp,i.used_at,t.main_n,t.attention_n,t.last_at,
   EXISTS(SELECT 1 FROM reviewer_quality_flags q WHERE q.project_id=i.project_id AND q.participant_hash=i.participant_hash AND q.protocol_version=? AND q.research_cycle=i.research_cycle AND q.severity='EXCLUDE') excluded
  FROM reviewer_invites i LEFT JOIN (SELECT participant_hash,SUM(trial_phase='main' AND status='done') main_n,SUM(trial_phase='attention' AND status='done') attention_n,MAX(completed_at) last_at FROM reviewer_trials WHERE project_id=? AND research_cycle=? AND protocol_version=? GROUP BY participant_hash) t ON t.participant_hash=i.participant_hash
  WHERE i.project_id=? AND i.research_cycle=? AND i.status='used' ORDER BY i.used_at,i.id`,[HUMAN_PROTOCOL,projectId,cycle,HUMAN_PROTOCOL,projectId,cycle]);
 const complete=r=>Number(r.main_n||0)>=s.main_n&&Number(r.attention_n||0)>=s.attention_n,by=new Map();
 for(const r of rows){const g=by.get(r.subject_hash)||[];g.push(r);by.set(r.subject_hash,g);}
 const eligible=rows.filter(r=>complete(r)&&!Number(r.excluded)),shared=[...by.values()].filter(g=>g.length>1).map(g=>({
  same_environment:new Set(g.map(r=>r.fp)).size<g.length,
  members:g.map(r=>({invite_id:r.id,label:r.label,started_at:r.used_at,finished_at:r.last_at,completed:complete(r),excluded:Number(r.excluded)===1,environment:[...new Set(g.map(x=>x.fp))].indexOf(r.fp)+1}))}));
 return {research_cycle:cycle,eligible_sessions:eligible.length,distinct_people:new Set(eligible.map(r=>r.subject_hash)).size,shared,next_key:(await nextSubjectKeys(env,projectId))[0]||null};
}
// Gives one session of a shared number its own unused number. The earliest session keeps the original.
export async function separateSubject(env,projectId,{invite_id,confirm,reason}={}){
 if(confirm!=='DIFFERENT_PERSON')throw Error('explicit_confirmation_required');
 const note=String(reason||'').trim().slice(0,300);if(!note)throw Error('reason_required');
 const p=await one(env.DB,'SELECT research_cycle FROM projects WHERE id=?',[projectId]);if(!p)throw Error('project_not_found');
 const cycle=Number(p.research_cycle||1),inv=await one(env.DB,"SELECT * FROM reviewer_invites WHERE id=? AND project_id=? AND research_cycle=? AND status='used'",[String(invite_id||''),projectId,cycle]);if(!inv)throw Error('invite_not_found');
 const first=await one(env.DB,"SELECT id FROM reviewer_invites WHERE project_id=? AND research_cycle=? AND status='used' AND subject_hash=? ORDER BY used_at,id LIMIT 1",[projectId,cycle,inv.subject_hash]);
 if(!first||first.id===inv.id)throw Error('subject_not_shared');
 const key=(await nextSubjectKeys(env,projectId))[0],hash=await sha256Hex(key),ts=nowIso();
 const done=await env.DB.batch([
  env.DB.prepare('UPDATE reviewer_invites SET subject_hash=? WHERE id=? AND subject_hash=?').bind(hash,inv.id,inv.subject_hash),
  env.DB.prepare('UPDATE reviewer_sessions SET subject_hash=?,updated_at=? WHERE project_id=? AND research_cycle=? AND participant_hash=? AND subject_hash=?').bind(hash,ts,projectId,cycle,inv.participant_hash,inv.subject_hash)]);
 if(!Number(done[0]?.meta?.changes||0))throw Error('already_changed');
 await audit(env,projectId,'admin','human.subject.separated','reviewer_invite',inv.id,{research_cycle:cycle,participant_hash:inv.participant_hash,previous_subject_hash:inv.subject_hash,new_subject_hash:hash,statement:'administrator states these sessions belong to different people',reason:note});
 bust(env,projectId);
 const revalidation=await deferHumanEvidence(env,projectId,{kind:'HUMAN_REVIEW',source:'subject_number_correction',detail:{invite_id:inv.id}});
 return {subject_key:key,revalidation,...await subjectOverview(env,projectId)};
}
