#!/usr/bin/env node
// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, globSync, readdirSync } from 'node:fs';
import { resolve, join, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadSourceTestMap, sourceTestIdentityProblems } from '../../../.ci/source-test-map.mjs';
import { selectMainSt } from '../../../.ci/st-selection.mjs';
import { webUiStEntries } from '../../../.ci/web-ui-st.mjs';
import { combinationBrowserEntries } from '../../../.ci/combination-browser-evidence.mjs';
import { collect, execute } from './coordinator.mjs';
import { createPlan, verifyResults, fileDigest, subplan } from './plan.mjs';
import { schema } from './tags.mjs';
import { profiles, slices, nodeSources, nodeExtraSources, pythonProjects, pythonSources, pythonPlugins } from './profiles.mjs';
import { preflightPlan } from './probes.mjs';
import {
  executionConfig,
  realShards,
  mockedShards,
  mockedBatches,
  mockedExecutionLanes,
  mockedLocalConcurrency,
  mockedSlotEnvironment,
} from './execution.mjs';
import { isProviderFaultOnlyWorkerFailure } from './provider-fault.mjs';
import { retryableCaseFailures, retryProblem, shouldRetryFailedCases } from './retry.mjs';
import { batchLaunchConfig, batchLaunchEnvironment, isolatedRetryConfig, runIsolatedRetry } from './retry-runner.mjs';
import { checks } from './checks.mjs';
import { planGroups, schedule, utWorkers, stWorkers, SWARM, SWARM_TAG } from './scheduler.mjs';
import { startSwarm, withoutSwarm } from './swarm.mjs';
import { availableParallelism, totalmem } from 'node:os';

const root=fileURLToPath(new URL('../../../',import.meta.url));
// Source-loaded JavaScript workspaces participate in V8 coverage as-is. Only
// TypeScript projects need re-emission with source maps; retain pnpm's dependency
// ordering and propagate compiler errors rather than making compilation optional.
export function sharedCacheEnv(baseEnv=process.env,repositoryRoot=root) {
  return {
    UV_CACHE_DIR:baseEnv.UV_CACHE_DIR||join(repositoryRoot,'.tmp/cache/uv'),
    UV_PYTHON_INSTALL_DIR:baseEnv.UV_PYTHON_INSTALL_DIR||join(repositoryRoot,'.tmp/python'),
    npm_config_cache:baseEnv.npm_config_cache||join(repositoryRoot,'.tmp/cache/npm'),
    PLAYWRIGHT_BROWSERS_PATH:baseEnv.PLAYWRIGHT_BROWSERS_PATH||join(repositoryRoot,'.e2e/browsers'),
  };
}

export function coverageSourceMapStep(repositoryRoot=root) {
  const projects=globSync(['packages/*/tsconfig.json','services/*/tsconfig.json','config/tsconfig.json'],{cwd:repositoryRoot})
    .map(file=>file.replace(/[/\\]tsconfig\.json$/,''))
    .filter(directory=>existsSync(join(repositoryRoot,directory,'package.json'))).sort();
  return projects.length ? ['pnpm',['--recursive',...projects.flatMap(directory=>['--filter',`./${directory}`]),'exec','tsc','-p','tsconfig.json','--sourceMap']] : undefined;
}
/**
 * Sources that declare a capability no hermetic profile takes: the runner's NPU
 * workload and the live-model agent-loop smoke. A profile that selects one of
 * them — `npu`, or an explicit `--model real` query — executes it, so the
 * identity it freezes carries the argv as well as the path.
 */
export const optInSources=Object.freeze(['test/api/agent_loop_real_smoke.ts','services/runner/workloads/npu-smoke-test.py']);

/** The argv of an opt-in entry point, runnable from the repository root. */
export function optInCommand(source,env=process.env){
  if(source==='services/runner/workloads/npu-smoke-test.py')return [env.SCIENCE_AGENT_NPU_PYTHON?.trim()||'python3',source];
  // `pnpm exec` keeps the repository root as its working directory; a
  // `--filter` would run from services/api and the repository-relative path
  // would not resolve.
  if(source==='test/api/agent_loop_real_smoke.ts')return ['pnpm','exec','tsx',source];
  throw new Error(`No command for opt-in entry point: ${source}`);
}
const json=(path,value)=>writeFileSync(path,JSON.stringify(value,null,2)+'\n');
// The log always gets the child's output; `echo` also passes it through as it
// arrives, for a step whose progress is what the reader of a job log waits for.
function run(command,args,env,log,cwd=root,{echo=false}={}) {
  return new Promise((done,reject)=>{
    const child=spawn(command,args,{cwd,env,stdio:['ignore','pipe','pipe']});
    let output='';
    child.stdout.on('data',chunk=>{output+=chunk;if(echo)process.stdout.write(chunk);});
    child.stderr.on('data',chunk=>{output+=chunk;if(echo)process.stderr.write(chunk);});
    child.on('error',reject);child.on('close',code=>{writeFileSync(log,output);done(code??1);});
  });
}
/**
 * Where a project's virtualenv lives. Since SIZEOPT W2 the five sidecars share
 * ONE root uv.lock, so `uv sync --project services/<member>` resolves from the
 * repository root and puts its environment at the root `.venv` unless told
 * otherwise — which left `services/<member>/.venv/bin/python` (what every
 * python() caller below expects) missing entirely. Naming the environment per
 * member keeps the five suites on their own closure instead of on whichever
 * member synced last: without it each sync *replaces* the shared root venv and
 * uninstalls the previous member's unique packages. Same idiom as
 * scripts/with-jiuwenswarm.sh and start-stack.mjs uvSyncProject.
 */
function pythonVenv(project){return join(root,'services',project,'.venv');}
function python(project){
  return process.platform === 'win32'
    ? join(pythonVenv(project),'Scripts','python.exe')
    : join(pythonVenv(project),'bin','python');
}
function projectEnv(env,project){
  return {
    ...env,
    PYTHONPATH:[join(root,'services',project,'tests'),join(root,'services',project,'src')].join(delimiter),
  };
}
/**
 * Coverage is recorded by the run that gates, never by a second one: `--coverage`
 * instruments exactly this execution and changes nothing about what is selected.
 *
 * Node: each worker keeps its one-file-per-process isolation and adds V8
 * coverage, which the Node processes a test starts inherit. Much of what a test
 * executes arrives through built output — another package's `dist/`, a Runner
 * started from `dist/server.js` — so the run re-emits the build with source
 * maps and those records land on the TypeScript that was written.
 *
 * Python: every interpreter the run starts — the pytest worker, or one a test
 * launches — imports `python/coverage-hook` and measures itself against one
 * set of product roots. Each start is logged with whether it could be measured.
 */
