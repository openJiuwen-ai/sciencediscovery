// From services/api run node --import tsx --input-type=module < SD-Memory-Reconcile-Retry.mjs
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



// No child boot overhead. Create the catalog and copy completed index files
// into a cold backend's directory before its first access.
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
for(const mode of ['normal','term-only','term-4','vector-4','both-4','cas','model-live','empty-model','handoff']){
  test('isolated startup / '+mode,async t=>{
    const switched=mode.includes('model');
    const c=await setup(t,undefined,switched?'new':'mock');
    const a=await c.save('alpha');
    const b=mode==='empty-model'?undefined:await c.save('beta');
    const staged=join(c.root,'fixture');
    const term=new FileCaseIndex(staged),vec=new SemanticCaseIndex(staged,'mock');
    const entries=[a,b].filter(Boolean).map(x=>({scopeId:c.scope,caseId:x.version.content.hash,sourceId:x.artifact.id,
      evidenceSignature:'test',text:x.artifact.name,vector:[1,0]}));
    await term.put(entries);
    for(const e of entries)await term.mark(c.scope,e.caseId,'ready');
    await vec.put(c.scope,entries);
    const d=await pauseDeletion(c,a);
    try{
      const replacement=mode==='handoff'?await c.save('alpha'):undefined;
      for(const dir of ['case-index','case-vectors'])await fs.cp(join(staged,dir),join(c.root,dir),{recursive:true});
      const original=fs.readFile;
      const size=c.cas.storedSize.bind(c.cas);
      let casReads=0,reads=[0,0];
      c.cas.storedSize=async(...args)=>{
        if(++casReads===1&&mode==='cas')throw Object.assign(Error('temporary CAS failure'),{code:'EIO'});
        return size(...args);
      };
      fs.readFile=async(path,...args)=>{
        const n=['case-index','case-vectors'].findIndex(dir=>String(path).startsWith(join(c.root,dir)+'/'));
        if(n>=0 && ++reads[n]<=4 && (mode==='both-4'||mode===(n?'vector-4':'term-4')))
          throw Object.assign(Error('temporary index EIO'),{code:'EIO'});
        return original(path,...args);
      };
      syncBuiltinESMExports();
      const semantic=mode==='term-only'?undefined:c.semantic;
      let auto;
      const inspect=async()=>{
        const result=[];
        for(const dir of ['case-index','case-vectors']){
          const files=(await fs.readdir(join(c.root,dir))).filter(n=>n.endsWith('.json'));
          const out=[];
          for(const name of files){
            const data=JSON.parse(await original(join(c.root,dir,name),'utf8'));
            for(const row of data.vectors??data)out.push((row.sourceId===a.artifact.id?'deleted':row.sourceId===b?.artifact.id?'sibling':row.sourceId===replacement?.artifact.id?'replacement':'unknown')+(data.model?'/'+data.model:''));
          }
          result.push(out.sort());
        }
        return result;
      };
      const wanted=[b?['sibling']:[],b?['sibling/'+(switched?'new':'mock')]:[]];
      if(replacement){wanted[0].unshift('replacement');wanted[1].unshift('replacement/mock');}
      if(!semantic)wanted[1].unshift('deleted/mock');
      try{
        scheduleResearchCaseReconcile(c.store,c.cas,c.id,semantic);
        const deadline=Date.now()+5000;
        do{
          await sleep(100);auto=await inspect();
          if(JSON.stringify(auto)===JSON.stringify(wanted))break;
        }while(Date.now()<deadline);
        await drainEmbeddingQueue();
      }finally{fs.readFile=original;syncBuiltinESMExports();c.cas.storedSize=size;}
      console.log('isolated',mode,JSON.stringify({auto,wanted,reads,casReads}));
      assert.deepEqual(auto,wanted);
    }finally{d.release();await d.done;}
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
