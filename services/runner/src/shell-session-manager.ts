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

import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

import {
  SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
  SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID,
  epochSandboxNetworkAccess,
  filterWorkspaceChangePaths,
  type KernelSession,
  type SandboxKind,
  type SandboxNetworkAccess,
  type ShellExecutionRequest,
  type ShellExecutionResult,
} from "@sciencediscovery/schema";

import { redactSecretEnvironment, redactSecretValues } from "@sciencediscovery/operational-logging";
import type { EgressGatewayRegistry } from "./egress-gateway.js";
import {
  DEFAULT_MAX_OUTPUT_BYTES,
  DEFAULT_MAX_WORKSPACE_BYTES,
  assertSandboxWorkspaceLinks,
  assertSingleWorkspaceMount,
  RESOURCE_LIMIT_MODE,
  RUNNER_VERSION,
  executorSandboxKind,
  executionTimeoutMs,
  directoryMountsKeyOf,
  resolveDirectoryMounts,
  resolveHostRuntimeSupport,
  prepareSandboxEgress,
  prepareSandboxLaunch,
  resolveSandboxSkillRoots,
  resolveQuotaBytes,
  sandboxPathEntries,
  seccompVariantFor,
  spawnSandboxProcess,
  killSandboxProcess,
  truncateToBudget,
  authorizedWorkspaceRoots,
  effectiveWorkspaceQuota,
  validatedWorkspace,
  workspaceBindArguments,
  workspaceQuotaExceededMessage,
  settleWorkspace,
  workspaceLimitFor,
  workspaceRecoveryLimitMessage,
  workspaceSnapshot,
  workspaceUsageBytes,
  type SandboxLaunch,
  type SandboxSkillRoots,
  type ValidatedDirectoryMount,
} from "./executor.js";
import { agentExecutionKey, KeyedTaskQueue } from "./agent-execution.js";
import { SessionEnvProfileStore } from "./session-env-profile.js";
import { resolveRunnerCpuAffinity, type ResolvedCpuAffinity } from "./cpu-affinity.js";

/**
 * Persistent shell worker. The driver loop runs inside
 * the sandboxed bash process itself so `cd` / `export` / `source` performed by
 * evaluated snippets persist in the session. Protocol: one request per stdin
 * line (`<id> <base64(code)>`); one response line
 * `__SA_RESULT__ <id> <exitCode> <b64 stdout> <b64 stderr> <b64 cwd> <b64 env -0> <terminal>`.
 * User code stdin is /dev/null and its stdout/stderr go to files, so the
 * protocol pipe stays driver-only. Unlike the ephemeral `-euo pipefail` shell,
 * a session behaves like an interactive shell: a failing command reports its
 * exit code but does not abort the session (`set -e` / `exit` in user code
 * still end the whole session, which is then recreated with memory lost).
 */
export const SHELL_SESSION_WORKER = String.raw`
__sa_tmp=${"${"}TMPDIR:-/tmp}
__sa_out=$__sa_tmp/.sciencediscovery-shell-stdout
__sa_err=$__sa_tmp/.sciencediscovery-shell-stderr
__sa_current=''
__sa_b64enc() { base64 | tr -d '\n'; }
if printf '' | base64 --decode >/dev/null 2>&1; then
  __sa_b64dec() { base64 --decode; }
else
  __sa_b64dec() { base64 -D; }
fi
__sa_emit() {
  printf '%s %s %s %s %s %s %s %s\n' __SA_RESULT__ "$1" "$2" \
    "$(__sa_b64enc <"$__sa_out" 2>/dev/null)" \
    "$(__sa_b64enc <"$__sa_err" 2>/dev/null)" \
    "$(printf %s "$(builtin pwd -P)" | __sa_b64enc)" \
    "$(env -0 | __sa_b64enc)" "$3"
}
__sa_on_exit() {
  __sa_rc=$?
  if [ -n "$__sa_current" ]; then __sa_emit "$__sa_current" "$__sa_rc" 1; fi
}
trap __sa_on_exit EXIT
while IFS=' ' read -r __sa_id __sa_code; do
  __sa_code=$(printf %s "$__sa_code" | __sa_b64dec)
  : >"$__sa_out"
  : >"$__sa_err"
  __sa_current=$__sa_id
  eval "$__sa_code" </dev/null >"$__sa_out" 2>"$__sa_err"
  __sa_rc=$?
  { set +e +u +o pipefail; } 2>/dev/null
  __sa_current=''
  __sa_emit "$__sa_id" "$__sa_rc" 0
done
`;

