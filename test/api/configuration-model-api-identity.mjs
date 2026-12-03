// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
/** E2E-META
 * Purpose: change one shared model profile's API identifier and current-protocol variant through a reviewed conversation card.
 * Steps: owned API/canary fixtures; finite preview and exact destination consent; apply/replay/sibling preservation; refuse; concurrent credential rotation; optional browser.
 * Environment: actual committed compiled Native API, fresh data, two ephemeral loopback ports, pinned Chromium/new context.
 * Type: owned HTTP canary only; any provider/proxy request fails the journey. No real service/model/Runner.
 * Credentials: generated API token and synthetic provider keys only; redacted from all evidence.
 * CostSideEffects: restore own defaults, delete exact own Project/providers and restore own global defaults, stop owned API/canary/browser.
 * Run: E2E_MODEL_API_IDENTITY_ISOLATED=1 node test/api/configuration-model-api-identity.mjs
 * Browser: E2E_MODEL_API_IDENTITY_BROWSER=1 with pinned .e2e Chromium/cache.
 * Boundary: stored API identity only; no actual model capability, token/cost, authentication or hot-client validation.
 */
import assert from 'node:assert/strict';import {execFileSync,spawn} from 'node:child_process';import {randomUUID} from 'node:crypto';import {createServer} from 'node:http';import {createRequire} from 'node:module';import {mkdir,writeFile} from 'node:fs/promises';import {resolve} from 'node:path';
// These browser assertions drive the web UI. The API's default static
// directory is now apps/desktop/dist, so point this owned stack at the web
// build; remove this together with apps/web and these journeys.
process.env.SCIENCE_AGENT_WEB_DIR ??= "apps/web/dist";

