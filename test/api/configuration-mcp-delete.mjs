// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
/** E2E-META
 * Purpose: delete one existing shared custom MCP server and its local OAuth/selection references through independent confirmation.
 * Steps: owned API/MCP fixtures; finite manual deletion; save/replay and reference removal; CAS/refusal; optional browser target re-confirmation.
 * Environment: immutable compiled Native API, fresh data, own empty extensions file, two ephemeral loopback ports.
 * Type: actual local MCP discovery fixture; deletion must cause zero additional MCP requests. No real service/model/Runner.
 * Credentials: generated own API token and synthetic fixture keys only; redact all evidence.
 * CostSideEffects: create/delete exact own MCP/provider/Project fixtures, restore own defaults, stop owned processes/browser.
 * Run: E2E_MCP_DELETE_ISOLATED=1 node test/api/configuration-mcp-delete.mjs
 * Browser: E2E_MCP_DELETE_BROWSER=1 with pinned .e2e Chromium/cache, new context and own-origin browser network guard.
 * Boundary: deletion persistence and local OAuth/reference cleanup; no live vendor/OAuth/STDIO/Runner/Linux/Jiuwen certification.
 */
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
// These browser assertions drive the web UI. The API's default static
// directory is now apps/desktop/dist, so point this owned stack at the web
// build; remove this together with apps/web and these journeys.
process.env.SCIENCE_AGENT_WEB_DIR ??= "apps/web/dist";

