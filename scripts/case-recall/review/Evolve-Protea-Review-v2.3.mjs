// Run in an isolated services/api copy only: node --import tsx --input-type=module < Evolve-Protea-Review-v2.3.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CasStore} from '@sciencediscovery/cas';
import {SessionStore} from './src/store.ts';
import {saveResearchCase} from './src/research-cases.ts';
import {RoundCommitLog} from './src/evolution/round-commit.ts';
import {HistoryMappingStore,queryResearchHistory} from './src/research-history-query.ts';
import {publishRoundManifest as pub,readLastCompleteManifest as read,readLastReusableManifest as parent,reusableItemIds as ids} from './src/evolution/round-manifest.ts';
async function dir(t){
 const d=await fs.mkdtemp(join(tmpdir(),'sd-review23-'));t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;
}
async function fixture(t){
 const d=await dir(t),store=new SessionStore(d),cas=new CasStore(d);store.setAvailableSkillIds([]);await store.load();
 const project=await store.createProject('review'),session=await store.createSession(project.id,'s',{},{},{allowUnconfiguredModel:true});
 async function obj(k){
  const content=await cas.put('ordinary report '+k);
  const {version,artifact}=await store.createArtifactVersion({sessionId:session.id,kind:'dataset',mediaType:'text/plain',logicalName:k+'.txt',content});
  return {id:version.id,artifactId:artifact.id,sha:content.hash};
 }
 const a=await obj('A'), b=await obj('B'), c=await obj('C');
 const save=async(arr,goal='report')=>saveResearchCase(store,cas,session.id,{goal,action:'review',outcome:'done',conditions:'local',limitations:'demo',evidenceVersionIds:arr.map(v=>v.id)});
 const card=await save([b,c]),id=card.version.content.hash;
 const maps=new HistoryMappingStore();
 const map=(extra={})=>maps.put({scopeId:'project:'+project.id,channel:'structure',generation:1,externalId:'x',versionId:b.id,locator:'p1',sourceId:'local',caseId:id,evidenceVersionId:c.id,sha256:c.sha,...extra});
 const hit=(more={})=>({channel:'structure',externalId:'x',objectId:b.id,subObjectId:'p1',generation:1,basis:{metric:'demo',value:1,unit:'unit'},...more});
 const query=(list=[hit()],limit=5,options={})=>queryResearchHistory(store,cas,session.id,{object:{versionId:a.id,locator:'query-part'},channels:['structure'],limit},{mappings:maps,adapters:{structure:{search:async()=>list}},...options});
 const del=v=>store.deleteArtifact(project.id,v.artifactId);
 return {a,b,c,save,card,id,map,hit,query,del,store,cas,maps,session,project};
}

const item=(k)=>({itemId:k,inputDigest:'i',programVersion:'v1',modelVersion:'m1',configDigest:'cfg',randomness:'constant',status:'completed',versionId:'v-'+k,sha256:'same',dependsOn:[]});
const ok=async versionId=>({versionId,sha256:'same'});
async function ledger(t){
 const d=await dir(t),log=new RoundCommitLog(d);
 const accept=async n=>(await log.accept('r',{type:'round_completed',engineRound:n,commitId:'c'+n},n)).commit;
 const one=await accept(1),two=await accept(2);return {d,one,two,last:()=>read(d,'r')};
}