const RESULT_MARKER = "__SA_RESULT__";

interface ShellEvalResponse {
  cwd: string;
  env: Record<string, string>;
  exitCode: number;
  id: string;
  stderr: string;
  stdout: string;
  terminal: boolean;
}

interface PendingShellEval {
  abort?: () => void;
  maxOutputBytes: number;
  reject: (error: Error) => void;
  resolve: (response: ShellEvalResponse) => void;
  signal?: AbortSignal;
  timer?: NodeJS.Timeout;
}

function decodeField(field: string): string {
  return Buffer.from(field, "base64").toString("utf8");
}

function parseEnvDump(field: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of decodeField(field).split("\0")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) continue;
    env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return env;
}

class ManagedShellSession {
  readonly session: KernelSession;
  private pending?: PendingShellEval;
  private idleTimer?: NodeJS.Timeout;
  private stderrTail = "";
  private stopped = false;

  constructor(
    readonly child: ChildProcessWithoutNullStreams,
    session: KernelSession,
    readonly launch: SandboxLaunch,
    readonly workspaceRoot: string,
    readonly readOnlyWorkspaceRoot: string | undefined,
    readonly skillPackagesRoot: string | undefined,
    /** The GitHub read token this shell was launched with, if any. */
    readonly githubReadToken: string | undefined,
    /** D1: joined read-only host-directory mounts this session was started with. */
    readonly directoryMountsKey: string,
    private idleTimeoutMs: number,
    /** Invoked exactly once, on every stop path (idle, teardown, exit, error). */
    private readonly onStopped: (shellSession: ManagedShellSession, reason: string) => void,
  ) {
    this.session = session;
    this.idleTimer = this.armIdleTimer();
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const pending = this.pending;
      if (!pending) return;
      const parts = line.split(" ");
      if (parts[0] !== RESULT_MARKER || parts.length !== 8) return;
      const [, id, exitCodeText, stdoutField, stderrField, cwdField, envField, terminalField] = parts as [
        string, string, string, string, string, string, string, string,
      ];
      let stdout = decodeField(stdoutField);
      let stderr = decodeField(stderrField);
      const maxOutputBytes = pending.maxOutputBytes;
      if (maxOutputBytes > 0) {
        const stdoutBytes = Buffer.byteLength(stdout);
        const stderrBytes = Buffer.byteLength(stderr);
        if (stdoutBytes + stderrBytes > maxOutputBytes) {
          // remaining room 0 means drop that stream — do not reuse config "0 = unlimited"
          stdout = truncateToBudget(stdout, Math.min(stdoutBytes, Math.floor(maxOutputBytes * 3 / 4)));
          stderr = truncateToBudget(stderr, Math.max(0, maxOutputBytes - Buffer.byteLength(stdout)));
        }
      }
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.abort) pending.signal?.removeEventListener("abort", pending.abort);
      this.pending = undefined;
      const response = {
        cwd: decodeField(cwdField),
        env: parseEnvDump(envField),
        exitCode: Number.parseInt(exitCodeText, 10) || 0,
        id,
        stderr,
        stdout,
        terminal: terminalField === "1",
      };
      pending.resolve(response);
      if (response.terminal) {
        this.markStopped(`Persistent shell session exited (code ${response.exitCode})`);
      }
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString()}`.slice(-64 * 1024);
    });
    child.once("error", (error) => this.markStopped(error.message));
    child.once("close", (code) => this.markStopped(this.stderrTail.trim()
      ? `Persistent shell session exited (code ${code ?? "unknown"}): ${this.stderrTail.trim()}`
      : `Persistent shell session exited (code ${code ?? "unknown"})`));
  }

  get configuredIdleTimeoutMs(): number {
    return this.idleTimeoutMs;
  }

  get isStopped(): boolean {
    // The child may have exited (user `exit`, crash) before its `close` event
    // delivered markStopped — treat an exited process as stopped immediately
    // so a follow-up execute never writes to a dead stdin.
    return this.stopped || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  async evaluate(
    code: string,
    timeoutMs: number,
    idleTimeoutMs: number,
    maxOutputBytes: number,
    signal?: AbortSignal,
  ): Promise<ShellEvalResponse> {
    if (this.stopped) throw new Error("Persistent shell session is stopped");
    if (this.pending) throw new Error("Persistent shell session is already evaluating code");
    if (!code.trim()) throw new Error("Shell code is required");
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimeoutMs = idleTimeoutMs;
    const id = randomUUID();
    const response = await new Promise<ShellEvalResponse>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            reject(new Error(`Persistent shell evaluation timed out after ${timeoutMs} ms`));
            void this.stop(`Persistent shell evaluation timed out after ${timeoutMs} ms`);
          }, timeoutMs)
        : undefined;
      const abort = () => {
        reject(new Error("Persistent shell eval aborted"));
        void this.stop("Shell eval aborted");
      };
      this.pending = { abort, maxOutputBytes, reject, resolve, signal, timer };
      signal?.addEventListener("abort", abort, { once: true });
      const payload = `${id} ${Buffer.from(code).toString("base64")}\n`;
      this.child.stdin.write(payload, (error) => {
        if (error) {
          signal?.removeEventListener("abort", abort);
          if (timer) clearTimeout(timer);
          this.pending = undefined;
          reject(error);
        }
      });
    });
    this.touch();
    return response;
  }

  /** Session activity (any execution in the Session) keeps the shell alive. */
  touch(): void {
    if (this.stopped) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const now = new Date();
    this.session.lastUsedAt = now.toISOString();
    if (this.idleTimeoutMs > 0) {
      this.session.expiresAt = new Date(now.getTime() + this.idleTimeoutMs).toISOString();
    } else {
      delete this.session.expiresAt;
    }
    this.idleTimer = this.armIdleTimer();
  }

  async stop(reason: string): Promise<void> {
    if (this.stopped) return;
    this.markStopped(reason);
    killSandboxProcess(this.child);
    await this.launch.cleanup?.().catch(() => undefined);
  }

  private markStopped(reason: string): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.session.memoryLostReason = reason;
    this.session.status = "stopped";
    this.failPending(new Error(reason));
    this.onStopped(this, reason);
    void this.launch.cleanup?.().catch(() => undefined);
  }

  private armIdleTimer(): NodeJS.Timeout | undefined {
    return this.idleTimeoutMs > 0
      ? setTimeout(() => {
          void this.stop(`Persistent shell session idle timeout after ${this.idleTimeoutMs} ms`);
        }, this.idleTimeoutMs)
      : undefined;
  }

  private failPending(error: Error): void {
    if (!this.pending) return;
    if (this.pending.timer) clearTimeout(this.pending.timer);
    const pending = this.pending;
    this.pending = undefined;
    if (pending.abort) pending.signal?.removeEventListener("abort", pending.abort);
    pending.reject(error);
  }
}

/** Value-level redaction for one persistent-shell evaluation result. */
export function redactShellEvaluation<T extends { env: Record<string, string>; stderr: string; stdout: string }>(
  response: T,
  secrets: readonly string[],
): T {
  if (secrets.length === 0) return response;
  return {
    ...response,
    env: redactSecretEnvironment(response.env, secrets),
    stderr: redactSecretValues(response.stderr, secrets),
    stdout: redactSecretValues(response.stdout, secrets),
  };
}

/**
 * A persistent shell receives GH_TOKEN once at launch. A later request with a
 * different token (added, replaced or removed — `undefined` means no token)
 * must not reuse it. Exported for tests.
 */
export function shellTokenChanged(launchToken: string | undefined, requestToken: string | undefined): boolean {
  return launchToken !== requestToken;
}

export interface ShellSessionManagerConfig {
  bwrapPath: string;
  sandboxProvider?: SandboxKind;
  seatbeltPath?: string;
  dataDir: string;
  /** [windows-desktop] user-authorized extra workspace roots (validated alongside dataDir). */
  extraWorkspaceRoots?: string[];
  /** Wall-clock limit for a single evaluation inside a session. */
  execTimeoutMs: number;
  idleTimeoutMs?: number;
  maxOutputBytes?: number;
  maxWorkspaceBytes?: number;
  maxCpuCores?: number;
  cpuCoreIds?: number[];
}

/**
 * One persistent shell session per (Session, Agent, Permission Epoch). Each
 * evaluation also sediments the shell's
 * post-eval cwd + exported env into the SessionEnvProfileStore so later
 * python/r/ephemeral-shell executions inherit the whitelisted subset (C).
 */
export class ShellSessionManager {
  private readonly sessions = new Map<string, ManagedShellSession>();
  private readonly lostState = new Map<string, string>();
  private readonly executionQueue = new KeyedTaskQueue();
  private readonly idleTimeoutMs: number;

  constructor(
    private readonly config: ShellSessionManagerConfig,
    private readonly profiles: SessionEnvProfileStore,
    /** Egress gateways for Permission Epochs that grant sandbox network access. */
    private readonly gateways?: EgressGatewayRegistry,
  ) {
    this.idleTimeoutMs = config.idleTimeoutMs ?? 0;
  }

  list(): KernelSession[] {
    return [...this.sessions.values()].map((shellSession) => ({ ...shellSession.session }));
  }

  /** Re-arm idle timers on activity from the shell's owning Agent. */
  touchAgent(sessionId: string, agentId: string): void {
    for (const shellSession of this.sessions.values()) {
      if (shellSession.session.sessionId === sessionId && shellSession.session.agentId === agentId) {
        shellSession.touch();
      }
    }
  }

  async execute(request: ShellExecutionRequest, signal?: AbortSignal): Promise<ShellExecutionResult> {
    const environmentRevisionId = executorSandboxKind(this.config) === "seatbelt"
      ? SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID
      : SYSTEM_SHELL_ENVIRONMENT_REVISION_ID;
    const queueKey = agentExecutionKey(request.permissionEpoch.sessionId, request.agentId);
    return await this.executionQueue.run(queueKey, async () => {
      // Resolve affinity inside the queue so asynchronous host reads cannot
      // reorder concurrent calls before serialization.
      const cpuAffinity = await resolveRunnerCpuAffinity(request, this.config);
      const runtimeKey = JSON.stringify([
        request.permissionEpoch.sessionId,
        request.agentId,
        "shell",
        environmentRevisionId,
        request.permissionEpoch.id,
        cpuAffinity?.cpuAffinity ?? "unlimited",
      ]);
      return await this.executeSerialized(request, runtimeKey, signal, cpuAffinity);
    });
  }

  private async executeSerialized(
    request: ShellExecutionRequest,
    key: string,
    signal?: AbortSignal,
    cpuAffinity?: ResolvedCpuAffinity,
  ): Promise<ShellExecutionResult> {
    if ((request.kernelMode ?? "ephemeral") !== "persistent") {
      throw new Error("Shell session manager requires persistent mode");
    }
    if (!request.executionId?.trim()) throw new Error("Execution ID is required");
    if (request.permissionEpoch.executeGrantScope === "once") {
      throw new Error("Persistent shell sessions are not allowed for once-scoped execute grants");
    }
    const networkAccess = epochSandboxNetworkAccess(request.permissionEpoch);
    assertSingleWorkspaceMount(request.permissionEpoch, "Persistent shell sessions");
    const workspaceRoot = await validatedWorkspace(this.config.dataDir, request.workspaceRoot, authorizedWorkspaceRoots(this.config, request));
    const readOnlyWorkspaceRoot = request.readOnlyWorkspaceRoot
      ? await validatedWorkspace(this.config.dataDir, request.readOnlyWorkspaceRoot, authorizedWorkspaceRoots(this.config, request))
      : undefined;
    const skillRoots = await resolveSandboxSkillRoots(this.config.dataDir, workspaceRoot, request.skillPackagesRoot);
    const maxWorkspaceBytes = effectiveWorkspaceQuota(resolveQuotaBytes(
      request.maxWorkspaceBytes,
      this.config.maxWorkspaceBytes ?? DEFAULT_MAX_WORKSPACE_BYTES,
      "maxWorkspaceBytes",
    ), request);
    const maxOutputBytes = resolveQuotaBytes(
      request.maxOutputBytes,
      this.config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      "maxOutputBytes",
    );
    // A workspace already over its quota is admitted with its current size as the limit (#2279).
    const workspaceLimit = await workspaceLimitFor(this.config.dataDir, workspaceRoot, maxWorkspaceBytes);

    const sessionId = request.permissionEpoch.sessionId;
    const agentKey = agentExecutionKey(sessionId, request.agentId);
    for (const [existingKey, existing] of this.sessions) {
      if (existingKey === key || existing.session.sessionId !== sessionId) continue;
      if (existing.session.agentId !== request.agentId) continue;
      await existing.stop("Permission Epoch changed; the persistent shell environment was lost");
    }
    let shellSession = this.sessions.get(key);
    if (shellSession?.isStopped) {
      this.lostState.set(agentKey, shellSession.session.memoryLostReason
        ?? "Persistent shell session exited; the persistent shell environment was lost");
      this.sessions.delete(key);
      this.profiles.clear(sessionId, request.agentId, request.permissionEpoch.id);
      shellSession = undefined;
    }
    // Skill selection can legitimately change inside one Session-Agent identity.
    // A started sandbox cannot re-bind, so restart it and report the loss rather
    // than failing the execution the way a real mount conflict does.
    if (shellSession
      && shellSession.skillPackagesRoot !== skillRoots?.packagesRoot
      && shellSession.workspaceRoot === workspaceRoot
      && shellSession.readOnlyWorkspaceRoot === readOnlyWorkspaceRoot) {
      await shellSession.stop("Selected Skills changed; the persistent shell environment was lost");
      this.lostState.set(agentKey, shellSession.session.memoryLostReason
        ?? "Selected Skills changed; the persistent shell environment was lost");
      this.sessions.delete(key);
      this.profiles.clear(sessionId, request.agentId, request.permissionEpoch.id);
      shellSession = undefined;
    }
    // A persistent shell receives GH_TOKEN once at launch. If the credential
    // changed and the API's teardown did not reach this Runner, never evaluate
    // with the stale token: stop the shell and start a fresh one with the
    // current request's token (the caller sees the environment loss).
    if (shellSession
      && shellTokenChanged(shellSession.githubReadToken, request.githubReadToken)
      && shellSession.workspaceRoot === workspaceRoot
      && shellSession.readOnlyWorkspaceRoot === readOnlyWorkspaceRoot
      && shellSession.skillPackagesRoot === skillRoots?.packagesRoot) {
      await shellSession.stop("GitHub access credential changed; persistent memory was lost");
      this.lostState.set(agentKey, shellSession.session.memoryLostReason
        ?? "GitHub access credential changed; persistent memory was lost");
      this.sessions.delete(key);
      this.profiles.clear(sessionId, request.agentId, request.permissionEpoch.id);
      shellSession = undefined;
    }
    if (request.directoryMounts?.length) {
      throw new Error("One-use directory authorizations are not supported on persistent shell sessions; pass the mounts via the Permission Epoch or use ephemeral mode");
    }
    // D1: a persistent session is a resident sandbox; its mount set is fixed
    // at start. The epoch snapshot is the standing authorization, so resolve
    // it here once — a re-used session must see exactly the same set.
    const directoryMounts = await resolveDirectoryMounts(this.config.dataDir, request);
    const directoryMountsKey = directoryMountsKeyOf(directoryMounts);
    if (!shellSession) {
      shellSession = await this.startSession(request, key, workspaceRoot, readOnlyWorkspaceRoot, skillRoots, networkAccess, directoryMounts, cpuAffinity);
      this.sessions.set(key, shellSession);
    } else if (shellSession.workspaceRoot !== workspaceRoot
      || shellSession.readOnlyWorkspaceRoot !== readOnlyWorkspaceRoot
      || shellSession.skillPackagesRoot !== skillRoots?.packagesRoot
      || shellSession.directoryMountsKey !== directoryMountsKey) {
      throw new Error("Persistent shell Session-Agent identity cannot be reused with different workspace mounts");
    }
    // Snapshot before evaluating: a loss caused by THIS evaluation (e.g. user
    // `exit`) must surface on the NEXT call, not consume itself here.
    const memoryStateLost = this.lostState.has(agentKey) ? this.takeLostState(agentKey) : undefined;

    await assertSandboxWorkspaceLinks(this.config, shellSession.launch, workspaceRoot, readOnlyWorkspaceRoot, signal);
    const before = await workspaceSnapshot(workspaceRoot);
    const startedAt = new Date().toISOString();
    let checkingQuota = false;
    const quotaTimer = workspaceLimit.whileRunning > 0
      ? setInterval(() => {
          if (checkingQuota) return;
          checkingQuota = true;
          void workspaceUsageBytes(workspaceRoot).then((bytes) => {
            if (bytes > workspaceLimit.whileRunning) {
              void shellSession!.stop(workspaceLimit.recovery
                ? workspaceRecoveryLimitMessage(workspaceLimit.ceiling, 0, false)
                : workspaceQuotaExceededMessage(workspaceLimit.ceiling));
            }
          }).finally(() => { checkingQuota = false; });
        }, 100)
      : undefined;
    let response: ShellEvalResponse;
    try {
      response = await shellSession.evaluate(
        request.code,
        executionTimeoutMs(request.executionTimeoutMs, this.config.execTimeoutMs),
        executionTimeoutMs(request.kernelIdleTimeoutMs, this.idleTimeoutMs),
        maxOutputBytes,
        signal,
      );
    } catch (error) {
      // A recovery execution that was stopped must not keep what it created either.
      await settleWorkspace(this.config.dataDir, workspaceRoot, workspaceLimit).catch(() => undefined);
      throw error;
    } finally {
      if (quotaTimer) clearInterval(quotaTimer);
    }
    // The token is a profile-reserved key so it never sediments, but a command
    // may still echo it into stdout/stderr or export a copy under another name:
    // the returned result and the stored profile only see redacted text. The
    // launch token is included as well so a stale shell (if one is ever reused)
    // cannot echo the value it was started with.
    const secrets = [request.githubReadToken, shellSession.githubReadToken].filter((value): value is string => Boolean(value));
    response = redactShellEvaluation(response, secrets);
    await settleWorkspace(this.config.dataDir, workspaceRoot, workspaceLimit);
    // Sediment the post-eval shell state for later cross-language injection.
    // Skipped when the session died mid-eval (the exit trap still reported).
    if (!shellSession.isStopped) {
      this.profiles.update(
        sessionId,
        request.agentId,
        request.permissionEpoch.id,
        response.cwd,
        response.env,
      );
    }
    const after = await workspaceSnapshot(workspaceRoot);
    const allPaths = [...after.keys()];
    const relatedPaths = [...new Set([...before.keys(), ...allPaths])];
    const createdFiles = filterWorkspaceChangePaths(
      allPaths.filter((path) => !before.has(path)).toSorted(), relatedPaths);
    const modifiedFiles = filterWorkspaceChangePaths(
      [...after.entries()]
        .filter(([path, fingerprint]) => before.has(path) && before.get(path) !== fingerprint)
        .map(([path]) => path)
        .toSorted(), relatedPaths);
    return {
      cgroupMode: RESOURCE_LIMIT_MODE,
      ...(shellSession.launch.cpuAffinity !== undefined
        ? { assignedCpuCores: shellSession.launch.assignedCpuCores, cpuAffinity: shellSession.launch.cpuAffinity }
        : {}),
      createdFiles,
      environmentRevisionId: executorSandboxKind(this.config) === "seatbelt"
        ? SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID
        : SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
      environmentVariables: response.env,
      executionId: request.executionId,
      exitCode: response.exitCode,
      finishedAt: new Date().toISOString(),
      kernelId: shellSession.session.id,
      kernelMode: "persistent",
      language: "shell",
      ...(memoryStateLost !== undefined ? { memoryStateLost } : {}),
      modifiedFiles,
      networkAccessRevision: networkAccess.revision,
      networkPolicy: networkAccess.mode,
      runnerVersion: RUNNER_VERSION,
      sandbox: executorSandboxKind(this.config),
      startedAt,
      stderr: response.stderr,
      ...(shellSession.launch.writableRoots ? { writableRoots: shellSession.launch.writableRoots } : {}),
      stdout: response.stdout,
      workingDirectory: response.cwd,
    };
  }

  async teardownSession(sessionId: string, reason: string): Promise<number> {
    let count = 0;
    for (const shellSession of [...this.sessions.values()]) {
      if (shellSession.session.sessionId !== sessionId) continue;
      await shellSession.stop(reason);
      count += 1;
    }
    this.profiles.clearSession(sessionId);
    return count;
  }

  async teardownKernel(kernelId: string, reason: string): Promise<number> {
    for (const shellSession of [...this.sessions.values()]) {
      if (shellSession.session.id !== kernelId) continue;
      await shellSession.stop(reason);
      return 1;
    }
    return 0;
  }

  async close(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((shellSession) => shellSession.stop("Runner stopped")));
    this.sessions.clear();
    this.lostState.clear();
  }

  private takeLostState(agentKey: string): string {
    const reason = this.lostState.get(agentKey)!;
    this.lostState.delete(agentKey);
    return reason;
  }

  private async startSession(
    request: ShellExecutionRequest,
    key: string,
    workspaceRoot: string,
    readOnlyWorkspaceRoot: string | undefined,
    skillRoots: SandboxSkillRoots | undefined,
    networkAccess: SandboxNetworkAccess,
    directoryMounts: ValidatedDirectoryMount[],
    cpuAffinity?: ResolvedCpuAffinity,
  ): Promise<ManagedShellSession> {
    const id = `shell-${randomUUID()}`;
    const workspaceBinds = workspaceBindArguments(workspaceRoot, readOnlyWorkspaceRoot);
    // A fresh session always starts from the clearenv baseline: the profile is
    // produced by this shell, not consumed by it.
    const sandbox = executorSandboxKind(this.config);
    if (sandbox === "none") {
      // [windows-desktop] Ephemeral shell runs through the environment's
      // m2-bash (executor.executeEnvironmentShell); this guard protects persistent
      // shell sessions (resident workers), which wait for the WSL sandbox plugin.
      throw new Error("Persistent shell sessions require a sandboxed runner; the direct-execution provider (Windows) supports ephemeral shell only");
    }
    if (sandbox === "appcontainer") {
      // AppContainer v1 launches one process per execution through sdbox.exe;
      // a resident shell session has no supported launch yet.
      throw new Error("Persistent shell sessions are not available in the AppContainer sandbox; use ephemeral shell execution");
    }
    const launch = await prepareSandboxLaunch(this.config, {
      chdir: workspaceBinds.chdir,
      cpuAffinity: cpuAffinity?.cpuAffinity,
      assignedCpuCores: cpuAffinity?.assignedCpuCores,
      directoryBinds: directoryMounts,
      egress: await prepareSandboxEgress(this.config.dataDir, networkAccess, this.gateways, sandbox, request.sandboxEgressProxy),
      environmentBinds: [],
      environmentPaths: [],
      githubReadToken: request.githubReadToken,
      hostInterpreterMasks: [],
      hostRuntimeSupport: await resolveHostRuntimeSupport(),
      language: "shell",
      pathEnv: sandboxPathEntries(sandbox).join(":"),
      readOnlyWorkspaceRoot,
      skillRoots,
      workspaceBindArgs: workspaceBinds.args,
      workspaceMount: workspaceBinds.chdir,
      workspaceRoot,
    });
    const commandArguments = [
      sandbox === "seatbelt" ? "/bin/bash" : "/usr/bin/bash",
      "--noprofile", "--norc", "-c", SHELL_SESSION_WORKER,
    ];
    const child = await spawnSandboxProcess(
      this.config,
      launch,
      commandArguments,
      seccompVariantFor(networkAccess),
    );
    if (!child.stdin || !child.stdout || !child.stderr) {
      killSandboxProcess(child);
      throw new Error("Runner failed to create persistent shell streams");
    }
    const now = new Date();
    const idleTimeoutMs = executionTimeoutMs(request.kernelIdleTimeoutMs, this.idleTimeoutMs);
    const session: KernelSession = {
      agentId: request.agentId,
      createdAt: now.toISOString(),
      environmentRevisionId: sandbox === "seatbelt"
        ? SYSTEM_SHELL_SEATBELT_ENVIRONMENT_REVISION_ID
        : SYSTEM_SHELL_ENVIRONMENT_REVISION_ID,
      ...(idleTimeoutMs > 0 ? { expiresAt: new Date(now.getTime() + idleTimeoutMs).toISOString() } : {}),
      id,
      kernelMode: "persistent",
      language: "shell",
      lastUsedAt: now.toISOString(),
      permissionEpochId: request.permissionEpoch.id,
      sessionId: request.permissionEpoch.sessionId,
      status: "running",
    };
    return new ManagedShellSession(
      child as ChildProcessWithoutNullStreams,
      session,
      launch,
      workspaceRoot,
      readOnlyWorkspaceRoot,
      skillRoots?.packagesRoot,
      request.githubReadToken,
      directoryMountsKeyOf(directoryMounts),
      idleTimeoutMs,
      (shellSession, reason) => {
        if (this.sessions.get(key) === shellSession) this.sessions.delete(key);
        this.lostState.set(agentExecutionKey(shellSession.session.sessionId, shellSession.session.agentId), reason);
        this.profiles.clear(
          shellSession.session.sessionId,
          shellSession.session.agentId,
          shellSession.session.permissionEpochId,
        );
      },
    );
  }
}
