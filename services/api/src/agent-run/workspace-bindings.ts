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

import type {
  RunnerCheckResult,
  RunnerRecoveryResult,
  RunnerRecoveryPolicy,
  SandboxKind,
  SandboxPtcBridge,
  AgentShellExecution,
  Environment,
  KernelMode,
  PermissionAuthorizationSource,
  ResolvedProxy,
  RunStreamEvent,
} from "@sciencediscovery/schema";
import type { WorkspaceAgentOptions } from "@sciencediscovery/workspace";
import { GithubSettingsUnavailableError, RunnerUnavailableError, shellUsesHostLogin } from "@sciencediscovery/workspace";
import { allowedDomainMatches, epochDirectoryMounts, epochSandboxNetworkAccess, normalizePermissionDescription, redactPermissionCommand } from "@sciencediscovery/schema";
import { createHash, randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { createOperationalLogger } from "@sciencediscovery/operational-logging";

import { prepareShellExecutionContext, type ProvenanceRecorder } from "@sciencediscovery/provenance";
import type { McpGovernanceBroker } from "@sciencediscovery/data-source";
import { listPtcAllowedTools, ptcToolKey, type McpSourceRegistry } from "@sciencediscovery/mcp-sources";
import type { RunnerClient } from "@sciencediscovery/executor";
import type { SessionStore } from "../store.js";
import { resolveEnvironmentInstallRequest } from "../environment-sources.js";
import { githubCliIntent, githubCliOperation, type AgentPermissionRuntime } from "@sciencediscovery/governance";
import { defaultPtcSocketDir, startPtcBridge, type PtcBridgeOptions } from "../mcp/ptc-bridge.js";
import { createSandboxNetworkConsent } from "./sandbox-network-consent.js";
import { createDirectoryConsent } from "./directory-consent.js";
import { permissionEpochForRunner } from "./local-context-mounts.js";
import { syncScientificEnvironmentCatalog } from "../scientific-environment-catalog.js";
import { readPreparedSkillBundle, readPreparedSkillManifest } from "../skill-sandbox.js";
import { ScheduleError } from "../schedule/errors.js";

type ExecutionBindings = Pick<
  WorkspaceAgentOptions,
  "githubShell" | "sandboxNetwork" | "directoryAccess" | "directExecution" | "environmentManagement" | "executePython" | "executeScientific" | "executeShell" | "npuBroker" | "observeNpuJob" | "workspaceTransfers" | "shellExecutions" | "sandboxKindFor" | "timers" | "schedules" | "runnerReadiness"
>;

// Only dispatched executions own a listener. Admission can reject, replay an
// existing record, or stop before dispatch, and background acceptance is not completion.
async function withPtcBridge<T>(
  options: PtcBridgeOptions | undefined,
  execute: (bridge: { ptcBridge?: SandboxPtcBridge }) => Promise<T>,
): Promise<T> {
  if (!options) return execute({});
  const handle = await startPtcBridge(options);
  try {
    const { endpoint, token } = handle;
    const ptcBridge: SandboxPtcBridge = endpoint.kind === "unix"
      ? { kind: "unix", socketPath: endpoint.socketPath, token }
      : { kind: "tcp", port: endpoint.port, token };
    return await execute({ ptcBridge });
  } finally {
    await handle.close();
  }
}

function scheduleToolError(error: unknown): never {
  if (error instanceof ScheduleError) throw new Error(`${error.code}: ${error.message}`);
  throw error;
}

function scheduleTimingSummary(timing: { kind: string; seconds?: number; expression?: string; rrule?: string; timezone?: string }): string {
  if (timing.kind === "after" || timing.kind === "every") return `${timing.kind} ${timing.seconds ?? "?"}s`;
  if (timing.kind === "cron") return `cron "${timing.expression ?? ""}" (${timing.timezone ?? "missing timezone"})`;
  if (timing.kind === "rrule") return `rrule ${String(timing.rrule ?? "").replace(/\s+/gu, " ").slice(0, 300)}`;
  return timing.kind;
}

/**
 * A remote machine this Session is allowed to use. Resolution happens per call
 * rather than per run so a machine removed from the allowlist stops working
 * immediately, and so a run that never names one never touches SSH at all.
 */
export interface RemoteExecutionTarget {
  runnerId: string;
  hostAlias: string;
  /** Throws with an actionable message when the machine is no longer allowed or not connected. */
  runnerClient: () => RunnerClient;
  /** Logical workspace on that machine; keeps its files out of local provenance. */
  workspaceKey: string;
}

export interface WorkspaceExecutionBindingOptions {
  /** Lifetime of a child agent, independent of individual tool waits. */
  ownerSignal?: AbortSignal;
  explicitHandoff?: boolean;
  /** Only ask opts into automatic UI decisions; fail/absent preserve legacy failure delivery. */
  runnerRecovery?: RunnerRecoveryPolicy;
  beginExternalWait?: () => (() => void);
  agentId: string;
  rootRunId?: string;
  artifactPathPrefix?: string;
  executionId: string;
  executionTimeoutMs?: number;
  kernelIdleTimeoutMs?: number;
  maxOutputBytes?: number;
  maxWorkspaceBytes?: number;
  npuBrokerEnabled?: boolean;
  permission: AgentPermissionRuntime;
  /** The English suffix a permission summary uses for its scope ("in the
   *  Session workspace", "in subagent X"). A client localizes the same scope
   *  from `permissionSubagentId` rather than from this sentence. */
  permissionScopeLabel: string;
  /** Set only inside a subagent: the approval is scoped to that subagent's
   *  workspace rather than the Session workspace. */
  permissionSubagentId?: string;
  provenanceRecorder: ProvenanceRecorder;
  /** Store one audit record on the owning run, so a decision made here (an
   *  Always Allow sandbox network authorization) survives a transcript reload. */
  publishRunEvent?: (event: RunStreamEvent) => Promise<unknown> | unknown;
  readOnlyWorkspaceRoot?: string;
  skillPackagesRoot?: string;
  /** The built-in Runner, used by default only when selected for this Session. */
  runnerClient: RunnerClient;
  remoteTargets?: RemoteExecutionTarget[];
  scientificEnvironments?: Environment[];
  sessionId: string;
  store: SessionStore;
  workspaceRoot: string;
  /** The validated external Project root when the workspace is the user's own
   *  folder. Sent with every execution so the Runner can authorize it (and
   *  exempt it from the product workspace quota). */
  workspaceExternalRoot?: string;
  /** True when this Session belongs to an external-workspace Project but the
   *  binding's workspaceRoot is a managed subagent workspace. Enforces the
   *  Project's direct-host-execution and local-Runner limits without sending
   *  the external folder to the Runner as this workspace's root. */
  externalWorkspaceProject?: boolean;
  localExecution?: import("@sciencediscovery/schema").LocalShellMode;
  /** Optional governed PTC bridge dependencies for `run_shell(ptc_sources=...)`. */
  ptc?: {
    broker: Pick<McpGovernanceBroker, "invoke">;
    enabledSourceIds: readonly string[];
    /** Exact MCP tool allowlist matching the run's toolPolicy ceiling; null/undefined allows all, [] allows none. */
    allowedToolNames?: readonly string[] | null;
    /** Exact MCP tool denylist matching the run's toolPolicy ceiling. */
    deniedToolNames?: readonly string[];
    projectId: string;
    registry: McpSourceRegistry;
  };
  /** When set, this workspace runs inside a subagent: passed through to
   * provenanceRecorder.execute* so products hang off the subagent's child
   * SubTask instead of a per-execution SubTask. Absent in main-agent context. */
  parentSubagentId?: string;
}

/**
 * How long `run_shell` waits to learn a target Runner's sandbox kind (#2071).
 * The answer only decides how one path is spelled, and the Runner serves it
 * from its cached capability, so waiting anywhere near the minute a first
 * capability probe may take would only hold up the Shell's permission card.
 */
const SANDBOX_KIND_TIMEOUT_MS = 5_000;

/** Build the shared governed handlers; only identity and observability policy differ. */
export function createWorkspaceExecutionBindings(
  options: WorkspaceExecutionBindingOptions,
): ExecutionBindings {
  const executionLogger = () => createOperationalLogger({ category: "api", service: "api", dataDir: options.store.dataDir });
  const externalWorkspaceProject = Boolean(options.workspaceExternalRoot || options.externalWorkspaceProject);
  /** Fields every summary shares: which workspace the grant covers. */
  const permissionScope = (): { subagentId?: string } =>
    options.permissionSubagentId ? { subagentId: options.permissionSubagentId } : {};
  const requireEnvironmentMutation = async (
    summary: string,
    description: Extract<import("@sciencediscovery/schema").PermissionDescription, { kind: "environment" }>,
    signal?: AbortSignal,
    runnerId?: string,
  ): Promise<void> => {
    options.store.assertSessionWritable(options.sessionId);
    const namedRunner = runnerId && runnerId !== "local" ? runnerId : undefined;
    await options.permission.requirePrivilege({
      action: "code",
      description: namedRunner ? { ...description, runnerId: namedRunner } : description,
      executionId: options.executionId,
      resource: "scientific-environments",
      signal,
      summary: runnerId && runnerId !== "local" ? `${summary} on Runner ${runnerId}` : summary,
    });
  };
  const refreshEnvironmentCatalog = async () => {
    await syncScientificEnvironmentCatalog(options.store, options.runnerClient, options.provenanceRecorder);
  };
  /**
   * Resolve the egress route for this execution at call time, so a proxy
   * registry edit lands on the next run without waiting for an epoch rotation.
   * Spread into the recorder options, which keeps the field absent — rather
   * than explicitly undefined — for a sandbox with no network.
   */
  const sandboxEgressProxy = (hostNetwork: boolean | undefined, epoch = options.permission.getEpoch()): { sandboxEgressProxy?: ResolvedProxy } => {
    // Host networking never dials through the sandbox proxy. Do not decrypt
    // its credentials or let a stale proxy configuration block this route.
    if (hostNetwork) return {};
    const resolved = options.store.resolveSandboxEgressProxy(epoch);
    return resolved ? { sandboxEgressProxy: resolved } : {};
  };
  // Resolve once, after approval and readiness. Only the dispatch request
  // carries the token. The recorder strips it from restart-safe context.
  const githubReadToken = async (
    target: { runnerId: string; hostLogin?: boolean }, requested?: "settings",
  ): Promise<{ githubReadToken?: string }> => {
    if (target.runnerId !== "local") {
      if (requested) throw new GithubSettingsUnavailableError();
      return {};
    }
    if (target.hostLogin && !requested) return {};
    try {
      const token = await options.store.getGithubSandboxToken?.();
      if (token?.trim()) return { githubReadToken: token };
    } catch {
      executionLogger().warn("github_read_token_unavailable", {});
    }
    // A missing default must not break unrelated sandbox commands. An
    // explicit choice must never silently fall through to a different account.
    if (requested) throw new GithubSettingsUnavailableError();
    return {};
  };
  /**
   * The NPU cards the operator ticked for whichever Runner this execution
   * lands on. Resolved per execution rather than per Session: the selection is
   * a property of the machine, and a Session that switches machines must get
   * that machine's cards. Spread so an empty selection leaves the field absent
   * and the sandbox stays exactly as it is without NPUs.
   */
  const npuDevices = (runnerId: string): { npuDevices?: number[] } => {
    const selected = options.store.npuDeviceSelection(runnerId);
    return selected.length > 0 ? { npuDevices: selected } : {};
  };
  /**
   * Where one execution runs. Anything but the local machine has to be named
   * explicitly, and only names on this Session's allowlist resolve: being
   * allowed to use a remote machine never moves the default off this one.
   */
  const resolveExecutionTarget = (machine: string | undefined): {
    remoteHostAlias?: string;
    runnerId: string;
    runnerClient: RunnerClient;
    runnerWorkspaceKey?: string;
    hostNetwork?: boolean;
    hostLogin?: boolean;
    runnerInstance?: string;
    sandbox?: SandboxKind;
    skillPackagesRoot?: string;
  } => {
    const requested = machine?.trim();
    options.store.assertSessionAllowsRunner(options.sessionId, requested || "local");
    if (!requested || requested === "local") {
      return {
        runnerId: "local",
        runnerClient: options.runnerClient,
        ...(options.skillPackagesRoot ? { skillPackagesRoot: options.skillPackagesRoot } : {}),
      };
    }
    if (externalWorkspaceProject) {
      throw new Error("An external workspace Project can only run on the local machine; its folder exists only there");
    }
    const target = options.remoteTargets?.find((candidate) => candidate.runnerId === requested);
    if (!target) {
      const allowed = options.remoteTargets?.map((candidate) => candidate.runnerId) ?? [];
      throw new Error(allowed.length
        ? `This Session may not run on ${requested}; allowed machines: local, ${allowed.join(", ")}`
        : `This Session may only run on the local machine`);
    }
    return {
      runnerId: target.runnerId,
      remoteHostAlias: target.hostAlias,
      // Resolve connection lazily: an offline remote is a readiness outcome,
      // not a failure while merely constructing an approval description.
      get runnerClient() { return target.runnerClient(); },
      runnerWorkspaceKey: target.workspaceKey,
    };
  };
  // The catalog carries the user-facing name; a permission card that shows the
  // id instead cannot be matched to the environment the user chose. A remote
  // Runner's catalog is read from that Runner: it is deliberately not copied
  // into the local store. That read must not hold the approval card forever, so
  // an unresponsive Runner falls back to the id.
  const environmentDisplayName = async (
    environmentId: string,
    target: ReturnType<typeof resolveExecutionTarget>,
  ): Promise<string | undefined> => {
    if (target.runnerWorkspaceKey) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const environments = await Promise.race([
        // The lazy client getter throws synchronously for a disconnected
        // remote, so the call must happen inside a promise to reach the catch.
        Promise.resolve().then(() => target.runnerClient.listEnvironments()).catch(() => []),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2_000); }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
      return environments?.find(item => item.id === environmentId)?.name;
    }
    return options.store.listEnvironments?.().find(item => item.id === environmentId)?.name;
  };
  /**
   * The execution's machine, with this run's frozen Skill packages already on
   * it. A remote Runner cannot mount this machine's staging root, so the
   * selected packages are synced to that Runner and it reports back its own
   * mount path; a failed sync fails the execution rather than running without
   * the Skills the Session selected.
   */
  // These records describe pre-dispatch blockers, never scheduled executions.
  // Ask policy waits for the user; fail policy returns the blocker immediately.
  const blockedOperations = new Map<string, { runner: RunnerCheckResult; toolCallId?: string; summary: string;
    requiresShell?: boolean }>();
  const waitingOperations = new Set<string>();
  /**
   * Which sandbox the target Runner runs, for the tool layer's path spelling
   * (#2071). The capability probe is a round trip, so the answer is cached per
   * Runner for this run; it only changes when the machine is replaced. A
   * failure is not cached: an unreachable Runner answers later, when it is
   * reachable. The tool layer asks only for a command that names the workspace
   * by its host path, and asks before the user's Shell decision, so the wait
   * ends with the run and is bounded by SANDBOX_KIND_TIMEOUT_MS.
   */
  const sandboxKinds = new Map<string, SandboxKind>();
  const sandboxKindFor = async (runnerId?: string, signal?: AbortSignal): Promise<SandboxKind | undefined> => {
    const key = runnerId?.trim() || "local";
    const known = sandboxKinds.get(key);
    if (known) return known;
    try {
      const bounded = AbortSignal.timeout(SANDBOX_KIND_TIMEOUT_MS);
      const capability = await resolveExecutionTarget(key).runnerClient
        .executionCapability(false, signal ? AbortSignal.any([signal, bounded]) : bounded);
      sandboxKinds.set(key, capability.sandbox);
      return capability.sandbox;
    } catch {
      return undefined;
    }
  };
  /**
   * `requiresShell` narrows readiness to the managed Shell as well, so a
   * `wait_for_runner` recheck and its alternative machines answer the same
   * question the blocked Shell call asked. Python-only checks leave it false.
   */
  const checkRunner = async (machine?: string, signal?: AbortSignal, refresh = true,
    requiresShell = false): Promise<RunnerCheckResult> => {
    signal?.throwIfAborted();
    options.store.assertSessionWritable(options.sessionId);
    const runnerId = machine?.trim() || "local";
    options.store.assertSessionAllowsRunner(options.sessionId, runnerId);
    if (runnerId !== "local" && !options.remoteTargets?.some(x => x.runnerId === runnerId)) {
      throw new Error("Runner is not available to this Agent");
    }
    let result: RunnerCheckResult;
    try {
      const capability = await resolveExecutionTarget(runnerId).runnerClient.executionCapability(refresh, signal);
      // An absent `shell` field is an older Runner that cannot report it, so it
      // stays unknown rather than counting as unavailable. A Runner that reports
      // `readyFor` answers both routes; an older one has only `ready`, which is
      // the Python channel, so the Shell route narrows on `shell.available`.
      const shellUnavailable = capability.shell?.available === false;
      const routeReady = {
        python: capability.readyFor?.python ?? capability.ready === true,
        shell: capability.readyFor?.shell ?? (capability.ready === true && !shellUnavailable),
      };
      // Only a Runner that really reported a dead managed Shell may be described
      // as one. On a sandboxed Runner `readyFor.shell` is false because the
      // sandbox is unusable and `capability.shell` is absent, and reporting that
      // as "the managed Shell is unavailable" hid the sandbox diagnosis the
      // caller needs (#1118 review 1).
      const shellUnavailableReason = requiresShell && shellUnavailable && !routeReady.shell
        ? capability.shell?.unavailableReason ?? "The managed Shell environment is unavailable"
        : undefined;
      const ready = requiresShell ? routeReady.shell : routeReady.python;
      result = { runnerId, checkedAt: capability.checkedAt ?? new Date().toISOString(), connected: true, ready,
        readyFor: routeReady,
        // Never the bare word "ready" while the same object carries a dead
        // managed Shell: the headline names the gap even for the Python route,
        // which stays usable (#1108 criterion 1).
        reason: shellUnavailableReason
          || (ready ? (shellUnavailable ? "shell-unavailable" : "ready") : capability.detail || capability.reason || "Runner execution readiness is unknown"),
        capability,
        suggestions: ready && !shellUnavailable ? [] : [shellUnavailable
          // The transcript itself stays in `capability.shell.unavailableReason`
          // (bounded by the Runner); repeating it here put the same text in three
          // places of one result (#1108 criterion 8).
          ? "Recreate or update the starter environment on the target Runner to repair managed Bash and its required utilities (see capability.shell.unavailableReason for the provisioning error)."
          : capability.reason === "dependency-unavailable"
          ? "Install or repair the sandbox executable on the target Runner; check its configured path."
          : "Inspect the target Runner logs and host/container sandbox permissions. Do not disable isolation automatically.",
          "After repair use check_runner, or explicitly request user help with wait_for_runner."] };
    } catch (error) {
      result = { runnerId, checkedAt: new Date().toISOString(), connected: false, ready: false,
        reason: error instanceof Error ? error.message : String(error),
        suggestions: ["Check the target Runner service, connection, authentication and version. A healthy API is not proof of Runner readiness.",
          "Do not replay an already submitted execution if its outcome is unknown."] };
    }
    signal?.throwIfAborted();
    options.store.assertSessionAllowsRunner(options.sessionId, runnerId);
    return result;
  };
  const waitForRunner = async (operationId: string, signal?: AbortSignal, waitToolCallId?: string): Promise<RunnerRecoveryResult> => {
    signal?.throwIfAborted();
    const operation = blockedOperations.get(operationId);
    if (!operation || waitingOperations.has(operationId)) throw new Error("Unknown, expired or already waiting operation for this Agent run");
    options.store.assertSessionWritable(options.sessionId);
    options.store.assertSessionAllowsRunner(options.sessionId, operation.runner.runnerId);
    waitingOperations.add(operationId);
    let release: (() => void) | undefined;
    try {
      release = options.beginExternalWait?.();
      const alternatives = [];
      for (const runnerId of options.store.effectiveRunnerIds(options.sessionId)) {
        if (runnerId === operation.runner.runnerId) continue;
        try {
          if ((await checkRunner(runnerId, signal, false, operation.requiresShell)).ready) alternatives.push({ runnerId, label: runnerId });
        } catch { signal?.throwIfAborted(); }
      }
      const blocked = { sessionId: options.sessionId, executionId: options.executionId,
        agentId: options.agentId, operationId, toolCallId: operation.toolCallId,
        runnerId: operation.runner.runnerId, reason: operation.runner.reason,
        suggestions: operation.runner.suggestions, summary: operation.summary, alternatives };
      executionLogger().info("runner_wait_requested", { ...blocked, waitToolCallId });
      const decision = await options.store.executionBlocks.wait(blocked, signal);
      blockedOperations.delete(operationId);
      signal?.throwIfAborted();
      options.store.assertSessionWritable(options.sessionId);
      executionLogger().info("execution_decision", { ...blocked, decision });
      if (decision.action === "cancel") return { action: "cancel", operationId, dispatched: false,
        // No fresh check runs on this branch, so naming `check_runner` as
        // the way to recheck a blocker it cannot report would send the
        // caller in a circle (#1108 criterion 7). Also forbid waiting again
        // because this operationId has already been removed.
        instruction: "This operation was cancelled or the wait expired. The decision is final: do not call wait_for_runner or resubmit it without a new user request. You may continue unrelated work." };
      const runner = await checkRunner(decision.action === "switch" ? decision.runnerId : operation.runner.runnerId,
        signal, true, operation.requiresShell);
      operation.runner = runner;
      if (!runner.ready) blockedOperations.set(operationId, operation);
      // Never execute here: a completed failed call cannot come back to life.
      return { action: decision.action, operationId, dispatched: false, runner,
        instruction: runner.ready
          ? "Runner is ready. No code was executed. Decide whether to issue a NEW execution call. For a switched Runner prepare its workspace, inputs and environment first; normal permissions still apply."
          : "Runner is still unavailable. No code was executed. Decide whether to wait again, do other work or finish; do not automatically retry." };
    } finally {
      release?.(); waitingOperations.delete(operationId);
      // Failed rechecks can be discussed and explicitly waited on again.
      if (signal?.aborted) blockedOperations.delete(operationId);
    }
  };

  /**
   * `requiresShell` blocks a Shell call when the Runner explicitly reports its
   * managed Shell as unavailable. An absent `shell` field means an older
   * Runner that cannot report it, so the call proceeds, and Python execution
   * is never blocked by a Shell gap.
   */
  const prepareExecutionTarget = async (machine: string | undefined, signal?: AbortSignal, toolCallId?: string,
    summary = "Scientific execution", requiresShell = false) => {
    if (options.workspaceExternalRoot) {
      // Say the folder is gone before spending a Runner readiness probe or
      // creating an execution record the user would see as a mystery failure.
      const status = await options.store.projectWorkspaceStatus(options.store.getSession(options.sessionId)!.projectId);
      if (!status.exists || !status.writable) {
        throw new Error(`${status.reason ?? "The external workspace folder is unavailable"}. Choose the folder again for this Project.`);
      }
    }
    const runner = await checkRunner(machine, signal, false, requiresShell);
    if (!runner.ready) {
      const shellUnavailable = requiresShell && runner.capability?.shell?.available === false;
      const operationId = randomUUID();
      if (blockedOperations.size >= 128) {
        const removable = [...blockedOperations.keys()].find(id => !waitingOperations.has(id));
        if (removable) blockedOperations.delete(removable);
        else throw new Error("Too many pending Runner decisions; resolve existing requests first");
      }
      blockedOperations.set(operationId, { runner, toolCallId, summary: summary.slice(0, 500), requiresShell });
      let recovery: RunnerRecoveryResult | undefined;
      if (options.runnerRecovery === "ask") {
        recovery = await waitForRunner(operationId, signal);
        // Only explicit user rechecks drive recovery; no polling or model turn.
        while (recovery.action !== "cancel" && recovery.runner?.ready === false) {
          recovery = await waitForRunner(operationId, signal);
        }
      }
      signal?.throwIfAborted();
      throw new RunnerUnavailableError({ code: "RUNNER_UNAVAILABLE", dispatched: false, operationId, runner, ...(recovery ? { recovery } : {}),
        instruction: (shellUnavailable
          ? "This call has finished without dispatching code: the target Runner reports its managed Shell as unavailable, so no Shell execution record was created. The independent Python execution channel is unaffected; python -c through run_shell still requires Bash. Report the Shell blocker with its repair steps. "
          : "This call has finished without dispatching code. ")
          + (recovery ? "The framework paused this operation for a Runner decision. " + recovery.instruction
            : "Decide whether to continue other work, explain the blocker and finish, or call wait_for_runner(operation_id) for user help. Nothing executes automatically. Preserve the user's constraints and do not repeatedly retry unchanged failures.") });
    }
    let target = resolveExecutionTarget(machine);
    if (target.runnerId !== "local" && options.skillPackagesRoot) {
      const root = options.skillPackagesRoot;
      const mounted = await target.runnerClient.prepareSkillPackages(
        await readPreparedSkillManifest(root),
        () => readPreparedSkillBundle(root),
        signal,
      );
      // A transfer takes time, so the machine is resolved again: a Session that
      // lost this machine meanwhile must not still run on it.
      target = { ...resolveExecutionTarget(machine), skillPackagesRoot: mounted };
    }
    options.store.assertSessionWritable(options.sessionId);
    signal?.throwIfAborted();
    target.runnerInstance = runner.capability?.instanceId;
    target.sandbox = runner.capability?.sandbox;
    target.hostLogin = shellUsesHostLogin(runner.capability);
    target.hostNetwork = target.runnerId === "local" && runner.capability?.sandbox === "none"
      && runner.capability.hostNetwork === true;
    return target;
  };
  const networkConsent = createSandboxNetworkConsent({ ...options,
    assertRunner: (runnerId) => { resolveExecutionTarget(runnerId); },
  });
  /**
   * The environment a user pinned for this Session, before the model's own
   * `environment_id`. `undefined` follows the global default; `null` forces the
   * managed environment; a string names an external one.
   */
  const sessionEnvironment = (runnerId: string): { environmentId?: string } | undefined => {
    // The catalog behind the control plane belongs to the local Runner. A
    // remote Runner has its own environments and would fail on an id it never
    // registered, so the override only applies where it can be resolved.
    if (runnerId !== "local") return undefined;
    const override = options.store.getSessionSettings?.(options.sessionId)?.effective?.externalEnvironmentId;
    const selected = override !== undefined ? override : options.store.getDefaultExternalEnvironmentId?.();
    if (selected === undefined) return undefined;
    if (selected === null) return { environmentId: undefined };
    const environment = options.store.listEnvironments?.().find((candidate) => candidate.id === selected);
    if (!environment || environment.kind !== "external" || environment.status !== "ready") {
      throw new Error(`The selected external environment is missing or not ready: ${selected}`);
    }
    return { environmentId: selected };
  };
  const directoryConsent = createDirectoryConsent({ ...options,
    assertRunner: (runnerId) => { resolveExecutionTarget(runnerId); },
  });
  const preflightPtc = async (
    runnerId: string, requestedPtcSources: string[], code: string, cwd?: string, signal?: AbortSignal,
  ) => {
    if (runnerId !== "local") {
      throw new Error("PTC_UNSUPPORTED: Programmatic Tool Calling is not supported on remote SSH Runners");
    }
    if (!options.ptc) {
      throw new Error("PTC_UNSUPPORTED: Programmatic Tool Calling is not enabled on this runtime");
    }
    const enabledSet = new Set(options.ptc.enabledSourceIds);
    const requestedEnabled = [...new Set(requestedPtcSources)].filter((sourceId) => enabledSet.has(sourceId));
    const mcpToolName = (sourceId: string, toolId: string) =>
      `mcp__${sourceId.replace(/[^A-Za-z0-9_-]/g, "_")}__${toolId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
    const policyAllows = (sourceId: string, toolId: string): boolean => {
      const name = mcpToolName(sourceId, toolId);
      if (options.ptc!.allowedToolNames !== undefined && options.ptc!.allowedToolNames !== null
        && !options.ptc!.allowedToolNames.includes(name)) return false;
      return !(options.ptc!.deniedToolNames ?? []).includes(name);
    };
    const allowedTools = listPtcAllowedTools(options.ptc.registry, requestedEnabled)
      .filter((tool) => policyAllows(tool.sourceId, tool.toolId));
    if (allowedTools.length === 0) {
      throw new Error(
        `PTC_TOOL_NOT_ALLOWED: No enabled built-in read-only PTC tools match requested sources (${requestedPtcSources.join(", ")}). `
        + "Custom MCP connectors and artifact-plan/download tools are excluded from PTC.",
      );
    }
    const selectedSources = [...new Set(allowedTools.map((tool) => tool.sourceId))];
    const grantedToolKeys = allowedTools.map((tool) => ptcToolKey(tool.sourceId, tool.toolId));
    const targetSandbox = await sandboxKindFor(runnerId, signal);
    signal?.throwIfAborted();
    if (targetSandbox !== "bubblewrap" && targetSandbox !== "seatbelt" && targetSandbox !== "none") {
      throw new Error("PTC_UNSUPPORTED: Unable to determine target Runner sandbox kind for PTC bridge transport");
    }
    const description = normalizePermissionDescription({
      kind: "ptc",
      command: redactPermissionCommand(code),
      cwd,
      ...permissionScope(),
      sandbox: targetSandbox,
      tools: grantedToolKeys,
    });
    if (description?.kind !== "ptc") {
      throw new Error("PTC_TOOL_NOT_ALLOWED: Cannot represent the requested scope on the approval card");
    }
    return { config: options.ptc, description, grantedToolKeys, selectedSources, targetSandbox };
  };
  const prepareShell = async (
      code: string,
      kernelMode: KernelMode,
      signal?: AbortSignal,
      toolCallId?: string,
      machine?: string,
      environment?: { githubCredentials?: "settings"; environmentId?: string; cwd?: string; networkAuthorizationId?: string; directoryAuthorizationId?: string; ptcSources?: string[] } & import("@sciencediscovery/schema").ShellRecoveryOptions,
    ) => {
      options.store.assertSessionWritable(options.sessionId);
      let target = resolveExecutionTarget(machine);
      const ptc = environment?.ptcSources?.length
        ? await preflightPtc(target.runnerId, environment.ptcSources, code, environment.cwd, signal)
        : undefined;
      const scope = { code, cwd: environment?.cwd ?? "" };
      // A one-use network token issued for the execution the user just approved
      // (same code, cwd and Runner, and not an Always Allow auto-approval)
      // carries that shell approval into the re-run, so the network card is the
      // only new decision. A changed command or cwd, an unscoped preflight
      // token, a revoked grant or an Always Allow-derived approval still asks
      // for shell approval here; a foreign/consumed token throws before a card.
      const reusable = await networkConsent.reusableShellApproval(
        environment?.networkAuthorizationId, target.runnerId, scope, signal);
      let shellApprovalSource: PermissionAuthorizationSource | undefined;
      if (reusable) {
        shellApprovalSource = reusable.source;
      } else {
        const authorization = await options.permission.requirePrivilege({
          action: "code",
          executionId: options.executionId,
          resource: "workspace-code",
          signal,
          ...(toolCallId ? { toolCallId } : {}),
          summary: `Run a shell script ${target.remoteHostAlias ? `on ${target.remoteHostAlias} ` : ""}${options.permissionScopeLabel}`,
          description: {
            command: redactPermissionCommand(code),
            ...(environment?.cwd ? { cwd: environment.cwd } : {}),
            kind: "shell",
            ...(target.remoteHostAlias ? { remoteHostAlias: target.remoteHostAlias } : {}),
            ...permissionScope(),
          },
        });
        shellApprovalSource = authorization?.source;
      }
      target = await prepareExecutionTarget(machine, signal, toolCallId, "Run shell: " + code, true);
      // One authorization kind per call keeps the epoch derivation single-source:
      // both tokens are one-use, so burning one then rejecting the other would
      // strand a spent approval behind a failed call.
      if (environment?.networkAuthorizationId !== undefined && environment?.directoryAuthorizationId !== undefined) {
        throw new Error("Pass at most one authorization kind per run_shell call");
      }
      // Resolve the pinned environment before spending a one-use network
      // ticket: a stale pin must fail without destroying the approval the
      // user just gave.
      const selection = sessionEnvironment(target.runnerId);
      const environmentId = selection ? selection.environmentId : environment?.environmentId;
      let ptcOptions: PtcBridgeOptions | undefined;
      if (ptc) {
        const { grantedToolKeys, selectedSources, targetSandbox } = ptc;
        const directNotice = targetSandbox === "none"
          ? " Direct (unsandboxed) execution enforces PTC governance at the API boundary (token, allowlist, pre-authorization, budgets, audit), not via OS isolation."
          : "";
        const parentToolCallId = toolCallId ?? `ptc-shell-${randomUUID()}`;
        // Keep the hash in segment 2 because `permissionMatcherResource` and
        // Desktop `permissionMatchingKey` match connectors on the first two
        // colon-separated segments; `ptc:read-only:<hash>` would collapse
        // distinct PTC executions onto one shared `ptc:read-only` key.
        const ptcResource = `ptc:${createHash("sha256").update(JSON.stringify({
          executionId: options.executionId,
          parentToolCallId,
          tools: grantedToolKeys,
        })).digest("hex").slice(0, 24)}`;
        const toolList = grantedToolKeys.join(", ");
        const toolSummary = toolList.length <= 200 ? toolList : `${grantedToolKeys.length} tools (see permission details)`;
        const ptcAuthorization = await options.permission.requirePrivilege({
          action: "connector",
          executionId: options.executionId,
          resource: ptcResource,
          signal,
          ...(toolCallId ? { toolCallId } : {}),
          summary: `Allow PTC for this run_shell execution. Independent of sandbox networkPolicy.${directNotice} Read-only tools: ${toolSummary}.`,
          description: ptc.description,
        });
        if (ptcAuthorization.action !== "connector" || ptcAuthorization.resource !== ptcResource || ptcAuthorization.outcome !== "allowed") {
          throw new Error("PTC authorization does not match the requested connector access");
        }
        ptcOptions = {
          authorization: ptcAuthorization,
          broker: ptc.config.broker,
          enabledSourceIds: selectedSources,
          grantedToolKeys,
          ...(options.parentSubagentId ? { parentSubagentId: options.parentSubagentId } : {}),
          parentToolCallId,
          projectId: ptc.config.projectId,
          registry: ptc.config.registry,
          sessionId: options.sessionId,
          signal: options.ownerSignal ?? signal,
          transport: targetSandbox === "bubblewrap"
            ? { kind: "unix", socketDir: defaultPtcSocketDir(options.store.dataDir) }
            : { kind: "tcp" },
          turnId: options.executionId,
        };
      }
      // A planned Settings read must not silently dispatch without its credential
      // when decryption fails. Resolve before spending either one-use ticket.
      const settingsRoute = target.runnerId === "local" && (!target.hostLogin || environment?.githubCredentials === "settings");
      const operation = settingsRoute ? githubCliOperation(code) : undefined;
      const requiresSettings = environment?.githubCredentials === "settings" || (operation && operation !== "local"
        && options.store.getGithubAccessSettings?.().tokenConfigured);
      const cannotInject = operation === "write" || operation === "unknown";
      if (cannotInject && requiresSettings) {
        throw new GithubSettingsUnavailableError("Settings credentials cannot be used for this write or unverified operation. Request host consent or use the host login. No command ran.");
      }
      const credentials = cannotInject ? {} : await githubReadToken(target, requiresSettings ? "settings" : undefined);
      // A retry can reuse approval only on the original execution route.
      // Compare the actual credential after readiness, including token rotation.
      const networkScope = {
        ...scope,
        githubCredentials: environment?.githubCredentials,
        identity: createHash("sha256").update(JSON.stringify([target.runnerInstance, target.sandbox,
          target.hostLogin, target.hostNetwork, target.runnerWorkspaceKey, environmentId, kernelMode,
          credentials.githubReadToken])).digest("hex"),
      };
      // D1: consume the directory ticket after the shell approval so a
      // blocked/denied shell card never burns a one-use mount authorization.
      // The mounts ride the epoch, not the request: the derived epoch is the
      // standing snapshot the Runner validates and binds.
      // Spend a one-use ticket only after every required approval has succeeded.
      const permissionEpoch = permissionEpochForRunner(
        environment?.directoryAuthorizationId !== undefined
          ? await directoryConsent.consume(environment.directoryAuthorizationId, target.runnerId, signal)
          : await networkConsent.consume(environment?.networkAuthorizationId, target.runnerId, signal, networkScope.identity),
        target.runnerId,
      );
      return {
        ptcOptions,
        prepared: {
        agentId: options.agentId,
        code,
        ...(environment?.recoveryMetadataPath ? { recoveryMetadataPath: environment.recoveryMetadataPath } : {}),
        ...(environment?.recoveryContext ? { recoveryContext: environment.recoveryContext } : {}),
        ...(environmentId ? { environmentId } : {}),
        ...(environment?.cwd !== undefined ? { cwd: environment.cwd } : {}),
        artifactPathPrefix: options.artifactPathPrefix,
        executionTimeoutMs: options.executionTimeoutMs,
        kernelIdleTimeoutMs: options.kernelIdleTimeoutMs,
        kernelMode,
        maxOutputBytes: options.maxOutputBytes,
        maxWorkspaceBytes: options.maxWorkspaceBytes,
        permissionEpoch,
        ...(options.readOnlyWorkspaceRoot ? { readOnlyWorkspaceRoot: options.readOnlyWorkspaceRoot } : {}),
        ...(target.skillPackagesRoot ? { skillPackagesRoot: target.skillPackagesRoot } : {}),
        runnerId: target.runnerId,
        runnerClient: target.runnerClient,
        ...npuDevices(target.runnerId),
        ...(target.remoteHostAlias ? { remoteHostAlias: target.remoteHostAlias } : {}),
        ...(target.runnerWorkspaceKey ? { runnerWorkspaceKey: target.runnerWorkspaceKey } : {}),
        ...(!target.runnerWorkspaceKey && options.workspaceExternalRoot ? { workspaceExternalRoot: options.workspaceExternalRoot } : {}),
        ...sandboxEgressProxy(target.hostNetwork, permissionEpoch),
        ...credentials,
        sessionId: options.sessionId,
        signal,
        ...(toolCallId ? { toolCallId } : {}),
        turnId: options.executionId,
        workspaceRoot: options.workspaceRoot,
        parentSubagentId: options.parentSubagentId, explicitHandoff: options.explicitHandoff,
      }, shellApprovalSource, networkScope };
  };
  const executionOwner = { sessionId: options.sessionId, agentId: options.agentId };
  const reconcileExecution = (id: string, signal?: AbortSignal) => options.store.shellExecutions.reconcile(id, executionOwner, {
    runner: (record) => {
      try {
        options.store.assertSessionWritable(options.sessionId);
        options.store.assertSessionAllowsRunner(options.sessionId, record.runnerId);
      } catch { throw Object.assign(new Error("Execution observation is no longer authorized"), { statusCode: 403 }); }
      return resolveExecutionTarget(record.runnerId).runnerClient;
    },
    finalize: (context, result, runner, status) => options.provenanceRecorder.commitExistingShellExecutionResult(context, result, runner, status),
    finalizeFailure: (context, failure) => options.provenanceRecorder.commitExistingShellExecutionFailure(context, failure),
  }, (runnerId) => resolveExecutionTarget(runnerId).runnerClient, signal);
  const pending = (record: Pick<AgentShellExecution, "state">) => record.state === "queued" || record.state === "running" || record.state === "unknown";
  /**
   * A terminal record returned through an Agent tool is delivered: the owner's
   * model has read how the execution ended, so the completion notice retained
   * for it is marked read and cannot start another turn for the same result.
   * A record still queued or running leaves the notice in place; that wake is
   * the one the inbox exists for.
   */
  const delivered = <T extends Pick<AgentShellExecution, "id" | "state">>(record: T): T => {
    if (!pending(record)) options.store.notifications.markRead(executionOwner, "execution", record.id);
    const result = (record as Partial<AgentShellExecution>).result;
    const authorizationId = result?.networkPermission?.authorizationId;
    if (authorizationId && !networkConsent.isAuthorizationActive(authorizationId)) {
      const view = structuredClone(record);
      delete (view as Partial<AgentShellExecution>).result!.networkPermission!.authorizationId;
      return view;
    }
    return record;
  };
  const readSessionNpuJob = async (jobId: string) => {
    const job = await options.runnerClient.getNpuJob(jobId, options.sessionId);
    if (job.sessionId !== options.sessionId) throw new Error("NPU job not found in this Session");
    return job;
  };
  // Per-binding tickets cannot be inherited by a child or a later Agent run.
  const directTickets = new Map<string, { command: string; cwd: string; target: string; account: string; workspaceRoot: string; runnerId: string; runnerWorkspaceKey?: string; externalScopeId?: string; grantId?: string }>();
  // An approval dispatches once, so a consumed id must not be reported as one
  // that never existed. Keep a bounded record of this run's consumed ids.
  const consumedDirectTickets = new Set<string>();
  const noteConsumedDirectTicket = (authorizationId: string) => {
    consumedDirectTickets.add(authorizationId);
    while (consumedDirectTickets.size > 256) {
      const oldest = consumedDirectTickets.values().next().value;
      if (oldest === undefined) break;
      consumedDirectTickets.delete(oldest);
    }
  };
  const directScope = async (runnerId: string, cwdValue: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    if (options.externalWorkspaceProject) {
      throw new Error("Direct host execution is unavailable to subagents of external workspace Projects");
    }
    const target = resolveExecutionTarget(runnerId);
    options.store.assertSessionWritable(options.sessionId);
    if (!options.rootRunId) throw new Error("Direct execution requires an active owning run");
    const run = await options.store.getSessionRun(options.sessionId, options.rootRunId);
    if (!run || !["running", "blocked"].includes(run.status)) throw new Error("Direct execution consent ended with its run");
    if (options.store.shellExecutions.list(executionOwner).some(record => record.runnerId === runnerId && record.state === "unknown")) {
      throw new Error("Reconcile the unknown target execution outcome before authorizing more host side effects");
    }
    const external = options.workspaceExternalRoot;
    if (external) {
      const session = options.store.getSession(options.sessionId);
      const status = session && await options.store.projectWorkspaceStatus(session.projectId);
      if (status?.workspaceKind !== "external" || !status.exists || !status.writable
        || options.workspaceRoot !== external || options.store.externalRootForSession(options.sessionId) !== external) {
        throw new Error("External workspace changed or is unavailable. Check the Project folder before requesting consent.");
      }
    }
    const runner = await checkRunner(runnerId, signal, true);
    if (!runner.connected) throw new Error("Direct execution requires a reachable Runner. Ask the user or network administrator to check the Runner service, connection and authentication; SSH repair is not provided.");
    const capability = await target.runnerClient.directExecutionCapability(signal, {
      ...(target.runnerWorkspaceKey ? { runnerWorkspaceKey: target.runnerWorkspaceKey } : { workspaceRoot: options.workspaceRoot }),
      ...(external ? { workspaceExternalRoot: external } : {}), cwd: cwdValue,
    });
    if (!capability.available || capability.workspaceRoot === undefined || capability.cwd === undefined) throw new Error("Target direct shell workspace capability is unavailable");
    if (external && (capability.workspaceRoot !== external || !capability.externalScopeId
      || options.store.externalRootForSession(options.sessionId) !== external)) {
      throw new Error("Runner did not confirm the current external workspace");
    }
    // Re-resolve after network I/O: removal from the Session must revoke access.
    resolveExecutionTarget(runnerId);
    signal?.throwIfAborted();
    // The workspace root has one canonical form everywhere the approval is shown
    // or stored. A Runner that still reports "" is normalized here so the card,
    // the description and the ticket can never carry different roots (#1696).
    return { cwd: capability.cwd || ".", workspaceRoot: capability.workspaceRoot, target: capability.target, account: capability.account,
      ...(external ? { externalScopeId: capability.externalScopeId } : {}),
      runnerId, ...(target.runnerWorkspaceKey ? { runnerWorkspaceKey: target.runnerWorkspaceKey } : {}) };
  };
  const common: ExecutionBindings = {
    sandboxNetwork: { request: networkConsent.request },
    directoryAccess: { request: directoryConsent.request },
    directExecution: {
      request: async (input, signal, toolCallId) => {
        const blocked = input.operationId === undefined ? undefined : blockedOperations.get(input.operationId);
        if (input.operationId !== undefined && !blocked) throw new Error("Direct recovery requires this Agent's failed, undispatched operation");
        const runnerId = input.runnerId?.trim() || blocked?.runner.runnerId || "local";
        if (blocked && runnerId !== blocked.runner.runnerId) throw new Error("Direct recovery Runner must match the failed operation");
        if (!input.command.trim() || input.command.length > 20000) throw new Error("Provide a nonempty command of at most 20000 characters");
        const scope = await directScope(runnerId, input.cwd, signal);
        const resource = "direct:" + createHash("sha256").update(JSON.stringify({ ...scope,
          run: options.executionId, agent: options.agentId, session: options.sessionId, command: input.command, executeAfterApproval: input.executeAfterApproval })).digest("hex");
        const authorization = await options.permission.requirePrivilege({ action: "direct_code", executionId: options.executionId,
          toolCallId, resource, signal,
          summary: `DIRECT HOST EXECUTION: Runner ${scope.runnerId}, ${scope.target}, account ${scope.account}, workspace ${scope.workspaceRoot}, cwd ${scope.cwd}. No sandbox filesystem, process or network isolation; host credentials may be accessible. Host effects cannot all be tracked or rolled back. Allow similar covers this kind of command — the program plus its declared subcommands, or the exact line for a program with no declared subcommand — for the rest of this Session on this same Runner, target, account, workspace and cwd, until it is revoked; a flag before the subcommand is complete, a chained line or a wrapped line is covered only as itself. For gh, only the exact command and submission mode match. There is no fixed TTL. ${input.executeAfterApproval ? "Approval immediately runs this command once." : "Approval does not execute."} Command:\n${input.command}`,
          description: {
            account: scope.account, command: input.command, cwd: scope.cwd, kind: "direct-host",
            ...(input.executeAfterApproval ? { executeAfterApproval: true } : {}),
            ...(scope.externalScopeId ? { externalScopeId: scope.externalScopeId } : {}),
            runnerId: scope.runnerId, target: scope.target, workspaceRoot: scope.workspaceRoot, ...permissionScope(),
          } });
        signal?.throwIfAborted();
        if (authorization.action !== "direct_code" || authorization.outcome !== "allowed" || authorization.resource !== resource) throw new Error("Direct authorization scope mismatch");
        const current = await directScope(runnerId, input.cwd, signal);
        if (JSON.stringify(current) !== JSON.stringify(scope)) throw new Error("Target or workspace changed during consent; request new consent");
        if (directTickets.size >= 128) throw new Error("Too many unused direct approvals in this run");
        directTickets.set(authorization.id, { ...scope, command: input.command, grantId: authorization.permissionGrantId });
        return { authorizationId: authorization.id, ...scope, command: input.command, dispatched: false,
          instruction: "No code executed. In a NEW run_direct_shell call, use authorizationId as authorization_id and copy command, cwd, target and account exactly. It waits briefly for completion. Check execution_status only if still pending. Changed scope requires new consent." };
      },
      start: async (input, signal, toolCallId) => {
        signal?.throwIfAborted();
        const ticket = directTickets.get(input.authorizationId);
        // The three ways a submission can fail here need different next actions,
        // so they are reported apart and a mismatch names the value to submit.
        if (!ticket) {
          throw new Error(consumedDirectTickets.has(input.authorizationId)
            ? "Direct execution authorization was already consumed: one approval dispatches once. Request new consent for this command and scope"
            : "Missing direct execution authorization: request consent for this command and scope, then submit the approved values");
        }
        const differences = (["command", "cwd", "target", "account"] as const)
          .filter((field) => ticket[field] !== input[field])
          .map((field) => field === "command"
            ? "command (the submitted command is not the approved one)"
            : `${field} (approved ${JSON.stringify(ticket[field])}, submitted ${JSON.stringify(input[field])}; submit the approved value)`);
        if (differences.length) {
          throw new Error(`Direct execution authorization mismatched: ${differences.join("; ")}`);
        }
        // Consume before the first await: simultaneous calls cannot both dispatch.
        directTickets.delete(input.authorizationId);
        noteConsumedDirectTicket(input.authorizationId);
        const scope = await directScope(ticket.runnerId, input.cwd, signal);
        if (scope.externalScopeId !== ticket.externalScopeId || scope.runnerWorkspaceKey !== ticket.runnerWorkspaceKey
          || scope.cwd !== ticket.cwd || scope.workspaceRoot !== ticket.workspaceRoot || scope.target !== ticket.target || scope.account !== ticket.account) throw new Error("Direct target/account/workspace changed");
        if (ticket.grantId && options.store.getPermissionGrant(ticket.grantId)?.state !== "active") throw new Error("Direct execution grant was revoked");
        signal?.throwIfAborted();
        const directAuthorization = { authorizationId: input.authorizationId, ...scope, runId: options.executionId, agentId: options.agentId };
        return delivered(await options.store.shellExecutions.start(executionOwner, {
          ownerSignal: options.ownerSignal,
          runnerId: ticket.runnerId, turnId: options.executionId, workspaceId: options.store.workspaceIdentity(options.sessionId, options.agentId, ticket.runnerId).id,
        }, () => resolveExecutionTarget(ticket.runnerId).runnerClient,
        (id, dispatch, completionStatus) => options.provenanceRecorder.executeShell({
          agentId: options.agentId, code: ticket.command, cwd: ticket.cwd, directAuthorization,
          executionId: id, dispatch, completionStatus, executionTimeoutMs: options.executionTimeoutMs,
          maxOutputBytes: options.maxOutputBytes, maxWorkspaceBytes: options.maxWorkspaceBytes,
          artifactPathPrefix: options.artifactPathPrefix, parentSubagentId: options.parentSubagentId, explicitHandoff: options.explicitHandoff,
          permissionEpoch: permissionEpochForRunner(options.permission.getEpoch(), ticket.runnerId), runnerId: ticket.runnerId, runnerClient: resolveExecutionTarget(ticket.runnerId).runnerClient,
          ...(ticket.runnerWorkspaceKey ? { runnerWorkspaceKey: ticket.runnerWorkspaceKey } : {}),
          ...(options.workspaceExternalRoot ? { workspaceExternalRoot: options.workspaceExternalRoot } : {}),
          ...(resolveExecutionTarget(ticket.runnerId).remoteHostAlias ? { remoteHostAlias: resolveExecutionTarget(ticket.runnerId).remoteHostAlias } : {}),
          sessionId: options.sessionId, toolCallId, turnId: options.executionId, workspaceRoot: ticket.workspaceRoot,
        })));
      },
    },
    runnerReadiness: {
      check: (machine, signal) => checkRunner(machine, signal),
      wait: waitForRunner,
    },
    timers: {
      create: async (input) => {
        options.store.assertSessionWritable(options.sessionId);
        if ((input.afterMs === undefined) === (input.at === undefined)) throw new Error("Provide exactly one of after_ms or at");
        if (input.afterMs !== undefined && (!Number.isSafeInteger(input.afterMs) || input.afterMs <= 0)) throw new Error("after_ms must be a positive integer");
        if (input.at !== undefined && !/(Z|[+-]\d{2}:\d{2})$/.test(input.at)) throw new Error("at requires an ISO timestamp with timezone");
        const owner = { sessionId: options.sessionId, agentId: options.agentId };
        if (input.executionId) await options.store.shellExecutions.get(input.executionId, owner);
        return options.store.notifications.createTimer(owner, { dueAt: input.at !== undefined ? Date.parse(input.at) : Date.now() + input.afterMs!,
          message: input.message, executionId: input.executionId });
      },
      list: () => options.store.notifications.timers({ sessionId: options.sessionId, agentId: options.agentId }),
      cancel: (id) => {
        const owner = { sessionId: options.sessionId, agentId: options.agentId };
        options.store.notifications.cancelTimer(owner, id);
        return options.store.notifications.timers(owner).find((timer) => timer.id === id);
      },
    },
    schedules: {
      create: async (input, signal) => {
        options.store.assertSessionWritable(options.sessionId);
        const session = options.store.getSession(options.sessionId);
        if (!session) throw new Error("Session not found");
        const owner = { sessionId: options.sessionId, agentId: options.agentId };
        const summary = `Create scheduled task "${input.title}" (${scheduleTimingSummary(input.timing)}, target ${input.target}) in this Session`;
        await options.permission.requirePrivilege({
          action: "host", executionId: options.executionId,
          resource: `schedule:create:${options.sessionId}`,
          ...(signal ? { signal } : {}),
          summary,
          description: { kind: "tool-call", toolName: "schedule_create", detail: `${summary}; prompt: ${input.prompt.slice(0, 500)}` },
        });
        signal?.throwIfAborted();
        try {
          return options.store.schedules.create(owner, {
            projectId: session.projectId, title: input.title, prompt: input.prompt,
            timing: input.timing, target: input.target,
          });
        } catch (error) { return scheduleToolError(error); }
      },
      list: (query) => {
        try {
          return options.store.schedules.list({ sessionId: options.sessionId, agentId: options.agentId }, query);
        } catch (error) { return scheduleToolError(error); }
      },
      view: (id) => {
        try {
          return options.store.schedules.view({ sessionId: options.sessionId, agentId: options.agentId }, id);
        } catch (error) { return scheduleToolError(error); }
      },
      edit: async (input, signal) => {
        options.store.assertSessionWritable(options.sessionId);
        const owner = { sessionId: options.sessionId, agentId: options.agentId };
        try {
          if (input.action === "pause") {
            // The creator/owner may stop a running task without another prompt.
            return options.store.schedules.pause(owner, input.id, input.expectedUpdatedAt);
          }
          if (input.action === "delete") {
            return options.store.schedules.delete(owner, input.id, input.expectedUpdatedAt);
          }
          if (input.action === "resume") {
            await options.permission.requirePrivilege({
              action: "host", executionId: options.executionId,
              resource: `schedule:resume:${options.sessionId}:${input.id}`,
              ...(signal ? { signal } : {}),
              summary: `Resume scheduled task ${input.id} in this Session`,
              description: { kind: "tool-call", toolName: "schedule_edit", detail: `Resume scheduled task ${input.id}` },
            });
            signal?.throwIfAborted();
            return options.store.schedules.resume(owner, input.id, input.expectedUpdatedAt);
          }
          const onlyPause = input.active === false && input.title === undefined && input.prompt === undefined
            && input.timing === undefined && input.target === undefined;
          if (onlyPause) return options.store.schedules.pause(owner, input.id, input.expectedUpdatedAt);
          const changes = [
            ...(input.title !== undefined ? [`title "${input.title}"`] : []),
            ...(input.prompt !== undefined ? ["prompt"] : []),
            ...(input.timing !== undefined ? [`timing ${scheduleTimingSummary(input.timing)}`] : []),
            ...(input.target !== undefined ? [`target ${input.target}`] : []),
            ...(input.active !== undefined ? [`active=${String(input.active)}`] : []),
          ].join(", ") || "task settings";
          const summary = `Update scheduled task ${input.id}: ${changes}`;
          await options.permission.requirePrivilege({
            action: "host", executionId: options.executionId,
            resource: `schedule:update:${options.sessionId}:${input.id}`,
            ...(signal ? { signal } : {}),
            summary,
            description: { kind: "tool-call", toolName: "schedule_edit", detail: summary.slice(0, 600) },
          });
          signal?.throwIfAborted();
          return options.store.schedules.update(owner, input.id, {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
            ...(input.timing !== undefined ? { timing: input.timing } : {}),
            ...(input.target !== undefined ? { target: input.target } : {}),
            ...(input.active !== undefined ? { active: input.active } : {}),
            ...(input.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
          });
        } catch (error) { return scheduleToolError(error); }
      },
    },
    workspaceTransfers: {
      workspaces: () => {
        const candidates = [{ runnerId: "local", description: "Local Workspace" }, ...(options.remoteTargets ?? []).map((target) => ({ runnerId: target.runnerId, description: target.hostAlias }))];
        return candidates.filter((candidate) => {
          try { if (candidate.runnerId !== "local") options.store.assertSessionAllowsRemoteRunner(options.sessionId, candidate.runnerId); return true; } catch { return false; }
        }).map((candidate) => ({ ...candidate, id: options.store.workspaceIdentity(options.sessionId, options.agentId, candidate.runnerId).id }));
      },
      list: () => options.store.transfers.list({ sessionId: options.sessionId, agentId: options.agentId }),
      get: (id: string) => options.store.transfers.get(id, { sessionId: options.sessionId, agentId: options.agentId }),
      cancel: (id: string) => options.store.transfers.cancel(id, { sessionId: options.sessionId, agentId: options.agentId }),
      start: async (input: import("@sciencediscovery/schema").WorkspaceTransferInput, signal?: AbortSignal) => {
        const resolve = (id: string): import("../workspace-transfers.js").TransferEndpoint => {
          options.store.assertSessionWritable(options.sessionId);
          if (id === options.store.workspaceIdentity(options.sessionId, options.agentId).id) return { id, root: options.workspaceRoot };
          const target = options.remoteTargets?.find((target) => options.store.workspaceIdentity(options.sessionId, options.agentId, target.runnerId).id === id);
          if (!target) throw new Error("Workspace is not owned by this Agent or its allowed Runners");
          options.store.assertSessionAllowsRemoteRunner(options.sessionId, target.runnerId);
          return { id, runner: target.runnerClient(), workspaceKey: target.workspaceKey };
        };
        resolve(input.sourceWorkspaceId); resolve(input.targetWorkspaceId);
        await options.permission.requirePrivilege({ action: "host", executionId: options.executionId,
          resource: `workspace-transfer:${input.sourceWorkspaceId}:${input.targetWorkspaceId}`, signal,
          summary: `Copy ${input.files.length} selected files between authorized Workspaces`,
          description: { kind: "file-copy", fileCount: input.files.length } });
        signal?.throwIfAborted();
        resolve(input.sourceWorkspaceId); resolve(input.targetWorkspaceId);
        return options.store.transfers.start({ sessionId: options.sessionId, agentId: options.agentId }, input, { resolve,
          committed: async (file, transfer) => {
            if (transfer.targetWorkspaceId !== options.store.workspaceIdentity(options.sessionId, options.agentId).id) return;
            // Same rule as every other delivery: the file's own mtime keeps the
            // revision current across a listing refresh (#1125).
            const delivered = await stat(resolvePath(options.workspaceRoot, file.targetPath));
            await options.store.recordWorkspaceFileRevision(options.sessionId, {
              path: options.artifactPathPrefix ? `${options.artifactPathPrefix}/${file.targetPath}` : file.targetPath,
              mode: "write", origin: "system", size: file.size, contentHash: file.sha256, modifiedAt: delivered.mtime.toISOString(),
              ...(options.parentSubagentId ? { subagentId: options.parentSubagentId } : {}),
              originMeta: { transferId: transfer.id, sourceSnapshotId: transfer.sourceSnapshotId!,
                sourceWorkspaceId: transfer.sourceWorkspaceId, workspaceId: transfer.targetWorkspaceId },
            });
          },
        });
      },
    },
    ...(options.npuBrokerEnabled ? { npuBroker: {
      cancel: async (jobId: string, signal?: AbortSignal) => {
        options.store.assertSessionWritable(options.sessionId);
        await readSessionNpuJob(jobId);
        await options.permission.requirePrivilege({
          action: "code",
          executionId: options.executionId,
          resource: `npu-job:${jobId}`,
          signal,
          summary: `Cancel host NPU job ${jobId} ${options.permissionScopeLabel}`,
          description: { kind: "npu", operation: "cancel", subject: jobId, ...permissionScope() },
        });
        return await options.runnerClient.cancelNpuJob(jobId, options.sessionId);
      },
      get: async (jobId: string) => await readSessionNpuJob(jobId),
      listWorkloads: async () => await options.runnerClient.listNpuWorkloads(),
      logs: async (jobId: string) => {
        await readSessionNpuJob(jobId);
        return await options.runnerClient.npuJobLogs(jobId, options.sessionId);
      },
      result: async (jobId: string) => {
        await readSessionNpuJob(jobId);
        return await options.runnerClient.npuJobResult(jobId, options.sessionId);
      },
      submit: async (input: Parameters<NonNullable<WorkspaceAgentOptions["npuBroker"]>["submit"]>[0], signal?: AbortSignal) => {
        resolveExecutionTarget("local");
        await options.permission.requirePrivilege({
          action: "code",
          executionId: options.executionId,
          resource: `npu:${input.workloadId}`,
          signal,
          summary: `Run host NPU workload ${input.workloadId} ${options.permissionScopeLabel}`,
          description: { kind: "npu", operation: "run", subject: input.workloadId, ...permissionScope() },
        });
        resolveExecutionTarget("local");
        const { environmentId: selectedId, ...request } = input;
        let environmentId = selectedId;
        const epochRevision = options.permission.getEpoch().environmentRevisionId;
        if (!environmentId && epochRevision) {
          // An epoch freezes audit context, not the executable environment version.
          const revisions = await options.runnerClient.listEnvironmentRevisions();
          environmentId = revisions.find((revision) => revision.id === epochRevision)?.environmentId;
        }
        const environment = environmentId
          ? (await options.runnerClient.listEnvironments()).find((entry) => entry.id === environmentId) : undefined;
        if (environmentId && (!environment || environment.status !== "ready")) throw new Error("Managed environment is missing or not ready");
        return await options.runnerClient.submitNpuJob({
          ...request,
          ...(environment ? { environmentRevisionId: environment.currentRevisionId } : {}),
          sessionId: options.sessionId,
          workspaceRoot: options.workspaceRoot,
        });
      },
    }, observeNpuJob: (job: import("@sciencediscovery/schema").NpuJob, artifacts: Array<{ artifact_id: string; path: string; version: number }>) => {
      // Fire-and-forget mirror: the recorder swallows its own failures (it
      // skips non-terminal jobs and the sink catches its own errors). Wrap in
      // a try/catch here too so a synchronous throw inside the recorder never
      // surfaces to the surrounding ``result`` binding, which would otherwise
      // tear down the agent's view of its own result.
      try {
        options.provenanceRecorder.observeNpuJob(job, {
          artifacts,
          parentSubagentId: options.parentSubagentId,
          sessionId: options.sessionId,
          turnId: options.executionId,
        });
      } catch {
        // Intentional: memory-graph mirror is fire-and-forget.
      }
    } } : {}),
    executePython: async (code: string, signal?: AbortSignal, toolCallId?: string, machine?: string) => {
      options.store.assertSessionWritable(options.sessionId);
      let target = resolveExecutionTarget(machine);
      await options.permission.requirePrivilege({
        action: "code",
        executionId: options.executionId,
        resource: "workspace-code",
        signal,
        ...(toolCallId ? { toolCallId } : {}),
        summary: `Run Python code ${target.remoteHostAlias ? `on ${target.remoteHostAlias} ` : ""}${options.permissionScopeLabel}`,
        description: {
          command: redactPermissionCommand(code),
          kind: "python",
          ...(target.remoteHostAlias ? { remoteHostAlias: target.remoteHostAlias } : {}),
          ...permissionScope(),
        },
      });
      target = await prepareExecutionTarget(machine, signal, toolCallId, "Run Python: " + code);
      return options.provenanceRecorder.executePython({
        agentId: options.agentId,
        code,
        artifactPathPrefix: options.artifactPathPrefix,
        executionTimeoutMs: options.executionTimeoutMs,
        kernelIdleTimeoutMs: options.kernelIdleTimeoutMs,
        maxOutputBytes: options.maxOutputBytes,
        maxWorkspaceBytes: options.maxWorkspaceBytes,
        permissionEpoch: permissionEpochForRunner(options.permission.getEpoch(), target.runnerId),
        ...(options.readOnlyWorkspaceRoot ? { readOnlyWorkspaceRoot: options.readOnlyWorkspaceRoot } : {}),
        ...(target.skillPackagesRoot ? { skillPackagesRoot: target.skillPackagesRoot } : {}),
        runnerId: target.runnerId,
        runnerClient: target.runnerClient,
        ...npuDevices(target.runnerId),
        ...(target.remoteHostAlias ? { remoteHostAlias: target.remoteHostAlias } : {}),
        ...(target.runnerWorkspaceKey ? { runnerWorkspaceKey: target.runnerWorkspaceKey } : {}),
        ...(!target.runnerWorkspaceKey && options.workspaceExternalRoot ? { workspaceExternalRoot: options.workspaceExternalRoot } : {}),
        ...sandboxEgressProxy(target.hostNetwork),
        sessionId: options.sessionId,
        signal,
        ...(toolCallId ? { toolCallId } : {}),
        turnId: options.executionId,
        workspaceRoot: options.workspaceRoot,
        parentSubagentId: options.parentSubagentId, explicitHandoff: options.explicitHandoff,
      });
    },
    executeShell: async (...args) => {
      const { ptcOptions, prepared, shellApprovalSource, networkScope } = await prepareShell(...args);
      return withPtcBridge(ptcOptions, async (bridge) =>
        networkConsent.observe(await options.provenanceRecorder.executeShell({ ...prepared, ...bridge }), prepared.runnerId, args[2],
          networkScope, shellApprovalSource));
    },
    sandboxKindFor,
    githubShell: {
      execution: options.localExecution,
      externalSubagent: options.externalWorkspaceProject,
      operation: githubCliOperation,
      purpose: command => githubCliIntent(command)?.purpose,
      status: () => {
        // Tool construction must still work when local settings storage is unavailable.
        if (!options.store.getGithubAccessSettings) return undefined;
        let settings: import("@sciencediscovery/schema").GithubAccessSettings;
        try {
          settings = options.store.getGithubAccessSettings();
        } catch {
          return undefined;
        }
        const access = epochSandboxNetworkAccess(options.permission.getEpoch());
        return {
          tokenConfigured: settings.tokenConfigured,
          tokenUnreadable: settings.tokenUnreadable,
          apiAllowed: access.mode === "open" || (access.mode === "domain-allowlist"
            && allowedDomainMatches(access.allowedDomains, "api.github.com", 443)),
        };
      },
      capability: async signal => {
        const timeout = AbortSignal.timeout(SANDBOX_KIND_TIMEOUT_MS);
        return resolveExecutionTarget("local").runnerClient
          .executionCapability(false, signal ? AbortSignal.any([signal, timeout]) : timeout)
          .catch(() => undefined);
      },
    },
    shellExecutions: {
      start: async (code, environment, signal, toolCallId, runnerId) => {
        const { ptcOptions, prepared, shellApprovalSource, networkScope } = await prepareShell(code, "ephemeral", signal, toolCallId, runnerId, environment);
        const workspaceId = options.store.workspaceIdentity(options.sessionId, options.agentId, prepared.runnerId).id;
        return delivered(await options.store.shellExecutions.start(executionOwner, {
          background: environment.background,
          ownerSignal: options.ownerSignal,
          runnerId: prepared.runnerId!, turnId: options.executionId,
          workspaceId,
        }, () => resolveExecutionTarget(runnerId).runnerClient,
        (id, dispatch, completionStatus) => withPtcBridge(ptcOptions, async (bridge) =>
          networkConsent.observe(await options.provenanceRecorder.executeShell({ ...prepared, ...bridge, signal: undefined, executionId: id, dispatch, completionStatus }), prepared.runnerId, undefined,
              networkScope, shellApprovalSource)),
        (id) => prepareShellExecutionContext({ ...prepared, executionId: id }),
        (context, failure) => options.provenanceRecorder.commitExistingShellExecutionFailure(context, failure),
        environment.recoveryContext ? { context: environment.recoveryContext,
          requestDigest: createHash("sha256").update(JSON.stringify({
            code, cwd: environment.cwd ?? ".", environmentId: prepared.environmentId ?? null,
            recoveryMetadataPath: environment.recoveryMetadataPath ?? null,
            context: { parentExecutionId: environment.recoveryContext.parentExecutionId,
              recoveryPointId: environment.recoveryContext.recoveryPointId, manifestDigest: environment.recoveryContext.manifestDigest },
            runnerId: prepared.runnerId, workspaceRoot: prepared.workspaceRoot, runnerWorkspaceKey: prepared.runnerWorkspaceKey ?? null,
            workspaceExternalRoot: prepared.workspaceExternalRoot ?? null,
            readOnlyWorkspaceRoot: prepared.readOnlyWorkspaceRoot ?? null, skillPackagesRoot: prepared.skillPackagesRoot ?? null,
            npuDevices: prepared.npuDevices ?? [], networkAccess: epochSandboxNetworkAccess(prepared.permissionEpoch),
            mounts: prepared.permissionEpoch.mounts, explicitHandoff: prepared.explicitHandoff ?? false,
            directoryMounts: epochDirectoryMounts(prepared.permissionEpoch),
            maxOutputBytes: prepared.maxOutputBytes ?? null, maxWorkspaceBytes: prepared.maxWorkspaceBytes ?? null,
          })).digest("hex") } : undefined));
      },
      wait: async (id, waitMs, signal) => {
        const record = await options.store.shellExecutions.get(id, executionOwner);
        if (record.runnerId !== "local") options.store.assertSessionAllowsRemoteRunner(options.sessionId, record.runnerId);
        await reconcileExecution(id, signal);
        return delivered(await options.store.shellExecutions.wait(id, executionOwner, waitMs, signal));
      },
      list: () => options.store.shellExecutions.list(executionOwner).filter((record) => {
        try { if (record.runnerId !== "local") options.store.assertSessionAllowsRemoteRunner(options.sessionId, record.runnerId); return true; } catch { return false; }
      }).map(delivered),
      get: async (id) => {
        const record = await options.store.shellExecutions.get(id, executionOwner);
        if (record.runnerId !== "local") options.store.assertSessionAllowsRemoteRunner(options.sessionId, record.runnerId);
        return delivered(await reconcileExecution(id));
      },
      logs: async (id, cursor) => {
        const page = await options.store.shellExecutions.logs(id, executionOwner, (runnerId) => resolveExecutionTarget(runnerId).runnerClient, cursor);
        // The Runner's page says nothing about the outcome, so a finished
        // execution reports it here: the model that read these logs now knows
        // how the command ended, and nothing is left for a wake to tell it.
        const record = delivered(options.store.shellExecutions.find(id, executionOwner));
        return pending(record) && record.state !== "unknown" ? page : { ...page, state: record.state, ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}) };
      },
      cancel: async (id) => delivered(await options.store.shellExecutions.cancel(id, executionOwner, (runnerId) => resolveExecutionTarget(runnerId).runnerClient)),
    },
    ...(options.scientificEnvironments || options.remoteTargets?.length ? {
      environmentManagement: {
        create: async (
          input: Parameters<NonNullable<WorkspaceAgentOptions["environmentManagement"]>["create"]>[0],
          signal?: AbortSignal,
          runnerId?: string,
        ) => {
          resolveExecutionTarget(runnerId);
          await requireEnvironmentMutation(`Create named ${input.language} environment ${input.name}`,
            { kind: "environment", operation: "create", language: input.language, name: input.name }, signal, runnerId);
          const target = resolveExecutionTarget(runnerId);
          const environment = await target.runnerClient.createEnvironment(input);
          if (!target.runnerWorkspaceKey) await refreshEnvironmentCatalog();
          return environment;
        },
        delete: async (environmentId: string, signal?: AbortSignal, runnerId?: string) => {
          const nameTarget = resolveExecutionTarget(runnerId);
          const name = await environmentDisplayName(environmentId, nameTarget);
          await requireEnvironmentMutation(`Delete named environment ${environmentId}`,
            { kind: "environment", operation: "delete", environmentId, ...(name ? { name } : {}) }, signal, runnerId);
          // Re-resolve after the wait: the Session or Project may have dropped
          // this Runner while the approval card was pending.
          const target = resolveExecutionTarget(runnerId);
          await target.runnerClient.deleteEnvironment(environmentId);
          if (!target.runnerWorkspaceKey) await refreshEnvironmentCatalog();
        },
        install: async (
          environmentId: string,
          input: Parameters<NonNullable<WorkspaceAgentOptions["environmentManagement"]>["install"]>[1],
          signal?: AbortSignal,
          runnerId?: string,
        ) => {
          const nameTarget = resolveExecutionTarget(runnerId);
          const manager = input.manager ?? "conda";
          const name = await environmentDisplayName(environmentId, nameTarget);
          await requireEnvironmentMutation(`Install ${manager} packages in named environment ${environmentId}`,
            { kind: "environment", operation: "install", environmentId, manager, ...(name ? { name } : {}) }, signal, runnerId);
          const target = resolveExecutionTarget(runnerId);
          const resolved = resolveEnvironmentInstallRequest(
            input,
            options.store.getEnvironmentSourceSettings(),
            target.runnerWorkspaceKey ? undefined : options.workspaceRoot,
            target.runnerWorkspaceKey ? undefined : options.workspaceExternalRoot,
          );
          const revision = await target.runnerClient.installEnvironment(
            environmentId,
            { ...resolved, ...(target.runnerWorkspaceKey ? { runnerWorkspaceKey: target.runnerWorkspaceKey } : {}) },
          );
          if (!target.runnerWorkspaceKey) await refreshEnvironmentCatalog();
          return revision;
        },
        list: async (_signal?: AbortSignal, runnerId?: string) => {
          const target = resolveExecutionTarget(runnerId);
          if (target.runnerWorkspaceKey) return target.runnerClient.listEnvironments();
          await refreshEnvironmentCatalog();
          return options.store.listEnvironments();
        },
        setup: async (retry: boolean, signal?: AbortSignal, runnerId?: string) => {
          resolveExecutionTarget(runnerId);
          if (retry) await requireEnvironmentMutation("Set up scientific environments on the selected Runner",
            { kind: "environment", operation: "setup" }, signal, runnerId);
          const target = resolveExecutionTarget(runnerId);
          return retry ? target.runnerClient.setupScientificEnvironments() : target.runnerClient.getEnvironmentSetup();
        },
        uninstall: async (
          environmentId: string,
          input: Parameters<NonNullable<WorkspaceAgentOptions["environmentManagement"]>["uninstall"]>[1],
          signal?: AbortSignal,
          runnerId?: string,
        ) => {
          const nameTarget = resolveExecutionTarget(runnerId);
          const name = await environmentDisplayName(environmentId, nameTarget);
          await requireEnvironmentMutation(`Uninstall packages from named environment ${environmentId}`,
            { kind: "environment", operation: "uninstall", environmentId, ...(name ? { name } : {}) }, signal, runnerId);
          const target = resolveExecutionTarget(runnerId);
          const revision = await target.runnerClient.uninstallEnvironment(environmentId, input);
          if (!target.runnerWorkspaceKey) await refreshEnvironmentCatalog();
          return revision;
        },
      },
      executeScientific: async (
        language: Parameters<NonNullable<WorkspaceAgentOptions["executeScientific"]>>[0],
        code: string,
        environmentRevisionId: string | undefined,
        kernelMode: Parameters<NonNullable<WorkspaceAgentOptions["executeScientific"]>>[3],
        signal?: AbortSignal,
        toolCallId?: string,
        machine?: string,
      ) => {
        options.store.assertSessionWritable(options.sessionId);
        let target = resolveExecutionTarget(machine);
        await options.permission.requirePrivilege({
          action: "code",
          executionId: options.executionId,
          resource: "workspace-code",
          signal,
          ...(toolCallId ? { toolCallId } : {}),
          summary: `Run ${language} code ${target.remoteHostAlias ? `on ${target.remoteHostAlias} ` : ""}${options.permissionScopeLabel}`,
          description: {
            kind: "language",
            language,
            ...(target.remoteHostAlias ? { remoteHostAlias: target.remoteHostAlias } : {}),
            ...permissionScope(),
          },
        });
        target = await prepareExecutionTarget(machine, signal, toolCallId, "Run scientific code: " + code);
        const selection = sessionEnvironment(target.runnerId);
        const selectedRevisionId = selection
          ? selection.environmentId
            ? options.store.listEnvironments().find((environment) => environment.id === selection.environmentId)?.currentRevisionId
            : undefined
          : environmentRevisionId;
        return options.provenanceRecorder.executeScientific({
          agentId: options.agentId,
          code,
          artifactPathPrefix: options.artifactPathPrefix,
          environmentRevisionId: selectedRevisionId,
          executionTimeoutMs: options.executionTimeoutMs,
          kernelIdleTimeoutMs: options.kernelIdleTimeoutMs,
          maxOutputBytes: options.maxOutputBytes,
          maxWorkspaceBytes: options.maxWorkspaceBytes,
          kernelMode,
          language,
          permissionEpoch: permissionEpochForRunner(options.permission.getEpoch(), target.runnerId),
          ...(options.readOnlyWorkspaceRoot ? { readOnlyWorkspaceRoot: options.readOnlyWorkspaceRoot } : {}),
          ...(target.skillPackagesRoot ? { skillPackagesRoot: target.skillPackagesRoot } : {}),
          runnerId: target.runnerId,
          runnerClient: target.runnerClient,
          ...npuDevices(target.runnerId),
          ...(target.remoteHostAlias ? { remoteHostAlias: target.remoteHostAlias } : {}),
          ...(target.runnerWorkspaceKey ? { runnerWorkspaceKey: target.runnerWorkspaceKey } : {}),
          ...(!target.runnerWorkspaceKey && options.workspaceExternalRoot ? { workspaceExternalRoot: options.workspaceExternalRoot } : {}),
          ...sandboxEgressProxy(target.hostNetwork),
          sessionId: options.sessionId,
          signal,
          ...(toolCallId ? { toolCallId } : {}),
          turnId: options.executionId,
          workspaceRoot: options.workspaceRoot,
          parentSubagentId: options.parentSubagentId, explicitHandoff: options.explicitHandoff,
        });
      },
    } : {}),
  };
  return common;
}
