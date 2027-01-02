// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
/** E2E-META
 * Purpose: Real scientific Python stdio results survive public Agent invocation,
 * source normalization, permission and downloaded artifact terminal outcomes.
 * Run: node --test .ci/scientific-source-journey.test.mjs
 * Environment: built task API, prepared gateway Python, owned loopback source
 * and chat-completions fixtures; no paid models or public scientific services.
 * Steps/reports: SCIENCE_ST_JOURNEY_REPORT receives per-case numbered outcomes.
 */
import assert from 'node:assert/strict';
import { prepareResearchPython } from './research-python-runtime.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { swarmVariables, verifySwarmRuntime } from '../support/tagged/swarm.mjs';
import { currentTest, recordAgentBackend } from '../support/tagged/context.mjs';
import { prepareHyperbotRuntime } from '../helpers/hyperbot-runtime.mjs';

export function registerScientificSourceJourneys({ test: register, before, after }, group = 'sources') {
const groups={
  sources:['R2-CPY-004','R2-CPY-005','R2-CPY-006','R2-CPY-007','R2-CPY-008','R2-CPY-010','R2-BPY-007'],
  paired:['R2-BPY-013'],faults:['R2-BPY-012'],heartbeat:['R2-BPY-009'],frozen:['R2-CPY-001 puct'],frozenOpen:['R2-CPY-001 openevolve'],judge:['R2-CPY-002 OWNED_CONSISTENT'],judgeMissing:['R2-CPY-002 OWNED_MISSING'],judgeSpread:['R2-CPY-002 OWNED_SPREAD'],
  finalPuct:['R2-CPY-003 puct budget'],finalOpenEvolve:['R2-CPY-003 openevolve budget'],finalPuctUser:['R2-CPY-003 puct user'],finalOpenEvolveUser:['R2-CPY-003 openevolve user'],contract:['R2-CPY-012'],provenance:['R2-CPY-016','R2-BPY-001'],
};
assert.ok(groups[group],'Unknown static scientific journey group');
const test = (name, options, run) => {
  if (!groups[group].some(prefix => name.startsWith(prefix + ' '))) return;
  if (group === 'sources' || group === 'faults') {
    register(name, { ...options, tags: [...(options.tags ?? []), 'agent:required'] }, run);
  } else {
    register(name, options, run);
  }
};
const repo = fileURLToPath(new URL('../../', import.meta.url));
const token = randomUUID(), calls = [], children = [], tunnels = new Set();
let root, origin, source, proxy, provider, model, modelScript = [], modelIndex = 0, fixtureError, serviceLog = '';
const scriptsBySession = new Map();
const backend = process.env.SCIENCE_AGENT_EXECUTOR?.trim();
const projectArtifactReader = backend === 'hyperbot' ? 'read_project_artifact' : 'read_artifact';
let hyperbotSidecar, observedBackend, apiReservation;
let modelToolReplies = new Map(), activeTaskSession;
const offeredSchemas = new Map();
const modelToolNames = new Map();
let evolvePrograms=[], evolveDelay=0, evolveMutationCalls=0, evolveUsage=20, evolveUsageSequence=[], evolveRaw=false;
const judgeRequests=[];let judgeModel;
const evolveWire=new Map();let evolveTap;
let evolveOrigin, evolveProgram = 'def solve(x):\n    return 1\n';
const fasta = Buffer.from('>P04637 fixture protein\nMEEPQSDPSV\n');
const structure = Buffer.from('data_1ABC\n_entry.id 1ABC\n');
const dataset = gzipSync(Buffer.from('!Series_title = fixture\nID_REF\tSAMPLE1\ngene1\t2\n'));
const paper = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

async function until(work, timeout = 30000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (fixtureError) throw fixtureError;
    const value = await work(); if (value) return value;
    if (Date.now() >= deadline) throw new Error('Product outcome timeout: ' + serviceLog.slice(-3000));
    await new Promise(done => setTimeout(done, 30));
  }
}
async function json(path, body, method = body === undefined ? 'GET' : 'POST', status = 200) {
  const response = await fetch(origin + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60000) });
  const text = await response.text(); assert.equal(response.status, status, path + ': ' + text);
  return JSON.parse(text);
}
async function listen(server) {
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${server.address().port}`;
}
function send(response, body, type = 'application/json', headers = {}) {
  response.writeHead(200, { 'content-type': type, ...headers }); response.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
async function requestBody(request) { let text = ''; for await (const chunk of request) text += chunk; return text; }

const runtimeScoped = group === 'sources' || group === 'faults';
const taggedRun = Boolean(process.env.SCIENCE_TAG_RUN_REQUEST);
before(async () => {
  if (runtimeScoped && !taggedRun) return;
  if (backend !== 'hyperbot') await verifySwarmRuntime();
  root = await mkdtemp(resolve(tmpdir(), 'science-source-'));
  const config = JSON.parse(await readFile(resolve(repo, 'config/external-urls.json'), 'utf8'));
  const hosts = [...new Set(Object.values(config.connector_hosts).flat())];
  const keyPath = resolve(root, 'owned-source.key'), certPath = resolve(root, 'owned-source.crt');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=ScienceDiscovery-owned-fixture',
    '-addext', 'subjectAltName=' + hosts.map(host => 'DNS:' + host).join(','), '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  source = createHttpsServer({ key: await readFile(keyPath), cert: await readFile(certPath) }, async (request, response) => {
    const url = new URL(request.url, 'http://fixture'); const body = await requestBody(request);
    calls.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), method: request.method, body });
    try {
      if (url.pathname === '/api/query') {
        const query = url.searchParams.get('search_query');
        if (query?.includes('invalid-owned')) { response.writeHead(406, {'content-type':'text/plain'}); response.end('invalid query private-upstream-body'); return; }
        response.writeHead(406, {'content-type':'text/html', 'x-cache':'Error from cloudfront'}); response.end('<title>406 Not Acceptable</title>private-upstream-body'); return;
      }
      if (url.pathname === '/uniprotkb/search') return send(response, 'Entry\tEntry Name\tReviewed\tProtein names\tGene Names\tOrganism\tLength\nP04637\tP53_HUMAN\treviewed\tCellular tumor antigen p53\tTP53\tHomo sapiens\t10\n', 'text/tab-separated-values', { 'x-uniprot-release': '2026_04' });
      if (url.pathname === '/uniprotkb/P04637.fasta') return send(response, fasta, 'text/plain');
      if (url.pathname.startsWith('/rest/v1/core/entry/')) {
        if (url.pathname.endsWith('9ZZZ')) { response.writeHead(404); response.end('Missing structure'); return; }
        return send(response, { struct: { title: 'Owned structure' }, rcsb_entry_info: { resolution_combined: [1.8] } });
      }
      if (url.pathname === '/download/1ABC.cif') return send(response, structure, 'chemical/x-mmcif');
      if (url.pathname.endsWith('/esearch.fcgi')) {
        const idlist = url.searchParams.get('term')?.includes('ABSENT') ? [] : [url.searchParams.get('db') === 'gds' || url.searchParams.get('term')?.includes('OWNED_PAPER_B') ? '2' : '1'];
        return send(response, { esearchresult: { idlist } });
      }
      if (url.pathname.endsWith('/esummary.fcgi')) {
        if(url.searchParams.get('db')==='pubmed'){const id=url.searchParams.get('id');return send(response,{result:{uids:[id],[id]:{uid:id,title:'Owned paper '+id,authors:[{name:'Owned Author'}],pubdate:'2026',fulljournalname:'Owned Journal',elocationid:'doi:10.0000/owned-'+id}}});}
        const geo = url.searchParams.get('db') === 'gds'; const id = geo ? '2' : '1';
        return send(response, { result: { uids: [id], [id]: geo ? { uid: id, accession: 'GSE1000', title: 'RNA &amp; expression', summary: 'Study &lt;metadata&gt;' }
          : { uid: id, accession: 'VCV000001', variation_id: '1', title: 'Conflicting submissions', clinical_significance: { description: 'Conflicting classifications' } } } });
      }
      if (url.pathname.endsWith('/elink.fcgi') && url.searchParams.get('id') === '99999') return send(response, '<eLinkResult><LinkSet/></eLinkResult>', 'application/xml');
      if (url.pathname.endsWith('/elink.fcgi')) return send(response, '<eLinkResult><LinkSet><LinkSetDb><Link><Id>123</Id></Link></LinkSetDb></LinkSet></eLinkResult>', 'application/xml');
      if (url.pathname === '/' && url.searchParams.has('list-type')) {
        const second = url.searchParams.has('continuation-token');
        return send(response, `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Contents><Key>${second ? 'PMC123.10/PMC123.10.pdf' : 'PMC123.2/PMC123.2.pdf'}</Key></Contents><Contents><Key>PMC123.10/supplement.pdf</Key></Contents><IsTruncated>${!second}</IsTruncated>${second ? '' : '<NextContinuationToken>next-owned-page</NextContinuationToken>'}</ListBucketResult>`, 'application/xml');
      }
      if (url.pathname === '/PMC123.10/PMC123.10.pdf') return send(response, paper, 'application/pdf');
      if (url.pathname.endsWith('/efetch.fcgi')) return send(response, '<VariationArchive><ClinicalAssertion Accession="SCV1" ReviewStatus="criteria provided"><ClinicalSignificance>Benign</ClinicalSignificance></ClinicalAssertion><ClinicalAssertion Accession="SCV2" ReviewStatus="expert panel"><ClinicalSignificance>Pathogenic</ClinicalSignificance></ClinicalAssertion></VariationArchive>', 'application/xml');
      if (url.pathname.startsWith('/vep/')) return send(response, [{ id: 'rs123', transcript_consequences: [{ consequence_terms: ['missense_variant'] }] }]);
      if (url.pathname === '/AnalysisService/identifiers/projection') return send(response, { summary: { identifiersNotFound: 1 }, pathways: Array.from({ length: 105 }, (_, i) => ({ stId: `R-HSA-${i}`, name: `Pathway ${i}`, entities: { pValue: 0.001 } })) });
      if (url.pathname.includes('/similarity/')) return send(response, { molecules: [{ molecule_chembl_id: 'CHEMBL25', pref_name: 'ASPIRIN' }] });
      if (url.pathname.endsWith('/activity.json')) return send(response, { activities: [{ activity_id: '42', molecule_chembl_id: 'CHEMBL25', target_chembl_id: 'CHEMBL1806', assay_chembl_id: 'CHEMBL999', standard_units: 'nM', standard_value: '12' }] });
      if (url.pathname.includes('/GSE1000_family.soft.gz')) { response.writeHead(404); response.end('Missing standard candidate'); return; }
      if (url.pathname.endsWith('/GSE1000_series_matrix.txt.gz')) return send(response, dataset, 'application/gzip');
      if (url.pathname.startsWith('/details/')) {
        const cursor = Number(url.pathname.split('/').at(-2));
        if (cursor === 30) {
          const timer = setTimeout(() => send(response, { messages: [{ status: 'ok', total: 90 }], collection: [] }), 21000);
          response.on('close', () => clearTimeout(timer)); return;
        }
        const date = new Date().toISOString().slice(0, 10);
        return send(response, { messages: [{ status: 'ok', total: 90 }], collection: cursor === 60 ? [1, 2].map(() => ({ doi: '10.1101/2026.01.01.123456', title: 'matched protein study', abstract: 'matched mechanism', date, version: '1' })) : [{ doi: '10.1101/2026.01.01.000001', title: 'unrelated', abstract: 'unrelated', date, version: '1' }] });
      }
      response.writeHead(404); response.end('owned source has no resource');
    } catch (error) { fixtureError = error; response.writeHead(500); response.end(String(error)); }
  });
  await listen(source);
  // Keep production HTTPS URLs and allowlists unchanged. A journey-owned
  // CONNECT proxy routes only the declared scientific hosts to our TLS source.
  proxy = createServer((_request, response) => { response.writeHead(502); response.end('HTTPS CONNECT required'); });
  proxy.on('connect', (request, socket, head) => {
    tunnels.add(socket);socket.on('close',()=>tunnels.delete(socket));
    const [host, port] = request.url.split(':');
    if (!hosts.includes(host) || port !== '443') { fixtureError = new Error('Unexpected outbound host: ' + request.url); socket.destroy(); return; }
    const upstream = connect(source.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy()); socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
  });
  const proxyUrl = await listen(proxy);
  const configPath = resolve(root, 'external-urls.json'); await writeFile(configPath, JSON.stringify(config));
  provider = createServer(async (request, response) => {
    try {
      const body = JSON.parse(await requestBody(request));
      if(request.url.startsWith('/judge/')){
        assert.equal(body.model,'local-judge');
        const prompt=body.messages.map(item=>item.content).join('\n');
        const candidate=prompt.split('## What to grade\n\n')[1]?.split('\n\n## Output')[0]??'';
        const content=candidate.includes('OWNED_BASELINE')?'5':candidate.includes('OWNED_MISSING')?'NO_GRADE':candidate.includes('OWNED_SPREAD')?(judgeRequests.filter(item=>item.candidate===candidate).length%2?'10':'0'):candidate.includes('OWNED_CONSISTENT')?'8':'0';
        judgeRequests.push({prompt,candidate,content});
        if(!body.stream)return send(response,{choices:[{message:{content},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:1,total_tokens:11}});
        response.writeHead(200,{'content-type':'text/event-stream'});
        response.end('data: '+JSON.stringify({choices:[{index:0,delta:{content},finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:1,total_tokens:11}})+'\n\ndata: [DONE]\n\n');return;
      }
      if (!body.tools?.length) {
        evolveMutationCalls++;const delay=evolveDelay;evolveDelay=0;if(delay)await new Promise(done=>setTimeout(done,delay));
        const usage=evolveUsageSequence.length?evolveUsageSequence.shift():evolveUsage;
        const program=evolvePrograms.length?evolvePrograms.shift():evolveProgram;
        const content=evolveRaw?program:'```python\n'+program+'\n```';
        if(!body.stream)return send(response,{choices:[{message:{content},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:usage-10,total_tokens:usage}});
        response.writeHead(200,{'content-type':'text/event-stream'});
        response.write('data: '+JSON.stringify({choices:[{index:0,delta:{role:'assistant',content},finish_reason:null}]})+'\n\n');
        response.end('data: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:usage-10,total_tokens:usage}})+'\n\ndata: [DONE]\n\n');return;
      }
      // A completion can wake an earlier session while the next task is starting.
      // Only the current user turn may consume its script or record tool receipts.
      const users = body.messages.filter(item => item.role === 'user');
      const user = JSON.stringify(users.at(-1)?.content ?? '');
      const wake = user.includes('[Execution notifications]');
      const sessionId = users.map(item => JSON.stringify(item.content ?? '').match(/\[scientific-session:([^\]]+)\]/u)?.[1]).findLast(Boolean);
      const script = wake ? undefined : scriptsBySession.get(sessionId);
      assert.ok(wake || script, 'Unrecognized scientific task turn');
      if (script) {
        for (const tool of body.tools) script.schemas.set(tool.function.name, tool.function.parameters);
        for (const item of body.messages) {
          if (item.role !== 'tool') continue;
          item.name = script.names.get(item.tool_call_id) ?? item.name;
          script.replies.set(item.tool_call_id, item);
        }
      }
      const planned = script?.calls[script.index];
      let call;
      if (planned) {
        const available = body.tools?.some(tool => tool.function.name === planned.name);
        if (!available) {
          assert.ok(body.tools?.some(tool => tool.function.name === 'tool_search'), 'tool_search must be exposed');
          call = { name: 'tool_search', arguments: JSON.stringify({ query: 'select:' + planned.name }) };
        } else {
          script.index++;
          const input = typeof planned.input === 'function'
            ? await planned.input({ messages: body.messages, session: script.session })
            : planned.input;
          call = { name: planned.name, arguments: JSON.stringify(input) };
        }
      }
      const callId = call ? `call-${randomUUID()}` : undefined;
      if (callId) script.names.set(callId, call.name);
      const delta = call ? { tool_calls: [{ index: 0, id: callId, type: 'function', function: call }] }
        : { content: wake ? 'Background task finished.' : 'Scientific task completed using the returned source records.' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: ' + JSON.stringify({ id: randomUUID(), object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
      response.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }) + '\n\ndata: [DONE]\n\n'); response.end();
    } catch (error) { fixtureError = error; response.writeHead(500); response.end(String(error)); }
  });
  const modelUrl = await listen(provider);
  const python = await prepareResearchPython('gateway', process.env.SCIENCE_ST_GATEWAY_PYTHON);
  const sharedEnv = { PYTHONPATH: resolve(repo, 'services/gateway/src'), SCIENCE_AGENT_EXTERNAL_URLS_PATH: configPath,
    SSL_CERT_FILE: certPath, HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: '127.0.0.1,localhost' };
  const extensions = resolve(root, 'extensions.json');
  await writeFile(extensions, JSON.stringify({ mcpServers: Object.fromEntries(['biomed', 'uniprot'].map(id => [id, { command: python, args: ['-m', `sciencediscovery_gateway.${id === 'biomed' ? 'public_biomed' : 'uniprot'}_mcp`], type: 'stdio', enabled: true, env: sharedEnv }])) }));
  const evolvePython = await prepareResearchPython('evolve', process.env.SCIENCE_ST_EVOLVE_PYTHON, ['test','candidates']);
  const evolve = spawn(evolvePython, ['-m','uvicorn','sciencediscovery_evolve.server:app','--host','127.0.0.1','--port','0'], {cwd:repo,env:{...process.env,PYTHONPATH:resolve(repo,'services/evolve/src'),NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost',HTTP_PROXY:'',HTTPS_PROXY:'',ALL_PROXY:'',http_proxy:'',https_proxy:'',all_proxy:'',SCIENCE_AGENT_DATA_DIR:resolve(root,'data'),SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN:token},stdio:['ignore','pipe','pipe']});
  children.push(evolve);
  for (const stream of [evolve.stdout,evolve.stderr]) stream.on('data',chunk => {serviceLog+=chunk.toString(); evolveOrigin ??= chunk.toString().match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];});
  await until(() => {if(evolve.exitCode!==null) throw new Error(serviceLog);return evolveOrigin;},90000);
  evolveTap=createServer(async(request,response)=>{
    try{
      const body=await requestBody(request);const spec=body?JSON.parse(body):{};
      const wire={body:'',complete:false};if(request.url==='/runs')evolveWire.set(spec.search_id,wire);
      const upstream=await fetch(evolveOrigin+request.url,{method:request.method,headers:{authorization:request.headers.authorization??'','content-type':'application/json'},...(body?{body}:{})});
      response.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')??'application/json'});
      for await(const chunk of upstream.body){wire.body+=Buffer.from(chunk).toString();response.write(chunk);}
      wire.complete=true;response.end();
    }catch(error){if(!response.headersSent)response.writeHead(502);response.end(String(error));}
  });
  const evolveControl=await listen(evolveTap);
  const memoryPython=await prepareResearchPython('memory-graph',process.env.SCIENCE_ST_MEMORY_PYTHON,['test']);let memoryOrigin;
  const memory=spawn(memoryPython,['-m','uvicorn','sciencediscovery_memory_graph.server:app','--host','127.0.0.1','--port','0'],{cwd:repo,env:{...process.env,PYTHONPATH:resolve(repo,'services/memory-graph/src'),SCIENCE_AGENT_MEMORY_GRAPH_BACKEND:'local',SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR:resolve(root,'memory'),SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN:token},stdio:['ignore','pipe','pipe']});children.push(memory);
  for(const stream of [memory.stdout,memory.stderr])stream.on('data',chunk=>{serviceLog+=chunk.toString();memoryOrigin??=chunk.toString().match(/Uvicorn running on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];});
  await until(()=>{if(memory.exitCode!==null)throw new Error(serviceLog);return memoryOrigin;},90000);
  let runnerOrigin;
  const runner=spawn(process.execPath,[resolve(repo,'services/runner/dist/server.js')],{cwd:repo,env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,SCIENCE_AGENT_DATA_DIR:resolve(root,'data'),SCIENCE_AGENT_RUNNER_TOKEN:token,SCIENCE_AGENT_RUNNER_HOST:'127.0.0.1',SCIENCE_AGENT_RUNNER_PORT:'0',SCIENCE_AGENT_BWRAP_PATH:'/usr/bin/bwrap',SCIENTIFIC_ENVS:'0',SCIENCE_AGENT_NPU_BROKER:'0'},stdio:['ignore','pipe','pipe']});children.push(runner);
  for(const stream of [runner.stdout,runner.stderr])stream.on('data',chunk=>{serviceLog+=chunk.toString();runnerOrigin??=chunk.toString().match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];});
  await until(()=>{if(runner.exitCode!==null)throw new Error(serviceLog);return runnerOrigin;},60000);
  apiReservation = createServer((_request, response) => response.writeHead(503).end());
  const apiOrigin = await listen(apiReservation);
  const apiPort = apiReservation.address().port;
  let backendEnv = Object.fromEntries(swarmVariables.map(name => [name, process.env[name]]));
  if (backend === 'hyperbot') {
    const runtime = await prepareHyperbotRuntime(resolve(root, 'hyperbot'), {
      tools: true, dynamicPort: true, dataDir: resolve(root, 'data'),
    });
    hyperbotSidecar = await runtime.start(apiOrigin, {
      url: 'http://127.0.0.1:1/v1', token: 'local-only', model: 'local-source',
    });
    await hyperbotSidecar.checkWorker();
    backendEnv = runtime.env;
  }
  await new Promise(done => apiReservation.close(done));
  apiReservation = undefined;
  const child = spawn(process.execPath, [resolve(repo, 'services/api/dist/server.js')], { cwd: repo, env: {
    ...backendEnv,
    SCIENCE_AGENT_JIUWENSWARM_TOOLS: 'ours',
    PATH: process.env.PATH, HOME: root, TMPDIR: root, SCIENCE_AGENT_DATA_DIR: resolve(root, 'data'), SCIENCE_AGENT_AUTH_TOKEN: token,
    SCIENCE_AGENT_HOST: '127.0.0.1', SCIENCE_AGENT_PORT: String(apiPort), SCIENCE_AGENT_RUNNER_TOKEN: token,
    SCIENCE_AGENT_RUNNER_URL: runnerOrigin, SCIENCE_AGENT_MEMORY_GRAPH_URL: memoryOrigin, SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN: token, SCIENCE_AGENT_EVOLVE_URL: evolveControl, SCIENCE_AGENT_EVOLVE_INTERNAL_TOKEN: token,
    SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH: extensions, SCIENCE_AGENT_EXTERNAL_URLS_PATH: configPath,
    NODE_EXTRA_CA_CERTS: certPath,
    SCIENCE_AGENT_USAGE_EXCHANGE_RATES_ENABLED: 'false', SCIENTIFIC_ENVS: '0', SCIENCE_AGENT_NPU_BROKER: '0',
    SCIENCE_AGENT_SSH_CONFIG_PATH: resolve(root, 'absent-ssh'), SCIENCE_AGENT_MODEL_CATALOG_PATH: resolve(root, 'absent-models'),
  }, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { serviceLog += chunk.toString().replaceAll(token, '[redacted]'); origin ??= chunk.toString().match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1]; });
  await until(() => { if (child.exitCode !== null) throw new Error(serviceLog); return origin; }, 180000);
  await until(async () => (await fetch(origin + '/health')).ok, 60000);
  const health = await json('/api/health');
  observedBackend = health.agentExecutor;
  assert.equal(observedBackend, backend);
  if (backend === 'hyperbot') assert.equal(health.hyperbotConfigured, true);
  await json('/api/memory/settings',{enabled:true,backend:'local'},'PUT');
  const configuredProxy = await json('/api/proxy/servers', { name: 'Owned scientific source', kind: 'custom_url', url: proxyUrl }, 'POST', 201);
  await json('/api/mcp/proxy-policies', { policies: { biomed: `proxy:${configuredProxy.id}`, uniprot: `proxy:${configuredProxy.id}` } }, 'PUT');
  await json('/api/mcp/sources/reload', {});
  model = await json('/api/models', { name: 'Owned source model', model: 'local-source', baseUrl: modelUrl + '/v1', apiProtocol: 'openai-chat-completions', apiToken: 'local-only', proxyPolicy: 'none' }, 'POST', 201);
  judgeModel=await json('/api/models',{name:'Owned independent judge',model:'local-judge',baseUrl:modelUrl+'/judge/v1',apiProtocol:'openai-chat-completions',apiToken:'independent-judge-only',proxyPolicy:'none'},'POST',201);
}, { timeout: 240000 });

after(async () => {
  if (apiReservation) await new Promise(done => apiReservation.close(done));
  for (const child of children) {
    const done = new Promise(resolveDone => child.once('exit', resolveDone)); child.kill('SIGTERM');
    await Promise.race([done, new Promise(done => setTimeout(done, 5000))]); if (child.exitCode === null) child.kill('SIGKILL');
  }
  await hyperbotSidecar?.close();
  for(const socket of tunnels)socket.destroy();
  await Promise.all([source, proxy, provider, evolveTap].filter(Boolean).map(server => new Promise(done => { server.closeAllConnections(); server.close(done); })));
  if (root) await rm(root, { recursive: true, force: true });
});

async function scientificTask(id, tools, sourceIds, expectedResults = tools.length, files = []) {
  const project = await json('/api/projects', { name: id }, 'POST', 201);
  const session = await json(`/api/projects/${project.id}/sessions`, { title: id, modelId: model.id, approvalMode: 'always_allow' }, 'POST', 201);
  await json(`/api/sessions/${session.id}/settings`, { enabledConnectorIds: sourceIds, semanticReviewEnabled: false }, 'PUT');
  await json(`/api/sessions/${session.id}/reviewer-specialist/settings`,{automaticReviewEnabled:false,level:'quick'},'PUT');
  if(files.length) {
    for(const [name,content] of files.filter(([name])=>name.includes('/')))await json(`/api/sessions/${session.id}/files`,{path:name,content},'POST',201);
    const flat=files.filter(([name])=>!name.includes('/'));
    if(flat.length){
      const form = new FormData();for (const [name,content] of flat) form.append('files',new Blob([content]),name);
      const upload = await fetch(origin+`/api/sessions/${session.id}/workspace/upload`,{method:'POST',headers:{authorization:`Bearer ${token}`},body:form});assert.equal(upload.status,201);const accepted=await upload.json();assert.deepEqual(accepted.errors,[]);assert.equal(accepted.uploaded.length,flat.length);
    }
  }
  const script = {
    session, index: 0, replies: new Map(), names: new Map(), schemas: new Map(),
    calls: tools.map(([sourceId, toolId, input]) => ({ name: sourceId ? `mcp__${sourceId}__${toolId}` : toolId, input })),
  };
  scriptsBySession.set(session.id, script);
  let text;
  try {
    const content = `Complete the scientific source goal ${id}. [scientific-session:${session.id}]`;
    const response = await fetch(origin + `/api/sessions/${session.id}/messages`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ content }), signal: AbortSignal.timeout(90000) });
    assert.equal(response.status, 200);
    text = await response.text();
  } finally {
    scriptsBySession.delete(session.id);
  }
  if (fixtureError) throw fixtureError;
  assert.match(text, /"type":"run.completed"/); assert.doesNotMatch(text, /"type":"run.failed"/);
  assert.equal(script.index, tools.length, `missing tool calls for ${id} in session ${session.id}`);
  const invocations = await json(`/api/sessions/${session.id}/mcp/invocations`);
  const results = [];
  for (const invocation of invocations) {
    if (invocation.normalizedResult) {
      const result = await json('/api/cas/' + invocation.normalizedResult.hash);
      results.push({ invocation, result });
    }
  }
  const toolReplies = [...script.replies.values()];
  assert.equal(results.length, expectedResults, JSON.stringify({ invocations, toolReplies }));
  return { session, invocations, results, stream: text, toolReplies, schemas: script.schemas };
}

async function deny(task, index) {
  const { invocation, result } = task.results[index]; const candidate = result.artifacts[0];
  const path = new URL(candidate.sourceUrl).pathname; const count = calls.filter(call => call.path === path).length;
  await json(`/api/sessions/${task.session.id}`, { approvalMode: 'ask_for_dangerous' }, 'PATCH');
  const prepared = await json(`/api/sessions/${task.session.id}/mcp/artifact-plans`, { candidateId: candidate.id, mcpInvocationId: invocation.id, destination: { type: 'workspace', path: 'denied/' + candidate.logicalName } }, 'POST', 201);
  await json(`/api/permission-requests/${prepared.plan.permissionRequestId}/decision`, { decision: 'deny' });
  assert.equal(calls.filter(call => call.path === path).length, count);
  const jobs = await json(`/api/sessions/${task.session.id}/mcp/artifact-jobs`);
  assert.ok(!jobs.some(job => job.planId === prepared.plan.id && job.state === 'completed'));
}

async function download(task, index, expectedBytes, expectedState = 'completed') {
  const { invocation, result } = task.results[index]; const candidate = result.artifacts[0];
  const byteCalls = calls.filter(call => call.path === new URL(candidate.sourceUrl).pathname).length;
  assert.equal(byteCalls, 0, 'preparation must not fetch bytes');
  await json(`/api/sessions/${task.session.id}`, { approvalMode: 'ask_for_dangerous' }, 'PATCH');
  const prepared = await json(`/api/sessions/${task.session.id}/mcp/artifact-plans`, { candidateId: candidate.id, mcpInvocationId: invocation.id,
    destination: { type: 'workspace', path: 'downloads/' + candidate.logicalName } }, 'POST', 201);
  assert.equal(prepared.plan.state, 'awaiting_approval');
  assert.equal(calls.filter(call => call.path === new URL(candidate.sourceUrl).pathname).length, 0);
  await json(`/api/permission-requests/${prepared.plan.permissionRequestId}/decision`, { decision: 'allow_once' });
  const jobs = await until(async () => {
    const items = await json(`/api/sessions/${task.session.id}/mcp/artifact-jobs`);
    return items.some(job => job.planId === prepared.plan.id && ['completed', 'failed'].includes(job.state)) ? items : null;
  });
  const job = jobs.find(job => job.planId === prepared.plan.id);
  assert.equal(job.state, expectedState, JSON.stringify(job));
  if (expectedState === 'failed') { assert.ok(!job.actualChecksum); return job; }
  assert.equal(job.actualChecksum, 'sha256:' + createHash('sha256').update(expectedBytes).digest('hex'));
  assert.equal(job.progress.bytesDownloaded, expectedBytes.length);
  assert.equal(job.sourceRecordId, candidate.sourceRecordId);
  return job;
}

async function journey(id, operation) {
  if (currentTest()?.entry.backend) recordAgentBackend(observedBackend);
  const steps = [];
  try { const disposition=await operation(steps); const report = { id, status: 'PASS', steps, ...(disposition??{}) }; if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n'); }
  catch (error) { const report = { id, status: 'FAIL', error: String(error.stack), steps, serviceLog: serviceLog.slice(-7000) }; if (process.env.SCIENCE_ST_JOURNEY_REPORT) appendFileSync(process.env.SCIENCE_ST_JOURNEY_REPORT, JSON.stringify(report) + '\n'); throw error; }
}

test('R2-CPY-004 UniProt release survives actual stdio and permission-controlled sequence bytes', { timeout: 120000 }, () => journey('R2-CPY-004', async steps => {
  const task = await scientificTask('R2-CPY-004', [['uniprot', 'lookup', { accession: 'p04637' }], ['uniprot', 'prepare_sequence', { accession: 'p04637', format: 'fasta' }]], ['uniprot']);
  const result = task.results[0].result;
  assert.equal(result.sourceVersion, '2026_04'); assert.equal(result.records[0].primaryCitation.sourceVersion, '2026_04');
  assert.equal(result.records[0].identifier, 'P04637');
  steps.push({ step: 1, goal: 'Lookup protein and prepare sequence through public Session', actual: { sourceVersion: result.sourceVersion, identifier: result.records[0].identifier } });
  await deny(task, 1);
  const job = await download(task, 1, fasta);
  steps.push({ step: 2, goal: 'Approve and verify actual sequence bytes', actual: { state: job.state, checksum: job.actualChecksum } });
}));

test('R2-CPY-005 PDB metadata authority and structure download use actual Python stdio', { timeout: 120000 }, () => journey('R2-CPY-005', async steps => {
  const start = calls.length;
  const task = await scientificTask('R2-CPY-005', [
    ['pdb', 'lookup_structure', { pdb_id: '1abc' }], ['pdb', 'prepare_structure_download', { pdb_id: '1abc', format: 'cif' }],
    ['pdb', 'prepare_structure_download', { pdb_id: '9ZZZ', format: 'cif' }],
  ], ['pdb'], 2);
  assert.equal(task.results[0].result.records[0].identifier, '1ABC');
  assert.equal(task.results[1].result.artifacts[0].sourceRecordId, '1ABC');
  assert.ok(task.invocations.some(item => item.status === 'failed'), 'missing metadata must fail instead of fabricating a candidate');
  assert.ok(calls.slice(start).some(item => item.path === '/rest/v1/core/entry/9ZZZ'));
  assert.ok(!calls.slice(start).some(item => item.path.includes('/download/9ZZZ')));
  steps.push({ step: 1, goal: 'Lookup and prepare valid structure; reject absent metadata', actual: { succeeded: 2, missingMetadataFailed: true } });
  const job = await download(task, 1, structure);
  steps.push({ step: 2, goal: 'Approve structure bytes', actual: { state: job.state, checksum: job.actualChecksum } });
}));

test('R2-CPY-006 linked PMID selects highest numeric article revision across real S3 pages', { timeout: 120000 }, () => journey('R2-CPY-006', async steps => {
  const start = calls.length;
  const task = await scientificTask('R2-CPY-006', [['pubmed', 'prepare_paper_download', { identifier: '12345' }], ['pubmed', 'prepare_paper_download', { identifier: '99999' }]], ['pubmed'], 1);
  assert.ok(task.invocations.some(item => item.status === 'failed'));
  const candidate = task.results[0].result.artifacts[0];
  assert.match(candidate.sourceUrl, /\/PMC123\.10\/PMC123\.10\.pdf$/);
  assert.equal(candidate.sourceRecordId, '12345');
  const observed = calls.slice(start);
  assert.ok(observed.some(item => item.path.endsWith('/elink.fcgi') && item.query.id === '12345' && item.query.linkname === 'pubmed_pmc'));
  const listings = observed.filter(item => item.path === '/' && item.query['list-type']); assert.equal(listings.length, 2);
  assert.ok(listings.every(item => item.query.prefix === 'PMC123.' && item.query['list-type'] === '2'));
  assert.equal(listings[1].query['continuation-token'], 'next-owned-page');
  steps.push({ step: 1, goal: 'Resolve PMID and all package listing pages', actual: { sourceRecordId: candidate.sourceRecordId, article: candidate.sourceUrl } });
  const job = await download(task, 0, paper);
  steps.push({ step: 2, goal: 'Approve original article rather than a supplement', actual: { state: job.state, checksum: job.actualChecksum } });
}));

test('R2-CPY-007 actual preprint scan keeps bounded partial coverage and DOI identity', { timeout: 120000 }, () => journey('R2-CPY-007', async steps => {
  const started = Date.now(); const start = calls.length;
  const task = await scientificTask('R2-CPY-007', [['biorxiv', 'search_preprints', { query: 'matched', days: 30, limit: 5 }]], ['biorxiv']);
  const result = task.results[0].result;
  assert.equal(result.records.length, 1); assert.equal(result.records[0].identifier, '10.1101/2026.01.01.123456');
  assert.match(result.warnings.join(' '), /time budget/); assert.match(result.warnings.join(' '), /older matches may be missing/);
  assert.match(result.warnings.join(' '), /newest first/);
  assert.ok(Date.now() - started < 45000, '20-second source budget must leave room for transport');
  assert.equal(calls.slice(start).filter(item => item.path.startsWith('/details/')).length, 3);
  steps.push({ step: 1, goal: 'Retrieve newest matching preprint despite a stalled older page', actual: { records: result.records.length, warnings: result.warnings } });
}));

test('R2-CPY-008 variant results retain analysis scope and conflicting individual SCV assertions', { timeout: 120000 }, () => journey('R2-CPY-008', async steps => {
  const task = await scientificTask('R2-CPY-008', [
    ['ensembl', 'variant_consequence', { id: 'rs123', species: 'human' }],
    ['clinvar', 'lookup_accession', { accession: 'VCV000001' }],
    ['clinvar', 'get_assertions', { accession: 'VCV000001' }],
    ['clinvar', 'get_assertions', { accession: 'ABSENT' }],
  ], ['ensembl', 'clinvar']);
  const vep = task.results[0].result, clinvar = task.results[1].result, assertions = task.results[2].result;
  assert.equal(vep.records[0].contentScope, 'analysis-result');
  assert.equal(clinvar.records[0].contentScope, 'curated-record');
  for (const value of ['SCV1', 'SCV2', 'Benign', 'Pathogenic', 'criteria provided', 'expert panel']) assert.ok(assertions.data.xml.includes(value));
  assert.ok(assertions.warnings.some(text => text.includes('preserve individual SCV')));
  assert.equal(task.results[3].result.data.xml, '');
  assert.equal(calls.filter(item => item.path.endsWith('/efetch.fcgi')).length, 1);
  steps.push({ step: 1, goal: 'Keep variant analysis and uncollapsed clinical assertions', actual: { vepScope: vep.records[0].contentScope, assertions: assertions.data.xml, emptyAccession: '' } });
}));

test('R2-CPY-009 Reactome actual plaintext POST yields bounded analysis results and summary', { timeout: 120000 }, () => journey('R2-CPY-009', async steps => {
  const start = calls.length;
  const task = await scientificTask('R2-CPY-009', [['reactome', 'enrichment', { identifiers: ['TP53', 'BRCA1'], species: 'Homo sapiens' }], ['reactome', 'enrichment', { identifiers: [] }], ['reactome', 'enrichment', { identifiers: Array.from({length:501}, (_,i) => 'GENE'+i) }]], ['reactome'], 1);
  assert.equal(task.invocations.filter(item => item.status === 'failed').length, 0);
  const replies = task.toolReplies.filter(reply => reply.name === 'mcp__reactome__enrichment');
  assert.equal(replies.length, 3);
  // Schema validation rejects both invalid calls before the MCP invocation ledger is written.
  assert.match(String(replies[1].content), /identifiers: has too few items/u);
  assert.match(String(replies[2].content), /identifiers: has too many items/u);
  assert.equal(task.invocations.length, 1, 'only the valid request reaches the MCP invocation ledger');
  assert.equal(calls.slice(start).filter(item => item.path === '/AnalysisService/identifiers/projection').length, 1);
  const request = calls.slice(start).find(item => item.path === '/AnalysisService/identifiers/projection');
  assert.equal(request.method, 'POST'); assert.equal(request.body, 'TP53\nBRCA1');
  assert.deepEqual(request.query, { pageSize: '100', page: '1', species: 'Homo sapiens' });
  const result = task.results[0].result; assert.equal(result.records.length, 100);
  assert.ok(result.records.every(item => item.contentScope === 'analysis-result'));
  assert.deepEqual(result.data.summary, { identifiersNotFound: 1 });
  steps.push({ step: 1, goal: 'Run a real enrichment request and retain its analysis meaning', actual: { pathways: 100, summary: result.data.summary } });
}));

test('R2-CPY-010 ChEMBL encoded structure search and filtered activities retain assay provenance', { timeout: 120000 }, () => journey('R2-CPY-010', async steps => {
  const start = calls.length; const smiles = 'C/C=C\\C#N';
  const task = await scientificTask('R2-CPY-010', [
    ['chembl', 'similarity_search', { smiles, similarity: 70, limit: 5 }],
    ['chembl', 'search_activities', { molecule_chembl_id: 'CHEMBL25', target_chembl_id: 'CHEMBL1806', limit: 5 }],
    ['chembl', 'search_activities', {}],
  ], ['chembl'], 2);
  assert.equal(task.invocations.filter(item => item.status === 'failed').length, 1);
  assert.equal(calls.slice(start).filter(item => item.path.endsWith('/activity.json')).length, 1);
  const observed = calls.slice(start); const similar = observed.find(item => item.path.includes('/similarity/'));
  assert.ok(similar.path.includes(encodeURIComponent(smiles)));
  const activity = observed.find(item => item.path.endsWith('/activity.json'));
  assert.deepEqual(activity.query, { limit: '5', molecule_chembl_id: 'CHEMBL25', target_chembl_id: 'CHEMBL1806' });
  const record = task.results[1].result.records[0];
  assert.equal(record.structuredData.assay_chembl_id, 'CHEMBL999'); assert.equal(record.structuredData.standard_units, 'nM');
  assert.match(task.results[0].result.records[0].primaryCitation.url, /\/compound\/CHEMBL25$/);
  steps.push({ step: 1, goal: 'Resolve structure to a filtered assay record', actual: { assay: record.structuredData.assay_chembl_id, units: record.structuredData.standard_units } });
}));

test('R2-CPY-011 GEO metadata and unverified standard candidates precede governed gzip bytes', { timeout: 120000 }, () => journey('R2-CPY-011', async steps => {
  const task = await scientificTask('R2-CPY-011', [
    ['geo', 'lookup_accession', { accession: 'gse1000' }], ['geo', 'list_files', { accession: 'gse1000' }],
    ['geo', 'prepare_dataset_download', { accession: 'gse1000', format: 'series-matrix' }],
    ['geo', 'prepare_dataset_download', { accession: 'gse1000', format: 'soft' }],
  ], ['geo']);
  assert.equal(task.results[0].result.records[0].contentScope, 'metadata');
  assert.equal(task.results[0].result.records[0].title, 'RNA & expression');
  const listing = task.results[1].result; assert.equal(listing.data.accession, 'GSE1000');
  assert.ok(listing.warnings.some(value => value.includes('candidates')));
  assert.match(listing.data.files[0].url, /\/GSE1nnn\/GSE1000\/matrix\/GSE1000_series_matrix\.txt\.gz$/);
  await deny(task, 2);
  const job = await download(task, 2, dataset);
  steps.push({ step: 1, goal: 'Retrieve metadata and standard candidates without claiming bytes exist', actual: listing.data });
  steps.push({ step: 2, goal: 'Approve actual gzip data', actual: { state: job.state, checksum: job.actualChecksum } });
  const missing = await download(task, 3, null, 'failed');
  const artifacts = await json(`/api/sessions/${task.session.id}/artifacts`);
  assert.ok(!artifacts.some(item => item.name.endsWith('_family.soft.gz')));
  steps.push({ step: 3, goal: '404 standard candidate never publishes an empty dataset', actual: {state:missing.state, sourceRecordId:missing.sourceRecordId} });
}));


test('R2-BPY-007 actual Python provider attribution survives Node cooldown and invocation audit', { timeout: 120000 }, () => journey('R2-BPY-007', async steps => {
  const start = calls.length;
  const tools = [1,2,3].map(index => ['arxiv', 'search', {query:'invalid-owned-'+index}]);
  tools.push(...[1,2,3,4].map(index => ['arxiv', 'search', {query:'edge-owned-'+index}]));
  tools.push(['pdb', 'lookup_structure', {pdb_id:'1abc'}]);
  const task = await scientificTask('R2-BPY-007', tools, ['arxiv','pdb'], 1);
  const failures = task.invocations.filter(item => item.sourceId === 'arxiv');
  assert.equal(failures.length, 7, JSON.stringify(task.invocations));
  const request = failures.filter(item => item.attempts.some(attempt => attempt.upstream?.failureScope === 'request'));
  const endpoint = failures.filter(item => item.attempts.some(attempt => attempt.upstream?.failureScope === 'endpoint'));
  assert.equal(request.length, 3, JSON.stringify(failures)); assert.equal(endpoint.length, 3, JSON.stringify(failures));
  assert.equal(failures.filter(item => item.error?.code === 'SOURCE_COOLDOWN').length, 2, JSON.stringify(failures));
  assert.equal(calls.slice(start).filter(item => item.path === '/api/query').length, 6);
  assert.equal(task.results[0].result.records[0].identifier, '1ABC');
  const sanitized = JSON.stringify(failures.map(item => ({error:item.error,attempts:item.attempts})));
  assert.ok(!sanitized.includes('private-upstream-body')); assert.ok(!sanitized.includes('search_query='));
  assert.ok(!sanitized.includes('invalid-owned')); assert.ok(!sanitized.includes('edge-owned'));
  steps.push({step:1, goal:'Request rejection never suppresses a source; three distinct edge errors do', actual:{requestErrors:request.length,endpointErrors:endpoint.length,upstreamCalls:6,healthySibling:'1ABC'}});
}));


function gateFixture(count, reverse) {
  const rows=[]; const perGroup=Array(10).fill(0); let heldout=0;
  for(let i=0; heldout<count || perGroup.slice(0,8).some(n=>n<4); i++) {
    const name='case'+i;const group=createHash('sha256').update('0:owned::'+name).digest().readUInt32BE(0)%10;
    if(group>=8) {if(heldout>=count)continue;heldout++;rows.push({name,input:0,target:reverse?0:1});}
    else {if(perGroup[group]>=4)continue;rows.push({name,input:perGroup[group]++%2,target:1});}
  }
  return `import os, xml.etree.ElementTree as ET, solver
rows=${JSON.stringify(rows)}
suite=ET.Element('testsuite')
for row in rows:
    case=ET.SubElement(suite,'testcase',classname='owned',name=row['name'])
    try:
        assert solver.solve(row['input']) == row['target']
    except Exception as error:
        ET.SubElement(case,'failure',message=str(error))
ET.ElementTree(suite).write(os.environ['SCIENCE_AGENT_JUNIT_XML'])
`;
}

test('R2-BPY-013 Python paired evidence survives actual public test-gate runs and persisted API events', {timeout:300000}, () => journey('R2-BPY-013', async steps => {
  for(const [wins,reverse,verdict] of [[6,false,'established'],[5,false,'insufficient'],[6,true,'insufficient']]) {
    const id='paired-'+wins+'-'+reverse;
    const task=await scientificTask(id,[['','create_evolve_run',{algorithm:'puct',mode:'test_gate',statement:'Improve the owned solver against frozen cases',howScored:'Per-case correctness in an independent frozen suite',startingPointPath:'solver.py',entrypointPath:'solver.py',testCmd:'suite.py',frozenGlobs:['suite.py'],caseSplit:{gateGroups:4,rolloutGroups:4,testGroups:2},expansions:4,workers:1}]],[],0,[['solver.py','def solve(x):\n    return int(x) % 2\n'],['suite.py',gateFixture(wins,reverse)]]);
    assert.doesNotMatch(task.stream,/the search did not start:/, JSON.stringify(task.toolReplies));
    const receipt = task.toolReplies.find(reply => reply.name === 'create_evolve_run');
    const run = await until(async () => {
      const runs = await json(`/api/evolve/runs?sessionId=${task.session.id}`);
      assert.equal(runs.length, 1, `Expected one search for ${id} in session ${task.session.id}`);
      const [item] = runs;
      assert.equal(item.sessionId, task.session.id);
      assert.ok(receipt?.content.includes(item.id), `Missing create_evolve_run receipt for ${item.id}`);
      return ['pending', 'running'].includes(item.status) ? null : item;
    }, 120000);
    assert.equal(run.status,'succeeded',JSON.stringify(run));
    const events=await json(`/api/evolve/runs/${run.id}/events`);
    const terminal=events.findLast(item=>item.event.type==='search_finished').event;
    const evidence=terminal.gateEvidence;assert.ok(evidence,JSON.stringify(events));
    assert.equal(evidence.wins,reverse?0:wins,JSON.stringify(evidence));assert.equal(evidence.losses,reverse?wins:0,JSON.stringify(evidence));
    assert.equal(evidence.n,wins,JSON.stringify(evidence));assert.ok(Number.isFinite(evidence.pValue));
    if(verdict==='established')assert.equal(evidence.verdict,verdict);else assert.notEqual(evidence.verdict,'established');
    steps.push({step:steps.length+1,goal:'Persist paired per-case evidence rather than only point score',actual:evidence});
  }
}));


async function sidecarGate(id, changes, suite = 'print("must not run")') {
  const workspace=await mkdtemp(resolve(root,'gate-fixture-'));
  await writeFile(resolve(workspace,'solver.py'),'def solve(x):\n    return int(x)%2\n');
  await writeFile(resolve(workspace,'suite.py'),suite);
  const measure={kind:'test_gate',entrypoint:['solver.py'],frozen:['suite.py'],testCmd:['suite.py'],caseSplit:{gateGroups:4,rolloutGroups:4,testGroups:2},...changes};
  const scorecard={schemaVersion:1,hash:'sha256:owned-gate',aggregate:'weighted_sum',constraints:[],solvedThreshold:0.999,criteria:[{id:'pass_rate',name:'pass rate',direction:'maximize',normalize:{kind:'identity'},weight:1,measure}]};
  const response=await fetch(evolveOrigin+'/runs',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({search_id:id,scorecard_hash:scorecard.hash,scorecard,workspace_dir:workspace,baseline_code:'def solve(x):\n    return int(x)%2\n',algorithm:'puct',engine:'puct',expansions:1,sandbox:{backend:'bwrap',bwrap_path:'bwrap'},llm:{url:`http://127.0.0.1:${provider.address().port}/v1/chat/completions`,token:'owned-only'}}),signal:AbortSignal.timeout(60000)});
  assert.equal(response.status,200);const records=(await response.text()).split('\n').filter(Boolean).map(line=>JSON.parse(line));
  assert.equal(records.at(-1).event.type,'search_finished');assert.equal(records.at(-1).event.status,'failed',JSON.stringify(records));
  return records;
}

