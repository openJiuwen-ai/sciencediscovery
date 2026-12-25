// Run in an isolated services/api copy only: node --import tsx --input-type=module < Evolve-Protea-Review-v2.7.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RoundCommitLog} from './src/evolution/round-commit.ts';
import {publishRoundManifest as pub,readLastCompleteManifest as read,readLastReusableManifest as parent,reusableItemIds as ids} from './src/evolution/round-manifest.ts';
async function dir(t){
 const d=await fs.mkdtemp(join(tmpdir(),'sd-review27-'));t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;
}
const item=(k)=>({itemId:k,inputDigest:'i',programVersion:'v1',modelVersion:'m1',configDigest:'cfg',randomness:'constant',status:'completed',versionId:'v-'+k,sha256:'same',dependsOn:[]});
const ok=async versionId=>({versionId,sha256:'same'});
async function ledger(t){
 const d=await dir(t),log=new RoundCommitLog(d);
 const accept=async n=>(await log.accept('r',{type:'round_completed',engineRound:n,commitId:'c'+n},n)).commit;
 const one=await accept(1),two=await accept(2);return {d,one,two,last:()=>read(d,'r')};
}


const path=(d,k)=>join(d,'evolution/runs/r',k);
const manifest=(d,n)=>path(d,'round-manifests/'+n+'-c'+n+'.json');
const logPath=d=>path(d,'round-commits.json');
const pointer=d=>path(d,'last-round-manifest.json');
const files=async d=>Promise.all([manifest(d,1),pointer(d)].map(p=>fs.readFile(p,'utf8')));
const prefix=async t=>{const ctx=await ledger(t);await pub(ctx.d,ctx.one,[item('A')],ok);return ctx};

import {EvolutionStore} from './src/evolution/store.ts';
const exists=async p=>fs.stat(p).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e});
const json=async p=>JSON.parse(await fs.readFile(p,'utf8'));
async function foreignLedger(d){
 const r=await new RoundCommitLog(d).accept('r2',{engineRound:1,commitId:'c1',type:'round_completed'},1);
 assert.equal(r.accepted,true);
 return join(d,'evolution/runs/r2/round-commits.json');
}
for(const fault of ['missing','foreign']){
 test('resolver interval: '+fault,async t=>{
  const {d,one}=await ledger(t),source=await foreignLedger(d);
  let calls=0;
  const result=await pub(d,one,[item('A')],async v=>{
   calls++;
   if(fault==='missing')await fs.rename(logPath(d),logPath(d)+'.away');
   else await fs.copyFile(source,logPath(d));
   return ok(v);
  });
  assert.equal(calls,1);assert.equal(result.published,false);
  assert.equal(await exists(manifest(d,1)),false);assert.equal(await exists(pointer(d)),false);
 });
}
test('readers check their own ledger rows when latest and reusable differ',async t=>{
 const {d,two}=await prefix(t);await pub(d,two,[item('B')],async()=>undefined);
 assert.equal((await read(d,'r')).engineRound,2);assert.equal((await parent(d,'r')).engineRound,1);
 const orig=await json(logPath(d));
 for(const i of [0,1]){
  const doc=structuredClone(orig);doc.commits[i].runId='other';
  await fs.writeFile(logPath(d),JSON.stringify(doc));
  assert.deepEqual([(await read(d,'r'))?.engineRound,(await parent(d,'r'))?.engineRound],i?[undefined,1]:[2,undefined]);
 }
});
for(const fault of ['missing','foreign']){
 test('initial ledger '+fault+' stops first publication before resolver',async t=>{
  const {d,one}=await ledger(t);
  if(fault==='missing')await fs.rename(logPath(d),logPath(d)+'.away');
  else await fs.copyFile(await foreignLedger(d),logPath(d));
  const result=await pub(d,one,[item('A')],async()=>assert.fail('unexpected resolver'));
  assert.equal(result.published,false);
  assert.equal(await exists(manifest(d,1)),false);assert.equal(await exists(pointer(d)),false);
 });
}
async function withRun(t){
 const d=await dir(t),store=new EvolutionStore(d);await store.initialize();
 const run=await store.createRun({goal:{algorithm:'puct'},sessionId:'unit'});
 const id=run.id,root=store.runDirectory(id);
 const commit=(await new RoundCommitLog(d).accept(id,{type:'round_completed',engineRound:1,commitId:'c1'},1)).commit;
 return {d,id,store,root,commit};
}
test('delete during version resolution prevents writes',async t=>{
 const {d,id,store,root,commit}=await withRun(t);
 const result=await pub(d,commit,[item('A')],async v=>{await store.deleteRun(id);return ok(v)});
 assert.equal(result.published,false);assert.equal(await exists(root),false);
});
// Pause one file-system call, then request deletion from outside the publisher.
// A shared lock may order deletion after the publish. Accept either order if no files survive.
for(const phase of ['first','replay','before-mkdir']){
 test('delete after final ledger check: '+phase,{timeout:8000},async t=>{
  const {d,id,store,root,commit}=await withRun(t);
  const target=join(root,'last-round-manifest.json'),records=join(root,'round-manifests');
  if(phase==='replay')assert.equal((await pub(d,commit,[item('A')],ok)).published,true);
  let reads=0,paused=false,calls=0,deletedBeforeResume=false;
  const entered=Promise.withResolvers(),resume=Promise.withResolvers();
  const hook=phase==='before-mkdir'?'mkdir':'readFile',original=fs[hook];
  fs[hook]=async (p,...args)=>{
   if(!paused&&(hook==='mkdir'?p===records:p===target&&++reads===2)){
    paused=true;entered.resolve();await resume.promise;
   }
   return original(p,...args);
  };syncBuiltinESMExports();
  let result,del,timer;
  const job=pub(d,commit,[item('A')],async v=>{calls++;return ok(v)});
  try{
   await Promise.race([entered.promise,job]);assert.equal(paused,true,'gate not reached');
   del=store.deleteRun(id);
   await Promise.race([del.then(()=>{deletedBeforeResume=true}),new Promise(resolve=>{timer=setTimeout(resolve,350)})]);
   clearTimeout(timer);resume.resolve();result=await job;await del;
  }finally{resume.resolve();fs[hook]=original;syncBuiltinESMExports();clearTimeout(timer);await Promise.allSettled([job,del])}
  const obs={phase,deletedBeforeResume,published:result.published,calls,run:await exists(join(root,'run.json')),ledger:await exists(join(root,'round-commits.json')),manifest:await exists(join(records,'1-c1.json')),state:await exists(target),readable:!!(await parent(d,id))};
  t.diagnostic(JSON.stringify(obs));
  assert.equal(await exists(root),false,'run directory remains after delete and publish both finished');
  if(phase==='replay')assert.equal(calls,0,'replay must not invoke resolver');
 });
}
for(const fieldValue of [undefined,0]){
 test('matching incomplete identity: endSequence='+fieldValue,async t=>{
  const {d}=await prefix(t);
  const m=await json(manifest(d,1)),l=await json(logPath(d));
  m.endSequence=fieldValue;l.commits[0].endSequence=fieldValue;
  await fs.writeFile(manifest(d,1),JSON.stringify(m));await fs.writeFile(logPath(d),JSON.stringify(l));
  const record=(await new RoundCommitLog(d).read('r'))[0];
  const actual={complete:!!(await read(d,'r')),reusable:!!(await parent(d,'r')),replay:(await pub(d,record,[item('A')],ok)).published};
  t.diagnostic(JSON.stringify({case:String(fieldValue),...actual}));
  assert.deepEqual(actual,{complete:false,reusable:false,replay:false});
 });
}
