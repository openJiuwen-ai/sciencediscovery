// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
/** E2E-META
 * Purpose: change one shared provider connection and its affected child model profiles through a reviewed conversation card.
 * Steps: owned API/canary fixtures; finite preview and compound recipient consent; apply/replay/child synchronization; refuse; concurrent credential rotation; optional browser.
 * Environment: actual committed compiled Native API, fresh data, two ephemeral loopback ports, pinned Chromium/new context.
 * Type: owned HTTP canary only; any provider/proxy request fails the journey. No real service/model/Runner.
 * Credentials: generated API token and synthetic provider keys only; redacted from all evidence.
 * CostSideEffects: restore own defaults, delete exact own Project/providers and restore own global defaults, stop owned API/canary/browser.
 * Run: E2E_PROVIDER_CONNECTION_ISOLATED=1 node test/api/configuration-provider-connection.mjs
 * Browser: E2E_PROVIDER_CONNECTION_BROWSER=1 with pinned .e2e Chromium/cache.
 * Boundary: stored shared connection only; no real authentication, discovery/model response or hot-client validation.
 */
import assert from 'node:assert/strict';import {execFileSync,spawn} from 'node:child_process';import {randomUUID} from 'node:crypto';import {createServer} from 'node:http';import {createRequire} from 'node:module';import {mkdir,writeFile} from 'node:fs/promises';import {resolve} from 'node:path';
// These browser assertions drive the web UI. The API's default static
// directory is now apps/desktop/dist, so point this owned stack at the web
// build; remove this together with apps/web and these journeys.
process.env.SCIENCE_AGENT_WEB_DIR ??= "apps/web/dist";