const coverageRequirement='coverage>=7.6,<8';
const pythonRoots=['services/adapter/src','services/evolve/src','services/gateway/src','services/memory-graph/src','services/paper','services/runner/workloads','skills'];
const coverageHook=join(root,'test/support/tagged/python/coverage-hook');
function coverageSetup(outputDir,coverageDir){
  const data=join(coverageDir,'python-data'),rc=join(outputDir,'coverage.rc');
  mkdirSync(data,{recursive:true});
  writeFileSync(rc,['[run]','branch = True','parallel = True',`data_file = ${join(data,'.coverage')}`,
    'source =',...pythonRoots.map(path=>`    ${join(root,path)}`),
    'omit =','    */tests/*','    */test_*.py','    */.venv/*',
    // A process that runs no product code is the common case, not a warning.
    'disable_warnings =','    no-data-collected','    module-not-measured','    module-not-imported','    couldnt-parse',''].join('\n'));
  const log=join(coverageDir,'python-processes.jsonl');
  return {data,log,env:base=>({...base,COVERAGE_PROCESS_START:rc,SCIENCE_COVERAGE_DATA_DIR:data,SCIENCE_COVERAGE_PROCESS_LOG:log,
    PYTHONPATH:[coverageHook,base.PYTHONPATH].filter(Boolean).join(':')})};
}
/**
 * Turn every Python process's data into one report with repository-relative
 * paths. `-P` keeps the repository root off `sys.path`, where a `coverage/`
 * output directory would otherwise be imported in place of the package; the
 * plain environment keeps the combining process from measuring itself.
 */
