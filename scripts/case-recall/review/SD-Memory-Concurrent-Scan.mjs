// From services/api run node --import tsx --input-type=module < SD-Memory-Concurrent-Scan.mjs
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




async function disk(root,scope) {
  const terms=(await new FileCaseIndex(root).scopeStatus(scope)).entries;
  const vectors=await new SemanticCaseIndex(root,'mock').known(scope);
  return [terms,vectors].map(rows=>rows.map(x=>x.caseId).sort());
}

for(const mode of ['reconcile','rebuild']) {
  test(mode+' cannot undo a newer cleanup after a single case is deleted',async t=>{
    const {root,store,cas,id,scope,save,projectId,semantic,rebuild,hash}=await setup(t);
    const a=await save('old case');
    await rebuild();
    await drainEmbeddingQueue();
    const read=cas.storedSize.bind(cas), entered=gate(),release=gate();
    let first=true;
    cas.storedSize=async key=>{
      const size=await read(key);
      if(first && key===hash){first=false;entered.open();await release.wait;}
      return size;
    };
    const old=mode==='rebuild'?rebuild():reconcileResearchCaseScope(store,cas,id,semantic);
    await Promise.race([entered.wait,old.then(()=>{throw Error('read gate not reached')})]);
    try{
      await store.deleteArtifact(projectId,a.version.artifactId);
      assert.equal((await recallCases(store,cas,id,{query:'old case'})).total,0);
      assert.equal((await rebuild()).cases,0);
      assert.deepEqual(await disk(root,scope),[[],[]],'newer rebuild removed the old case');
    }finally{release.open();}
    await old;
    await drainEmbeddingQueue();
    const after=await disk(root,scope);
    console.log(mode,'records after cleanup and old scan',after.map(r=>r.length));
    assert.deepEqual(after,[[],[]]);
  });
}

test('a rebuild catches up after four consecutive saves, including the preexisting case',async t=>{
  const {root,store,cas,id,scope,terms,semantic,save,rebuild}=await setup(t);
  const original=await save('imported A');
  const read=cas.storedSize.bind(cas);
  let writes=0;
  cas.storedSize=async key=>{
    const size=await read(key);
    if(key===original.version.content.hash && writes<4){
      const b=await save('additional '+(++writes));
      await indexResearchCaseForVersion(store,cas,terms,id,b,semantic);
    }
    return size;
  };
  const result=await rebuild();
  await drainEmbeddingQueue();
  await terms.retry(scope);
  await sleep(250);
  const current=(await recallCases(store,cas,id,{query:'compare'})).total;
  const persisted=await disk(root,scope);
  console.log('after saves',writes,'rebuild result',result.cases,'valid cases',current,'indexed',persisted.map(x=>x.length));
  assert.equal(current,5);
  assert.deepEqual(persisted.map(x=>x.length),[5,5]);
});

test('a save while a term rebuild is paused at rename remains on disk',async t=>{
  const {root,store,cas,id,scope,terms,semantic,save,rebuild}=await setup(t);
  const a=await save('A');
  const rename=fs.rename,entered=gate(),release=gate();
  let first=true;
  fs.rename=async(from,to)=>{
    if(first && String(from).startsWith(join(root,'case-index')+'/')){
      first=false;entered.open();await release.wait;
    }
    return rename(from,to);
  };
  syncBuiltinESMExports();
  const scan=rebuild();
  try{
    await Promise.race([entered.wait,scan.then(()=>{throw Error('rename gate not reached')})]);
    const b=await save('B');
    const saveWork=indexResearchCaseForVersion(store,cas,terms,id,b,semantic);
    await sleep(40);
    release.open();
    await Promise.all([scan,saveWork]);
    await terms.retry(scope);
    await drainEmbeddingQueue();
    const expected=[a.version.content.hash,b.version.content.hash].sort();
    assert.deepEqual(await disk(root,scope),[expected,expected]);
  }finally{
    release.open();fs.rename=rename;syncBuiltinESMExports();
  }
});

