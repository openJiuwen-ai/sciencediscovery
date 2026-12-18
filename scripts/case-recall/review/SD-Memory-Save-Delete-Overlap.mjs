// From services/api run node --import tsx --input-type=module < SD-Memory-Save-Delete-Overlap.mjs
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




// Inspect files directly. A second FileCaseIndex instance would register another writer.
async function disk(root) {
  const count=async dir=>{
    const folder=join(root,dir);
    const files=(await fs.readdir(folder).catch(err=>{if(err.code==='ENOENT')return [];throw err;}))
      .filter(name=>name.endsWith('.json'));
    const ids=[];
    for(const f of files){
      const data=JSON.parse(await fs.readFile(join(folder,f),'utf8'));
      ids.push(...(data.vectors??data).map(x=>x.caseId));
    }
    return ids;
  };
  return [await count('case-index'),await count('case-vectors')];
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


async function saveAndIndex(c,goal) {
  const item=await c.save(goal);
  await indexSaved(c,item);
  await settle(c);
  return item;
}

async function state(c) {
  const keywords=(await recallCases(c.store,c.cas,c.id,{query:'compare'})).total;
  const [term,vector]=await countRecords(c);
  return [keywords,term,vector];
}

for(const mode of ['retry','late notification']) {
  test('same hash, new artifact survives old delete '+mode,async t=>{
    const c=await setup(t);
    const old=await saveAndIndex(c,'alpha');
    const release=gate(), entered=gate();
    let deletion;
    if(mode==='retry') {
      const remove=c.terms.backend.remove.bind(c.terms.backend);
      c.terms.backend.remove=async()=>{throw Object.assign(new Error('injected EIO'),{code:'EIO'})};
      await assert.rejects(c.store.deleteArtifact(c.projectId,old.artifact.id),/injected EIO/);
      c.terms.backend.remove=remove;
    }else{
      const commit=c.store.saveCatalog.bind(c.store);
      c.store.saveCatalog=async(...args)=>{
        c.store.saveCatalog=commit;
        await commit(...args);
        entered.open();
        await release.wait;
      };
      deletion=c.store.deleteArtifact(c.projectId,old.artifact.id);
      await Promise.race([entered.wait,deletion.then(()=>{throw Error('gate missed')})]);
    }
    let before;
    try{
      const fresh=await saveAndIndex(c,'alpha');
      assert.notEqual(old.artifact.id,fresh.artifact.id);
      assert.equal(old.version.content.hash,fresh.version.content.hash);
      before=await state(c);
    }finally{release.open();}
    if(deletion)await deletion;
    else await c.store.deleteArtifact(c.projectId,old.artifact.id);
    await settle(c);
    const after=await state(c);
    console.log('same hash',mode, 'keyword/term/vector',before,after);
    assert.deepEqual(before,[1,1,1]);
    assert.deepEqual(after,[1,1,1]);
  });
}

test('deletion completes while the case has checked its evidence but is not yet published',async t=>{
  const c=await setup(t);
  const entered=gate(),release=gate();
  const put=c.cas.put.bind(c.cas);
  c.cas.put=async(...args)=>{
    c.cas.put=put;
    const ref=await put(...args);
    entered.open();
    await release.wait;
    return ref;
  };
  const save=c.save('alpha');
  await Promise.race([entered.wait,save.then(()=>{throw Error('gate missed')})]);
  try{await c.store.deleteArtifact(c.projectId,c.source);}finally{release.open();}
  const result=await save.then(value=>({value}),error=>({error}));
  if(result.value)await indexSaved(c,result.value);
  await settle(c);
  const cases=c.store.listProjectArtifacts(c.projectId).filter(a=>a.originMeta?.kind==='sd-research-case-v1');
  console.log('evidence deleted before publication, save success, catalog cases, keyword/term/vector',
    Boolean(result.value),cases.length,await state(c));
  assert.equal(cases.length,0);
  assert.ok(result.error);
});

test('a sibling insertion while the case is re-read preserves both',async t=>{
  const c=await setup(t);
  const a=await c.save('alpha');
  const read=c.cas.storedSize.bind(c.cas),entered=gate(),release=gate();
  c.cas.storedSize=async key=>{
    const result=await read(key);
    if(key===c.hash){c.cas.storedSize=read;entered.open();await release.wait;}
    return result;
  };
  const first=indexSaved(c,a);
  await Promise.race([entered.wait,first.then(()=>{throw Error('gate missed')})]);
  try{await saveAndIndex(c,'beta');}finally{release.open();}
  await first;await settle(c);
  assert.deepEqual(await state(c),[2,2,2]);
});

test('a fresh save does not inherit failure of a deleted case whose model call is running',async t=>{
  const c=await setup(t);
  const entered=gate(),release=gate();
  let calls=0;
  c.backend.embed=async()=>{
    if(++calls===1){entered.open();await release.wait;throw Error('old request failed');}
    return [[1,0]];
  };
  const old=await c.save('alpha');
  await indexSaved(c,old);
  await entered.wait;
  try{
    await c.store.deleteArtifact(c.projectId,old.artifact.id);
    const fresh=await c.save('alpha');
    assert.notEqual(old.artifact.id,fresh.artifact.id);
    assert.equal(old.version.content.hash,fresh.version.content.hash);
    await indexSaved(c,fresh);
  }finally{release.open();}
  await settle(c);
  const pending=pendingEmbeddingCount(c.scope);
  const actual=await state(c);
  console.log('late failure: model calls, pending, keyword/term/vector',calls,pending,actual);
  assert.deepEqual(actual,[1,1,1]);
  assert.equal(pending,0);
});

test('a cleanup retry remains effective after a process restart',async t=>{
  const c=await setup(t);
  const item=await saveAndIndex(c,'alpha');
  c.terms.backend.remove=async()=>{throw new Error('injected cleanup failure')};
  await assert.rejects(c.store.deleteArtifact(c.projectId,item.artifact.id),/injected/);
  const {spawnSync}=await import('node:child_process');
  const script=`
    import {SessionStore} from './src/store.ts';
    import {CaseIndexService,FileCaseIndex} from './src/research-case-index.ts';
    const {ROOT,PID1,AID}=process.env;
    const store=new SessionStore(ROOT);store.setAvailableSkillIds([]);await store.load();
    const terms=new CaseIndexService(new FileCaseIndex(ROOT));
    try {
      await store.deleteArtifact(PID1,AID);
      console.log('child terms', (await terms.scopeStatus('project:'+PID1)).entries.length);
    } finally {store.close();}
  `;
  const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',script],
    {encoding:'utf8',env:{...process.env,ROOT:c.root,PID1:c.projectId,AID:item.artifact.id},timeout:45000});
  assert.equal(child.status,0,child.stderr);
  const counts=await countRecords(c);
  console.log('retry in a fresh process',child.stdout.trim(),counts);
  assert.deepEqual(counts,[0,0]);
});

