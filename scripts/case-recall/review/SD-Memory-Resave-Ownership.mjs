// From services/api run node --import tsx --input-type=module < SD-Memory-Resave-Ownership.mjs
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
  return {ev:evidence.version.id,source:evidence.version.artifactId,root,store,cas,id,scope,save,backend,semantic,terms,rebuild,queue,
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

async function owners(root,oldId,newId){
  async function read(dir){
    const folder=join(root,dir);
    const names=await fs.readdir(folder).catch(e=>{if(e.code==='ENOENT')return [];throw e});
    const seen=[];
    for(const f of names.filter(n=>n.endsWith('.json'))){
      const data=JSON.parse(await fs.readFile(join(folder,f),'utf8'));
      for(const x of data.vectors??data)seen.push(x.sourceId===oldId?'old':x.sourceId===newId?'new':'other');
    }
    return seen.join(',')||'-';
  }
  return [await read('case-index'),await read('case-vectors')];
}

for(const mode of ['finished','delete again','delete evidence','rebuild after failure','retry after failure']){
  test('old deletion notified while resave is embedding / '+mode,async t=>{
    const c=await setup(t);
    const old=await saveAndIndex(c,'alpha');
    const commit=c.store.saveCatalog.bind(c.store);
    const entered=gate(),release=gate(),embedding=gate(),answer=gate();
    c.store.saveCatalog=async(...args)=>{
      c.store.saveCatalog=commit;
      await commit(...args);
      entered.open();
      await release.wait;
    };
    const deletion=c.store.deleteArtifact(c.projectId,old.artifact.id);
    await Promise.race([entered.wait,deletion.then(()=>{throw Error('gate missed')})]);
    let calls=0;
    c.backend.embed=async()=>{
      if(++calls===1){
        embedding.open();
        await answer.wait;
        if(mode.endsWith('failure'))throw Error('temporary failure');
      }
      return [[0,1]];
    };
    let fresh;
    try{
      fresh=await c.save('alpha');
      assert.notEqual(old.artifact.id,fresh.artifact.id);
      assert.equal(old.version.content.hash,fresh.version.content.hash);
      await indexSaved(c,fresh);
      await Promise.race([embedding.wait,drainEmbeddingQueue().then(()=>{throw Error('no new call')})]);
      release.open();
      await deletion;
      if(mode.startsWith('delete ')){
        await c.store.deleteArtifact(c.projectId,mode==='delete again'?fresh.artifact.id:c.source);
      }
    }finally{release.open();answer.open();}
    await settle(c);
    if(mode.startsWith('rebuild')){await c.rebuild();await settle(c);}
    if(mode.startsWith('retry')){await retryEmbeddingScope(c.semantic,c.scope);await settle(c);}
    const before=await owners(c.root,old.artifact.id,fresh.artifact.id);
    if(!mode.startsWith('delete '))await c.store.deleteArtifact(c.projectId,fresh.artifact.id);
    await settle(c);
    const after=await state(c);
    console.log(mode,{calls,before,after,finalSources:await owners(c.root,old.artifact.id,fresh.artifact.id)});
    assert.deepEqual(after,[0,0,0]);
    if(!mode.startsWith('delete '))assert.deepEqual(before,['new','new']);
  });
}

for(const mode of ['delete before term','save completes']){
  test('delayed old notification while resave is reading / '+mode,async t=>{
    const c=await setup(t);
    const old=await saveAndIndex(c,'alpha');
    const commit=c.store.saveCatalog.bind(c.store);
    const entered=gate(),release=gate(),reading=gate(),resume=gate();
    c.store.saveCatalog=async(...args)=>{
      c.store.saveCatalog=commit;
      await commit(...args);
      entered.open();
      await release.wait;
    };
    const deletion=c.store.deleteArtifact(c.projectId,old.artifact.id);
    await Promise.race([entered.wait,deletion.then(()=>{throw Error('catalog gate missed')})]);
    let fresh,indexing;
    try{
      fresh=await c.save('alpha');
      assert.notEqual(old.artifact.id,fresh.artifact.id);
      assert.equal(old.version.content.hash,fresh.version.content.hash);
      const size=c.cas.storedSize.bind(c.cas);
      c.cas.storedSize=async key=>{
        const result=await size(key);
        if(key===c.hash){c.cas.storedSize=size;reading.open();await resume.wait;}
        return result;
      };
      indexing=indexSaved(c,fresh);
      await Promise.race([reading.wait,indexing.then(()=>{throw Error('read gate missed')})]);
      release.open();
      await deletion;
      if(mode==='delete before term')await c.store.deleteArtifact(c.projectId,fresh.artifact.id);
    }finally{release.open();resume.open();}
    await indexing;
    await settle(c);
    const counts=await state(c);
    const ids=await owners(c.root,old.artifact.id,fresh.artifact.id);
    if(mode==='save completes'){
      assert.deepEqual(counts,[1,1,1]);
      assert.deepEqual(ids,['new','new']);
      await c.store.deleteArtifact(c.projectId,fresh.artifact.id);
    }
    const after=await state(c);
    await c.store.deleteArtifact(c.projectId,fresh.artifact.id);
    const repeated=await state(c);
    await c.rebuild();await settle(c);
    const repaired=await state(c);
    console.log(mode,{counts,ids,after,repeated,repaired});
    assert.deepEqual(after,[0,0,0]);
    assert.deepEqual(repeated,[0,0,0]);
    assert.deepEqual(repaired,[0,0,0]);
  });
}

async function inChild(){
  const {root,scope,id,ev,projectId,oldId,warm}=JSON.parse(process.env.SD_TEST_ARGS);
  const store=new SessionStore(root);
  store.setAvailableSkillIds([]);
  await store.load();
  try{
    const cas=new CasStore(root);
    const terms=new CaseIndexService(new FileCaseIndex(root));
    const semantic=new SemanticRecall({model:'mock',embed:async()=>[[0,1]]},new SemanticCaseIndex(root,'mock'));
    const c={store,cas,root,scope,id,terms,semantic};
    if(warm){await terms.scopeStatus(scope);await semantic.known(scope);}
    const fresh=await saveResearchCase(store,cas,id,{goal:'alpha',action:'compare',outcome:'unchanged',
      conditions:'batch',limitations:'one batch',evidenceVersionIds:[ev]});
    const newId=fresh.artifact.id;
    assert.notEqual(oldId,newId);
    await indexSaved(c,fresh);
    await settle(c);
    await store.deleteArtifact(projectId,oldId);
    const before=await owners(root,oldId,newId);
    const counts=await state(c);
    await store.deleteArtifact(projectId,newId);
    await settle(c);
    console.log('RESULT '+JSON.stringify({before,counts,after:await state(c),finalSources:await owners(root,oldId,newId)}));
  } finally{store.close();}
}

for(const warm of [false,true]){
  test('new process resaves after interrupted cleanup, preload='+warm,async t=>{
    const c=await setup(t);
    const old=await saveAndIndex(c,'alpha');
    const {root,scope,id,ev,projectId}=c;
    const oldId=old.artifact.id;
    const fail=async()=>{throw Error('injected cleanup failure')};
    c.terms.backend.remove=fail;
    const original=SemanticCaseIndex.prototype.remove;
    SemanticCaseIndex.prototype.remove=fail;
    try{await assert.rejects(c.store.deleteArtifact(projectId,oldId),/injected cleanup/);}
    finally{SemanticCaseIndex.prototype.remove=original;}
    assert.deepEqual(await owners(root,oldId,''),['old','old']);
    const {spawnSync}=await import('node:child_process');
    const child=spawnSync(process.execPath,['--import','tsx','--input-type=module'],{
      input:childSource,encoding:'utf8',timeout:45000,
      env:{...process.env,SD_TEST_ARGS:JSON.stringify({root,scope,id,ev,projectId,oldId,warm})}
    });
    assert.equal(child.status,0,child.stderr);
    const result=JSON.parse(child.stdout.split('RESULT ')[1].split('\n')[0]);
    console.log('preload',warm,result);
    assert.deepEqual(result.counts,[1,1,1]);
    assert.deepEqual(result.before,['new','new']);
    assert.deepEqual(result.after,[0,0,0]);
  });
}

const childSource="// From services/api run node --import tsx --input-type=module < SD-Memory-Resave-Ownership.mjs\n// Isolated process only. Each test uses a fresh temporary data directory.\nimport fs from 'node:fs/promises';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nimport assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { CasStore } from '@sciencediscovery/cas';\nimport { SessionStore } from './src/store.ts';\nimport { CaseIndexService, FileCaseIndex } from './src/research-case-index.ts';\nimport { SemanticCaseIndex, SemanticRecall } from './src/research-case-semantic.ts';\nimport {\n  reconcileResearchCaseScope, scheduleResearchCaseReconcile, drainEmbeddingQueue, indexResearchCaseForVersion, pendingEmbeddingCount, recallCases,\n  rebuildResearchCaseIndex, retireEmbeddingScopes, retryEmbeddingScope, saveResearchCase,\n} from './src/research-cases.ts';\n\n"+[disk,indexSaved,settle,countRecords,state,owners,inChild].map(fn=>fn.toString()).join('\n')+'\nawait inChild();';
