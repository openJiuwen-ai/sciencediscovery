// Run in an isolated services/api copy only: node --import tsx --input-type=module < Evolve-Protea-Review-v2.5.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RoundCommitLog} from './src/evolution/round-commit.ts';
import {publishRoundManifest as pub,readLastCompleteManifest as read,readLastReusableManifest as parent,reusableItemIds as ids} from './src/evolution/round-manifest.ts';
async function dir(t){
 const d=await fs.mkdtemp(join(tmpdir(),'sd-review25-'));t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;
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

const path=(d,k)=>join(d,'evolution/runs/r',k);
const manifest=(d,n)=>path(d,'round-manifests/'+n+'-c'+n+'.json');
const disk=async d=>JSON.parse(await fs.readFile(path(d,published),'utf8'));
const third=async d=>(await new RoundCommitLog(d).accept('r',{type:'round_completed',engineRound:3,commitId:'c3'},3)).commit;

const lose=async(d,n)=>fs.rename(manifest(d,n),manifest(d,n)+'.hidden');
const attempt=async fn=>{try{return await fn()}catch(err){return {published:false,exception:err.message}}};
const absent=async p=>{await assert.rejects(fs.stat(p),{code:'ENOENT'})};
const raw=async d=>fs.readFile(path(d,published),'utf8');
const noResolve=async()=>{throw new Error('unexpected resolver call')};
for(const kind of ['latest','old','parentOnly','notReusable'])test('C1 missing committed file: '+kind+'; 32 concurrent retries',async t=>{
 const {d,one,two}=await ledger(t);
 await pub(d,one,[item('A')],kind==='notReusable'?async()=>undefined:ok);
 if(kind==='old'||kind==='parentOnly')await pub(d,two,[item('B')],kind==='old'?ok:async()=>undefined);
 await lose(d,1);const before=await raw(d);let calls=0;
 const results=await Promise.all(Array.from({length:32},(_,i)=>pub(d,one,[item(i%2?'A':'changed')],async id=>{calls++;return ok(id)})));
 assert.equal(calls,0);assert.ok(results.every(x=>!x.published && /missing|corrupt|damag/i.test(x.reason)));
 await absent(manifest(d,1));assert.equal(await raw(d),before);
});
test('C2 concurrent publish ahead of paused resolution, then loss of file',async t=>{
 const {d,one}=await ledger(t);const start=Promise.withResolvers(),go=Promise.withResolvers();
 const late=pub(d,one,[item('late')],async id=>{start.resolve();await go.promise;return ok(id)});
 await start.promise;await pub(d,one,[item('A')],ok);await lose(d,1);const before=await raw(d);go.resolve();
 const r=await late;assert.equal(r.published,false);await absent(manifest(d,1));assert.equal(await raw(d),before);
});
test('C3 exact original restored externally; conflicting retry still denied',async t=>{
 const {d,one}=await prefix(t);const file=manifest(d,1);await lose(d,1);
 assert.equal((await pub(d,one,[item('A')],noResolve)).published,false);
 await fs.rename(file+'.hidden',file);const res=await pub(d,one,[item('A')],noResolve);
 assert.equal(res.published,true);assert.deepEqual(ids(res.manifest),['A']);
 assert.equal((await pub(d,one,[item('wrong')],noResolve)).published,false);
});
test('C4 invalid JSON in committed file',async t=>{
 const {d,one}=await prefix(t);await fs.writeFile(manifest(d,1),'{');
 const r=await pub(d,one,[item('A')],noResolve);assert.equal(r.published,false);assert.equal(await fs.readFile(manifest(d,1),'utf8'),'{');
});
for(const key of ['engineRound','runId','commitId','endSequence'])test('C5 valid JSON, wrong '+key+' in committed manifest',async t=>{
 const {d,one}=await prefix(t);const file=manifest(d,1),before=await raw(d);
 const m=JSON.parse(await fs.readFile(file,'utf8'));m[key]=typeof m[key]==='number'?9:'other';await fs.writeFile(file,JSON.stringify(m));
 const r=await attempt(()=>pub(d,one,[item('A')],noResolve));const after=await disk(d);
 t.diagnostic(JSON.stringify({key,published:r.published,last:after.lastPublished,reusable:after.lastReusable,visible:ids(await parent(d,'r'))}));
 assert.equal(r.published,false);assert.equal(await raw(d),before);
});
test('C6 legacy double-file state, historical missing before upgrade',async t=>{
 const {d,one,two}=await prefix(t);await pub(d,two,[item('B')],ok);
 const old=JSON.stringify({engineRound:2,commitId:'c2'});for(const file of [published,reusable])await fs.writeFile(path(d,file),old);
 await lose(d,1);await pub(d,await third(d),[item('C')],ok);
 const r=await attempt(()=>pub(d,one,[item('other')],ok));
 t.diagnostic(JSON.stringify({published:r.published,oldRecord:ids(r.manifest),pointers:await state(d)}));
 assert.equal(r.published,false);await absent(manifest(d,1));
});
test('C7 legacy latest committed missing at upgrade',async t=>{
 const {d,one}=await prefix(t);
 const old=JSON.stringify({engineRound:1,commitId:'c1'});for(const file of [published,reusable])await fs.writeFile(path(d,file),old);
 await lose(d,1);const r=await pub(d,one,[item('other')],noResolve);
 assert.equal(r.published,false);await absent(manifest(d,1));
});
test('C8 idempotent read of complete commit with state file read-only (injected failure)',async t=>{
 const {d,one}=await prefix(t);let writes=0;const orig=fs.rename;
 fs.rename=async(a,b)=>{if(b===path(d,published)){writes++;throw Object.assign(new Error('read-only state'),{code:'EROFS'})}return orig(a,b)};syncBuiltinESMExports();
 try{const r=await attempt(()=>pub(d,one,[item('A')],noResolve));t.diagnostic(JSON.stringify({writes,exception:r.exception}));assert.equal(r.published,true)}finally{fs.rename=orig;syncBuiltinESMExports()}
});
