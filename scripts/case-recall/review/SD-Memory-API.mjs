// From services/api run node --import tsx --input-type=module < SD-Memory-API.mjs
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
    store.close();
    await fs.rm(root, { recursive:true, force:true });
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
  return {root,store,cas,id,scope,save,backend,semantic,terms,rebuild,queue};
}

for (const kind of ['semantic','term']) {
  test(kind + ' deletion wins even if temporary file is complete',async t => {
    const {root,scope,semantic,terms} = await setup(t);
    const entered = gate(), release = gate();
    const original = fs.rename;
    fs.rename = async (a,b) => {
      if (String(a).startsWith(root+'/') && String(a).endsWith('.tmp')) {
        entered.open();
        await release.wait;
      }
      return original(a,b);
    };
    syncBuiltinESMExports();
    try {
      const write = kind==='semantic'
        ? semantic.remember(scope,[{caseId:'C',text:'demo'}])
        : terms.rebuild([{scopeId:scope,caseId:'C',evidenceSignature:'s',text:'demo'}],scope);
      await Promise.race([entered.wait,write.then(()=>{throw Error('rename gate did not run')})]);
      if (kind==='semantic') retireEmbeddingScopes([scope]);
      const deletion = kind==='semantic' ? semantic.forget(scope) : terms.retire([scope]);
      await Promise.race([deletion, sleep(200)]);
      release.open();
      await Promise.all([write,deletion]);
      const records = kind==='semantic' ? await new SemanticCaseIndex(root,'mock').known(scope)
        : (await new FileCaseIndex(root).scopeStatus(scope)).entries;
      assert.equal(records.length,0,'records present on disk after deletion');
    } finally {
      release.open();
      fs.rename=original;
      syncBuiltinESMExports();
    }
  });
}

test('late model failure must not recreate a retired retry entry',async t=>{
  const {scope,semantic,backend,queue,save} = await setup(t);
  const entered=gate(), release=gate();
  backend.embed=async()=>{entered.open();await release.wait;throw Error('offline')};
  await queue(await save('demo'));
  await entered.wait;
  retireEmbeddingScopes([scope]);
  try { await semantic.forget(scope); } finally { release.open(); }
  await drainEmbeddingQueue();
  assert.equal(pendingEmbeddingCount(scope),0);
});

test('rebuild with transient CAS read failure preserves the previous valid indexes',async t=>{
  const {scope,cas,save,terms,semantic,rebuild} = await setup(t);
  await save('demo');
  await rebuild();
  await drainEmbeddingQueue();
  const counts=async()=>[(await terms.scopeStatus(scope)).counts.ready,(await semantic.known(scope)).length];
  assert.deepEqual(await counts(),[1,1]);
  const original=cas.read;
  cas.read=async()=>{throw Object.assign(Error('transient read'),{code:'EIO'})};
  try { await rebuild().catch(()=>{}); } finally { cas.read=original; }
  await drainEmbeddingQueue();
  assert.deepEqual(await counts(),[1,1]);
});

test('an empty rebuild invalidates retry work for absent cases',async t=>{
  const {scope,store,save,semantic,backend,queue,rebuild} = await setup(t);
  backend.embed=async()=>{throw Error('offline')};
  await queue(await save('demo'));
  await drainEmbeddingQueue();
  assert.equal(pendingEmbeddingCount(scope),1);
  store.listProjectArtifacts=()=>[];
  assert.equal((await rebuild()).cases,0);
  backend.embed=async()=>[[1,0]];
  await retryEmbeddingScope(semantic,scope);
  assert.equal((await semantic.known(scope)).length,0);
});

test('one text-only hit vs a stronger dual-channel hit',async t=>{
  const {save,store,cas,id} = await setup(t);
  await save('aa');
  const strong=await save('aa bb');
  const caseId=strong.version.content.hash;
  const on=await recallCases(store,cas,id,{query:'aa bb',limit:1},undefined,
    {search:async()=>[{caseId,score:0.99}]});
  assert.equal(on.hits[0]?.caseId,caseId);
  assert.equal(on.hits[0]?.matchType,'text+semantic');
});

test('retry joining a running build waits for the additional pass',async t=>{
  const {root,scope}=await setup(t);
  const be=new FileCaseIndex(root);
  const svc=new CaseIndexService(be);
  const original=be.mark.bind(be);
  const start=gate(),go=gate(),finish=gate();
  be.mark=async(s,id,state,...rest)=>{
    if(state==='building' && id==='a'){start.open();await go.wait;}
    if(state==='building' && id==='b')await finish.wait;
    return original(s,id,state,...rest);
  };
  const save=caseId=>svc.index([{scopeId:scope,caseId,evidenceSignature:'s',text:caseId}]);
  await save('a');
  await start.wait;
  await save('b');
  const retry=svc.retry(scope);
  go.open();
  await Promise.race([retry,sleep(200)]);
  finish.open();
  const report=await retry;
  for(let i=0;i<100 && (await svc.scopeStatus(scope)).counts.ready<2;i++) await sleep(10);
  assert.equal((await svc.scopeStatus(scope)).counts.ready,2);
  assert.equal(report.ready,2,'retry returned before second item became ready');
});
