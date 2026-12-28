import fs from 'node:fs';
import {createD1Rest} from './lib/d1-rest.mjs';
import {runnerCredentials,safeDiagnostic,preflightD1} from './lib/runner-diagnostics.mjs';
import {readStallDiagnostics} from './lib/stall-diagnostics.mjs';
try{
 const cfg=JSON.parse(fs.readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8'));
 const DB=createD1Rest({...runnerCredentials(process.env,cfg.d1_databases[0].database_id),maxCalls:100});
 await preflightD1(DB);
 const report=await readStallDiagnostics(DB);
 const content=JSON.stringify({...report,d1_api_calls:DB.calls,d1_rows_read:DB.rowsRead},null,2);
 console.log(content);
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'## DCV read-only stall diagnostics (v1.0.11)\n~~~json\n'+content+'\n~~~\n');
}catch(error){
 const d=safeDiagnostic(error);console.error(JSON.stringify(d));
 if(process.env.GITHUB_STEP_SUMMARY)fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,'## DCV diagnostic failed\n~~~json\n'+JSON.stringify(d,null,2)+'\n~~~\n');
 process.exitCode=1;
}