async function pythonCoverage(coverageDir,{data,log},env,logs){
  const started=existsSync(log)?readFileSync(log,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
  const unmeasured=Object.values(started.filter(p=>p.status!=='measured').reduce((acc,p)=>{
    const key=`${p.status} ${p.executable}`;(acc[key]??={status:p.status,executable:p.executable,count:0,example:p.argv}).count++;return acc;},{}));
  const processes={started:started.length,measured:started.length-unmeasured.reduce((n,u)=>n+u.count,0),unmeasured};
  const pieces=existsSync(data)?readdirSync(data).filter(f=>f.startsWith('.coverage.')).length:0;
  const interpreter=pythonProjects.map(python).find(p=>existsSync(p)&&spawnSync(p,['-P','-c','import coverage.cmdline'],{env}).status===0);
  let report=false;
  if(pieces&&interpreter){
    const dataFile=join(data,'.coverage'),target=join(coverageDir,'python.json');
    const combined=await run(interpreter,['-P','-m','coverage','combine',`--data-file=${dataFile}`,data],env,join(logs,'coverage-combine.log'));
    report=combined===0&&await run(interpreter,['-P','-m','coverage','json',`--data-file=${dataFile}`,'-o',target],env,join(logs,'coverage-json.log'))===0;
  }
  rmSync(data,{recursive:true,force:true});
  if(pieces&&!report)console.log(`Coverage: Python data from ${processes.measured} process(es) produced no report; see ${logs}/coverage-*.log`);
  return {report,processes};
}
/**
 * Two ways to name a set of tests, and they are deliberately different.
 *
 * `--slice` narrows the shared policy: whatever it names is a subset of
 * `pnpm test:shared`, because the predicate is appended to `shared.selector`
 * with `and`. That is what CI uses, so a job cannot reach outside the plan.
 *
 * A `--<group> <value>` query builds its own selector from the tag vocabulary
 * instead, which is how a developer asks for something the shared plan
 * excludes on purpose — a live-model journey, the legacy quarantine. Repeating
 * a group is OR within it; different groups are AND. The environment still
 * gates execution: a `model:real` case without `CI_ALLOW_REAL=1` and its
 * credentials fails preflight rather than running.
 */
function selectorFrom(query) {
  return Object.entries(query)
    .map(([group, values]) => values.length > 1 ? `(${values.map(v => `${group}:${v}`).join(' or ')})` : `${group}:${values[0]}`)
    .join(' and ');
}
/** Print each CI policy the way it would be asked for on the command line. */
function showPolicies() {
  for (const profile of Object.values(profiles)) {
    console.log(profile.definedAs === profile.name ? `${profile.name}:` : `${profile.name}: (defined as ${profile.definedAs})`);
    for (const rule of profile.rules) {
      const flags=Object.entries(rule).flatMap(([g,v])=>[v].flat().map(x=>`--${g} ${x}`)).join(' ');
      console.log(`  pnpm test:list ${flags}`);
    }
    console.log(`  selector: ${profile.selector}`);
    console.log(`  targets:  ${profile.targets.map(t=>`${t.os}/${t.arch}`).join(' ')}`);
    console.log(`  run it:   pnpm test:run --profile ${profile.name}`);
  }
  return 0;
}
/**
 * The directory, under CI_RESULTS_DIR or `.test-runs/`, that one run's plan and
 * evidence go to: the slice's own name whichever profile ran it, and `query`
 * for a tag query. CI uploads read from here; the profile is in `plan.json`.
 */
export function resultsLabel(slice, query=false) {
  return query?'query':slice;
}

/**
 * The log file one command entry writes, named after its identity. An identity
 * contains `:` and `/` (`command:services/runner/workloads/…`), so the name is
 * flattened: the runner must not try to open a nested path that does not exist.
 */
export function commandLogPath(outputDir, id) {
  return join(outputDir, `${id.replaceAll(':','-').replaceAll('/','__')}.log`);
}

/**
 * The directory a run reports under: an explicit `--label`, else its slice.
 * An opt-in layer whose cases belong to another slice (`st-npu` runs ST cases)
 * names itself here, so its plan, evidence and coverage cannot overwrite — or
 * be read as — the slice it borrows its selection from.
 */
export function runLabel(slice, label, query=false) {
  const chosen=label?.trim();
  if(!chosen)return resultsLabel(slice,query);
  if(!/^[a-z0-9][a-z0-9-]*$/.test(chosen))throw new Error(`Invalid --label ${chosen}; use lower-case letters, digits and dashes`);
  return chosen;
}

export function nodeSourcesForCategories(categories, repositoryRoot = root) {
  const files = [...globSync([...nodeSources], { cwd: repositoryRoot }), ...nodeExtraSources].sort();
  // A shared plan combines the same tagged sources as the individual slices.
  // Some files in the workspace globs still use standalone test commands.
  return files.filter(file => {
    const source = readFileSync(join(repositoryRoot, file), 'utf8');
    return categories.some(category => source.includes(`category:${category}`));
  });
}

export function pythonSourcesForCategories(categories, repositoryRoot = root) {
  const includeUnit = categories.includes('ut');
  const includeSystem = categories.includes('st');
  if (!includeUnit && !includeSystem) return [];
  return pythonProjects.flatMap(project => {
    const files = globSync(pythonSources(project), { cwd: repositoryRoot }).sort();
    const sources = includeUnit ? files : files.filter(file =>
      /pytest\.mark\.science_tags\s*\([^)]*\bcategory\s*=\s*(['"])st\1/s.test(readFileSync(join(repositoryRoot, file), 'utf8')));
    return sources.length ? [{ project, sources }] : [];
  });
}

export async function main(args=process.argv.slice(2)) {
  const action=args.shift()??'run';let slice,output,profileName='pr',coverage=false,backend,shard,targetArch,labelName,excludeReason;const query={},excludeSources=[];
  let webUiSt = process.env.CI_WEB_UI_ST_SPECS;
  let combinationBrowser = false;
  while(args.length){
    const flag=args.shift();
    // pnpm versions differ on whether the conventional separator is stripped,
    // so `pnpm ci:st -- --profile release` can arrive with it still attached.
    if(flag==='--')continue;
    if(flag==='--slice')slice=args.shift();
    else if(flag==='--profile')profileName=args.shift();
    else if(flag==='--output')output=args.shift();
    else if(flag==='--label')labelName=args.shift();
    else if(flag==='--coverage')coverage=true;
    else if(flag==='--web-ui-st')webUiSt='all';
    else if(flag==='--combination-browser')combinationBrowser=true;
    else if(flag==='--backend')backend=args.shift();
    else if(flag==='--shard')shard=args.shift();
    else if(flag==='--exclude-source')excludeSources.push(args.shift());
    else if(flag==='--exclude-reason')excludeReason=args.shift();
    else if(flag==='--target-arch'){
      targetArch=args.shift();
      if(!['amd64','arm64'].includes(targetArch))throw new Error('Invalid --target-arch; use amd64 or arm64');
    }
    else if(flag?.startsWith('--')&&schema.groups[flag.slice(2)]){
      const group=flag.slice(2),value=args.shift();
      if(!schema.groups[group].values.includes(value))throw new Error(`Unknown ${group}: ${value}; expected ${schema.groups[group].values.join('|')}`);
      (query[group]??=[]).push(value);
    }
    else throw new Error(`Unknown option ${flag}; tag dimensions are --${Object.keys(schema.groups).join(', --')}`);
  }
  const dimensions=Object.keys(query);
  if(action==='policy')return showPolicies();
  const profile=profiles[profileName];
  const execution=executionConfig(process.env,backend);
  if(!profile)throw new Error(`Unknown profile: ${profileName}; known are ${Object.keys(profiles).join(', ')}`);
  if(dimensions.length&&(slice!==undefined||profileName!=='pr'))throw new Error('--profile and --slice name a part of a CI policy; a tag query builds its own selector. Use one or the other');
  slice??='shared';
  if(!['run','list','prepare'].includes(action)||!(slice in slices))throw new Error(`Usage: test:run|test:list|policy [--profile ${Object.keys(profiles).join('|')}] [--slice ut|st|e2e] [--${Object.keys(schema.groups).join(' V] [--')} V] [--output DIR] [--label DIR] [--coverage]`);
  // Under CI the layer entry point owns `<CI_RESULTS_DIR>/<layer>/run.log` and
  // its own summary; the frozen plan and its evidence go beside them, not over them.
  const label=runLabel(slice,labelName,dimensions.length>0);
  const outputDir=resolve(output??(process.env.CI_RESULTS_DIR?join(process.env.CI_RESULTS_DIR,label,'tagged'):join(root,'.test-runs',label)));
  mkdirSync(outputDir,{recursive:true});
  // Caches and run data are kept inside the workspace; TMPDIR deliberately is
  // not. The Runner builds its egress socket under it, and a Unix socket path
  // is limited to 107 bytes — a checkout even moderately deep under $HOME puts
  // `<root>/.tmp/tmp/sciencediscovery-egress-XXXXXX/egress.sock` over that, and
  // the sandbox network tests fail on the path length rather than on anything
  // they assert. The system temporary directory is what these suites used
  // before they were planned, and it is what they keep.
  const env={...process.env,CI:'1',...sharedCacheEnv(process.env,root),CI_RESULTS_DIR:outputDir,
    // Gateway pins Python 3.12 and includes pytest for the tagged harness.
    // Benchmark checks select their own Python via SCIENCE_RESEARCH_PYTHON.
    SCIENCE_TEST_PYTHON:process.env.SCIENCE_TEST_PYTHON||python('gateway'),
    SCIENCE_DISCOVERY_DATA_DIR:join(outputDir,'runtime'),SCIENCE_AGENT_DATA_DIR:join(outputDir,'runtime')};
  // Collection scope follows the categories asked for, whichever way they were
  // asked: a query for `--category e2e` needs Chromium and not the Python
  // virtualenvs, exactly as `--slice e2e` does.
  const light=slice==='l1'||profileName==='l1';
  const workers=slice==='ut'?utWorkers(process.env.CI_UT_WORKERS):slice==='st'?stWorkers(process.env.CI_ST_WORKERS):1;
  const categories=query.category??(light?['ut']:slice==='shared'?['ut','st','e2e']:[slice === 'e2e-real' ? 'e2e' : slice]);
  const needUT=!light&&categories.includes('ut'), needPW=categories.includes('e2e');
  // Playwright's default transform cache is per OS user. Independent shards
  // can collect an incomplete suite when they compile the same spec at once.
  if (needPW) env.PWTEST_CACHE_DIR ??= resolve(process.env.CI_RUNTIME_DIR || outputDir, 'playwright-cache');
  const pythonSuites = light ? [] : pythonSourcesForCategories(categories);
  env.CI_E2E_BACKEND=execution.backend;
  // The E2E group can split preparation from execution: a host installs
  // everything and hands the workspace over, and this half only runs.
  const prepared=process.env.CI_E2E_PREPARED==='1';
  const prepareOnly=action==='prepare' || process.env.CI_E2E_PREPARE_ONLY==='1';
  if(prepared && process.env.CI_E2E_PREPARE_ONLY==='1')throw new Error('CI_E2E_PREPARE_ONLY and CI_E2E_PREPARED are mutually exclusive');
  if(action!=='list' && !prepared) {
    const steps=[['pnpm',['install','--frozen-lockfile']],...(!light?[['pnpm',['build']]]:[])];
    // The Electron shell is its own pnpm workspace. Its process STs build
    // with that workspace's esbuild, without launching the Electron binary.
    if(!light&&categories.includes('st'))steps.push(['pnpm',['--dir','application','install','--frozen-lockfile'],{ELECTRON_SKIP_BINARY_DOWNLOAD:'1'}]);
    // A step may carry environment overrides as a third element; they merge
    // over the run-wide `env`.
    for(const {project} of pythonSuites)steps.push(['uv',['sync','--project',`services/${project}`,'--locked',...(project==='evolve'?['--extra','test','--extra','candidates']:['memory-graph','adapter'].includes(project)?['--extra','test']:[])],{UV_PROJECT_ENVIRONMENT:pythonVenv(project)}]);
    // Into the project's own environment, after the locked sync, so the tests
    // run on exactly the interpreter and packages they run on without it.
    if(coverage)for(const {project} of pythonSuites)steps.push(['uv',['pip','install','--python',python(project),coverageRequirement]]);
    // The research checks' evaluator checkout, interpreter and wheels, downloaded
    // here rather than on a cold cache inside a UT case's own time budget.
    if(needUT)steps.push(['bash',['.ci/run-research-python.sh','prepare']]);
    // The same compiler over the same sources, with maps beside the output, so
    // code a test reaches through `dist/` is credited to the file it came from.
    if(coverage){const sourceMaps=coverageSourceMapStep();if(sourceMaps)steps.push(sourceMaps);}
    if(needPW)steps.push(['node',['test/sync-e2e.mjs','--write']],['npm',['ci','--prefix','.e2e']],['.e2e/node_modules/.bin/playwright',['install','chromium']]);
    for(let i=0;i<steps.length;i++){const [cmd,argv,stepEnv]=steps[i];console.log(`Prepare: ${cmd} ${argv.join(' ')}`);if(await run(cmd,argv,{...env,...stepEnv},join(outputDir,`prepare-${i}.log`)))throw new Error(`PREPARATION_FAILED: inspect ${join(outputDir,`prepare-${i}.log`)}`);}
  }
  if(prepareOnly){console.log(`Prepared ${slice}; no test was collected or executed here.`);return 0;}
  // Source scopes follow workspace layout, never installed capabilities or environment gates.
  const files = light ? [] : nodeSourcesForCategories(categories);
  let catalog=[];
  if(files.length)catalog.push(...collect({root,files,outputDir,nodeImports:['tsx'],env}));
  for(const {project,sources} of pythonSuites){
    const dir=join(outputDir,`collect-${project}`);mkdirSync(dir,{recursive:true});
    catalog.push(...collect({root,files:sources,outputDir:dir,python:python(project),pytestPlugins:pythonPlugins[project]??[],env:projectEnv(env,project)}));
  }
  if(needPW){
    const destination=join(outputDir,'playwright-catalog.json');rmSync(destination,{force:true});
    const code=await run('.e2e/node_modules/.bin/playwright',['test','--config','.e2e/playwright.config.ts','--list','--reporter','./test/support/tagged/playwright-reporter.mjs'],{...env,SCIENCE_TAG_PW_CATALOG:destination},join(outputDir,'playwright-collect.log'));
    if(code||!existsSync(destination))throw new Error('PLAYWRIGHT_COLLECTION_FAILED');
    catalog.push(...JSON.parse(readFileSync(destination)).catalog);
  }
  if (!light) {
    const problems = await sourceTestIdentityProblems(root, catalog, categories);
    if (problems.length) throw new Error(`SOURCE_TEST_IDENTITY_INVALID:\n${problems.join('\n')}`);
  }
  if(excludeSources.length){
    if(excludeSources.some(source=>!source||source.startsWith('--')))throw new Error('--exclude-source requires a source path');
    const unknown=excludeSources.filter(source=>!catalog.some(entry=>entry.source===source));
    if(unknown.length)throw new Error(`Unknown --exclude-source value(s): ${unknown.join(', ')}`);
    const excludedEntries=catalog.filter(entry=>excludeSources.includes(entry.source));
    catalog=catalog.filter(entry=>!excludeSources.includes(entry.source));
    const reason=excludeReason?.trim()||'Explicitly excluded by command-line selection';
    json(join(outputDir,'source-exclusions.json'),{schema_version:1,reason,sources:excludeSources.map(source=>({source,identities:excludedEntries.filter(entry=>entry.source===source).map(entry=>entry.id)}))});
    console.log(`Excluded sources: ${excludeSources.join(', ')} (${reason})`);
  } else if(excludeReason!==undefined) throw new Error('--exclude-reason requires at least one --exclude-source');
  catalog.push(...checks.filter(check=>categories.some(c=>check.tags.includes(`category:${c}`))).map(check=>({...check,source:'test/support/tagged/checks.mjs',sourceHash:fileDigest(readFileSync(join(root,'test/support/tagged/checks.mjs'))),runner:'command'})));
  // A source that declares `npu:required` or `model:real` is selected by the
  // policy that asks for that capability, so the identity carries the argv that
  // runs it: a selected entry without one would only fail when the plan is
  // executed. The `.py` workload runs on the NPU interpreter the environment
  // names, the `.ts` smoke through the API workspace's own tsx.
  for(const source of optInSources){
    const text=readFileSync(join(root,source),'utf8');
    catalog.push({id:`command:${source}`,source,sourceHash:fileDigest(text),runner:'command',command:optInCommand(source),tags:JSON.parse(text.match(/science-tags: (\[[^\n]+\])/)[1])});
  }
  const revision=spawnSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).stdout.trim();
  const {os:requestedOs,arch:requestedArch,...predicates}=query;
  const selector=dimensions.length?selectorFrom(predicates):`(${profile.selector})`+(slices[slice]?` and (${slices[slice]})`:'');
  // `os` and `arch` name the execution target rather than filter the tags: the
  // plan expands a multi-platform test into one instance per target, and the
  // selector is then evaluated on that concrete instance.
  targetArch ??= process.env.CI_TARGET_ARCH;
  const targets=dimensions.length
    ?(requestedOs??[profile.targets[0].os]).flatMap(os=>(requestedArch??[profile.targets[0].arch]).map(arch=>({os,arch})))
    :targetArch ? profile.targets.filter(t => t.arch === targetArch).map(t => ({ ...t }))
      : [profile.targets[0]];
  if (!targets.length) throw new Error(`Profile ${profileName} has no ${targetArch} target`);
  let plan=createPlan(catalog,{revision,selector:selector||'',targets,execution,...(dimensions.length?{}:{profile:profileName})});
  // Hyperbot supports research/literature fixtures via E2E_TASK_DELEGATION and
  // the offline literature API entrypoint. Keep dropping swarm-task identities
  // (actual Jiuwen MAIN/reviewer consumption) so those stay Jiuwen-only.
  if (execution.backend === 'hyperbot') {
    const kept = plan.entries.filter(entry => !(entry.requirements ?? []).includes('swarm-task'));
    if (kept.length !== plan.entries.length) {
      const dropped = plan.entries.length - kept.length;
      console.log(`Hyperbot plan: dropped ${dropped} swarm-task identities`);
      plan = subplan(plan, kept);
    }
  }
  if (slice === 'st' && !dimensions.length && ['pr', 'merge'].includes(profileName) && process.env.CI_ST_PATHS) {
    const paths = JSON.parse(process.env.CI_ST_PATHS);
    if (paths !== null) {
      if (!Array.isArray(paths) || paths.some(path => typeof path !== 'string')) throw new Error('Invalid CI_ST_PATHS');
      const { entries, ...selection } = selectMainSt(plan.entries, paths, await loadSourceTestMap(root), { repositoryRoot: root });
      json(join(outputDir, 'affected-selection.json'), { paths, selected: entries.map(entry => entry.key), ...selection });
      plan = subplan(plan, entries);
      console.log(`Affected ST: ${selection.groupCount}/${selection.budget} worker groups; ${selection.deferred.length} affected identities deferred to full ST`);
    }
  }
  if(needPW){
    // Pin the evaluator/input implementation independently of the candidate
    // product SHA so stored scores identify their judge/rubric version.
    const sources=[...globSync(['test/benchmarks/**/*.py','test/benchmarks/**/*.json','test/benchmarks/**/*.ts','test/benchmarks/**/*.mjs','test/helpers/*result.mjs','test/helpers/real-delivery.*','test/biomnibench-da-swarm.spec.ts','.ci/biomni-gate.mjs'],{cwd:root})].sort();
    const evaluatorRevision=fileDigest(sources.map(p=>p+'\n'+fileDigest(readFileSync(join(root,p)))).join('\n'));
    plan=subplan({...plan,evaluatorRevision},plan.entries);
  }
  if (combinationBrowser) {
    if (slice !== 'e2e' || (webUiSt && webUiSt !== 'none')) throw new Error('--combination-browser requires the mocked e2e slice');
    plan = subplan({ ...plan, suite: 'combination-browser' }, await combinationBrowserEntries(plan.entries, execution.backend));
  }
  if (slice === 'e2e' && webUiSt && webUiSt !== 'none') {
    plan = subplan({ ...plan, suite: 'web-ui-st' }, webUiStEntries(plan.entries, webUiSt));
  }
  // Manual validation biomni-cases → CI_BIOMNI_CASE_FILTER. Apply before realShards
  // so research-N indexes the filtered list (same keys/digest the account job expects).
  // Without this, workers re-slice the full L5 catalog and hit SHARD_IDENTITY_MISMATCH.
  if (slice === 'e2e-real' && process.env.CI_BIOMNI_CASE_FILTER?.trim()) {
    const { parseBiomniCaseFilter, applyBiomniCaseFilter } = await import('../../../.ci/real-matrix.mjs');
    const filterIds = parseBiomniCaseFilter();
    if (filterIds) {
      plan = applyBiomniCaseFilter(plan, filterIds);
      console.log(`Biomni case filter: ${filterIds.join(',')} (${plan.entries.length} identities)`);
    }
  }
  if (slice === 'e2e-real' && process.env.CI_REAL_CASE_FILTER?.trim()) {
    const { parseRealCaseFilter, applyRealCaseFilter } = await import('../../../.ci/real-matrix.mjs');
    const filterIds = parseRealCaseFilter();
    if (filterIds) {
      plan = applyRealCaseFilter(plan, filterIds);
      console.log(`Real case filter: ${filterIds.join(',')} (${plan.entries.length} identities)`);
    }
  }
  let selectedShard;
  if (slice === 'e2e') mockedShards(plan); // Reject unclassified cases even in a serial local run.
  if(shard){
    if(!['e2e','e2e-real'].includes(slice))throw new Error('--shard requires --slice e2e or e2e-real');
    const selected=(slice==='e2e' ? mockedShards(plan) : realShards(plan)).find(s=>s.name===shard);
    if(!selected)throw new Error(`Unknown ${slice} shard: ${shard}`);
    selectedShard=selected;
    plan=subplan(plan,plan.entries.filter(e=>selected.keys.includes(e.key)));
  }
  json(join(outputDir,'catalog.json'),catalog);json(join(outputDir,'plan.json'),plan);
  const asked=dimensions.length?`query ${dimensions.map(g=>`--${g} ${query[g].join(' --'+g+' ')}`).join(' ')}`:`profile ${profileName}, slice ${slice}`;
  console.log(`Frozen ${plan.entries.length} identities for ${asked}`);
  console.log(`selector=${selector||'(everything collected)'}; targets=${plan.targets.map(t=>`${t.os}/${t.arch}`).join(' ')}`);
  console.log(`digest=${plan.digest}; plan=${join(outputDir,'plan.json')}`);
  if(action==='list')return 0;
  const checked=await preflightPlan(plan);
  const requireSandbox=plan.entries.some(e=>e.tags.includes('sandbox:bubblewrap'));
  if(requireSandbox && spawnSync('bwrap',['--ro-bind','/','/','--dev','/dev','true'],{env,encoding:'utf8'}).status!==0)checked.problems.push({code:'BUBBLEWRAP_UNAVAILABLE'});
  if(!light && plan.entries.some(e=>e.tags.includes('category:ut')) && process.getuid?.()===0)checked.problems.push({code:'NON_ROOT_REQUIRED'});
  checked.ok=!checked.problems.length;json(join(outputDir,'preflight.json'),checked);
  const results=[], errors=checked.problems.map(p=>JSON.stringify(p));
  const coverageDir=join(outputDir,'coverage');
  if(coverage){rmSync(coverageDir,{recursive:true,force:true});mkdirSync(coverageDir,{recursive:true});}
  // Instrumentation reaches execution only: collection above, and the command
  // checks below, run exactly as they do without `--coverage`.
  const recording=coverage?coverageSetup(outputDir,coverageDir):null;
  // What this run owes the artifact: one lcov per Node worker process it ran,
  // which is two for a file whose `swarm:required` tests run apart from the rest.
  const owed={node:0};
  const retryHistory=[];
  if(checked.ok){
    const groups=planGroups(plan.entries);
    let peakWorkers=0;
    const timings=[],controller=new AbortController();
    const abort=()=>controller.abort();
    const aborted=new Promise((_,reject)=>controller.signal.addEventListener('abort',()=>reject(new Error('UT scheduling aborted')),{once:true}));
    aborted.catch(()=>{});
    process.once('SIGINT',abort);process.once('SIGTERM',abort);
    console.log(`Worker pool: ${workers}; available CPUs: ${availableParallelism()}; host memory GiB: ${(totalmem()/2**30).toFixed(1)}`);
    // JiuwenSwarm starts only for a plan that holds a test declaring it, and
    // beside the other groups rather than ahead of them: only a declaring
    // group waits for it. Every other group runs without its variables.
    const declaring=groups.filter(group=>group.resource===SWARM);
    // One instance per concurrent worker, and never more than the declaring
    // work can hold: an instance nobody takes still costs a process tree. An
    // instance has one tool server, so it serves one adapter and the adapter
    // one test at a time — which is why concurrency needs several instances
    // rather than several adapters on one. Each owns its registry, workspace,
    // adapter and port, so no two of them can become the same instance. Only
    // the ST slice starts more than one; UT's pool keeps the single instance
    // its own contract and evidence name, and the other slices run one worker.
    // Each instance's registry, workspace and adapter venv live under the
    // layer's runtime root (the run-layer owns deleting it), not directly under
    // CI_RUNTIME_DIR, which would leave several hundred MB per job behind.
    const swarmRuntimeRoot=process.env.SCIENCE_AGENT_DATA_DIR?.trim()||process.env.CI_RUNTIME_DIR||join(outputDir,'runtime');
    const swarmState=resolve(root,swarmRuntimeRoot,'swarm');
    const instanceCount=declaring.length?(slice==='st'?Math.min(workers,declaring.length):1):0;
    const instances=Array.from({length:instanceCount},(_,slot)=>({
      instance:`sd-st-${slot+1}`,log:join(outputDir,`swarm-${slot+1}.log`),readyMs:null,exitCode:null,
    }));
    const swarms=instances.map((record,slot)=>{
      const stateDir=join(swarmState,record.instance);
      const requested=Date.now();
      const swarm=startSwarm({root,log:record.log,env:{
        ...env,
        JIUWENSWARM_INSTANCE:record.instance,
        // The state directory the wrapper builds its adapter environment, log
        // and registry under; the registry is also the SDK's own HOME, so two
        // instances sharing one would be one instance with two names.
        CI_RUNTIME_DIR:stateDir,JIUWENSWARM_HOME:join(stateDir,'home'),
        // One pinned installation and one host: the wrappers take turns
        // provisioning and starting, so each instance binds its own
        // auto-allocated ports before the next one looks for its.
        CI_SWARM_START_LOCK:join(swarmState,'.jiuwenswarm-start.lock'),
      }});
      swarm.ready.then(()=>{record.readyMs=Date.now()-requested;},()=>{});
      return swarm;
    });
    const swarmTiming=instanceCount?{tests:declaring.reduce((n,group)=>n+group.entries.length,0),groups:declaring.length,instances}:null;
    if(instanceCount){
      console.log(`JiuwenSwarm: ${swarmTiming.tests} test(s) declare ${SWARM_TAG}; starting ${instanceCount} instance(s) for them (logs: ${instances.map(record=>record.log).join(', ')})`);
    }
    const isolated=withoutSwarm(env);
    const tasks=groups.map((group,index)=>({resource:group.resource,run:async slot=>{
      const {entries,source}=group;
      const project=group.runner==='python'?source.split('/')[1]:null;
      const parts=source.split('/');const cwd=['packages','services','apps'].includes(parts[0])?join(root,...parts.slice(0,2)):root;
      const held=group.resource===SWARM?instances[slot].instance:null;
      const label=held?`${source} [${SWARM_TAG} ${held}]`:source;
      const directory=join(outputDir,`group-${index+1}`);
      const instance=held?await Promise.race([swarms[slot].ready,aborted]):{};
      const startedAt=new Date();
      console.log(`Run ${index+1}/${groups.length}: ${label} (${entries.length})`);
      if(coverage&&!project)owed.node++;
      const workerEnv={...isolated,...instance,SCIENCE_DISCOVERY_DATA_DIR:join(directory,'runtime'),SCIENCE_AGENT_DATA_DIR:join(directory,'runtime')};
      const base=project?projectEnv(workerEnv,project):workerEnv;
      try {
        return await execute({root,cwd,plan:subplan(plan,entries),outputDir:directory,
          python:project?python(project):undefined,pytestPlugins:project?pythonPlugins[project]??[]:[],coverageDir:!project&&coverage?join(coverageDir,'node'):undefined,coverageName:group.name,
          nodeImports:['tsx'],env:recording?recording.env(base):base,timeoutMs:600_000,signal:controller.signal});
      } finally {
        const durationMs=Date.now()-startedAt.getTime();
        timings.push({group:label,index:index+1,runner:group.runner,resource:group.resource,...(held?{instance:held}:{}),startedAt,durationMs});
        console.log(`Done ${index+1}/${groups.length}: ${label} (${durationMs}ms)`);
      }
    }}));
    let completed;
    try {completed=await schedule(tasks,{workers,signal:controller.signal,onChange:active=>{peakWorkers=Math.max(peakWorkers,active);},pools:instanceCount?{[SWARM]:instanceCount}:{},deferResources:slice==='st'&&instanceCount>1});}
    finally {
      process.removeListener('SIGINT',abort);process.removeListener('SIGTERM',abort);
      await Promise.all(swarms.map(async(swarm,slot)=>{instances[slot].exitCode=await swarm.stop();}));
    }
    json(join(outputDir,'timing.json'),{workers,peakWorkers,availableCpus:availableParallelism(),hostMemoryBytes:totalmem(),swarm:swarmTiming,groups:timings.sort((a,b)=>a.index-b.index)});
    for(const item of completed){
      if(item.status==='fulfilled'){results.push(...item.value.results);errors.push(...item.value.problems);}
      else errors.push(`GROUP_EXECUTION_FAILED: ${item.reason?.message??item.reason}`);
    }
    if(controller.signal.aborted)errors.push('EXECUTION_ABORTED');
    for(const entry of plan.entries.filter(e=>e.runner==='command'&&!controller.signal.aborted)){
      // A selected command entry must carry the argv that runs it; reporting it
      // as an error keeps the case unverified instead of throwing mid-run.
      if(!Array.isArray(entry.command)||!entry.command.length){errors.push(`MISSING_COMMAND: ${entry.key}`);continue;}
      const [command,...argv]=entry.command;const code=await run(command,argv,isolated,commandLogPath(outputDir,entry.id));
      results.push({key:entry.key,outcome:code?'FAIL':'PASS',actualTarget:entry.target});
    }
    const lanes=[];
    if(slice==='e2e'){
      // The local unsharded entry point still owes the same isolation contract
      // as the CI matrix. The standard-config job also has separate fresh and
      // global execution batches because Playwright owns file collection order;
      // a dedicated first stack is the enforceable pristine-library boundary.
      // When CI_E2E_LOCAL_CONCURRENCY is 2 or more (standard-config/standard-journeys),
      // independent spec-file subsets run on disjoint local stacks in parallel.
      const localConcurrency=mockedLocalConcurrency(process.env.CI_E2E_LOCAL_CONCURRENCY??'1');
      lanes.push(...mockedExecutionLanes(plan,localConcurrency));
      if(lanes.length>1){
        console.log(`Mocked E2E lanes: ${lanes.length} concurrent isolated stacks (${lanes.map((lane,slot)=>`slot-${slot}:${lane.map(b=>`${b.key}(${b.entries.length})`).join('+')}`).join(', ')})`);
      }
    } else {
      const batches=new Map();
      for(const entry of plan.entries.filter(e=>e.runner==='playwright')) {
        const group=entry.tags.includes('model:real')?'real':'mocked';
        const fixture=entry.tags.find(tag=>tag.startsWith('fixture:'))?.split(':')[1]??'standard';
        const key=`${group}-${fixture}`;
        const batch=batches.get(key)??{group,fixture,key,entries:[],checks:[]};batch.entries.push(entry);batches.set(key,batch);
      }
      if(batches.size)lanes.push([...batches.values()]);
    }
    const runtimeBase=resolve(root,process.env.CI_RUNTIME_DIR??join(outputDir,'e2e-runtime'));
    const swarmStartLock=lanes.length>1?join(runtimeBase,'.jiuwenswarm-start.lock'):undefined;
    // One browser run of one batch. run-e2e.sh keeps writing its stack log,
    // journey reports and Playwright output where every reader already looks
    // for them — `<results>/e2e/` — while the frozen plan and its accounting
    // stay in this slice's own directory beside them. Every attempt keeps its
    // own evidence directory, so a retry never erases the attempt it repeats.
    const browserRun=async(batch,planPath,reportPath,instance,slot=0)=>{
      const slotEnv=lanes.length>1
        ? mockedSlotEnvironment(slot,{swarmStartLock,viteCacheDir:join(runtimeBase,batch.key,'vite-cache')})
        : {};
      const code=await run('bash',['.ci/run-e2e.sh',batch.group],{...env,...slotEnv,CI_E2E_PREPARED:'1',CI_E2E_BROWSERS_DIR:env.PLAYWRIGHT_BROWSERS_PATH,
        CI_RESULTS_DIR:join(process.env.CI_RESULTS_DIR?resolve(process.env.CI_RESULTS_DIR):outputDir,instance),
        CI_RUNTIME_DIR:join(runtimeBase,batch.key),
        ...batchLaunchEnvironment(batchLaunchConfig(batch, slice)),JIUWENSWARM_INSTANCE:`sd-e2e-${instance}`,
        SCIENCE_TAG_PLAN:planPath,SCIENCE_TAG_PW_REPORT:reportPath},join(outputDir,`e2e-${instance}-driver.log`),root,{echo:true});
      return {code,data:existsSync(reportPath)?JSON.parse(readFileSync(reportPath)):undefined};
    };
    const laneOutcomes=await Promise.all(lanes.map(async(lane,slot)=>{
      const settled=[];
      for(const batch of lane){
        const key=batch.key;
        const report=join(outputDir,`playwright-${key}-results.json`);rmSync(report,{force:true});
        const batchPlan=join(outputDir,`playwright-${key}-plan.json`);json(batchPlan,subplan(plan,batch.entries));
        const first=await browserRun(batch,batchPlan,report,key,slot);
        settled.push({key,batch,first});
      }
      return settled;
    }));
    for(const {key,batch,first} of laneOutcomes.flat()){
      let batchResults=first.data?.results??[];
      // Only daily and release profiles retry failed cases. Merge and PR gates
      // keep their first failure as the final result.
      const retryEnabled = shouldRetryFailedCases(profileName);
      const failed = retryEnabled ? retryableCaseFailures(batchResults) : [];
      const repeatEntries = failed.map(r => batch.entries.find(e => e.key === r.key)).filter(Boolean);
      let repeated = new Map();
      let retryReport;
      if (repeatEntries.length) {
        const repeatPlan=join(outputDir,`playwright-${key}-retry-plan.json`);json(repeatPlan,subplan(plan,repeatEntries));
        const repeatReport=join(outputDir,`playwright-${key}-retry-results.json`);rmSync(repeatReport,{force:true});
        console.log(`Repeating ${repeatEntries.length} failed case(s): ${repeatEntries.map(e => e.id).join(', ')}`);
        const retryInstance = `${key}-retry`;
        const retryResultsPath = join(
          process.env.CI_RESULTS_DIR ? resolve(process.env.CI_RESULTS_DIR) : outputDir,
          retryInstance,
        );
        const retryLogPath = join(outputDir, `e2e-${retryInstance}-driver.log`);
        const retryCode = await runIsolatedRetry(isolatedRetryConfig({
          repositoryRoot: root,
          outputDir,
          resultsPath: retryResultsPath,
          planPath: repeatPlan,
          reportPath: repeatReport,
          logPath: retryLogPath,
          instance: retryInstance,
          batch,
          backend: execution.backend,
          slice,
        }));
        const again = {
          code: retryCode,
          data: existsSync(repeatReport) ? JSON.parse(readFileSync(repeatReport)) : undefined,
        };
        retryReport=again.data;
        const retryAudit = retryProblem({ code: again.code, reported: again.data });
        if(retryAudit) errors.push(retryAudit);
        repeated=new Map((again.data?.results??[]).map(r=>[r.key,r]));
        if(again.data?.errors?.length) console.log(`Case retry reported: ${again.data.errors.join('; ')}`);
        for (const firstAttempt of failed) {
          const secondAttempt = repeated.get(firstAttempt.key);
          const recovered = secondAttempt?.outcome === 'PASS';
          retryHistory.push({
            key: firstAttempt.key,
            firstOutcome: firstAttempt.outcome,
            ...(firstAttempt.providerFault ? { firstProviderFault: firstAttempt.providerFault } : {}),
            secondOutcome: secondAttempt?.outcome ?? null,
            recovered,
            passed_after_retry: recovered,
          });
        }
        batchResults=batchResults.map(r => {
          const secondAttempt=repeated.get(r.key);
          if (!secondAttempt) return r;
          return {
            ...secondAttempt,
            retriedAfterRetry: true,
            ...(r.providerFault ? { retriedAfterProviderFault: true } : {}),
            passed_after_retry: secondAttempt.outcome === 'PASS',
            firstAttempt: {
              outcome: r.outcome,
              ...(r.providerFault ? { providerFault: r.providerFault } : {}),
              ...(typeof r.durationMs === 'number' ? { durationMs: r.durationMs } : {}),
            },
          };
        });
      }
      const firstFailureKeys=new Set(failed.map(r => r.key));
      const recoveredKeys=new Set(retryHistory.filter(r => r.recovered).map(r => r.key));
      const firstFailuresRecovered=firstFailureKeys.size > 0
        && [...firstFailureKeys].every(key => recoveredKeys.has(key));
      if(first.data) errors.push(...first.data.errors);
      if(!first.data) errors.push('PLAYWRIGHT_REPORT_MISSING');
      const firstWorkerFailureRecovered=first.code !== 0
        && firstFailureKeys.size > 0
        && firstFailuresRecovered
        && retryReport !== undefined
        && !(first.data?.errors?.length);
      const providerFaultOnlyWorkerFailure = isProviderFaultOnlyWorkerFailure(first.code, first.data?.results);
      if(first.code&&!firstWorkerFailureRecovered&&!providerFaultOnlyWorkerFailure)errors.push(`PLAYWRIGHT_WORKER_FAILED: ${first.code}`);
      results.push(...batchResults);
    }
  }
  const summary=verifyResults(plan,results,errors);
  summary.retryHistory=retryHistory;
  json(join(outputDir,'summary.json'),summary);
  if(coverage){
    const python=await pythonCoverage(coverageDir,recording,env,outputDir);
    // The artifact describes itself: which plan it measured, how that run went,
    // and which Python processes it started. A report built from it later does
    // not have to trust anything else.
    const lcov=existsSync(join(coverageDir,'node'))?readdirSync(join(coverageDir,'node')).filter(f=>f.endsWith('.lcov')).length:0;
    json(join(coverageDir,'manifest.json'),{schema_version:2,revision:plan.revision,profile:dimensions.length?null:profileName,slice,
      selector:plan.selector,targets:plan.targets,plan_digest:plan.digest,status:summary.status,planned:summary.planned,
      collected:summary.collected,executed:summary.executed,passed:summary.passed,failed:summary.failed,skipped:summary.skipped,
      blocked:summary.blocked,notExecuted:summary.notRun,not_run:summary.notRun,provider_fault:summary.providerFaults,
      node:{lcov,expected:owed.node},python});
    console.log(`Coverage: ${lcov} Node test file(s); Python ${python.processes.started} process(es) started, ${python.processes.measured} measured, report ${python.report?'written':'none'} -> ${coverageDir}`);
  }
  console.log(JSON.stringify({status:summary.status,planned:summary.planned,collected:summary.collected,executed:summary.executed,passed:summary.passed,failed:summary.failed,skipped:summary.skipped,blocked:summary.blocked,notExecuted:summary.notRun,not_run:summary.notRun,provider_fault:summary.providerFaults,outputDir}));
  return summary.exitCode;
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)main().then(code=>{process.exitCode=code;}).catch(e=>{console.error(e.stack);process.exitCode=1;});