const directory=resolve('.tmp','provider-connection-stack-'+randomUUID());await mkdir(directory,{recursive:true});const token='owned-api-'+randomUUID(),keys=[0,1].map(()=> 'synthetic-provider-'+randomUUID()),steps=[],requests=[],canaryCalls=[];
const redact=value=>[token,...keys].reduce((s,key)=>s.replaceAll(key,'[owned-secret]'),String(value));let outcome='BLOCKED',sha,origin,canaryOrigin,product,canary,project,session,baseline,provider,other,children=[],otherModel,browser,context,logs='';class Blocked extends Error{}
async function listen(server){await new Promise(r=>server.listen(0,'127.0.0.1',r));return server.address().port;}
async function api(path,body,method=body===undefined?'GET':'POST',expected=body===undefined?200:201){const response=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(15000),headers:{authorization:'Bearer '+token,'content-type':'application/json','Idempotency-Key':randomUUID()},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();requests.push({method,path,status:response.status,code:value.code});assert.equal(response.status,expected,path+': '+(value.code??response.status));assert.ok(keys.every(key=>!JSON.stringify(value).includes(key)),'Synthetic key escaped public response');return value;}
async function step(name,work){try{await work();steps.push({name,status:'PASS'});}catch(error){steps.push({name,status:error instanceof Blocked?'BLOCKED':'FAIL',error:redact(error.message)});throw error;}}
const path=(card,action)=>'/api/sessions/'+session.id+'/configuration-requests'+(card?'/'+card.id:'')+(action?'/'+action:'');const propose=values=>api(path(),{protocolVersion:3,capabilityId:'provider.connection',values});const decide=(card,decision='apply')=>api(path(card,'decision'),{revision:card.revision,previewDigest:card.previewDigest,selectedOptionId:card.selectedOptionId,decision},'POST',200);
const models=()=>api('/api/models'),current=async()=>{const model=(await models()).find(model=>model.id===children[0].id);assert.ok(model);return model;};
try{
 await step('1. Start the immutable owned product and create provider/model fixtures with a no-call canary',async()=>{
  if(process.env.E2E_PROVIDER_CONNECTION_ISOLATED!=='1')throw new Blocked('Explicit owned isolation required');sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();if(execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim())throw new Blocked('Commit candidate first');
  canary=createServer((request,response)=>{canaryCalls.push({method:request.method,path:request.url});request.resume();response.writeHead(500,{'content-type':'application/json'});response.end('{"error":"Unexpected owned canary request"}');});canary.on('connect',(request,socket)=>{canaryCalls.push({method:'CONNECT',path:request.url});socket.destroy();});canaryOrigin='http://127.0.0.1:'+await listen(canary);
  const reservation=createServer(),port=await listen(reservation);await new Promise(r=>reservation.close(r));origin='http://127.0.0.1:'+port;const env={...process.env,SCIENCE_AGENT_HOST:'127.0.0.1',SCIENCE_AGENT_PORT:String(port),SCIENCE_AGENT_AUTH_TOKEN:token,SCIENCE_DISCOVERY_DATA_DIR:resolve(directory,'data'),SCIENCE_AGENT_DATA_DIR:resolve(directory,'data'),SCIENCE_AGENT_SAMPLE_SESSION:'0',SCIENCE_AGENT_EXECUTOR:'native',SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE:'0',SCIENCE_AGENT_MEMORY_GRAPH_URL:'http://127.0.0.1:1',SCIENCE_AGENT_RUNNER_URL:'http://127.0.0.1:1'};for(const key of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'])env[key]='';
  product=spawn(process.execPath,['services/api/dist/server.js'],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});for(const stream of [product.stdout,product.stderr])stream.on('data',data=>{logs+=redact(data);});let ready=false;const deadline=Date.now()+45000;while(Date.now()<deadline){if(product.exitCode!==null)throw new Blocked('Owned API exited');try{await api('/health');ready=true;break;}catch{}await new Promise(r=>setTimeout(r,200));}if(!ready)throw new Blocked('Owned API did not become ready');baseline=await api('/api/settings');
  provider=await api('/api/providers',{name:'Owned shared provider',baseUrl:canaryOrigin+'/v1',apiProtocol:'openai-chat-completions',apiVariant:'openai',apiToken:keys[0]});other=await api('/api/providers',{name:'Owned other provider',baseUrl:canaryOrigin+'/other/v1',apiProtocol:'openai-chat-completions',apiVariant:'openai',apiToken:keys[0]});
  for(const model of ['owned-first','owned-second'])children.push(await api('/api/providers/'+provider.id+'/models',{model,setGlobalDefault:false,...(model==='owned-first'?{facts:{contextWindow:4096,maxOutputTokens:1024,pricing:{currency:'USD',input:1.5,output:3}}}:{})}));otherModel=await api('/api/providers/'+other.id+'/models',{model:'owned-other',setGlobalDefault:false});
  project=await api('/api/projects',{name:'Model metadata '+randomUUID()});session=await api('/api/projects/'+project.id+'/sessions',{title:'Owned metadata'});
 });outcome='FAIL';let card;

 const providerCurrent=async()=>{const value=(await api('/api/providers')).providers.find(item=>item.id===provider.id);assert.ok(value);return value;};
 const consent=card=>api(path(card,'endpoint-consent'),{revision:card.revision,endpointTarget:card.endpointAuthorization.endpointTarget},'POST',200);
 const save=async card=>{await consent(card);return decide(card);};
 await step('2. Only registered non-secret provider fields are accepted; every derived recipient requires independent consent',async()=>{
  for(const values of [{providerId:provider.id,apiToken:keys[0]},{providerId:provider.id,tokenOptional:true},{providerId:provider.id,proxyPolicy:'none'}]){
   await api(path(),{protocolVersion:3,capabilityId:'provider.connection',values},'POST',400);
  }
  card=await propose({providerId:provider.id,name:'Owned renamed provider',baseUrl:canaryOrigin+'/new/v1',apiProtocol:'anthropic-messages'});
  assert.equal(card.scope.kind,'global');assert.equal(card.verificationPlan.maxRequests,0);assert.equal(card.endpointAuthorization.status,'required');
  const destinations=card.endpointAuthorization.destinations;assert.ok(destinations.some(item=>item.url===canaryOrigin+'/new/v1/models'));assert.ok(destinations.some(item=>/messages$/u.test(item.url)));assert.ok(destinations.every(item=>item.url.startsWith(canaryOrigin+'/new/')));
  assert.equal((await api(path(card,'decision'),{revision:card.revision,previewDigest:card.previewDigest,selectedOptionId:card.selectedOptionId,decision:'apply'},'POST',409)).code,'ENDPOINT_CONSENT_REQUIRED');assert.equal((await providerCurrent()).baseUrl,provider.baseUrl);assert.equal(canaryCalls.length,0);
 });
 await step('3. Manual save/replay synchronizes every child protocol while preserving keys, metadata, sibling provider and defaults',async()=>{
  const otherBefore=(await api('/api/providers')).providers.find(item=>item.id===other.id),beforeModels=await models();
  assert.equal((await save(card)).state,'applied');const saved=await providerCurrent();assert.equal(saved.name,'Owned renamed provider');assert.equal(saved.apiProtocol,'anthropic-messages');assert.equal(saved.apiVariant,'anthropic-adaptive');assert.equal(saved.modelDiscovery,'anthropic-models');
  for(const field of ['hasApiToken','tokenOptional','proxyPolicy','presetId']){assert.deepEqual(saved[field],provider[field]);}
  const changed=await models();for(const before of beforeModels.filter(item=>item.providerId===provider.id)){
   const after=changed.find(item=>item.id===before.id);assert.equal(after.baseUrl,canaryOrigin+'/new/v1');assert.equal(after.apiProtocol,'anthropic-messages');assert.equal(after.apiVariant,'anthropic-adaptive');
   for(const field of ['name','model','facts','vision','hasApiToken','proxyPolicy']){assert.deepEqual(after[field],before[field]);}
  }
  await decide(card);assert.deepEqual(await providerCurrent(),saved);assert.deepEqual(await models(),changed);assert.deepEqual((await api('/api/providers')).providers.find(item=>item.id===other.id),otherBefore);assert.equal((await api('/api/settings')).overrides.modelId,undefined);assert.equal(canaryCalls.length,0);
 });
 await step('4. Editing the same-family default variant preserves existing children and refusal preserves the saved provider',async()=>{
  const before=await models();card=await propose({providerId:provider.id,apiVariant:'anthropic-legacy'});await save(card);assert.equal((await providerCurrent()).apiVariant,'anthropic-legacy');
  for(const child of before.filter(item=>item.providerId===provider.id)){assert.equal((await models()).find(item=>item.id===child.id).apiVariant,child.apiVariant);}
  let refused=await propose({providerId:provider.id,name:'Refused provider label'});refused=await api(path(refused,'preview'),{expectedRevision:refused.revision,values:{},selectedOptionId:'dismiss'},'POST',200);await decide(refused,'dismiss');assert.equal((await providerCurrent()).name,'Owned renamed provider');
 });
 await step('5. A concurrent provider credential rotation invalidates old destination approval without changing connection fields',async()=>{
  card=await propose({providerId:provider.id,name:'Stale provider name'});await consent(card);await api('/api/providers/'+provider.id,{apiToken:keys[1]},'PUT',200);
  assert.equal((await api(path(card,'decision'),{revision:card.revision,previewDigest:card.previewDigest,selectedOptionId:card.selectedOptionId,decision:'apply'},'POST',409)).code,'RESOURCE_VERSION_CONFLICT');
  card=await api(path(card,'preview'),{expectedRevision:card.revision,values:{},selectedOptionId:'dismiss'},'POST',200);await decide(card,'dismiss');assert.equal((await providerCurrent()).name,'Owned renamed provider');assert.equal(canaryCalls.length,0);
 });
 if(process.env.E2E_PROVIDER_CONNECTION_BROWSER==='1')await step('6. Browser loads a shared provider, previews all recipients, independently confirms them and saves at three viewports',async()=>{
  execFileSync(process.execPath,['test/sync-e2e.mjs','--check']);const {chromium}=createRequire(resolve('.e2e/package.json'))('@playwright/test');browser=await chromium.launch({headless:true,channel:'chromium'});context=await browser.newContext({viewport:{width:1280,height:800},deviceScaleFactor:1});
  await context.route('**/*',route=>{const url=new URL(route.request().url());return ['http:','https:'].includes(url.protocol)&&url.origin!==origin?route.abort():route.continue();});await context.addInitScript(({token,origin})=>{if(location.origin===origin){localStorage.setItem('sciencediscovery-token',token);localStorage.setItem('sciencediscovery-locale','en');}},{token,origin});
  card=await propose({});const page=await context.newPage();await page.goto(origin+'/projects/'+project.id+'/sessions/'+session.id,{waitUntil:'domcontentloaded'});const panel=page.locator('#configuration-request-'+card.id);await panel.waitFor({state:'visible'});
  await panel.locator('select[name="providerId"]').selectOption(provider.id);await panel.getByRole('button',{name:'Refresh proposed changes',exact:true}).click();const base=panel.locator('input[name="baseUrl"]');
  await panel.locator('select[name="apiVariant"] option[value="anthropic-legacy"]').waitFor({state:'attached'});
  const expectedName='Owned 服务商 connection with a readable long shared name';await panel.locator('input[name="name"]').fill(expectedName);await base.fill(canaryOrigin+'/browser/'+('owned-long-segment-'.repeat(5))+'/v1');
  await panel.locator('select[name="apiProtocol"]').selectOption('openai-chat-completions');assert.equal(await panel.locator('select[name="apiVariant"]').inputValue(),'openai');assert.equal(await panel.locator('select[name="modelDiscovery"]').inputValue(),'openai-models');await panel.getByRole('button',{name:'Refresh proposed changes',exact:true}).click();
  const endpoint=panel.locator('.configuration-endpoint'),confirm=panel.getByRole('button',{name:'Confirm choice and continue',exact:true});await endpoint.getByRole('button',{name:'Allow this exact endpoint',exact:true}).waitFor({state:'visible'});assert.equal(await confirm.isDisabled(),true);
  assert.equal(await endpoint.locator('li code').count(),2);await endpoint.getByRole('button',{name:'Allow this exact endpoint',exact:true}).click();
  for(const viewport of [{width:1280,height:800},{width:900,height:650},{width:390,height:844}]){
   await page.setViewportSize(viewport);await endpoint.locator('li code').last().scrollIntoViewIfNeeded();
   const geometry=await endpoint.evaluate(element=>{const box=element.getBoundingClientRect();return {left:box.left,right:box.right,scrollWidth:element.scrollWidth,clientWidth:element.clientWidth};});assert.ok(geometry.left>=-1&&geometry.right<=viewport.width+1&&geometry.scrollWidth<=geometry.clientWidth+1,JSON.stringify(geometry));
   await page.screenshot({path:resolve(directory,'provider-targets-'+viewport.width+'x'+viewport.height+'.png'),fullPage:true,animations:'disabled',caret:'hide'});
   const control=panel.locator('select[name="modelDiscovery"]');await control.scrollIntoViewIfNeeded();const inspect=()=>control.evaluate(element=>{const box=element.getBoundingClientRect(),hit=document.elementFromPoint(box.x+box.width/2,box.y+box.height/2);return {reachable:box.x>=-1&&box.right<=innerWidth+1&&box.y>=-1&&box.bottom<=innerHeight+1&&(hit===element||element.contains(hit)),hit:hit?.className};});let state=await inspect();const deadline=Date.now()+2000;while(!state.reachable&&Date.now()<deadline){await page.waitForTimeout(100);state=await inspect();}
   await page.screenshot({path:resolve(directory,'provider-fields-'+viewport.width+'x'+viewport.height+'.png'),fullPage:true,animations:'disabled',caret:'hide'});assert.equal(state.reachable,true,JSON.stringify(state));
  }
  await confirm.click();await panel.waitFor({state:'detached'});const saved=await providerCurrent();assert.equal(saved.name,expectedName);assert.equal(saved.apiProtocol,'openai-chat-completions');assert.equal(saved.apiVariant,'openai');assert.equal(saved.modelDiscovery,'openai-models');assert.equal(canaryCalls.length,0);
  const record=page.locator('.conversation-configuration-record').filter({hasText:'Edit shared provider connection'}).last();await record.scrollIntoViewIfNeeded();await record.locator('summary').first().click();assert.match(await record.innerText(),/Saved/);await page.screenshot({path:resolve(directory,'provider-saved.png'),fullPage:true,animations:'disabled',caret:'hide'});
 });assert.equal(canaryCalls.length,0);outcome='PASS';
}catch(error){outcome=error instanceof Blocked?'BLOCKED':'FAIL';process.exitCode=1;}
finally{await context?.close();await browser?.close();try{if(baseline)await api('/api/settings',baseline.overrides,'PUT',200);if(project)await api('/api/projects/'+project.id,{confirmationId:project.id},'DELETE',200);for(const value of [provider,other])if(value)await api('/api/providers/'+value.id,undefined,'DELETE',200);}catch{outcome='FAIL';process.exitCode=1;steps.push({name:'Restore/delete exact owned fixtures',status:'FAIL'});}if(product&&product.exitCode===null&&product.signalCode===null){product.kill();await Promise.race([new Promise(r=>product.once('exit',r)),new Promise(r=>setTimeout(r,5000))]);}if(product&&product.exitCode===null&&product.signalCode===null){outcome='FAIL';process.exitCode=1;}if(canary)await new Promise(r=>{canary.close(r);canary.closeAllConnections();});await writeFile(resolve(directory,'startup.log'),logs);await writeFile(resolve(directory,'report.json'),JSON.stringify({outcome,sha,steps,requests,canaryCalls,boundary:'Stored shared provider connection and child profiles with zero canary calls; no real capability/pricing/model/Runner/Linux/Jiuwen validation',serverExit:{code:product?.exitCode,signal:product?.signalCode,pid:product?.pid}},null,2));await writeFile(resolve(directory,'report.md'),`# Provider connection: ${outcome}\n\nCommit: ${sha??'unknown'}\n\n${steps.map(step=>'- '+step.name+': '+step.status+(step.error?' — '+step.error:'')).join('\n')}\n`);console.log(JSON.stringify({outcome,sha,report:resolve(directory,'report.md')}));}