test('removing one evidence artifact preserves a sibling with independent evidence',async t=>{
  const c=await setup(t);
  await saveAndIndex(c,'alpha');
  const alt=await c.store.createArtifactVersion({sessionId:c.id,kind:'dataset',mediaType:'text/csv',
    logicalName:'second.csv',content:await c.cas.put('value\n2')});
  const b=await saveResearchCase(c.store,c.cas,c.id,{goal:'beta',action:'compare',outcome:'ok',
    conditions:'batch',limitations:'one batch',evidenceVersionIds:[alt.version.id]});
  await indexSaved(c,b);await settle(c);
  await c.store.deleteArtifact(c.projectId,c.source);
  const keep=[b.version.content.hash];
  assert.deepEqual(await disk(c.root),[keep,keep]);
  assert.deepEqual(await state(c),[1,1,1]);
});

test('a completed delete followed by an identical save without pending cleanup is safe',async t=>{
  const c=await setup(t);
  const old=await saveAndIndex(c,'alpha');
  await c.store.deleteArtifact(c.projectId,old.artifact.id);
  const fresh=await saveAndIndex(c,'alpha');
  assert.notEqual(old.artifact.id,fresh.artifact.id);
  assert.equal(old.version.content.hash,fresh.version.content.hash);
  await c.store.deleteArtifact(c.projectId,old.artifact.id);
  assert.deepEqual(await state(c),[1,1,1]);
});
