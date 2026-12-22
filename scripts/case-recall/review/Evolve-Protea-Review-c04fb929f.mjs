// Run in an isolated services/api copy only: node --import tsx --input-type=module < Evolve-Protea-Review-c04fb929f.mjs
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

test('Control: replay with original file present preserves its recorded reuse decision',async t=>{
 const {d,one}=await prefix(t);await pub(d,one,[item('A')],async()=>undefined);
 assert.deepEqual(ids(await parent(d,'r')),['A']);
});
for(const initiallyReadable of [true,false])test('Identical input after file loss, originally readable='+initiallyReadable,async t=>{
 const {d,one}=await ledger(t);const unavailable=async()=>undefined;
 await pub(d,one,[item('A')],initiallyReadable?ok:unavailable);
 const file=manifest(d,1),original=await fs.readFile(file,'utf8');
 await fs.rename(file,file+'.hidden');
 let result,error;try{result=await pub(d,one,[item('A')],initiallyReadable?unavailable:ok)}catch(e){error=e.message}
 const after=await fs.readFile(file,'utf8').catch(()=>undefined);
 t.diagnostic(JSON.stringify({initiallyReadable,error,published:result?.published,sameBytes:after===original,after:after===undefined?'missing':ids(JSON.parse(after)),pointers:await state(d)}));
 assert.ok(after===undefined||after===original,'retry must not substitute newly resolved content for a committed record');
});
test('Missing file after failure, independent reader before state commit',async t=>{
 const {d,one}=await prefix(t);const file=manifest(d,1);await fs.rename(file,file+'.hidden');
 const original=fs.rename;let seen,err,result;
 fs.rename=async(from,to)=>{if(to===path(d,published)){
  const js=`import {readLastReusableManifest,reusableItemIds} from './src/evolution/round-manifest.ts';console.log(JSON.stringify(reusableItemIds(await readLastReusableManifest(process.argv[1],'r'))));`;
  const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',js,d],{encoding:'utf8',timeout:20000});
  if(child.status!==0)throw new Error('reader failed: '+child.stderr);
  seen=JSON.parse(child.stdout);throw Object.assign(new Error('simulated state failure'),{code:'EIO'});
 }return original(from,to)};
 syncBuiltinESMExports();
 try{result=await pub(d,one,[item('other')],ok)}catch(e){err=e.message}finally{fs.rename=original;syncBuiltinESMExports()}
 t.diagnostic(JSON.stringify({err,seen,published:result?.published}));
 assert.ok(!err?.startsWith('reader failed'));assert.ok(!seen?.includes('other')&&!result?.published);
});
test('Control: retry after a failed first publish must recheck an uncommitted record',async t=>{
 const {d,one}=await ledger(t);await interrupt(d,published,()=>pub(d,one,[item('A')],async()=>undefined));
 await pub(d,one,[item('A')],ok);assert.deepEqual(ids(await parent(d,'r')),['A']);
});
