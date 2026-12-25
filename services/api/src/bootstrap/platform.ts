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

import { ExecutionRouter } from "@sciencediscovery/execution-router";
import { createIdeaResearchClient } from "../idea-tree/research.js";
import { resolve } from "node:path";

import { McpSourceCatalog, type McpTransportClient } from "@sciencediscovery/data-source";
import { SourceOutages } from "@sciencediscovery/data-source";
import { RemoteComputeClient } from "@sciencediscovery/executor";
import { isLoopback } from "@sciencediscovery/network";
import { createIdeaTreeAuthorityRegistry, type IdeaTreePersistence } from "@sciencediscovery/idea-tree";
import { ideaTreeRepositoryForSession } from "../idea-tree/python-client.js";
import { createMcpSourceRegistry } from "@sciencediscovery/mcp-sources";
import { createPluginScope } from "@sciencediscovery/plugin-sdk";
import { builtinMcpSourcePlugins } from "@sciencediscovery/mcp-sources/plugin";
import { CustomMcpServers } from "../mcp/custom-servers.js";
import { createLlmWikiReadiness } from "../mcp/llm-wiki-readiness.js";
import { shortErrorMessage } from "@sciencediscovery/operational-logging";
import { reviewerLog } from "@sciencediscovery/provenance";
import type {
  EvolveGoal, EvolveRunProposal, ModelsDevPayload, ResolvedProxy,
} from "@sciencediscovery/schema";
import { isEvolveRunActive } from "@sciencediscovery/schema";

import { apiLog, configureApiLogging } from "../logging.js";
import { MemoryGraphClient, MemoryGraphSink, mgLog } from "@sciencediscovery/memory";
import { GovernedDownloadManager } from "@sciencediscovery/artifact-manager";
import { McpGovernanceBroker } from "@sciencediscovery/data-source";
import { McpNodeClient } from "../mcp/node-client.js";
import { PaperService } from "../papers.js";
import { PermissionDecisionQueue } from "@sciencediscovery/governance";
import { ProvenanceRecorder } from "@sciencediscovery/provenance";
import { RunnerClient } from "@sciencediscovery/executor";
import { CasStore, VersionStore } from "@sciencediscovery/cas";
import { storeEvolutionInput } from "../evolution/workspace-input.js";
import { CandidateSources } from "../evolution/candidates.js";
import { RunTokenRegistry } from "../evolution/llm-proxy.js";
import { EvolveOrchestrator } from "../evolution/orchestrator.js";
import { EvolveAvailability } from "../evolution/availability.js";
import { CaseIndexService, DisabledCaseIndex, FileCaseIndex } from "../research-case-index.js";
import { PersistentHistoryMappingStore } from "../research-history-mapping.js";
import { cleanupEvolveDesignMemoryScopes } from "../evolution/design-memory-cleanup.js";
import {
  createNativeHistoryAdapters,
  createNativeHistoryRunner,
  nativeHistoryConfigFromEnv,
  nativeHistoryEnabled,
} from "../research-history-native.js";
import { TurnObservations } from "../turn-observations.js";
import type { CaseRecallAugmenter } from "../research-cases.js";
import { HttpEmbeddingBackend, SemanticCaseIndex, SemanticRecall } from "../research-case-semantic.js";
import { retireEmbeddingScopes, scheduleResearchCaseReconcile } from "../research-cases.js";
import { EvolveSidecarClient } from "../evolution/sidecar.js";
import { EvolutionStore } from "../evolution/store.js";
import { probeEvolveSandbox } from "../evolution/sandbox.js";
import { describeEvolveBudget, resolveEvolveThinking } from "../evolution/call-budget.js";
import { endpointCanDisableThinking } from "../evolution/model-thinking.js";
import { startProposedRun, summariseRun } from "../evolution/proposal.js";
import { stopEvolveRunForSession } from "../evolution/stop-run.js";
import { readEvolveDirection } from "@sciencediscovery/schema";
import { evolveSummaryMarkdown, publishMeasuredDesign, registerEvolveSummary, registerStagedDesigns } from "../evolution/design-artifacts.js";
import { isEvolveCommand, evolveCommandApprovesUnisolated } from "@sciencediscovery/evolve";
import type { EvolveRuntimeFactory } from "../runs/index.js";
import { ensureConnectorContinuation, publishApprovalModeChange, recoverSessionRuns, registerCaseIndex, scheduleSessionRuns } from "../runs/index.js";
import type { SkillLibraryCatalog } from "../skill-library-catalog.js";
import { SkillCatalog } from "@sciencediscovery/specialist";
import { isRunnableQueuedRun, SessionStore } from "../store.js";
import { NativeWebProviderClient, WebBroker } from "@sciencediscovery/data-source";
import { nativeConfigurationChoiceRecord } from "../configuration/native-choices.js";
import type { ServerConfig } from "./config.js";
import type { PackageCapacity } from "../research-package-preflight.js";

export interface ApiServerDependencies {
  /** Embedding/test seam: exercise governed Web tools without contacting a live search engine. */
  webProvider?: NativeWebProviderClient;
  disabledConnectorPlugins?: readonly string[];
  connectorFetch?: typeof fetch;
  /** Test seam: resolve the model catalog from a fixture instead of models.dev. */
  fetchModelCatalog?: (options: { proxy?: ResolvedProxy; url: string }) => Promise<ModelsDevPayload>;
  /** Test seam: resolve usage display exchange rates without touching the network. */
  fetchUsageExchangeRate?: typeof fetch;
  /** Test/embedding seam. Production uses the Python tree service. */
  ideaTreeRepository?: (scope: { projectId: string; sessionId: string }) => IdeaTreePersistence;
  /** Test seam: drive MCP through a stub transport instead of live servers. */
  mcpTransport?: McpTransportClient;
  /** Test seam: exercise remote-host HTTP flows without connecting to a real SSH machine. */
  remoteCompute?: RemoteComputeClient;
  /** Test/embedding seam: read bundled Skill packages from this repository root
   *  instead of the running checkout. */
  repositoryRoot?: string;
  /** Test seam: keep package HTTP tests independent of the host volume's free space.
   *  A case can also swap it to prove which routes charge disk and which only write
   *  the response. */
  measureResearchPackageCapacity?: (dataDir: string) => Promise<PackageCapacity>;
  /** Test seam: shorten the boot companions' settle delays (production: 10 s for the
   *  model-secret-key warm, 2 s for the first MCP catalog refresh) so a case can close
   *  the server while one is in flight without waiting seconds for it. */
  bootModelSecretKeyWarmDelayMs?: number;
  bootCatalogRefreshDelayMs?: number;
  /** Test seam: replace the boot model-secret-key resolution (default `modelSecretKey`)
   *  so a case can hold it in flight across a close and observe its key-file write. */
  bootModelSecretKey?: (path: string) => Promise<unknown>;
  /** Test/embedding seam: use an already-constructed store (e.g. to inject a
   *  deletion/journal failure at the HTTP boundary). */
  sessionStore?: SessionStore;
  /** Test seam: replace the derived case index (its switch, backend, or both). */
  caseIndex?: CaseIndexService;
  /** Test seam: replace the turn-observation store. */
  turnObservations?: TurnObservations;
  /** Test seam: synthetic sequence/structure adapters. Production leaves native channels unverified. */
  historyAdapters?: Partial<Record<"sequence" | "structure", import("../research-history-query.js").HistoryChannelAdapter>>;
  /** Optional semantic recall channel (T07). Absent leaves recall on text alone. */
  caseRecallAugmenter?: CaseRecallAugmenter;
}

