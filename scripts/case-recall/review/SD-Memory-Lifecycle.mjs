// From services/api run node --import tsx --input-type=module < SD-Memory-Lifecycle.mjs
// Isolated process only. Each test uses a fresh temporary data directory.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CasStore } from '@sciencediscovery/cas';
import { SessionStore } from './src/store.ts';
import { CaseIndexService, FileCaseIndex } from './src/research-case-index.ts';
import { SemanticCaseIndex, SemanticRecall } from './src/research-case-semantic.ts';
import {
  drainEmbeddingQueue, indexResearchCaseForVersion, pendingEmbeddingCount, recallCases,
  rebuildResearchCaseIndex, retireEmbeddingScopes, retryEmbeddingScope, saveResearchCase,
} from './src/research-cases.ts';

function gate() {
  let open;
  const wait = new Promise(resolve => { open = resolve; });
  return { wait, open };
}
async function setup(t) {
  const root = await fs.mkdtemp(join(tmpdir(),'sd-rereview-'));
  const store = new SessionStore(root);
  t.after(async () => {
    await drainEmbeddingQueue();
    await store.whenDeletionsSettle();
    store.close();
    await fs.rm(root, { recursive:true, force:true, maxRetries:5, retryDelay:100 });
  });
  store.setAvailableSkillIds([]);
  await store.load();
  const cas = new CasStore(root);
  const project = await store.createProject('review');
  const session = await store.createSession(project.id,'s',{}, {}, {allowUnconfiguredModel:true});
  const id = session.id, scope = 'project:' + project.id;
  const evidence = await store.createArtifactVersion({sessionId:id, kind:'dataset',
    mediaType:'text/csv', logicalName:'data.csv', content:await cas.put('value\n1')});
  const save = goal => saveResearchCase(store, cas, id, {goal, action:'compare', outcome:'unchanged',
    conditions:'batch', limitations:'one batch', evidenceVersionIds:[evidence.version.id]});
  const backend = { model:'mock', embed:async () => [[1,0]] };
  const semantic = new SemanticRecall(backend, new SemanticCaseIndex(root,backend.model));
  const terms = new CaseIndexService(new FileCaseIndex(root));
  const rebuild = () => rebuildResearchCaseIndex(store,cas,id,terms,semantic);
  const queue = saved => indexResearchCaseForVersion(store,cas,undefined,id,saved,semantic);
  store.deletions.subscribe(scopes=>terms.retire(scopes));
  store.deletions.subscribe(async scopes=>{
    retireEmbeddingScopes(scopes);
    await Promise.all(scopes.map(s=>semantic.forget(s)));
  });
  return {root,store,cas,id,scope,save,backend,semantic,terms,rebuild,queue,
    projectId:project.id, hash:evidence.version.content.hash};
}


test('deleting a project retires its imported and writable snapshot scopes',async t=>{
  const {projectId,store,root,terms,semantic}=await setup(t);
  const scopes=[];
  for (const role of ['imported_snapshot','research_copy']) {
    const session=await store.createSession(projectId,role,{}, {}, {allowUnconfiguredModel:true});
    const operationId=session.id;
    await store.setResearchSnapshots([{sessionId:session.id,snapshot:{operationId,role,
      packageChecksum:'c',state:'ready',sessionIds:[session.id],createdAt:new Date().toISOString()}}]);
    const scopeId='snapshot:'+operationId;
    scopes.push(scopeId);
    await terms.rebuild([{scopeId,caseId:'c',evidenceSignature:'s',text:'demo'}],scopeId);
    await semantic.remember(scopeId,[{caseId:'c',text:'demo'}]);
  }
  await store.deleteProject(projectId,projectId);
  await store.whenDeletionsSettle();
  assert.equal(store.getProject(projectId),undefined);
  const counts=[];
  for (const scope of scopes) {
    counts.push([(await new FileCaseIndex(root).scopeStatus(scope)).counts.ready,
      (await new SemanticCaseIndex(root,'mock').known(scope)).length]);
  }
  assert.deepEqual(counts,[[0,0],[0,0]]);
});

test('a rebuild still reading its last evidence must not publish after deletion',async t=>{
  const {projectId,store,root,scope,save,hash,cas,rebuild}=await setup(t);
  await save('demo');
  const read=cas.storedSize.bind(cas);
  const entered=gate(),release=gate();
  cas.storedSize=async key=>{
    const size=await read(key);
    if(key===hash){entered.open();await release.wait;}
    return size;
  };
  const oldWork=rebuild();
  await Promise.race([entered.wait,oldWork.then(()=>{throw Error('missing read gate')})]);
  const deletion=store.deleteProject(projectId,projectId);
  try {await Promise.race([deletion,sleep(1000)]);} finally {release.open();}
  await Promise.all([oldWork,deletion]);
  await store.whenDeletionsSettle();
  assert.equal(store.getProject(projectId),undefined);
  assert.equal((await new FileCaseIndex(root).scopeStatus(scope)).counts.ready,0);
});

test('a new session in a surviving project can index new vectors',async t=>{
  const {projectId,store,id,semantic,scope,cas}=await setup(t);
  await store.deleteSession(id,id);
  await store.whenDeletionsSettle();
  const session=await store.createSession(projectId,'new',{}, {},{allowUnconfiguredModel:true});
  const e=await store.createArtifactVersion({sessionId:session.id,kind:'dataset',
    mediaType:'text/csv',logicalName:'new.csv',content:await cas.put('value\n2')});
  const saved=await saveResearchCase(store,cas,session.id,{goal:'new case',action:'check',outcome:'unchanged',
    conditions:'batch', limitations:'one batch',evidenceVersionIds:[e.version.id]});
  await indexResearchCaseForVersion(store,cas,undefined,session.id,saved,semantic);
  await drainEmbeddingQueue();
  assert.equal((await semantic.known(scope)).length,1);
});

test('four staggered saves eventually become ready without a fifth save',async t=>{
  const {root,scope}=await setup(t);
  const be=new FileCaseIndex(root);
  const index=new CaseIndexService(be);
  const mark=be.mark.bind(be);
  const put=caseId=>index.index([{scopeId:scope,caseId,evidenceSignature:'s',text:caseId}]);
  const last=gate();
  be.mark=async(s,id,state,...args)=>{
    if(state==='building' && id!=='d'){
      const next={a:'b',b:'c',c:'d'}[id];
      await put(next);
      if(id==='c')last.open();
    }
    return mark(s,id,state,...args);
  };
  await put('a');
  await last.wait;
  for(let i=0;i<100 && (await index.scopeStatus(scope)).counts.ready<4;i++)await sleep(10);
  assert.deepEqual((await index.scopeStatus(scope)).counts,{pending:0,building:0,ready:4,failed:0});
});

test('an empty rebuild invalidates a model result still in flight',async t=>{
  const {backend,scope,store,semantic,save,queue,rebuild}=await setup(t);
  const started=gate(),release=gate();
  backend.embed=async()=>{started.open();await release.wait;return [[1,0]]};
  await queue(await save('demo'));
  await started.wait;
  store.listProjectArtifacts=()=>[];
  const scan=rebuild();
  try {await Promise.race([scan,sleep(200)]);}finally{release.open();}
  assert.equal((await scan).cases,0);
  await drainEmbeddingQueue();
  assert.equal((await semantic.known(scope)).length,0);
});
