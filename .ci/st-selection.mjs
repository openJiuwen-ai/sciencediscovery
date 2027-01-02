// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { planGroups } from '../test/support/tagged/scheduler.mjs';
import { buildDependencyGraph } from './dependency-graph.mjs';

const targetGroups = 15;
const maximumGroups = 20;
const defaultMaximumSelectedGroups = 35;
function maxSelectedGroups(envValue = process.env.CI_ST_MAX_GROUPS) {
  if (!envValue?.trim()) return defaultMaximumSelectedGroups;
  if (!/^[1-9][0-9]*$/u.test(envValue.trim())) throw new Error(`Invalid CI_ST_MAX_GROUPS: ${envValue}`);
  return Number(envValue.trim());
}
const mainSmoke = 'test/api/agent_loop_smoke.ts';
const sharedRuntime = /^(?:jiuwen_swarm\/|services\/adapter\/|scripts\/(?:jiuwenswarm\.mjs|swarm-patches\.py|with-jiuwenswarm\.sh)$|scripts\/lib\/|packages\/tools\/src\/(?:tool-visibility|deferred-tools)\.ts$)/u;
const domainRoutes = [
  {
    source: /^(?:vendor\/hyperbot\/|config\/hyperbot\/|services\/api\/src\/agent-run\/(?:hyperbot-|create-agent-run\.ts$)|test\/helpers\/(?:hyperbot-runtime\.mjs|agent-(?:api|artifact)-fixture\.ts)$)/u,
    matches: entry => entry.backend === 'hyperbot' && entry.tags.includes('agent:required'),
  },
  {
    source: /^services\/launcher\/src\/(?!.*\.(?:test|st\.test)\.[cm]?[jt]sx?$).+\.[cm]?[jt]sx?$/u,
    matches: entry => /^(?:services\/launcher\/src\/|services\/api\/src\/launcher-)/u.test(entry.source),
  },
  {
    source: /^(?:application\/scripts\/lib\/|application\/src\/(?:bootstrap|main|stack|config|direct-execution|ports)\.[cm]?[jt]sx?$)/u,
    matches: entry => /^(?:application\/test\/|services\/launcher\/src\/(?:payload-|serve-))/u.test(entry.source),
  },
  {
    source: /^vendor\/hyperbot\//u,
    matches: entry => !entry.tags.includes('swarm:required')
      && /(?:hyperbot|agent_loop|launcher|serve|bootstrap)/u.test(entry.source),
  },
];
const toolchain = /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|uv\.lock|tsconfig\.base\.json)$/u;
const testSource = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|\/tests\/test_[^/]+\.py$|^test\/|^reports\/)/u;
const featureNoise = new Set(['api', 'src', 'test', 'tests', 'system', 'swarm', 'index', 'types', 'config', 'fixture', 'fixtures', 'service', 'services', 'packages', 'utils', 'main']);
const features = value => new Set(value.replace(/([a-z0-9])([A-Z])/gu, '$1-$2').toLowerCase().split(/[^a-z0-9]+/u)
  .map(word => word.replace(/s$/u, '')).filter(word => word.length >= 3 && !featureNoise.has(word) && !featureNoise.has(`${word}s`)));
const overlaps = (left, right) => [...left].filter(word => right.has(word)).length;
const under = (path, prefix) => path === prefix || path.startsWith(`${prefix}/`);
const component = path => path.match(/^(?:(?:services|packages|apps)\/[^/]+|application)(?=\/)/u)?.[0];

