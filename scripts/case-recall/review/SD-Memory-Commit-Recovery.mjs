// From services/api run node --import tsx --input-type=module < SD-Memory-Commit-Recovery.mjs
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


for (const mode of ['case-index','case-vectors','sequential']) {
  test('delete one case, then retire project / '+mode,async t=>{
    const c=await setup(t);
    const a=await saveAndIndex(c,'alpha');
    const sibling=await saveAndIndex(c,'beta');
    const ready=gate(),release=gate(),rename=fs.rename;
    let hits=0;
    fs.rename=async(from,to)=>{
      if(mode!=='sequential' && String(to).startsWith(join(c.root,mode)+'/')){
        if(++hits===1)ready.open();
        await release.wait;
      }
      return rename(from,to);
    };
    syncBuiltinESMExports();
    const initial=c.terms.generation(c.scope),vs=c.semantic.generation(c.scope);
    const first=c.store.deleteArtifact(c.projectId,a.artifact.id);
    try{
      if(mode!=='sequential')await Promise.race([ready.wait,first.then(()=>{throw Error('missed rename gate')})]);
      else await first;
      const second=c.store.deleteProject(c.projectId,c.projectId);
      if(mode!=='sequential'){
        const until=Date.now()+10000;
        while(mode==='case-index'?c.terms.current(c.scope,initial):c.semantic.current(c.scope,vs)){
          if(Date.now()>until)throw Error('retirement did not start');
          await new Promise(r=>setTimeout(r,5));
        }
      }
      release.open();
      await Promise.all([first,second]);
    }finally{release.open();fs.rename=rename;syncBuiltinESMExports();}
    await c.store.whenDeletionsSettle();
    const files=await countRecords(c);
    assert.equal(c.store.getProject(c.projectId),undefined);
    const terms=await c.terms.backend.scopeStatus(c.scope);
    const vectors=await c.semantic.known(c.scope);
    const stale=[terms.entries,vectors].map(rows=>rows.some(r=>r.caseId===sibling.version.content.hash));
    console.log('scope',mode,JSON.stringify({files,stale,hits}));
    assert.deepEqual(files,[0,0]);
    assert.deepEqual(stale,[false,false]);
  });
}

for (const folder of ['case-index','case-vectors']){
  test('adoption retries two failed file replacements / '+folder,async t=>{
    const c=await setup(t);
    const a=await saveAndIndex(c,'alpha');
    const paused=await pauseDeletion(c,a);
    const b=await c.save('alpha');
    const rename=fs.rename;
    let hits=0;
    fs.rename=async(from,to)=>{
      if(String(to).startsWith(join(c.root,folder)+'/')&&++hits<=2)
        throw Object.assign(Error('injected EIO'),{code:'EIO'});
      return rename(from,to);
    };
    syncBuiltinESMExports();
    const retry=()=>c.store.deleteArtifact(c.projectId,a.artifact.id);
    try{
      paused.release();
      await assert.rejects(paused.done,/injected EIO/);
      await assert.rejects(retry(),/injected EIO/);
    }finally{fs.rename=rename;syncBuiltinESMExports();}
    await retry();
    const sources=await owners(c.root,a.artifact.id,b.artifact.id);
    await c.store.deleteArtifact(c.projectId,b.artifact.id);
    const after=await state(c);
    console.log('adoption',folder,JSON.stringify({hits,sources,after}));
    assert.deepEqual(sources,['new','new']);
    assert.deepEqual(after,[0,0,0]);
  });
}
for(const mode of ['remove','keep']){
  test('pending failure of B survives old delete until B is removed / '+mode,async t=>{
    const c=await setup(t);
    const a=await saveAndIndex(c,'alpha');
    await c.store.deleteArtifact(c.projectId,a.artifact.id);
    const good=c.backend.embed;
    c.backend.embed=async()=>{throw Error('offline')};
    const b=await saveAndIndex(c,'alpha');
    await c.store.deleteArtifact(c.projectId,a.artifact.id);
    const retained=pendingEmbeddingCount(c.scope);
    assert.equal(retained,1);
    if(mode==='remove')await c.store.deleteArtifact(c.projectId,b.artifact.id);
    c.backend.embed=good;
    const result=await retryEmbeddingScope(c.semantic,c.scope);
    await settle(c);
    const counts=await state(c);
    console.log('failure',mode,JSON.stringify({retained,result,counts}));
    assert.equal(pendingEmbeddingCount(c.scope),0);
    assert.equal(result.attempted,mode==='remove'?0:1);
    assert.deepEqual(counts,mode==='remove'?[0,0,0]:[1,1,1]);
  });
}