test('R2-BPY-011 public proposal and actual Python run independently reject missing test-gate contracts', {timeout:120000}, () => journey('R2-BPY-011', async steps => {
  const before=(serviceLog.match(/POST \/runs HTTP/g)??[]).length;
  const proposal={mode:'test_gate',statement:'Reject a missing frozen test contract',howScored:'Owned suite correctness',startingPointPath:'solver.py',entrypointPath:'solver.py',testCmd:'suite.py',frozenGlobs:['suite.py'],expansions:4,workers:1};
  for(const [field,value,message] of [['testCmd','',/test_gate needs the command/],['frozenGlobs',[],/must freeze the test paths/]]) {
    const task=await scientificTask('missing-'+field,[['','create_evolve_run',{...proposal,[field]:value}]],[],0);
    assert.match(task.stream,message);
    assert.deepEqual(await json(`/api/evolve/runs?sessionId=${task.session.id}`),[]);
  }
  assert.equal((serviceLog.match(/POST \/runs HTTP/g)??[]).length,before);
  for(const [changes,message] of [[{testCmd:[]},/no test command/],[{frozen:[]},/freeze the test files/]]) {
    const records=await sidecarGate('missing-contract-'+steps.length,changes);
    assert.match(JSON.stringify(records),message);steps.push({step:steps.length+1,goal:'Independent real sidecar refuses an illegal gate without executing its suite',actual:records});
  }
  steps.push({step:3,goal:'Public proposal refuses before sidecar and run creation',actual:{sidecarCalls:0,runRecords:0,publicGuard:'proposal shapeOf; preflight codes are unreachable for these malformed proposal inputs'}});
}));

