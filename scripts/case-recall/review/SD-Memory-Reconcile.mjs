// From services/api run node --import tsx --input-type=module < SD-Memory-Reconcile.mjs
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
  reconcileResearchCaseScope, scheduleResearchCaseReconcile, drainEmbeddingQueue, indexResearchCaseForVersion, pendingEmbeddingCount, recallCases,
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



for(const mode of ['reconcile','rebuild']){
  test(mode+' preserves a new case committed during scanning',async t=>{
    const {store,cas,id,scope,root,save,terms,semantic,hash,rebuild}=await setup(t);
    await save('A');
    await rebuild();
    await drainEmbeddingQueue();
    const read=cas.storedSize.bind(cas);
    const entered=gate(),release=gate();
    let first=true;
    cas.storedSize=async key=>{
      const size=await read(key);
      if(first && key===hash){first=false;entered.open();await release.wait;}
      return size;
    };
    const scan=mode==='rebuild'?rebuild():reconcileResearchCaseScope(store,cas,id,semantic);
    await Promise.race([entered.wait,scan.then(()=>{throw Error('missing read gate')})]);
    const counts=async()=>[(await new FileCaseIndex(root).scopeStatus(scope)).counts.ready,
      (await new SemanticCaseIndex(root,'mock').known(scope)).length];
    try{
      const next=await save('B');
      await indexResearchCaseForVersion(store,cas,terms,id,next,semantic);
      await terms.retry(scope);
      await drainEmbeddingQueue();
      assert.deepEqual(await counts(),[2,2],'precondition');
    }finally{release.open();}
    await scan;
    await drainEmbeddingQueue();
    assert.equal((await recallCases(store,cas,id,{query:'compare'})).total,2);
    assert.deepEqual(await counts(),[2,2],'counts after releasing scan (term, vector)');
  });
}

test('a late failure after an empty rebuild cannot revive a stale case on retry',async t=>{
  const {backend,scope,store,save,queue,rebuild,semantic}=await setup(t);
  const started=gate(),release=gate();
  backend.embed=async()=>{started.open();await release.wait;throw Error('offline')};
  await queue(await save('demo'));
  await started.wait;
  store.listProjectArtifacts=()=>[];
  const scan=rebuild();
  try {await Promise.race([scan,sleep(200)]);}finally{release.open();}
  assert.equal((await scan).cases,0);
  await drainEmbeddingQueue();
  const pending=pendingEmbeddingCount(scope);
  backend.embed=async()=>[[1,0]];
  await retryEmbeddingScope(semantic,scope);
  assert.deepEqual([pending,(await semantic.known(scope)).length],[0,0],'pending before retry and known after retry');
});

test('a repeated status read does not retry an offline model indefinitely',async t=>{
  const {store,cas,id,scope,save,backend,semantic}=await setup(t);
  await save('demo');
  let calls=0;
  backend.embed=async()=>{calls++;throw Error('offline')};
  for(let i=0;i<3;i++){
    scheduleResearchCaseReconcile(store,cas,id,semantic);
    await sleep(150);
    await drainEmbeddingQueue();
  }
  assert.equal(pendingEmbeddingCount(scope),1);
  assert.equal(calls,1,'three sequential schedules for an unchanged scope');
});
