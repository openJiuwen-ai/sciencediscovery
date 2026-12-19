// From services/api run node --import tsx --input-type=module < SD-Memory-Reconcile-Commit.mjs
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
async function setup(t,fixtureRoot,model='mock') {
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
  const backend = { model, embed:async () => [[1,0]] };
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




import {syncBuiltinESMExports} from 'node:module';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function disk(c) {
  const dir=join(c.root,'case-index');
  const names=await fs.readdir(dir).catch(e=>{if(e.code==='ENOENT')return [];throw e;});
  const rows=[];
  for(const file of names.filter(s=>s.endsWith('.json')))rows.push(...JSON.parse(await fs.readFile(join(dir,file),'utf8')));
  return rows;
}
async function observe(c,a) {
  const key=a.version.content.hash;
  const state=(await c.terms.backend.state(c.scope,key))??'absent';
  const rows=await disk(c);
  const persisted=rows.find(x=>x.caseId===key)?.state??'absent';
  const hits=await c.terms.backend.search({scopeId:c.scope,terms:[],limit:10});
  const keywords=(await recallCases(c.store,c.cas,c.id,{query:'compare'})).total;
  return {state,persisted,hit:hits.some(x=>x.caseId===key),keywords};
}
// A is already in the catalog, as after a crash. Restore by scheduling only.
for(const mode of ['normal','put-rename','ready-rename','delete-sibling','delete-self','existing-pending']){
  test('term recovery commits a usable entry / '+mode,async t=>{
    const c=await setup(t);
    const a=await c.save('alpha');
    const b=mode==='delete-sibling'?await c.save('beta'):undefined;
    const backend=c.terms.backend, original=backend.put.bind(backend), rename=fs.rename;
    if(mode==='existing-pending')await original([{scopeId:c.scope,caseId:a.version.content.hash,
      text:'alpha compare',sourceId:a.artifact.id,evidenceSignature:'test'}]);
    let renames=0,scans=0;
    const list=c.store.listProjectArtifacts.bind(c.store);
    c.store.listProjectArtifacts=(...args)=>{scans++;return list(...args);};
    const entered=gate(),release=gate();
    backend.put=async(...args)=>{
      await original(...args);
      if(mode.startsWith('delete-')){entered.open();await release.wait;}
    };
    fs.rename=async(from,to)=>{
      if(String(to).startsWith(join(c.root,'case-index')+'/')){
        renames++;
        if((mode==='put-rename'&&renames===1)||(mode==='ready-rename'&&renames===2))
          throw Object.assign(Error('one failed rename'),{code:'EIO'});
      }
      return rename(from,to);
    };
    syncBuiltinESMExports();
    try{
      scheduleResearchCaseReconcile(c.store,c.cas,c.id);
      if(mode.startsWith('delete-')){
        let timer;
        try{
          await Promise.race([entered.wait,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('gate missed')),8000))]);
          await c.store.deleteArtifact(c.projectId,(b??a).artifact.id);
        }finally{clearTimeout(timer);release.open();}
      }
      const until=Date.now()+3000;
      const expected=mode.includes('rename')||mode.startsWith('delete-')?2:1;
      while(scans<expected && Date.now()<until)await sleep(20);
      await sleep(450);
    }finally{release.open();fs.rename=rename;syncBuiltinESMExports();}
    const scheduled=scans;
    const auto=await observe(c,a);
    await reconcileResearchCaseScope(c.store,c.cas,c.id);
    const explicit=await observe(c,a);
    const cold=new FileCaseIndex(c.root);
    const coldHits=await cold.search({scopeId:c.scope,terms:[],limit:10});
    const coldHit=coldHits.some(x=>x.caseId===a.version.content.hash);
    await c.terms.retry(c.scope);
    const serviceRetry=await observe(c,a);
    console.log('commit',mode,JSON.stringify({scheduled,renames,auto,explicit,coldHit,serviceRetry}));
    const desired=mode==='delete-self'?{state:'absent',persisted:'absent',hit:false,keywords:0}:
      {state:'ready',persisted:'ready',hit:true,keywords:1};
    assert.deepEqual(auto,desired);
    assert.deepEqual(explicit,desired);
    assert.equal(coldHit,desired.hit);
  });
}

for(const mode of ['survives','initiator-gone']){
  test('CAS retry with two sessions sharing a project / '+mode,async t=>{
    const c=await setup(t);
    const other=await c.store.createSession(c.projectId,'second',{}, {},{allowUnconfiguredModel:true});
    const a=await c.save('alpha');
    const original=c.cas.storedSize.bind(c.cas);
    const entered=gate(),release=gate();
    let reads=0;
    c.cas.storedSize=async(...args)=>{
      if(++reads===1){entered.open();await release.wait;throw Object.assign(Error('one transient failure'),{code:'EIO'});}
      return original(...args);
    };
    scheduleResearchCaseReconcile(c.store,c.cas,other.id);
    scheduleResearchCaseReconcile(c.store,c.cas,c.id);
    let timer;
    try{
      await Promise.race([entered.wait,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('gate missed')),8000))]);
      if(mode==='initiator-gone')await c.store.deleteSession(other.id,other.id);
    }finally{clearTimeout(timer);release.open();}
    await sleep(1100);
    const attempts=reads;
    const auto=await observe(c,a);
    await reconcileResearchCaseScope(c.store,c.cas,c.id);
    const explicit=await observe(c,a);
    console.log('shared',mode,JSON.stringify({attempts,auto,explicit}));
    assert.equal(auto.hit,true);
  });
}