async function initializeComponent<T>(component: string, operation: () => Promise<T>): Promise<T> {
  const started = Date.now();
  apiLog.info("framework_component_initialization_started", { component });
  try {
    const result = await operation();
    apiLog.info("framework_component_ready", { component, durationMs: Date.now() - started });
    return result;
  } catch (error) {
    apiLog.error("framework_component_initialization_failed", {
      component,
      durationMs: Date.now() - started,
      errorMessage: shortErrorMessage(error),
    });
    throw error;
  }
}

/** How much of the winning candidate `get_evolve_run` inlines. A long program is
 *  read in full from its artifact; this bounds what one tool result can cost. */
export const BEST_SOURCE_LIMIT = 30_000;

/**
 * What a run's result artifact is called: `evolve/<run>/<entrypoint>`.
 *
 * Scoped by run, after the unscoped version was measured doing the wrong
 * thing. An earlier revision used the bare entrypoint on the reasoning that
 * two runs over the same file are the same logical artifact — but for a
 * scripted search the entrypoint is always the literal `candidate.py`, so a
 * compression run, a peak-detection run and an enzyme-kinetics run in one
 * project piled into a single artifact ten versions deep, interleaved with
 * versions the sessions' own agents had declared under that name. Version 10
 * being a Michaelis-Menten fitter "derived from" version 8's peak detector is
 * lineage said backwards.
 *
 * One run, one artifact, exactly two versions: v1 the seed, v2 the winner.
 */
export function evolveArtifactName(run: { goal: EvolveGoal; id: string }): string {
  const target = run.goal.target;
  const raw = target.kind === "program"
    ? target.entrypoint
    : target.kind === "text"
      ? "evolved.md"
      : "";
  const cleaned = raw.trim().replace(/^\/+/, "");
  const leaf = !cleaned || cleaned.includes("..") || cleaned.includes("\0")
    ? "result.txt"
    : cleaned;
  return `evolve/${run.id.slice(0, 8)}/${leaf}`;
}


/**
 * The API composition root. It selects concrete adapters and wires domain
 * components, while the HTTP layer is limited to protocol translation.
 */