test('a save between vector enumeration and cleanup is preserved',async t=>{
  const {root,store,cas,id,scope,terms,semantic,save,rebuild}=await setup(t);
  const a=await save('A');
  await rebuild();await drainEmbeddingQueue();
  await semantic.remember(scope,[{caseId:'stale',text:'stale'}]);
  const forget=semantic.forget.bind(semantic),entered=gate(),release=gate();
  let first=true;
  semantic.forget=async(...args)=>{
    if(first){first=false;entered.open();await release.wait;}
    return forget(...args);
  };
  const scan=reconcileResearchCaseScope(store,cas,id,semantic);
  await Promise.race([entered.wait,scan.then(()=>{throw Error('cleanup gate not reached')})]);
  let b;
  try{
    b=await save('B');
    await indexResearchCaseForVersion(store,cas,terms,id,b,semantic);
    await drainEmbeddingQueue();
  }finally{release.open();}
  await scan;
  await drainEmbeddingQueue();
  assert.deepEqual((await disk(root,scope))[1],[a.version.content.hash,b.version.content.hash].sort());
});

test('a completed schedule is invalidated by deletion of a single case',async t=>{
  const {root,store,cas,id,scope,save,semantic,rebuild,projectId}=await setup(t);
  const a=await save('remove me');
  await rebuild();
  await drainEmbeddingQueue();
  let reads=0;
  const enumerate=store.listProjectArtifacts.bind(store);
  store.listProjectArtifacts=(...args)=>{reads++;return enumerate(...args);};
  const request=()=>scheduleResearchCaseReconcile(store,cas,id,semantic);
  request();
  await sleep(250);
  assert.equal(reads,1);
  await store.deleteArtifact(projectId,a.version.artifactId);
  request();
  await sleep(300);
  await drainEmbeddingQueue();
  const result=await disk(root,scope);
  console.log('total scans after two schedules and a deletion',reads,'vectors',result[1].length);
  assert.equal(result[1].length,0);
});

test('retry and background recovery share one model call for the same failure',async t=>{
  const {store,cas,id,scope,save,semantic,backend,queue}=await setup(t);
  backend.embed=async()=>{throw Error('offline')};
  await queue(await save('failed'));
  await drainEmbeddingQueue();
  assert.equal(pendingEmbeddingCount(scope),1);
  const started=gate(), release=gate();
  let calls=0;
  backend.embed=async()=>{calls++;started.open();await release.wait;return [[1,0]];};
  const original=Date.now;
  const now=original();
  Date.now=()=>now+31000;
  let manual;
  try{
    scheduleResearchCaseReconcile(store,cas,id,semantic);
    await Promise.race([started.wait,sleep(1000)]);
    assert.equal(calls,1,'background recovery should start after backoff');
    manual=retryEmbeddingScope(semantic,scope);
    await sleep(30);
  }finally{release.open();Date.now=original;}
  await manual;
  await drainEmbeddingQueue();
  console.log('automatic and explicit calls',calls);
  assert.equal(calls,1);
});

test('a rebuild already waiting in the commit queue cannot overwrite a new save',async t=>{
  const {root,store,cas,id,scope,save,semantic,terms,rebuild}=await setup(t);
  const a=await save('A');
  await rebuild();await drainEmbeddingQueue();
  const entered=gate(),release=gate(),registered=gate();
  const original=fs.rename;
  let first=true;
  fs.rename=async(from,to)=>{
    if(first && String(from).startsWith(join(root,'case-index')+'/')){
      first=false;entered.open();await release.wait;
    }
    return original(from,to);
  };
  syncBuiltinESMExports();
  const behind=terms.backend.mark(scope,a.version.content.hash,'ready');
  const originalRebuild=terms.backend.rebuild.bind(terms.backend);
  terms.backend.rebuild=(...args)=>{
    const result=originalRebuild(...args);
    registered.open();
    return result;
  };
  try{
    await Promise.race([entered.wait,behind.then(()=>{throw Error('rename gate not reached')})]);
    const scan=rebuild();
    await Promise.race([registered.wait,scan.then(()=>{throw Error('queue gate not reached')})]);
    const b=await save('B');
    const saving=indexResearchCaseForVersion(store,cas,terms,id,b,semantic);
    await sleep(30);
    release.open();
    await Promise.all([scan,behind,saving]);
    await terms.retry(scope);
    await drainEmbeddingQueue();
    const ids=[a.version.content.hash,b.version.content.hash].sort();
    assert.deepEqual(await disk(root,scope),[ids,ids]);
  }finally{release.open();fs.rename=original;syncBuiltinESMExports();}
});
