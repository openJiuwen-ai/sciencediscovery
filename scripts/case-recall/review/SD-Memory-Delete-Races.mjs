// From services/api run node --import tsx --input-type=module < SD-Memory-Delete-Races.mjs
// Isolated process only. Each test uses a fresh temporary data directory.
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  return {source:evidence.version.artifactId,root,store,cas,id,scope,save,backend,semantic,terms,rebuild,queue,
    projectId:project.id, hash:evidence.version.content.hash};
}




async function disk(root,scope) {
  const terms=(await new FileCaseIndex(root).scopeStatus(scope)).entries;
  const vectors=await new SemanticCaseIndex(root,'mock').known(scope);
  return [terms,vectors].map(rows=>rows.map(x=>x.caseId).sort());
}


async function indexSaved(ctx, saved) {
  await indexResearchCaseForVersion(ctx.store,ctx.cas,ctx.terms,ctx.id,saved,ctx.semantic);
}
async function settle(ctx) {
  await ctx.terms.retry(ctx.scope);
  await drainEmbeddingQueue();
}
async function countRecords(ctx) {
  const rows = await disk(ctx.root,ctx.scope);
  return rows.map(items=>items.length);
}

test('deleting a single indexed case keeps its sibling and does not retire the scope',async t=>{
  const c=await setup(t);
  const a=await c.save('alpha'), b=await c.save('beta');
  await c.rebuild();await settle(c);
  await c.store.deleteArtifact(c.projectId,a.version.artifactId);
  const keep=[b.version.content.hash];
  assert.deepEqual(await disk(c.root,c.scope),[keep,keep]);
});

for (const kind of ['case','evidence']) {
  test('a delayed save cannot publish after deleting its '+kind,async t=>{
    const c=await setup(t);
    const a=await c.save('alpha');
    const entered=gate(), release=gate();
    const read=c.cas.storedSize.bind(c.cas);
    let paused=false;
    c.cas.storedSize=async key=>{
      const result=await read(key);
      if(key===c.hash && !paused){paused=true;entered.open();await release.wait;}
      return result;
    };
    const indexing=indexSaved(c,a);
    await Promise.race([entered.wait,indexing.then(()=>{throw Error('gate missed')})]);
    try {
      await c.store.deleteArtifact(c.projectId,kind==='case'?a.version.artifactId:c.source);
      assert.equal((await c.rebuild()).cases,0);
    } finally {release.open();}
    await indexing;await settle(c);
    const recalled=await recallCases(c.store,c.cas,c.id,{query:'alpha'});
    const counts=await countRecords(c);
    console.log(kind,'after delayed save: keyword, term, vector',recalled.total,...counts);
    assert.equal(recalled.total,0);
    assert.deepEqual(counts,[0,0]);
  });
}

test('reconcile removes an invalid citation from the failed queue before manual retry',async t=>{
  const c=await setup(t);
  c.backend.embed=async()=>{throw Error('offline')};
  const a=await c.save('alpha');
  await indexSaved(c,a); await settle(c);
  assert.equal(pendingEmbeddingCount(c.scope),1);
  await c.store.deleteArtifact(c.projectId,c.source);
  await reconcileResearchCaseScope(c.store,c.cas,c.id,c.semantic);
  await drainEmbeddingQueue();
  const pending=pendingEmbeddingCount(c.scope);
  let calls=0;
  c.backend.embed=async()=>{calls++;return [[1,0]]};
  const retry=await retryEmbeddingScope(c.semantic,c.scope);
  console.log('after removing evidence: pending, model calls, retry attempts',pending,calls,retry.attempted);
  assert.deepEqual([pending,calls,retry.attempted],[0,0,0]);
});

