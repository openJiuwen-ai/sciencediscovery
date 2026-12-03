import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Product } from "./system-fixture.js";

/** Explicit historical-data migration; real EvolutionStore, event log and
 * content-hash-validated candidate files. No search result is manufactured by
 * the public API, and no model/inference success is claimed. */
export async function seedEvolveHistory(product: Product, sessionId: string, projectId: string) {
  const module = pathToFileURL(resolve("services/api/dist/evolution/store.js")).href;
  const candidates = pathToFileURL(resolve("services/api/dist/evolution/candidates.js")).href;
  const source = `import {EvolutionStore} from ${JSON.stringify(module)};import {CandidateSources} from ${JSON.stringify(candidates)};import {createHash} from 'node:crypto';
const store=new EvolutionStore(${JSON.stringify(product.data)});await store.initialize();const candidates=new CandidateSources(${JSON.stringify(product.data)});
const texts=['def solve(x):\\n    return x\\n','def solve(x):\\n    return x + 11 # OWNED_A\\n','def solve(x):\\n    return x + 22 # OWNED_B\\n'];const hashes=texts.map(text=>'sha256:'+createHash('sha256').update(text).digest('hex'));
const goal={schemaVersion:2,algorithm:'puct',statement:'Owned historical candidate comparison',modelId:${JSON.stringify(product.model.id)},target:{kind:'program',programId:'owned-history',entrypoint:'solve.py'},frozen:[],budget:{candidateTimeoutSeconds:60,expansions:3,maxCostCents:100,maxSeconds:60,maxTokens:1000,maxTokensPerCall:100,workers:1},scorecard:{hash:'sha256:owned',aggregate:'weighted_sum',criteria:[],constraints:[],schemaVersion:1,solvedThreshold:1}};
const run=await store.createRun({sessionId:${JSON.stringify(sessionId)},projectId:${JSON.stringify(projectId)},goal});
for(let i=0;i<texts.length;i++)await candidates.write(run.id,hashes[i],texts[i]);
const events=[{type:'search_started',algorithm:'puct',scorecardHash:'sha256:owned'},{type:'seeded',baselineScore:0.2,codeHash:hashes[0],nodeIndex:0},{type:'expanded',changeSummary:'Owned candidate A',codeHash:hashes[1],depth:1,nodeIndex:1,parentIndex:0,score:0.4,valid:true},{type:'expanded',changeSummary:'Owned candidate B',codeHash:hashes[2],depth:1,nodeIndex:2,parentIndex:0,score:0.6,valid:true}];
await store.appendEvents(run.id,events.map((event,index)=>({sequence:index+1,createdAt:new Date().toISOString(),event})));await store.patchRun(run.id,{candidates:3,bestScore:0.6});await store.finishRun(run.id,'succeeded');console.log(JSON.stringify({runId:run.id,hashes,texts}));`;
  return JSON.parse((await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", source])).stdout) as { runId: string; hashes: string[]; texts: string[] };
}