export function createPlatformServices(
  config: ServerConfig,
  repositoryRoot: string,
  dependencies: ApiServerDependencies = {},
) {
  configureApiLogging(config.dataDir);
  const store = dependencies.sessionStore ?? new SessionStore(config.dataDir, {
    gatewayIdleTimeoutMs: config.gatewayIdleTimeoutMs,
    gatewayTurnTimeoutMs: config.gatewayTurnTimeoutMs,
    kernelIdleTimeoutMs: config.kernelIdleTimeoutMs,
    permissionWaitTimeoutMs: config.permissionWaitTimeoutMs,
    runnerExecTimeoutMs: config.runnerExecTimeoutMs,
  }, {
    runnerMaxOutputBytes: config.runnerMaxOutputBytes,
    runnerMaxWorkspaceBytes: config.runnerMaxWorkspaceBytes,
    uploadMaxFileBytes: config.workspaceUpload.maxFileBytes,
    uploadMaxRequestBytes: config.workspaceUpload.maxRequestBytes,
  }, config.memoryGraph.neo4jPassword, config.memoryGraph.available !== false, config.accountsBaseUrl);
  // The case index is derived data: it follows deletions rather than owning them,
  // and stays switched off unless the deployment asks for it.
  const caseIndex = dependencies.caseIndex ?? new CaseIndexService(config.caseIndex?.enabled
    ? new FileCaseIndex(config.dataDir)
    : new DisabledCaseIndex("case index disabled by configuration"));
  store.deletions.subscribe((scopes) => caseIndex.retire(scopes));
  // Turn observations outlive a failed index but retire with their scope: they are
  // the only record of what a turn saw before any case was saved from it.
  const turnObservations = dependencies.turnObservations ?? new TurnObservations(config.dataDir);
  store.deletions.subscribe((scopes) => Promise.all(scopes.map((scope) => turnObservations.retire(scope))).then(() => undefined));
  // History mappings are derived too: the last reader leaving a scope must drop
  // the previous generation so a late native commit cannot revive it.
  const historyMappings = new PersistentHistoryMappingStore(config.dataDir);
  store.deletions.subscribe((scopes) => historyMappings.retire(scopes));
  store.deletions.subscribe((scopes) => cleanupEvolveDesignMemoryScopes(config.dataDir, [...scopes]));
  let historyAdapters = dependencies.historyAdapters;
  // Semantic recall is opt-in: with no embedding service configured this is
  // undefined, and recall answers from keywords exactly as before. A test may also
  // inject a plain augmenter, which has no vectors to write — hence two names.
  const semanticRecall: SemanticRecall | undefined = dependencies.caseRecallAugmenter
    ? undefined
    : config.caseSemantic
      ? new SemanticRecall(new HttpEmbeddingBackend(config.caseSemantic),
        new SemanticCaseIndex(config.dataDir, config.caseSemantic.model))
      : undefined;
  const caseRecallAugmenter: CaseRecallAugmenter | undefined = dependencies.caseRecallAugmenter ?? semanticRecall;
  if (semanticRecall) {
    store.deletions.subscribe(async (scopes) => {
      // The queue goes first: a vector already in flight must be told the scope is
      // gone before its write lands, and queued work for it is dropped outright.
      retireEmbeddingScopes(scopes);
      await Promise.all(scopes.map((scope) => semanticRecall.forget(scope)));
    });
  }
  // The run path reads both from a process-wide registry rather than through
  // eleven positional arguments; this is the single place that fills it.
  registerCaseIndex(caseIndex, turnObservations, caseRecallAugmenter, semanticRecall);
  const skillCatalog = new SkillCatalog(config.dataDir, repositoryRoot);
  const runnerClient = new RunnerClient(config.runnerUrl, config.runnerToken, () => store.resolveProxy());
  // Execution router: registry + capability probing (reuses the runner's
  // /execution-capability and /health, no new wire format). Providers B/C are
  // stubs at this stage; refresh re-probes via POST /api/execution-provider.
  const executionRouter = new ExecutionRouter({
    sources: {
      runnerCapability: () => runnerClient.executionCapability(),
      runnerHealth: () => runnerClient.health(),
    },
    probe: { log: (message) => apiLog.warn("execution_router_probe", { message }) },
    onProviderDowngrade: async (event) => {
      // Provider downgrade hook (B/C -> A): every always_allow session is
      // forced down to ask_for_dangerous (reusing setApprovalMode's
      // Permission Epoch semantics).
      let forced = 0;
      for (const project of store.listProjects()) {
        for (const session of store.listSessions(project.id, "all")) {
          if (session.approvalMode !== "always_allow" && session.approvalMode !== "auto") continue;
          const previousApprovalMode = session.approvalMode;
          const modeChange = await store.setApprovalMode(
            session.id,
            "ask_for_dangerous",
            "Execution provider lost its sandbox; approval mode was tightened",
          );
          await publishApprovalModeChange(store, session.id, {
            approvalMode: modeChange.session.approvalMode,
            permissionEpochId: modeChange.permissionEpoch.id,
            previousApprovalMode,
          });
          forced += 1;
        }
      }
      event.forcedSessions = forced;
      apiLog.warn("execution_provider_downgraded", {
        forcedSessions: forced,
        from: event.from.provider,
        to: event.to.provider,
      });
    },
  });
  const evolveAvailability = new EvolveAvailability(config.evolve);
  const ideaTreeAuthorities = createIdeaTreeAuthorityRegistry();

  mgLog.setDataDir(config.dataDir);
  reviewerLog.setLogDir(resolve(config.dataDir, "logs"));
  mgLog.setToggle(() => store.getMemoryGraphSettings().enabled);

  const memoryGraphClient = new MemoryGraphClient({
    url: config.memoryGraph.url,
    token: config.memoryGraph.internalToken,
  });
  const memoryGraphSink = new MemoryGraphSink(memoryGraphClient, () => store.getMemoryGraphSettings().enabled);
  const memoryGraphEnabled = () => store.getMemoryGraphSettings().enabled;
  // Runs for a committed move from the HTTP route and for a move finished by
  // startup recovery; both are idempotent.
  store.addMoveListener(({ artifactIds, toProjectId }) => {
    memoryGraphSink.reprojectArtifacts(toProjectId, artifactIds);
  });
  const ideaTreeRepository = (sessionId: string) => {
    const session = store.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    return dependencies.ideaTreeRepository?.({ projectId: session.projectId, sessionId }) ?? ideaTreeRepositoryForSession(
      { token: config.evolve.internalToken, url: config.evolve.url, connection: () => evolveAvailability.connection() },
      { projectId: session.projectId, sessionId },
    );
  };
  const provenanceRecorder = new ProvenanceRecorder(config.dataDir, store, memoryGraphSink);
  // Native MMseqs2/Foldseek stay off unless the deployment asks for them.
  // Injected test adapters keep their synthetic contract. A ready remote host
  // alone does not open these channels.
  if (!historyAdapters && nativeHistoryEnabled()) {
    historyAdapters = createNativeHistoryAdapters({
      store,
      cas: provenanceRecorder.cas,
      mappings: historyMappings,
      runner: createNativeHistoryRunner(nativeHistoryConfigFromEnv()),
    });
  }
  const mcpRegistry = createMcpSourceRegistry();
  // Sources register before discovery. They still use the existing MCP governance broker.
  const connectorPlugins = createPluginScope(builtinMcpSourcePlugins, dependencies.disabledConnectorPlugins);
  const customMcpServers = new CustomMcpServers(
    config.dataDir,
    mcpRegistry,
    (ids) => store.setCustomConnectorIds(ids),
    () => mcpCatalog.reload(),
    (id) => store.removeCustomConnectorReferences(id),
    (id) => store.resolveProxy(store.mcpProxyPolicy(id)),
  );
  const mcpGateway: McpTransportClient = dependencies.mcpTransport
    ?? new McpNodeClient(() => customMcpServers.transportConfig(), customMcpServers.oauth, apiLog, { dataDir: config.dataDir });
  const mcpProxyMap = (): Record<string, ResolvedProxy> => {
    const serverIds = new Set<string>();
    for (const manifest of mcpRegistry.listManifests()) serverIds.add(manifest.transport.mcpServerId);
    for (const serverId of Object.keys(store.getMcpProxyPolicies())) serverIds.add(serverId);
    const map: Record<string, ResolvedProxy> = {};
    for (const serverId of serverIds) {
      const policy = store.mcpProxyPolicy(serverId);
      try {
        map[serverId] = store.resolveProxy(policy);
      } catch (error) {
        apiLog.warn("mcp_proxy_resolution_failed", {
          errorMessage: shortErrorMessage(error),
          policy,
          serverId,
        });
        // Resolution errors are surfaced on invoke instead of blocking startup.
      }
    }
    return map;
  };
    // One instance for both sides: the broker records an outage and the catalog
  // reports it in `getStatus`, so they must not fall back to two defaults.
  const mcpSourceOutages = new SourceOutages();
  // LLM Wiki's readiness is a property of this deployment (its origin and the
  // upstream service), so its check lives in its own module rather than in the
  // shared catalog (review F3). The probe never touches the governance broker:
  // it runs for the whole instance, before any Session exists, and reports a
  // status only.
  const wikiReadiness = createLlmWikiReadiness({
    source: () => mcpRegistry.get("llm-wiki"),
    gateway: mcpGateway,
    proxy: () => mcpProxyMap()["llm-wiki"],
  });
  const mcpCatalog = new McpSourceCatalog(mcpRegistry, mcpGateway, mcpProxyMap,
    (catalog) => customMcpServers.applyCatalog(catalog), mcpSourceOutages,
    () => customMcpServers.discoveryRevision(), wikiReadiness,
    () => customMcpServers.disabledSources());
  // WebBroker mirrors successful web_search / web_fetch to the graph (WebPage
  // nodes by URL); the registry's ``toolGraphType(...)`` gates the emit. The
  // sink is the same instance used by the MCP broker — fire-and-forget in
  // both paths.
  const webBroker = new WebBroker(config.dataDir, store, dependencies.webProvider ?? new NativeWebProviderClient(), { memoryGraphSink });
  const mcpBroker = new McpGovernanceBroker(
    config.dataDir,
    store,
    mcpRegistry,
    mcpCatalog,
    mcpGateway,
    { memoryGraphSink, outages: mcpSourceOutages },
  );
  const paperService = new PaperService(store, config.paperPythonPath, config.paperWorkerPath, undefined, config.paperFrozenCommand);
  const artifactManager = new GovernedDownloadManager(
    store,
    mcpRegistry,
    mcpBroker,
    // No `?? fetch` fallback: the manager's own default is the proxy-capable
    // fetch, and the global one silently breaks every proxied download.
    dependencies.connectorFetch,
  );
  artifactManager.setCompletedHandler(async ({ candidate, job, plan }) => {
    const location = store.workspaceLocation(job.sessionId, plan.destination.path);
    await provenanceRecorder.registerWorkspaceArtifact({
      logicalName: candidate.logicalName,
      origin: "mcp_download",
      originMeta: {
        artifactJobId: job.id,
        license: candidate.license,
        sourceId: candidate.sourceId,
        sourceRecordId: candidate.sourceRecordId,
        sourceUrl: candidate.sourceUrl,
      },
      path: location.path,
      sessionId: job.sessionId,
      sourcePath: plan.destination.path,
      title: candidate.logicalName,
      workspaceRoot: location.root,
    });
  });

  // The evolve store/orchestrator are constructed unconditionally and cost
  // nothing until a run is created: no connection is opened, no directory is
  // touched until `initialize()`.
  const evolutionStore = new EvolutionStore(config.dataDir);
  // Run-scoped model tokens. In memory only: a token that outlived the process
  // would outlive the run it belongs to, and that is the property it exists for.
  const evolveRunTokens = new RunTokenRegistry();
  const ideaResearch = createIdeaResearchClient({ url: config.evolve.url, token: config.evolve.internalToken, connection: () => evolveAvailability.connection(),
    apiOrigin: `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`, store, tokens: evolveRunTokens });
  const evolveCas = new CasStore(config.dataDir);
  const evolveCandidates = new CandidateSources(
    config.dataDir, process.env.SCIENCE_AGENT_EVOLVE_CANDIDATE_DIR?.trim() || undefined,
  );
  const remoteCompute = dependencies.remoteCompute ?? new RemoteComputeClient(
    config.sshConfigPath,
    async (hostId) => store.remoteHostSshAccess(hostId),
    {
      logger: apiLog,
      // Machines on an isolated network cannot fetch the environment
      // provisioner themselves; this installation keeps one per architecture
      // and hands it over when it deploys their Runner.
      provisionerCacheDir: resolve(config.dataDir, "provisioners"),
      // The Runner cannot reach a proxy that lives on this machine only: forwarded as-is
      // it would aim every outbound request at itself. A loopback proxy stays local to
      // the API process and the remote Runner keeps its own environment instead.
      environmentProxy: () => {
        const proxy = store.resolveProxy();
        if (proxy.mode === "url" && isLoopback(proxy.url)) {
          throw new Error("The global proxy uses localhost on this machine and cannot be forwarded to a remote Runner. Point the proxy at an address the remote machine can reach, or choose environment mode so the Runner uses its own proxy settings.");
        }
        return proxy;
      },
    },
  );
  const evolveOrchestrator = new EvolveOrchestrator(
    evolutionStore,
    new EvolveSidecarClient({ internalToken: config.evolve.internalToken, url: config.evolve.url, connection: () => evolveAvailability.connection() }),
    memoryGraphSink,
    // Stated here rather than left to the orchestrator's default: whether an
    // installation may run candidates unconfined is a configuration decision,
    // and the default must stay "no".
    () => probeEvolveSandbox(
      process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
      { unisolated: config.evolve.unisolated },
    ),
    evolveRunTokens,
    // The sidecar reaches the model proxy at this origin. `0.0.0.0` is a bind
    // address, not somewhere to connect to, so it is dialled back to loopback —
    // the sidecar is loopback-only anyway.
    {
      apiOrigin: `http://${config.host === "0.0.0.0" ? "127.0.0.1" : config.host}:${config.port}`,
      onRunSettled: (runId, status) => { notifyEvolveSettled(evolutionStore, store, runId, status); },
      cas: evolveCas,
      workspacePath: (sessionId: string) => store.workspacePath(sessionId),
      workspaceVersions: new VersionStore(store.dataDir),
      // Wired here because this is the only scope holding both the evolve
      // subsystem's stores and the session store that owns artifacts.
      publishResult: async ({ run, winnerCodeHash }) => {
        const winner = await evolveCandidates.read(run.id, winnerCodeHash);
        if (winner === undefined) {
          // The winning candidate's own source is the one thing publication
          // cannot reconstruct. Name the miss instead of returning as if the
          // result had been delivered.
          apiLog.info("evolve_publish_skipped", { reason: "candidate_read_miss", runId: run.id, winnerCodeHash });
          return;
        }
        const name = evolveArtifactName(run);
        const kind = name.endsWith(".md") || name.endsWith(".txt") ? "markdown" : "other";
        // The seed first, so it is version 1 and the winner is version 2: a
        // result is only meaningful next to what it improved on, and the
        // version numbers are the cheapest way to say which came first.
        const seed = await store.createArtifactVersion({
          // Read then put: the seed is already in the store, and `put` is how
          // a hash becomes the {hash, size} reference a version needs. Content
          // addressing makes the write a no-op.
          content: await evolveCas.put(
            await evolveCas.read(run.goal.baselineProgramCas.replace(/^sha256:/, "")),
          ),
          description: `Evolution starting point: ${run.goal.statement}`.slice(0, 500),
          executionRunIds: [run.id],
          kind,
          logicalName: name,
          mediaType: "text/plain; charset=utf-8",
          origin: "llm_declared",
          originMeta: { evolveRunId: run.id, role: "seed" },
          sessionId: run.sessionId,
        });
        const winnerVersion = await store.createArtifactVersion({
          content: await evolveCas.put(Buffer.from(winner, "utf-8")),
          description: `Evolution result: ${run.goal.statement}`.slice(0, 500),
          executionRunIds: [run.id],
          // The lineage the version numbers only imply: this came from that.
          inputArtifactVersionIds: [seed.version.id],
          kind,
          logicalName: name,
          mediaType: "text/plain; charset=utf-8",
          origin: "llm_declared",
          originMeta: { evolveRunId: run.id, role: "winner" },
          sessionId: run.sessionId,
        });
        provenanceRecorder.notifyArtifactRegistered({
          mediaType: "text/plain; charset=utf-8",
          sessionId: run.sessionId,
          version: seed.version,
        });
        provenanceRecorder.notifyArtifactRegistered({
          mediaType: "text/plain; charset=utf-8",
          sessionId: run.sessionId,
          version: winnerVersion.version,
        });
        // Mirror both versions onto the graph's evolve SubTask. Without this
        // the run's node carried a `searches` edge and nothing else — the one
        // thing the search existed to produce was in SessionStore but invisible
        // to trace_provenance, so the winner looked unrooted the moment anyone
        // asked where it came from.
        memoryGraphSink.linkSearchArtifacts({
          artifacts: [
            {
              artifactId: seed.artifact.id,
              logicalName: name,
              mediaType: "text/plain; charset=utf-8",
              role: "seed",
              version: seed.version.version,
            },
            {
              artifactId: winnerVersion.artifact.id,
              logicalName: name,
              mediaType: "text/plain; charset=utf-8",
              role: "winner",
              version: winnerVersion.version.version,
            },
          ],
          searchId: run.id,
          sessionId: run.sessionId,
        });
      },
      publishMeasurement: async ({ run, codeHash }) => {
        const code = await evolveCandidates.read(run.id, codeHash);
        if (code === undefined) return;
        await publishMeasuredDesign({
          code,
          codeHash,
          notify: (input) => provenanceRecorder.notifyArtifactRegistered(input),
          put: (bytes) => evolveCas.put(bytes),
          remoteCompute,
          runId: run.id,
          sessionId: run.sessionId,
          store,
        });
      },
      publishSummary: async ({ bestNodeIndex, events, run }) => {
        const steps = events.flatMap((event) => (
          event.type === "expanded"
            ? [{ changeSummary: event.changeSummary, nodeIndex: event.nodeIndex, score: event.score }]
            : []
        ));
        await registerEvolveSummary({
          fallbackMarkdown: evolveSummaryMarkdown(steps, bestNodeIndex),
          notify: (input) => provenanceRecorder.notifyArtifactRegistered(input),
          put: (bytes) => evolveCas.put(bytes),
          sessionId: run.sessionId,
          store,
        });
      },
    },
  );

  /** Whether the user's own command approved unconfined candidates. On a
   *  Windows install the server runs candidates directly, so this flag is the
   *  only thing between a search and unconfined model-written code; the
   *  model's tool argument alone is not the user's answer.
   *
   *  The latest command wins: a second design started with a plain
   *  `/evolve-design` inherits nothing from an earlier approval. A checkpoint
   *  answer does not move the anchor — it is not a command — so the design
   *  this run belongs to is still the latest one there. */
  const casHasEvolve = async (hash: string) => {
    try {
      await evolveCas.read(hash);
      return true;
    } catch {
      return false;
    }
  };
  const storeEvolveInput = (sessionId: string) =>
    (input: { content?: string; path?: string }) => storeEvolutionInput(
      new VersionStore(store.dataDir), store.workspacePath(sessionId), input,
    );

  /**
   * The `/evolve-design` capability, registered once.
   *
   * The run loop calls this per turn and spreads whatever comes back into the
   * agent's options; it never sees `EvolutionStore`, the orchestrator, or the
   * proposal validator. A composition root that has no evolve sidecar returns
   * `undefined` here and the tools simply do not exist until initialization
   * or the explicitly configured service has passed readiness checks.
   *
   * The main loop designs the run; this only turns the design into one. Every
   * gate the wizard used to sit in front of still runs on this side — the
   * probe, pre-flight, the frozen scoring — because the agent is the designer
   * and never the authority on whether its own scoring can rank.
   */
  const evolveRuntimeFactory: EvolveRuntimeFactory = (turn) => !evolveAvailability.ready ? undefined : ({
    approvalMode: turn.approvalMode,
    // Read before the spend checkpoint. The same function that prices the run
    // answers here, so the number the agent shows the user is the number the
    // run gets — including the thinking setting an endpoint cannot honor.
    getEvolveBudget: async (input) => {
      const policy = resolveEvolveThinking(input, turn, process.env.SCIENCE_AGENT_EVOLVE_INHERIT_THINKING === "1");
      return describeEvolveBudget(store.getModel(turn.modelId), policy.thinking, policy.thinkingEffort);
    },
    createEvolveRun: async (input: EvolveRunProposal) => {
      await evolveAvailability.connection();
      store.assertSessionWritable(turn.sessionId);
      // The tool's `allowUnisolated` records the user's answer, but it is the
      // model that writes it: a goal, a dataset row or a plain mistake can set
      // it. Accept it only when the session's own `/evolve-design` command
      // carried `--allow-direct`; otherwise drop it and let pre-flight's
      // `unisolated_run_unconfirmed` refusal say what is missing.
      const messages = await store.readMessages(turn.sessionId);
      const command = messages.findLast(message => message.role === "user" && isEvolveCommand(message.content));
      const direction = command ? readEvolveDirection(command.content) : undefined;
      if (direction === "invalid") return { refusedBecause: "The user-selected JSON or field list is invalid. Reopen the Evolve direction card to confirm it again." };
      if (direction && input.mode === "test_gate") {
        return { refusedBecause: "The user selected a JSON baseline. Choose a scoring mode that evaluates it as the candidate." };
      }
      const policy = resolveEvolveThinking(input, turn, process.env.SCIENCE_AGENT_EVOLVE_INHERIT_THINKING === "1");
      input = { ...input, ...policy };
      const proposal = direction ? {
        ...input, startingPointPath: undefined, startingPointText: direction.baseline, editableFields: direction.editable,
      } : input;
      const requested = input.allowUnisolated === true;
      const approvedUnisolated = requested && command !== undefined && evolveCommandApprovesUnisolated(command.content);
      if (requested && !approvedUnisolated) {
        apiLog.warn("evolve_unisolated_not_confirmed", { sessionId: turn.sessionId });
      }
      // The probe runs real evaluations in the sandbox — two or three, each
      // with the candidate timeout as its ceiling. That is minutes, and the
      // agent's idle clock is four: without pausing it the turn dies with "no
      // gateway progress" while the probe is doing exactly what it was asked
      // to do, and the design work of the whole turn is lost. Same treatment a
      // permission prompt gets, for the same reason — the wait is real work.
      const releaseWait = turn.beginExternalWait?.();
      try {
        const result = await startProposedRun(proposal, {
          approvedUnisolated,
          // The create path refuses a second search while one is live. The
          // tool's description asks the agent to stop the running one first;
          // this is what holds when it does not.
          activeRuns: async () => (await evolutionStore.listRuns(turn.sessionId))
            .filter((run) => isEvolveRunActive(run.status))
            .map((run) => ({ id: run.id, status: run.status })),
          casHas: casHasEvolve,
          model: (id: string) => store.getModel(id),
          models: () => store.listModels(),
          modelId: turn.modelId,
          orchestrator: evolveOrchestrator,
          // The same store, read back: an evaluator handed in as a path is
          // checked as the bytes the run will execute, not as the path it came
          // from. `evolveCas` reaches both the agent-state pool the content
          // writes land in and the workspace pool a `store({path})` ref names.
          readText: async (hash: string) =>
            (await evolveCas.read(hash.replace(/^sha256:/, ""))).toString("utf8"),
          sessionId: turn.sessionId,
          thinking: turn.thinkingMode ?? "auto",
          thinkingEffort: turn.thinkingEffort,
          store: storeEvolveInput(turn.sessionId),
          // A custom gateway is configured as the plain OpenAI dialect unless
          // its operator names another, and that dialect has no thinking
          // control: "thinking off" is accepted and ignored. Budgeting it as a
          // quiet model then spends every call's ceiling on hidden reasoning
          // and records the result as a candidate that would not run.
          thinkingSupported: endpointCanDisableThinking(store.getModel(turn.modelId)),
        });
        if (result.run) await turn.emit({ run: result.run, type: "evolve_run.created" });
        return result;
      } finally {
        releaseWait?.();
      }
    },
    createIdeaResearch: async (input) => {
      const view = await ideaResearch.command(turn.sessionId, "create", input);
      await turn.emit({type: "idea_research.created", researchId: view.research.id});
      return {researchId: view.research.id, status: view.research.status, message: "Python engine started. Follow progress in the Idea Tree card."};
    },
    getIdeaResearch: (researchId?: string) => ideaResearch.summary(turn.sessionId, researchId),
    getEvolveRun: async (runId?: string) => {
      // The id is optional and prefix-tolerant, because the caller is a model
      // whose context routinely does not contain it: a search started in an
      // earlier turn, a compaction in between. Watched live: one call with an
      // invented number, one with the memory-graph's `subtask:evolve:` handle
      // — a legitimate id it had just read off the graph.
      const wanted = runId?.trim().replace(/^subtask:evolve:/, "");
      const runs = await evolutionStore.listRuns(turn.sessionId);
      const run = wanted
        ? runs.find((candidate) => candidate.id === wanted)
        : runs.sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
      if (!run || run.sessionId !== turn.sessionId) {
        // The reader is a model deciding what to call next; a bare "not found"
        // leaves it guessing again. The real ids are right here.
        const known = runs.slice(0, 8)
          .map((item) => `${item.id}（${item.status}）`).join("、");
        throw new Error(wanted
          ? `no such search: ${wanted}. ${
            known ? `The searches in this session: ${known}` : "This session has no searches yet."}`
          : "this session has no searches yet.");
      }
      const summary = summariseRun(run, await evolutionStore.readEvents(run.id));
      if (!isEvolveRunActive(run.status)) {
        // The Agent is reading the terminal result itself. Do not wake it again
        // after this turn to report the same completion.
        store.notifications.markRead({ sessionId: run.sessionId, agentId: "main" }, "background", run.id);
      }
      if (!summary.bestCodeHash) return summary;
      // Hand the winner over with the numbers. Without it the reader had scores
      // and a one-line change summary, and set out to rebuild the program from
      // the summary — which yields one that was never scored. The same text is
      // already published as an artifact, so name that too: it is where the
      // whole text lives when it is too long to inline.
      const source = await evolveCandidates.read(run.id, summary.bestCodeHash);
      const resultArtifact = evolveArtifactName(run);
      if (source === undefined) return { ...summary, resultArtifact };
      return source.length > BEST_SOURCE_LIMIT
        ? { ...summary, bestSource: source.slice(0, BEST_SOURCE_LIMIT), bestSourceTruncated: { chars: source.length }, resultArtifact }
        : { ...summary, bestSource: source, resultArtifact };
    },
    // Stopping is the one evolve action the agent could not take, so changing a
    // scoring formula mid-search meant starting a second run beside the first:
    // two searches, two frozen formulas, one budget. The route the desktop uses
    // already existed; this is the same capability behind a tool, scoped to the
    // session that is asking so a run id from elsewhere cannot be stopped.
    stopEvolveRun: (runId: string) => stopEvolveRunForSession(runId, {
      sessionId: turn.sessionId,
      readRun: (id) => evolutionStore.readRun(id),
      listRuns: (sessionId) => evolutionStore.listRuns(sessionId),
      stop: (id) => evolveOrchestrator.stop(id),
      isActive: isEvolveRunActive,
    }),
  });

  return {
    connectorPlugins,
    artifactManager,
    caseIndex,
    semanticRecall,
    caseRecallAugmenter,
    customMcpServers,
    evolutionStore,
    evolveAvailability,
    evolveCandidates,
    evolveOrchestrator,
    evolveRunTokens,
    evolveRuntimeFactory,
    executionRouter,
    ideaResearch,
    ideaTreeAuthorities,
    ideaTreeRepository,
    mcpBroker,
    mcpCatalog,
    mcpGateway,
    mcpRegistry,
    memoryGraphClient,
    memoryGraphEnabled,
    memoryGraphSink,
    paperService,
    permissionDecisions: new PermissionDecisionQueue(),
    provenanceRecorder,
    remoteCompute,
    runnerClient,
    skillCatalog,
    store,
    webBroker,
    historyMappings,
    historyAdapters,
  };
}

