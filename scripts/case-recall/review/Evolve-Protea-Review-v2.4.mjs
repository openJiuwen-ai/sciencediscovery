// Run in an isolated services/api copy only: node --import tsx --input-type=module < Evolve-Protea-Review-v2.4.mjs
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RoundCommitLog} from './src/evolution/round-commit.ts';
import {publishRoundManifest as pub,readLastCompleteManifest as read,readLastReusableManifest as parent,reusableItemIds as ids} from './src/evolution/round-manifest.ts';
async function dir(t){
 const d=await fs.mkdtemp(join(tmpdir(),'sd-review24-'));t.after(()=>fs.rm(d,{recursive:true,force:true}));return d;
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
for (const point of ['before','after'])test('A1 child exits '+point+' the single state rename',async t=>{
 const {d,two}=await prefix(t);
 const js=`import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
 import {publishRoundManifest} from './src/evolution/round-manifest.ts';
 const orig=fs.rename;fs.rename=async(a,b)=>{if(!b.endsWith('/last-round-manifest.json'))return orig(a,b);
 if(process.argv[4]==='before')process.exit(71);await orig(a,b);process.exit(72)};syncBuiltinESMExports();
 await publishRoundManifest(process.argv[1],JSON.parse(process.argv[2]),JSON.parse(process.argv[3]),async versionId=>({versionId,sha256:'same'}));`;
 const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',js,d,JSON.stringify(two),JSON.stringify([item('B')]),point],{encoding:'utf8',timeout:45000});
 assert.equal(child.status,point==='before'?71:72,child.stderr);const before=await state(d);
 const contents=await disk(d); const exists=await fs.stat(manifest(d,2));assert.ok(exists.size);
 const r=await pub(d,two,[item('B')],async()=>undefined);const after=await state(d);
 t.diagnostic(JSON.stringify({point,before,committed:contents.committed.length,after,ids:ids(r.manifest)}));
 assert.deepEqual(before,point==='before'?[1,1]:[2,2]);assert.deepEqual(after,point==='before'?[2,1]:[2,2]);
 assert.deepEqual(ids(r.manifest),point==='before'?[]:['B']);
});
for(const firstMissing of [false,true])test('A2 failed state replacement, later round, retry; missing='+firstMissing,async t=>{
 const {d,two}=await prefix(t),three=await third(d);const no=async()=>undefined;
 await interrupt(d,published,()=>pub(d,two,[item('B')],firstMissing?no:ok));assert.deepEqual(await state(d),[1,1]);
 await pub(d,three,[item('C')],no);assert.deepEqual(await state(d),[3,1]);
 const r=await pub(d,two,[item('B')],firstMissing?ok:no);assert.deepEqual(ids(r.manifest),firstMissing?['B']:[]);
 assert.deepEqual(await state(d),firstMissing?[3,2]:[3,1]);assert.equal((await disk(d)).committed.length,3);
});
test('A3 many out-of-order concurrent publications and original replays',async t=>{
 const {d,one,two}=await ledger(t);const logs=new RoundCommitLog(d),list=[one,two];
 for(let n=3;n<=24;n++)list.push((await logs.accept('r',{type:'round_completed',engineRound:n,commitId:'c'+n},n)).commit);
 const send=c=>pub(d,c,[item(String(c.engineRound))],c.engineRound%2?ok:async()=>undefined);
 await Promise.all([...list].reverse().map(send));await Promise.all(list.map(send));
 const s=await disk(d);assert.deepEqual(await state(d),[24,23]);assert.equal(s.committed.length,24);
 assert.equal(new Set(s.committed.map(x=>x.commitId)).size,24);
});
test('A4 pause immediately before state replacement; reader sees previous pair',async t=>{
 const {d,two}=await prefix(t),start=Promise.withResolvers(),go=Promise.withResolvers();const rename=fs.rename;
 fs.rename=async(a,b)=>{if(b===path(d,published)){start.resolve();await go.promise;}return rename(a,b)};syncBuiltinESMExports();
 try{const op=pub(d,two,[item('B')],ok);await start.promise;try{assert.deepEqual(await state(d),[1,1]);}finally{go.resolve()}await op;assert.deepEqual(await state(d),[2,2]);}
 finally{fs.rename=rename;syncBuiltinESMExports();}
});
for(const legacy of [false,true])test('B1 conflicting old replay after upgrade; previous state legacy='+legacy,async t=>{
 const {d,one,two}=await prefix(t);await pub(d,two,[item('B')],ok);const before=await fs.readFile(manifest(d,1),'utf8');
 if(legacy){const pointer=JSON.stringify({engineRound:2,commitId:'c2'});for(const file of [published,reusable])await fs.writeFile(path(d,file),pointer);}
 await pub(d,await third(d),[item('C')],ok);
 const r=await pub(d,one,[item('different')],ok);const after=await fs.readFile(manifest(d,1),'utf8');
 t.diagnostic(JSON.stringify({legacy,published:r.published,changed:after!==before,pointers:await state(d)}));
 assert.equal(r.published,false);assert.equal(after,before);
});
test('B2 committed file missing must not admit conflicting re-publication',async t=>{
 const {d,one}=await prefix(t);await fs.rename(manifest(d,1),manifest(d,1)+'.hidden');
 let result;try{result=await pub(d,one,[item('different')],ok)}catch{ return; }
 t.diagnostic(JSON.stringify({published:result.published,visible:ids(await read(d,'r'))}));assert.equal(result.published,false);
});
test('B3 uncommitted, unreadable orphan must not block fresh resolution',async t=>{
 const {d,two}=await prefix(t);await interrupt(d,published,()=>pub(d,two,[item('B')],ok));await fs.writeFile(manifest(d,2),'{');
 const r=await pub(d,two,[item('B')],ok);assert.equal(r.published,true);assert.deepEqual(await state(d),[2,2]);
});
test('B4 original committed retry with unavailable resolver',async t=>{
 const {d,one}=await prefix(t);let called=0;
 const r=await pub(d,one,[item('A')],async()=>{called++;throw new Error('resolver offline')});
 assert.equal(r.published,true);assert.deepEqual(ids(r.manifest),['A']);
});
test('B5 ledger commit replay with conflicting items after first state rename failed',async t=>{
 const {d,two}=await prefix(t);await interrupt(d,published,()=>pub(d,two,[item('B')],ok));
 const r=await pub(d,two,[item('different')],ok);t.diagnostic(JSON.stringify({published:r.published,ids:ids(r.manifest)}));
 assert.equal(r.published,false);
});
test('B6 missing committed file, failure during retry must not expose new items',async t=>{
 const {d,one}=await prefix(t);const before=await fs.readFile(path(d,published),'utf8');
 await fs.rename(manifest(d,1),manifest(d,1)+'.hidden');
 let fault=false, error, result;const orig=fs.rename;
 fs.rename=async(from,to)=>{if(to===path(d,published)){fault=true;throw Object.assign(new Error('simulated EIO'),{code:'EIO'});}return orig(from,to)};
 syncBuiltinESMExports();
 try{result=await pub(d,one,[item('replacement')],ok)}catch(e){error=e.message}finally{fs.rename=orig;syncBuiltinESMExports()}
 const visible=ids(await parent(d,'r'));const same=before===await fs.readFile(path(d,published),'utf8');
 t.diagnostic(JSON.stringify({fault,error,same,visible}));assert.ok(!result?.published && same && !visible.includes('replacement'));
});
test('A5 failed state move on first ever publication, second attempt recovers',async t=>{
 const {d,one}=await ledger(t);await interrupt(d,published,()=>pub(d,one,[item('A')],async()=>undefined));
 assert.deepEqual(await state(d),[undefined,undefined]);await pub(d,one,[item('A')],ok);
 assert.deepEqual(await state(d),[1,1]);assert.deepEqual(ids(await parent(d,'r')),['A']);
});
