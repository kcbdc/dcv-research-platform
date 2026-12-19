// Offline independent R analysis: export the admin API reviewer-glmm-package response to JSON first.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
const [input,output]=process.argv.slice(2);
if(!input||!output)throw Error('Usage: node scripts/verify-reviewer-glmm.mjs package.json output-dir');
const p=JSON.parse(fs.readFileSync(input,'utf8'));
if(!p.metadata?.analysis_frozen||!p.metadata?.analysis_snapshot_id)throw Error('Frozen analysis snapshot required');
if(createHash('sha256').update(p.csv,'utf8').digest('hex')!==p.csv_sha256)throw Error('CSV SHA256 mismatch');
const script=p.r_script;if(typeof script!=='string'||!script.includes(p.csv_sha256))throw Error('GLMM package script missing CSV integrity check');
fs.mkdirSync(output,{recursive:true});const dir=path.resolve(output);
fs.writeFileSync(path.join(dir,'reviewer_glmm.csv'),p.csv);
fs.writeFileSync(path.join(dir,'reviewer_glmm.R'),script);
fs.writeFileSync(path.join(dir,'metadata.json'),JSON.stringify({...p.metadata,data_hash:p.data_hash},null,2));
const result=spawnSync('Rscript',['reviewer_glmm.R'],{cwd:dir,encoding:'utf8'});
fs.writeFileSync(path.join(dir,'glmm_execution.txt'),String(result.stdout||'')+'\n'+String(result.stderr||'')+'\n'+String(result.error||''));
if(result.error||result.status!==0)throw Error('Independent GLMM not verified: '+(result.error?.message||result.status));
console.log('R completed; review convergence, singular fit, interval estimates and session log before claiming validation.');
