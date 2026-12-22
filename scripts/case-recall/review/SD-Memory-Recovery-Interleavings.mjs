// From services/api run node --import tsx --input-type=module < SD-Memory-Recovery-Interleavings.mjs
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


async function seed(){
  const c=await setup({after:()=>{}},process.env.REVIEW_ROOT);
  const mode=process.env.MODE;
  const a=await saveAndIndex(c,'alpha');
  const {root,projectId,id}=c;
  const deleted=a.version.content.hash;
  const b=mode==='model'?undefined:await saveAndIndex(c,'beta');
  await pauseDeletion(c,a);
  const replacement=mode==='handoff'?await c.save('alpha'):undefined;
  await fs.writeFile(join(root,'review-input.json'),JSON.stringify({root,projectId,id,deleted,keep:b?.version.content.hash,newId:replacement?.artifact.id}));
  process.exit(0);
}
async function recover(){
  const {root,projectId,id,mode,deleted,keep,newId}=JSON.parse(process.env.REVIEW_INPUT);
  const store=new SessionStore(root);
  const cas=new CasStore(root),scope='project:'+projectId;
  const terms=new CaseIndexService(new FileCaseIndex(root));
  const model=mode==='model-live'?'v2':'mock';
  const semantic=mode==='term-4'?undefined:new SemanticRecall({model,embed:async()=>[[1,0]]},new SemanticCaseIndex(root,model));
  store.setAvailableSkillIds([]);
  await store.load();
  assert.ok(store.getSession(id));
  const initial=await disk(root);
  for(const rows of initial)assert.ok(rows.includes(deleted));
  const folder=mode==='term-4'?'case-index':mode==='vector-4'?'case-vectors':'-';
  let attempts=0;
  const size=cas.storedSize.bind(cas);
  if(mode==='cas-fault')cas.storedSize=async(...args)=>{
    if(++attempts===1)throw Object.assign(Error('CAS temporary EIO'),{code:'EIO'});
    return size(...args);
  };
  const normal=fs.readFile;
  fs.readFile=async(file,...args)=>{
    if(String(file).startsWith(join(root,folder)+'/') && ++attempts<=4)
      throw Object.assign(Error('temporary EIO'),{code:'EIO'});
    return normal(file,...args);
  };
  syncBuiltinESMExports();
  const snapshot=async()=>{
    const rows=await disk(root);
    const target=rows.map(ids=>ids.includes(deleted));
    const sibling=rows.map(ids=>ids.includes(keep));
    const current=[];
    if(newId)for(const dir of ['case-index','case-vectors']){
      const files=await fs.readdir(join(root,dir));
      let found=false;
      for(const f of files.filter(x=>x.endsWith('.json'))){
        const data=JSON.parse(await normal(join(root,dir,f),'utf8'));
        found||=(data.vectors??data).some(x=>x.caseId===deleted && x.sourceId===newId);
      }
      current.push(found);
    }
    const models=[];
    for(const f of await fs.readdir(join(root,'case-vectors'))){
      if(f.endsWith('.json'))models.push(JSON.parse(await normal(join(root,'case-vectors',f),'utf8')).model);
    }
    return {target,sibling,current,models};
  };
  // Observe disk only after the scheduled I/O drains. Do not touch backend
  // status or retry before the first snapshot. No service is started here.
  process.once('beforeExit',async()=>{
    fs.readFile=normal;
    syncBuiltinESMExports();
    try{
      const auto=await snapshot();
      await reconcileResearchCaseScope(store,cas,id,semantic);
      await drainEmbeddingQueue();
      const next=await snapshot();
      console.log('RESULT '+JSON.stringify({attempts,auto,next}));
    }finally{store.close();}
  });
  for(const p of store.listProjects())for(const s of store.researchSessions(p.id))
    scheduleResearchCaseReconcile(store,cas,s.id,semantic);
  globalThis.holdBackend=terms;
}
const common="// From services/api run node --import tsx --input-type=module < SD-Memory-Recovery-Interleavings.mjs\n// Isolated process only. Each test uses a fresh temporary data directory.\nimport fs from 'node:fs/promises';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nimport assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { CasStore } from '@sciencediscovery/cas';\nimport { SessionStore } from './src/store.ts';\nimport { CaseIndexService, FileCaseIndex } from './src/research-case-index.ts';\nimport { SemanticCaseIndex, SemanticRecall } from './src/research-case-semantic.ts';\nimport {\n  reconcileResearchCaseScope, scheduleResearchCaseReconcile, drainEmbeddingQueue, indexResearchCaseForVersion, pendingEmbeddingCount, recallCases,\n  rebuildResearchCaseIndex, retireEmbeddingScopes, retryEmbeddingScope, saveResearchCase,\n} from './src/research-cases.ts';\n\nimport {syncBuiltinESMExports} from 'node:module';\n";
const seedCode=common+[setup,gate,indexSaved,settle,saveAndIndex,pauseDeletion,seed].map(fn=>fn.toString()).join('\n')+'\nawait seed();';
const childCode=common+[disk,recover].map(fn=>fn.toString()).join('\n')+'\nawait recover();';
for(const mode of ['vector-4','term-4','cas-fault','model-live']){
  test('startup with no extra delete or status query / '+mode,async t=>{
    const root=await fs.mkdtemp(join(tmpdir(),'sd-startup-review-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
    const execute=(input,env)=>spawnSync(process.execPath,['--import','tsx','--input-type=module'],{
      input,encoding:'utf8',timeout:65000,env:{...process.env,...env}
    });
    const writer=execute(seedCode,{REVIEW_ROOT:root,MODE:mode});
    assert.equal(writer.status,0,writer.stderr);
    const args=JSON.parse(await fs.readFile(join(root,'review-input.json'),'utf8'));
    const reader=execute(childCode,{REVIEW_INPUT:JSON.stringify({...args,mode})});
    assert.equal(reader.status,0,reader.stderr);
    assert.ok(reader.stdout.includes('RESULT '),reader.stderr+reader.stdout);
    const r=JSON.parse(reader.stdout.split('RESULT ')[1].split('\n')[0]);
    console.log('startup',mode,JSON.stringify(r));
    if(mode!=='model')assert.deepEqual(r.auto.sibling,[true,true]);
    if(mode==='model-live')assert.deepEqual(r.auto.models,['v2']);
    if(mode==='term-4')assert.equal(r.auto.target[0],false);
    else assert.deepEqual(r.auto.target,[false,false]);
    if(mode.endsWith('-4'))assert.ok(r.attempts>=5);
  });
}


for(const mode of ['sequential','overlap']){
  test('catalog deletion during term-only recovery / '+mode,async t=>{
    const c=await setup(t);
    const a=await saveAndIndex(c,'alpha');
    const b=await saveAndIndex(c,'beta');
    const backend=c.terms.backend;
    const original=backend.known.bind(backend);
    let calls=0;
    const read=gate(),resume=gate();
    backend.known=async(...args)=>{
      if(++calls===2 && mode==='overlap'){read.open();await resume.wait;}
      return original(...args);
    };
    const run=reconcileResearchCaseScope(c.store,c.cas,c.id);
    try{
      if(mode==='overlap')await Promise.race([read.wait,run.then(()=>{throw Error('missed gate')})]);
      else await run;
      await c.store.deleteArtifact(c.projectId,a.artifact.id);
    }finally{resume.open();}
    const result=await run;
    const rows=await disk(c.root);
    const stale=rows.map(items=>items.includes(a.version.content.hash));
    const kept=rows.map(items=>items.includes(b.version.content.hash));
    console.log('overlap',mode,JSON.stringify({stale,kept,result}));
    assert.deepEqual(kept,[true,true]);
    assert.deepEqual(stale,[false,false]);
  });
}