const directory=resolve('.tmp','mcp-delete-stack-'+randomUUID());await mkdir(directory,{recursive:true});
const startedAt=new Date().toISOString(),token='owned-api-'+randomUUID(),key='synthetic-mcp-'+randomUUID(),steps=[],requests=[],mcpCalls=[];
const redact=value=>[token,key].reduce((text,secret)=>text.replaceAll(secret,'[owned-secret]'),String(value));
let outcome='BLOCKED',sha,origin,mcpOrigin,product,mcpFixture,project,session,provider,server,auxiliary,baseline,browser,context,phase='setup',logs='',baselineCalls=0,browserTarget;
class Blocked extends Error{}
async function listen(server){await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server.address().port;}
async function api(path,body,method=body===undefined?'GET':'POST',expected=body===undefined?200:201){const response=await fetch(origin+path,{method,redirect:'error',signal:AbortSignal.timeout(20000),headers:{authorization:'Bearer '+token,'content-type':'application/json','Idempotency-Key':randomUUID()},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();requests.push({method,path,status:response.status,code:value.code});assert.equal(response.status,expected,path+': '+(value.code??response.status));assert.ok(!JSON.stringify(value).includes(key),'Synthetic key escaped public response');return value;}
async function step(name,work){try{await work();steps.push({name,status:'PASS'});}catch(error){steps.push({name,status:error instanceof Blocked?'BLOCKED':'FAIL',error:redact(error.message)});throw error;}}
const path=(card,action)=>'/api/sessions/'+session.id+'/configuration-requests'+(card?'/'+card.id:'')+(action?'/'+action:'');
const propose=values=>api(path(),{protocolVersion:3,capabilityId:'mcp.delete',values});
const decide=(card,decision='apply')=>api(path(card,'decision'),{revision:card.revision,previewDigest:card.previewDigest,selectedOptionId:card.selectedOptionId,decision},'POST',200);
const encryptedDigest=async()=>createHash('sha256').update(await readFile(resolve(directory,'data','custom-mcp-servers.enc'))).digest('hex');
const noPolicyCalls=()=>assert.equal(mcpCalls.filter(call=>call.phase==='deletion').length,0);
try{
 await step('1. Start the immutable product with no default MCP servers and discover one owned HTTP fixture',async()=>{
  if(process.env.E2E_MCP_DELETE_ISOLATED!=='1')throw new Blocked('Explicit owned isolation required');sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();if(execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).trim())throw new Blocked('Commit candidate first');
  const extensions=resolve(directory,'empty-extensions.json');await writeFile(extensions,JSON.stringify({mcpServers:{}}));
  mcpFixture=createServer(async(request,response)=>{let raw='';for await(const part of request)raw+=part;let rpc;try{rpc=JSON.parse(raw);}catch{}
   mcpCalls.push({phase,httpMethod:request.method,path:request.url,rpcMethod:rpc?.method,authorized:request.headers.authorization==='Bearer '+key});
   if(request.headers.authorization!=='Bearer '+key){response.writeHead(401,{'content-type':'application/json'});response.end(JSON.stringify({error:'Owned authorization required'}));return;}
   const send=value=>{response.writeHead(200,{'content-type':'application/json','mcp-session-id':'owned-header removal-session'});response.end(JSON.stringify(value));};
   if(request.method==='DELETE'){response.writeHead(200);response.end();return;}if(request.method!=='POST'){response.writeHead(405);response.end();return;}
   if(rpc?.id===undefined){response.writeHead(202);response.end();return;}
   if(rpc.method==='initialize')send({jsonrpc:'2.0',id:rpc.id,result:{protocolVersion:rpc.params?.protocolVersion??'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'Owned deletion fixture',version:'1'}}});
   else if(rpc.method==='tools/list')send({jsonrpc:'2.0',id:rpc.id,result:{tools:[{name:'owned_echo',description:'Owned read-only fixture',inputSchema:{type:'object',properties:{},additionalProperties:false}}]}});
   else send({jsonrpc:'2.0',id:rpc.id,error:{code:-32601,message:'Unexpected owned fixture operation'}});
  });mcpOrigin='http://127.0.0.1:'+await listen(mcpFixture);
  const reservation=createServer(),port=await listen(reservation);await new Promise(resolve=>reservation.close(resolve));origin='http://127.0.0.1:'+port;
  const env={...process.env,SCIENCE_AGENT_PORT:String(port),SCIENCE_AGENT_AUTH_TOKEN:token,SCIENCE_DISCOVERY_DATA_DIR:resolve(directory,'data'),SCIENCE_AGENT_DATA_DIR:resolve(directory,'data'),SCIENCE_AGENT_SAMPLE_SESSION:'0',SCIENCE_AGENT_EXECUTOR:'native',SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE:'0',SCIENCE_AGENT_MEMORY_GRAPH_URL:'http://127.0.0.1:1',SCIENCE_AGENT_RUNNER_URL:'http://127.0.0.1:1',SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH:extensions};for(const name of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'])env[name]='';
  product=spawn(process.execPath,['services/api/dist/server.js'],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});for(const stream of [product.stdout,product.stderr])stream.on('data',data=>{logs+=redact(data);});let ready=false;const deadline=Date.now()+45000;while(Date.now()<deadline){if(product.exitCode!==null)throw new Blocked('Owned API exited');try{await api('/health');ready=true;break;}catch{}await new Promise(resolve=>setTimeout(resolve,200));}if(!ready)throw new Blocked('Owned API did not become ready');baseline=await api('/api/settings');
  server=await api('/api/mcp/servers',{name:'Owned MCP deletion',description:'Initial header removal',transport:'http',enabled:true,url:mcpOrigin+'/mcp',headers:{Authorization:'Bearer '+key,'X-Retained':'owned-retained-value'},timeoutSeconds:37});assert.equal(server.status,'ready');assert.ok(server.tools.some(tool=>tool.name==='owned_echo'));assert.ok(mcpCalls.some(call=>call.rpcMethod==='initialize'));assert.ok(mcpCalls.some(call=>call.rpcMethod==='tools/list'));assert.ok(mcpCalls.filter(call=>call.httpMethod==='POST').every(call=>call.authorized));
  provider=await api('/api/providers',{name:'Owned unused model provider',baseUrl:mcpOrigin+'/unused-model/v1',apiToken:key});await api('/api/providers/'+provider.id+'/models',{model:'owned-unused',setGlobalDefault:false});project=await api('/api/projects',{name:'MCP deletion '+randomUUID()});session=await api('/api/projects/'+project.id+'/sessions',{title:'Owned MCP deletion'});baselineCalls=mcpCalls.length;phase='deletion';
 });outcome='FAIL';let card;


 await step('2. Preview shared deletion without exposing credentials or accepting execution fields',async()=>{
  for(const values of [{serverId:server.id,command:'forbidden'},{serverId:server.id,confirmDelete:'true'},{serverId:'pubmed',confirmDelete:true},{serverId:server.id,apiToken:key}])assert.equal((await api(path(),{protocolVersion:3,capabilityId:'mcp.delete',values},'POST',400)).code,'INVALID_CONFIGURATION_INPUT');
  const bytes=await encryptedDigest();card=await propose({serverId:server.id});assert.equal(card.state,'collecting_input');assert.equal(card.scope.kind,'global');assert.equal(card.verificationPlan.maxRequests,0);assert.equal(card.fields.find(field=>field.id==='confirmDelete')?.value,false);assert.equal(await encryptedDigest(),bytes);noPolicyCalls();
 });
 await step('3. Manually delete exactly the selected server and saved references; replay writes nothing',async()=>{
  await api('/api/sessions/'+session.id+'/settings',{enabledConnectorIds:[server.id]},'PUT',200);
  card=await api(path(card,'preview'),{expectedRevision:card.revision,values:{serverId:server.id,confirmDelete:true},selectedOptionId:'persist'},'POST',200);assert.equal(card.state,'awaiting_confirmation');const saved=await decide(card);assert.equal(saved.state,'applied');assert.equal(saved.activation.state,'needs_user_action');assert.ok(!(await api('/api/mcp/servers')).some(item=>item.id===server.id));assert.deepEqual((await api('/api/sessions/'+session.id+'/settings')).effective.enabledConnectorIds,[]);
  const bytes=await encryptedDigest();await decide(card);assert.equal(await encryptedDigest(),bytes);await api('/api/mcp/servers/'+server.id+'/inspect',{sessionId:session.id,toolName:'owned_echo',input:{}},'POST',404);noPolicyCalls();
 });
 await step('4. A concurrent formal edit blocks stale deletion and refusal preserves the second server',async()=>{
  phase='formal-edit';auxiliary=await api('/api/mcp/servers',{name:'Owned retained MCP',transport:'http',enabled:false,url:mcpOrigin+'/unused-retained',headers:{'X-Retained':'synthetic-retained'},timeoutSeconds:37});phase='deletion';card=await propose({serverId:auxiliary.id,confirmDelete:true});phase='formal-edit';await api('/api/mcp/servers/'+auxiliary.id,{...auxiliary,description:'Changed after preview'},'PUT',200);phase='deletion';assert.equal((await api(path(card,'decision'),{revision:card.revision,previewDigest:card.previewDigest,selectedOptionId:card.selectedOptionId,decision:'apply'},'POST',409)).code,'RESOURCE_VERSION_CONFLICT');
  const bytes=await encryptedDigest();card=await api(path(card,'preview'),{expectedRevision:card.revision,values:{},selectedOptionId:'dismiss'},'POST',200);await decide(card,'dismiss');assert.equal(await encryptedDigest(),bytes);assert.deepEqual((await api('/api/mcp/servers')).find(item=>item.id===auxiliary.id)?.headers,{'X-Retained':null});noPolicyCalls();
 });
 if(process.env.E2E_MCP_DELETE_BROWSER==='1')await step('5. Browser re-confirms a switched target, reviews three widths and deletes only that target',async()=>{
  execFileSync(process.execPath,['test/sync-e2e.mjs','--check']);const {chromium,expect}=createRequire(resolve('.e2e/package.json'))('@playwright/test');browser=await chromium.launch({headless:true,channel:'chromium'});context=await browser.newContext({viewport:{width:1280,height:800},deviceScaleFactor:1});await context.route('**/*',route=>{const url=new URL(route.request().url());return ['http:','https:'].includes(url.protocol)&&url.origin!==origin?route.abort():route.continue();});await context.addInitScript(({token,origin})=>{if(location.origin===origin){localStorage.setItem('sciencediscovery-token',token);localStorage.setItem('sciencediscovery-locale','en');}},{token,origin});
  phase='browser-setup';browserTarget=await api('/api/mcp/servers',{name:'Owned browser deletion',transport:'http',enabled:false,url:mcpOrigin+'/unused-browser',headers:{'X-Browser':'synthetic-browser'},timeoutSeconds:37});phase='deletion';card=await propose({});const page=await context.newPage();await page.goto(origin+'/projects/'+project.id+'/sessions/'+session.id,{waitUntil:'domcontentloaded'});const panel=page.locator('#configuration-request-'+card.id);await panel.waitFor({state:'visible'});const check=panel.locator('input[name="confirmDelete"]');
  const preview=async()=>{const [response]=await Promise.all([page.waitForResponse(response=>response.url()===origin+path(card,'preview')&&response.request().method()==='POST'),panel.getByRole('button',{name:'Refresh proposed changes',exact:true}).click()]);assert.equal(response.status(),200);return response.json();};
  await panel.locator('select[name="serverId"]').selectOption(browserTarget.id);await preview();await check.check();let reviewed=await preview();assert.equal(reviewed.state,'awaiting_confirmation');
  await panel.locator('select[name="serverId"]').selectOption(auxiliary.id);await expect(check).toBeDisabled();await expect(check).not.toBeChecked();reviewed=await preview();assert.equal(reviewed.state,'collecting_input');assert.equal(reviewed.fields.find(field=>field.id==='confirmDelete')?.value,false);
  await panel.locator('select[name="serverId"]').selectOption(browserTarget.id);await preview();await expect(check).not.toBeChecked();await check.check();reviewed=await preview();assert.equal(reviewed.state,'awaiting_confirmation');assert.equal(reviewed.fields.find(field=>field.id==='confirmDelete')?.value,true);
  const confirm=panel.getByRole('button',{name:'Confirm choice and continue',exact:true}),changes=panel.locator('.configuration-diff');assert.equal(await panel.locator('input[type="password"]').count(),0);
  for(const viewport of [{width:1280,height:800},{width:900,height:650},{width:390,height:844}]){await page.setViewportSize(viewport);await changes.scrollIntoViewIfNeeded();await page.screenshot({path:resolve(directory,'mcp-delete-diff-'+viewport.width+'x'+viewport.height+'.png'),fullPage:true,animations:'disabled',caret:'hide'});await check.scrollIntoViewIfNeeded();await page.screenshot({path:resolve(directory,'mcp-delete-fields-'+viewport.width+'x'+viewport.height+'.png'),fullPage:true,animations:'disabled',caret:'hide'});}
  await confirm.click();await panel.waitFor({state:'detached'});const remaining=await api('/api/mcp/servers');assert.ok(!remaining.some(item=>item.id===browserTarget.id));assert.deepEqual(remaining.find(item=>item.id===auxiliary.id)?.headers,{'X-Retained':null});noPolicyCalls();const record=page.locator('.conversation-configuration-record').filter({hasText:'Delete a custom MCP server'}).last();await record.scrollIntoViewIfNeeded();await record.locator('summary').first().click();await page.screenshot({path:resolve(directory,'mcp-delete-saved.png'),fullPage:true,animations:'disabled',caret:'hide'});
 });noPolicyCalls();outcome='PASS';
}catch(error){outcome=error instanceof Blocked?'BLOCKED':'FAIL';process.exitCode=1;const failedPage=context?.pages()[0];if(failedPage){await failedPage.screenshot({path:resolve(directory,'failure.png'),fullPage:true,animations:'disabled',caret:'hide'});await writeFile(resolve(directory,'failure.txt'),redact(await failedPage.locator('body').innerText()));}}
finally{
 await context?.close();await browser?.close();phase='cleanup';try{if(baseline)await api('/api/settings',baseline.overrides,'PUT',200);if(project)await api('/api/projects/'+project.id,{confirmationId:project.id},'DELETE',200);if(provider)await api('/api/providers/'+provider.id,undefined,'DELETE',200);if(auxiliary)await api('/api/mcp/servers/'+auxiliary.id,undefined,'DELETE',200);if(browserTarget&&(await api('/api/mcp/servers')).some(item=>item.id===browserTarget.id))await api('/api/mcp/servers/'+browserTarget.id,undefined,'DELETE',200);if(server&&(await api('/api/mcp/servers')).some(item=>item.id===server.id))await api('/api/mcp/servers/'+server.id,undefined,'DELETE',200);}catch{outcome='FAIL';process.exitCode=1;steps.push({name:'Restore/delete exact owned fixtures',status:'FAIL'});}
 if(product&&product.exitCode===null&&product.signalCode===null){product.kill();await Promise.race([new Promise(resolve=>product.once('exit',resolve)),new Promise(resolve=>setTimeout(resolve,5000))]);}if(product&&product.exitCode===null&&product.signalCode===null){outcome='FAIL';process.exitCode=1;}if(mcpFixture)await new Promise(resolve=>{mcpFixture.close(resolve);mcpFixture.closeAllConnections();});
 await writeFile(resolve(directory,'startup.log'),logs);await writeFile(resolve(directory,'report.json'),JSON.stringify({outcome,sha,startedAt,endedAt:new Date().toISOString(),origin,mcpOrigin,config:{executor:'native',extensions:'own empty file',runner:'deliberately unavailable',memoryGraph:false,realKeys:false,realModels:false},ownedFixtures:{projectId:project?.id,sessionId:session?.id,providerId:provider?.id,mcpServerId:server?.id,auxiliaryMcpServerId:auxiliary?.id,browserTargetId:browserTarget?.id},steps,requests,mcpCalls,baselineCalls,policyNetworkCalls:mcpCalls.filter(call=>call.phase==='deletion').length,boundary:'Owned MCP fixture discovery is setup only; deletion phase sends no MCP/model/remote-OAuth/STDIO request; local OAuth/reference cleanup is journaled. No real vendor/Linux/Runner/Jiuwen evidence.',serverExit:{code:product?.exitCode,signal:product?.signalCode,pid:product?.pid}},null,2));await writeFile(resolve(directory,'report.md'),`# MCP deletion: ${outcome}\n\nCommit: ${sha??'unknown'}\n\n${steps.map(step=>'- '+step.name+': '+step.status+(step.error?' — '+step.error:'')).join('\n')}\n`);console.log(JSON.stringify({outcome,sha,report:resolve(directory,'report.md')}));
}