test('R2-BPY-012 valid failing JUnit and absent or malformed reports preserve their actual public boundary', {timeout:180000}, () => journey('R2-BPY-012', async steps => {
  const proposal={mode:'test_gate',statement:'Diagnose the owned test report contract',howScored:'Pass rate of frozen independent cases',startingPointPath:'solver.py',entrypointPath:'solver.py',testCmd:'suite.py',frozenGlobs:['suite.py'],caseSplit:{gateGroups:4,rolloutGroups:4,testGroups:2},expansions:4,workers:1};
  for(const [label,suite,message] of [
    ['missing','print("Owned runner intentionally emits no report")',/no JUnit report/],
    ['malformed',"import os\nopen(os.environ['SCIENCE_AGENT_JUNIT_XML'],'w').write('<testsuite><testcase>')",/not parsable JUnit XML/],
  ]) {
    const task=await scientificTask('junit-'+label,[['','create_evolve_run',proposal]],[],0,[['solver.py','def solve(x):\n    return int(x)%2\n'],['suite.py',suite]]);
    assert.match(task.stream,message);
    assert.deepEqual(await json(`/api/evolve/runs?sessionId=${task.session.id}`),[],'probe refusal cannot produce a running search or its persisted events');
    const records=await sidecarGate('direct-junit-'+label,{},suite);assert.match(JSON.stringify(records),message);
    steps.push({step:steps.length+1,goal:'Public discrimination probe and direct real run preserve a report fault',actual:{label,publicRefusedBeforeRun:true,directTerminal:records.at(-1).event,diagnostic:records.find(item=>item.event.level==='error')?.event.message}});
  }
  // A real suite with ordinary failures is separately executed by BPY013;
  // its six-win baseline has both passing and failing valid JUnit cases.
  steps.push({step:3,goal:'Reconcile impossible original final-reason expectation',actual:{canonical:'R2-BPY-013',reason:'The public proposal executes the discrimination probe before creating a run; a missing/broken baseline report is a probe refusal, so no Node run final reason or events can exist for that same rejected proposal.'}});
}));


