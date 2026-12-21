// Run from services/api in an isolated test checkout: node --import tsx --input-type=module < Evolve-Protea-Review-20261220.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CasStore} from '@sciencediscovery/cas';
import {SessionStore} from './src/store.ts';
import {saveResearchCase} from './src/research-cases.ts';
import {RoundCommitLog} from './src/evolution/round-commit.ts';
import {HistoryMappingStore,queryResearchHistory} from './src/research-history-query.ts';
async function dir(t){
 const d=await mkdtemp(join(tmpdir(),'review-sd-'));t.after(()=>rm(d,{recursive:true,force:true}));return d;
}
for(const same of [true,false])test('E01 parallel round 1, '+(same?'same id':'distinct ids'),async t=>{
 const d=await dir(t),log=new RoundCommitLog(d);
 const jobs=await Promise.all(Array.from({length:8},(_,i)=>log.accept('r1',{type:'round_completed',engineRound:1,commitId:same?'c1':'c'+i},1)));
 const accepted=jobs.filter(x=>x.accepted),disk=await new RoundCommitLog(d).read('r1');
 t.diagnostic(JSON.stringify({accepted:accepted.map(x=>x.commit.commitId),disk}));
 assert.equal(accepted.length,1);assert.deepEqual(disk,[accepted[0].commit]);
});
async function setup(t){
 const d=await dir(t),store=new SessionStore(d),cas=new CasStore(d);store.setAvailableSkillIds([]);await store.load();
 const project=await store.createProject('review'),session=await store.createSession(project.id,'s',{},{},{allowUnconfiguredModel:true});
 async function publish(k,use){
  const ref=await cas.put('ordinary file '+k);
  const {version}=await store.createArtifactVersion({sessionId:session.id,kind:'dataset',mediaType:'text/plain',logicalName:k+'.txt',content:ref});
  const saved=await saveResearchCase(store,cas,session.id,{goal:'report '+k,action:'review',outcome:'done',conditions:'local',limitations:'demo',evidenceVersionIds:[use?.id??version.id]});
  return {id:version.id,caseId:saved.version.content.hash,sha:ref.hash};
 }
 const a=await publish('A'),b=await publish('B'),maps=new HistoryMappingStore();
 function map(obj=a,channel='sequence',more={}){maps.put({scopeId:'project:'+project.id,channel,generation:1,externalId:'x',versionId:obj.id,sourceId:'local',caseId:obj.caseId,evidenceVersionId:obj.id,sha256:obj.sha,...more})}
 const hit=(obj=a,channel='sequence',more={})=>({channel,externalId:'x',objectId:obj.id,generation:1,basis:{metric:'demo',value:1,unit:'unit'},...more});
 const query=(hits,extra={},locator)=>queryResearchHistory(store,cas,session.id,{object:{versionId:a.id,...(locator?{locator}:{})},channels:Object.keys(hits),...extra},{mappings:maps,adapters:Object.fromEntries(Object.entries(hits).map(([k,v])=>[k,{search:async()=>v}]))});
 return {a,b,map,hit,query,publish};
}
test('P03 control: consistent same-object evidence',async t=>{
 const {a,map,hit,query}=await setup(t);map();const r=await query({sequence:[hit()]});assert.equal(r.hits[0].citations[0].versionId,a.id);
});
test('P03 design: query A returns a consistently mapped and cited historical B',async t=>{
 const {b,map,hit,query}=await setup(t);map(b);const r=await query({sequence:[hit(b)]});assert.equal(r.hits.length,1);assert.equal(r.hits[0].caseId,b.caseId);
});
test('P03 reject A evidence mapped to unrelated usable case B',async t=>{
 const {a,b,map,hit,query}=await setup(t);map(a,'sequence',{caseId:b.caseId});const r=await query({sequence:[hit()]});
 t.diagnostic(JSON.stringify({mapped:a.id,cited:r.hits[0]?.citations[0]?.versionId}));assert.equal(r.hits.length,0);
});
test('P03 reject conflicting stored and returned subobjects even without input locator',async t=>{
 const {a,map,hit,query}=await setup(t);map(a,'structure',{locator:'part1'});const r=await query({structure:[hit(a,'structure',{subObjectId:'part2'})]});assert.equal(r.hits.length,0);
});
test('P03 limit=1 with two valid cases for one object',async t=>{
 const {a,map,hit,query,publish}=await setup(t);const other=await publish('C',a);map();map(a,'sequence',{sourceId:'second',caseId:other.caseId});const r=await query({sequence:[hit()]},{limit:1});assert.equal(r.hits.length,1);
});
test('P03 merged result keeps channel-specific detail isolated',async t=>{
 const {a,map,hit,query}=await setup(t);map();map(a,'structure');const r=await query({sequence:[hit()],structure:[hit(a,'structure')]});
 assert.equal(r.hits[0].channels.length,2);assert.deepEqual(r.channels[0].hits[0].channels.map(x=>x.channel),['sequence']);
});
test('P03 malformed backend result is contained to one channel',async t=>{
 const {map,hit,query}=await setup(t);map();const r=await query({sequence:[hit()],structure:[null]});assert.equal(r.hits.length,1);assert.equal(r.channels[1].status,'unavailable');
});