test('evidence removal must not send invalid text on a retry before the next scan',async t=>{
  const c=await setup(t);
  c.backend.embed=async()=>{throw Error('offline')};
  const a=await c.save('alpha');
  await indexSaved(c,a);await settle(c);
  assert.equal(pendingEmbeddingCount(c.scope),1);
  await c.store.deleteArtifact(c.projectId,c.source);
  let calls=0;
  c.backend.embed=async()=>{calls++;return [[1,0]]};
  await retryEmbeddingScope(c.semantic,c.scope);
  const counts=await countRecords(c);
  const hits=await recallCases(c.store,c.cas,c.id,{query:'alpha'});
  console.log('before next scan: keyword, model calls, term, vector',hits.total,calls,...counts);
  assert.equal(hits.total,0);
  assert.deepEqual([calls,counts[1]],[0,0]);
});

test('deleting a case while the model runs still discards the result',async t=>{
  const c=await setup(t);
  const entered=gate(),release=gate();
  c.backend.embed=async()=>{entered.open();await release.wait;return [[1,0]]};
  const a=await c.save('alpha');
  await indexSaved(c,a);
  await entered.wait;
  try{await c.store.deleteArtifact(c.projectId,a.version.artifactId);}
  finally{release.open();}
  await settle(c);
  assert.deepEqual(await countRecords(c),[0,0]);
});

test('retrying a deletion after a transient index cleanup failure repairs the file',async t=>{
  const c=await setup(t);
  const a=await c.save('alpha');
  await c.rebuild();await settle(c);
  const remove=c.terms.backend.remove.bind(c.terms.backend);
  let cleanups=0;
  c.terms.backend.remove=async(...args)=>{
    if(++cleanups===1)throw Object.assign(Error('injected index I/O failure'),{code:'EIO'});
    return remove(...args);
  };
  let response='ok';
  try{await c.store.deleteArtifact(c.projectId,a.version.artifactId);}
  catch(err){response=err.message;}
  const exists=c.store.listProjectArtifacts(c.projectId).some(x=>x.id===a.version.artifactId);
  await c.store.deleteArtifact(c.projectId,a.version.artifactId);
  await settle(c);
  const counts=await countRecords(c);
  console.log('first response, still active, cleanup calls, records after retry',response,exists,cleanups,...counts);
  assert.equal(exists,false);
  assert.deepEqual(counts,[0,0]);
});

test('removing a case between term and vector writes cannot re-enable its vector',async t=>{
  const c=await setup(t);
  const a=await c.save('alpha');
  const original=c.terms.index.bind(c.terms);
  const entered=gate(),release=gate();
  c.terms.index=async(...args)=>{
    await original(...args);
    entered.open();
    await release.wait;
  };
  const saving=indexSaved(c,a);
  await Promise.race([entered.wait,saving.then(()=>{throw Error('gate missed')})]);
  try {
    await c.store.deleteArtifact(c.projectId,a.version.artifactId);
  } finally {release.open();}
  await saving;await settle(c);
  const counts=await countRecords(c);
  console.log('case removed after term step, remaining term and vector',...counts);
  assert.deepEqual(counts,[0,0]);
});

test('a queued case deleted and then saved again can be embedded',async t=>{
  const c=await setup(t);
  const entered=gate(),release=gate();
  let calls=0;
  c.backend.embed=async()=>{calls++;entered.open();await release.wait;return [[1,0]]};
  const hold=await c.save('holding');
  await indexSaved(c,hold);
  await entered.wait;
  try{
    const queued=await c.save('queued');
    await indexSaved(c,queued);
    await c.store.deleteArtifact(c.projectId,queued.version.artifactId);
    const fresh=await c.save('queued');
    assert.equal(fresh.version.content.hash,queued.version.content.hash);
    await indexSaved(c,fresh);
  }finally{release.open();}
  await settle(c);
  await reconcileResearchCaseScope(c.store,c.cas,c.id,c.semantic);
  await drainEmbeddingQueue();
  const counts=await countRecords(c);
  const recall=await recallCases(c.store,c.cas,c.id,{query:'compare'});
  console.log('model calls, keyword, term, vector after resave',calls,recall.total,...counts);
  assert.equal(recall.total,2);
  assert.deepEqual(counts,[2,2]);
});