const directory=resolve('.tmp','model-api-identity-stack-'+randomUUID());await mkdir(directory,{recursive:true});const token='owned-api-'+randomUUID(),keys=[0,1].map(()=> 'synthetic-provider-'+randomUUID()),steps=[],requests=[],canaryCalls=[];
const redact=value=>[token,...keys].reduce((s,key)=>s.replaceAll(key,'[owned-secret]'),String(value));let outcome='BLOCKED',sha,origin,canaryOrigin,product,canary,project,session,baseline,provider,other,children=[],otherModel,browser,context,logs='';class Blocked extends Error{}
async function listen(server){await new Promise(r=>server.listen(0,'127.0.0.1',r));return server.address().port;}
async function api(path,body,method=body===undefined?'GET':'POST',expected=body===undefined?200:201){const response=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(15000),headers:{authorization:'Bearer '+token,'content-type':'application/json','Idempotency-Key':randomUUID()},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();requests.push({method,path,status:response.status,code:value.code});assert.equal(response.status,expected,path+': '+(value.code??response.status));assert.ok(keys.every(key=>!JSON.stringify(value).includes(key)),'Synthetic key escaped public response');return value;}
async function step(name,work){try{await work();steps.push({name,status:'PASS'});}catch(error){steps.push({name,status:error instanceof Blocked?'BLOCKED':'FAIL',error:redact(error.message)});throw error;}}
const path=(card,action)=>'/api/sessions/'+session.id+'/configuration-requests'+(card?'/'+card.id:'')+(action?'/'+action:'');const propose=values=>api(path(),{protocolVersion:3,capabilityId:'model.api_identity',values});const decide=(card,decision='apply')=>api(path(card,'decision'),{revision:card.revision,previewDigest:card.previewDigest,selectedOptionId:card.selectedOptionId,decision},'POST',200);
const models=()=>api('/api/models'),current=async()=>{const model=(await models()).find(model=>model.id===children[0].id);assert.ok(model);return model;};
try{
 await step('1. Start the immutable owned product and create provider/model fixtures with a no-call canary',async()=>{
  if(process.env.E2E_MODEL_API_IDENTITY_ISOLATED!=='1')throw new Blocked('Explicit owned isolation required');sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();if(execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim())throw new Blocked('Commit candidate first');
  canary=createServer((request,response)=>{canaryCalls.push({method:request.method,path:request.url});request.resume();response.writeHead(500,{'content-type':'application/json'});response.end('{"error":"Unexpected owned canary request"}');});canary.on('connect',(request,socket)=>{canaryCalls.push({method:'CONNECT',path:request.url});socket.destroy();});canaryOrigin='http://127.0.0.1:'+await listen(canary);
  const reservation=createServer(),port=await listen(reservation);await new Promise(r=>reservation.close(r));origin='http://127.0.0.1:'+port;const env={...process.env,SCIENCE_AGENT_HOST:'127.0.0.1',SCIENCE_AGENT_PORT:String(port),SCIENCE_AGENT_AUTH_TOKEN:token,SCIENCE_DISCOVERY_DATA_DIR:resolve(directory,'data'),SCIENCE_AGENT_DATA_DIR:resolve(directory,'data'),SCIENCE_AGENT_SAMPLE_SESSION:'0',SCIENCE_AGENT_EXECUTOR:'native',SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE:'0',SCIENCE_AGENT_MEMORY_GRAPH_URL:'http://127.0.0.1:1',SCIENCE_AGENT_RUNNER_URL:'http://127.0.0.1:1'};for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'])env[key]='';
  product=spawn(process.execPath,['services/api/dist/server.js'],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});for(const stream of [product.stdout,product.stderr])stream.on('data',data=>{logs+=redact(data);});let ready=false;const deadline=Date.now()+45000;while(Date.now()<deadline){if(product.exitCode!==null)throw new Blocked('Owned API exited');try{await api('/health');ready=true;break;}catch{}await new Promise(r=>setTimeout(r,200));}if(!ready)throw new Blocked('Owned API did not become ready');baseline=await api('/api/settings');
  provider=await api('/api/providers',{name:'Owned shared provider',baseUrl:canaryOrigin+'/v1',apiProtocol:'openai-chat-completions',apiVariant:'openai',apiToken:keys[0]});other=await api('/api/providers',{name:'Owned other provider',baseUrl:canaryOrigin+'/other/v1',apiProtocol:'openai-chat-completions',apiVariant:'openai',apiToken:keys[0]});
  for(const model of ['owned-first','owned-second'])children.push(await api('/api/providers/'+provider.id+'/models',{model,setGlobalDefault:false,...(model==='owned-first'?{facts:{contextWindow:4096,maxOutputTokens:1024,pricing:{currency:'USD',input:1.5,output:3}}}:{})}));otherModel=await api('/api/providers/'+other.id+'/models',{model:'owned-other',setGlobalDefault:false});
  project=await api('/api/projects',{name:'Model metadata '+randomUUID()});session=await api('/api/projects/'+project.id+'/sessions',{title:'Owned metadata'});
 });outcome='FAIL';let card;

 const consent=card=>api(path(card,'endpoint-consent'),{revision:card.revision,endpointTarget:card.endpointAuthorization.endpointTarget},'POST',200);
 const save=async card=>{await consent(card);return decide(card);};
 await step('2. Finite identity fields and exact endpoint consent prevent early writes or key reuse',async()=>{
  for(const values of [{modelId:children[0].id,apiToken:keys[0]},{modelId:children[0].id,baseUrl:canaryOrigin+'/bad'},{modelId:children[0].id,apiVariant:'responses'}])await api(path(),{protocolVersion:3,capabilityId:'model.api_identity',values},'POST',400);
  card=await propose({modelId:children[0].id,apiModel:'owned-new-api',apiVariant:'qwen'});assert.equal(card.scope.kind,'global');assert.equal(card.verificationPlan.maxRequests,0);assert.equal(card.endpointAuthorization.status,'required');
  assert.equal((await api(path(card,'decision'),{revision:card.revision,previewDigest:card.previewDigest,selectedOptionId:card.selectedOptionId,decision:'apply'},'POST',409)).code,'ENDPOINT_CONSENT_REQUIRED');assert.equal((await current()).model,'owned-first');assert.equal(canaryCalls.length,0);
 });
 await step('3. Manual endpoint consent and save/replay change only API identity, preserving sibling/provider/metadata/defaults',async()=>{
  const providerBefore=(await api('/api/providers')).providers.find(item=>item.id===provider.id);await save(card);const saved=await current();assert.equal(saved.model,'owned-new-api');assert.equal(saved.apiVariant,'qwen');
  for(const field of ['baseUrl','apiProtocol','providerId','name','vision','facts','hasApiToken','proxyPolicy'])assert.deepEqual(saved[field],children[0][field]);await decide(card);assert.deepEqual(await current(),saved);
  assert.deepEqual((await models()).find(item=>item.id===children[1].id),children[1]);assert.deepEqual((await api('/api/providers')).providers.find(item=>item.id===provider.id),providerBefore);assert.equal((await api('/api/settings')).overrides.modelId,undefined);assert.equal(canaryCalls.length,0);
 });
 await step('4. Declining an identity change leaves the saved model intact',async()=>{
  card=await propose({modelId:children[0].id,apiModel:'owned-refused-api'});card=await api(path(card,'preview'),{expectedRevision:card.revision,values:{},selectedOptionId:'dismiss'},'POST',200);await decide(card,'dismiss');assert.equal((await current()).model,'owned-new-api');
 });
 await step('5. A provider key rotation invalidates old approval without replacing the API identifier',async()=>{
  card=await propose({modelId:children[0].id,apiModel:'owned-stale-api'});await consent(card);await api('/api/providers/'+provider.id,{apiToken:keys[1]},'PUT',200);
  assert.equal((await api(path(card,'decision'),{revision:card.revision,previewDigest:card.previewDigest,selectedOptionId:card.selectedOptionId,decision:'apply'},'POST',409)).code,'RESOURCE_VERSION_CONFLICT');
  card=await api(path(card,'preview'),{expectedRevision:card.revision,values:{},selectedOptionId:'dismiss'},'POST',200);await decide(card,'dismiss');assert.equal((await current()).model,'owned-new-api');assert.equal(canaryCalls.length,0);
 });
 if(process.env.E2E_MODEL_API_IDENTITY_BROWSER==='1')await step('6. A new browser selects an existing model, previews its API identity, separately confirms the destination and saves',async()=>{
  execFileSync(process.execPath,['test/sync-e2e.mjs','--check']);const {chromium}=createRequire(resolve('.e2e/package.json'))('@playwright/test');browser=await chromium.launch({headless:true,channel:'chromium'});context=await browser.newContext({viewport:{width:1280,height:800},deviceScaleFactor:1});
  await context.route('**/*',route=>{const url=new URL(route.request().url());return ['http:','https:'].includes(url.protocol)&&url.origin!==origin?route.abort():route.continue();});await context.addInitScript(({token,origin})=>{if(location.origin===origin){localStorage.setItem('sciencediscovery-token',token);localStorage.setItem('sciencediscovery-locale','en');}},{token,origin});
  card=await propose({});const page=await context.newPage();await page.goto(origin+'/projects/'+project.id+'/sessions/'+session.id,{waitUntil:'domcontentloaded'});const panel=page.locator('#configuration-request-'+card.id);await panel.waitFor({state:'visible'});
  await panel.locator('select[name="modelId"]').selectOption(children[0].id);await panel.getByRole('button',{name:'Refresh proposed changes',exact:true}).click();
  const model=panel.locator('input[name="apiModel"]'),variant=panel.locator('select[name="apiVariant"]');await variant.locator('option[value="deepseek"]').waitFor({state:'attached'});await model.fill('owned-browser-api');await variant.selectOption('deepseek');await panel.getByRole('button',{name:'Refresh proposed changes',exact:true}).click();
  const confirm=panel.getByRole('button',{name:'Confirm choice and continue',exact:true});assert.equal(await confirm.isDisabled(),true);await panel.getByRole('button',{name:'Allow this exact endpoint',exact:true}).click();
  for(const viewport of [{width:1280,height:800},{width:900,height:650},{width:390,height:844}]){
   await page.setViewportSize(viewport);for(const [name,control]of [['apiModel',model],['apiVariant',variant]]){
    await control.scrollIntoViewIfNeeded();const inspect=()=>control.evaluate(element=>{const box=element.getBoundingClientRect(),hit=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);return{reachable:box.x>=-1&&box.right<=innerWidth+1&&box.y>=-1&&box.bottom<=innerHeight+1&&(hit===element||element.contains(hit)),hit:hit?.className};});let state=await inspect();const deadline=Date.now()+2000;while(!state.reachable&&Date.now()<deadline){await page.waitForTimeout(100);state=await inspect();}
    await page.screenshot({path:resolve(directory,'identity-'+name+'-'+viewport.width+'x'+viewport.height+'.png'),fullPage:true,animations:'disabled',caret:'hide'});assert.equal(state.reachable,true,JSON.stringify(state));
   }
  }
  await confirm.click();await panel.waitFor({state:'detached'});assert.equal((await current()).model,'owned-browser-api');assert.equal((await current()).apiVariant,'deepseek');
  const record=page.locator('.conversation-configuration-record').filter({hasText:'Edit model API identity'}).last();await record.scrollIntoViewIfNeeded();await record.locator('summary').first().click();assert.match(await record.innerText(),/Saved/);await page.screenshot({path:resolve(directory,'identity-saved.png'),fullPage:true,animations:'disabled',caret:'hide'});
 });assert.equal(canaryCalls.length,0);outcome='PASS';
}catch(error){outcome=error instanceof Blocked?'BLOCKED':'FAIL';process.exitCode=1;}
finally{await context?.close();await browser?.close();try{if(baseline)await api('/api/settings',baseline.overrides,'PUT',200);if(project)await api('/api/projects/'+project.id,{confirmationId:project.id},'DELETE',200);for(const value of [provider,other])if(value)await api('/api/providers/'+value.id,undefined,'DELETE',200);}catch{outcome='FAIL';process.exitCode=1;steps.push({name:'Restore/delete exact owned fixtures',status:'FAIL'});}if(product&&product.exitCode===null&&product.signalCode===null){product.kill();await Promise.race([new Promise(r=>product.once('exit',r)),new Promise(r=>setTimeout(r,5000))]);}if(product&&product.exitCode===null&&product.signalCode===null){outcome='FAIL';process.exitCode=1;}if(canary)await new Promise(r=>{canary.close(r);canary.closeAllConnections();});await writeFile(resolve(directory,'startup.log'),logs);await writeFile(resolve(directory,'report.json'),JSON.stringify({outcome,sha,steps,requests,canaryCalls,boundary:'Stored API model identifier and variant with zero canary calls; no real capability/pricing/model/Runner/Linux/Jiuwen validation',serverExit:{code:product?.exitCode,signal:product?.signalCode,pid:product?.pid}},null,2));await writeFile(resolve(directory,'report.md'),`# Model API identity: ${outcome}\n\nCommit: ${sha??'unknown'}\n\n${steps.map(step=>'- '+step.name+': '+step.status+(step.error?' — '+step.error:'')).join('\n')}\n`);console.log(JSON.stringify({outcome,sha,report:resolve(directory,'report.md')}));}
