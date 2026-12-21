// In an isolated services/api checkout: node --import tsx --input-type=module < Evolve-Protea-Review-20261221.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,mkdir,writeFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CasStore} from '@sciencediscovery/cas';
import {SessionStore} from './src/store.ts';
import {saveResearchCase} from './src/research-cases.ts';
import {RoundCommitLog} from './src/evolution/round-commit.ts';
import {HistoryMappingStore,queryResearchHistory} from './src/research-history-query.ts';
async function dir(t){
 const d=await mkdtemp(join(tmpdir(),'sd-contract-'));t.after(()=>rm(d,{recursive:true,force:true}));return d;
}
const commit=(log,id,n=1)=>log.accept('r1',{type:'round_completed',engineRound:n,commitId:id},n);
test('E1 parallel instances, same physical path, 24 rounds x 16 submissions',async t=>{
 const d=await dir(t),expected=[];
 for(let n=1;n<=24;n++){
  const jobs=await Promise.all(Array.from({length:16},(_,i)=>commit(new RoundCommitLog(d),'c'+n+'_'+i,n)));
  const yes=jobs.filter(j=>j.accepted);assert.equal(yes.length,1);expected.push(yes[0].commit);
 }
 assert.deepEqual(await new RoundCommitLog(d).read('r1'),expected);
});
test('E2 failed file write does not poison queue or acknowledge a failed round',async t=>{
 const d=await dir(t), log=new RoundCommitLog(d);
 await writeFile(join(d,'evolution'),'blocked');
 await assert.rejects(commit(log,'bad'));
 await rm(join(d,'evolution'));
 assert.equal((await commit(log,'good')).accepted,true);
 assert.equal((await new RoundCommitLog(d).lastComplete('r1')).commitId,'good');
});
test('E3 same directory with two path spellings via symlink (Linux)',async t=>{
 const d=await dir(t), other=join(d,'alias');await symlink(d,other);
 const jobs=await Promise.all([commit(new RoundCommitLog(d),'a'),commit(new RoundCommitLog(other),'b')]);
 const disk=await new RoundCommitLog(d).read('r1');
 t.diagnostic(JSON.stringify({jobs,disk}));assert.equal(jobs.filter(j=>j.accepted).length,1);
});
test('E4 independent Node processes sharing one ledger', {timeout:40000}, async t=>{
 const d=await dir(t);
 const childCode=`import {RoundCommitLog} from './src/evolution/round-commit.ts';
 const log=new RoundCommitLog(process.argv[1]);
 process.on('message',async n=>{
 const answer=await log.accept('r1',{type:'round_completed',engineRound:n,commitId:'p'+process.pid+'_'+n},n);
 process.send(answer);});process.send('ready');`;
 const children=Array.from({length:2},()=>spawn(process.execPath,['--import','tsx','--input-type=module','-e',childCode,d],{stdio:['ignore','ignore','inherit','ipc']}));
 try{
 await Promise.all(children.map(c=>once(c,'message')));
 const counts=[];let mismatch=0;
 for(let n=1;n<=12;n++){
   const responses=children.map(c=>once(c,'message'));children.forEach(c=>c.send(n));
   const yes=(await Promise.all(responses)).map(([a])=>a).filter(a=>a.accepted);
   const disk=await new RoundCommitLog(d).lastComplete('r1');
   counts.push(yes.length);mismatch+=yes.filter(x=>x.commit.commitId!==disk?.commitId).length;
 }
 t.diagnostic(JSON.stringify({counts,mismatch}));assert.ok(counts.every(n=>n===1)&&!mismatch);
 }finally{for(const child of children)child.kill();}
});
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
test('H1 query A, hit B, evidence C, both cited',async t=>{
 const {map,query,id,b,c}=await fixture(t);map();const r=await query();assert.equal(r.hits[0].caseId,id);
 assert.deepEqual(r.hits[0].citations.map(v=>v.versionId).sort(),[b.id,c.id].sort());
});
test('H2 reject only-hit or only-evidence citations',async t=>{
 const {b,c,map,save,query}=await fixture(t);
 for(const v of [b,c])map({caseId:(await save([v])).version.content.hash});
 const r=await query();assert.equal(r.hits.length,0);assert.equal(r.channels[0].rejected,2);
});
test('H3 reject bad digest, missing locator on one side, wrong object and stale generation',async t=>{
 const {map,hit,query,b,c}=await fixture(t);
 map({sha256:b.sha});map({locator:undefined});map({versionId:c.id});map({generation:2});
 const r=await query([hit()]);assert.equal(r.hits.length,0);assert.ok(r.channels[0].rejected>=3);
});
test('H4 delete historical evidence before query',async t=>{
 const {map,c,query,del}=await fixture(t);map();await del(c);const r=await query();assert.equal(r.hits.length,0);
});
test('H5 delete A while awaiting adapter, return independent B/C',async t=>{
 const {map,query,hit,del,a}=await fixture(t);map();
 let r;try {r=await query([],5,{adapters:{structure:{search:async()=>{await del(a);return [hit()]}}}});}
 catch(e){if(e.statusCode===404||e.status===404)return;throw e;}
 assert.equal(r.hits.length,0);
});
test('H6 ordinary writers cannot replace a server-generated case',async t=>{
 const {map,query,store,session,card,id,b,c,save}=await fixture(t);map();
 const other=await save([b,c],'distinct observation');
 await assert.rejects(store.createArtifactVersion({sessionId:session.id,kind:'json',mediaType:'application/json',logicalName:card.artifact.name,
  content:other.version.content,inputArtifactVersionIds:[b.id,c.id]}),/server-generated writer/);
 assert.equal((await query()).hits[0]?.caseId,id);
});
test('H6b defensive check: simulated inconsistent catalog from a trusted server writer',async t=>{
 const {map,query,store,session,card,id,b,c,save}=await fixture(t);map();
 const other=await save([b,c],'distinct observation');
 const v=await store.createArtifactVersion({sessionId:session.id,origin:'server_generated',kind:'json',mediaType:'application/json',logicalName:card.artifact.name,
  content:other.version.content,inputArtifactVersionIds:other.version.inputArtifactVersionIds});
 assert.equal(v.version.artifactId,card.version.artifactId);
 const r=await query();t.diagnostic(JSON.stringify({mapped:id,got:r.hits[0]?.caseId,other:other.version.content.hash}));
 assert.equal(r.hits.length,0);
});
test('H7 simultaneous subobject matches from one source retain both locators',async t=>{
 const {map,query,hit}=await fixture(t);map();map({locator:'p2'});
 const r=await query([hit(),hit({subObjectId:'p2'})]);assert.deepEqual(r.hits[0].channels.map(x=>x.subObjectId),['p1','p2']);
});
test('H8 late error during verification must not leak partial results into summary',async t=>{
 const {map,query,hit,maps}=await fixture(t);map();const original=maps.find.bind(maps);
 maps.find=(s,ch,k)=>{if(k==='error')throw new Error('injected mapping read error');return original(s,ch,k)};
 const r=await query([hit(),hit({externalId:'error'})]);assert.equal(r.channels[0].status,'unavailable');assert.equal(r.channels[0].hits.length,0);assert.equal(r.hits.length,0);
});
test('H9 deleted evidence during the verification of a later case',async t=>{
 const {map,query,hit,b,c,del,cas,save}=await fixture(t);map();
 const second=await save([b],'another');map({externalId:'next',caseId:second.version.content.hash,evidenceVersionId:b.id,sha256:b.sha});
 const read=cas.read.bind(cas);let removed=false;
 cas.read=async(hash,...args)=>{if(hash===second.version.content.hash&&!removed){await del(c);removed=true;}return read(hash,...args)};
 const r=await query([hit(),hit({externalId:'next'})]);assert.equal(removed,true);
 t.diagnostic(JSON.stringify({before:r.hits.length,after:(await query([hit(),hit({externalId:'next'})])).hits.length}));
 assert.equal(r.hits.length,1);assert.equal(r.hits[0].caseId,second.version.content.hash);
});
test('H10 delete case during its CAS read with B and C still valid',async t=>{
 const {map,query,card,del,cas}=await fixture(t);map();const read=cas.read.bind(cas);let removed=false;
 cas.read=async(hash,...args)=>{const bytes=await read(hash,...args);if(hash===card.version.content.hash&&!removed){await del({artifactId:card.artifact.id});removed=true;}return bytes;};
 const r=await query();assert.equal(removed,true);
 t.diagnostic(JSON.stringify({before:r.hits.length,after:(await query()).hits.length}));
 assert.equal(r.hits.length,0);
});