async function seed(){
  const c=await setup({after:()=>{}},process.env.REVIEW_ROOT);
  const a=await saveAndIndex(c,'alpha');
  const {root,projectId,id}=c;
  await pauseDeletion(c,a);
  await fs.writeFile(join(root,'review-input.json'),JSON.stringify({root,projectId,id,old:a.artifact.id}));
  process.exit(0);
}
async function recover(){
  const {root,projectId,id,old,mode}=JSON.parse(process.env.REVIEW_INPUT);
  const store=new SessionStore(root);
  const cas=new CasStore(root),scope='project:'+projectId;
  const terms=new CaseIndexService(new FileCaseIndex(root));
  const model=mode==='model-change'?'mock-v2':'mock';
  const semantic=new SemanticRecall({model,embed:async()=>[[1,0]]},new SemanticCaseIndex(root,model));
  store.setAvailableSkillIds([]);
  await store.load();
  try{
    const c={root,store,id,cas,scope,terms,semantic};
    const before=await state(c);
    assert.deepEqual(before,[0,1,1]);
    const retry=()=>store.deleteArtifact(projectId,old);
    let hit=0,first='ok';
    if(mode==='reconcile'){
      await reconcileResearchCaseScope(store,cas,id,semantic);
      await settle(c);
    }else if(mode==='rebuild'){
      await rebuildResearchCaseIndex(store,cas,id,terms,semantic);
      await settle(c);
    }else if(mode==='retry'||mode==='model-change'){
      await retry();
    }else{
      const original=fs.readFile;
      fs.readFile=async(file,...args)=>{
        if(String(file).startsWith(join(root,mode)+'/') && hit++===0)
          throw Object.assign(Error('temporary read fault'),{code:'EIO'});
        return original(file,...args);
      };
      syncBuiltinESMExports();
      try{await retry();}catch(e){first=e.message;}
      finally{fs.readFile=original;syncBuiltinESMExports();}
      await retry();
    }
    const after=await state(c);
    const memory=[(await terms.scopeStatus(scope)).entries.length,(await semantic.known(scope)).length];
    await retry();
    console.log('RESULT '+JSON.stringify({before,first,hit,after,memory,retry:await state(c)}));
  }finally{store.close();}
}
const common="// From services/api run node --import tsx --input-type=module < SD-Memory-Commit-Recovery.mjs\n// Isolated process only. Each test uses a fresh temporary data directory.\nimport fs from 'node:fs/promises';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nimport assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { CasStore } from '@sciencediscovery/cas';\nimport { SessionStore } from './src/store.ts';\nimport { CaseIndexService, FileCaseIndex } from './src/research-case-index.ts';\nimport { SemanticCaseIndex, SemanticRecall } from './src/research-case-semantic.ts';\nimport {\n  reconcileResearchCaseScope, scheduleResearchCaseReconcile, drainEmbeddingQueue, indexResearchCaseForVersion, pendingEmbeddingCount, recallCases,\n  rebuildResearchCaseIndex, retireEmbeddingScopes, retryEmbeddingScope, saveResearchCase,\n} from './src/research-cases.ts';\n\nimport {syncBuiltinESMExports} from 'node:module';\n";
const seedCode=common+[setup,gate,indexSaved,settle,saveAndIndex,pauseDeletion,seed].map(fn=>fn.toString()).join('\n')+'\nawait seed();';
const childCode=common+[state,countRecords,disk,settle,recover].map(fn=>fn.toString()).join('\n')+'\nawait recover();';
for(const mode of ['reconcile','retry','rebuild','case-index','case-vectors','model-change']){
  test('exit after delete catalog commit, no replacement / '+mode,async t=>{
    const root=await fs.mkdtemp(join(tmpdir(),'sd-exit-review-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
    const execute=(input,env)=>spawnSync(process.execPath,['--import','tsx','--input-type=module'],{
      input,encoding:'utf8',timeout:60000,env:{...process.env,...env}
    });
    const writer=execute(seedCode,{REVIEW_ROOT:root});
    assert.equal(writer.status,0,writer.stderr);
    const args=JSON.parse(await fs.readFile(join(root,'review-input.json'),'utf8'));
    const reader=execute(childCode,{REVIEW_INPUT:JSON.stringify({...args,mode})});
    assert.equal(reader.status,0,reader.stderr);
    const result=JSON.parse(reader.stdout.split('RESULT ')[1].split('\n')[0]);
    console.log('exit',mode,JSON.stringify(result));
    if(mode.startsWith('case-'))assert.ok(result.hit>=1);
    assert.deepEqual(result.after,[0,0,0]);
    assert.deepEqual(result.retry,[0,0,0]);
  });
}
