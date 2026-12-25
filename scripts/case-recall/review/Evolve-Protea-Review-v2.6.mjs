// Run in an isolated services/api copy only: node --import tsx --input-type=module < Evolve-Protea-Review-v2.6.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RoundCommitLog} from './src/evolution/round-commit.ts';
import {publishRoundManifest as pub,readLastCompleteManifest as read,readLastReusableManifest as parent,reusableItemIds as ids} from './src/evolution/round-manifest.ts';
async function dir(t){
 const d=await fs.mkdtemp(join(tmpdir(),'sd-review26-'));t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;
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
const fields=['runId','engineRound','commitId','endSequence'];
async function change(p,key,log){
 const doc=JSON.parse(await fs.readFile(p,'utf8')),row=log?doc.commits[0]:doc;
 row[key]=typeof row[key]==='number'?99:'different';
 await fs.writeFile(p,JSON.stringify(doc));
}
async function checkRejected(t,d,one,fault){
 const before=await files(d);
 const complete=await read(d,'r'),reusable=await parent(d,'r');
 const result=await pub(d,one,[item('A')],ok);
 const after=await files(d);
 t.diagnostic(JSON.stringify({fault,complete:complete?.runId??null,reusable:reusable?.runId??null,ids:ids(reusable),published:result.published,receipt:result.manifest?.runId??null,unchanged:before.every((v,i)=>v===after[i])}));
 assert.deepEqual(after,before);assert.equal(result.published,false);
 assert.deepEqual([complete?.runId,reusable?.runId],[undefined,undefined]);
 assert.equal(complete,undefined);assert.equal(reusable,undefined);
}
for(const source of ['manifest','ledger'])for(const key of fields){
 test(source+' mismatch '+key,async t=>{
  const {d,one}=await prefix(t);
  await change(source==='ledger'?logPath(d):manifest(d,1),key,source==='ledger');
  await checkRejected(t,d,one,source+'.'+key);
 });
}
for(const fault of ['no ledger file','missing record']){
 test(fault,async t=>{
  const {d,one}=await prefix(t),p=logPath(d);
  if(fault==='no ledger file')await fs.rename(p,p+'.hidden');
  else{const v=JSON.parse(await fs.readFile(p,'utf8'));v.commits.shift();await fs.writeFile(p,JSON.stringify(v));}
  await checkRejected(t,d,one,fault);
 });
}
async function otherRun(d){
 const other=(await new RoundCommitLog(d).accept('r2',{type:'round_completed',engineRound:1,commitId:'c1'},1)).commit;
 assert.equal(other.runId,'r2');
 await pub(d,other,[item('A')],ok);
 return join(d,'evolution/runs/r2');
}
test('first publish with ledger from another run',async t=>{
 const {d,one}=await ledger(t),other=await otherRun(d);
 await fs.copyFile(join(other,'round-commits.json'),logPath(d));
 let calls=0;const r=await pub(d,one,[item('A')],async v=>{calls++;return ok(v)});
 const exists=async p=>fs.stat(p).then(()=>true,e=>{if(e.code!=='ENOENT')throw e;return false});
 const observed={published:r.published,manifest:await exists(manifest(d,1)),state:await exists(pointer(d)),calls};
 t.diagnostic(JSON.stringify(observed));
 assert.deepEqual(observed,{published:false,manifest:false,state:false,calls:0});
});
test('replay with both files from another run',async t=>{
 const {d,one}=await prefix(t),other=await otherRun(d);
 await fs.copyFile(join(other,'round-commits.json'),logPath(d));
 await fs.copyFile(join(other,'round-manifests/1-c1.json'),manifest(d,1));
 await checkRejected(t,d,one,'copied pair');
});
for(const available of [true,false])test('32 identical replays with writes forbidden, available='+available,async t=>{
 const {d,one,two}=await ledger(t);
 const original=await pub(d,one,[item('A')],available?ok:async()=>undefined);
 assert.equal(original.published,true);assert.deepEqual(ids(original.manifest),available?['A']:[]);
 await pub(d,two,[item('B')],ok);
 const before=await files(d);
 const saved=new Map(),writes=[];let calls=0;
 try{
  for(const op of ['mkdir','writeFile','appendFile','rename','rm','unlink','copyFile']){
   saved.set(op,fs[op]);fs[op]=async()=>{writes.push(op);throw new Error('write forbidden: '+op)};
  }
  syncBuiltinESMExports();
  const jobs=await Promise.allSettled(Array.from({length:32},()=>pub(d,one,[item('A')],async()=>{calls++;throw new Error('unexpected resolver')})));
  t.diagnostic(JSON.stringify({available,calls,writes,fulfilled:jobs.filter(j=>j.status==='fulfilled').length}));
  assert.equal(calls,0);assert.deepEqual(writes,[]);
  for(const job of jobs){assert.equal(job.status,'fulfilled');assert.deepEqual(job.value,original)}
 }finally{for(const [op,fn] of saved)fs[op]=fn;syncBuiltinESMExports()}
 assert.deepEqual(await files(d),before);assert.deepEqual(ids(await parent(d,'r')),['B']);
});