import {spawnSync} from 'node:child_process';
const state=async d=>[(await read(d,'r'))?.engineRound,(await parent(d,'r'))?.engineRound];
const prefix=async t=>{const ctx=await ledger(t);await pub(ctx.d,ctx.one,[item('A')],ok);return ctx};
const published='last-round-manifest.json',reusable='last-reusable-round-manifest.json';
async function interrupt(d,filename,op){
 const orig=fs.rename;let seen=false;
 fs.rename=async(from,to)=>{if(to===join(d,'evolution/runs/r',filename)){seen=true;throw Object.assign(new Error('simulated EIO'),{code:'EIO'});}return orig(from,to);};
 syncBuiltinESMExports();
 try{await assert.rejects(op(),/simulated EIO/);}finally{fs.rename=orig;syncBuiltinESMExports();}
 assert.equal(seen,true);
}
test('M6v23 latest published 2 and reusable 1 when 2 has no usable result',async t=>{
 const {d,two}=await prefix(t);await pub(d,two,[item('B')],async()=>undefined);assert.deepEqual(await state(d),[2,1]);assert.deepEqual(ids(await parent(d,'r')),['A']);
});
test('M8 delayed and replayed older round cannot roll either pointer back',async t=>{
 const {d,one,two}=await ledger(t);const enter=Promise.withResolvers(),gate=Promise.withResolvers();
 const delayed=pub(d,one,[item('A')],async id=>{enter.resolve();await gate.promise;return ok(id)});await enter.promise;
 await pub(d,two,[item('B')],ok);gate.resolve();await delayed;await pub(d,one,[item('A')],ok);assert.deepEqual(await state(d),[2,2]);
});
test('M9 same-round failed retry leaves both pointers and manifest bytes intact',async t=>{
 const {d,one}=await prefix(t);const p=join(d,'evolution/runs/r/round-manifests/1-c1.json');const before=await fs.readFile(p);
 await interrupt(d,published,()=>pub(d,one,[item('A')],async()=>undefined));
 assert.deepEqual(await fs.readFile(p),before);assert.deepEqual(await state(d),[1,1]);assert.deepEqual(ids(await parent(d,'r')),['A']);
});
for(const target of [published,reusable])test('M10 failed rename of '+target+' must leave one committed state',async t=>{
 const {d,two}=await prefix(t);await interrupt(d,target,()=>pub(d,two,[item('B')],ok));
 const after=await state(d);await pub(d,two,[item('B')],ok);const retry=await state(d);
 t.diagnostic(JSON.stringify({target,after,retry}));assert.deepEqual(retry,[2,2]);assert.deepEqual(after,[1,1]);
});
test('M11 exit between two pointer renames, then reopen in parent',async t=>{
 const {d,two}=await prefix(t);
 const js=`import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
 import {publishRoundManifest} from './src/evolution/round-manifest.ts';
 const orig=fs.rename;fs.rename=async(a,b)=>{if(b.endsWith('/last-reusable-round-manifest.json'))process.exit(71);return orig(a,b)};syncBuiltinESMExports();
 await publishRoundManifest(process.argv[1],JSON.parse(process.argv[2]),JSON.parse(process.argv[3]),async versionId=>({versionId,sha256:'same'}));`;
 const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',js,d,JSON.stringify(two),JSON.stringify([item('B')])],{encoding:'utf8',timeout:20000});
 assert.equal(child.status,71,child.stderr);const after=await state(d);t.diagnostic(JSON.stringify({after}));assert.deepEqual(after,[1,1]);
});
for(const missingFirst of [true,false])test('M12 unpublished orphan vs fresh retry, initially missing='+missingFirst,async t=>{
 const {d,two}=await prefix(t),missing=async()=>undefined;
 await interrupt(d,published,()=>pub(d,two,[item('B')],missingFirst?missing:ok));
 assert.deepEqual(await state(d),[1,1]);let checked=0;
 const r=await pub(d,two,[item('B')],async id=>{checked++;return (missingFirst?ok:missing)(id)});
 const got=ids(await read(d,'r'));t.diagnostic(JSON.stringify({checked,published:r.published,got,pointers:await state(d)}));
 assert.deepEqual(got,missingFirst?['B']:[]);
});
test('M13 conflicting item set under one accepted commit should not be silently accepted',async t=>{
 const {d,one}=await prefix(t);const r=await pub(d,one,[item('different')],ok);
 t.diagnostic(JSON.stringify({published:r.published,ids:ids(r.manifest)}));assert.deepEqual(ids(await read(d,'r')),['A']);assert.equal(r.published,false);
});
for(const what of ['query','case','evidence','object'])test('Q5 deletion on last CAS read in second channel: '+what,async t=>{
 const {a,b,c,card,del,cas,session,store,map,hit,maps}=await fixture(t);
 map();map({channel:'sequence'});const original=cas.read.bind(cas);let count=0;
 cas.read=async(hash,...args)=>{const result=await original(hash,...args);if(hash===card.version.content.hash&&++count===4)await del(({query:a,case:{artifactId:card.artifact.id},evidence:c,object:b})[what]);return result;};
 const run=queryResearchHistory(store,cas,session.id,{object:{versionId:a.id},channels:['structure','sequence']},{mappings:maps,adapters:{structure:{search:async()=>[hit()]},sequence:{search:async()=>[hit({channel:'sequence'})]}}});
 if(what==='query')await assert.rejects(run,e=>e.status===404||e.statusCode===404);
 else{const r=await run;assert.deepEqual([r.hits.length,...r.channels.map(c=>c.hits.length)],[0,0,0])}
 assert.equal(count,4);
});
for(const limit of [1,2])test('Q6 delete first during last verification, single hit maps to two cases, limit='+limit,async t=>{
 const {map,query,cas,del,card,b,c,save}=await fixture(t);const second=await save([b,c],'still valid');map();map({sourceId:'next',caseId:second.version.content.hash});
 const original=cas.read.bind(cas);let n=0;
 cas.read=async(hash,...args)=>{const result=await original(hash,...args);if(hash===card.version.content.hash&&++n===2)await del({artifactId:card.artifact.id});return result;};
 const r=await query(undefined,limit);assert.equal(n,2);t.diagnostic(JSON.stringify({limit,hits:r.hits.length,repeat:(await query(undefined,limit)).hits.length}));assert.deepEqual(r.hits.map(x=>x.caseId),[second.version.content.hash]);
});