export function selectMainSt(entries, paths, sourceMap, { repositoryRoot, dependencyGraph } = {}) {
  const changed = new Set(paths);
  const mappings = new Map();
  for (const row of sourceMap.entries.filter(row => changed.has(row.source))) {
    for (const test of row.tests.filter(test => test.layer === 'st')) {
      const key = test.identity ?? test.source;
      mappings.set(key, Math.min(mappings.get(key) ?? Infinity, row.risk === 'P0' ? 2 : 3));
    }
  }
  const graph = dependencyGraph ?? (repositoryRoot ? buildDependencyGraph(repositoryRoot, [...new Set(entries.map(entry => entry.source))], { changedPaths: paths }) : null);
  const directImportImpacted = new Set();
  const transitiveImportImpacted = new Set();
  if (graph) {
    const directMap = graph.directImports ?? graph.reverseImports;
    const transitiveMap = graph.transitiveImports;
    for (const path of paths) {
      for (const testSourcePath of directMap?.get(path) ?? []) directImportImpacted.add(testSourcePath);
      for (const testSourcePath of transitiveMap?.get(path) ?? []) transitiveImportImpacted.add(testSourcePath);
    }
  }
  const touched = paths.filter(path => !testSource.test(path));
  const changedSources = touched.filter(path => component(path)).map(path => ({ component: component(path), words: features(path.split('/').slice(2).join('/')) }));
  const dependentComponents = new Set();
  if (graph?.workspaceDependents) {
    for (const changedSource of changedSources) {
      for (const depComp of graph.workspaceDependents.get(changedSource.component) ?? []) {
        dependentComponents.add(depComp);
      }
    }
  }
  const runtimeChanged = touched.some(path => sharedRuntime.test(path));
  const activeDomains = domainRoutes.filter(rule => paths.some(path => rule.source.test(path)));
  const harnessChanged = touched.some(path => toolchain.test(path) || /^\.ci\/(?:st-selection|run-layer|tier-policy|dependency-graph)\.mjs$|^\.github\/workflows\/ci\.yml$/u.test(path))
    || paths.some(path => path.startsWith('test/support/tagged/'));
  const ranked = planGroups(entries).map((group, index) => {
    let rank = Infinity;
    let similarity = 0;
    let reason = 'unrelated';
    const consider = (candidateRank, candidateReason) => {
      if (candidateRank < rank) {
        rank = candidateRank;
        reason = candidateReason;
      }
    };
    for (const entry of group.entries) {
      const entryComp = component(entry.source);
      const score = Math.max(0, ...changedSources.filter(changedSource => entryComp === changedSource.component)
        .map(changedSource => overlaps(features(entry.source.split('/').slice(2).join('/')), changedSource.words)));
      const depScore = dependentComponents.has(entryComp)
        ? Math.max(0, ...changedSources.map(changedSource => overlaps(features(entry.source.split('/').slice(2).join('/')), changedSource.words)))
        : 0;
      similarity = Math.max(similarity, score, depScore);
      const mappedRank = Math.min(mappings.get(entry.id) ?? Infinity, mappings.get(entry.source) ?? Infinity);
      if (entry.source === mainSmoke) consider(0, 'smoke');
      else if (changed.has(entry.source)) consider(1, 'changed-test');
      else if (mappedRank === 2) consider(2, 'p0-map');
      else if (directImportImpacted.has(entry.source)) consider(3, 'direct-import');
      else if (mappedRank === 3) consider(3, 'mapped-test');
      else if (transitiveImportImpacted.has(entry.source)) consider(4, 'transitive-import');
      else if (activeDomains.some(rule => rule.matches(entry))) consider(4, 'domain-route');
      else if (depScore > 0) consider(5, 'workspace-dep');
      else if (score > 0) consider(6, 'feature-similarity');
      else if ((runtimeChanged && group.resource) || dependentComponents.has(entryComp)) consider(7, runtimeChanged && group.resource ? 'shared-runtime' : 'workspace-dep');
      else if (changedSources.some(changedSource => entryComp === changedSource.component) || harnessChanged) consider(8, harnessChanged ? 'harness' : 'same-component');
    }
    return { group, rank, reason, similarity, index };
  }).filter(item => Number.isFinite(item.rank))
    .sort((a, b) => a.rank - b.rank || b.similarity - a.similarity || a.index - b.index);

  const maximumSelectedGroups = maxSelectedGroups();
  const requiredGroups = ranked.filter(item => item.rank <= 2).length;
  const prioritizedGroups = ranked.filter(item => item.rank <= 4).length;
  // Smoke, directly edited tests, and explicit P0 source-test-map entries (rank <= 2)
  // are never dropped; direct/transitive imports, domains, and heuristics fill the
  // remaining budget up to the configured ceiling (35 groups by default).
  const heuristicBudget = Math.max(targetGroups, prioritizedGroups);
  const budget = requiredGroups > maximumSelectedGroups
    ? requiredGroups
    : Math.min(maximumSelectedGroups, Math.max(Math.min(maximumGroups, heuristicBudget), requiredGroups, Math.min(prioritizedGroups, maximumSelectedGroups)));
  const budgetReason = requiredGroups > maximumSelectedGroups ? 'required-groups-exceeded-ceiling' : 'within-ceiling';
  const selectedItems = ranked.slice(0, budget);
  const deferredItems = ranked.slice(budget);
  const selected = new Set(selectedItems.flatMap(item => item.group.entries.map(entry => entry.key)));
  const planned = entries.filter(entry => selected.has(entry.key) || entry.runner === 'command');
  const groups = planGroups(planned);
  const deferred = new Set(deferredItems.flatMap(({ group }) => group.entries.map(entry => entry.key)));
  return {
    entries: planned,
    groupCount: groups.length,
    budget,
    budgetReason,
    requiredGroups,
    affectedGroups: ranked.length,
    selectedDetails: selectedItems.map(item => ({ group: item.group.name, rank: item.rank, reason: item.reason })),
    deferredDetails: deferredItems.map(item => ({ group: item.group.name, rank: item.rank, reason: item.reason })),
    deferred: [...deferred],
    unrelated: entries.filter(entry => !selected.has(entry.key) && entry.runner !== 'command' && !deferred.has(entry.key)).map(entry => entry.key),
    graphStats: graph?.stats ?? null,
  };
}

