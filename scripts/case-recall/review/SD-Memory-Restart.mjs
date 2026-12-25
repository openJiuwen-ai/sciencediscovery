// From services/api run node --import tsx --input-type=module < SD-Memory-Restart.mjs
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
const root=await fs.mkdtemp(join(tmpdir(),'sd-restart-review-'));
try{
const body=`
import {SessionStore} from './src/store.ts';
import {CasStore} from '@sciencediscovery/cas';
import {SemanticRecall,SemanticCaseIndex} from './src/research-case-semantic.ts';
import {saveResearchCase,indexResearchCaseForVersion,drainEmbeddingQueue,reconcileResearchCaseScope} from './src/research-cases.ts';
const root=process.env.TEST_ROOT;
const phase=Number(process.env.TEST_PHASE);
const store=new SessionStore(root);
store.setAvailableSkillIds([]);
await store.load();
try {
 const cas=new CasStore(root);
 let calls=0;
 const model=phase<3?'mock-a':'mock-b';
 const semantic=new SemanticRecall({model,embed:async()=>{calls++;if(!phase)throw Error('offline');return [[1,0]]}},new SemanticCaseIndex(root,model));
 let project;
 if(!phase){
    project=await store.createProject('restart-review');
    const s=await store.createSession(project.id,'s',{}, {},{allowUnconfiguredModel:true});
    const e=await store.createArtifactVersion({sessionId:s.id,kind:'dataset',mediaType:'text/csv',logicalName:'demo.csv',content:await cas.put('x')});
    const saved=await saveResearchCase(store,cas,s.id,{goal:'demo',action:'compare',outcome:'ok',conditions:'a',limitations:'one',evidenceVersionIds:[e.version.id]});
    await indexResearchCaseForVersion(store,cas,undefined,s.id,saved,semantic);
 }else{
    project=store.listProjects().find(p=>p.name==='restart-review') ?? store.listProjects().find(p=>store.researchSessions(p.id).some(s=>s.title==='s'));
    if(!project)throw Error('could not reopen review project');
    const sessions=store.researchSessions(project.id);
    await reconcileResearchCaseScope(store,cas,sessions[0].id,semantic);
 }
 await drainEmbeddingQueue();
 const count=(await semantic.known('project:'+project.id)).length;
 console.log('review-result',JSON.stringify([phase,calls,count]));
} finally {store.close();}
`;
for (const phase of [0,1,2,3]) {
 const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',body],{encoding:'utf8',env:{...process.env,TEST_ROOT:root,TEST_PHASE:String(phase)},timeout:30000});
 if(child.status!==0)throw Error(child.stderr.slice(-900));
 const result=JSON.parse(child.stdout.split('review-result ')[1].split('\n')[0]);
 console.log('phase, model calls, vectors',result);
 assert.deepEqual(result,[phase,phase===2?0:1,phase===0?0:1]);
}
}finally{await fs.rm(root,{recursive:true,force:true,maxRetries:4});}
