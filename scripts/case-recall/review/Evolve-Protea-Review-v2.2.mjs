// Run in an isolated services/api copy only: node --import tsx --input-type=module < Evolve-Protea-Review-v2.2.mjs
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
import {publishRoundManifest as pub,readLastCompleteManifest as read,reusableItemIds as ids} from './src/evolution/round-manifest.ts';
async function dir(t){
 const d=await fs.mkdtemp(join(tmpdir(),'sd-review22-'));t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;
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

for(const n of [1,2])test('Q1 delete case during verification pass '+n,async t=>{
 const {map,query,card,del,cas}=await fixture(t);map();const read=cas.read.bind(cas);let count=0;
 cas.read=async(hash,...args)=>{const bytes=await read(hash,...args);if(hash===card.version.content.hash&&++count===n)await del({artifactId:card.artifact.id});return bytes;};
 const r=await query();assert.ok(count>=n);const again=await query();
 t.diagnostic(JSON.stringify({count,hits:r.hits.length,detail:r.channels[0].hits.length,repeat:again.hits.length}));
 assert.equal(r.hits.length,0);assert.equal(r.channels[0].hits.length,0);
});
for(const n of [1,2])test('Q2 delete first evidence during verification of next case pass '+n,async t=>{
 const {map,query,hit,b,c,del,cas,save}=await fixture(t);map();
 const second=await save([b],'another');map({externalId:'next',caseId:second.version.content.hash,evidenceVersionId:b.id,sha256:b.sha});
 const read=cas.read.bind(cas);let count=0;
 cas.read=async(hash,...args)=>{if(hash===second.version.content.hash&&++count===n)await del(c);return read(hash,...args)};
 const ask=()=>query([hit(),hit({externalId:'next'})]);const r=await ask();assert.ok(count>=n);
 t.diagnostic(JSON.stringify({count,hits:r.hits.length,detail:r.channels[0].hits.length,repeat:(await ask()).hits.length}));
 assert.equal(r.hits.length,1);assert.equal(r.hits[0].caseId,second.version.content.hash);
});
test('Q3 delete query object during final verification',async t=>{
 const {map,query,a,card,del,cas}=await fixture(t);map();const read=cas.read.bind(cas);let count=0;
 cas.read=async(hash,...args)=>{const bytes=await read(hash,...args);if(hash===card.version.content.hash&&++count===2)await del(a);return bytes;};
 await assert.rejects(query(),e=>e.status===404||e.statusCode===404);assert.equal(count,2);
});
test('Q4 one case with two returned bases at case limit one',async t=>{
 const {map,query,hit}=await fixture(t);map();map({locator:'p2'});
 const r=await query([hit(),hit({subObjectId:'p2'})],1);assert.equal(r.hits.length,1);assert.deepEqual(r.hits[0].channels.map(x=>x.subObjectId),['p1','p2']);
});
const item=(k)=>({itemId:k,inputDigest:'i',programVersion:'v1',modelVersion:'m1',configDigest:'cfg',randomness:'constant',status:'completed',versionId:'v-'+k,sha256:'same',dependsOn:[]});
const ok=async versionId=>({versionId,sha256:'same'});
async function ledger(t){
 const d=await dir(t),log=new RoundCommitLog(d);
 const accept=async n=>(await log.accept('r',{type:'round_completed',engineRound:n,commitId:'c'+n},n)).commit;
 const one=await accept(1),two=await accept(2);return {d,one,two,last:()=>read(d,'r')};
}
test('M1 ordered publish and identical replay',async t=>{
 const {d,one,two,last}=await ledger(t);await pub(d,one,[item('A')],ok);await pub(d,two,[item('B')],ok);await pub(d,two,[item('B')],ok);
 assert.equal((await last()).engineRound,2);assert.deepEqual(ids(await last()),['B']);
});
test('M2 old verification completes after a newer successful publish',async t=>{
 const {d,one,two,last}=await ledger(t);const entered=Promise.withResolvers(),release=Promise.withResolvers();
 const p=pub(d,one,[item('A')],async id=>{entered.resolve();await release.promise;return ok(id)});
 await entered.promise;await pub(d,two,[item('B')],ok);const before=(await last()).engineRound;
 release.resolve();await p;const after=(await last()).engineRound;t.diagnostic(JSON.stringify({before,after}));assert.equal(after,2);
});
test('M3 delayed retry of already published older round',async t=>{
 const {d,one,two,last}=await ledger(t);await pub(d,one,[item('A')],ok);await pub(d,two,[item('B')],ok);await pub(d,one,[item('A')],ok);
 assert.equal((await last()).engineRound,2);
});
for(const retry of [false,true])test('M4 pointer rename failure: '+(retry?'same commit retry':'new commit'),async t=>{
 const {d,one,two,last}=await ledger(t);await pub(d,one,[item('A')],ok);
 const orig=fs.rename;let fault=false;
 fs.rename=async(from,to)=>{if(to===join(d,'evolution/runs/r/last-round-manifest.json')){fault=true;throw Object.assign(new Error('test EIO'),{code:'EIO'});}return orig(from,to);};
 syncBuiltinESMExports();
 try{await assert.rejects(pub(d,retry?one:two,[item('A')],async()=>undefined),/test EIO/);}
 finally{fs.rename=orig;syncBuiltinESMExports();}
 assert.equal(fault,true);const disk=await last();t.diagnostic(JSON.stringify({retry,round:disk.engineRound,reusable:ids(disk),missing:disk.missing}));
 assert.deepEqual(ids(disk),['A']);
});
test('M5 wrong resolved version with same hash',async t=>{
 const {d,one,last}=await ledger(t);await pub(d,one,[item('A')],async()=>ok('unrelated-version'));assert.deepEqual(ids(await last()),[]);
});
test('M6 no readable output in round 2 should leave last reusable parent at round 1',async t=>{
 const {d,one,two,last}=await ledger(t);await pub(d,one,[item('A')],ok);await pub(d,two,[item('B')],async()=>undefined);
 const disk=await last();t.diagnostic(JSON.stringify({round:disk.engineRound,reusable:ids(disk),missing:disk.missing}));assert.equal(disk.engineRound,1);
});
test('M7 explicit digest mismatch does not admit the item',async t=>{
 const {d,one}=await ledger(t);const r=await pub(d,one,[item('A')],async versionId=>({versionId,sha256:'other'}));assert.deepEqual(ids(r.manifest),[]);
});