export const stSuiteNames = {
  'api-reviewer': 'API Reviewer', 'agent-runner': 'Agent Runner', 'research-mcp': 'Research MCP', 'data-ci': 'Data/CI',
};
const drivers = {
  'api-reviewer': ['test/api/run_st_api_reviewer.mjs', 'test/api/st-api-reviewer.manifest.json'],
  'agent-runner': ['services/runner/test/agent-runner-st.legacy.ts'],
  'research-mcp': ['.ci/st-research-mcp.legacy.mjs'],
  'data-ci': ['.ci/st-data-ci.legacy.mjs'],
};

function anchorPaths(anchor = '') {
  return anchor.replace(/([\w./-]+\/)\{([^{}]+)\}/gu, (_, prefix, names) =>
    names.split(',').map(name => prefix + name.trim()).join(';'))
    .match(/(?:apps\/|services\/|packages\/|application\/|vendor\/|test\/|scripts\/|\.ci(?:\/|\b))[\w./-]*/gu) ?? [];
}

export function selectLegacySt(paths, inventory, assignments) {
  const registryChanged = paths?.some(path => /^test\/st-case-registry\/st-(?:inventory|branch-map)\.json$/u.test(path));
  const runtimeChanged = paths?.some(path => sharedRuntime.test(path));
  const versionsChanged = paths?.some(path => toolchain.test(path));
  return Object.entries(stSuiteNames).flatMap(([suite, name]) => {
    const all = paths === null || registryChanged || versionsChanged || (runtimeChanged && suite !== 'data-ci')
      || paths.some(path => drivers[suite].includes(path));
    const ids = all ? 'all' : inventory.filter(entry => assignments[entry.id] === suite && paths.some(path => {
      const anchors = anchorPaths(entry.anchor);
      return anchors.some(anchor => path === anchor || (!testSource.test(path) && under(path, anchor)));
    })).map(entry => entry.id).sort();
    return ids.length ? [{ suite, name, ids: ids === 'all' ? ids : JSON.stringify(ids) }] : [];
  });
}

export function filterStIds(entries, selection = process.env.CI_ST_CASE_IDS) {
  if (!selection || selection === 'all') return entries;
  const ids = JSON.parse(selection);
  const known = new Set(entries.map(entry => typeof entry === 'string' ? entry : entry.id));
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => !known.has(id))) {
    throw new Error('Invalid ST case selection: expected unique IDs from the suite registry');
  }
  const selected = new Set(ids);
  return entries.filter(entry => selected.has(typeof entry === 'string' ? entry : entry.id));
}

const desktopDir = 'apps/desktop/e2e/';
// Shared Desktop orchestration, API, and i18n modules shape requests and
// rendering across many black-box mocked specs, so edits there require the
// full mocked suite instead of filename/domain heuristics.
const desktopCore = /^apps\/desktop\/src\/(?:App\.tsx|app\/use-workspace\.ts|api\/(?:client|sessions|types)\.ts|text\.ts|text\/.+)$/u;
const systemSlices = ['main', 'git', 'skills'];

export function desktopSystemSlice(name) {
  if (!/^system-[\w-]+\.spec\.ts$/u.test(name)) return null;
  // Installed-client suites (system-p[0-9]*.spec.ts) run under installed.config.ts
  // and are ignored by system.config.ts, so keep them out of system slices.
  if (/^system-p\d+[\w-]*\.spec\.ts$/u.test(name)) return null;
  if (name === 'system-git-swarm.spec.ts') return 'git';
  if (name === 'system-swarm-skill-editor.spec.ts') return 'skills';
  return 'main';
}
const desktopDomains = [
  /artifact|attachment|preview|workbook|document|upload|turn.file/iu,
  /account|auth|sign.in|onboarding|credits/iu,
  // First-run setup saves a provider/model and renders the selected model in
  // the composer. Filename similarity alone misses that cross-feature flow.
  /setup|models?|provider|composer/iu,
  /composer|conversation|message|interrupted|stream|tool.details|compact|chat/iu,
  /evolv/iu, /idea/iu, /git/iu, /skills?/iu, /mcp/iu, /reviewer|research.package|research.views/iu,
  /runner|execution|sandbox|environments|remote.host|key.browser|readiness/iu,
  /permissions?|transfer.approval/iu, /models?|provider|subagent/iu, /network|prox|web.search|web.settings/iu,
  /project|session|archive|workspace/iu, /quota|usage/iu, /settings|configuration/iu,
  /search|error.toast/iu, /panel|layout|navigation/iu, /memory/iu, /feedback/iu,
];