export function notifyEvolveSettled(evolutionStore: EvolutionStore, store: SessionStore, runId: string, status: string): void {
  // A user stop is not a completion and must not wake the Agent.
  if (status === "stopped") return;
  void evolutionStore.readRun(runId).then((run) => {
    if (!run) return;
    store.notifications.background({ sessionId: run.sessionId, agentId: "main" }, runId,
      `Background task evolve run ${runId} finished with status ${status}. Read it with get_evolve_run and report to the user.`);
  }).catch((error: unknown) => {
    apiLog.warn("evolve_settle_notification_failed", { reason: error instanceof Error ? error.message : String(error), runId });
  });
}

export type PlatformServices = ReturnType<typeof createPlatformServices>;

/** Restore durable work and make the composed platform ready for requests. */
export async function initializePlatformServices(
  services: PlatformServices,
  config: ServerConfig,
  skillLibraryCatalog: SkillLibraryCatalog,
): Promise<void> {
  await services.evolveAvailability.refresh();
  const {
    artifactManager,
    evolutionStore,
    evolveOrchestrator,
    evolveRuntimeFactory,
    ideaResearch,
    ideaTreeAuthorities,
    ideaTreeRepository,
    mcpBroker,
    mcpCatalog,
    mcpRegistry,
    memoryGraphClient,
    memoryGraphSink,
    paperService,
    provenanceRecorder,
    remoteCompute,
    runnerClient,
    semanticRecall,
    skillCatalog,
    store,
    webBroker,
    historyMappings,
  } = services;
  await initializeComponent("custom_mcp_servers", () => services.customMcpServers.load());
  const connectorPlugins = await services.connectorPlugins;
  await connectorPlugins.start(new AbortController().signal);
  for (const contribution of connectorPlugins.contributions) {
    for (const diagnostic of contribution.diagnostics ?? []) apiLog.warn("connector_plugin_unavailable", diagnostic);
    for (const source of contribution.sources) mcpRegistry.register(source);
  }
  await initializeComponent("skill_catalog", () => skillCatalog.load());
  for (const failure of skillCatalog.loadFailures()) {
    apiLog.warn("built_in_skill_package_skipped", {
      code: failure.code,
      errorMessage: failure.message,
      skillId: failure.id,
    });
  }
  store.setAvailableSkillIds(skillCatalog.ids());
  await initializeComponent("session_store", () => store.load());
  await initializeComponent("history_mappings", () => historyMappings.load());
  // A process that died after the catalog delete may have left derived rows.
  // Walk each scope once: drop term rows the catalog no longer has, and queue
  // vectors this model is missing. Term recovery does not need the semantic channel.
  for (const project of store.listProjects()) {
    for (const session of store.researchSessions(project.id)) {
      scheduleResearchCaseReconcile(store, provenanceRecorder.cas, session.id, semanticRecall);
    }
  }
  // A search can finish before its structure files are pulled. Register any
  // design the workspace already holds so the panel is not empty after a restart.
  await registerStagedDesigns({
    notify: (input) => provenanceRecorder.notifyArtifactRegistered(input),
    put: (bytes) => provenanceRecorder.cas.put(bytes),
    store,
  }).catch((error: unknown) => {
    apiLog.warn("design_artifact_register_failed", { errorMessage: shortErrorMessage(error) });
  });
  // A first install opens on one real Session rather than an empty sidebar.
  // Its own runs are finished, so run recovery leaves them alone. A sample
  // that cannot be written costs the user a convenience, not the service,
  // so it never propagates out of the boot. A config built by hand — every
  // test's — leaves the flag off and gets an empty catalog.
  // [W37-①] Fire-and-forget, off the ready path. The 18th package measured
  // the seed's store.createProject → withSettingsMutation → ensureSecretKey
  // chain parking the DPAPI key resolution (a powershell.exe child,
  // durationMs=5426, bootMs=5701) squarely inside initialize_platform_services
  // — 5.4s of the 6.3s ready_step. The seed writes no ciphertext (a fresh
  // data dir has no secrets rows; the memoized key resolution only exists to
  // guard settings-mutation bodies that MIGHT write ciphertext), so it does
  // not need the key before it starts; the first secret-surface touch
  // (http guard / write path / ready+10s prewarm) still resolves it.
  // [W37-②] Moved off the boot window entirely: E1's three-arm attribution
  // (lab, r19 tree) measured that even fire-and-forget the seed still
  // competed inside the boot window — arm B (mcp off, seed on) kept a 4.27s
  // hole exactly matching the seed's DPAPI chain (durationMs=4614), while
  // arm C (seed off) collapsed initialize_platform_services to 104ms. The
  // seed now waits for `ready` plus a settle delay in http/index.ts
  // ([W37-②] ready.then hook), so first-install boots no longer share their
  // IO window with either the DPAPI spawn or the seed's store writes. The
  // seed's store calls remain serialized on the settingsMutationQueue, and
  // a mid-seed failure still rolls the Project back so the next start
  // retries — both semantics unchanged.
  store.shellExecutions.describeRunnerConnections((runnerId) =>
    runnerId === "local" ? "local" : remoteCompute.runnerStatus(runnerId).state);
  // Wire after load: shell execution storage exists only once the session store
  // has opened its database. Lost observations stay `unconfirmed`; settle()
  // adopting a committed Runner result appends the real provenance outcome.
  store.shellExecutions.setOutcomeAdopter(async ({ execution, observed, status }) => {
    const permissionEpoch = store.getSessionPermissionEpoch(execution.sessionId);
    if (!permissionEpoch) {
      apiLog.warn("shell_execution_outcome_not_recorded", { executionId: execution.id, reason: "missing_permission_epoch" });
      return;
    }
    try {
      await provenanceRecorder.adoptShellOutcome({
        agentId: execution.agentId,
        executionId: execution.id,
        permissionEpoch,
        result: observed.result ?? {},
        sessionId: execution.sessionId,
        status,
        turnId: execution.turnId,
        ...(execution.runnerId ? { runnerId: execution.runnerId } : {}),
      });
    } catch (error) {
      apiLog.warn("shell_execution_outcome_not_recorded", { executionId: execution.id, errorMessage: shortErrorMessage(error) });
    }
  });
  // [W31-②] The initial MCP catalog refresh connects every stdio server
  // (three sd-services.exe children, ~1.3s spawn+handshake). It used to be
  // awaited here, which serialized it into the /api/health gate — every
  // launch paid it before health could answer 200. The catalog is not a
  // health input (getStatus() honestly reports "unavailable" until the first
  // refresh lands), and the API's other routes stay reachable: the shell's
  // first-chat warmup and the UI's tool listing both arrive seconds later,
  // after this background refresh has settled. Failure semantics are
  // unchanged — the same warn lines fire, the stack keeps booting.
  // [W37-②] Moved off the boot window entirely: E1's three-arm attribution
  // (lab, r19 tree) measured that the void refresh still spawned three
  // sd-services.exe children INSIDE initialize_platform_services' IO window
  // — on the 19th package's first launch they cold-started (Defender's first
  // scan of each DLL) while artifact_recovery queued 6.0s behind them (arm A:
  // initialize_platform_services 10795ms; arm B with the spawn neutered:
  // 4546ms; arm C: 104ms). The refresh now waits for `ready` in http/index.ts
  // ([W37-②] ready.then hook), so the spawn leaves the boot window without
  // changing any failure semantics.
  store.shellExecutions.configureRecovery({
    runner: (execution) => {
      try {
        store.assertSessionWritable(execution.sessionId);
        store.assertSessionAllowsRunner(execution.sessionId, execution.runnerId);
      } catch { throw Object.assign(new Error("Execution observation is no longer authorized"), { statusCode: 403 }); }
      return execution.runnerId === "local" ? runnerClient : remoteCompute.runnerClient(execution.runnerId);
    },
    finalize: (context, result, runner, status) => provenanceRecorder.commitExistingShellExecutionResult(context, result, runner, status),
    finalizeFailure: (context, failure) => provenanceRecorder.commitExistingShellExecutionFailure(context, failure),
  });
  await initializeComponent("artifact_recovery", () => artifactManager.resumeInterrupted());
  await initializeComponent("run_recovery", () => recoverSessionRuns(store, memoryGraphClient));
  for (const project of store.listProjects()) {
    for (const session of store.listSessions(project.id, "all")) {
      if (session.archivedAt) continue;
      for (const request of store.listConnectorConfigurationRequests(session.id)) {
        if ((request.state !== "applied" && request.state !== "dismissed")
          || request.runId.startsWith("user-request:")) continue;
        // Generic companions only identify the original checkpoint. Their saved
        // decision is not proof that the approved tool increment is active.
        // The configuration activation/resume outbox owns their crash recovery.
        if (nativeConfigurationChoiceRecord(store, session.id, request.id)) continue;
        await ensureConnectorContinuation(store, session.id, request.id).catch((error) => {
          apiLog.warn("configuration_continuation_recovery_failed", {
            requestId: request.id, sessionId: session.id, errorMessage: shortErrorMessage(error),
          });
        });
      }
    }
  }
  // A run left "running" by a previous process is never going to finish: the
  // sidecar's stream died with that connection. Settle them at boot so the UI
  // never shows a spinner for a run nobody is driving.
  // Evolution recovery touches the data directory. Keep it in the startup
  // lifecycle so closing an API during boot cannot race a test/fixture that
  // removes its temporary data directory.
  await evolutionStore.initialize()
    .then(() => evolveOrchestrator.adoptOrphanedRuns())
    .catch((error: unknown) => {
      apiLog.warn("evolve_boot_failed", { reason: error instanceof Error ? error.message : String(error) });
    });

  const startupSettings = store.getMemoryGraphSettings();
  // The sidecar starts on `local`, so only a Neo4j choice needs pushing.
  if (startupSettings.backend === "neo4j") {
    await memoryGraphClient
      .pushBackend(startupSettings.backend)
      .catch((error) => {
        mgLog.warn(
          "startup: backend push failed (non-fatal): %s",
          error instanceof Error ? error.message : String(error),
        );
      });
  }
  // [W34-① blind spot → PR #1806 F9] getMemoryGraphNeo4jPassword is a
  // synchronous ciphertext read; under the fully-lazy key design the key
  // is not resolved yet at this point in the boot chain. The first guard
  // here (142239b0) resolved the key unconditionally, which reintroduced
  // the DPAPI spawn into initialize_platform_services — the exact tax
  // W33/W34/W37 removed, serialized into the very step this PR measures
  // (r23's 109ms field reading predates that guard). Only the Neo4j
  // push below consumes the password, so the whole read — key resolution
  // included — gates on the backend choice. The lazy key design stays
  // intact: the http dispatcher's secretSurfaceRoute guard resolves the
  // key for /api/memory/* on first interactive use, and the ready+10s
  // background prewarm wins the race in practice.
  if (startupSettings.backend === "neo4j") {
    const storedNeo4jPassword = await store
      .ensureSecretKey()
      .then(() => store.getMemoryGraphNeo4jPassword())
      .catch(() => undefined);
    if (storedNeo4jPassword) {
      mgLog.info("startup: pushing stored Neo4j credential to memory-graph");
      const connection = store.getMemoryGraphSettings();
      await memoryGraphClient
        .pushNeo4jPassword(storedNeo4jPassword, { httpUri: connection.neo4jHttp, user: connection.neo4jUser })
        .then(() => mgLog.info("startup: credential push complete"))
        .catch((error) => {
          mgLog.warn(
            "startup: credential push failed (non-fatal): %s",
            error instanceof Error ? error.message : String(error),
          );
        });
    } else {
      mgLog.info("startup: neo4j backend with no stored password, nothing to push");
    }
  } else {
    mgLog.info("startup: memory graph backend is %s, no Neo4j credential to push", startupSettings.backend);
  }

  for (const project of store.listProjects()) {
    for (const session of store.listSessions(project.id, "all")) {
      // Only work the scheduler would actually start wakes it. A delivered run
      // whose message a running answer already read is not that: starting it
      // after a restart would ask the model the same sentence again. A held
      // queue (#2622) stays held across a restart: its waiting rows are skipped
      // while the Stop gate is closed, and only a directly sent run (or a
      // system row) wakes the scheduler.
      const canWake = store.notifications.canWake(session.id);
      if (!(await store.listSessionRuns(session.id)).some((run) => isRunnableQueuedRun(run, canWake))) continue;
      scheduleSessionRuns(
        store,
        runnerClient,
        provenanceRecorder,
        mcpBroker,
        webBroker,
        mcpRegistry,
        mcpCatalog,
        artifactManager,
        paperService,
        remoteCompute,
        skillCatalog,
        skillLibraryCatalog,
        ideaTreeAuthorities,
        ideaTreeRepository(session.id),
        memoryGraphSink,
        session.id,
        config,
        memoryGraphClient,
        evolveRuntimeFactory,
      );
    }
  }
}
