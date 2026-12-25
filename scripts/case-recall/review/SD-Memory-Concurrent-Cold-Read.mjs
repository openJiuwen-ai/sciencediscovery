// Isolated process. From services/api: node --import tsx --input-type=module < SD-Memory-Concurrent-Cold-Read.mjs
import fs from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { FileCaseIndex } from './src/research-case-index.ts';
import { SemanticCaseIndex } from './src/research-case-semantic.ts';
function gate(){
  let open;
  const wait=new Promise(r=>open=r);
  return {open,wait};
}
for(const vector of [false,true])for(const fault of [false,true]){
  test((vector?'vectors':'terms')+' two cold readers and one concurrent writer, fault='+fault,async t=>{
    const root=await fs.mkdtemp(join(tmpdir(),'sd-cold-concurrent-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
    const scope='project:fixture',folder=join(root,vector?'case-vectors':'case-index');
    const make=()=>vector?new SemanticCaseIndex(root,'test'):new FileCaseIndex(root);
    const put=(backend,caseId)=>vector
      ?backend.put(scope,[{caseId,text:caseId,sourceId:caseId,vector:[0,1]}])
      :backend.put([{scopeId:scope,caseId,text:caseId,sourceId:caseId,evidenceSignature:caseId}]);
    await put(make(),'existing');
    const file=join(folder,(await fs.readdir(folder)).find(n=>n.endsWith('.json')));
    const backend=make(),started=gate(),fail=gate(),resume=gate();
    const original=fs.readFile;
    let reads=0;
    fs.readFile=async(path,...args)=>{
      if(String(path)===file){
        if(++reads===1){
          started.open();await fail.wait;
          if(fault)throw Object.assign(Error('one-off EIO'),{code:'EIO'});
        }
        await resume.wait;
      }
      return original(path,...args);
    };
    syncBuiltinESMExports();
    let timer;
    try{
      const reader=()=>backend.known(scope).then(rows=>rows.map(x=>x.caseId).sort(),err=>err.code||err.message);
      const one=reader();
      await started.wait;
      const two=reader();
      const write=put(backend,'incoming').then(()=>true,()=>false);
      await new Promise(r=>setImmediate(r));
      fail.open();
      // A correct implementation may wait for resume, or refuse the write.
      const early=await Promise.race([write,new Promise(r=>timer=setTimeout(()=>r(false),350))]);
      resume.open();
      const [first,second,written]=await Promise.all([one,two,write]);
      const data=JSON.parse(await original(file,'utf8'));
      const disk=(data.vectors??data).map(x=>x.caseId).sort();
      console.log('cold',vector?'vector':'term',fault,JSON.stringify({reads,early,first,second,written,disk}));
      assert.ok(disk.includes('existing'));
      if(written)assert.ok(disk.includes('incoming'));
      for(const result of [first,second])if(Array.isArray(result))assert.ok(result.includes('existing'));
    }finally{clearTimeout(timer);fail.open();resume.open();fs.readFile=original;syncBuiltinESMExports();}
  });
}