export function selectDesktopSt(
  paths,
  availableSpecs = readdirSync(new URL(`../${desktopDir}`, import.meta.url)),
  { repositoryRoot = fileURLToPath(new URL('..', import.meta.url)), dependencyGraph } = {},
) {
  const specFiles = availableSpecs.filter(name => /^(?!(?:native-|macos-|client-electron-manifest\.spec\.ts$|system-p\d+[\w-]*\.spec\.ts$))[\w-]+\.spec\.ts$/u.test(name)).sort();
  const allSystem = systemSlices.filter(slice => specFiles.some(name => desktopSystemSlice(name) === slice))
    .map(slice => ({ slice, specs: 'all' }));
  if (paths === null) return { mocked: 'all', system: allSystem };
  const allMocked = paths.some(path => [
    `${desktopDir}fixtures.ts`, `${desktopDir}playwright.config.ts`, 'apps/desktop/e2e-real/support.ts',
    'apps/desktop/e2e-real/playwright.config.ts', '.ci/run-desktop-e2e.mjs', 'test/sync-e2e.mjs',
  ].includes(path) || desktopCore.test(path) || toolchain.test(path));
  const allSystemAffected = paths.some(path => [
    `${desktopDir}system-fixture.ts`, `${desktopDir}system.config.ts`, '.ci/run-desktop-e2e.mjs', 'test/sync-e2e.mjs',
  ].includes(path) || toolchain.test(path) || sharedRuntime.test(path));
  const graph = dependencyGraph ?? (repositoryRoot && paths.length
    ? buildDependencyGraph(repositoryRoot, specFiles.map(name => desktopDir + name), {
      requireBabel: false, includeTransitive: false,
    })
    : null);
  const graphImpacted = new Set();
  if (graph?.directImports) {
    for (const path of paths) {
      for (const specPath of graph.directImports.get(path) ?? []) graphImpacted.add(specPath);
    }
  }
  const direct = new Set(paths.filter(path => path.startsWith(desktopDir)));
  // Reviewer also opens Specialists through shared navigation. Its filename
  // cannot express that dependency on the rail/settings container.
  const reviewerNavigationChanged = paths.some(path => [
    'apps/desktop/src/App.tsx', 'apps/desktop/src/views/Rail.tsx',
    'apps/desktop/src/views/SystemSettingsDialog.tsx', `${desktopDir}capability-navigation.ts`,
  ].includes(path));
  const desktopSources = paths.filter(path => /^(?:apps\/desktop\/|application\/)/u.test(path) && !path.includes('/e2e') && !testSource.test(path));
  const productSources = paths.filter(path => !testSource.test(path) && /^(?:services\/(?:api|runner|evolve|memory-graph|launcher|gateway|paper|adapter)\/|packages\/|vendor\/hyperbot\/)/u.test(path));
  const impacted = (name, sources) => {
    const feature = name.replace(/^(?:system-)?(?:swarm-)?/u, '').replace(/\.spec\.ts$/u, '');
    return sources.some(source => {
      const relevant = source.replace(/^(?:apps\/desktop|application|services\/api)\/(?:src\/)?/u, '');
      return overlaps(features(feature), features(relevant.split('/').at(-1))) > 0
        || desktopDomains.some(domain => domain.test(feature) && domain.test(relevant));
    });
  };
  const mocked = specFiles.filter(name => !desktopSystemSlice(name) && (direct.has(desktopDir + name)
    || graphImpacted.has(desktopDir + name)
    || (name === 'reviewer.spec.ts' && reviewerNavigationChanged)
    || impacted(name, desktopSources) || (name === 'ui-st-smoke.spec.ts' && desktopSources.length))).map(name => desktopDir + name);
  const system = specFiles.filter(name => desktopSystemSlice(name) && (direct.has(desktopDir + name)
    || graphImpacted.has(desktopDir + name)
    || impacted(name, [...desktopSources, ...productSources])
    || (name.includes('git') && direct.has(`${desktopDir}git-protocol-fixture.ts`))
    || (name.includes('skill') && direct.has(`${desktopDir}skill-adapter.fixture.ts`))
    || (name.includes('evolve') && direct.has(`${desktopDir}evolve-history.fixture.ts`))
    || (name.includes('research') && direct.has(`${desktopDir}owned-research.fixture.ts`))
    || (name === 'system-readiness.spec.ts' && (desktopSources.length || paths.includes('services/api/src/server.ts')))));
  return { mocked: allMocked ? 'all' : mocked.length ? JSON.stringify(mocked) : 'none', system: allSystemAffected ? allSystem : systemSlices.flatMap(slice => {
    const specs = system.filter(name => desktopSystemSlice(name) === slice).map(name => desktopDir + name);
    return specs.length ? [{ slice, specs: JSON.stringify(specs) }] : [];
  }) };
}
