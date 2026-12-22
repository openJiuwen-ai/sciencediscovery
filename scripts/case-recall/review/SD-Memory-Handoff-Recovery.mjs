// From services/api run node --import tsx --input-type=module < SD-Memory-Handoff-Recovery.mjs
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
async function setup(t,fixtureRoot) {
  const root = fixtureRoot ?? await fs.mkdtemp(join(tmpdir(),'sd-rereview-'));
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

import {syncBuiltinESMExports} from 'node:module';
import {spawnSync} from 'node:child_process';

async function pauseDeletion(c,old){
  const commit=c.store.saveCatalog.bind(c.store), entered=gate(), release=gate();
  c.store.saveCatalog=async(...args)=>{
    c.store.saveCatalog=commit;
    await commit(...args);
    entered.open();
    await release.wait;
  };
  const done=c.store.deleteArtifact(c.projectId,old.artifact.id);
  await Promise.race([entered.wait,done.then(()=>{throw Error('missed catalog gate')})]);
  return {done,release:release.open};
}

for(const folder of ['case-index','case-vectors','none']){
  test('retry after failure during final rename / '+folder,async t=>{
    const c=await setup(t);
    const old=await saveAndIndex(c,'alpha');
    const del=()=>c.store.deleteArtifact(c.projectId,old.artifact.id);
    const rename=fs.rename;
    let hits=0;
    fs.rename=async(from,to)=>{
      if(String(to).startsWith(join(c.root,folder)+'/') && hits++===0)
        throw Object.assign(Error('injected rename error'),{code:'EIO'});
      return rename(from,to);
    };
    syncBuiltinESMExports();
    try{
      if(folder==='none')await del();
      else await assert.rejects(del(),/injected rename error/);
    }finally{fs.rename=rename;syncBuiltinESMExports();}
    const before=await state(c);
    await del();await del();
    const after=await state(c);
    const inMemory=[(await c.terms.scopeStatus(c.scope)).entries.length,(await c.semantic.known(c.scope)).length];
    console.log('rename',folder,{hits,before,after,inMemory});
    assert.deepEqual(after,[0,0,0]);
  });
}

for(const mode of ['deleted','completed','third save']){
  test('A failed its embedding, delayed delete hands off to B / '+mode,async t=>{
    const c=await setup(t);
    const good=c.backend.embed;
    c.backend.embed=async()=>{throw Error('temporary model failure')};
    const old=await saveAndIndex(c,'alpha');
    assert.equal(pendingEmbeddingCount(c.scope),1);
    c.backend.embed=good;
    const d=await pauseDeletion(c,old);
    let fresh;
    try{fresh=await c.save('alpha');}finally{d.release();}
    await d.done;
    assert.notEqual(old.artifact.id,fresh.artifact.id);
    assert.equal(old.version.content.hash,fresh.version.content.hash);
    if(mode!=='completed')await c.store.deleteArtifact(c.projectId,fresh.artifact.id);
    await indexSaved(c,fresh);await settle(c);
    if(mode==='third save'){
      fresh=await saveAndIndex(c,'alpha');
      await c.store.deleteArtifact(c.projectId,old.artifact.id);
    }
    const pending=pendingEmbeddingCount(c.scope);
    const counts=await state(c);
    const ids=await owners(c.root,old.artifact.id,fresh.artifact.id);
    await reconcileResearchCaseScope(c.store,c.cas,c.id,c.semantic);
    await settle(c);
    const reconciled=pendingEmbeddingCount(c.scope);
    const retry=await retryEmbeddingScope(c.semantic,c.scope);
    console.log(mode,{pending,counts,ids,reconciled,retry,afterRetry:pendingEmbeddingCount(c.scope)});
    assert.deepEqual(counts,mode==='deleted'?[0,0,0]:[1,1,1]);
    if(mode!=='deleted')assert.deepEqual(ids,['new','new']);
    assert.equal(pending,0);
  });
}

async function child(){
  const {root,projectId,id,oldId,newId,mode}=JSON.parse(process.env.REVIEW_INPUT);
  const store=new SessionStore(root);
  store.setAvailableSkillIds([]);
  await store.load();
  try{
    const cas=new CasStore(root),scope='project:'+projectId;
    const terms=new CaseIndexService(new FileCaseIndex(root));
    const semantic=new SemanticRecall({model:'mock',embed:async()=>[[0,1]]},new SemanticCaseIndex(root,'mock'));
    const c={root,store,id,cas,scope,terms,semantic};
    const before=await owners(root,oldId,newId);
    if(mode==='warm'){await terms.scopeStatus(scope);await semantic.known(scope);}
    if(mode==='rebuild'){await rebuildResearchCaseIndex(store,cas,id,terms,semantic);await settle(c);}
    if(mode==='reconcile'){await reconcileResearchCaseScope(store,cas,id,semantic);await settle(c);}
    const adopted=await owners(root,oldId,newId);
    await store.deleteArtifact(projectId,newId);
    const after=await state(c);
    const ids=await owners(root,oldId,newId);
    await store.deleteArtifact(projectId,newId);
    const repeat=await state(c);
    await store.deleteArtifact(projectId,oldId);
    const oldRetry=await state(c);
    console.log('RESULT '+JSON.stringify({before,adopted,after,ids,repeat,oldRetry}));
  }finally{store.close();}
}
const childCode="// From services/api run node --import tsx --input-type=module < SD-Memory-Handoff-Recovery.mjs\n// Isolated process only. Each test uses a fresh temporary data directory.\nimport fs from 'node:fs/promises';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nimport assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { CasStore } from '@sciencediscovery/cas';\nimport { SessionStore } from './src/store.ts';\nimport { CaseIndexService, FileCaseIndex } from './src/research-case-index.ts';\nimport { SemanticCaseIndex, SemanticRecall } from './src/research-case-semantic.ts';\nimport {\n  reconcileResearchCaseScope, scheduleResearchCaseReconcile, drainEmbeddingQueue, indexResearchCaseForVersion, pendingEmbeddingCount, recallCases,\n  rebuildResearchCaseIndex, retireEmbeddingScopes, retryEmbeddingScope, saveResearchCase,\n} from './src/research-cases.ts';\n\n"+
  [disk,owners,state,countRecords,settle,child].map(fn=>fn.toString()).join('\n')+'\nawait child();';

async function seed(){
  const c=await setup({after:()=>{}},process.env.REVIEW_ROOT);
  const old=await saveAndIndex(c,'alpha');
  const {root,projectId,id}=c;
  const oldId=old.artifact.id;
  await pauseDeletion(c,old);
  const fresh=await c.save('alpha');
  const newId=fresh.artifact.id;
  assert.notEqual(oldId,newId);
  assert.equal(old.version.content.hash,fresh.version.content.hash);
  // Only the isolated fixture writer exits. No service process is touched.
  await fs.writeFile(join(root,'review-input.json'),JSON.stringify({root,projectId,id,oldId,newId}));
  process.exit(0);
}
const seedCode="// From services/api run node --import tsx --input-type=module < SD-Memory-Handoff-Recovery.mjs\n// Isolated process only. Each test uses a fresh temporary data directory.\nimport fs from 'node:fs/promises';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nimport assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { CasStore } from '@sciencediscovery/cas';\nimport { SessionStore } from './src/store.ts';\nimport { CaseIndexService, FileCaseIndex } from './src/research-case-index.ts';\nimport { SemanticCaseIndex, SemanticRecall } from './src/research-case-semantic.ts';\nimport {\n  reconcileResearchCaseScope, scheduleResearchCaseReconcile, drainEmbeddingQueue, indexResearchCaseForVersion, pendingEmbeddingCount, recallCases,\n  rebuildResearchCaseIndex, retireEmbeddingScopes, retryEmbeddingScope, saveResearchCase,\n} from './src/research-cases.ts';\n\n"+
  [setup,gate,indexSaved,settle,saveAndIndex,pauseDeletion,seed].map(fn=>fn.toString()).join('\n')+'\nawait seed();';
for(const mode of ['cold','warm','reconcile','rebuild']){
  test('process stops after catalog commits for delete A and save B / '+mode,async t=>{
    const root=await fs.mkdtemp(join(tmpdir(),'sd-restart-handoff-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
    const writer=spawnSync(process.execPath,['--import','tsx','--input-type=module'],{
      input:seedCode,encoding:'utf8',timeout:60000,env:{...process.env,REVIEW_ROOT:root}
    });
    assert.equal(writer.status,0,writer.stderr);
    const args=JSON.parse(await fs.readFile(join(root,'review-input.json'),'utf8'));
    const run=spawnSync(process.execPath,['--import','tsx','--input-type=module'],{
      input:childCode,encoding:'utf8',timeout:60000,
      env:{...process.env,REVIEW_INPUT:JSON.stringify({...args,mode})}
    });
    assert.equal(run.status,0,run.stderr);
    const result=JSON.parse(run.stdout.split('RESULT ')[1].split('\n')[0]);
    console.log(mode,JSON.stringify(result));
    assert.deepEqual(result.before,['old','old']);
    if(mode==='rebuild')assert.deepEqual(result.adopted,['new','new']);
    if(mode==='reconcile')assert.equal(result.adopted[1],'new');
    assert.deepEqual(result.after,[0,0,0]);
    assert.deepEqual(result.repeat,[0,0,0]);
  });
}
