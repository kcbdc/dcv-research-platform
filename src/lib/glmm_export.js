import {one} from './db.js';
import {safeJson,sha256Hex,stableStringify} from './util.js';
import {latestDefinition} from './define.js';
import {readHumanAnalysis} from './human_analysis.js';

function csvCell(v){const s=v==null?'':String(v);return /[",\n]/.test(s)?`"${s.replaceAll('"','""')}"`:s;}
export function rowsToCsv(rows){
  const cols=['participant_id','ai_correct','ai_confidence','confidence_z','human_accept','server_response_ms','client_response_ms','client_server_abs_diff_ms','research_cycle','evidence_revision'];
  return [cols.join(','),...rows.map(r=>cols.map(c=>csvCell(r[c])).join(','))].join('\n');
}

export async function buildReviewerGlmmPackage(env,projectId){
  const p=await one(env.DB,`SELECT research_cycle,evidence_revision FROM projects WHERE id=?`,[projectId]);if(!p)throw new Error('project_not_found');
  const cycle=Number(p.research_cycle||1),rev=Number(p.evidence_revision||0),def=await latestDefinition(env,projectId),v=def?.content?.validation||{},protocol=String(v.human_protocol||'main_v2');
  const analysis=await readHumanAnalysis(env,projectId);
  const rows=[];for(const r of analysis.rows){const ctx=safeJson(r.context_json,{}),q=ctx.timing||ctx.quality||{},pid=await sha256Hex(`${projectId}|${r.participant_hash}`),conf=Number(r.ai_confidence??.75);rows.push({participant_id:pid,ai_correct:Number(r.ai_correct),ai_confidence:conf,confidence_z:(conf-.75)/.2,human_accept:Number(r.human_accept),server_response_ms:Number(q.server_response_ms??r.response_ms??0),client_response_ms:q.client_response_ms==null?null:Number(q.client_response_ms),client_server_abs_diff_ms:q.client_server_abs_diff_ms==null?null:Number(q.client_server_abs_diff_ms),research_cycle:Number(r.research_cycle),evidence_revision:rev});}
  const csv=rowsToCsv(rows),metadata={schema:'DCV-REVIEWER-GLMM-2',analysis_snapshot_id:analysis.id,analysis_frozen:analysis.frozen,protocol,research_cycle:cycle,evidence_revision:rev,n:rows.length,participants:new Set(rows.map(r=>r.participant_id)).size,formula:'human_accept ~ ai_correct * confidence_z + (1 | participant_id)',family:'binomial(logit)',purpose:'confirmatory publication inference; platform operational model remains a penalized approximation'};
  const dataHash=await sha256Hex(stableStringify(rows));
  const csvHash=await sha256Hex(csv);metadata.csv_sha256=csvHash;
  const r_script=`# DCV confirmatory reviewer GLMM\n# Generated package hash: ${dataHash}\nlibrary(lme4)\nif (!requireNamespace('digest', quietly=TRUE)) stop('Install digest')\nif (digest::digest(file='reviewer_glmm.csv',algo='sha256',serialize=FALSE) != '${csvHash}') stop('CSV hash mismatch')\nd <- read.csv("reviewer_glmm.csv", stringsAsFactors=FALSE)\nstopifnot(nrow(d)==${rows.length},length(unique(d$participant_id))==${metadata.participants})\nd$participant_id <- factor(d$participant_id)\nif(length(unique(d$participant_id))<2 || length(unique(d$human_accept))<2) stop('Insufficient variation for GLMM')\nfit <- glmer(human_accept ~ ai_correct * confidence_z + (1 | participant_id), data=d, family=binomial(link="logit"), control=glmerControl(optimizer="bobyqa"))\nprint(summary(fit))\nprint(isSingular(fit))\nprint(fit@optinfo$conv)\nwrite.csv(as.data.frame(summary(fit)$coefficients), "glmm_coefficients.csv")\nwriteLines(capture.output(sessionInfo()),"glmm_session.txt")\nprint(confint(fit, parm="beta_", method="profile"))\n# Primary preregistered contrast is the ai_correct coefficient; report estimate, 95% CI and sensitivity analyses.\n`;
  return {metadata,data_hash:dataHash,csv_sha256:csvHash,csv,r_script};
}