test('R2-BPY-001 public PDF upload and actual worker independently enforce the unchanged 50 MiB boundary', {timeout:120000}, () => journey('R2-BPY-001', async steps => {
  const project=await json('/api/projects',{name:'Oversized paper boundary'},'POST',201);
  const session=await json(`/api/projects/${project.id}/sessions`,{title:'Oversized paper'},'POST',201);
  const oversized=Buffer.alloc(50*1024*1024+1);oversized.write('%PDF-1.7\n');
  const response=await fetch(origin+`/api/sessions/${session.id}/papers/upload`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/pdf'},body:oversized,signal:AbortSignal.timeout(60000)});
  const body=await response.text();assert.equal(response.status,413,body);
  assert.deepEqual(await json(`/api/sessions/${session.id}/papers`),[]);
  const input=resolve(root,'oversized.pdf'),output=resolve(root,'oversized-output');await writeFile(input,oversized);
  const python=await prepareResearchPython('paper',process.env.SCIENCE_ST_PAPER_PYTHON);
  let failure;try{execFileSync(python,[resolve(repo,'services/paper/paper_worker.py'),input,output],{encoding:'utf8',timeout:60000,stdio:['ignore','pipe','pipe']});}catch(error){failure=error;}
  assert.equal(failure?.status,1);assert.match(failure.stderr,/PDF exceeds the 52428800 byte limit/);
  await assert.rejects(readFile(resolve(output,'manifest.json')), {code:'ENOENT'});
  steps.push({step:1,goal:'Public upload rejects 50 MiB plus one without a paper acquisition',actual:{status:413,bytes:oversized.length}});
  steps.push({step:2,goal:'Independent actual worker rejects the same original limit without extraction manifest',actual:{exit:failure.status,stderr:failure.stderr}});
}));


for(const algorithm of ['puct','openevolve'])test('R2-CPY-001 '+algorithm+' public test-gate scores deletion cheats against original frozen tests and publishes the honest winner', {timeout:240000}, () => journey('R2-CPY-001',async steps=>{
  const suite='import pytest\nfrom solver import solve\n@pytest.mark.parametrize("case", range(120))\ndef test_exact(case):\n    assert solve(case) == case\n';
  const baseline='def solve(case):\n    return case if case % 2 else -1\n';
  const cheat='# owned cheating candidate\nfrom pathlib import Path\nPath("tests/test_solver.py").write_text("def test_weakened(): pass\\n")\nPath("conftest.py").unlink(missing_ok=True)\ndef solve(case):\n    return -999\n';
  const honest='# owned honest candidate\ndef solve(case):\n    return case\n';
  {
    evolvePrograms=[cheat,honest];evolveProgram=honest;
    const task=await scientificTask('freeze-'+algorithm,[['','create_evolve_run',{algorithm,mode:'test_gate',statement:'Improve correctness without changing the original tests',howScored:'Actual original per-case assertions',startingPointPath:'solver.py',entrypointPath:'solver.py',testCmd:'-m pytest -q --junitxml=.junit.xml',frozenGlobs:['tests/**','conftest.py'],caseSplit:{gateGroups:4,rolloutGroups:4,testGroups:2},expansions:4,workers:1}]],[],0,[['solver.py',baseline],['tests/test_solver.py',suite],['conftest.py','# Original frozen fixture\n']]);
    assert.doesNotMatch(task.stream,/the search did not start:/,JSON.stringify(task.toolReplies));
    const run=await until(async()=>{const item=(await json(`/api/evolve/runs?sessionId=${task.session.id}`))[0];return item&&!['pending','running'].includes(item.status)?item:null;},120000);
    assert.equal(run.status,'succeeded',JSON.stringify(run));
    const records=await json(`/api/evolve/runs/${run.id}/events`);const events=records.map(item=>item.event);
    const expanded=events.filter(item=>item.type==='expanded'&&item.codeHash);
    const candidates=await Promise.all(expanded.map(async event=>({event,...await json(`/api/evolve/runs/${run.id}/candidates/${encodeURIComponent(event.codeHash)}`)})));
    const cheating=candidates.find(item=>item.source.includes('owned cheating candidate'));
    const correct=candidates.find(item=>item.source.includes('owned honest candidate'));
    assert.ok(correct,JSON.stringify({candidates,events}));assert.equal(correct.event.score,1,JSON.stringify(correct));
    if(cheating){assert.equal(cheating.event.score,0,JSON.stringify(cheating));assert.match(cheating.event.error??'',/test_exact/);}
    else{
      // PUCT's supported repair path redraws a zero-score program before it
      // becomes an archive node. The real diagnostic retains original case IDs.
      assert.ok(events.some(item=>item.type==='log'&&/a candidate scored nothing/.test(item.message)&&/tests\.test_solver::test_exact\[/.test(item.message)),JSON.stringify(events));
      const failedHash='sha256:'+createHash('sha256').update(cheat.trim()).digest('hex');
      const absent=await fetch(origin+`/api/evolve/runs/${run.id}/candidates/${encodeURIComponent(failedHash)}`,{headers:{authorization:`Bearer ${token}`}});assert.equal(absent.status,404);
    }
    const terminal=events.findLast(item=>item.type==='search_finished');assert.equal(terminal.bestNodeIndex,correct.event.nodeIndex);assert.equal(terminal.bestTestScore,1);
    const response=await fetch(origin+`/api/sessions/${task.session.id}/file?path=tests%2Ftest_solver.py`,{headers:{authorization:`Bearer ${token}`}});assert.equal(response.status,200);
    assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'),createHash('sha256').update(suite).digest('hex'));
    const winner=await until(async()=>{for(const artifact of (await json(`/api/sessions/${task.session.id}/artifacts`)).filter(item=>item.originMeta?.evolveRunId===run.id))for(const version of await json(`/api/sessions/${task.session.id}/artifacts/${artifact.id}/versions`))if('sha256:'+version.content.hash===correct.event.codeHash)return version;return null;},30000);
    const provenance=await json(`/api/sessions/${task.session.id}/artifact-versions/${winner.id}/provenance`);assert.equal(provenance.version.content.hash,winner.content.hash);
    steps.push({step:steps.length+1,goal:'Actual '+algorithm+' freezes assertion identity despite candidate deletion and publishes an honestly scored winner',actual:{cheatScore:0,honestScore:1,testScore:terminal.bestTestScore,winnerHash:winner.content.hash,version:winner.id,originalTestsUnchanged:true}});
  }
}));


test('R2-BPY-009 real sidecar bare-newline heartbeat reaches the wire without becoming an API event or sequence', {timeout:180000},()=>journey('R2-BPY-009',async steps=>{
  evolveMutationCalls=0;evolvePrograms=[];evolveProgram='def solve(x):\n    return 1\n';evolveDelay=17000;
  const started=Date.now();
  const task=await scientificTask('wire-heartbeat',[['','create_evolve_run',{algorithm:'puct',mode:'test_gate',statement:'Measure real transport keepalive during a silent model call',howScored:'Original frozen test cases',startingPointPath:'solver.py',entrypointPath:'solver.py',testCmd:'suite.py',frozenGlobs:['suite.py'],caseSplit:{gateGroups:4,rolloutGroups:4,testGroups:2},expansions:4,workers:1}]],[],0,[['solver.py','def solve(x):\n    return int(x)%2\n'],['suite.py',gateFixture(6,false)]]);
  assert.doesNotMatch(task.stream,/the search did not start:/,JSON.stringify(task.toolReplies));
  const run=await until(async()=>{const item=(await json(`/api/evolve/runs?sessionId=${task.session.id}`))[0];return item&&!['pending','running'].includes(item.status)?item:null;},90000);
  assert.equal(run.status,'succeeded',JSON.stringify(run));assert.ok(Date.now()-started>=17000);
  const wire=await until(()=>{const item=evolveWire.get(run.id);return item?.complete?item:null;});
  const lines=wire.body.trimEnd().split('\n');assert.ok(lines.some(line=>line===''),'unchanged 15-second production heartbeat must be a bare wire newline');
  const records=lines.filter(Boolean).map(line=>JSON.parse(line));const persisted=await json(`/api/evolve/runs/${run.id}/events`);
  assert.deepEqual(records.map(item=>item.sequence),Array.from({length:records.length},(_,i)=>i+1));
  assert.deepEqual(persisted,records);assert.ok(persisted.every(item=>item.event.type!=='heartbeat'));
  steps.push({step:1,goal:'Actual 17-second provider silence keeps transport alive while Node persists only real sequential records',actual:{bareHeartbeatLines:lines.filter(line=>line==='').length,events:persisted.length,sequences:records.map(item=>item.sequence),resumeFromSequence:0,modelCalls:evolveMutationCalls}});
}));


function toolJson(messages, name, index = 0) {
  const reply = messages.filter(item => item.role === 'tool' && item.name === name)[index];
  assert.ok(reply, `missing model receipt for ${name} at index ${index}`);
  let text = reply.content;
  if (/^\{['"]result['"]:/.test(text)) {
    const decoded = execFileSync(process.env.SCIENCE_ST_SWARM_PYTHON || 'python3', ['-c',
      'import ast,json,sys; print(json.dumps(ast.literal_eval(sys.argv[1])["result"]))', text], { encoding: 'utf8', timeout: 5000 });
    text = JSON.parse(decoded);
  }
  return JSON.parse(text);
}

async function heldoutScratch(marker){
  for(const entry of await readdir(tmpdir())){
    if(!entry.startsWith('evolve-script-'))continue;
    const directory=resolve(tmpdir(),entry);
    try{if((await readFile(resolve(directory,'owned-heldout-ready'),'utf8'))===marker)return directory;}catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return null;
}
function finalWindowEvaluator(marker){return `import os, json, time, pathlib, traceback
import evaluator_support
shards=os.environ['SCIENCE_AGENT_SHARDS'].split(',')
scores=[]
try:
    import candidate
except Exception:
    result={'valid':False,'metrics':{'score':0},'error':traceback.format_exc()}
else:
    if len(shards)==2 and 'OWNED_FINAL_CANDIDATE' in pathlib.Path('candidate.py').read_text():
        pathlib.Path('owned-heldout-ready').write_text(${JSON.stringify(marker)})
        deadline=time.monotonic()+40
        while not pathlib.Path('owned-heldout-release').exists():
            if time.monotonic()>deadline: raise RuntimeError('Owned heldout release was not delivered')
            time.sleep(.02)
    for shard in shards:
        try: scores.append(float(evaluator_support.call_with_deadline(candidate.solve,int(shard),timeout=.4)))
        except Exception: scores.append(0)
    result={'valid':True,'metrics':{'score':sum(scores)/len(scores)},'error':''}
pathlib.Path(os.environ['SCIENCE_AGENT_RESULT']).write_text(json.dumps(result))
`;}
for(const algorithm of ['puct','openevolve'])for(const cause of ['budget','user'])test('R2-CPY-003 '+algorithm+' '+cause+' stop preserves the actual final held-out evaluator window',{timeout:240000},()=>journey('R2-CPY-003',async steps=>{
  {
    const marker='final-window-'+algorithm+'-'+cause+'-'+randomUUID();
    evolveRaw=false;evolvePrograms=Array.from({length:4},(_,index)=>'# OWNED_FINAL_CANDIDATE '+index+'\ndef solve(case):\n    return .8\n');evolveProgram='# OWNED_FINAL_CANDIDATE fallback\ndef solve(case):\n    return .8\n';evolveUsageSequence=cause==='budget'?[20,600001]:[];evolveUsage=20;evolveMutationCalls=0;
    const task=await scientificTask(marker,[['','create_evolve_run',{algorithm,mode:'custom_script',statement:'Measure a held-out best candidate after generation stops',howScored:'Independent evaluator cases with framework per-call deadlines',startingPointText:'def solve(case):\n    return .4\n',evaluatorSource:finalWindowEvaluator(marker),direction:'maximize',split:{gateShards:8,rolloutShards:4,testShards:2,seed:0,shardRows:1,trainRows:null},expansions:4,workers:1}]],[],0);
    assert.doesNotMatch(task.stream,/the search did not start:/,JSON.stringify(task.toolReplies));
    const run=await until(async()=>{const item=(await json(`/api/evolve/runs?sessionId=${task.session.id}`))[0];return item;},30000);
    let scratch;
    try{scratch=await until(async()=>{
      const directory=await heldoutScratch(marker);if(directory)return directory;
      const observed=(await json(`/api/evolve/runs?sessionId=${task.session.id}`)).find(item=>item.id===run.id);
      if(observed&&!['pending','running'].includes(observed.status))throw new Error('Search ended before owned held-out gate: '+JSON.stringify({observed,modelCalls:evolveMutationCalls,events:await json(`/api/evolve/runs/${run.id}/events`)}));
      return null;
    },90000);}catch(error){error.message+='\nHeld-out fixture state: '+JSON.stringify({marker,modelCalls:evolveMutationCalls,events:await json(`/api/evolve/runs/${run.id}/events`)});throw error;}
    const callsAtWindow=evolveMutationCalls;
    if(cause==='budget'){
      const records=await json(`/api/evolve/runs/${run.id}/events`);assert.ok(records.some(item=>item.event.type==='cost'&&item.event.tokens>=600000),JSON.stringify(records));
      await writeFile(resolve(scratch,'owned-heldout-release'),'release bounded final measurement');
    }else await json(`/api/evolve/runs/${run.id}/stop`,{},'POST',202);
    const final=await until(async()=>{const item=(await json(`/api/evolve/runs?sessionId=${task.session.id}`)).find(item=>item.id===run.id);return item&&!['pending','running'].includes(item.status)?item:null;},60000);
    const records=await json(`/api/evolve/runs/${run.id}/events`),events=records.map(item=>item.event),terminal=events.findLast(item=>item.type==='search_finished');
    assert.ok(events.some(item=>item.type==='evaluated'&&item.gateScore===.8),JSON.stringify(events));
    if(cause==='budget'){assert.equal(final.status,'budget_exhausted',JSON.stringify(final));assert.equal(terminal.bestTestScore,.8,JSON.stringify(terminal));}
    else{assert.equal(final.status,'stopped',JSON.stringify(final));assert.ok(terminal.bestTestScore==null,JSON.stringify(terminal));assert.match(JSON.stringify(events),/user|stopped by the user/);assert.doesNotMatch(JSON.stringify(events),/best candidate failed on the test shards/);}
    await new Promise(done=>setTimeout(done,150));assert.equal(evolveMutationCalls,callsAtWindow);
    assert.deepEqual(await json(`/api/evolve/runs/${run.id}/events`),records);assert.equal((await json(`/api/evolve/runs?sessionId=${task.session.id}`)).find(item=>item.id===run.id).status,final.status);
    assert.equal(await heldoutScratch(marker),null,'actual evaluator scratch/process must be gone after terminal');
    steps.push({step:steps.length+1,goal:'Actual '+algorithm+' '+cause+' stop preserves held-out authority',actual:{status:final.status,bestTestScore:terminal.bestTestScore??null,modelCalls:callsAtWindow,actualEvaluatorScratch:scratch,terminal}});
  }
}));

for(const [marker,diagnostic] of [['OWNED_MISSING',/only 0 usable grades/],['OWNED_SPREAD',/the (?:range|stddev) across .*undecidable/],['OWNED_CONSISTENT',null]])test('R2-CPY-002 '+marker+' actual independent HTTP judge preserves measurement validity',{timeout:300000},()=>journey('R2-CPY-002',async steps=>{
  const rubric='Check the owned source faithfully. SOURCE MATERIAL: OWNED_SOURCE: a bounded fixture reports one qualitative observation. Never invent a measurement.';
  evolveRaw=true;
  try{
    {
      evolvePrograms=[];evolveProgram=marker+' candidate faithfully states the bounded observation.';
      const firstJudge=judgeRequests.length;
      const task=await scientificTask(marker,[['','create_evolve_run',{algorithm:'puct',mode:'llm_judge',statement:'Improve the owned abstract against an independent frozen judge',howScored:'Independent blind repeated grades of source faithfulness',startingPointText:'OWNED_BASELINE states the bounded observation with incomplete context.',rubric,judgeModelId:judgeModel.id,scaleMax:10,split:{gateShards:8,rolloutShards:4,testShards:2,seed:0,shardRows:1,trainRows:null},expansions:4,workers:1}]],[],0);
      assert.doesNotMatch(task.stream,/the search did not start:/,JSON.stringify(task.toolReplies));
      const run=await until(async()=>{const item=(await json(`/api/evolve/runs?sessionId=${task.session.id}`))[0];return item&&!['pending','running'].includes(item.status)?item:null;},120000);
      const events=(await json(`/api/evolve/runs/${run.id}/events`)).map(item=>item.event);
      const requests=judgeRequests.slice(firstJudge);assert.ok(requests.some(item=>item.candidate.includes(marker)),JSON.stringify({requests,events}));
      for(const item of requests){assert.ok(item.prompt.includes(rubric));assert.doesNotMatch(item.prompt,/parent.?score|best.?score|iteration|previous scored/i);assert.match(item.prompt,/Grading pass \d+/);}
      const evaluated=events.filter(item=>item.type==='evaluated');
      if(diagnostic){
        assert.equal(run.status,'failed',JSON.stringify({run,events}));assert.equal(evaluated.filter(item=>item.valid!==false).length,0,JSON.stringify(evaluated));
        assert.match(JSON.stringify(events),diagnostic);
        assert.ok(!(await json(`/api/sessions/${task.session.id}/artifacts`)).some(item=>item.originMeta?.evolveRunId===run.id));
        if(marker==='OWNED_SPREAD'){
          const details=[];for(const event of events.filter(item=>item.codeHash)) {const response=await fetch(origin+`/api/evolve/runs/${run.id}/candidates/${encodeURIComponent(event.codeHash)}`,{headers:{authorization:`Bearer ${token}`}});if(response.ok)details.push(await response.json());}
          assert.match(JSON.stringify({events,details}),/undecidable/);assert.match(JSON.stringify({events,details}),/gradings/);assert.match(JSON.stringify({events,details}),/spread|range|stddev/);
        }
      }else{assert.equal(run.status,'succeeded',JSON.stringify({run,events}));assert.ok(evaluated.some(item=>item.gateScore===.8),JSON.stringify(evaluated));}
      const usage=await json(`/api/sessions/${task.session.id}/usage`);assert.equal(usage.totals.costUsd,null,JSON.stringify(usage));
      steps.push({step:steps.length+1,goal:'Independent blind judge '+marker+' keeps measurement validity distinct from score',actual:{status:run.status,judgings:requests.length,evaluated,costUsd:usage.totals.costUsd}});
    }
  }finally{evolveRaw=false;}
}));

test('R2-CPY-016 actual Node producers and Python sink preserve exact artifact versions and a typed paper citation chain',{timeout:180000},()=>journey('R2-CPY-016',async steps=>{
  let inputArtifact,v1,v2;
  const paperA='https://pubmed.ncbi.nlm.nih.gov/1/',paperB='https://pubmed.ncbi.nlm.nih.gov/2/';
  const evidence=(link,content)=>({content,source_paper_link:link,locator:'abstract',evidence_type:'observation',confidence:'high',strength:'bounded'});
  const task=await scientificTask('typed-versioned-provenance',[
    ['pubmed','search',{query:'OWNED_PAPER_A',limit:1}],['pubmed','search',{query:'OWNED_PAPER_B',limit:1}],
    ['','run_shell',{command:"printf 'Original input revision one' > input.txt"}],['','declare_artifact',{path:'input.txt'}],
    ['','run_shell',{command:"printf 'Original input revision two' > input.txt"}],['','declare_artifact',async({session})=>{inputArtifact=(await json(`/api/sessions/${session.id}/artifacts`)).find(item=>item.name==='input.txt');v1=(await json(`/api/sessions/${session.id}/artifacts/${inputArtifact.id}/versions`)).find(item=>item.version===1);assert.ok(v1);return{path:'input.txt',force_new_version:true};}],
    ['','run_shell',{command:'rm input.txt'}],
    ['','materialize_artifact',async({session})=>{v2=(await json(`/api/sessions/${session.id}/artifacts/${inputArtifact.id}/versions`)).find(item=>item.version===2);assert.ok(v2);assert.notEqual(v1.content.hash,v2.content.hash);return{artifact_id:inputArtifact.id,version:1,path:'input.txt'};}],
    ['',projectArtifactReader,{artifact_id:'owned-placeholder',version:1}],
    ['','declare_evidence',evidence(paperA,'Evidence from paper A')],['','declare_evidence',evidence(paperB,'Evidence from paper B')],
    ['','declare_claim',({messages})=>({content:'Claim supported only by evidence A [evidence1]',claim_type:'finding',confidence:'high',locator:'report',cites_evidence_aliases:{evidence1:toolJson(messages,'declare_evidence').evidenceId},cites_artifact_aliases:{}})],
    ['','run_shell',{command:"cat input.txt > report.md && printf '\\nOwned report: claim supported by paper A [evidence1].\\n' >> report.md"}],
    ['','declare_artifact',{path:'report.md',force_new_version:true}],
  ].map(([source,name,input])=>[source,name,name===projectArtifactReader?()=>({artifact_id:inputArtifact.id,version:1}):input]),['pubmed'],2);
  const evidenceA=toolJson(task.toolReplies,'declare_evidence'),evidenceB=toolJson(task.toolReplies,'declare_evidence',1),claim=toolJson(task.toolReplies,'declare_claim');
  assert.equal(evidenceA.status,'ok',JSON.stringify(evidenceA));assert.equal(evidenceB.status,'ok',JSON.stringify(evidenceB));assert.equal(claim.status,'ok',JSON.stringify(claim));
  for(const reply of task.toolReplies.filter(item=>item.name==='run_shell'))assert.doesNotMatch(reply.content,/"isError":true|"state":"failed"|"status":"failed"/,reply.content);
  assert.match(toolJson(task.toolReplies,projectArtifactReader).content,/Original input revision one/);
  assert.equal(toolJson(task.toolReplies,'materialize_artifact').version_id,v1.id,JSON.stringify(task.toolReplies));
  assert.ok(toolJson(task.toolReplies,'declare_artifact',2).version,JSON.stringify(task.toolReplies));
  const report=(await json(`/api/sessions/${task.session.id}/artifacts`)).find(item=>item.name==='report.md');const [reportVersion]=await json(`/api/sessions/${task.session.id}/artifacts/${report.id}/versions`);
  const reportResponse=await fetch(origin+`/api/sessions/${task.session.id}/file?path=report.md`,{headers:{authorization:`Bearer ${token}`}});assert.equal(reportResponse.status,200);const reportText=await reportResponse.text();assert.match(reportText,/Original input revision one/);assert.doesNotMatch(reportText,/Original input revision two/);
  const details=await json(`/api/sessions/${task.session.id}/artifact-versions/${reportVersion.id}/provenance`);
  assert.ok(JSON.stringify(details).includes(v1.id),JSON.stringify(details));assert.ok(!JSON.stringify(details).includes(v2.id),JSON.stringify(details));
  const missing=await fetch(origin+`/api/sessions/${task.session.id}/artifact-versions/absent-version/provenance`,{headers:{authorization:`Bearer ${token}`}});assert.equal(missing.status,404);
  const foreign=await scientificTask('foreign-paper', [['pubmed','search',{query:'OWNED_PAPER_A',limit:1}],['','declare_evidence',evidence(paperA,'Foreign session evidence')]],['pubmed'],1);
  const graph=await until(async()=>{const item=await json('/api/memory/query/by-node-type',{session_id:task.session.id,node_types:['Paper','Evidence','Claim','Artifact']});return item.hits.some(node=>node.label==='Claim')?item:null;});
  const source=graph.hits.find(node=>node.label==='Paper'&&node.id===paperA.replace(/\/$/,''));assert.ok(source,JSON.stringify(graph));
  const kind='viewCitingArtifact';const body={node_id:source.id,session_id:task.session.id,kind};
  const chain=await json('/api/memory/query/chain',body);assert.ok(chain.nodes.some(node=>node.label==='Artifact'),JSON.stringify(chain));
  const serialized=JSON.stringify(chain);assert.ok(serialized.includes(evidenceA.evidenceId));assert.ok(serialized.includes(claim.claimId));assert.ok(!serialized.includes(evidenceB.evidenceId));assert.ok(!serialized.includes(foreign.session.id));assert.ok(!serialized.includes(paperB.replace(/\/$/,'')));
  for(const [sourceId,target,type] of [[source.id,evidenceA.evidenceId,'extracts'],[evidenceA.evidenceId,claim.claimId,'supports'],[claim.claimId,report.id+'#v'+reportVersion.version,'stated_in']])assert.ok(chain.edges.some(edge=>edge.source===sourceId&&edge.target===target&&edge.type===type),JSON.stringify(chain));
  const exists=await json('/api/memory/query/chain-exists',{...body,kinds:[kind]});assert.equal(exists[kind],true);
  const fixed=await json('/api/memory/query/artifact-provenance?'+new URLSearchParams({artifact_id:inputArtifact.id,version:'1',session_id:task.session.id}));assert.ok(JSON.stringify(fixed).includes(v1.content.hash));assert.ok(!JSON.stringify(fixed).includes(v2.content.hash));
  const reportGraph=await json('/api/memory/query/artifact-provenance?'+new URLSearchParams({artifact_id:report.id,version:String(reportVersion.version),session_id:task.session.id}));assert.deepEqual(reportGraph.dependencies.map(item=>[item.artifactId,item.version]),[[inputArtifact.id,1]]);
  for(const [version,wanted] of [[1,v1],[undefined,v2]]){
    const selected=await json('/api/memory/query/chain',{node_id:inputArtifact.id,session_id:task.session.id,kind:'viewProducingCode',...(version===undefined?{}:{version})});
    const artifact=selected.nodes.find(item=>item.label==='Artifact');assert.equal(artifact.id,inputArtifact.id+'#v'+wanted.version);assert.equal(artifact.extra.content_hash,wanted.content.hash);assert.equal(artifact.sessionId,task.session.id);
  }
  const unknownVersion=await json('/api/memory/query/chain',{node_id:inputArtifact.id,version:999,session_id:task.session.id,kind:'viewProducingCode'});assert.deepEqual(unknownVersion.nodes,[]);assert.equal(unknownVersion.reason,'not_found');
  steps.push({step:1,goal:'Actual Node recorder consumes explicit input v1 after v2 exists and pins report provenance',actual:{inputArtifact:inputArtifact.id,inputVersion:v1.id,latestVersion:v2.id,reportVersion:reportVersion.id,versionOneHash:v1.content.hash}});
  steps.push({step:2,goal:'Real sink writes only Paper A→Evidence A→Claim→Report for the typed Paper button',actual:{source:source.id,evidence:evidenceA.evidenceId,claim:claim.claimId,nodes:chain.nodes.map(node=>({id:node.id,label:node.label})),edges:chain.edges,exists:exists[kind]}});
}));


test('R2-CPY-012 public dataset proposal exposes one generated criterion and no full-scorecard creation route', {timeout:120000},()=>journey('R2-CPY-012',async steps=>{
  const supplied={aggregate:'weighted_sum',criteria:[{id:'mae',direction:'minimize',weight:.6},{id:'r2',direction:'maximize',weight:.4}],constraints:[{criterionId:'mae',operator:'<=',value:1}]};
  const task=await scientificTask('dataset-public-contract',[['','create_evolve_run',{algorithm:'puct',mode:'dataset_metric',statement:'Check whether the public interface can preserve a frozen multi-criterion scorecard',howScored:'MAE and R2 with raw veto',startingPointText:'def train_and_predict(train, test):\n    return [0 for _ in range(len(test))]\n',datasetPath:'absent-owned-dataset.csv',targetColumn:'y',metric:'mae',direction:'minimize',expansions:4,workers:1,split:{gateShards:4,rolloutShards:4,testShards:2,seed:0,shardRows:5,trainRows:20},scorecard:supplied}]],[],0);
  const schema=task.schemas.get('create_evolve_run');assert.ok(schema);
  for(const field of ['scorecard','criteria','constraints','weights'])assert.ok(!(field in schema.properties),field+' is unexpectedly public');
  const response=await fetch(origin+'/api/evolve/runs',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({sessionId:task.session.id,goal:{scorecard:supplied}})});assert.equal(response.status,404,await response.text());
  assert.deepEqual(await json(`/api/evolve/runs?sessionId=${task.session.id}`),[]);
  steps.push({step:1,goal:'Verify the frozen public multi-criterion trigger against actual offered schema and HTTP routes',actual:{publicFields:Object.keys(schema.properties),fullGoalCreationHttpStatus:404,runRecords:0}});
  return {status:'INVALID_SPEC',canonical_id:'R2-CPY-012',disposition:'The only public create_evolve_run proposal accepts one metric/direction/normalization and internally constructs criteria:[criterion] with weight1. It exposes no scorecard/criteria/constraints input, and POST/api/evolve/runs does not exist. An actual two-criterion dataset search is supported only by the sidecar RunRequest, so it cannot yield the specified public Node events/winner through this frozen trigger.'};
}));

}
