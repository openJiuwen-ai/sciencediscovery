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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { access, chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net";
import { delimiter, resolve } from "node:path";
import type { TestContext } from "node:test";

import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

import { createRunnerServer, type RunnerConfig } from "@sciencediscovery/runner";
import { RemoteComputeClient, type RemoteSshAccess, type RemoteTransport, type RunnerClient } from "@sciencediscovery/executor";
import { ModelCatalogFetchError } from "@sciencediscovery/model";
import { PermissionWaitExpiredError, resolveModelFacts } from "@sciencediscovery/schema";
import type {
  ApiError,
  ArtifactAnnotation,
  ArtifactDerivation,
  ArtifactReviewRun,
  ArtifactVersionProvenance,
  ArtifactVersionDiff,
  ConfirmSkillReviewDraftResult,
  CreateGitSkillReviewDraftsResponse,
  GitSkillRepositoryInspection,
  CreateGitSkillReviewDraftsRequest,
  ImportSkillFromGitRequest,
  MergeSkillReviewDraftsRequest,
  InspectGitSkillRepositoryRequest,
  CreateProjectResponse,
  DeletionImpact,
  Environment,
  EnvironmentInstallStatus,
  EnvironmentRevision,
  EnvironmentSourceSettings,
  ExecutionRun,
  ModelConnectivityTestResult,
  ModelProfile,
  ModelCatalogDetails,
  ModelProvider,
  ModelProviderPreset,
  McpInvocation,
  InkReading,
  InkStatus,
  McpToolResult,
  PaperAcquisition,
  PaperVisionRun,
  PermissionAuthorization,
  PermissionDecisionResult,
  PermissionEpoch,
  PermissionGrant,
  PermissionRequest,
  ProxySettingsDetails,
  ProviderModelList,
  ProviderModelPreview,
  RunStreamEvent,
  PromptManifest,
  Project,
  ReviewFeedback,
  ReviewerAuditTask,
  RuntimeSettingsDetails,
  RuntimeStatus,
  RemoteHostTarget,
  Session,
  SessionArtifactOutput,
  SessionDetail,
  SessionRun,
  SessionRunEvent,
  SessionThinkingControls,
  SessionUsageSummary,
  RunnerHealth,
  ScientificEnvironmentSetup,
  ScientificArtifact,
  ScientificArtifactVersion,
  SkillDeletionImpact,
  SkillDescriptor,
  SkillDetail,
  SkillLibrary,
  SkillLibraryVersion,
  SkillReviewDraft,
  SkillReviewDraftSummary,
  Specialist,
  Subagent,
  SubagentStep,
  SystemTimeoutSettings,
  WorkbenchSearchResponse,
  WorkspaceFile,
  WorkspaceFileProvenance,
  WorkspaceUploadResult,
} from "@sciencediscovery/schema";
import { createLocalSessionTitle, DEFAULT_MODEL_CONNECTIVITY_TIMEOUT_MS, DEFAULT_SYSTEM_TIMEOUT_SETTINGS, fallbackSessionTitle, UNTITLED_SESSION_TITLE } from "@sciencediscovery/schema";
import {
  createWorkspaceTools,
  DEFAULT_MAX_CONCURRENT_SUBAGENTS,
} from "@sciencediscovery/workspace";
import {
  DEFAULT_SUBAGENT_MAX_TURNS,
  DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
} from "@sciencediscovery/orchestration";
import { strToU8, unzipSync, zipSync } from "fflate";
import { RefStore, VersionStore, withWorkspaceMutation, workspaceHeadName } from "@sciencediscovery/cas";

import {
  aggregateToolText,
  closeApiServer,
  createApiServer as createProductionApiServer,
  createDeltaCoalescingSink,
  loadServerConfig,
  prepareSubagentHandoff,
  MAX_SUBAGENT_HANDOFF_FILE_BYTES,
  publishRunEvent,
  recoverSessionRuns,
  waitForPermissionDecision,
  type ServerConfig,
} from "./server.js";
import { waitUntil } from "../../../test/helpers/wait-until.js";
import { offlineMcpTransport } from "./mcp/offline-transport.fixture.js";
import { discoverOwnedModelTool } from "./http.fixture.js";
import { createJiuwenSwarmAgentFactory } from "./agent-run/jiuwenswarm-agent.js";
import { SkillCatalog } from "@sciencediscovery/specialist";
import { DEFAULT_AGENT_IDLE_TIMEOUT_MS, type NativeAgentOptions } from "./native-agent/index.js";
import { createPublicBiomedSources } from "@sciencediscovery/mcp-sources";
import { SAMPLE_SESSION_MARKER } from "./sample-session/index.js";
import { PermissionRequestExpiredError, SessionStore } from "./store.js";
import { EvolutionStore } from "./evolution/store.js";
import type { McpCatalog, McpInvokeResponse } from "@sciencediscovery/schema";
import type { McpTransportClient } from "@sciencediscovery/data-source";

const authorization = { authorization: "Bearer test-token" };
const execFileAsync = promisify(execFile);

test("closing an API during startup waits for evolution initialization", async () => {
  const root = resolve(process.cwd(), ".tmp", `startup-close-${randomUUID()}`);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const initializeStarted = new Promise<void>((resolveStarted) => { started = resolveStarted; });
  const originalInitialize = EvolutionStore.prototype.initialize;
  let server: ReturnType<typeof createProductionApiServer> | undefined;
  let closing: Promise<void> | undefined;
  EvolutionStore.prototype.initialize = async function (): Promise<void> {
    started();
    await gate;
    await originalInitialize.call(this);
  };
  try {
    server = createProductionApiServer(testConfig(root));
    await initializeStarted;
    let closed = false;
    closing = closeApiServer(server).then(() => { closed = true; });
    await new Promise((done) => setTimeout(done, 20));
    assert.equal(closed, false);
    release();
    await closing;
  } finally {
    release();
    EvolutionStore.prototype.initialize = originalInitialize;
    if (server) await (closing ?? closeApiServer(server));
    await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
  }
});

/**
 * Agent turns run on JiuwenSwarm (behind a real adapter) in the tests that declare `swarm:required`: the shared
 * runner starts one instance for them and gives only their process SCIENCE_AGENT_EXECUTOR=jiuwenswarm, one test
 * at a time; every other test here runs on the built-in loop. A test that starts a gateway turn declares it.
 * Some assertions are true only
 * of one backend and are branched on this: JiuwenSwarm has one set of skills for every session
 * (Settings > Skills, not per-Project/Session selection),
 * and it runs behind extra process hops (Node API -> Python adapter -> JiuwenSwarm gateway), which
 * some very tight built-in-loop timing assumptions do not survive unchanged.
 */
const onJiuwenSwarm = process.env.SCIENCE_AGENT_EXECUTOR?.trim() === "jiuwenswarm";

/**
 * Historical background for the unreviewed cases below (not the current wrapper policy).
 * The wrapper now defaults to SUBAGENTS=task, with an explicit jiuwenswarm override;
 * this does not automatically reclassify previously unreviewed cases.
 * Previously, scripts/with-jiuwenswarm.sh left subagent delegation at its real-deployment default:
 * JiuwenSwarm's own native subagent_spawn/subagent_wait, not ScienceDiscovery's task-delegation bridge
 * (SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS=task, an opt-in a caller reaches for on purpose, trading native
 * subagent_spawn for full sandbox/approval/provenance parity — see gap 1a in
 * docs/{en,zh}/reference/jiuwenswarm-migration-status.md). Two consequences for every test below that
 * delegates through startSubagentModel's scripted "task" call:
 *
 * 1. Under this executor's default, JiuwenSwarm deletes "task" from the tools a run offers and expects
 *    subagent_spawn/subagent_wait instead (jiuwenswarm-agent.ts); a scripted stub that cannot read the
 *    system prompt keeps calling the now-absent "task", and the adapter answers deterministically with
 *    "Ability not found in resource_mgr: task" — not what any of these tests mean to exercise.
 * 2. Turning SUBAGENTS=task back on to keep the stub's calls routing (an earlier version of this file
 *    did exactly that in with-jiuwenswarm.sh) does make the bridge itself work, but its nested turn — a
 *    second, independent POST /agent/runs — then hits a real JiuwenSwarm 0.2.6 gateway limitation:
 *    once that nested run's result reaches the parent's MCP session, the gateway does not reliably
 *    resume the parent run's own next turn, stalling it for minutes until ScienceDiscovery's own
 *    idle-timeout watchdog fails it ("Agent run stalled: no gateway progress for N ms") — confirmed
 *    non-deterministic per test (one test passed three times in isolation, then failed the identical
 *    way as part of a longer run), consistent with load or state on the shared instance rather than a
 *    fixed set of affected calls. See gap 10 for the full evidence.
 *
 * Either way there is nothing to usefully verify against this executor: what these tests exist to
 * check — ScienceDiscovery's own permission/sandbox/provenance handling of a subagent's actions — is
 * code that a deployment running JiuwenSwarm's own default subagent_spawn never reaches in the first
 * place (see gap 1a), and the opt-in bridge that would reach it cannot be relied on end to end under
 * this JiuwenSwarm version. They pass on the built-in loop, which no gated run uses on this branch.
 *
 * So these tests carry `status:unreviewed` and are outside the shared plan, rather than skipping at
 * run time: selection cannot read the backend, and a selected test that skips fails the run. They
 * come back through the `executor` tag dimension (issue #126), which can plan them on the built-in
 * loop, or when a JiuwenSwarm version fixes the gateway limitation. Kept, not deleted, for both.
 */

// General API fixtures do not own live Python MCP servers. MCP integration
// cases pass their explicit transport; an unexpected invocation fails closed.
function createApiServer(...[config, dependencies]: Parameters<typeof createProductionApiServer>) {
  return createProductionApiServer(config, { mcpTransport: offlineMcpTransport, ...dependencies });
}

interface TestSseEvent {
  subagent?: { id: string };
  subagentId?: string;
  type: string;
  [key: string]: unknown;
}

function pythonCommand(code: string): string {
  return `python3 - <<'PY'\n${code}\nPY`;
}

function parseSseEvents(stream: string): TestSseEvent[] {
  return stream.split("\n\n").flatMap((frame) => {
    const data = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    return data ? [JSON.parse(data) as TestSseEvent] : [];
  });
}

function rootSseGolden(stream: string): string[] {
  return parseSseEvents(stream)
    .filter((event) =>
      !event.type.startsWith("subagent.")
      && event.type !== "run.queued"
      && event.type !== "run.status"
      // Evidence-only records are not chat milestones; checked independently below.
      && event.type !== "agent.record"
      && event.type !== "model.input"
    )
    .map((event) => event.type);
}

function subagentSseGoldens(stream: string): string[][] {
  const lanes = new Map<string, string[]>();
  const previousSnapshots = new Map<string, SubagentStep>();
  for (const event of parseSseEvents(stream)) {
    if (!event.type.startsWith("subagent.")) continue;
    const id = event.subagentId ?? event.subagent?.id;
    assert.ok(id, `subagent SSE event ${event.type} must carry an id`);
    const lane = lanes.get(id) ?? [];
    const step = event.type === "subagent.step" ? event.step as SubagentStep | undefined : undefined;
    const previous = previousSnapshots.get(id);
    if (step && ["assistant", "thinking"].includes(step.kind)) {
      previousSnapshots.set(id, step);
      // Live message snapshots are transient, timing-dependent broadcasts.
      // Collapse only adjacent monotonic updates of the same message; preserve
      // distinct IDs, tool states and every update/usage ordering milestone.
      if (previous?.id === step.id && previous.kind === step.kind && previous.status === step.status) {
        assert.ok(step.content.startsWith(previous.content), "A streamed message snapshot must retain its previous content");
        continue;
      }
    } else previousSnapshots.delete(id);
    lane.push(event.type);
    lanes.set(id, lane);
  }
  return [...lanes.values()].sort((left, right) => left.join(",").localeCompare(right.join(",")));
}

/**
 * Compact SSE summary for an assertion message.
 *
 * A bare count assertion fails as "1 !== 2", which says nothing about which
 * call went missing or where the switch landed relative to it. This keeps both
 * answers in the CI log without dumping the stream: per-type counts, then the
 * ordered type sequence with consecutive repeats collapsed and the tail capped.
 */
function sseDiagnostics(events: TestSseEvent[]): string {
  const counts = new Map<string, number>();
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
  const tally = [...counts.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([type, count]) => `${type}=${count}`)
    .join(" ");

  const sequence: Array<{ count: number; type: string }> = [];
  for (const event of events) {
    const last = sequence.at(-1);
    if (last?.type === event.type) last.count += 1;
    else sequence.push({ count: 1, type: event.type });
  }
  const rendered = sequence.map((run) => run.count > 1 ? `${run.type}x${run.count}` : run.type);
  const capped = rendered.length > 40
    ? [...rendered.slice(0, 20), `…(${rendered.length - 40} more)…`, ...rendered.slice(-20)]
    : rendered;

  return `counts{ ${tally} } order[ ${capped.join(" > ")} ]`;
}

/**
 * Compact permission-authorization summary for an assertion message: the fields
 * these tests actually turn on, so a failure shows whether a call was prompted
 * and under which mode instead of only how many records exist.
 */
function authorizationDiagnostics(records: readonly PermissionAuthorization[]): string {
  const rows = records.map((record) => [
    record.source,
    record.approvalMode,
    record.outcome,
    record.permissionRequestId ? "prompted" : "unprompted",
  ].join("/"));
  return `authorizations(${records.length})[ ${rows.join(" | ")} ]`;
}

function testConfig(dataDir: string, runnerUrl = "http://127.0.0.1:1"): ServerConfig {
  return {
    authToken: "test-token",
    dataDir,
    gatewayIdleTimeoutMs: 240_000,
    gatewayTurnTimeoutMs: 0,
    host: "127.0.0.1",
    kernelIdleTimeoutMs: 0,
    // No packaging snapshot in tests: the catalog stays empty unless a test installs one.
    modelCatalogPath: resolve(dataDir, "model-catalog/absent.json"),
    paperPythonPath: resolve(process.cwd(), "../paper/.venv/bin/python"),
    paperWorkerPath: resolve(process.cwd(), "../paper/paper_worker.py"),
    port: 0,
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
    runnerMaxOutputBytes: 1_000_000,
    runnerMaxWorkspaceBytes: 10_737_418_240,
    runnerToken: "runner-test-token",
    runnerUrl,
    sshConfigPath: resolve(dataDir, "ssh-config"),
    staticDir: resolve(dataDir, "missing-web-dist"),
    workspaceUpload: {
      maxFileBytes: 1_000_000,
      maxRequestBytes: 10_000_000,
      maxWorkspaceBytes: 10_737_418_240,
    },
    memoryGraph: { url: "http://127.0.0.1:17674", internalToken: "test" },
    evolve: { url: "", internalToken: "" },
  };
}

/**
 * bubblewrap option arities, so the stand-in can find where the sandbox
 * arguments end and the command begins. An unknown option aborts rather than
 * guessing: a silently misparsed launch would run the wrong argv.
 */
const BWRAP_ARITY: Record<string, number> = {
  "--args": 1, "--argv0": 1, "--as-pid-1": 0, "--bind": 2, "--bind-data": 2,
  "--bind-try": 2, "--block-fd": 1, "--cap-add": 1, "--cap-drop": 1, "--chdir": 1,
  "--chmod": 2, "--clearenv": 0, "--dev": 1, "--dev-bind": 2, "--dev-bind-try": 2,
  "--die-with-parent": 0, "--dir": 1, "--disable-userns": 0, "--file": 2,
  "--gid": 1, "--hostname": 1, "--info-fd": 1, "--json-status-fd": 1,
  "--lock-file": 1, "--mqueue": 1, "--new-session": 0, "--perms": 1, "--pidns": 1,
  "--proc": 1, "--remount-ro": 1, "--ro-bind": 2, "--ro-bind-data": 2,
  "--ro-bind-try": 2, "--seccomp": 1, "--setenv": 2, "--share-net": 0, "--size": 1,
  "--symlink": 2, "--sync-fd": 1, "--tmpfs": 1, "--uid": 1, "--unsetenv": 1,
  "--unshare-all": 0, "--unshare-cgroup": 0, "--unshare-cgroup-try": 0,
  "--unshare-ipc": 0, "--unshare-net": 0, "--unshare-pid": 0, "--unshare-user": 0,
  "--unshare-user-try": 0, "--unshare-uts": 0, "--userns": 1, "--userns2": 1,
};

/**
 * A bubblewrap stand-in that runs the command for real but without namespaces.
 *
 * These tests assert on what an execution produces — stdout, exit codes,
 * timeout notices, subagent step contents — not on whether it was isolated.
 * Isolation is covered by services/runner's own suite and by the mocked E2E
 * journeys, both of which need a working sandbox. Using this stand-in here
 * makes the API suite deterministic on any host, including CI runners whose
 * container drops CAP_SYS_ADMIN and so cannot create a namespace at all.
 *
 * It translates the sandbox's view back to the host: bind destinations map to
 * their sources, so `--chdir /workspace` lands in the real workspace directory
 * and arguments naming sandbox paths resolve to the files they were bound from.
 */
async function writePassthroughBwrap(root: string): Promise<string> {
  await mkdir(root, { recursive: true });
  const implementation = resolve(root, "bwrap-passthrough.mjs");
  await writeFile(implementation, `${[
    'import { spawn } from "node:child_process";',
    'import { accessSync, constants } from "node:fs";',
    'import { delimiter, resolve } from "node:path";',
    `const ARITY = ${JSON.stringify(BWRAP_ARITY)};`,
    'const argv = process.argv.slice(2);',
    'if (argv[0] === "--help") { console.log("usage: bwrap --cap-drop --die-with-parent --new-session --seccomp --unshare-all --unshare-user --disable-userns"); process.exit(0); }',
    'if (argv[0] === "--version") { console.log("bubblewrap 0.9.0"); process.exit(0); }',
    'const binds = []; const env = { ...process.env }; let cleared = false; let chdir; let index = 0;',
    'for (; index < argv.length; index += 1) {',
    '  const option = argv[index];',
    '  if (!option.startsWith("--")) break;',
    '  const arity = ARITY[option];',
    '  if (arity === undefined) { console.error(`bwrap-passthrough: unknown option ${option}`); process.exit(2); }',
    '  const values = argv.slice(index + 1, index + 1 + arity);',
    '  if (option === "--bind" || option === "--ro-bind" || option === "--dev-bind"',
    '   || option === "--bind-try" || option === "--ro-bind-try" || option === "--dev-bind-try") binds.push([values[1], values[0]]);',
    '  else if (option === "--chdir") chdir = values[0];',
    '  else if (option === "--clearenv") cleared = true;',
    '  else if (option === "--setenv") env[values[0]] = values[1];',
    '  else if (option === "--unsetenv") delete env[values[0]];',
    '  index += arity;',
    '}',
    '// Longest destination first so /workspace/sub wins over /workspace.',
    'binds.sort((a, b) => b[0].length - a[0].length);',
    'const toHost = (value) => {',
    '  for (const [destination, source] of binds) {',
    '    if (value === destination) return source;',
    '    if (value.startsWith(`${destination}/`)) return source + value.slice(destination.length);',
    '  }',
    '  return value;',
    '};',
    'const command = argv.slice(index).map(toHost);',
    'if (command.length === 0) { console.error("bwrap-passthrough: no command"); process.exit(2); }',
    '// The real sandbox exposes stable /usr/bin paths. The test shim instead',
    '// runs on the host, where CodeArts may install the same tools in /usr/local.',
    'const hostCommandNames = new Map([["/usr/bin/python3", "python3"], ["/usr/bin/bash", "bash"]]);',
    'const hostCommandName = hostCommandNames.get(command[0]);',
    'if (hostCommandName) {',
    '  for (const directory of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {',
    '    const candidate = resolve(directory, hostCommandName);',
    '    try { accessSync(candidate, constants.X_OK); command[0] = candidate; break; } catch {}',
    '  }',
    '}',
    '// --clearenv wipes PATH too; without it the shim could not resolve an',
    '// interpreter that the real sandbox reaches through its own /usr mount.',
    'const childEnv = cleared ? { ...Object.fromEntries(Object.entries(env).filter(([key]) => key === "PATH")), ...env } : env;',
    'if (!childEnv.PATH) childEnv.PATH = process.env.PATH ?? "/usr/bin:/bin";',
    'const child = spawn(command[0], command.slice(1), {',
    '  cwd: chdir ? toHost(chdir) : undefined, env: childEnv, stdio: "inherit",',
    '});',
    'child.on("error", (error) => { console.error(`bwrap-passthrough: ${error.message}`); process.exit(127); });',
    'child.on("exit", (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });',
  ].join("\n")}\n`);
  const launcher = resolve(root, "bwrap");
  await writeFile(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(implementation)} "$@"\n`);
  await chmod(launcher, 0o755);
  return launcher;
}

test("the passthrough sandbox resolves its stable Python path through the host PATH", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `bwrap-path-${Date.now()}-${process.pid}`);
  const hostBin = resolve(tempRoot, "host-bin");
  await mkdir(hostBin, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  const hostPython = resolve(hostBin, "python3");
  await writeFile(hostPython, "#!/bin/sh\nprintf 'alternate host python\\n'\n");
  await chmod(hostPython, 0o755);
  const bwrap = await writePassthroughBwrap(resolve(tempRoot, "sandbox-stub"));
  const { stdout } = await execFileAsync(bwrap, [
    "--clearenv",
    "--setenv", "PATH", "/usr/bin",
    "/usr/bin/python3", "-c", "print('sandbox python')",
  ], { env: { ...process.env, PATH: hostBin } });

  assert.equal(stdout, "alternate host python\n");
});

const testApiOrigins = new Map<string, { origin: string; close(): Promise<void> }>();

/** A delete commits the catalog and returns; the tree is reclaimed behind the
 * Session fence afterwards. A test that looks at the filesystem waits for it. */
async function waitForRemoval(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { await stat(path); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    if (Date.now() >= deadline) assert.fail(`${path} was not reclaimed within ${timeoutMs}ms`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

/**
 * [W37-② regression] The MCP catalog refresh and the sample-session seed now
 * run from a `ready.then` hook (plus a settle delay) instead of inside the
 * boot window, so an API that just started listening briefly reports fixture
 * connectors as unavailable and has not seeded the sample Session yet. Tests
 * that assert on either of those observables wait for the same milestones the
 * application itself waits for. `connectors` polls `/api/mcp/sources` until
 * every WANTED source is ready (only the fixture's transport can serve them —
 * the built-in registry lists many more sources that stay unavailable here);
 * `sampleSession` waits for the sample Project to appear, and
 * `sampleSessionTitle` (+ `sampleRoot`) deepens it to the seed's completion
 * marker: seedSampleSession writes project → session → artifact blobs →
 * dozens of files → subagents → the .sample-session-seeded marker LAST (its
 * all-or-nothing completion signal), so any observable the test asserts on
 * below the project row — runs, workspace files, artifact outputs — can
 * still be in flight at every earlier milestone. The marker file is the one
 * gate that covers them all. Both only
 * apply to the tests that need them, keeping the rest of the suite on the
 * pre-W37-② "listening is enough" contract.
 */
async function awaitBootTestBoot(origin: string, options: { connectors?: readonly string[]; sampleSession?: boolean; sampleSessionTitle?: string; sampleRoot?: string } = {}): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const health = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2_000) });
      if (health.status === 200) {
        if (options.sampleSession) {
          if (options.sampleSessionTitle && options.sampleRoot) {
            // The seed's write order is project → session → artifact blobs →
            // dozens of files → subagents → marker LAST (its all-or-nothing
            // completion signal). Every API-visible milestone — sessions
            // listed, runs non-empty, files served — appears BEFORE the writes
            // that follow it, so polling any of them races the tail of the
            // seed (run 47013378955: the files assertion read the workspace
            // before scripts/da14_analysis.py landed). The marker file is
            // the one wait that subsumes them all.
            if (existsSync(resolve(options.sampleRoot, SAMPLE_SESSION_MARKER))) return;
          } else {
            // Shallow tier: the sample Project listing is enough.
            const projects = await jsonRequest<Project[]>(`${origin}/api/projects`, { headers: authorization, signal: AbortSignal.timeout(2_000) });
            if (projects.body.some((project) => project.name === "示例项目")) return;
          }
        } else if (options.connectors?.length) {
          const sources = await jsonRequest<Array<{ manifest: { id: string }; status: { status: string } }>>(`${origin}/api/mcp/sources`, { headers: authorization, signal: AbortSignal.timeout(2_000) });
          const wanted = options.connectors;
          if (wanted.every((id) => sources.body.some((source) => source.manifest.id === id && source.status.status === "ready"))) return;
        } else return;
      }
    } catch { /* boot still settling; keep polling */ }
    if (Date.now() >= deadline) assert.fail(`Fixture API did not reach the awaited boot milestone within 30s: ${JSON.stringify(options)}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

async function removeTestRoot(root: string): Promise<void> {
  const api = testApiOrigins.get(root);
  if (api) {
    const { origin } = api;
    // A completed foreground request may have queued a completion turn. Close
    // the Session gates before removing files that those turns still own.
    const projects = await jsonRequest<Project[]>(`${origin}/api/projects`, { headers: authorization });
    // `/api/projects` leaves the inbox out, so a fixture that used it would be
    // drained through the one call that names it. It is idempotent and the data
    // root is removed at the end, so asking every time costs one catalog write.
    const inbox = await jsonRequest<Project>(`${origin}/api/inbox`, { headers: authorization, method: "POST" });
    for (const project of [...projects.body, inbox.body]) {
      const sessions = await jsonRequest<Session[]>(`${origin}/api/projects/${project.id}/sessions`, { headers: authorization });
      for (const session of sessions.body) {
        await jsonRequest(`${origin}/api/sessions/${session.id}/run/cancel`, { headers: authorization, method: "POST" });
      }
    }
    // #2622: a Stop closes the Session gate and leaves the waiting rows behind
    // it queued (held), so draining a fixture also cancels every non-terminal
    // run by id — queued rows first or last, repeatedly, because draining a
    // running turn can still settle a row the stop did not name.
    const cancelRemainingRuns = async (): Promise<RuntimeStatus["sessions"]> => {
      const sessions = (await jsonRequest<RuntimeStatus>(`${origin}/api/runtime-status`, { headers: authorization })).body.sessions;
      for (const entry of sessions) {
        const runs = await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${encodeURIComponent(entry.sessionId)}/runs`, { headers: authorization });
        for (const run of runs.body) {
          if (run.status !== "queued" && run.status !== "running" && run.status !== "blocked") continue;
          await jsonRequest(
            `${origin}/api/sessions/${encodeURIComponent(entry.sessionId)}/runs/${encodeURIComponent(run.id)}/cancel`,
            { headers: authorization, method: "POST" },
          );
        }
      }
      return (await jsonRequest<RuntimeStatus>(`${origin}/api/runtime-status`, { headers: authorization })).body.sessions;
    };
    await waitUntil(
      cancelRemainingRuns,
      (sessions) => sessions.length === 0,
      { description: "Fixture teardown draining Agent turns before deleting data", describe: (sessions) => JSON.stringify(sessions) },
    );
    await api.close();
    testApiOrigins.delete(root);
  }
  // maxRetries: a server torn down just before this may still have detached
  // async writes in flight (e.g. the fire-and-forget evolution store init);
  // a concurrent file landing between readdir and rmdir surfaces ENOTEMPTY.
  await rm(root, { force: true, maxRetries: 10, recursive: true, retryDelay: 100 });
}

async function startTestApi(
  context: TestContext,
  dataDir: string,
  mcpTransport?: McpTransportClient,
  configOverrides: Partial<ServerConfig> = {},
): Promise<{ origin: string }> {
  const runnerConfig: RunnerConfig = {
    authToken: "runner-test-token",
    bwrapPath: await writePassthroughBwrap(resolve(dataDir, "sandbox-stub")),
    dataDir,
    execTimeoutMs: 60_000,
    host: "127.0.0.1",
    maxOutputBytes: 1_000_000,
    maxWorkspaceBytes: 10_737_418_240,
    npuBrokerEnabled: true,
    port: 0,
  };
  const runner = createRunnerServer(runnerConfig);
  await new Promise<void>((resolveListen) => runner.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    runner.close(() => resolveClose());
    runner.closeAllConnections();
  }));
  const runnerOrigin = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;

  const server = createApiServer(
    { ...testConfig(dataDir, runnerOrigin), ...configOverrides },
    mcpTransport ? { mcpTransport } : {},
  );
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  testApiOrigins.set(dataDir, { origin, close: () => new Promise<void>((done) => {
    server.close(() => done());
    server.closeAllConnections();
  }) });
  // `/health` answers 503 `liveness: "starting"` until startup has finished (after waiting up to
  // 3 s for it), and startup can take longer than that on a loaded host. Every other route waits
  // for startup itself, so only a case asserting on `/health` would see it; return once startup
  // is over either way, and let a failed startup surface in the case that caused it.
  await waitUntil(async () => {
    const response = await fetch(`${origin}/health`);
    return { status: response.status, body: await response.json() as { liveness?: string } };
  }, ({ body }) => body.liveness !== "starting", {
    description: "API startup",
    describe: ({ status, body }) => `${status} ${JSON.stringify(body)}`,
  });
  return { origin };
}

test("desktop skill switches persist a disable before first use and preserve global state on repeat writes", async (context) => {
  const root = resolve(process.cwd(), ".tmp/r", `skill-switch-${randomUUID()}`);
  const token = randomUUID();
  const installed: Array<{ name: string; skillId: string; enabled: boolean; source: string }> = [];
  const importedPaths: string[] = [];
  const adapter = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/agent/skills" && request.method === "GET") {
      response.end(JSON.stringify({ skills: installed }));
    } else if (request.url === "/agent/skills" && request.method === "POST") {
      const skill = body.skills[0];
      importedPaths.push(skill.path);
      assert.match(await readFile(resolve(skill.path, "SKILL.md"), "utf8"), /literature-searcher/);
      installed.push({ name: skill.id, skillId: skill.id, enabled: true, source: "sciencediscovery" });
      response.end(JSON.stringify({ skills: { [skill.id]: { name: skill.id } } }));
    } else if (request.url?.endsWith("/enabled")) {
      installed[0]!.enabled = body.enabled;
      response.end("{}");
    } else response.end("{}");
  });
  await new Promise<void>((done) => adapter.listen(0, "127.0.0.1", done));
  const previous = { executor: process.env.SCIENCE_AGENT_EXECUTOR, adapter: process.env.SCIENCE_AGENT_ADAPTER_URL };
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = `http://127.0.0.1:${(adapter.address() as AddressInfo).port}`;
  const server = createApiServer({ ...testConfig(root), authToken: token });
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => { adapter.close(() => done()); adapter.closeAllConnections(); });
    if (previous.executor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous.executor;
    if (previous.adapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
    else process.env.SCIENCE_AGENT_ADAPTER_URL = previous.adapter;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const enabled of [false, false, true, false]) {
    const result = await fetch(`${origin}/api/jiuwenswarm/skills-by-id/literature-searcher`, {
      method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    assert.equal(result.status, 200, await result.text());
    assert.equal(installed[0]?.enabled, enabled);
  }
  assert.equal(importedPaths.length, 1, "subsequent toggles reuse JiuwenSwarm's installed package");
});

test("a bulk skill switch is one request, one list read and reports each refusal", async (context) => {
  const root = resolve(process.cwd(), ".tmp/r", `skill-batch-${randomUUID()}`);
  const token = randomUUID();
  // Three installed skills, one of them refused by JiuwenSwarm: the page cannot
  // let that one refusal hide the switches that landed.
  const installed = [
    { name: "alpha", skillId: "sciencediscovery-alpha", enabled: true, source: "sciencediscovery" },
    { name: "gamma", skillId: "sciencediscovery-gamma", enabled: true, source: "sciencediscovery" },
    { name: "refused", enabled: true, source: "builtin" },
    { name: "xlsx", enabled: true, source: "builtin" },
  ];
  let listings = 0;
  const switched: Array<{ enabled: boolean; name: string }> = [];
  const adapter = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    if (request.url === "/agent/skills" && request.method === "GET") {
      listings += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ skills: installed }));
      return;
    }
    const name = request.url?.endsWith("/enabled") ? decodeURIComponent(request.url.split("/")[3] ?? "") : "";
    response.writeHead(name === "refused" ? 502 : 200, { "content-type": "application/json" });
    if (name !== "" && name !== "refused") switched.push({ enabled: body.enabled, name });
    response.end(name === "refused" ? "no" : "{}");
  });
  await new Promise<void>((done) => adapter.listen(0, "127.0.0.1", done));
  const previous = { executor: process.env.SCIENCE_AGENT_EXECUTOR, adapter: process.env.SCIENCE_AGENT_ADAPTER_URL };
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = `http://127.0.0.1:${(adapter.address() as AddressInfo).port}`;
  const server = createApiServer({ ...testConfig(root), authToken: token });
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => { adapter.close(() => done()); adapter.closeAllConnections(); });
    if (previous.executor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous.executor;
    if (previous.adapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
    else process.env.SCIENCE_AGENT_ADAPTER_URL = previous.adapter;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Startup warms the JiuwenSwarm skill catalog, so the adapter may already
  // have one listing before this case sends anything. Wait for that read, then
  // count only the reads this case's own requests cause.
  await waitUntil(() => listings, (count) => count > 0, { description: "the startup skill catalog read" });
  listings = 0;
  const response = await fetch(`${origin}/api/jiuwenswarm/skills-batch`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: false,
      targets: [
        { name: "alpha", skillId: "sciencediscovery-alpha" },
        { name: "xlsx" },
        { name: "refused" },
        // Installed, but named only by id: the one listing resolves it.
        { skillId: "sciencediscovery-gamma" },
        // Never installed and not bundled: already off, so nothing is imported.
        { skillId: "never-installed-skill" },
      ],
    }),
  });
  assert.equal(response.status, 200);
  const answer = await response.json() as {
    enabled: boolean;
    results: Array<{ error?: string; name?: string; ok: boolean; skillId?: string }>;
  };
  assert.equal(answer.enabled, false);
  assert.deepEqual(answer.results.map((result) => result.ok), [true, true, false, true, true]);
  assert.match(answer.results[2]!.error!, /HTTP 502/);
  assert.equal(listings, 1, "the bulk write reads the skills list once, not once per skill");
  assert.deepEqual(switched.sort((left, right) => left.name.localeCompare(right.name)), [
    { enabled: false, name: "alpha" },
    { enabled: false, name: "gamma" },
    { enabled: false, name: "xlsx" },
  ]);
  // A page that names every row — what the desktop sends — costs no listing at all.
  const renamed = await fetch(`${origin}/api/jiuwenswarm/skills-batch`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, targets: [{ name: "alpha" }, { name: "xlsx" }] }),
  });
  assert.equal(renamed.status, 200);
  assert.equal(listings, 1, "no second skills listing for names the page already knows");
  // A target that names no installed skill and is not in the catalog carries
  // the catalog's own reason in its row, and the rows beside it still switch.
  const unknown = await fetch(`${origin}/api/jiuwenswarm/skills-batch`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ enabled: true, targets: [{ name: "xlsx" }, { skillId: "no-such-skill" }] }),
  });
  assert.equal(unknown.status, 200);
  const unknownAnswer = await unknown.json() as { results: Array<{ error?: string; ok: boolean }> };
  assert.deepEqual(unknownAnswer.results.map((result) => result.ok), [true, false]);
  assert.equal(unknownAnswer.results[1]!.error, "Skill not found: no-such-skill");
  assert.equal(switched.at(-1)?.name, "xlsx");
  assert.equal(switched.at(-1)?.enabled, true);
  // JiuwenSwarm names a skill after its library directory, so a listed name can
  // carry a space or another script. The adapter cannot address that name as a
  // path segment; that is refused for its own row, as the per-skill loop this
  // route replaces did, and the rows beside it still switch.
  const mixed = await fetch(`${origin}/api/jiuwenswarm/skills-batch`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ enabled: false, targets: [{ name: "xlsx" }, { name: "My Skill" }, { name: "数据分析" }] }),
  });
  assert.equal(mixed.status, 200, "one name outside the adapter's form must not reject the batch");
  const mixedAnswer = await mixed.json() as { results: Array<{ error?: string; name?: string; ok: boolean }> };
  assert.deepEqual(mixedAnswer.results.map((result) => result.ok), [true, false, false]);
  assert.deepEqual(
    mixedAnswer.results.map((result) => result.name),
    ["xlsx", "My Skill", "数据分析"],
    "one result per target, in request order",
  );
  assert.equal(mixedAnswer.results[1]!.error, "not a skill name");
  assert.equal(mixedAnswer.results[2]!.error, "not a skill name");
  assert.equal(switched.at(-1)?.name, "xlsx");
  assert.equal(switched.at(-1)?.enabled, false);
  assert.ok(!switched.some((entry) => entry.name === "My Skill" || entry.name === "数据分析"), "an unaddressable name is never sent");
  // Only the shape of the body is a request-level rejection; a name's form is
  // that row's result above.
  const rejected = [
    { body: { enabled: true, targets: "xlsx" }, error: "targets must be an array of at most 1000 skills" },
    { body: { enabled: true, targets: Array.from({ length: 1001 }, () => ({ name: "xlsx" })) }, error: "targets must be an array of at most 1000 skills" },
    { body: { enabled: true, targets: ["xlsx"] }, error: "each target must be an object" },
    { body: { enabled: true, targets: [{}] }, error: "a target needs a name or a skillId" },
    { body: { enabled: true, targets: [{ name: 5 }] }, error: "a name must be a string" },
    { body: { enabled: true, targets: [{ name: "xlsx", skillId: "" }] }, error: "skillId must be a non-empty string" },
  ];
  for (const { body, error } of rejected) {
    const refusal = await fetch(`${origin}/api/jiuwenswarm/skills-batch`, {
      method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(refusal.status, 400, JSON.stringify(body));
    assert.equal((await refusal.json() as { error: string }).error, error);
  }
});

test("a bulk enable imports a managed skill JiuwenSwarm does not have yet", async (context) => {
  const root = resolve(process.cwd(), ".tmp/r", `skill-batch-import-${randomUUID()}`);
  const token = randomUUID();
  const installed: Array<{ name: string; skillId: string; enabled: boolean; source: string }> = [];
  const importedPaths: string[] = [];
  const adapter = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/agent/skills" && request.method === "GET") {
      response.end(JSON.stringify({ skills: installed }));
      return;
    }
    if (request.url === "/agent/skills" && request.method === "POST") {
      const skill = body.skills[0];
      importedPaths.push(skill.path);
      assert.match(await readFile(resolve(skill.path, "SKILL.md"), "utf8"), /literature-searcher/);
      installed.push({ name: skill.id, skillId: skill.id, enabled: false, source: "sciencediscovery" });
      response.end(JSON.stringify({ skills: { [skill.id]: { name: skill.id } } }));
      return;
    }
    if (request.url?.endsWith("/enabled")) installed[0]!.enabled = body.enabled;
    response.end("{}");
  });
  await new Promise<void>((done) => adapter.listen(0, "127.0.0.1", done));
  const previous = { executor: process.env.SCIENCE_AGENT_EXECUTOR, adapter: process.env.SCIENCE_AGENT_ADAPTER_URL };
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = `http://127.0.0.1:${(adapter.address() as AddressInfo).port}`;
  const server = createApiServer({ ...testConfig(root), authToken: token });
  context.after(async () => {
    await closeApiServer(server);
    await new Promise<void>((done) => { adapter.close(() => done()); adapter.closeAllConnections(); });
    if (previous.executor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous.executor;
    if (previous.adapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
    else process.env.SCIENCE_AGENT_ADAPTER_URL = previous.adapter;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const response = await fetch(`${origin}/api/jiuwenswarm/skills-batch`, {
    method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    // The page knows no JiuwenSwarm name for a skill it has never imported: the
    // bulk action resolves it by id and imports it once, as the single switch does.
    body: JSON.stringify({ enabled: true, targets: [{ skillId: "literature-searcher" }] }),
  });
  assert.equal(response.status, 200);
  const answer = await response.json() as { results: Array<{ ok: boolean; error?: string }> };
  assert.deepEqual(answer.results.map((result) => result.ok), [true], JSON.stringify(answer));
  assert.equal(importedPaths.length, 1);
  assert.equal(installed[0]?.enabled, true);
});

test("API health exposes details only with a valid token on both routes", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `api-health-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  for (const path of ["/health", "/api/health"]) {
    for (const headers of [undefined, { authorization: "Bearer wrong-token" }]) {
      const response = await fetch(`${origin}${path}`, { headers });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { service: "sciencediscovery-api", liveness: "ok" });
    }
    const response = await fetch(`${origin}${path}`, { headers: authorization });
    assert.equal(response.status, 200);
    const health = await response.json() as { build?: unknown; runner: RunnerHealth; workspace: unknown; sandboxNetwork: unknown; memoryGraph: string };
    assert.equal(health.runner.platform, process.platform);
    assert.equal(health.runner.executionTimeoutMs, 60_000);
    assert.ok(health.workspace);
    assert.ok(health.sandboxNetwork);
    assert.equal(typeof health.memoryGraph, "string");
    // This stack was not started by the packaged shell, so it has no build
    // identity to report — and the response must not invent one.
    assert.equal(health.build, undefined);
  }
});

test("API health adds the packaged build identity only to the authenticated detail", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `api-health-build-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const build = {
    appVersion: "0.4.0",
    repoCommit: "44d09cd6a1f69f3f0a5c0f70f0a3e6b5c2d1e0f9",
    builtAt: "2026-11-30T18:26:01.000Z",
    platform: "win32",
  };
  const { origin } = await startTestApi(context, root, undefined, { build });
  for (const path of ["/health", "/api/health"]) {
    // The liveness body is exactly what it was before this field existed:
    // no build, no version, nothing an unauthenticated caller can fingerprint.
    const anonymous = await fetch(`${origin}${path}`);
    assert.equal(anonymous.status, 200);
    assert.deepEqual(await anonymous.json(), { service: "sciencediscovery-api", liveness: "ok" });

    const authenticated = await fetch(`${origin}${path}`, { headers: authorization });
    assert.equal(authenticated.status, 200);
    const health = await authenticated.json() as { build?: unknown };
    assert.deepEqual(health.build, build);
  }
});

test("API health is degraded when the Runner answers without its detail", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `api-health-liveness-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  // A Runner that does not accept this token still answers 200, with the public
  // body and no readiness record. The authenticated detail must not read that as
  // a healthy stack: nothing was consulted to say so.
  const { origin } = await startTestApi(context, root, undefined, { runnerToken: "a-token-the-runner-will-not-accept" });
  const response = await fetch(`${origin}/health`, { headers: authorization });
  assert.equal(response.status, 200);
  const health = await response.json() as { runner: { execution?: unknown; status: string }; status: string };
  assert.equal(health.runner.execution, undefined);
  assert.equal(health.status, "degraded");
});

test("closing the API server drains active connections before closing the MCP transport", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `api-mcp-shutdown-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  let closeCalls = 0;
  let closeCompleted = false;
  const mcpTransport: McpTransportClient = {
    catalog: offlineMcpTransport.catalog,
    close: async () => {
      closeCalls += 1;
      await new Promise<void>((done) => setTimeout(done, 20));
      closeCompleted = true;
    },
    invoke: async () => { throw new Error("MCP invocation is not expected"); },
    reload: offlineMcpTransport.reload,
  };
  const server = createApiServer(testConfig(root), { mcpTransport });
  let forcedConnectionsClosed = false;
  const closeAllConnections = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => {
    forcedConnectionsClosed = true;
    closeAllConnections();
  };
  context.after(async () => {
    if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { force: true, maxRetries: 10, recursive: true, retryDelay: 50 });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address() as AddressInfo;
  const socket = connect(address.port, "127.0.0.1");
  await new Promise<void>((connected, reject) => {
    socket.once("connect", connected);
    socket.once("error", reject);
  });
  socket.on("error", () => undefined);
  const socketClosed = new Promise<void>((closed) => socket.once("close", () => closed()));
  socket.write([
    "POST /api/projects HTTP/1.1",
    `Host: 127.0.0.1:${address.port}`,
    "Authorization: Bearer test-token",
    "Content-Type: application/json",
    "Content-Length: 1024",
    "",
    "{",
  ].join("\r\n"));
  await new Promise<void>((ready) => setTimeout(ready, 20));

  await closeApiServer(server);
  await socketClosed;

  assert.equal(forcedConnectionsClosed, true);
  assert.equal(closeCalls, 1);
  assert.equal(closeCompleted, true);
  await closeApiServer(server);
  assert.equal(closeCalls, 1);
});

test("request errors after headers terminate the response without rejecting the HTTP listener", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `sent-headers-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const server = createApiServer(testConfig(root));
  // removeTestRoot cancels outstanding runs and closes the API before deleting
  // the data directory. Keep teardown ownership in one place so a second
  // close cannot race the final write drain.
  context.after(() => removeTestRoot(root));
  // Capture escaped rejections so the unfixed handler fails an assertion instead
  // of crashing the test process with ERR_HTTP_HEADERS_SENT.
  const handler = server.listeners("request")[0]!;
  const escaped: unknown[] = [];
  server.removeListener("request", handler);
  server.on("request", (request, response) => {
    void Promise.resolve(handler(request, response)).catch((error) => {
      escaped.push(error);
      response.destroy();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    headers: authorization, method: "POST", body: JSON.stringify({ name: "Streaming failure" }),
  });
  assert.equal(project.response.status, 201);
  const model = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    headers: authorization, method: "POST", body: JSON.stringify({
      apiToken: randomUUID(), baseUrl: "http://127.0.0.1:1/v1", model: "stream-fixture", name: "Stream fixture",
    }),
  });
  assert.equal(model.response.status, 201);
  testApiOrigins.set(root, { origin, close: () => closeApiServer(server) });
  for (const code of [undefined, "ENOENT"]) {
    let writes = 0;
    let contentType: string | number | string[] | undefined;
    server.prependOnceListener("request", (_request, response) => {
      const writeHead = response.writeHead.bind(response);
      context.mock.method(response, "writeHead", (...args: Parameters<typeof response.writeHead>) => {
        writes += 1;
        writeHead(...args);
        contentType = response.getHeader("content-type");
        // Fault injection after a real response has committed its headers:
        // exercise both the unclassified and classified catch branches.
        response.flushHeaders();
        throw Object.assign(new Error("injected streaming failure"), { code });
      });
    });
    await assert.rejects(async () => {
      const response = await fetch(`${origin}/api/sessions/${project.body.firstSession.id}/messages`, {
        headers: authorization, method: "POST", body: JSON.stringify({ content: "hello" }),
        signal: AbortSignal.timeout(5_000),
      });
      await response.text();
    });
    assert.deepEqual(escaped, [], "the async HTTP listener must not reject");
    assert.match(String(contentType), /^text\/event-stream/, "inject the failure into the actual SSE response");
    assert.equal(writes, 1, "error handling must not write a second response header");
    const response = await fetch(`${origin}/api/projects`, { headers: authorization });
    assert.equal(response.status, 200, "the server must continue serving requests");
    await response.json();
  }
  const missing = await fetch(`${origin}/api/not-a-route`, { headers: authorization });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /Not found/);
});

async function startScientificTestApi(
  context: TestContext,
  dataDir: string,
  onInstall?: (body: Record<string, unknown>) => void,
  installAuthFailure?: () => 401 | 403 | undefined,
): Promise<{ origin: string }> {
  const snapshot = Buffer.from("{\"format\":\"scientific-test\"}\n");
  const snapshotHash = createHash("sha256").update(snapshot).digest("hex");
  const revisions: EnvironmentRevision[] = [];
  const environments: Environment[] = [];
  const addRevision = (environmentId: string, language: "python" | "r"): EnvironmentRevision => {
    const revision: EnvironmentRevision = {
      channels: ["conda-forge"], createdAt: new Date().toISOString(), environmentId, id: `rev-${randomUUID()}`,
      language, languageVersion: "test", packages: [], packageSpecHash: snapshotHash, platform: "linux-x64",
      provisioner: "test", runnerVersion: "test", snapshot: { hash: snapshotHash, size: snapshot.length },
    };
    revisions.push(revision);
    return revision;
  };
  for (const language of ["python", "r"] as const) {
    const id = `starter-${language}`;
    const revision = addRevision(id, language);
    environments.push({
      createdAt: new Date().toISOString(), currentRevisionId: revision.id, id, kind: "starter", language,
      name: `Starter ${language}`, updatedAt: new Date().toISOString(),
    });
  }
  const runner = createHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://runner.test");
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(`${JSON.stringify(body)}\n`);
    };
    if (url.pathname === "/health") {
      send(200, {
        cgroupDelegated: false, cgroupMode: "none", cgroupRoot: "",
        executionAuth: "bearer+hmac-sha256", executionUser: "test", executionTimeoutMs: 60_000,
        maxFileBytes: 0, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 1024, networkPolicy: "none", noNewPrivileges: true,
        runnerVersion: "test", sandbox: "bubblewrap",
        scientificEnvs: { available: true, enabled: true, languages: ["python", "r"], provisioner: "test", startersReady: true },
        seccompBaseline: "multiarch-v1-profile-aware", status: "ok", workerConcurrency: null,
      });
      return;
    }
    if (url.pathname === "/execution-capability") {
      send(200, { instanceId: "test-runner", checkedAt: new Date().toISOString(), sandbox: "bubblewrap", dependencyAvailable: true, sandboxUsable: true, ready: true, reason: "ready" });
      return;
    }
    if (url.pathname === "/environment-setup") {
      const setup: ScientificEnvironmentSetup = {
        allowedChannels: ["conda-forge"],
        completedAt: new Date().toISOString(),
        components: {
          conda: {
            action: null,
            completedAt: new Date().toISOString(),
            error: null,
            message: "Conda environments are ready",
            phase: "complete",
            startedAt: new Date().toISOString(),
            state: "ready",
            updatedAt: new Date().toISOString(),
          },
          micromamba: {
            action: null,
            completedAt: new Date().toISOString(),
            error: null,
            message: "micromamba is ready",
            phase: "complete",
            startedAt: new Date().toISOString(),
            state: "ready",
            updatedAt: new Date().toISOString(),
          },
        },
        error: null,
        managedProvisioner: true,
        message: "Python base environment is ready",
        networkPolicy: "allowed-channels",
        phase: "complete",
        provisioner: "micromamba",
        provisionerVersion: "test",
        startedAt: new Date().toISOString(),
        starterPackages: { python: ["python=3.12"], r: ["r-base=4.4"] },
        state: "ready",
        updatedAt: new Date().toISOString(),
      };
      return send(200, setup);
    }
    if (url.pathname === "/environments" && request.method === "GET") return send(200, environments);
    if (url.pathname === "/environment-revisions" && request.method === "GET") return send(200, revisions);
    if (/^\/environment-revisions\/[^/]+\/snapshot$/.test(url.pathname)) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(snapshot);
      return;
    }
    if (url.pathname === "/environments" && request.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { language: "python" | "r"; name: string };
      const id = `task-${randomUUID()}`;
      const revision = addRevision(id, input.language);
      const environment: Environment = {
        createdAt: new Date().toISOString(), currentRevisionId: revision.id, id, kind: "task", language: input.language,
        name: input.name, updatedAt: new Date().toISOString(),
      };
      environments.push(environment);
      return send(201, environment);
    }
    const install = url.pathname.match(/^\/environments\/([^/]+)\/install$/);
    if (install && request.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const environment = environments.find((candidate) => candidate.id === install[1]);
      if (!environment) return send(404, { error: "not found" });
      const failure = installAuthFailure?.();
      if (failure) return send(failure, { error: "Runner credentials rejected" });
      if ((body.packages as string[] | undefined)?.includes("denied-package")) {
        return send(400, { code: "ENVIRONMENT_NOT_AUTHORIZED", error: "SENTINEL_SECRET_XYZ" });
      }
      onInstall?.(body);
      const revision = addRevision(environment.id, environment.language);
      environment.currentRevisionId = revision.id;
      return send(201, revision);
    }
    const uninstall = url.pathname.match(/^\/environments\/([^/]+)\/uninstall$/);
    if (uninstall && request.method === "POST") {
      const environment = environments.find((candidate) => candidate.id === uninstall[1]);
      if (!environment) return send(404, { error: "not found" });
      const revision = addRevision(environment.id, environment.language);
      environment.currentRevisionId = revision.id;
      return send(201, revision);
    }
    const deletion = url.pathname.match(/^\/environments\/([^/]+)$/);
    if (deletion && request.method === "DELETE") {
      const index = environments.findIndex((candidate) => candidate.id === deletion[1]);
      if (index >= 0) environments.splice(index, 1);
      return send(200, { deleted: deletion[1] });
    }
    send(404, { error: "not found" });
  });
  await new Promise<void>((resolveListen) => runner.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => runner.close(() => resolveClose())));
  const runnerOrigin = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;
  const server = createApiServer(testConfig(dataDir, runnerOrigin));
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<{ body: T; response: Response }> {
  const response = await fetch(url, init);
  return { body: (await response.json()) as T, response };
}

test("a first start seeds the sample Session, and a later one does not repeat it", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `sample-session-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root, undefined, { sampleSession: true });
  await awaitBootTestBoot(origin, { sampleSession: true, sampleSessionTitle: "脓毒症内型评分聚类分析", sampleRoot: root });

  const projects = await jsonRequest<Project[]>(`${origin}/api/projects`, { headers: authorization });
  const sample = projects.body.find((project) => project.name === "示例项目");
  assert.ok(sample, "the sample Project is listed like any other");
  const sessions = await jsonRequest<Session[]>(`${origin}/api/projects/${sample.id}/sessions`, { headers: authorization });
  assert.deepEqual(sessions.body.map((session) => session.title), ["脓毒症内型评分聚类分析"]);
  // The transcript replays one finished run, which is what makes the sample
  // worth opening: the process, not just the answer.
  const runs = await jsonRequest<unknown[]>(`${origin}/api/sessions/${sessions.body[0]!.id}/runs`, {
    headers: authorization,
  });
  assert.equal(runs.body.length, 1);
  const files = await jsonRequest<{ path: string; provenance?: { origin?: string } }[]>(`${origin}/api/sessions/${sessions.body[0]!.id}/files`, {
    headers: authorization,
  });
  assert.ok(files.body.some((file) => file.path === "scripts/da14_analysis.py"));
  // The analysis's input travels with it, so the trace's steps can be followed.
  assert.ok(files.body.some((file) => file.path === "data/subspace_score_table.csv"));
  // The listing reconciles the workspace against the provenance catalog; the
  // input's uploaded origin has to survive that pass, or the transcript's
  // first question opens without the attachment it was sent with.
  assert.equal(files.body.find((file) => file.path === "data/subspace_score_table.csv")?.provenance?.origin, "upload");
  // 产物 is served from the catalog, so the seed has to publish the artifacts
  // too — the workspace files alone leave that tab empty.
  const outputs = await jsonRequest<{ artifact: { name: string }; version: { version: number } }[]>(
    `${origin}/api/sessions/${sessions.body[0]!.id}/artifact-outputs`,
    { headers: authorization },
  );
  assert.deepEqual(outputs.body.map((output) => output.artifact.name).toSorted(),
    [
      "app/answer.txt", "app/trace.md",
      "figures/heatmap_corr_clustered.png", "literature_sources.json",
      "references_verified.md", "results/cluster_membership.csv",
      "results/cluster_summary_k6.csv", "search_log_and_coverage.md",
    ]);

  // The trajectory carries the complete model input of every recorded request,
  // not just the event envelope: the reader must attach each context and the
  // input-rows endpoint must return its system prompt and history.
  const trajectory = await jsonRequest<{ warnings: string[]; entries: Array<{ kind?: string; contextId?: string }> }>(
    `${origin}/api/sessions/${sessions.body[0]!.id}/trajectory`, { headers: authorization },
  );
  assert.ok(!trajectory.body.warnings.some((warning) => warning.includes("No recorded model contexts")));
  const contextIds = [...new Set(trajectory.body.entries
    .filter((entry) => entry.kind === "input" && entry.contextId !== undefined)
    .map((entry) => entry.contextId!))];
  assert.equal(contextIds.length, 181);
  const rows = await jsonRequest<{ requests: Array<{ id: string; missing?: boolean; messageCount?: number; rows?: unknown[] }> }>(
    `${origin}/api/sessions/${sessions.body[0]!.id}/trajectory/input-rows?ids=${contextIds.slice(0, 2).map(encodeURIComponent).join(",")}`,
    { headers: authorization },
  );
  assert.equal(rows.body.requests.length, 2);
  for (const request of rows.body.requests) {
    assert.notEqual(request.missing, true);
    assert.ok((request.messageCount ?? 0) > 0);
  }
  assert.ok(rows.body.requests.some((request) => (request.rows?.length ?? 0) > 0));

  // The marker is what makes this a one-time gift: the next boot on this
  // directory finds a user's own install, not another empty one.
  assert.ok(existsSync(resolve(root, SAMPLE_SESSION_MARKER)));
});

// Metadata-only requests never start a specialist or contact a model provider.
for (const kind of ["codex", "claude-code", "acp"] as const) {
  test(`specialist runtime HTTP contract retains ${kind} metadata after an unrelated update`, async (context) => {
    const root = resolve(process.cwd(), ".tmp", `api-specialist-runtime-${kind}-${randomUUID()}`);
    await mkdir(root, { recursive: true });
    const { origin } = await startTestApi(context, root);
    const headers = { ...authorization, "content-type": "application/json" };
    const runtime = {
      kind,
      model: "test-model",
      execution: "sandbox",
      fallback: false,
      timeoutSeconds: 120,
      reasoningEffort: "high",
    };
    const created = await jsonRequest<Specialist>(`${origin}/api/specialists`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: `${kind} contract`, description: "Original", instructions: "Test only", runtime }),
    });
    assert.equal(created.response.status, 201);
    assert.deepEqual(created.body.runtime, runtime);

    // PUT is the specialist API's partial-update route; omit runtime entirely.
    const updated = await jsonRequest<Specialist>(`${origin}/api/specialists/${created.body.id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ description: "Updated description" }),
    });
    assert.equal(updated.response.status, 200);
    assert.equal(updated.body.description, "Updated description");
    assert.deepEqual(updated.body.runtime, runtime);

    const listed = await jsonRequest<Specialist[]>(`${origin}/api/specialists`, { headers });
    assert.equal(listed.response.status, 200);
    assert.deepEqual(listed.body.find(({ id }) => id === created.body.id)?.runtime, runtime);
  });
}

for (const method of ["POST", "PUT"] as const) {
  for (const invalid of [
    { name: "credential fields", runtime: { kind: "codex", apiKey: "synthetic-not-a-secret" }, error: /Unknown runtime option/ },
    { name: "unsupported kinds", runtime: { kind: "unsupported-runtime" }, error: /Unsupported Specialist runtime/ },
  ]) {
    test(`specialist runtime HTTP contract rejects ${invalid.name} on ${method}`, async (context) => {
      const root = resolve(process.cwd(), ".tmp", `api-specialist-runtime-invalid-${randomUUID()}`);
      await mkdir(root, { recursive: true });
      const { origin } = await startTestApi(context, root);
      const headers = { ...authorization, "content-type": "application/json" };
      const created = await jsonRequest<Specialist>(`${origin}/api/specialists`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Valid specialist", description: "Original", instructions: "Test only", runtime: { kind: "codex" } }),
      });
      assert.equal(created.response.status, 201);
      const before = await jsonRequest<Specialist[]>(`${origin}/api/specialists`, { headers });
      assert.equal(before.response.status, 200);

      const rejected = await jsonRequest<ApiError>(
        `${origin}/api/specialists${method === "PUT" ? `/${created.body.id}` : ""}`,
        {
          method,
          headers,
          body: JSON.stringify({ name: "Rejected specialist", description: "Must not persist", instructions: "Test only", runtime: invalid.runtime }),
        },
      );
      assert.equal(rejected.response.status, 400);
      // HTTP exposes the runtime validation message rather than its internal code.
      assert.match(rejected.body.error, invalid.error);
      const after = await jsonRequest<Specialist[]>(`${origin}/api/specialists`, { headers });
      assert.equal(after.response.status, 200);
      assert.deepEqual(after.body, before.body);
    });
  }
}

test("global Runner management routes remotely, requires authentication and never falls back locally", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `runner-management-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  const store = new SessionStore(root);
  await store.load();
  const host = await store.registerRemoteHost({ alias: "management-target", capabilities: {
    platform: "Linux", runnerCommandAvailable: true, nodeVersion: null, cpuCores: 2, memoryBytes: 1024,
    conda: false, containerRuntimes: [], cuda: null, gpu: null, modules: false, probedAt: new Date().toISOString(), scratchPaths: [], slurm: false,
  } });
  const project = await store.createProject("Management", {}, [host.id]);
  const session = await store.createSession(project.id, "Historical", {}, {}, { allowUnconfiguredModel: true });
  await store.appendRemoteWorkspaceSync({ id: "management-sync", createdAt: new Date().toISOString(), hostId: host.id, sessionId: session.id, direction: "pull", status: "completed", paths: ["result.txt"], fileCount: 1, bytes: 1 });
  await store.updateProject(project.id, { remoteRunnerHostIds: [] });
  const remote = new RemoteComputeClient(resolve(root, "ssh-config"));
  let connected = true;
  const deleted: string[] = [];
  context.mock.method(remote, "runnerClient", (id: string) => {
    assert.equal(id, host.id);
    if (!connected) throw new Error("Runner disconnected");
    return { listEnvironments: async () => [{ id: "remote-only" }], deleteRemoteWorkspace: async (key: string) => { deleted.push(key); } } as unknown as RunnerClient;
  });
  let transportClosed = false;
  const emptyCatalog: McpCatalog = { loadedAt: new Date().toISOString(), revision: "runner-management", servers: [] };
  const server = createApiServer({ ...testConfig(root), memoryGraph: { url: "", internalToken: "" } }, {
    remoteCompute: remote,
    mcpTransport: {
      // Make dependency disposal outlive the HTTP close callback so the
      // fixture cannot race its own data-directory removal.
      close: async () => {
        await new Promise<void>((done) => setTimeout(done, 20));
        transportClosed = true;
      },
      catalog: async () => emptyCatalog,
      reload: async () => emptyCatalog,
      invoke: async () => { throw new Error("No MCP in Runner settings test"); },
    },
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(server);
    store.close();
    assert.equal(transportClosed, true, "API dependencies must finish closing before removing their data directory");
    await removeTestRoot(root);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const prefix = `${origin}/api/remote-hosts/${host.id}`;
  assert.equal((await fetch(`${prefix}/environments`)).status, 401);
  assert.deepEqual((await jsonRequest(`${prefix}/environments`, { headers: authorization })).body, [{ id: "remote-only" }]);
  const bindings = await jsonRequest<Array<{ sessionId: string }>>(`${prefix}/workspaces`, { headers: authorization });
  assert.equal(bindings.body[0]?.sessionId, session.id);
  assert.equal((await fetch(`${prefix}/workspaces/${session.id}`, { headers: authorization, method: "DELETE" })).status, 200);
  assert.deepEqual(deleted, [`${project.id}/${session.id}`]);
  assert.equal((await fetch(`${origin}/api/remote-hosts/missing/environments`, { headers: authorization })).status, 404);
  connected = false;
  assert.equal((await fetch(`${prefix}/environments`, { headers: authorization })).status, 503);
});

test("updating SSH credentials immediately probes with the newly stored username and password", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `remote-credentials-probe-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const probedTargets: RemoteSshAccess[] = [];
  const transport: RemoteTransport = {
    open: async () => { throw new Error("Unexpected SSH tunnel"); },
    run: async (target) => {
      probedTargets.push(structuredClone(target));
      if (probedTargets.length === 1) throw new Error("All configured authentication methods failed");
      return {
        exitCode: 0,
        stderr: "",
        stdout: "platform=Linux\ncpu=8\nmemory_kib=16777216\ngpu=\ncuda=\nconda=0\nmodules=0\ncontainers=\nscratch=\nsbatch=0\nrunner=0\nnode=v22.19.0\n",
      };
    },
  };
  const remoteCompute = new RemoteComputeClient(
    resolve(tempRoot, "ssh-config"),
    async () => { throw new Error("The HTTP layer passes explicit SSH access"); },
    { transport },
  );
  const emptyMcpCatalog: McpCatalog = {
    loadedAt: new Date().toISOString(),
    revision: "remote-credentials-test",
    servers: [],
  };
  const mcpTransport: McpTransportClient = {
    catalog: offlineMcpTransport.catalog,
    invoke: async () => { throw new Error("Credential updates do not invoke MCP"); },
    reload: offlineMcpTransport.reload,
  };
  const server = createApiServer(testConfig(tempRoot), { mcpTransport, remoteCompute });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(async () => {
    // Drain asynchronous API cleanup before removing the stores it still owns.
    await closeApiServer(server);
    await removeTestRoot(tempRoot);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const registered = await jsonRequest<RemoteHostTarget>(`${origin}/api/remote-hosts`, {
    body: JSON.stringify({
      alias: "credential-test",
      connectionKind: "ssh",
      password: "wrong-password",
      username: "old-user",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(registered.response.status, 201);
  assert.equal(registered.body.error, "All configured authentication methods failed");

  const updated = await jsonRequest<RemoteHostTarget>(`${origin}/api/remote-hosts/${registered.body.id}/credentials`, {
    body: JSON.stringify({ password: "correct-password", username: "new-user" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });

  assert.equal(updated.response.status, 200);
  assert.equal(probedTargets.length, 2, "registration and credential update each probe once");
  assert.equal(probedTargets[1]!.credentials.username, "new-user");
  assert.equal(probedTargets[1]!.credentials.password, "correct-password");
  assert.equal(updated.body.username, "new-user");
  assert.equal(updated.body.hasPassword, true);
  assert.equal(updated.body.status, "ready");
  assert.equal(updated.body.capabilities?.platform, "Linux");
  assert.equal(updated.body.error, undefined);
  assert.equal("password" in updated.body, false);
});

async function createTestModel(
  origin: string,
  input: {
    apiToken?: string;
    apiVariant?: ModelProfile["apiVariant"];
    baseUrl?: string;
    model?: string;
    name?: string;
    vision?: boolean;
  } = {},
): Promise<ModelProfile> {
  const result = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({
      apiToken: input.apiToken ?? "test-model-token",
      ...(input.apiVariant ? { apiVariant: input.apiVariant } : {}),
      baseUrl: input.baseUrl ?? "https://models.example.test/v1",
      model: input.model ?? "test-model",
      name: input.name ?? "Test model",
      vision: input.vision ?? false,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(result.response.status, 201);
  return result.body;
}

test("Evolve draft validates task and model, and records usable and unusable mock replies", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `evolve-draft-${randomUUID()}`);
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const headers = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    method: "POST", headers, body: JSON.stringify({ name: "Evolve draft test" }),
  });
  assert.equal(project.response.status, 201);
  const sessionPath = `${origin}/api/projects/${project.body.id}/sessions`;
  const draft = (sessionId: string, task: string) => fetch(`${origin}/api/sessions/${sessionId}/evolve/draft`, {
    method: "POST", headers, body: JSON.stringify({ task }),
  });
  const sessionId = project.body.firstSession.id;
  for (const task of ["  ", "x".repeat(8001)]) {
    const response = await draft(sessionId, task);
    assert.equal(response.status, 400);
    await response.json();
  }
  const noModel = await draft(sessionId, "Tune policy");
  assert.equal(noModel.status, 409);
  await noModel.json();

  const startingFields = { weight: 1, fixed: 32 };
  let calls = 0;
  const provider = createHttpServer((request, response) => {
    request.resume();
    const content = ++calls === 1
      ? "Not a JSON draft"
      : JSON.stringify({ baseline: startingFields, editable: ["weight", "missing"] });
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { role: "assistant", content } }],
      usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 },
    }));
  });
  await new Promise<void>(done => provider.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>(done => {
    provider.close(() => done());
    provider.closeAllConnections();
  }));
  const baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
  const tokenless = await jsonRequest<ModelProfile>(origin + "/api/models", {
    method: "POST", headers,
    body: JSON.stringify({ baseUrl, apiProtocol: "openai-chat-completions", model: "fixture", name: "Tokenless model" }),
  });
  assert.equal(tokenless.response.status, 201);
  const createSession = async (modelId: string) => {
    const session = await jsonRequest<Session>(sessionPath, {
      method: "POST", headers, body: JSON.stringify({ title: "Tune policy", modelId }),
    });
    assert.equal(session.response.status, 201, JSON.stringify(session.body));
    return session.body.id;
  };
  assert.equal(tokenless.body.hasApiToken, false);
  const settings = await jsonRequest<RuntimeSettingsDetails>(origin + "/api/sessions/" + sessionId + "/settings", { headers });
  assert.equal(settings.response.status, 200);
  assert.equal(settings.body.effective.modelId, tokenless.body.id);
  const noToken = await draft(sessionId, "Tune policy");
  assert.equal(noToken.status, 409);
  await noToken.json();
  assert.equal(calls, 0);

  const model = await createTestModel(origin, { baseUrl, apiVariant: "openai", name: "Draft mock model" });
  const configured = await createSession(model.id);
  const unusable = await draft(configured, "Tune policy");
  assert.equal(unusable.status, 502);
  await unusable.json();
  const usable = await draft(configured, "Tune policy");
  assert.equal(usable.status, 200);
  assert.deepEqual(await usable.json(), { baseline: JSON.stringify(startingFields), editable: ["weight"] });
  assert.equal(calls, 2);

  const usage = await jsonRequest<SessionUsageSummary>(`${origin}/api/sessions/${configured}/usage`, { headers });
  assert.equal(usage.response.status, 200);
  assert.deepEqual(usage.body.invocations.map(record => record.outcome).sort(), ["completed", "failed"]);
  for (const record of usage.body.invocations) {
    assert.equal(record.invocationKind, "evolve");
    assert.equal(record.modelProfileId, model.id);
    assert.equal(record.sessionId, configured);
    assert.equal(record.totalTokens, 20);
  }
});

test("POST messages refuses /evolve-design while Evolve is unready without side effects, and ordinary chat still runs", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `evolve-message-gate-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const requests: Array<{ messages?: Array<{ content?: unknown; role?: string }>; model?: string }> = [];
  const modelServer = await startTextModel(context, false, {
    requests,
    responseText: "Ordinary chat answered.",
  });
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, {
    baseUrl: modelServer.baseUrl,
    model: "evolve-message-gate-model",
    name: "Evolve message gate model",
  });
  const headers = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Evolve message gate" }),
    headers,
    method: "POST",
  });
  assert.equal(project.response.status, 201);
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Evolve message gate session" }),
    headers,
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  const sessionId = session.body.id;

  const evolveResponse = await fetch(`${origin}/api/sessions/${sessionId}/messages`, {
    body: JSON.stringify({ content: "/evolve-design --algorithm puct 让压缩比更高" }),
    headers,
    method: "POST",
  });
  assert.equal(evolveResponse.status, 503);
  assert.match(await evolveResponse.text(),
    /Evolve is not initialized or unavailable\. Select Init Evolve or check the configured service\./);
  // Give any stray fire-and-forget scheduling a beat before checking the side
  // effects: a refused evolve design must create no message, run, or model call.
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
  const before = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${sessionId}`, { headers: authorization });
  assert.deepEqual(before.body.messages, [], "the refused evolve design wrote no message");
  const runsBefore = await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${sessionId}/runs`, {
    headers: authorization,
  });
  assert.deepEqual(runsBefore.body, [], "the refused evolve design created no run");
  assert.equal(requests.length, 0, "the refused evolve design made no model call");

  const ordinaryResponse = await fetch(`${origin}/api/sessions/${sessionId}/messages`, {
    body: JSON.stringify({ content: "普通聊天消息" }),
    headers,
    method: "POST",
  });
  assert.equal(ordinaryResponse.status, 200, "ordinary chat is not blocked by evolve readiness");
  const events = parseSseEvents(await ordinaryResponse.text());
  const queued = events.find((event) => event.type === "run.queued") as { run?: SessionRun } | undefined;
  assert.ok(queued?.run?.id, "ordinary chat queued a run");
  const completed = await waitForRunStatus(origin, sessionId, queued.run.id, "completed");
  assert.equal(completed.status, "completed");
  const after = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${sessionId}`, { headers: authorization });
  assert.ok(after.body.messages.some((message) => message.role === "user" && message.content === "普通聊天消息"),
    "ordinary chat still wrote its user message");
  assert.ok(requests.some((request) => request.messages?.some((message) =>
      message.role === "user" && typeof message.content === "string" && message.content.includes("普通聊天消息"))),
  "ordinary chat still reached the model");
});

test("a queued /evolve-design run fails before dispatch without a model call when Evolve readiness is lost", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `evolve-queue-gate-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const requests: Array<{ messages?: Array<{ content?: unknown; role?: string }>; model?: string }> = [];
  const modelServer = await startTextModel(context, true, { requests, responseText: "Active run answered." });
  const control = await startEvolveControlFixture(context);
  const { origin } = await startTestApi(context, tempRoot, undefined, {
    evolve: { url: "", internalToken: "", controlUrl: control.controlUrl, controlToken: control.controlToken },
  });
  const model = await createTestModel(origin, {
    baseUrl: modelServer.baseUrl,
    model: "evolve-queue-gate-model",
    name: "Evolve queue gate model",
  });
  const headers = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Evolve queue gate" }), headers, method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Evolve queue gate session" }), headers, method: "POST",
  });
  const sessionId = session.body.id;

  const active = await jsonRequest<SessionRun>(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "Hold the active turn." }), headers, method: "POST",
  });
  assert.equal(active.response.status, 201);
  await waitForRunStatus(origin, sessionId, active.body.id, "running");
  await modelServer.requested;

  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  const queuedWire = await fetch(`${origin}/api/sessions/${sessionId}/messages`, {
    body: JSON.stringify({ content: evolveContent }), headers, method: "POST",
  });
  assert.equal(queuedWire.status, 200);
  const queuedWireText = queuedWire.text();
  const listed = await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${sessionId}/runs`, { headers: authorization }),
    ({ body }) => body.some((run) => run.prompt === evolveContent),
    { description: "the evolve design run to queue behind the active turn", describe: ({ body }) => JSON.stringify(body) },
  );
  const queued = listed.body.find((run) => run.prompt === evolveContent)!;
  assert.equal(queued.status, "queued");
  assert.equal(requests.length, 1, "only the active turn reached the model while the design waited");

  // The runtime falls over before the queued design is dispatched.
  control.setReady(false);
  modelServer.release();
  await waitForRunStatus(origin, sessionId, active.body.id, "completed");
  const { events, run: failed } = await waitForRunFailureTerminal(origin, sessionId, queued.id);
  assert.equal(failed.error,
    "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.");
  assert.equal(failed.prompt, evolveContent, "the queued prompt remains on the failed record for retry");
  assert.equal(failed.startedAt, undefined, "the refused run never started executing");
  assert.ok(failed.finishedAt, "the failed run has a terminal timestamp");
  assert.ok(failed.userMessageId, "the failed run names the persisted user message for retry");
  assert.equal(failed.sendNowRequestedAt, undefined);
  assert.equal(requests.length, 1, "the refused evolve design made no model call");
  assert.ok(!requests.some((request) => request.messages?.some((message) =>
    message.role === "user" && typeof message.content === "string" && message.content.includes("/evolve-design"))),
  "the evolve command was never handed to the model");
  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${sessionId}`, { headers: authorization });
  const persisted = detail.body.messages.filter((message) => message.id === failed.userMessageId);
  assert.equal(persisted.length, 1, "the refused question was persisted exactly once");
  assert.equal(persisted[0]?.role, "user");
  assert.equal(persisted[0]?.content, evolveContent);
  assert.equal(persisted[0]?.kind, "message");
  assert.equal(detail.body.messages.filter((message) => message.content.includes("/evolve-design")).length, 1,
    "no duplicate transcript row was written for the refused design");
  assert.ok(!events.some((record) => record.event.type === "run.started"),
    "the scheduler never moved the refused design to running");
  const failedEvent = events.find((record) => record.event.type === "run.failed")?.event;
  assert.equal(failedEvent?.type === "run.failed" ? failedEvent.errorCode : undefined, "evolve-unavailable",
    "the failure event carries the dedicated readiness class");
  assert.ok(events.some((record) => record.event.type === "run.status" && record.event.status === "failed"
    && record.event.run?.userMessageId === failed.userMessageId),
  "the queued run's wire reports a terminal failure naming the persisted message");
  const ended = await Promise.race([
    queuedWireText.then((text) => ({ text, ended: true })),
    delay(5000).then(() => ({ text: "", ended: false })),
  ]);
  assert.ok(ended.ended, "the queued submit's SSE closes on the terminal failure");
  assert.ok(parseSseEvents(ended.text).some((event) => event.type === "run.status" && event.status === "failed"));
});

test("a queued /evolve-design boundary delivery persists its question and fails without a model call when unready", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `evolve-delivery-gate-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const requests: Array<{ messages?: Array<{ content?: unknown; role?: string }>; model?: string }> = [];
  const modelServer = await startTextModel(context, true, { requests, responseText: "Active run answered." });
  const control = await startEvolveControlFixture(context);
  const { origin } = await startTestApi(context, tempRoot, undefined, {
    evolve: { url: "", internalToken: "", controlUrl: control.controlUrl, controlToken: control.controlToken },
  });
  const model = await createTestModel(origin, {
    baseUrl: modelServer.baseUrl,
    model: "evolve-delivery-gate-model",
    name: "Evolve delivery gate model",
  });
  const headers = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Evolve delivery gate" }), headers, method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Evolve delivery gate session" }), headers, method: "POST",
  });
  const sessionId = session.body.id;

  const active = await jsonRequest<SessionRun>(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "Hold the active turn." }), headers, method: "POST",
  });
  assert.equal(active.response.status, 201);
  await waitForRunStatus(origin, sessionId, active.body.id, "running");
  await modelServer.requested;

  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  const queued = await jsonRequest<SessionRun>(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: evolveContent }), headers, method: "POST",
  });
  assert.equal(queued.response.status, 201);
  assert.equal(queued.body.status, "queued");

  control.setReady(false);
  const delivery = await jsonRequest<SessionRun>(
    `${origin}/api/sessions/${sessionId}/runs/${queued.body.id}/deliver`,
    { headers, method: "POST" },
  );
  assert.equal(delivery.response.status, 200);
  const { events, run: failed } = await waitForRunFailureTerminal(origin, sessionId, queued.body.id);
  assert.equal(failed.error,
    "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.");
  assert.equal(failed.prompt, evolveContent, "the queued prompt stays recoverable on the failed record");
  assert.ok(failed.userMessageId, "the failed delivery names the persisted user message");
  assert.equal(failed.deliveryMessageId, undefined, "the claimed delivery id was cleared");
  assert.equal(failed.sendNowRequestedAt, undefined);
  assert.equal(failed.consumedByRunId, undefined, "the active turn did not consume the design");
  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${sessionId}`, { headers: authorization });
  const persisted = detail.body.messages.filter((message) => message.id === failed.userMessageId);
  assert.equal(persisted.length, 1, "the refused delivery persisted its question exactly once");
  assert.equal(persisted[0]?.role, "user");
  assert.equal(persisted[0]?.content, evolveContent);
  assert.equal(detail.body.messages.filter((message) => message.content.includes("/evolve-design")).length, 1,
    "the boundary delivery did not duplicate the transcript row");
  assert.ok(events.some((record) => record.event.type === "run.failed" && record.event.errorCode === "evolve-unavailable"));
  assert.equal(requests.length, 1, "no model call was made for the refused delivery");

  modelServer.release();
  await waitForRunStatus(origin, sessionId, active.body.id, "completed");
  assert.equal(requests.length, 1, "finishing the active turn still makes no evolve model call");
});

test("send-now dispatch of a queued /evolve-design run fails before execution while unready", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `evolve-send-now-gate-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const requests: Array<{ messages?: Array<{ content?: unknown; role?: string }>; model?: string }> = [];
  const modelServer = await startTextModel(context, true, { requests, responseText: "Active run answered." });
  const control = await startEvolveControlFixture(context);
  const { origin } = await startTestApi(context, tempRoot, undefined, {
    evolve: { url: "", internalToken: "", controlUrl: control.controlUrl, controlToken: control.controlToken },
  });
  const model = await createTestModel(origin, {
    baseUrl: modelServer.baseUrl,
    model: "evolve-send-now-gate-model",
    name: "Evolve send-now gate model",
  });
  const headers = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Evolve send-now gate" }), headers, method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Evolve send-now gate session" }), headers, method: "POST",
  });
  const sessionId = session.body.id;
  const active = await jsonRequest<SessionRun>(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "Hold the active turn." }), headers, method: "POST",
  });
  assert.equal(active.response.status, 201);
  await waitForRunStatus(origin, sessionId, active.body.id, "running");
  await modelServer.requested;

  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  const queued = await jsonRequest<SessionRun>(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: evolveContent }), headers, method: "POST",
  });
  assert.equal(queued.response.status, 201);
  assert.equal(queued.body.status, "queued");

  control.setReady(false);
  const pressed = await jsonRequest<SessionRun>(
    `${origin}/api/sessions/${sessionId}/runs/${queued.body.id}/send-now`,
    { headers, method: "POST" },
  );
  assert.equal(pressed.response.status, 200);
  assert.equal(pressed.body.directSend, true);

  modelServer.release();
  await waitForRunStatus(origin, sessionId, active.body.id, "completed");
  const { events, run: failed } = await waitForRunFailureTerminal(origin, sessionId, queued.body.id);
  assert.equal(failed.error,
    "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.");
  assert.equal(failed.prompt, evolveContent, "send-now preserves the queued prompt on the failed record");
  assert.equal(failed.startedAt, undefined, "send-now did not start the refused design");
  assert.ok(failed.userMessageId, "send-now names the persisted user message for retry");
  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${sessionId}`, { headers: authorization });
  const persisted = detail.body.messages.filter((message) => message.id === failed.userMessageId);
  assert.equal(persisted.length, 1, "send-now persisted the question once");
  assert.equal(persisted[0]?.content, evolveContent);
  assert.equal(detail.body.messages.filter((message) => message.content.includes("/evolve-design")).length, 1);
  assert.ok(events.some((record) => record.event.type === "run.failed" && record.event.errorCode === "evolve-unavailable"));
  assert.equal(requests.length, 1, "send-now made no model call for the refused design");
});

test("a queued /evolve-design refusal still fails terminally when its question cannot be persisted", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `evolve-unpersisted-refusal-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const requests: Array<{ messages?: Array<{ content?: unknown; role?: string }>; model?: string }> = [];
  const modelServer = await startTextModel(context, true, { requests, responseText: "Active run answered." });
  const control = await startEvolveControlFixture(context);
  const { origin } = await startTestApi(context, tempRoot, undefined, {
    evolve: { url: "", internalToken: "", controlUrl: control.controlUrl, controlToken: control.controlToken },
  });
  const model = await createTestModel(origin, {
    baseUrl: modelServer.baseUrl,
    model: "evolve-unpersisted-refusal-model",
    name: "Evolve unpersisted refusal model",
  });
  const headers = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Evolve unpersisted refusal" }), headers, method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Evolve unpersisted refusal session" }), headers, method: "POST",
  });
  const sessionId = session.body.id;

  // A valid pending annotation alongside a missing one forces the refused
  // run's message persistence step to fail while the annotation must remain
  // pending and unattached.
  const saved = await fetch(`${origin}/api/sessions/${sessionId}/files`, {
    body: JSON.stringify({ content: "<svg xmlns=\"http://www.w3.org/2000/svg\"><rect width=\"10\" height=\"10\"/></svg>", path: "plot.svg" }),
    headers, method: "POST",
  });
  assert.equal(saved.status, 201);
  const artifacts = await jsonRequest<ScientificArtifact[]>(`${origin}/api/sessions/${sessionId}/artifacts`, { headers: authorization });
  const chart = artifacts.body.find((artifact) => artifact.logicalName === "plot.svg");
  assert.ok(chart, "the figure artifact exists for annotation creation");
  const versions = await jsonRequest<ScientificArtifactVersion[]>(
    `${origin}/api/sessions/${sessionId}/artifacts/${chart.id}/versions`, { headers: authorization });
  const version = versions.body[0];
  assert.ok(version);
  const annotation = await jsonRequest<ArtifactAnnotation>(
    `${origin}/api/sessions/${sessionId}/artifact-versions/${version.id}/annotations`,
    { body: JSON.stringify({ note: "Keep the label readable", x: 0.4, y: 0.6 }), headers, method: "POST" },
  );
  assert.equal(annotation.response.status, 201);
  assert.equal(annotation.body.status, "pending");

  const active = await jsonRequest<SessionRun>(`${origin}/api/sessions/${sessionId}/runs`, {
    body: JSON.stringify({ content: "Hold the active turn." }), headers, method: "POST",
  });
  assert.equal(active.response.status, 201);
  await waitForRunStatus(origin, sessionId, active.body.id, "running");
  await modelServer.requested;

  const evolveContent = "/evolve-design --algorithm puct 让压缩比更高";
  const queuedWire = await fetch(`${origin}/api/sessions/${sessionId}/messages`, {
    body: JSON.stringify({ annotationIds: [annotation.body.id, "missing-annotation-id"], content: evolveContent }),
    headers, method: "POST",
  });
  assert.equal(queuedWire.status, 200);
  const queuedWireText = queuedWire.text();
  const listed = await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${sessionId}/runs`, { headers: authorization }),
    ({ body }) => body.some((run) => run.prompt === evolveContent),
    { description: "the evolve design run to queue behind the active turn", describe: ({ body }) => JSON.stringify(body) },
  );
  const queued = listed.body.find((run) => run.prompt === evolveContent)!;
  assert.equal(queued.status, "queued");

  control.setReady(false);
  modelServer.release();
  await waitForRunStatus(origin, sessionId, active.body.id, "completed");
  const { events, run: failed } = await waitForRunFailureTerminal(origin, sessionId, queued.id);
  assert.equal(failed.error,
    "Evolve is not initialized or unavailable. Select Init Evolve or check the configured service.");
  assert.equal(failed.userMessageId, undefined, "a failed message write leaves no dangling userMessageId");
  assert.equal(failed.prompt, evolveContent, "the prompt stays available on the failed record");
  assert.equal(failed.startedAt, undefined, "the refused run never started");
  assert.ok(failed.finishedAt, "the failed record has a terminal timestamp");
  assert.equal(requests.length, 1, "persistence failure still makes no model call");

  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${sessionId}`, { headers: authorization });
  assert.ok(!detail.body.messages.some((message) => message.content.includes("/evolve-design")),
    "no partial user message was written");
  const annotations = await jsonRequest<ArtifactAnnotation[]>(
    `${origin}/api/sessions/${sessionId}/artifact-versions/${version.id}/annotations`, { headers: authorization });
  const currentAnnotation = annotations.body.find((entry) => entry.id === annotation.body.id);
  assert.equal(currentAnnotation?.status, "pending", "the valid annotation stays pending");
  assert.equal(currentAnnotation?.attachedMessageId, undefined, "and remains unattached to the missing message");

  assert.ok(!events.some((record) => record.event.type === "run.started"));
  const failedEvent = events.find((record) => record.event.type === "run.failed")?.event;
  assert.equal(failedEvent?.type === "run.failed" ? failedEvent.errorCode : undefined, "evolve-unavailable");
  const statusRecord = events.find((record) => record.event.type === "run.status" && record.event.status === "failed");
  assert.ok(statusRecord, "the terminal run.status event was still published");
  assert.equal(statusRecord.event.type === "run.status" ? statusRecord.event.run?.userMessageId : "unexpected",
    undefined, "the terminal run snapshot carries no dangling message anchor");
  const ended = await Promise.race([
    queuedWireText.then((text) => ({ text, ended: true })),
    delay(5000).then(() => ({ text: "", ended: false })),
  ]);
  assert.ok(ended.ended, "the queued submit's SSE still closes on the terminal failure");
  assert.ok(parseSseEvents(ended.text).some((event) => event.type === "run.status" && event.status === "failed"));
});

test("authenticated proxy REST returns complete settings URLs and manages MCP policies", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `proxy-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);

  assert.equal((await fetch(`${origin}/api/proxy/settings`)).status, 401);
  const created = await jsonRequest<ProxySettingsDetails["servers"][number]>(`${origin}/api/proxy/servers`, {
    body: JSON.stringify({
      kind: "custom_url",
      name: "Corporate proxy",
      url: "http://research%40team:p%40ss%3Aword@proxy.example.test:8080",
    }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.hasUrl, true);
  assert.equal(created.body.url, "http://research%40team:p%40ss%3Aword@proxy.example.test:8080/");

  const configured = await jsonRequest<ProxySettingsDetails>(`${origin}/api/proxy/settings`, {
    body: JSON.stringify({ defaultPolicy: `proxy:${created.body.id}` }),
    headers: authorization,
    method: "PUT",
  });
  assert.equal(configured.response.status, 200);
  assert.equal(configured.body.defaultPolicy, `proxy:${created.body.id}`);
  assert.equal(
    configured.body.servers.find((server) => server.id === created.body.id)?.url,
    created.body.url,
  );
  const environment = configured.body.servers.find((server) => server.kind === "environment")?.environment;
  assert.ok(environment);
  assert.deepEqual(environment.variables.map((variable) => variable.names), [
    ["http_proxy", "HTTP_PROXY"],
    ["https_proxy", "HTTPS_PROXY"],
    ["all_proxy", "ALL_PROXY"],
    ["no_proxy", "NO_PROXY"],
  ]);

  const updated = await jsonRequest<ProxySettingsDetails["servers"][number]>(
    `${origin}/api/proxy/servers/${created.body.id}`,
    {
      body: JSON.stringify({ url: "socks5://updated-user:updated-pass@proxy.example.test:1080" }),
      headers: authorization,
      method: "PUT",
    },
  );
  assert.equal(updated.response.status, 200);
  assert.equal(updated.body.url, "socks5://updated-user:updated-pass@proxy.example.test:1080");
  assert.equal(
    (await jsonRequest<ProxySettingsDetails>(`${origin}/api/proxy/settings`, { headers: authorization })).body
      .servers.find((server) => server.id === created.body.id)?.url,
    updated.body.url,
  );

  const invalidCredential = "http://error-user:error-password@proxy.example.test:8080/#fragment";
  const invalid = await jsonRequest<{ error: string }>(`${origin}/api/proxy/servers`, {
    body: JSON.stringify({ kind: "custom_url", name: "Invalid", url: invalidCredential }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(invalid.response.status, 400);
  assert.equal(invalid.body.error, "The proxy URL cannot contain a fragment");
  assert.doesNotMatch(JSON.stringify(invalid.body), /error-user|error-password/);
  assert.doesNotMatch(await readFile(resolve(tempRoot, "logs", "api.log"), "utf8"), /error-user|error-password/);

  const mcp = await jsonRequest<{ policies: Record<string, string> }>(`${origin}/api/mcp/proxy-policies`, {
    body: JSON.stringify({ policies: { biomed: `proxy:${created.body.id}`, uniprot: "none" } }),
    headers: authorization,
    method: "PUT",
  });
  assert.deepEqual(mcp.body.policies, { biomed: `proxy:${created.body.id}`, uniprot: "none" });
  assert.deepEqual(
    (await jsonRequest<{ policies: Record<string, string> }>(`${origin}/api/mcp/proxy-policies`, { headers: authorization })).body,
    mcp.body,
  );

  const referencedDelete = await fetch(`${origin}/api/proxy/servers/${created.body.id}`, {
    headers: authorization,
    method: "DELETE",
  });
  assert.equal(referencedDelete.status, 409);
  assert.match((await referencedDelete.json() as { error: string }).error, /referenced/);
});

test("proxy server create and custom_url conversion reject a missing URL as client input without partial writes", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `proxy-missing-url-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const settings = () => jsonRequest<ProxySettingsDetails>(`${origin}/api/proxy/settings`, { headers: authorization });

  const beforeCreate = await settings();
  const missingUrl = await jsonRequest<{ error: string }>(`${origin}/api/proxy/servers`, {
    body: JSON.stringify({ kind: "custom_url", name: "Missing URL" }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(missingUrl.response.status, 400);
  assert.match(missingUrl.body.error, /custom_url.*proxy URL|proxy URL.*custom_url/i);
  assert.deepEqual((await settings()).body.servers, beforeCreate.body.servers);

  for (const kind of ["environment", "system"] as const) {
    const created = await jsonRequest<ProxySettingsDetails["servers"][number]>(`${origin}/api/proxy/servers`, {
      body: JSON.stringify({ kind, name: `Original ${kind}` }),
      headers: authorization,
      method: "POST",
    });
    assert.equal(created.response.status, 201);
    const beforeRefusal = await settings();
    const refused = await jsonRequest<{ error: string }>(`${origin}/api/proxy/servers/${created.body.id}`, {
      body: JSON.stringify({ kind: "custom_url", name: "Uncommitted rename" }),
      headers: authorization,
      method: "PUT",
    });
    assert.equal(refused.response.status, 400);
    assert.match(refused.body.error, /custom_url.*proxy URL|proxy URL.*custom_url/i);
    assert.deepEqual((await settings()).body.servers, beforeRefusal.body.servers);

    const converted = await jsonRequest<ProxySettingsDetails["servers"][number]>(
      `${origin}/api/proxy/servers/${created.body.id}`,
      {
        body: JSON.stringify({ kind: "custom_url", url: "http://127.0.0.1:3128" }),
        headers: authorization,
        method: "PUT",
      },
    );
    assert.equal(converted.response.status, 200);
    assert.equal(converted.body.kind, "custom_url");
    assert.equal(converted.body.hasUrl, true);
    assert.equal(converted.body.url, "http://127.0.0.1:3128/");
  }

  const environment = await jsonRequest<ProxySettingsDetails["servers"][number]>(`${origin}/api/proxy/servers`, {
    body: JSON.stringify({ kind: "environment", name: "Keep kind" }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(environment.response.status, 201);
  const renamed = await jsonRequest<ProxySettingsDetails["servers"][number]>(
    `${origin}/api/proxy/servers/${environment.body.id}`,
    { body: JSON.stringify({ name: "Kept environment" }), headers: authorization, method: "PUT" },
  );
  assert.equal(renamed.response.status, 200);
  assert.equal(renamed.body.kind, "environment");
  assert.equal(renamed.body.name, "Kept environment");
  assert.equal(renamed.body.hasUrl, false);
});

test("the environment route refuses a change while a run is active", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `session-environment-active-${Date.now()}-${process.pid}`);
  await mkdir(resolve(root, "session-runs"), { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const model = await createTestModel(origin, { apiVariant: "kimi-k3", model: "custom-k3", name: "Environment guard" });
  const project = await jsonRequest<{ firstSession: { id: string } }>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "environment guard", settingsOverrides: { modelId: model.id } }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(project.response.status, 201);
  const sessionId = project.body.firstSession.id;
  await writeFile(resolve(root, "session-runs", `${sessionId}.json`), JSON.stringify([{
    createdAt: new Date().toISOString(),
    id: "run-active",
    queueOrder: 1,
    sessionId,
    status: "queued",
    updatedAt: new Date().toISOString(),
  }]));

  const rejected = await jsonRequest<{ error: string }>(`${origin}/api/sessions/${sessionId}/environment`, {
    body: JSON.stringify({ mode: "managed" }),
    headers: authorization,
    method: "PUT",
  });
  assert.equal(rejected.response.status, 409);
  assert.match(rejected.body.error, /active run/u);
  const settings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${sessionId}/settings`, {
    headers: authorization,
  });
  assert.equal(settings.body.effective.externalEnvironmentId, undefined);

  await writeFile(resolve(root, "session-runs", `${sessionId}.json`), "[]");
  const first = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${sessionId}/environment`, {
    body: JSON.stringify({ mode: "managed" }),
    headers: authorization,
    method: "PUT",
  });
  assert.equal(first.response.status, 200);
  const noop = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${sessionId}/environment`, {
    body: JSON.stringify({ mode: "managed" }),
    headers: authorization,
    method: "PUT",
  });
  assert.equal(noop.response.status, 200);
  assert.equal(noop.body.effective.externalEnvironmentId, null);
});

test("a Session's thinking controls are those of the model its next run resolves to", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `thinking-controls-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { apiVariant: "kimi-k3", model: "custom-k3", name: "K3 gateway" });
  const project = await jsonRequest<{ firstSession: { id: string } }>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "thinking", settingsOverrides: { modelId: model.id } }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(project.response.status, 201);
  const sessionId = project.body.firstSession.id;

  const controls = await jsonRequest<SessionThinkingControls>(`${origin}/api/sessions/${sessionId}/thinking-controls`, {
    headers: authorization,
  });
  assert.equal(controls.response.status, 200);
  // The composer's choices for the same model: Kimi K3 cannot turn thinking off.
  assert.deepEqual(controls.body, {
    efforts: ["low", "high", "max"], modelId: model.id, modelName: "K3 gateway", modes: ["auto", "enabled"], supported: true,
  });
  assert.equal((await fetch(`${origin}/api/sessions/${sessionId}/thinking-controls`)).status, 401);
  assert.equal((await fetch(`${origin}/api/sessions/missing/thinking-controls`, { headers: authorization })).status, 404);
});

async function startToolModel(context: TestContext): Promise<{
  authorizations: string[];
  baseUrl: string;
  requests: Array<{ emitted?: string; offered: string[] }>;
}> {
  const authorizations: string[] = [];
  const requests: Array<{ emitted?: string; offered: string[] }> = [];
  const declarePlanned = { name: "declare_artifact" };
  const discoveryAttempts = new WeakSet<object>();
  const analysisCode = [
    "from pathlib import Path",
    "raw = Path('input.csv').read_text(encoding='utf-8')",
    "Path('a').mkdir()",
    "Path('b').mkdir()",
    "Path('analysis_summary.csv').write_text('metric,value\\nrows,3\\n', encoding='utf-8')",
    "Path('analysis_chart.svg').write_text('<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"240\" height=\"80\"><rect width=\"240\" height=\"80\" fill=\"#123\"/><text x=\"20\" y=\"45\" fill=\"white\">3 rows analyzed</text></svg>', encoding='utf-8')",
    "Path('a/out.csv').write_text('group,value\\na,1\\n', encoding='utf-8')",
    "Path('b/out.csv').write_text('group,value\\nb,2\\n', encoding='utf-8')",
    "print('created analysis outputs')",
  ].join("\n");
  const modelServer = createHttpServer(async (request, response) => {
    authorizations.push(request.headers.authorization ?? "");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role?: string; tool_call_id?: string }>;
      tools?: Array<{ function?: { name?: string } }>;
    };
    const toolResultCount = body.messages?.filter((message) => message.role === "tool").length ?? 0;
    const offered = (body.tools ?? []).flatMap(tool => tool.function?.name ? [tool.function.name] : []);
    const hasRunShellResult = body.messages?.some((message) => message.role === "tool" && message.tool_call_id === "call-run-python") === true;
    const hasDeclareResult = body.messages?.some((message) => message.role === "tool" && message.tool_call_id === "call-declare-outputs") === true;
    const discovery = hasRunShellResult && !hasDeclareResult
      ? discoverOwnedModelTool(body as unknown as Record<string, unknown>, declarePlanned, discoveryAttempts)
      : undefined;
    const emitted = hasDeclareResult ? undefined : discovery ? discovery.name : hasRunShellResult ? "declare_artifact" : "run_shell";
    requests.push({ ...(emitted ? { emitted } : {}), offered });
    const completionId = hasDeclareResult ? "chatcmpl-result" : `chatcmpl-tool-${toolResultCount}`;
    const responseChunks = hasDeclareResult
      ? [{
          choices: [{ delta: { reasoning_content: "The calculation completed, so I can report the generated artifacts." }, finish_reason: null, index: 0 }],
          created: 1,
          id: completionId,
          model: "test-tool-model",
          object: "chat.completion.chunk",
        }, {
          choices: [{ delta: { content: "Created analysis_summary.csv and analysis_chart.svg with Python." }, finish_reason: null, index: 0 }],
          created: 1,
          id: completionId,
          model: "test-tool-model",
          object: "chat.completion.chunk",
        }]
      : discovery ? [{
          choices: [{
            delta: {
              reasoning_content: "I need to discover declare_artifact before calling it.",
              role: "assistant",
              tool_calls: [{
                function: {
                  arguments: JSON.stringify(discovery.arguments),
                  name: discovery.name,
                },
                id: "call-discover-declare-artifact",
                index: 0,
                type: "function",
              }],
            },
            finish_reason: null,
            index: 0,
          }],
          created: 1,
          id: completionId,
          model: "test-tool-model",
          object: "chat.completion.chunk",
        }]
      : hasRunShellResult ? [{
          choices: [{
            delta: {
              reasoning_content: "I should declare both useful outputs in the Project catalog.",
              role: "assistant",
              tool_calls: [{
                function: {
                  arguments: JSON.stringify({ paths: ["analysis_summary.csv", "analysis_chart.svg", "a/out.csv", "b/out.csv"] }),
                  name: "declare_artifact",
                },
                id: "call-declare-outputs",
                index: 0,
                type: "function",
              }],
            },
            finish_reason: null,
            index: 0,
          }],
          created: 1,
          id: completionId,
          model: "test-tool-model",
          object: "chat.completion.chunk",
        }]
      : [{
          choices: [{
            delta: {
              reasoning_content: "I should use the isolated Python tool to analyze the uploaded CSV.",
              role: "assistant",
              tool_calls: [{
                function: { arguments: JSON.stringify({ command: pythonCommand(analysisCode) }), name: "run_shell" },
                id: "call-run-python",
                index: 0,
                type: "function",
              }],
            },
            finish_reason: null,
            index: 0,
          }],
          created: 1,
          id: completionId,
          model: "test-tool-model",
          object: "chat.completion.chunk",
        }];
    const finish = {
      choices: [{ delta: {}, finish_reason: hasDeclareResult ? "stop" : "tool_calls", index: 0 }],
      created: 1,
      id: completionId,
      model: "test-tool-model",
      object: "chat.completion.chunk",
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const responseChunk of responseChunks) response.write(`data: ${JSON.stringify(responseChunk)}\n\n`);
    response.write(`data: ${JSON.stringify(finish)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    modelServer.close(() => resolveClose());
    modelServer.closeAllConnections();
  }));
  return {
    authorizations,
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
    requests,
  };
}

async function startSkillCreatorModel(context: TestContext): Promise<{
  baseUrl: string;
  toolNames: string[][];
}> {
  const toolNames: string[][] = [];
  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ role?: string; tool_call_id?: string }>;
      tools?: Array<{ function?: { name?: string } }>;
    };
    toolNames.push(body.tools?.map((tool) => tool.function?.name ?? "") ?? []);
    const toolResultCount = body.messages?.filter((message) => message.role === "tool").length ?? 0;
    const discover = toolResultCount === 0 && body.tools?.some(tool => tool.function?.name === "tool_search")
      && !body.tools?.some(tool => tool.function?.name === "read_skill");
    const discoveryOffset = discover || body.messages?.some(message => message.tool_call_id === "call-discover-skill-creator") ? 1 : 0;
    const completionId = `chatcmpl-skill-creator-${toolResultCount}`;
    // Exercise ScienceDiscovery's public read_skill contract on both executors.
    // SDK-local import aliases depend on which built-in skills its distribution
    // contains; they are not the identity of this platform-owned skill.
    const delta = discover
      ? {
          role: "assistant",
          tool_calls: [{
            function: { arguments: JSON.stringify({ query: "select:read_skill,create_skill" }), name: "tool_search" },
            id: "call-discover-skill-creator",
            index: 0,
            type: "function",
          }],
        }
      : toolResultCount === discoveryOffset
      ? {
          role: "assistant",
          tool_calls: [{
            function: { arguments: JSON.stringify({ skillId: "skill-creator" }), name: "read_skill" },
            id: "call-read-skill-creator",
            index: 0,
            type: "function",
          }],
        }
      : toolResultCount === discoveryOffset + 1
        ? {
            role: "assistant",
            tool_calls: [{
              function: {
                arguments: JSON.stringify({
                  description: "A reusable Skill created end to end by the Agent.",
                  instructions: "# Workflow\n\nRead the checklist and report whether the request passes.",
                  name: "agent-created-demo",
                  resources: [{ content: "# Checklist\n\n- The result is complete.\n", path: "references/checklist.md" }],
                  version: "1.0.0",
                }),
                name: "create_skill",
              },
              id: "call-create-skill",
              index: 0,
              type: "function",
            }],
          }
        : { content: "Created a pending agent-created-demo draft for user review.", role: "assistant" };
    const responseChunk = {
      choices: [{ delta, finish_reason: null, index: 0 }],
      created: 1,
      id: completionId,
      model: "skill-creator-test-model",
      object: "chat.completion.chunk",
    };
    const finish = {
      choices: [{ delta: {}, finish_reason: toolResultCount >= discoveryOffset + 2 ? "stop" : "tool_calls", index: 0 }],
      created: 1,
      id: completionId,
      model: "skill-creator-test-model",
      object: "chat.completion.chunk",
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify(responseChunk)}\n\n`);
    response.write(`data: ${JSON.stringify(finish)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    modelServer.close(() => resolveClose());
    modelServer.closeAllConnections();
  }));
  return {
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
    toolNames,
  };
}

// Against a real JiuwenSwarm + adapter each concurrent subagent's own turn is a nested round trip (a
// second POST /agent/runs; see waitForGatewayTurn's comment for the same class of measurement), so
// several of them starting up at once routinely takes longer than the native loop's in-process budget.
const CONCURRENCY_BARRIER_TIMEOUT_MS = onJiuwenSwarm ? 30_000 : 10_000;

async function startSubagentModel(
  context: TestContext,
  options: {
    concurrentSubagentTarget?: number;
    pauseSubagent?: boolean;
    requireConcurrentSubagents?: boolean;
    structuredSubagentOutput?: string;
    structuredSubagentOutputs?: string[];
    structuredSubagentResult?: boolean;
    subagentPythonCode?: string;
    taskTimeoutSeconds?: number;
    subagentUsesPython?: boolean;
    subagentType?: string;
    taskCount?: number;
  } = {},
): Promise<{
  baseUrl: string;
  getMaxConcurrentSubagents: () => number;
  concurrencyBarrierTimedOut: () => boolean;
  releaseSubagent: () => void;
  requests: Array<{
    messages?: Array<{ content?: string; role?: string; tool_call_id?: string }>;
    tools?: Array<{ function?: { name?: string } }>;
  }>;
  setSpecialistId: (id: string) => void;
  subagentStarted: Promise<void>;
}> {
  let specialistId: string | undefined;
  const taskCount = options.taskCount ?? 1;
  // How many subagent requests the barrier waits for before letting any of
  // them answer. It is not always `taskCount`: the concurrency-limit test
  // issues one task call more than the API admits at once. The surplus call
  // reaches this model only after a slot is released.
  const concurrentSubagentTarget = options.concurrentSubagentTarget ?? taskCount;
  let activeSubagentRequests = 0;
  let maxConcurrentSubagents = 0;
  let startedSubagentRequests = 0;
  let concurrencyBarrierTimedOut = false;
  let releaseConcurrencyBarrier: () => void = () => undefined;
  const concurrencyBarrier = new Promise<void>((resolveBarrier) => {
    releaseConcurrencyBarrier = resolveBarrier;
  });
  let releaseSubagent: () => void = () => undefined;
  const subagentGate = options.pauseSubagent
    ? new Promise<void>((resolveSubagent) => { releaseSubagent = resolveSubagent; })
    : Promise.resolve();
  let signalSubagentStarted: () => void = () => undefined;
  const subagentStarted = new Promise<void>((resolveStarted) => {
    signalSubagentStarted = resolveStarted;
  });
  let subagentCompletion = 0;
  const requests: Array<{
    messages?: Array<{ content?: string; role?: string; tool_call_id?: string }>;
    tools?: Array<{ function?: { name?: string } }>;
  }> = [];
  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof requests)[number];
    requests.push(body);
    const systemPrompt = body.messages?.find((message) => message.role === "system")?.content ?? "";
    const isSubagent = systemPrompt.includes("Applied subagent preset general-purpose");
    const hasToolResult = body.messages?.some((message) => message.role === "tool" && message.tool_call_id !== "call-discover-task") ?? false;
    if (!isSubagent && !hasToolResult && !body.tools?.some((tool) => tool.function?.name === "task")
      && body.tools?.some((tool) => tool.function?.name === "tool_search")) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", tool_calls: [{
        id: "call-discover-task", index: 0, type: "function",
        function: { name: "tool_search", arguments: JSON.stringify({ query: "select:task" }) },
      }] }, finish_reason: "tool_calls", index: 0 }] })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    const completionId = isSubagent
      ? `chatcmpl-subagent-${++subagentCompletion}`
      : hasToolResult ? "chatcmpl-parent-result" : "chatcmpl-parent-task";
    const responseChunks = isSubagent && options.subagentUsesPython && !hasToolResult
      ? [{
          choices: [{
            delta: {
              role: "assistant",
              tool_calls: [{
                function: {
                  arguments: JSON.stringify({ command: pythonCommand(options.subagentPythonCode ?? "print('subagent permission check')") }),
                  name: "run_shell",
                },
                id: "call-subagent-python",
                index: 0,
                type: "function",
              }],
            },
            finish_reason: null,
            index: 0,
          }],
          created: 1,
          id: completionId,
          model: "subagent-test-model",
          object: "chat.completion.chunk",
        }]
      : isSubagent && options.structuredSubagentResult
        ? [{
          choices: [{ delta: { content: options.structuredSubagentOutputs?.[Math.min(subagentCompletion - 1, options.structuredSubagentOutputs.length - 1)] ?? options.structuredSubagentOutput ?? "{\"summary\":\"Structured inspection\",\"confidence\":\"high\"}", role: "assistant" }, finish_reason: null, index: 0 }],
          created: 1,
          id: completionId,
          model: "subagent-test-model",
          object: "chat.completion.chunk",
        }]
      : isSubagent
        ? [{
          choices: [{ delta: { content: "Subagent inspected the workspace ", role: "assistant" }, finish_reason: null, index: 0 }],
          created: 1,
          id: completionId,
          model: "subagent-test-model",
          object: "chat.completion.chunk",
        }, {
          choices: [{ delta: { content: "and returned a concise result." }, finish_reason: null, index: 0 }],
          created: 1,
          id: completionId,
          model: "subagent-test-model",
          object: "chat.completion.chunk",
        }]
        : hasToolResult
        ? [{
            choices: [{ delta: { content: "The subagent completed the delegated analysis.", role: "assistant" }, finish_reason: null, index: 0 }],
            created: 1,
            id: completionId,
            model: "subagent-test-model",
            object: "chat.completion.chunk",
          }]
        : [{
            choices: [{
              delta: {
                role: "assistant",
                tool_calls: Array.from({ length: taskCount }, (_, index) => ({
                  function: {
                    arguments: JSON.stringify({
                      ...(options.structuredSubagentResult ? {
                        brief: {
                          collaborationRules: ["Work independently", "Return one final JSON object"],
                          constraints: ["Use only visible workspace files"],
                          goal: "Inspect workspace and return structured evidence",
                          outputJsonSchema: {
                            additionalProperties: false,
                            properties: {
                              confidence: { enum: ["high", "medium", "low"], type: "string" },
                              summary: { type: "string" },
                            },
                            required: ["summary", "confidence"],
                            type: "object",
                          },
                          outputRequirements: ["Return summary and confidence"],
                          version: 1,
                        },
                      } : {}),
                      description: taskCount === 1 ? "Inspect workspace" : `Inspect workspace ${index + 1}`,
                      prompt: `Inspect workspace partition ${index + 1} and summarize what is available.`,
                      ...(specialistId ? { specialistId } : {}),
                      subagent_type: options.subagentType ?? "general-purpose",
                      ...(options.taskTimeoutSeconds === undefined ? {} : { timeout_seconds: options.taskTimeoutSeconds }),
                    }),
                    name: "task",
                  },
                  id: `call-task-${index + 1}`,
                  index,
                  type: "function",
                })),
              },
              finish_reason: null,
              index: 0,
            }],
            created: 1,
            id: completionId,
            model: "subagent-test-model",
            object: "chat.completion.chunk",
          }];
    const finish = {
      choices: [{
        delta: {},
        finish_reason: (isSubagent && options.subagentUsesPython && !hasToolResult)
          ? "tool_calls"
          : isSubagent || hasToolResult ? "stop" : "tool_calls",
        index: 0,
      }],
      created: 1,
      id: completionId,
      model: "subagent-test-model",
      object: "chat.completion.chunk",
      usage: { completion_tokens: 5, prompt_tokens: 20, total_tokens: 25 },
    };
    if (isSubagent) {
      activeSubagentRequests += 1;
      maxConcurrentSubagents = Math.max(maxConcurrentSubagents, activeSubagentRequests);
      if (options.requireConcurrentSubagents) {
        startedSubagentRequests += 1;
        if (startedSubagentRequests >= concurrentSubagentTarget) releaseConcurrencyBarrier();
        // Deadlock guard only: with the target reached the barrier is already
        // open, so this timer fires just when fewer subagents ran than the
        // test demands. It must outlast the API's own start-up latency for the
        // whole fan-out, or a slow machine silently caps the observed peak.
        const fallback = setTimeout(() => {
          concurrencyBarrierTimedOut = true;
          releaseConcurrencyBarrier();
        }, CONCURRENCY_BARRIER_TIMEOUT_MS);
        await concurrencyBarrier;
        clearTimeout(fallback);
      }
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify(responseChunks[0])}\n\n`);
    if (isSubagent) {
      signalSubagentStarted();
      await subagentGate;
    }
    for (const responseChunk of responseChunks.slice(1)) {
      response.write(`data: ${JSON.stringify(responseChunk)}\n\n`);
    }
    response.write(`data: ${JSON.stringify(finish)}\n\n`);
    // The response is complete before `end()` yields to a replenished client
    // slot, so the fixture measures active work instead of socket teardown.
    if (isSubagent) activeSubagentRequests -= 1;
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => modelServer.close(() => resolveClose())));
  return {
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
    concurrencyBarrierTimedOut: () => concurrencyBarrierTimedOut,
    getMaxConcurrentSubagents: () => maxConcurrentSubagents,
    releaseSubagent,
    requests,
    setSpecialistId: (id) => {
      specialistId = id;
    },
    subagentStarted,
  };
}

/** A fake Evolve control plane whose reported readiness a case can toggle. */
async function startEvolveControlFixture(
  context: TestContext,
  initialReady = true,
): Promise<{ controlUrl: string; controlToken: string; setReady: (ready: boolean) => void }> {
  let ready = initialReady;
  const control = createHttpServer((request, response) => {
    if ((request.method === "GET" && request.url === "/status")
      || (request.method === "POST" && request.url === "/init")) {
      const state = ready ? "ready" : "not_initialized";
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        canInitialize: true,
        state,
        ...(ready ? { connection: { url: "http://127.0.0.1:1", internalToken: "synthetic-evolve" } } : {}),
      }));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolveListen) => control.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    control.close(() => resolveClose());
    control.closeAllConnections();
  }));
  return {
    controlUrl: `http://127.0.0.1:${(control.address() as AddressInfo).port}`,
    controlToken: "synthetic-evolve-control",
    setReady: (next) => { ready = next; },
  };
}

async function startTextModel(context: TestContext, delayed = false, fixture?: {
  observeMessages?: (messages: Array<{ content?: unknown; role?: string }>) => void;
  responseText: string;
  requests: Array<{ authorization?: string; messages?: Array<{ content?: unknown; role?: string }>; model?: string }>;
}): Promise<{
  baseUrl: string;
  requested: Promise<void>;
  release: () => void;
}> {
  let signalRequested: () => void = () => undefined;
  const requested = new Promise<void>((resolveRequested) => { signalRequested = resolveRequested; });
  let release: () => void = () => undefined;
  const gate = delayed ? new Promise<void>((resolveGate) => { release = resolveGate; }) : Promise.resolve();
  const modelServer = createHttpServer(async (request, response) => {
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(Buffer.from(chunk));
    if (fixture) {
      const parsed = JSON.parse(Buffer.concat(body).toString("utf8")) as {
        messages?: Array<{ content?: unknown; role?: string }>; model?: string;
      };
      // The messages are kept, not just counted: what the model is handed in one
      // request is the only place a sentence can arrive twice, and the transcript
      // says nothing about it — a duplicate write and a duplicate read leave the
      // same one row behind.
      fixture.requests.push({ authorization: request.headers.authorization, messages: parsed.messages, model: parsed.model });
      fixture.observeMessages?.(parsed.messages ?? []);
    }
    signalRequested();
    await gate;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({
      choices: [{ delta: { content: fixture?.responseText ?? "Snapshot response" }, finish_reason: null, index: 0 }],
      created: 1,
      id: "chatcmpl-snapshot",
      model: "snapshot-model",
      object: "chat.completion.chunk",
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
      created: 1,
      id: "chatcmpl-snapshot",
      model: "snapshot-model",
      object: "chat.completion.chunk",
    })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    release();
    modelServer.close(() => resolveClose());
    modelServer.closeAllConnections();
  }));
  return {
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
    requested,
    release,
  };
}

/**
 * A model that makes one tool call and then answers, holding its first request
 * open until the test releases it.
 *
 * Two requests are what makes a turn boundary exist: the loop pulls a pressed
 * message between the tool result and the second request, so this is the shape
 * that can show a delivery reaching the model in the middle of an answer.
 * `list_files` is the call because it reads the workspace and asks for nothing
 * — no Runner, no permission, no network — leaving the boundary as the only
 * thing the case turns on. The first request is held so the press can be made
 * while the answer above it is demonstrably still going.
 */
async function startToolThenAnswerModel(context: TestContext): Promise<{
  baseUrl: string;
  requested: Promise<void>;
  release: () => void;
  requests: Array<Array<{ content?: unknown; role?: string }>>;
}> {
  const requests: Array<Array<{ content?: unknown; role?: string }>> = [];
  let signalRequested: () => void = () => undefined;
  const requested = new Promise<void>((resolveRequested) => { signalRequested = resolveRequested; });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ content?: unknown; role?: string }>;
    };
    const messages = body.messages ?? [];
    // Kept whole, not counted: what the model is handed in one request is the
    // only place a sentence can arrive twice, and the transcript says nothing
    // about it — a duplicate write and a duplicate read leave the same row.
    requests.push(messages);
    const toolResultCount = messages.filter((message) => message.role === "tool").length;
    if (toolResultCount === 0) {
      signalRequested();
      await gate;
    }
    const completionId = `chatcmpl-pressed-boundary-${toolResultCount}`;
    const delta = toolResultCount === 0
      ? {
          role: "assistant",
          tool_calls: [{
            function: { arguments: "{}", name: "list_files" },
            id: "call-list-files",
            index: 0,
            type: "function",
          }],
        }
      : { content: "Listed the workspace and answered both questions.", role: "assistant" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({
      choices: [{ delta, finish_reason: null, index: 0 }],
      created: 1,
      id: completionId,
      model: "pressed-boundary-model",
      object: "chat.completion.chunk",
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: toolResultCount === 0 ? "tool_calls" : "stop", index: 0 }],
      created: 1,
      id: completionId,
      model: "pressed-boundary-model",
      object: "chat.completion.chunk",
    })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    release();
    modelServer.close(() => resolveClose());
    modelServer.closeAllConnections();
  }));
  return {
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
    requested,
    release,
    requests,
  };
}

const AUTO_NAMING_RESPONSE_TITLE = "Refined TP53 expression study";
const AUTO_NAMING_STORED_TITLE = AUTO_NAMING_RESPONSE_TITLE;

async function startAutoNamingModel(
  context: TestContext,
  delayNaming = false,
  delayTask = false,
  namingTitle = AUTO_NAMING_RESPONSE_TITLE,
): Promise<{
  baseUrl: string;
  namingRequests: Array<{ messages?: Array<{ content?: string; role?: string }> }>;
  namingStarted: Promise<void>;
  releaseNaming: () => void;
  releaseTask: () => void;
}> {
  const namingRequests: Array<{ messages?: Array<{ content?: string; role?: string }> }> = [];
  let releaseNaming: () => void = () => undefined;
  const namingGate = delayNaming
    ? new Promise<void>((resolveNaming) => { releaseNaming = resolveNaming; })
    : Promise.resolve();
  let releaseTask: () => void = () => undefined;
  const taskGate = delayTask
    ? new Promise<void>((resolveTask) => { releaseTask = resolveTask; })
    : Promise.resolve();
  let signalNamingStarted: () => void = () => undefined;
  const namingStarted = new Promise<void>((resolveStarted) => { signalNamingStarted = resolveStarted; });
  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      messages?: Array<{ content?: string; role?: string }>;
    };
    const namingRequest = body.messages?.[0]?.content?.includes("Create a concise title for the research session");
    if (namingRequest) {
      namingRequests.push(body);
      signalNamingStarted();
      await namingGate;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        choices: [{ message: { content: namingTitle } }],
        usage: { completion_tokens: 5, prompt_tokens: 16, total_tokens: 21 },
      }));
      return;
    }
    await taskGate;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({
      choices: [{ delta: { content: "The requested analysis is complete." }, finish_reason: null, index: 0 }],
      created: 1,
      id: "chatcmpl-auto-name-task",
      model: "auto-name-model",
      object: "chat.completion.chunk",
    })}\n\n`);
    response.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop", index: 0 }],
      created: 1,
      id: "chatcmpl-auto-name-task",
      model: "auto-name-model",
      object: "chat.completion.chunk",
      usage: { completion_tokens: 6, prompt_tokens: 20, total_tokens: 26 },
    })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    releaseNaming();
    releaseTask();
    modelServer.close(() => resolveClose());
    modelServer.closeAllConnections();
  }));
  return {
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
    namingRequests,
    namingStarted,
    releaseNaming,
    releaseTask,
  };
}

async function waitForRunStatus(
  origin: string,
  sessionId: string,
  runId: string,
  status: SessionRun["status"],
  attempts = 100,
): Promise<SessionRun> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const runs = await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${sessionId}/runs`, { headers: authorization });
    const run = runs.body.find((candidate) => candidate.id === runId);
    if (run?.status === status) return run;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  throw new Error(`Timed out waiting for run ${runId} to become ${status}`);
}

async function listRunEvents(origin: string, sessionId: string, runId: string): Promise<SessionRunEvent[]> {
  const events = await jsonRequest<SessionRunEvent[]>(
    `${origin}/api/sessions/${sessionId}/runs/${runId}/events`,
    { headers: authorization },
  );
  assert.equal(events.response.status, 200);
  return events.body;
}

async function waitForRunEvents(
  origin: string,
  sessionId: string,
  runId: string,
  predicate: (events: SessionRunEvent[]) => boolean,
): Promise<SessionRunEvent[]> {
  let events: SessionRunEvent[] = [];
  for (let attempt = 0; attempt < 100; attempt += 1) {
    events = await listRunEvents(origin, sessionId, runId);
    if (predicate(events)) return events;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  return events;
}

/** Wait for the terminal failure log (both events) before reading the failed
 *  snapshot or post-terminal transcript state, so no test observes an
 *  intermediate refusal row. */
async function waitForRunFailureTerminal(
  origin: string,
  sessionId: string,
  runId: string,
): Promise<{ events: SessionRunEvent[]; run: SessionRun }> {
  const events = await waitForRunEvents(origin, sessionId, runId, (records) =>
    records.some((record) => record.event.type === "run.failed")
    && records.some((record) => record.event.type === "run.status" && record.event.status === "failed"));
  const statusRecord = events.find((record) => record.event.type === "run.status" && record.event.status === "failed");
  if (statusRecord?.event.type !== "run.status") throw new Error("terminal run.status event is missing");
  const run = statusRecord.event.run;
  if (run === undefined) throw new Error("terminal run.status event carries no run snapshot");
  return { events, run };
}

async function startLiteratureModel(context: TestContext): Promise<{
  baseUrl: string;
  requests: Array<{ messages?: Array<{ content?: string; name?: string; role?: string }> }>;
}> {
  const requests: Array<{ messages?: Array<{ content?: string; name?: string; role?: string }> }> = [];
  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof requests)[number];
    requests.push(body);
    const toolResultCount = body.messages?.filter((message) => message.role === "tool").length ?? 0;
    const completionId = toolResultCount >= 2 ? "chatcmpl-literature-result" : "chatcmpl-literature-tool";
    const responseChunks = toolResultCount >= 2
      ? [{
          choices: [{
            delta: {
              content: [
                "## TP53 literature summary",
                "",
                "The retrieved abstract reports p53-dependent apoptosis after iASPP inhibition in the tested systems [PMID:12524540](https://pubmed.ncbi.nlm.nih.gov/12524540/).",
                "",
                "Evidence boundary: abstract only; no article full text was retrieved in this search.",
              ].join("\n"),
            },
            finish_reason: null,
            index: 0,
          }],
          created: 1,
          id: completionId,
          model: "literature-test-model",
          object: "chat.completion.chunk",
        }]
      : [{
          choices: [{
            delta: {
              role: "assistant",
              tool_calls: [{
                function: {
                  arguments: JSON.stringify(toolResultCount === 0
                    ? { query: "select:mcp__pubmed__search" }
                    : { limit: 5, query: "TP53 apoptosis" }),
                  name: toolResultCount === 0 ? "tool_search" : "mcp__pubmed__search",
                },
                id: toolResultCount === 0 ? "call-tool-search" : "call-pubmed",
                index: 0,
                type: "function",
              }],
            },
            finish_reason: null,
            index: 0,
          }],
          created: 1,
          id: completionId,
          model: "literature-test-model",
          object: "chat.completion.chunk",
        }];
    const finish = {
      choices: [{ delta: {}, finish_reason: toolResultCount >= 2 ? "stop" : "tool_calls", index: 0 }],
      created: 1,
      id: completionId,
      model: "literature-test-model",
      object: "chat.completion.chunk",
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const responseChunk of responseChunks) response.write(`data: ${JSON.stringify(responseChunk)}\n\n`);
    response.write(`data: ${JSON.stringify(finish)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => modelServer.close(() => resolveClose())));
  return {
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
    requests,
  };
}

async function startReviewerCorrectionModel(context: TestContext): Promise<string> {
  let calls = 0;
  const modelServer = createHttpServer(async (request, response) => {
    for await (const _chunk of request) {
      // Consume the request before returning the deterministic review-loop response.
    }
    calls += 1;
    const content = calls > 1
      ? "I retract the computed mean because no successful execution record exists."
      : "The computed mean is 42.";
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null, index: 0 }], created: 1, id: "review-correction", model: "review-correction", object: "chat.completion.chunk" })}\n\n`);
    response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop", index: 0 }], created: 1, id: "review-correction", model: "review-correction", object: "chat.completion.chunk" })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => modelServer.close(() => resolveClose())));
  return `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`;
}

// Explicit credentials keep the configuration tests away from the bootstrap
// token files; generation, reuse and precedence are covered in detail by
// `http/bootstrap-tokens.test.ts`.
const CONFIGURED_TOKENS = {
  SCIENCE_AGENT_AUTH_TOKEN: "configured-auth-token",
  SCIENCE_AGENT_GATEWAY_INTERNAL_TOKEN: "configured-gateway-token",
};

test("loadServerConfig uses safe local defaults", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `config-defaults-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const config = loadServerConfig({ SCIENCE_AGENT_DATA_DIR: tempRoot });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 4310);
  // No shipped credential: an unset variable means "generate one for this
  // installation", so the token must be fresh rather than a known literal.
  assert.equal(config.authTokenSource, "generated");
  assert.equal(config.authToken.length >= 32, true);
  assert.notEqual(config.authToken, "science-agent-local");
  assert.equal(config.dataDir, tempRoot);
  assert.equal(config.paperPythonPath, resolve(config.dataDir, "envs/paper/bin/python"));
  assert.equal(config.runnerUrl, "http://127.0.0.1:4311");
  assert.equal(config.gatewayIdleTimeoutMs, 900_000);
  assert.equal(config.gatewayTurnTimeoutMs, 0);
  assert.equal(config.runnerExecTimeoutMs, 0);
  assert.equal(config.kernelIdleTimeoutMs, 0);
  assert.equal(config.permissionWaitTimeoutMs, 0);
});

test("the shipped gateway idle timeout is fifteen minutes wherever it is defined", () => {
  // #1821: four minutes ended runs whose model call or tool step was silent but
  // still working. The value is defined twice. The schema default seeds a new
  // data directory; the agent constant is what an unset
  // SCIENCE_AGENT_GATEWAY_IDLE_TIMEOUT_MS and a run created without an idle
  // budget fall back to. Both are pinned here and tied to each other.
  assert.equal(DEFAULT_SYSTEM_TIMEOUT_SETTINGS.gatewayIdleTimeoutMs, 900_000);
  assert.equal(DEFAULT_AGENT_IDLE_TIMEOUT_MS, DEFAULT_SYSTEM_TIMEOUT_SETTINGS.gatewayIdleTimeoutMs);
  assert.equal(
    loadServerConfig({ ...CONFIGURED_TOKENS }).gatewayIdleTimeoutMs,
    DEFAULT_SYSTEM_TIMEOUT_SETTINGS.gatewayIdleTimeoutMs,
  );
});

test("loadServerConfig defaults the data directory to the repository data dir", () => {
  const config = loadServerConfig({ ...CONFIGURED_TOKENS });
  assert.equal(config.dataDir.endsWith("/.sciencediscovery-data"), true);
});

test("loadServerConfig preserves an explicit network bind", () => {
  const config = loadServerConfig({ ...CONFIGURED_TOKENS, SCIENCE_AGENT_HOST: "0.0.0.0" });
  assert.equal(config.host, "0.0.0.0");
});

test("loadServerConfig derives the paper env from a relocated data dir", () => {
  const config = loadServerConfig({ ...CONFIGURED_TOKENS, SCIENCE_AGENT_DATA_DIR: "/srv/sciencediscovery" });
  assert.equal(config.dataDir, "/srv/sciencediscovery");
  assert.equal(config.paperPythonPath, "/srv/sciencediscovery/envs/paper/bin/python");
});

test("loadServerConfig validates the port", () => {
  assert.throws(
    () => loadServerConfig({ ...CONFIGURED_TOKENS, SCIENCE_AGENT_PORT: "70000" }),
    /integer between 0 and 65535/,
  );
});

test("loadServerConfig validates gateway timeout bounds", () => {
  const config = loadServerConfig({
    ...CONFIGURED_TOKENS,
    SCIENCE_AGENT_GATEWAY_IDLE_TIMEOUT_MS: "30000",
    SCIENCE_AGENT_GATEWAY_TURN_TIMEOUT_MS: "120000",
  });
  assert.equal(config.gatewayIdleTimeoutMs, 30_000);
  assert.equal(config.gatewayTurnTimeoutMs, 120_000);
  assert.equal(loadServerConfig({ ...CONFIGURED_TOKENS, SCIENCE_AGENT_GATEWAY_IDLE_TIMEOUT_MS: "0" }).gatewayIdleTimeoutMs, 0);
  assert.equal(loadServerConfig({ ...CONFIGURED_TOKENS, SCIENCE_AGENT_GATEWAY_TURN_TIMEOUT_MS: "0" }).gatewayTurnTimeoutMs, 0);
  assert.throws(
    () => loadServerConfig({
      ...CONFIGURED_TOKENS,
      SCIENCE_AGENT_GATEWAY_IDLE_TIMEOUT_MS: "120000",
      SCIENCE_AGENT_GATEWAY_TURN_TIMEOUT_MS: "30000",
    }),
    /must be greater than or equal/,
  );
  assert.throws(
    () => loadServerConfig({ ...CONFIGURED_TOKENS, SCIENCE_AGENT_PERMISSION_WAIT_TIMEOUT_MS: "-1" }),
    /must be a non-negative integer/,
  );
});

test("creating a Project opens an implicit Session and refines its first-message title", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-auto-name-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });

  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Automatic naming" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.id, created.body.project.id, "legacy Project fields remain at the response root");
  assert.equal(created.body.firstSession.projectId, created.body.project.id);
  assert.equal(created.body.firstSession.title, "Untitled session");
  assert.equal("sessionNamingMode" in created.body.firstSession, false);
  const listed = await jsonRequest<Session[]>(
    `${origin}/api/projects/${created.body.project.id}/sessions`,
    { headers: authorization },
  );
  assert.deepEqual(listed.body.map((session) => session.id), [created.body.firstSession.id]);

  const firstMessage = "Analyze TP53 expression across the uploaded single-cell cohorts and compare conditions";
  const run = await fetch(`${origin}/api/sessions/${created.body.firstSession.id}/messages`, {
    body: JSON.stringify({ content: firstMessage }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const events = parseSseEvents(await run.text());
  const localUpdate = events.find((event) => event.type === "session.updated") as
    | { session?: Session; type: string }
    | undefined;
  assert.equal(localUpdate?.session?.title, createLocalSessionTitle(firstMessage, created.body.firstSession.createdAt));

  let named: Session | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await jsonRequest<Session>(
      `${origin}/api/sessions/${created.body.firstSession.id}`,
      { headers: authorization },
    );
    if (current.body.title === AUTO_NAMING_STORED_TITLE) {
      named = current.body;
      break;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  assert.equal(named?.title, AUTO_NAMING_STORED_TITLE);
  assert.equal(namingModel.namingRequests.length, 1);
  const usage = await jsonRequest<SessionUsageSummary>(
    `${origin}/api/sessions/${created.body.firstSession.id}/usage`,
    { headers: authorization },
  );
  assert.equal(usage.body.byInvocationKind.find((item) => item.key === "session-naming")?.invocationCount, 1);

  const secondRun = await fetch(`${origin}/api/sessions/${created.body.firstSession.id}/messages`, {
    body: JSON.stringify({ content: "Now compare the validation cohort" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(secondRun.status, 200);
  await secondRun.text();
  assert.equal(namingModel.namingRequests.length, 1);
});

test("a Session named before its first run still gets the automatic title on that run", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-pre-run-name-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });

  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Pre-run naming" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  const sessionId = created.body.firstSession.id;
  // The message-first path (an Idea Tree research started from the composer)
  // stores this same placeholder before any run exists. Reaching the state
  // through the API is equivalent: the first run must still refine it.
  const placeholder = fallbackSessionTitle(created.body.firstSession.createdAt);
  const renamed = await jsonRequest<Session>(`${origin}/api/sessions/${sessionId}`, {
    body: JSON.stringify({ title: placeholder }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(renamed.response.status, 200);
  assert.equal(renamed.body.title, placeholder);

  const firstMessage = "Analyze TP53 expression across the uploaded single-cell cohorts and compare conditions";
  const run = await fetch(`${origin}/api/sessions/${sessionId}/messages`, {
    body: JSON.stringify({ content: firstMessage }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  await run.text();

  let named: Session | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await jsonRequest<Session>(`${origin}/api/sessions/${sessionId}`, { headers: authorization });
    if (current.body.title === AUTO_NAMING_STORED_TITLE) {
      named = current.body;
      break;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  assert.equal(named?.title, AUTO_NAMING_STORED_TITLE);
  assert.equal(namingModel.namingRequests.length, 1);
});

test("every later unnamed Session independently reuses first-message automatic naming", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `later-session-auto-name-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });

  const createdProject = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Later Session naming" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const firstMessages = [
    "Compare EGFR expression across the treatment and control cohorts",
    "Map T-cell marker expression across all sampled tissues",
    "Summarize enriched pathways for each experimental condition",
  ];
  const sessionIds = new Set([createdProject.body.firstSession.id]);

  for (const firstMessage of firstMessages) {
    const createdSession = await jsonRequest<Session>(
      `${origin}/api/projects/${createdProject.body.project.id}/sessions`,
      {
        body: JSON.stringify({}),
        headers: { ...authorization, "content-type": "application/json" },
        method: "POST",
      },
    );
    assert.equal(createdSession.response.status, 201);
    assert.equal(createdSession.body.title, UNTITLED_SESSION_TITLE);
    assert.equal(sessionIds.has(createdSession.body.id), false);
    sessionIds.add(createdSession.body.id);

    const run = await fetch(`${origin}/api/sessions/${createdSession.body.id}/messages`, {
      body: JSON.stringify({ content: firstMessage }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(run.status, 200);
    const events = parseSseEvents(await run.text());
    const localUpdate = events.find((event) => event.type === "session.updated") as
      | { session?: Session; type: string }
      | undefined;
    assert.equal(
      localUpdate?.session?.title,
      createLocalSessionTitle(firstMessage, createdSession.body.createdAt),
    );

    const runs = await jsonRequest<SessionRun[]>(
      `${origin}/api/sessions/${createdSession.body.id}/runs`,
      { headers: authorization },
    );
    assert.equal(runs.body[0]?.queueOrder, 1);

    let named: Session | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await jsonRequest<Session>(
        `${origin}/api/sessions/${createdSession.body.id}`,
        { headers: authorization },
      );
      if (current.body.title === AUTO_NAMING_STORED_TITLE) {
        named = current.body;
        break;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    assert.equal(named?.title, AUTO_NAMING_STORED_TITLE);
  }
  assert.equal(namingModel.namingRequests.length, firstMessages.length);
});

test("Session title refinement completes while the first task is still running", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-auto-name-concurrent-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context, false, true);
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });
  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Concurrent naming" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const runRequest = fetch(`${origin}/api/sessions/${created.body.firstSession.id}/messages`, {
    body: JSON.stringify({ content: "Analyze TP53 expression across treatment cohorts" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  let refined: Session | undefined;
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await jsonRequest<Session>(
        `${origin}/api/sessions/${created.body.firstSession.id}`,
        { headers: authorization },
      );
      if (current.body.title === AUTO_NAMING_STORED_TITLE) {
        refined = current.body;
        break;
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    assert.equal(refined?.title, AUTO_NAMING_STORED_TITLE);
    const runs = await jsonRequest<SessionRun[]>(
      `${origin}/api/sessions/${created.body.firstSession.id}/runs`,
      { headers: authorization },
    );
    const firstRun = runs.body[0];
    assert.ok(firstRun);
    const running = await waitForRunStatus(origin, created.body.firstSession.id, firstRun.id, "running");
    assert.equal(running.status, "running");
    assert.equal(namingModel.namingRequests.length, 1);
  } finally {
    namingModel.releaseTask();
  }
  const run = await runRequest;
  assert.equal(run.status, 200);
  assert.match(await run.text(), /"status":"completed"/);
});

test("Session title refinement persists when the naming model finishes after the run stream closes", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-auto-name-after-terminal-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context, true);
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });
  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Late naming" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const runRequest = fetch(`${origin}/api/sessions/${created.body.firstSession.id}/messages`, {
    body: JSON.stringify({ content: "Compare TP53 expression across treatment cohorts" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  await namingModel.namingStarted;
  const runResponse = await runRequest;
  assert.equal(runResponse.status, 200);
  assert.match(await runResponse.text(), /"status":"completed"/);
  const beforeRefinement = await jsonRequest<Session>(
    `${origin}/api/sessions/${created.body.firstSession.id}`,
    { headers: authorization },
  );
  assert.equal(
    beforeRefinement.body.title,
    createLocalSessionTitle("Compare TP53 expression across treatment cohorts", created.body.firstSession.createdAt),
  );

  namingModel.releaseNaming();
  let refined: Session | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await jsonRequest<Session>(
      `${origin}/api/sessions/${created.body.firstSession.id}`,
      { headers: authorization },
    );
    if (current.body.title === AUTO_NAMING_STORED_TITLE) {
      refined = current.body;
      break;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  assert.equal(refined?.title, AUTO_NAMING_STORED_TITLE);

  const runs = await jsonRequest<SessionRun[]>(
    `${origin}/api/sessions/${created.body.firstSession.id}/runs`,
    { headers: authorization },
  );
  const events = await waitForRunEvents(
    origin,
    created.body.firstSession.id,
    runs.body[0]!.id,
    (records) => records.some((record) =>
      record.event.type === "session.updated"
      && record.event.session.title === AUTO_NAMING_STORED_TITLE),
  );
  const terminalEvent = events.find((record) => record.event.type === "run.completed");
  const refinedEvent = events.find((record) =>
    record.event.type === "session.updated"
    && record.event.session.title === AUTO_NAMING_STORED_TITLE);
  assert.ok(terminalEvent);
  assert.ok(refinedEvent);
  assert.ok(refinedEvent.sequence > terminalEvent.sequence);
});

test("concurrent first messages keep every run and auto-name only once from queue order one", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-first-message-concurrency-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context, true, true);
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });
  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Concurrent first messages" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const prompts = [
    "Analyze the first submitted cohort",
    "Compare the second submitted cohort",
  ];
  const requests = prompts.map((content) => fetch(
    `${origin}/api/sessions/${created.body.firstSession.id}/messages`,
    {
      body: JSON.stringify({ content }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  ));

  let runs: SessionRun[] = [];
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const current = await jsonRequest<SessionRun[]>(
        `${origin}/api/sessions/${created.body.firstSession.id}/runs`,
        { headers: authorization },
      );
      runs = current.body;
      if (runs.length === prompts.length) break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    assert.deepEqual(runs.map((run) => run.queueOrder), [1, 2]);
    assert.deepEqual(runs.map((run) => run.prompt).toSorted(), prompts.toSorted());
    const current = await jsonRequest<Session>(
      `${origin}/api/sessions/${created.body.firstSession.id}`,
      { headers: authorization },
    );
    assert.equal(
      current.body.title,
      createLocalSessionTitle(runs[0]!.prompt, created.body.firstSession.createdAt),
    );
    await namingModel.namingStarted;
    assert.equal(namingModel.namingRequests.length, 1);
  } finally {
    namingModel.releaseNaming();
    namingModel.releaseTask();
  }
  const responses = await Promise.all(requests);
  assert.equal(responses.every((response) => response.status === 200), true);
  await Promise.all(responses.map((response) => response.text()));
  assert.equal(namingModel.namingRequests.length, 1);
});

test("a PATCH carries one Idea Tree override, and a second PATCH clears it", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-idea-override-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Idea tree override" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const sessionId = created.body.firstSession.id;

  // What the deployment says, before any override exists.
  const before = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${sessionId}/settings`, {
    headers: authorization,
  });
  assert.equal(before.response.status, 200);
  assert.equal(before.body.sources.ideaTreeOverride, "unset");

  // One field, exactly as the card now sends it.
  const written = await jsonRequest<Session>(`${origin}/api/sessions/${sessionId}`, {
    body: JSON.stringify({ ideaTreeOverride: { maxDepth: 3 } }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(written.response.status, 200);

  const after = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${sessionId}/settings`, {
    headers: authorization,
  });
  assert.equal(after.body.sources.ideaTreeOverride, "session");
  assert.deepEqual(after.body.overrides.ideaTreeOverride, { maxDepth: 3 });

  // null is how the card hands the Session back to the deployment.
  const cleared = await jsonRequest<Session>(`${origin}/api/sessions/${sessionId}`, {
    body: JSON.stringify({ ideaTreeOverride: null }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(cleared.response.status, 200);

  const inherited = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${sessionId}/settings`, {
    headers: authorization,
  });
  assert.equal(inherited.body.sources.ideaTreeOverride, "unset", "the Session inherits again");
  assert.equal("ideaTreeOverride" in inherited.body.overrides, false);
});

test("an asynchronous title refinement never overwrites a manual rename", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-auto-name-manual-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context, true);
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });
  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Manual override" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const run = await fetch(`${origin}/api/sessions/${created.body.firstSession.id}/messages`, {
    body: JSON.stringify({ content: "Compare TP53 expression between treatment groups" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  assert.match(await run.text(), /"status":"completed"/);
  await namingModel.namingStarted;

  const manual = await jsonRequest<Session>(`${origin}/api/sessions/${created.body.firstSession.id}`, {
    body: JSON.stringify({ title: "My curated TP53 analysis" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(manual.body.title, "My curated TP53 analysis");
  namingModel.releaseNaming();
  let namingInvocationCount = 0;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const usage = await jsonRequest<SessionUsageSummary>(
      `${origin}/api/sessions/${created.body.firstSession.id}/usage`,
      { headers: authorization },
    );
    namingInvocationCount = usage.body.byInvocationKind
      .find((item) => item.key === "session-naming")?.invocationCount ?? 0;
    if (namingInvocationCount === 1) break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  assert.equal(namingInvocationCount, 1);
  const afterRefine = await jsonRequest<Session>(
    `${origin}/api/sessions/${created.body.firstSession.id}`,
    { headers: authorization },
  );
  assert.equal(afterRefine.body.title, "My curated TP53 analysis");
  assert.equal(namingModel.namingRequests.length, 1);
});

test("a second message never triggers another naming request", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-auto-name-dedupe-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context, false, false, "Compact title");
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });
  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Naming dedupe" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const run = await fetch(`${origin}/api/sessions/${created.body.firstSession.id}/messages`, {
    body: JSON.stringify({ content: "Compact title" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  await run.text();

  let namingInvocationCount = 0;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const usage = await jsonRequest<SessionUsageSummary>(
      `${origin}/api/sessions/${created.body.firstSession.id}/usage`,
      { headers: authorization },
    );
    namingInvocationCount = usage.body.byInvocationKind
      .find((item) => item.key === "session-naming")?.invocationCount ?? 0;
    if (namingInvocationCount === 1) break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  assert.equal(namingInvocationCount, 1);

  const secondRun = await fetch(`${origin}/api/sessions/${created.body.firstSession.id}/messages`, {
    body: JSON.stringify({ content: "Continue with a second analysis request" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(secondRun.status, 200);
  await secondRun.text();
  assert.equal(namingModel.namingRequests.length, 1);
});

test("an explicitly named Session is never auto-renamed", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `session-explicit-name-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const namingModel = await startAutoNamingModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  await createTestModel(origin, {
    baseUrl: namingModel.baseUrl,
    model: "auto-name-model",
    name: "Auto name model",
  });

  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Explicit naming" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const named = await jsonRequest<Session>(
    `${origin}/api/projects/${project.body.project.id}/sessions`,
    {
      body: JSON.stringify({ title: "Curated cohort analysis" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(named.response.status, 201);

  const run = await fetch(`${origin}/api/sessions/${named.body.id}/messages`, {
    body: JSON.stringify({ content: "Compare cell-state abundance across all treatment cohorts" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  assert.equal(parseSseEvents(await run.text()).some((event) => event.type === "session.updated"), false);
  const current = await jsonRequest<Session>(
    `${origin}/api/sessions/${named.body.id}`,
    { headers: authorization },
  );
  assert.equal(current.body.title, "Curated cohort analysis");
  assert.equal(namingModel.namingRequests.length, 0);
});

test("aggregateToolText preserves every textual tool-result block", () => {
  assert.equal(aggregateToolText({
    content: [
      { text: "first diagnostic", type: "text" },
      { type: "image" },
      { text: "Python execution timed out after 25 ms", type: "text" },
    ],
  }), "first diagnostic\nPython execution timed out after 25 ms");
});

test("permission wait timeout expires only the abandoned request, aborts cancel their own, and both emit one terminal state", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `permission-timeout-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "test-token",
    baseUrl: "https://models.example.test/v1",
    model: "test-model",
    name: "Test model",
  });
  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Permission timeout");
  const session = await store.createSession(project.id, "Permission timeout");
  const run = await store.createSessionRun({
    prompt: "Wait for permission",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.updateSessionRunStatus(session.id, run.id, "running", { startedAt: new Date().toISOString() });
  const pending = await store.requestPermission(session.id, "connector", "pubmed", "Query PubMed");
  assert.equal(pending.allowed, false);
  if (pending.allowed) throw new Error("Expected a pending permission request");
  const events: RunStreamEvent[] = [];
  const runWait = {
    emit: (event: RunStreamEvent) => { events.push(event); },
    runId: run.id,
    sessionId: session.id,
  };
  // The timeout has to name the request, not only the duration: this string is
  // what reaches the person who comes back to a failed turn, and "timed out"
  // without "which question" is what made the turn read as a generic error
  // (#1765, acceptance 3). Asserted part by part so a partial message fails.
  await assert.rejects(
    waitForPermissionDecision(store, pending.request, 10, undefined, runWait),
    (error: unknown) =>
      error instanceof Error
      && error.message.includes("Permission wait timed out after 10 ms")
      && error.message.includes("connector pubmed")
      && error.message.includes(pending.request.id)
      && error.message.includes("Query PubMed"),
  );
  // A wait that ran out is `expired`, not `cancelled`: nobody said no, so the
  // record must not read as a refusal (#1765). The card keeps this state and
  // the server refuses a decision made after it.
  const timedOut = store.getPermissionRequest(pending.request.id);
  assert.equal(timedOut?.state, "expired");
  assert.ok(timedOut?.decidedAt);
  assert.equal(events.filter((event) => event.type === "permission.resolved").length, 1);
  // The run record must not name a wait that has not ended anything yet
  // (#1765, acceptance 3). The expiry does not resume the run: it is about to
  // throw, and the record is written by `executeAgentRun`'s `finally` when the
  // run reaches its terminal status. Writing it here — at the moment the wait
  // was given up on, while the run was still going — is what let a turn claim
  // an ending it had not had, so this asserts the absence as deliberately as
  // the old version asserted the presence.
  const blockedRun = await store.getSessionRun(session.id, run.id);
  assert.equal(blockedRun?.status, "blocked");
  assert.equal(blockedRun?.endedOn, undefined);
  // `blockedReason` is still the live field and still names the question; it is
  // cleared when the run resumes, not when the wait times out.
  assert.deepEqual(blockedRun?.blockedReason, { kind: "permission", requestId: pending.request.id });
  await assert.rejects(
    store.decidePermissionRequest(pending.request.id, "allow_once"),
    /expired/,
  );
  // An expired question stays on screen, so a decision can still arrive for
  // it — and it must refuse rather than grant. `allow_matching` is the
  // dangerous one: it would write a Session-wide grant from a card whose run
  // is already gone (#1765, W4).
  await assert.rejects(
    store.decidePermissionRequest(pending.request.id, "allow_matching"),
    /expired/,
  );

  const aborted = await store.requestPermission(session.id, "connector", "arxiv", "Query arXiv");
  if (aborted.allowed) throw new Error("Expected a pending permission request");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    waitForPermissionDecision(store, aborted.request, 0, controller.signal, runWait),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  // An aborted wait is a genuine cancellation — the run ended underneath the
  // question — so it keeps that state rather than borrowing the timeout's.
  const abortedRequest = store.getPermissionRequest(aborted.request.id);
  assert.equal(abortedRequest?.state, "cancelled");
  assert.ok(abortedRequest?.decidedAt);
  assert.equal(events.filter((event) => event.type === "permission.resolved").length, 2);
  // The abort does not resume the run either: the caller rethrows, and the
  // status it ends in is written by the run loop, not by the wait. Neither exit
  // writes an attribution, because neither of them ends the run here — that is
  // the run loop's job, and only it knows the status the run actually reached.
  const abortedRun = await store.getSessionRun(session.id, run.id);
  assert.equal(abortedRun?.status, "blocked");
  assert.equal(abortedRun?.endedOn, undefined);
});

/**
 * A second path reaches the same outcome and needs the same guarantee: a
 * request retired as `expired` by something else while this wait is still
 * polling. Returning it instead of failing would let the caller read "deny" and
 * carry on — the bug this whole change is about, one layer down (#1765).
 */
test("a request expired underneath a live wait ends the wait as a failure, not as a refusal", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-permission-expired-underneath-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "test-token",
    baseUrl: "https://models.example.test/v1",
    model: "test-model",
    name: "Test model",
  });
  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Permission expired underneath");
  const session = await store.createSession(project.id, "Permission expired underneath");
  const run = await store.createSessionRun({
    prompt: "Wait for permission",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.updateSessionRunStatus(session.id, run.id, "running", { startedAt: new Date().toISOString() });
  const pending = await store.requestPermission(session.id, "code", "workspace-code", "Run Python", {
    executionId: run.id,
    waitTimeoutMs: 30_000,
  });
  if (pending.allowed) throw new Error("Expected a pending permission request");
  const events: RunStreamEvent[] = [];
  // Retire it from outside while the wait below is polling. An unlimited wait
  // would never reach its own deadline, so only this other exit can end it —
  // which is exactly the path under test.
  const retiring = (async () => {
    await delay(250);
    await store.expirePendingPermissionRequest(pending.request.id);
  })();
  // The failure, not the record: `PermissionWaitExpiredError` is the class the
  // run loop keys its attribution on, and the request it carries is what the
  // terminal record names.
  const failure = await waitForPermissionDecision(store, pending.request, 0, undefined, {
    emit: (event) => { events.push(event); },
    runId: run.id,
    sessionId: session.id,
  }).then(
    (decided) => { throw new Error(`the wait resolved with ${decided.state} instead of failing`); },
    (error: unknown) => error,
  );
  await retiring;
  assert.ok(failure instanceof PermissionWaitExpiredError, `expected the expired failure, got ${String(failure)}`);
  assert.equal(failure.request.id, pending.request.id);
  assert.equal(failure.request.resource, "workspace-code");
  // No resume was announced: the run is about to fail, and a `running` frame
  // would be withdrawn one frame later.
  assert.equal(events.filter((event) => event.type === "run.status" && event.status === "running").length, 0);
});

test("runtime-status Kernel teardown is authenticated and proxied to the Runner", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `kernel-teardown-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  let runnerRequest: { authorization?: string; body?: unknown; path?: string } = {};
  const runner = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    runnerRequest = {
      authorization: request.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      path: request.url,
    };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      count: 1,
      kernelId: "kernel-one",
      reason: "User cleared the persistent Kernel from Runtime status",
    }));
  });
  await new Promise<void>((resolveListen) => runner.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => runner.close(() => resolveClose())));
  const runnerOrigin = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;
  const server = createApiServer(testConfig(tempRoot, runnerOrigin));
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const result = await jsonRequest<{ count: number; kernelId: string; reason: string }>(
    `${origin}/api/runtime-status/kernels/kernel-one/teardown`,
    { headers: authorization, method: "POST" },
  );
  assert.equal(result.response.status, 200);
  assert.equal(result.body.count, 1);
  assert.deepEqual(runnerRequest, {
    authorization: "Bearer runner-test-token",
    body: { reason: "User cleared the persistent Kernel from Runtime status" },
    path: "/kernels/kernel-one/teardown",
  });
});

test("timeout settings drive live runs, runtime status, and persistent explainable timeout messages", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `timeout-runtime-status-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  const detachedReleasePath = resolve(tempRoot, "release-detached-shell");
  context.after(() => writeFile(detachedReleasePath, "release").catch(() => undefined));
  context.after(() => removeTestRoot(tempRoot));

  const runner = createRunnerServer({
    authToken: "runner-test-token",
    bwrapPath: await writePassthroughBwrap(resolve(tempRoot, "sandbox-stub")),
    dataDir: tempRoot,
    execTimeoutMs: 0,
    host: "127.0.0.1",
    maxOutputBytes: 1_000_000,
    maxWorkspaceBytes: 10_737_418_240,
    npuBrokerEnabled: true,
    port: 0,
  });
  await new Promise<void>((resolveListen) => runner.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => runner.close(() => resolveClose())));
  const runnerOrigin = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;

  let gatewayMode: "silent" | "tool-success-timeout-text" | "tool-exec-timeout" | "tool-timeout" = "silent";
  let completionNotifications = 0;
  const openModelResponses: ServerResponse[] = [];
  const gateway = createHttpServer((request, response) => {
    if (request.url !== "/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const body = JSON.parse(raw) as { messages: Array<{ content?: unknown; role?: string }> };
      const rawLatestUser = body.messages.findLast((message) => message.role === "user"
        && !(typeof message.content === "string" && (message.content.startsWith("<runtime_context_data ")
          || message.content.startsWith("<system-reminder>"))))?.content;
      // JiuwenSwarm (the agent backend) hands the model a user message inside its own envelope
      // (`你收到一条消息：{"source": ..., "content": "..."}`); unwrap it before matching, as the E2E
      // journeys' scripted model does (test/helpers/journeys.ts).
      const latestUser = (() => {
        if (typeof rawLatestUser !== "string") return rawLatestUser;
        const envelope = rawLatestUser.match(/^[^\n{]{0,40}[:：]\s*(\{[\s\S]*\})\s*$/);
        if (!envelope) return rawLatestUser;
        try {
          const parsed = JSON.parse(envelope[1]!) as { content?: unknown };
          return typeof parsed.content === "string" ? parsed.content : rawLatestUser;
        } catch {
          return rawLatestUser;
        }
      })();
      const notification = typeof latestUser === "string" && latestUser.startsWith("[Execution notifications]");
      if (gatewayMode === "silent" && !notification) {
        // The API's configured idle timer aborts this deliberately silent stream.
        openModelResponses.push(response);
        return;
      }
      const lastRole = body.messages.at(-1)?.role;
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (frame: unknown) => response.write(`data: ${JSON.stringify(frame)}\n\n`);
      if (notification) {
        completionNotifications++;
        send({ choices: [{ delta: { content: "Completion recorded; no command replay." } }] });
      } else if (lastRole === "tool" || body.messages.some((message) => message.role === "tool")) {
        send({ choices: [{ delta: { content: gatewayMode === "tool-timeout"
          ? "The requested operation did not complete."
          : "The successful tool output was summarized." } }] });
      } else {
        // Foreground timeout ends only the wait. The detached Shell must finish
        // normally and retain its result, rather than produce runner_exec.
        // `tool-exec-timeout` is the complement: the lifetime bound of the same
        // managed execution is short, so the command must be killed and report
        // the Runner execution timeout instead of running to completion.
        const code = gatewayMode === "tool-timeout"
          ? `from pathlib import Path\nimport time\nrelease = Path(${JSON.stringify(detachedReleasePath)})\ndeadline = time.monotonic() + 60\nwhile not release.exists():\n    if time.monotonic() >= deadline:\n        raise RuntimeError('Detached Shell fixture gate was not released')\n    time.sleep(0.01)`
          : gatewayMode === "tool-exec-timeout"
          ? "import time\ntime.sleep(20)\nprint('the Execution timeout did not bound this run')"
          : "print('A paper title says: Python execution timed out after 25 ms')";
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call-${gatewayMode}`, type: "function", function: { name: "run_shell", arguments: JSON.stringify({ command: pythonCommand(code), wait_ms: gatewayMode === "tool-timeout" ? 25 : 10000 }) } }] } }] });
      }
      send({ choices: [{ delta: {}, finish_reason: !notification && lastRole !== "tool" && !body.messages.some(message => message.role === "tool") ? "tool_calls" : "stop" }] });
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise<void>((resolveListen) => gateway.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    for (const open of openModelResponses) open.destroy();
    gateway.close(() => resolveClose());
    gateway.closeAllConnections();
  }));
  const modelOrigin = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

  const server = createApiServer({
    ...testConfig(tempRoot, runnerOrigin),
    gatewayIdleTimeoutMs: 25,
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const defaults = await jsonRequest<SystemTimeoutSettings>(`${origin}/api/timeout-settings`, { headers: authorization });
  assert.deepEqual(defaults.body, {
    gatewayIdleTimeoutMs: 25,
    gatewayTurnTimeoutMs: 0,
    kernelIdleTimeoutMs: 0,
    permissionWaitTimeoutMs: 0,
    runnerExecTimeoutMs: 0,
  });
  const configured = await jsonRequest<SystemTimeoutSettings>(`${origin}/api/timeout-settings`, {
    body: JSON.stringify({ ...defaults.body, gatewayIdleTimeoutMs: 40 }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(configured.body.gatewayIdleTimeoutMs, 40);
  const invalidTimeouts = await fetch(`${origin}/api/timeout-settings`, {
    body: JSON.stringify({
      ...configured.body,
      gatewayIdleTimeoutMs: 240_000,
      gatewayTurnTimeoutMs: 120_000,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(invalidTimeouts.status, 400);
  assert.match(
    (await invalidTimeouts.json() as { error: string }).error,
    /gatewayTurnTimeoutMs must be greater than or equal to gatewayIdleTimeoutMs when both timeouts are finite/,
  );
  assert.deepEqual(
    (await jsonRequest<SystemTimeoutSettings>(`${origin}/api/timeout-settings`, { headers: authorization })).body,
    configured.body,
  );

  const model = await createTestModel(origin, {
    baseUrl: modelOrigin,
    model: "scripted-loop-model",
    name: "Scripted loop model",
  });
  await jsonRequest(`${origin}/api/settings`, {
    body: JSON.stringify({ modelId: model.id, semanticReviewEnabled: false }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Timeout project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ title: "Timeout session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Wait for the silent Gateway." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const live = await jsonRequest<RuntimeStatus>(`${origin}/api/runtime-status`, { headers: authorization });
  assert.equal(live.body.sessions[0]?.sessionId, session.body.id);
  assert.equal(live.body.runner.status, "ok");

  const stream = await run.text();
  assert.match(stream, /no gateway progress for 40 ms/);
  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  const notice = detail.body.messages.at(-1);
  assert.equal(notice?.kind, "timeout_notice");
  assert.equal(notice?.timeout?.kind, "gateway_idle");
  assert.equal(notice?.timeout?.timeoutMs, 40);
  assert.match(notice?.content ?? "", /Agent idle timeout was reached after 40 milliseconds/);

  const completed = await jsonRequest<RuntimeStatus>(`${origin}/api/runtime-status`, { headers: authorization });
  assert.deepEqual(completed.body.sessions, []);

  gatewayMode = "tool-success-timeout-text";
  // Real tool execution follows; keep the idle window generous so only the
  // Runner exec timeout (next phase) is under test.
  await jsonRequest<SystemTimeoutSettings>(`${origin}/api/timeout-settings`, {
    body: JSON.stringify({ ...configured.body, gatewayIdleTimeoutMs: 30_000 }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  const successfulToolSession = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", title: "Successful tool session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const successfulToolRun = await fetch(`${origin}/api/sessions/${successfulToolSession.body.id}/messages`, {
    body: JSON.stringify({ content: "Summarize text containing timeout-like words." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  await successfulToolRun.text();
  const successfulToolDetail = await jsonRequest<SessionDetail>(
    `${origin}/api/sessions/${successfulToolSession.body.id}`,
    { headers: authorization },
  );
  assert.equal(
    successfulToolDetail.body.messages.some((message) => message.kind === "timeout_notice"),
    false,
  );

  gatewayMode = "tool-timeout";
  // The Execution timeout is the lifetime bound of a managed Shell, so it must
  // not be shorter than the detached command this phase expects to finish.
  // The foreground `wait_ms` below is what expires here; the Execution timeout
  // is only a generous upper bound on the detached run's lifetime.
  await jsonRequest<SystemTimeoutSettings>(`${origin}/api/timeout-settings`, {
    body: JSON.stringify({ ...configured.body, gatewayIdleTimeoutMs: 30_000, runnerExecTimeoutMs: 30_000 }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  const toolTimeoutSession = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", title: "Runner timeout session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const toolTimeoutRun = await fetch(`${origin}/api/sessions/${toolTimeoutSession.body.id}/messages`, {
    body: JSON.stringify({ content: "Run a deliberately slow Python operation." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  await toolTimeoutRun.text();
  const toolTimeoutDetail = await jsonRequest<SessionDetail>(
    `${origin}/api/sessions/${toolTimeoutSession.body.id}`,
    { headers: authorization },
  );
  const runnerNotice = toolTimeoutDetail.body.messages.find((message) => message.kind === "timeout_notice");
  assert.equal(runnerNotice, undefined);
  const activityUrl = `${origin}/api/sessions/${toolTimeoutSession.body.id}/agent-activity`;
  type Activity = { executions: Array<{ id: string; state: string }> };
  const started = await jsonRequest<Activity>(activityUrl, { headers: authorization });
  assert.equal(started.body.executions.length, 1);
  const executionId = started.body.executions[0]!.id;
  assert.ok(["queued", "running"].includes(started.body.executions[0]!.state));
  await writeFile(detachedReleasePath, "release");
  const activity = await waitUntil(
    () => jsonRequest<Activity>(activityUrl, { headers: authorization }),
    ({ body }) => body.executions.length !== 1 || !["queued", "running"].includes(body.executions[0]!.state),
    { description: "the released detached Shell finishing", describe: ({ body }) => JSON.stringify(body.executions) },
  );
  assert.equal(activity.body.executions.length, 1);
  assert.equal(activity.body.executions[0]?.id, executionId);
  assert.equal(activity.body.executions[0]?.state, "completed");
  const completedExecutions = await jsonRequest<ExecutionRun[]>(
    `${origin}/api/sessions/${toolTimeoutSession.body.id}/execution-runs`, { headers: authorization },
  );
  assert.equal(completedExecutions.body.length, 1);
  assert.equal(completedExecutions.body[0]?.exitCode, 0);
  assert.equal(completedExecutions.body[0]?.status, "succeeded");

  // Only the Shell whose foreground wait ran out wakes the model: the first
  // Shell finished inside its wait, so its result was delivered in that turn
  // and its notice was marked read. Drain the one bounded notification turn
  // before switching the shared fixture to a silent user request; otherwise
  // the cancellation assertion observes unrelated work.
  const settled = await waitUntil(
    () => jsonRequest<RuntimeStatus>(`${origin}/api/runtime-status`, { headers: authorization }),
    ({ body }) => completionNotifications === 1 && body.sessions.length === 0,
    {
      description: "the one completion notification turn draining",
      describe: ({ body }) => `${completionNotifications} completion notification(s), live sessions ${JSON.stringify(body.sessions)}`,
    },
  );
  assert.equal(completionNotifications, 1);
  assert.deepEqual(settled.body.sessions, []);
  const successfulToolRuns = await jsonRequest<Array<{ automaticWake?: boolean }>>(
    `${origin}/api/sessions/${successfulToolSession.body.id}/runs`, { headers: authorization },
  );
  assert.equal(successfulToolRuns.body.some((candidate) => candidate.automaticWake), false,
    "a result read during the foreground wait must not wake its Session again");

  // Settings > Timeouts > Execution timeout (runnerExecTimeoutMs) is relayed to
  // the Runner as the managed execution's executionTimeoutMs. A `sleep 20`
  // submitted under a 500 ms setting must be terminated (Issue #1303), and the
  // failure must surface as a persisted, explainable runner_exec timeout.
  gatewayMode = "tool-exec-timeout";
  await jsonRequest<SystemTimeoutSettings>(`${origin}/api/timeout-settings`, {
    body: JSON.stringify({ ...configured.body, gatewayIdleTimeoutMs: 30_000, runnerExecTimeoutMs: 500 }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  const execTimeoutSession = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", title: "Execution timeout session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const execTimeoutRun = await fetch(`${origin}/api/sessions/${execTimeoutSession.body.id}/messages`, {
    body: JSON.stringify({ content: "Run a command that outlives the Execution timeout." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  await execTimeoutRun.text();
  const execTimeoutDetail = await jsonRequest<SessionDetail>(
    `${origin}/api/sessions/${execTimeoutSession.body.id}`,
    { headers: authorization },
  );
  const execTimeoutNotice = execTimeoutDetail.body.messages.find((message) => message.kind === "timeout_notice");
  assert.equal(execTimeoutNotice?.timeout?.kind, "runner_exec");
  assert.equal(execTimeoutNotice?.timeout?.timeoutMs, 500);
  assert.match(execTimeoutNotice?.content ?? "", /Shell execution timed out after 500 ms/);
  const execTimeoutRuns = await jsonRequest<ExecutionRun[]>(
    `${origin}/api/sessions/${execTimeoutSession.body.id}/execution-runs`, { headers: authorization },
  );
  // The ledger may hold an `unconfirmed` placeholder before the settled row for
  // the same Execution ID; readers resolve the latest settled row.
  const settledExecTimeoutRuns = execTimeoutRuns.body.filter((run) => run.status !== "unconfirmed");
  assert.equal(settledExecTimeoutRuns.length, 1);
  assert.equal(settledExecTimeoutRuns[0]?.status, "failed",
    "the setting is the managed execution's lifetime bound, not just its foreground wait");
  assert.notEqual(settledExecTimeoutRuns[0]?.exitCode, 0,
    "a command killed at the Execution timeout never reports a successful exit");

  gatewayMode = "silent";
  await jsonRequest<SystemTimeoutSettings>(`${origin}/api/timeout-settings`, {
    body: JSON.stringify({ ...configured.body, gatewayIdleTimeoutMs: 2_000 }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  const cancelledSession = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ title: "Cancelled session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const cancelledRun = await fetch(`${origin}/api/sessions/${cancelledSession.body.id}/messages`, {
    body: JSON.stringify({ content: "Wait until the user stops this run." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(cancelledRun.status, 200);
  // Stop cancels the active run only (#2622): wait for the submitted run to be
  // running before stopping it, instead of racing its start and having the
  // Stop find an idle queue.
  await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${cancelledSession.body.id}/runs`, { headers: authorization }),
    ({ body }) => body.some((run) => run.status === "running"),
    { description: "the submitted run to start", describe: ({ body }) => JSON.stringify(body.map((run) => run.status)) },
  );
  const cancellation = await jsonRequest<{ cancelled: true; sessionId: string }>(
    `${origin}/api/sessions/${cancelledSession.body.id}/run/cancel`,
    { headers: authorization, method: "POST" },
  );
  assert.equal(cancellation.response.status, 202);
  assert.deepEqual(cancellation.body, { cancelled: true, sessionId: cancelledSession.body.id });
  assert.match(await cancelledRun.text(), /Run cancelled/);
  const afterCancellation = await jsonRequest<RuntimeStatus>(`${origin}/api/runtime-status`, { headers: authorization });
  assert.deepEqual(afterCancellation.body.sessions, []);
});

test("native MCP literature flow produces an audited cited summary", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `literature-review-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const modelServer = await startLiteratureModel(context);
  // Keep the fixture equal to the server's advertised signature: when the
  // catalog and the server disagree, readiness omits the tool as degraded
  // and the model has nothing to call (#1892).
  const searchSchema = createPublicBiomedSources(["pubmed"])[0]!.manifest.tools.search!.inputSchema;
  const pubmedCatalog = ({
        loadedAt: new Date().toISOString(),
        revision: "pubmed-test-catalog",
        servers: [{
          enabled: true,
          id: "biomed",
          tools: [
            { description: "search", inputSchema: searchSchema, name: "pubmed_search", schemaHash: "search" },
            {
              description: "prepare",
              inputSchema: {
                additionalProperties: false,
                properties: { identifier: { maxLength: 80, minLength: 1, pattern: "^\\d{1,9}$", type: "string" } },
                required: ["identifier"],
                type: "object",
              },
              name: "pubmed_prepare_paper_download",
              schemaHash: "prepare",
            },
          ],
          transport: "stdio",
        }],
      }) as unknown as McpCatalog;
    const citation = {
      identifier: "12524540",
      identifierType: "PMID",
      label: "PMID 12524540",
      markdown: "[PMID:12524540](https://pubmed.ncbi.nlm.nih.gov/12524540/)",
      role: "primary-literature" as const,
      source: "pubmed",
      url: "https://pubmed.ncbi.nlm.nih.gov/12524540/",
    };
    const result: McpToolResult = {
      attribution: "NLM",
      license: "NCBI",
      records: [{
        abstract: "iASPP inhibition caused p53-dependent apoptosis in the tested systems.",
        authors: ["Bergamaschi D"],
        citations: [citation],
        contentScope: "abstract",
        [`cross${"References"}`]: [],
        fullTextRetrieved: false,
        identifier: "12524540",
        identifierType: "PMID",
        primaryCitation: citation,
        source: "pubmed",
        structuredData: { journal: "Nature Genetics" },
        title: "iASPP oncoprotein is a key inhibitor of p53",
        url: citation.url,
        warnings: [],
      }],
      retrievedAt: new Date().toISOString(),
      sourceId: "pubmed",
      toolId: "search",
      untrusted: true,
      warnings: [],
    };
    const pubmedInvocation = ({
      attempts: [{
        attempt: 1,
        durationMs: 1,
        finishedAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        status: "succeeded",
      }],
      content: [{ type: "json", value: result }],
      durationMs: 1,
      isError: false,
      requestId: "pubmed-request",
      serverId: "biomed",
      toolName: "pubmed_search",
    }) as unknown as McpInvokeResponse;
  const mcpTransport: McpTransportClient = {
    catalog: async () => pubmedCatalog,
    invoke: async () => pubmedInvocation,
    reload: async () => pubmedCatalog,
  };
  const { origin } = await startTestApi(context, tempRoot, mcpTransport);
  await awaitBootTestBoot(origin, { connectors: ["pubmed"] });
  const model = await createTestModel(origin, {
    baseUrl: modelServer.baseUrl,
    model: "literature-test-model",
    name: "Literature test model",
  });
  const settings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, {
    body: JSON.stringify({
      enabledConnectorIds: ["pubmed"],
      modelId: model.id,
      semanticReviewEnabled: false,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(settings.response.status, 200);
  // Skills are selected from the Project layer down; Global only carries connectors and the model.
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({
      name: "Literature review",
      settingsOverrides: { enabledSkillIds: ["life-science-evidence-brief"], skillSelectionMode: "selected" },
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ title: "TP53 evidence" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.deepEqual(session.body.enabledConnectorIds, ["pubmed"]);
  // Explicit Project/Session selections remain in the application settings. A shared
  // JiuwenSwarm catalog is not a request-scoped visibility boundary; that limitation is
  // reported through the configuration capability surface.
  assert.deepEqual(session.body.enabledSkillIds, ["life-science-evidence-brief"]);

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Research TP53 apoptosis and summarize the literature with verifiable citations." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  assert.ok(run.body);
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  let stream = "";
  let permissionRequestId: string | undefined;
  while (!permissionRequestId) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`run ended before requesting MCP permission:\n${stream}`);
    stream += decoder.decode(value, { stream: true });
    const permissionFrame = stream
      .split("\n\n")
      .find((frame) => frame.includes('"type":"permission.required"'));
    if (permissionFrame) {
      const payload = permissionFrame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
      permissionRequestId = payload
        ? (JSON.parse(payload) as { request?: { id?: string } }).request?.id
        : undefined;
    }
  }
  const permissionDecision = await jsonRequest(`${origin}/api/permission-requests/${permissionRequestId}/decision`, {
    body: JSON.stringify({ decision: "allow_matching" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(permissionDecision.response.status, 200);
  while (true) {
    const { done, value } = await reader.read();
    stream += decoder.decode(value, { stream: !done });
    if (done) break;
  }
  assert.match(stream, /"type":"permission.required"/);
  // Under JiuwenSwarm, the bridge's own "tool.started" event for this call is best-effort: real
  // concurrent load on the one shared JiuwenSwarm+adapter instance (many packages' agent turns
  // contending for its registration/approval state at once, as CI's ut:host workload does) has been
  // reproduced dropping this specific event even on a run that otherwise completes and answers
  // correctly — see docs/{en,zh}/reference/jiuwenswarm-migration-status.md gap 9, finding 13. The
  // built-in loop has no such loss, so only skip the live-stream check under this executor; the
  // mcp/invocations audit trail right below is the authoritative, non-lossy proof the call happened.
  if (!onJiuwenSwarm) assert.match(stream, /"name":"mcp__pubmed__search"/);
  assert.match(stream, /"status":"completed"/);
  assert.match(stream, /PMID:12524540/);
  assert.doesNotMatch(stream, /"type":"run.failed"/);
  // The mock model's final text (above) is a hardcoded literal, not derived from the tool's actual
  // result — toolResultCount only counts role:"tool" messages, not whether they carried an error. So
  // a failed tool call can still let the run "complete" with the expected PMID text. Check explicitly
  // for a failed tool.completed too, with the stream attached, so a future failure here is diagnosable
  // without another CI round trip.
  assert.doesNotMatch(stream, /"type":"tool\.completed".*"status":"failed"/,
    `a tool call failed even though the run completed; stream:\n${stream}`);

  // Same lag as execution-runs elsewhere in this file: under JiuwenSwarm the invocation record can
  // land a beat after the stream's own run.completed, especially under CI's concurrent workspace-packages
  // load (gap 9, finding 13) — poll instead of assuming it is already there the instant the stream closes.
  let invocations: { body: McpInvocation[] } = { body: [] };
  for (let attempt = 0; attempt < 200 && invocations.body.length < 1; attempt += 1) {
    if (attempt > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    invocations = await jsonRequest<McpInvocation[]>(
      `${origin}/api/sessions/${session.body.id}/mcp/invocations`,
      { headers: authorization },
    );
  }
  assert.equal(invocations.body.length, 1, `expected one recorded MCP invocation; stream:\n${stream}`);
  assert.equal(invocations.body[0]?.status, "succeeded");
  assert.ok(invocations.body[0]?.normalizedResult);
  const normalized = await jsonRequest<McpToolResult>(
    `${origin}/api/cas/${invocations.body[0]!.normalizedResult!.hash}`,
    { headers: authorization },
  );
  assert.equal(normalized.body.records[0]?.contentScope, "abstract");
  assert.equal(normalized.body.records[0]?.fullTextRetrieved, false);
  assert.equal(normalized.body.records[0]?.primaryCitation.markdown, "[PMID:12524540](https://pubmed.ncbi.nlm.nih.gov/12524540/)");

  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  const summary = detail.body.messages.findLast((message) => message.role === "assistant")?.content ?? "";
  assert.match(summary, /abstract only; no article full text was retrieved/i);
  assert.match(summary, /\[PMID:12524540\]\(https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/12524540\/\)/);
  const manifests = await jsonRequest<PromptManifest[]>(
    `${origin}/api/sessions/${session.body.id}/prompt-manifests`,
    { headers: authorization },
  );
  // Not necessarily requests[0]: with the JiuwenSwarm backend, importing this run's skills for the first
  // time on a fresh instance can trigger its own one-off, unrelated model call (building a skill
  // directory tree from every installed Skill's name/description) against the same mock model server,
  // landing ahead of this run's own first request. Find the request that is actually this run's own turn.
  const ownRequest = modelServer.requests.find((request) =>
    request.messages?.some((message) => message.role === "user" && message.content?.includes("Research TP53 apoptosis")));
  const systemPrompt = ownRequest?.messages?.find((message) => message.role === "system")?.content ?? "";
  if (onJiuwenSwarm) {
    // Every installed Skill is in the manifest (see above), and it is JiuwenSwarm's own skill_tool that would
    // load one, not our <skill_system> catalog: the catalog is left out entirely once every configured Skill
    // has been imported into JiuwenSwarm (see jiuwenswarm-agent.ts's installSkills).
    assert.ok(manifests.body[0]?.skillRefs.some((ref) => ref.id === "life-science-evidence-brief"));
    assert.doesNotMatch(systemPrompt, /<skill_system>/);
  } else {
    assert.equal(manifests.body[0]?.skillRefs[0]?.id, "life-science-evidence-brief");
    assert.match(systemPrompt, /<skill_system>/);
    assert.match(systemPrompt, /<name>life-science-evidence-brief<\/name>/);
    assert.doesNotMatch(systemPrompt, /# Life-science Evidence Brief/);
  }
  assert.match(systemPrompt, /never invent a paper or identifier/i);
});

test("workbench search and Composer references use authenticated authoritative identities", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `workbench-search-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const modelServer = await startTextModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({
      name: "Proteomics",
      settingsOverrides: {
        enabledSkillIds: ["life-science-evidence-brief"],
        skillSelectionMode: "selected",
      },
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Differential analysis" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const upload = await fetch(`${origin}/api/sessions/${session.body.id}/files`, {
    // The body carries a word the name does not, so the request below can only
    // be answered by the content pass the route wires up (F4).
    body: JSON.stringify({ content: "# Result\nmembrane pressure rose 8%\n", path: "reports/result.md" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(upload.status, 201);

  assert.equal((await fetch(`${origin}/api/search?q=result`)).status, 401);
  const search = await jsonRequest<WorkbenchSearchResponse>(`${origin}/api/search?q=result&limit=1&offset=0`, { headers: authorization });
  assert.deepEqual(search.body.results.map((result) => result.kind), ["artifact"]);
  assert.equal(search.body.results[0]?.path, "reports/result.md");
  assert.match(search.body.results[0]?.id ?? "", /^artifact:/);
  assert.equal(search.body.results[0]?.sessionId, session.body.id);
  assert.deepEqual(
    { hasMore: search.body.hasMore, limit: search.body.limit, offset: search.body.offset, total: search.body.total },
    { hasMore: false, limit: 1, offset: 0, total: 1 },
  );

  // A word from the file's body, absent from every name: this is the route-level
  // proof that `cas: provenanceRecorder.cas` is wired. Deleting that line leaves
  // every assertion above green and this one red, which is what the inline
  // review asked for (F4).
  const content = await jsonRequest<WorkbenchSearchResponse>(`${origin}/api/search?q=membrane`, {
    headers: authorization,
  });
  assert.deepEqual(content.body.results.map((result) => result.kind), ["artifact"]);
  assert.equal(content.body.results[0]?.path, "reports/result.md");
  assert.equal(content.body.results[0]?.snippet, "membrane pressure rose 8%", "the body's line rides along");
  assert.equal(content.body.total, 1);

  const catalog = await jsonRequest<ScientificArtifact[]>(
    `${origin}/api/projects/${project.body.id}/artifacts`,
    { headers: authorization },
  );
  const uploadedArtifact = catalog.body[0]!;
  assert.equal(uploadedArtifact.origin, "user_upload");

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({
      content: "Compare @[reports/result.md] #[Differential analysis] /life-science-evidence-brief",
      references: [
        { id: uploadedArtifact.id, kind: "artifact", label: "untrusted", path: "reports/result.md" },
        { id: session.body.id, kind: "session", label: "untrusted" },
        { id: "life-science-evidence-brief", kind: "skill", label: "untrusted" },
      ],
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  const runs = await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization });
  assert.equal(runs.body.length, 1);
  assert.deepEqual(rootSseGolden(stream), [
    "run.started",
    "agent.phase",
    "assistant.response.started",
    "assistant.delta",
    "assistant.response.settled",
    "run.completed",
  ]);

  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  const userMessage = detail.body.messages.findLast((message) => message.role === "user");
  assert.deepEqual(userMessage?.references?.map((reference) => [reference.kind, reference.label]), [
    ["artifact", "reports/result.md"],
    ["session", "Differential analysis"],
    ["skill", "life-science-evidence-brief"],
  ]);

  const invalid = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({
      content: "Use missing context",
      references: [{ id: "missing", kind: "artifact", label: "missing", path: "missing.csv" }],
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(invalid.status, 400);
  assert.match(await invalid.text(), /Referenced Project artifact is unavailable/);
});

test("an uploaded attachment reaches the first model request at its stored path", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `turn-attachment-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const modelInputs: string[] = [];
  const modelServer = await startTextModel(context, false, {
    observeMessages: (messages) => modelInputs.push(messages.filter((message) => message.role === "user")
      .map(({ content }) => Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : content ?? "")
      .join("\n")),
    requests: [],
    responseText: "The attachment is available.",
  });
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const headers = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Attachment check" }), headers, method: "POST",
  });
  const createSession = (title: string) => jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title }), headers, method: "POST",
  });
  const { body: session } = await createSession("With attachment");
  const { body: sibling } = await createSession("Without attachment");
  const sessionUrl = `${origin}/api/sessions/${session.id}`;
  const upload = (content: string) => {
    const body = new FormData();
    body.append("files", new Blob([content], { type: "text/plain" }), "notes.txt");
    return jsonRequest<WorkspaceUploadResult>(`${sessionUrl}/workspace/upload?conflict=rename`, {
      body, headers: authorization, method: "POST",
    });
  };
  assert.equal((await upload("Older file")).response.status, 201);
  const { body: uploaded, response: uploadResponse } = await upload("Content of this attachment");
  assert.equal(uploadResponse.status, 201);
  const attachment = uploaded.uploaded[0]!;
  assert.equal(attachment.status, "renamed");
  assert.equal(attachment.path, "notes-1.txt");
  const text = "这个呢？";
  const send = (target: string) => fetch(`${origin}/api/sessions/${target}/messages`, {
    body: JSON.stringify({
      content: text,
      references: [{ id: attachment.path, kind: "workspace_file", label: attachment.originalName }],
    }), headers, method: "POST",
  });
  const rejected = await send(sibling.id);
  assert.equal(rejected.status, 400);
  assert.match(await rejected.text(), /Attached file is unavailable in this Session/);
  const response = await send(session.id);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /The attachment is available/);
  const firstUserInput = modelInputs[0] ?? "";
  assert.ok(firstUserInput.includes(text), "the first task request carries the user's question");
  // JiuwenSwarm can wrap the user turn in a serialized envelope. Ignore the
  // escaping around this fixture's filename while checking the same path.
  const attachmentPrompt = firstUserInput.replace(/\\+"/g, '"');
  assert.ok(attachmentPrompt.includes(`Uploaded workspace file: ${JSON.stringify(attachment.path)}`),
    "the first task request carries the authoritative attachment path");
  assert.match(firstUserInput, /pass this exact path to read_file/);
  assert.ok(!firstUserInput.includes("Content of this attachment"));
  const { body: detail } = await jsonRequest<SessionDetail>(sessionUrl, { headers: authorization });
  const message = detail.messages.find((entry) => entry.role === "user");
  assert.equal(message?.content, text);
  assert.equal(message?.references?.[0]?.path, attachment.path);
});

test("GJ-02 reconnects a dropped Run event stream from the last durable event", { id: "gj02-run-sse-resume", tags: ["swarm:required"] }, async (context) => {
  const root = resolve(process.cwd(), ".tmp", `run-sse-resume-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const provider = await startTextModel(context, true);
  const model = await createTestModel(origin, { baseUrl: provider.baseUrl });
  const headers = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    headers, method: "POST", body: JSON.stringify({ name: "Run replay" }),
  });
  assert.equal(project.response.status, 201);
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    headers, method: "POST", body: JSON.stringify({ modelId: model.id, title: "Run replay" }),
  });
  assert.equal(session.response.status, 201);
  const runsUrl = `${origin}/api/sessions/${session.body.id}/runs`;
  const run = await jsonRequest<SessionRun>(runsUrl, {
    headers, method: "POST", body: JSON.stringify({ content: "Keep executing across a disconnected client." }),
  });
  assert.equal(run.response.status, 201);
  const eventsUrl = `${runsUrl}/${run.body.id}/events`;
  const firstConnection = new AbortController();
  const signal = AbortSignal.timeout(30_000);
  const eventHeaders = { ...authorization, accept: "text/event-stream" };
  const eventIds = (stream: string) => [...stream.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
  let prefix: number[] = [];
  try {
    const response = await fetch(eventsUrl, {
      headers: eventHeaders, signal: AbortSignal.any([signal, firstConnection.signal]),
    });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (prefix.length === 0) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, "the stream should deliver durable events before completion");
      text += chunk.value;
      prefix = eventIds(text.slice(0, Math.max(0, text.lastIndexOf("\n\n") + 2)));
    }
  } finally {
    firstConnection.abort();
    provider.release();
  }
  const resumed = await fetch(eventsUrl, {
    headers: { ...eventHeaders, "last-event-id": String(prefix.at(-1)) }, signal,
  });
  assert.equal(resumed.status, 200);
  const tail = await resumed.text();
  const stored = await listRunEvents(origin, session.body.id, run.body.id);
  assert.deepEqual([...prefix, ...eventIds(tail)], stored.map((record) => record.sequence));
  assert.equal(new Set(stored.map((record) => record.sequence)).size, stored.length);
  assert.equal(parseSseEvents(tail).filter((event) => event.type === "run.status" && event.status === "completed").length, 1);
  const reloaded = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  assert.equal(reloaded.body.messages.filter((message) => message.role === "assistant" && message.content === "Snapshot response").length, 1);
  const listing = await jsonRequest<SessionRun[]>(runsUrl, { headers: authorization });
  assert.deepEqual(listing.body.map(({ id, status }) => ({ id, status })), [{ id: run.body.id, status: "completed" }]);
});

test("running sessions accept queued runs and start them after the active run completes", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `queued-runs-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const modelServer = await startTextModel(context, true);
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Queue project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Queue session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const first = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Hold the first response." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(first.response.status, 201);
  await waitForRunStatus(origin, session.body.id, first.body.id, "running");

  const second = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Queue the second response." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(second.response.status, 201);
  assert.equal(second.body.status, "queued");
  assert.ok(first.body.queueOrder < second.body.queueOrder);

  let duringFirst: SessionDetail | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const current = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
    if (current.body.messages.some((message) => message.content === "Hold the first response.")) {
      duringFirst = current.body;
      break;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  assert.deepEqual(duringFirst?.messages.map((message) => message.content), ["Hold the first response."]);

  modelServer.release();
  // Both runs execute through the real adapter; its startup also counts toward
  // the first run's completion budget, not only the queued run's budget.
  await waitForRunStatus(origin, session.body.id, first.body.id, "completed", onJiuwenSwarm ? 600 : 100);
  await waitForRunStatus(origin, session.body.id, second.body.id, "completed", onJiuwenSwarm ? 600 : 100);
  assert.deepEqual((await listRunEvents(origin, session.body.id, second.body.id)).map((event) => event.event.type).slice(0, 3), [
    "run.queued",
    "run.status",
    "run.started",
  ]);
  // The post-persist snapshot frame rides after `run.started` and is the one
  // event that names the persisted user message (`userMessageId`) — the
  // desktop's leading row folds exactly on it, so the server side of the
  // contract needs its own assertion here, not only the reducer's synthetic
  // events. The frame exists only for runs the queue hand-off leads (the
  // first run's wire, a fresh send, starts on `run.started` directly).
  const secondEvents = (await listRunEvents(origin, session.body.id, second.body.id)).map((event) => event.event);
  const startedAt = secondEvents.findIndex((event) => event.type === "run.started");
  const namedFrames = secondEvents.filter(
    (event): event is Extract<RunStreamEvent, { type: "run.status" }> => event.type === "run.status",
  );
  const namedFrame = namedFrames.find((event) => event.run?.userMessageId !== undefined);
  assert.ok(startedAt >= 0, "the queued run started");
  assert.ok(
    namedFrame !== undefined && secondEvents.indexOf(namedFrame) > startedAt,
    "the userMessageId snapshot frame is a run.status after run.started",
  );
  assert.equal(namedFrame?.status, "running");
  const queuedMessage = (await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization }))
    .body.messages.find((message) => message.content === "Queue the second response.");
  assert.ok(queuedMessage !== undefined, "the queued turn's question persisted");
  assert.equal(namedFrame?.run?.userMessageId, queuedMessage.id, "the frame names the persisted question");
});

test("a pressed queued run whose answer has no tool call ends where it was read, and writes its question once", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `pressed-run-message-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  // The first answer is held at the model boundary, which is the state the
  // press exists for: a queued row the reader wants handed over while the
  // answer above it is still going.
  const requests: Array<{ authorization?: string; messages?: Array<{ content?: unknown; role?: string }>; model?: string }> = [];
  const modelServer = await startTextModel(context, true, { responseText: "Held answer", requests });
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Pressed project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Pressed session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const json = { ...authorization, "content-type": "application/json" };

  const running = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Hold the first answer." }),
    headers: json,
    method: "POST",
  });
  assert.equal(running.response.status, 201);
  await waitForRunStatus(origin, session.body.id, running.body.id, "running");

  const pressed = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Deliver this one now." }),
    headers: json,
    method: "POST",
  });
  assert.equal(pressed.body.status, "queued");
  const delivery = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs/${pressed.body.id}/deliver`, {
    headers: json,
    method: "POST",
  });
  assert.equal(delivery.response.status, 200);
  assert.ok(delivery.body.sendNowRequestedAt, "the press is recorded on the run");

  // The running answer's collector writes the message and names it, and the
  // status stays `queued` — the run has not started, and that status is how the
  // scheduler finds the run it is meant to execute. The press mark is spent.
  const delivered = await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }),
    ({ body }) => body.find((run) => run.id === pressed.body.id)?.userMessageId !== undefined,
    { description: "the pressed run's message to be written and named", describe: ({ body }) => JSON.stringify(body) },
  );
  const handedOver = delivered.body.find((run) => run.id === pressed.body.id)!;
  assert.equal(handedOver.status, "queued", "written is not started: the scheduler still owns the run");
  assert.equal(handedOver.sendNowRequestedAt, undefined, "the press is spent once the message exists");

  modelServer.release();
  await waitForRunStatus(origin, session.body.id, running.body.id, "completed");
  // The answer had no tool call, so its only boundary was turn 0 — which had
  // already gone out when the press was made. The message the collector wrote
  // therefore reached the model through that one request rather than through a
  // second turn, and the run that carried it is over: it never began, so the
  // scheduler has nothing to start and must not answer the sentence again.
  const settled = (await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }))
    .body.find((run) => run.id === pressed.body.id)!;
  assert.equal(settled.status, "cancelled", "a run whose sentence was read has nothing left to do");
  assert.equal(settled.consumedByRunId, running.body.id, "the record names the answer that read it");
  assert.equal(settled.startedAt, undefined, "it never began");

  // The message the collector wrote IS this run's question, and it is the only
  // copy: a second write would put the same sentence in the transcript twice
  // and hand the model its prompt again.
  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  const asked = detail.body.messages.filter((message) => message.role === "user" && message.content === "Deliver this one now.");
  assert.equal(asked.length, 1, "one press, one question in the transcript");
  assert.equal(asked[0]?.id, handedOver.userMessageId, "the one question is the message the delivery named");

  // The transcript above is not the whole of it: the question was written
  // before this run ended, so it is in the history the answer reads as well as
  // being its own prompt. Left there twice, the model is handed the same
  // sentence twice in one request and answers it as though it were asked twice.
  assert.equal(requests.length, 1, "one answer, and no second run to answer the sentence again");
  const handedToModel = requests.map((request) =>
    (request.messages ?? []).filter((message) => message.role === "user" && message.content === "Deliver this one now.").length);
  assert.deepEqual(handedToModel, [1], "the pressed question reaches the model once, in the answer that read it");
});

test("a pressed run is answered by the turn that read it, ends there, and closes its own wire", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `pressed-run-boundary-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  // The case needs a boundary inside the answer, which a one-request answer
  // does not have: the first turn is held, the press is made while it is held,
  // and the tool call that follows it is what opens the second turn.
  const modelServer = await startToolThenAnswerModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Pressed boundary project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Pressed boundary session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const json = { ...authorization, "content-type": "application/json" };

  const running = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Hold the first answer." }),
    headers: json,
    method: "POST",
  });
  assert.equal(running.response.status, 201);
  await waitForRunStatus(origin, session.body.id, running.body.id, "running");
  // The first request is open and unanswered: the answer above the press is
  // demonstrably still going when the press is made.
  await modelServer.requested;

  // The queue branch sends through `/messages`, whose response is the wire the
  // server holds open until the run reaches a terminal state. Not awaited: a
  // run that never reaches one would leave this request open for as long as
  // the process lives, which is the failure this case exists to catch.
  const pressedWire = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Deliver this one now." }),
    headers: json,
    method: "POST",
  });
  assert.equal(pressedWire.status, 200);
  assert.ok(pressedWire.body, "the queued submit streams");
  const pressedStream = pressedWire.text();

  const queued = await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }),
    ({ body }) => body.some((run) => run.prompt === "Deliver this one now."),
    { description: "the pressed run to be queued", describe: ({ body }) => JSON.stringify(body) },
  );
  const pressed = queued.body.find((run) => run.prompt === "Deliver this one now.")!;
  assert.equal(pressed.status, "queued");

  const delivery = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs/${pressed.id}/deliver`, {
    headers: json,
    method: "POST",
  });
  assert.equal(delivery.response.status, 200);
  assert.ok(delivery.body.sendNowRequestedAt, "the press is recorded on the run");

  // The running answer's collector writes the message before the boundary
  // arrives; that write is what the boundary then hands over.
  await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }),
    ({ body }) => body.find((run) => run.id === pressed.id)?.userMessageId !== undefined,
    { description: "the pressed run's message to be written and named", describe: ({ body }) => JSON.stringify(body) },
  );

  modelServer.release();
  await waitForRunStatus(origin, session.body.id, running.body.id, "completed");

  // The wire the queued submit holds open ends on the pressed run's terminal
  // frame. Reading it under a deadline names the failure instead of hanging.
  const ended = await Promise.race([
    pressedStream.then((text) => ({ text, ended: true })),
    delay(30_000).then(() => ({ text: "", ended: false })),
  ]);
  assert.ok(ended.ended, "the queued submit's wire closed on the pressed run's terminal frame");
  const wireEvents = parseSseEvents(ended.text);
  assert.ok(
    wireEvents.some((event) => event.type === "run.status" && event.status === "cancelled"),
    `the wire carries the terminal frame — ${sseDiagnostics(wireEvents)}`,
  );
  assert.ok(
    !wireEvents.some((event) => event.type === "run.started"),
    `the pressed run never started — ${sseDiagnostics(wireEvents)}`,
  );

  // The run ends where its sentence was read: it never began, so there is no
  // execution for the scheduler to leave alone and nothing for it to start.
  const settled = (await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }))
    .body.find((run) => run.id === pressed.id)!;
  assert.equal(settled.status, "cancelled", "a run whose sentence was read has nothing left to do");
  assert.equal(settled.consumedByRunId, running.body.id, "the record names the answer that read it");
  assert.equal(settled.startedAt, undefined, "it never began");
  assert.ok(settled.finishedAt, "and it is over");
  assert.ok(settled.userMessageId, "its question is the message the delivery named");

  // What the model was handed, which the transcript cannot show: the sentence
  // arrives once, in the request made after the boundary, behind the tool
  // result the first turn produced.
  assert.equal(modelServer.requests.length, 2, "one request per turn, and no second run");
  const handed = modelServer.requests.map((messages) =>
    messages.filter((message) => message.role === "user" && message.content === "Deliver this one now.").length);
  assert.deepEqual(handed, [0, 1], "the pressed question reaches the model once, in the turn that read it");
  const second = modelServer.requests[1]!;
  const toolAt = second.findIndex((message) => message.role === "tool");
  const pressedAt = second.findIndex((message) => message.role === "user" && message.content === "Deliver this one now.");
  assert.ok(toolAt >= 0 && pressedAt > toolAt, "it joins the conversation behind the tool result, not before it");

  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  const asked = detail.body.messages.filter((message) => message.role === "user" && message.content === "Deliver this one now.");
  assert.equal(asked.length, 1, "one press, one question in the transcript");
  assert.equal(asked[0]?.id, settled.userMessageId, "the one question is the message the delivery named");

  // The next turn is where a duplicate would show: the sentence is a row of the
  // transcript, and the answer that read it carries a `modelContext` that also
  // held it. Replaying both would hand the model one instruction twice.
  const followUp = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "And now the next question." }),
    headers: json,
    method: "POST",
  });
  assert.equal(followUp.response.status, 201);
  await waitForRunStatus(origin, session.body.id, followUp.body.id, "completed");
  const third = modelServer.requests.at(-1)!;
  assert.equal(
    third.filter((message) => message.role === "user" && message.content === "Deliver this one now.").length,
    1,
    "the delivered sentence reaches the next turn's model exactly once",
  );
  // Once is not enough: the sentence also has to sit where the conversation
  // really had it. Its stored row was written the moment it was handed over,
  // which is above the answer that read it — replaying the row would tell this
  // turn the sentence came before the tool result, when the model in fact read
  // it behind that result. Only the context carries the true position.
  const thirdToolAt = third.findIndex((message) => message.role === "tool");
  const thirdPressedAt = third.findIndex((message) => message.role === "user" && message.content === "Deliver this one now.");
  assert.ok(thirdToolAt >= 0, "the tool result the first answer produced is replayed");
  assert.ok(
    thirdPressedAt > thirdToolAt,
    `the delivered sentence follows that tool result on the next turn too — tool at ${thirdToolAt}, sentence at ${thirdPressedAt}`,
  );
});

test("a pressed run that carries a composer reference reaches the turn that reads it with that reference, once", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `pressed-run-reference-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  // A queued message can carry what the reader attached in the composer. The
  // stored row is projected with those references, so the turn that reads the
  // message has to be handed the same projection: the bare prompt would leave
  // the running answer without the context the reader pointed it at, and would
  // make the stored row read as a sentence no context holds — replaying it in
  // front of the tool work on the next turn.
  const modelServer = await startToolThenAnswerModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Pressed reference project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Pressed reference session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const cited = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Cited session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const json = { ...authorization, "content-type": "application/json" };

  const running = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Hold the first answer." }),
    headers: json,
    method: "POST",
  });
  assert.equal(running.response.status, 201);
  await waitForRunStatus(origin, session.body.id, running.body.id, "running");
  await modelServer.requested;

  const pressed = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({
      content: "Deliver this one now.",
      references: [{ id: cited.body.id, kind: "session", label: "Cited session" }],
    }),
    headers: json,
    method: "POST",
  });
  assert.equal(pressed.body.status, "queued");
  const delivery = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs/${pressed.body.id}/deliver`, {
    headers: json,
    method: "POST",
  });
  assert.equal(delivery.response.status, 200);

  await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }),
    ({ body }) => body.find((run) => run.id === pressed.body.id)?.userMessageId !== undefined,
    { description: "the pressed run's message to be written and named", describe: ({ body }) => JSON.stringify(body) },
  );

  modelServer.release();
  await waitForRunStatus(origin, session.body.id, running.body.id, "completed");

  // The turn that read the message was told what the reader attached.
  assert.equal(modelServer.requests.length, 2, "one request per turn, and no second run");
  const reading = modelServer.requests[1]!;
  const readSentence = reading.filter((message) => message.role === "user"
    && typeof message.content === "string" && message.content.includes("Deliver this one now."));
  assert.equal(readSentence.length, 1, "the turn that read it carries the sentence once");
  assert.match(
    String(readSentence[0]!.content),
    /Structured context references:/,
    "and it carries the reference the reader attached, not the bare prompt",
  );
  assert.match(String(readSentence[0]!.content), /Cited session/, "the reference names what was attached");

  // The next turn is where a duplicate would show: the sentence is a row of
  // the transcript, and the answer that read it carries a `modelContext` that
  // also held it. Replaying both would hand the model one instruction twice.
  const followUp = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "And now the next question." }),
    headers: json,
    method: "POST",
  });
  assert.equal(followUp.response.status, 201);
  await waitForRunStatus(origin, session.body.id, followUp.body.id, "completed");
  const third = modelServer.requests.at(-1)!;
  assert.equal(
    third.filter((message) => message.role === "user"
      && typeof message.content === "string" && message.content.includes("Deliver this one now.")).length,
    1,
    "the delivered sentence reaches the next turn's model exactly once",
  );
  const thirdToolAt = third.findIndex((message) => message.role === "tool");
  const thirdPressedAt = third.findIndex((message) => message.role === "user"
    && typeof message.content === "string" && message.content.includes("Deliver this one now."));
  assert.ok(thirdToolAt >= 0, "the tool result the first answer produced is replayed");
  assert.ok(
    thirdPressedAt > thirdToolAt,
    `and the sentence still follows it — tool at ${thirdToolAt}, sentence at ${thirdPressedAt}`,
  );
});

test("a pressed run with a local_path reference registers the read-only mount before the running turn reads it", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `pressed-run-local-context-${Date.now()}-${process.pid}`);
  const contextRoot = resolve(process.cwd(), ".tmp", `pressed-run-local-context-file-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  await mkdir(contextRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  context.after(() => removeTestRoot(contextRoot));
  const contextFile = resolve(contextRoot, "notes.txt");
  await writeFile(contextFile, "local context for the running turn\n");
  // A queued send-now message is consumed by the running turn instead of starting
  // its own run, so it is the delivery path that must extend the Session epoch;
  // without that the running turn reads a local_path reference the sandbox never
  // mounts. Hold the first request open so the message is written and named
  // before the boundary can hand it over.
  const modelServer = await startToolThenAnswerModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Pressed local context project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Pressed local context session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const json = { ...authorization, "content-type": "application/json" };

  const readCurrentEpoch = (): PermissionEpoch | undefined => {
    const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
    try {
      const row = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
      const catalog = JSON.parse(row.json) as {
        permissionEpochs: PermissionEpoch[];
        sessions: Array<{ id: string; permissionEpochId?: string }>;
      };
      const currentSession = catalog.sessions.find((entry) => entry.id === session.body.id);
      return catalog.permissionEpochs.find((epoch) => epoch.id === currentSession?.permissionEpochId);
    } finally {
      database.close();
    }
  };

  const running = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Hold the first answer." }),
    headers: json,
    method: "POST",
  });
  assert.equal(running.response.status, 201);
  await waitForRunStatus(origin, session.body.id, running.body.id, "running");
  await modelServer.requested;

  const pressed = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({
      content: "Read the attached file now.",
      references: [{ id: contextFile, kind: "local_path", label: "notes.txt", path: contextFile, pathKind: "file" }],
    }),
    headers: json,
    method: "POST",
  });
  assert.equal(pressed.response.status, 201);
  assert.equal(pressed.body.status, "queued");
  const before = readCurrentEpoch();
  assert.ok(before, "the Session has a current Permission Epoch before delivery");
  assert.deepEqual(before.directoryMounts ?? [], [], "queueing alone does not mount the selected path");

  const delivery = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs/${pressed.body.id}/deliver`, {
    headers: json,
    method: "POST",
  });
  assert.equal(delivery.response.status, 200);
  await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }),
    ({ body }) => body.find((run) => run.id === pressed.body.id)?.userMessageId !== undefined,
    { description: "the pressed run's message to be written and named", describe: ({ body }) => JSON.stringify(body) },
  );
  const mounted = readCurrentEpoch();
  assert.ok(mounted, "the Session still has a current Permission Epoch after delivery");
  assert.notEqual(mounted.id, before.id, "delivery creates a new Permission Epoch carrying the mount");
  assert.deepEqual(
    mounted.directoryMounts,
    [{ kind: "file", path: contextFile }],
    "the pressed local_path is mounted on the Session epoch before the boundary reads the message",
  );

  modelServer.release();
  await waitForRunStatus(origin, session.body.id, running.body.id, "completed");
  const settled = (await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }))
    .body.find((run) => run.id === pressed.body.id)!;
  assert.equal(settled.status, "cancelled", "the pressed run is consumed by the running turn");
  assert.equal(settled.consumedByRunId, running.body.id);
  assert.equal(settled.startedAt, undefined);

  assert.equal(modelServer.requests.length, 2, "one request per turn, and no second run");
  const reading = modelServer.requests[1]!;
  const readSentence = reading.filter((message) => message.role === "user"
    && typeof message.content === "string" && message.content.includes("Read the attached file now."));
  assert.equal(readSentence.length, 1, "the turn that read it carries the sentence once");
  assert.match(String(readSentence[0]!.content), /Structured context references:/);
  assert.ok(String(readSentence[0]!.content).includes(contextFile), "the reading turn sees the attached path");
  assert.deepEqual(readCurrentEpoch()?.directoryMounts, [{ kind: "file", path: contextFile }],
    "the mount stays on the Session epoch after the turn");
});

test("a press made while JiuwenSwarm's own sub-agents share the gateway stays queued and writes no message", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `pressed-run-swarm-subagents-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  // The backend is the one that decides. Swarm's own sub-agents make their
  // model calls through the same gateway as the answer the reader is watching,
  // so this run withholds the queue's pull and will never read a pressed
  // sentence. A collector that wrote one anyway — on the strength of "this
  // backend can carry the pull" rather than of what this run actually wired —
  // would leave the reader's question in the transcript with nothing to answer
  // it, and the scheduler would not start a run it believes was answered.
  const adapterRuns: Array<{ nativeTools?: string[]; prompt?: string }> = [];
  let signalRunRequested: () => void = () => undefined;
  const runRequested = new Promise<void>((resolveRequested) => { signalRunRequested = resolveRequested; });
  let releaseRun: () => void = () => undefined;
  const gate = new Promise<void>((resolveGate) => { releaseRun = resolveGate; });
  const adapter = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    if (request.url === "/agent/skills") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(request.method === "GET" ? { skills: [] } : { skills: {} }));
      return;
    }
    if (request.url !== "/agent/runs") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end("{}");
      return;
    }
    adapterRuns.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { nativeTools?: string[]; prompt?: string });
    // Held open, so the answer above the press is demonstrably still going
    // when the press is made — the state the press exists for.
    signalRunRequested();
    await gate;
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    response.end(`${JSON.stringify({ done: { finalText: "Swarm answered." } })}\n`);
  });
  await new Promise<void>((done) => adapter.listen(0, "127.0.0.1", done));
  const previous = {
    adapter: process.env.SCIENCE_AGENT_ADAPTER_URL,
    executor: process.env.SCIENCE_AGENT_EXECUTOR,
    subagents: process.env.SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS,
  };
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = `http://127.0.0.1:${(adapter.address() as AddressInfo).port}`;
  process.env.SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS = "jiuwenswarm";
  context.after(() => {
    if (previous.executor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previous.executor;
    if (previous.adapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
    else process.env.SCIENCE_AGENT_ADAPTER_URL = previous.adapter;
    if (previous.subagents === undefined) delete process.env.SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS;
    else process.env.SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS = previous.subagents;
  });
  context.after(() => new Promise<void>((done) => {
    releaseRun();
    adapter.close(() => done());
    adapter.closeAllConnections();
  }));
  context.after(() => removeTestRoot(tempRoot));

  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Swarm subagent press project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Swarm subagent press session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const json = { ...authorization, "content-type": "application/json" };

  const running = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Hold the first answer." }),
    headers: json,
    method: "POST",
  });
  assert.equal(running.response.status, 201);
  await waitForRunStatus(origin, session.body.id, running.body.id, "running");
  // The adapter has the run: the agent has already made its wiring decision,
  // so what it answers from here on is this run's own, not a default.
  await runRequested;
  assert.ok(
    adapterRuns[0]?.nativeTools?.includes("subagent_spawn"),
    `this run really is in Swarm's own sub-agent mode — nativeTools ${JSON.stringify(adapterRuns[0]?.nativeTools)}`,
  );

  const pressed = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs`, {
    body: JSON.stringify({ content: "Deliver this one now." }),
    headers: json,
    method: "POST",
  });
  assert.equal(pressed.body.status, "queued");
  const delivery = await jsonRequest<SessionRun>(`${origin}/api/sessions/${session.body.id}/runs/${pressed.body.id}/deliver`, {
    headers: json,
    method: "POST",
  });
  assert.equal(delivery.response.status, 200);
  assert.ok(delivery.body.sendNowRequestedAt, "the press is recorded on the run");

  // Long enough for the collector's own poll to come round several times: the
  // failure this case guards against is a collector that writes on the
  // strength of the executor's coarse gate instead of asking the agent.
  await delay(1_500);
  const whileRunning = (await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }))
    .body.find((run) => run.id === pressed.body.id)!;
  assert.equal(whileRunning.status, "queued", "the press waits in the queue for a run that can read it");
  assert.ok(whileRunning.sendNowRequestedAt, "and it keeps its press: nothing has taken it up");
  assert.equal(whileRunning.userMessageId, undefined, "no message was written for a loop that will never read it");
  assert.equal(whileRunning.deliveryMessageId, undefined, "and the press was not even claimed");
  const beforeDetail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  assert.equal(
    beforeDetail.body.messages.filter((message) => message.content === "Deliver this one now.").length,
    0,
    "the transcript holds no copy of a sentence no answer read",
  );

  releaseRun();
  await waitForRunStatus(origin, session.body.id, running.body.id, "completed");

  // Not lost, only deferred: with the answer above it over, the scheduler
  // starts the pressed run as a run of its own, which writes its own question.
  const settled = await waitUntil(
    () => jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, { headers: authorization }),
    ({ body }) => body.find((run) => run.id === pressed.body.id)?.status === "completed",
    { description: "the pressed run to be answered as its own run", describe: ({ body }) => JSON.stringify(body) },
  );
  const answered = settled.body.find((run) => run.id === pressed.body.id)!;
  assert.ok(answered.userMessageId, "its own run wrote and named its question");
  assert.equal(answered.consumedByRunId, undefined, "no running answer claimed it");
  const afterDetail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  assert.equal(
    afterDetail.body.messages.filter((message) => message.role === "user" && message.content === "Deliver this one now.").length,
    1,
    "one press, one sentence — written by the run that answered it, not by a collector",
  );
});

test("completed runs persist the assistant message identity used by hydrated timeline deduplication", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `completed-run-message-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const modelServer = await startTextModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Completed run project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Completed run session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const response = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Complete this response." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"type":"run.completed"/);

  const runs = await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, {
    headers: authorization,
  });
  assert.equal(runs.body.length, 1);
  assert.equal(runs.body[0]?.status, "completed");
  assert.ok(runs.body[0]?.assistantMessageId);

  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, {
    headers: authorization,
  });
  assert.equal(detail.body.messages.some((message) => message.id === runs.body[0]!.assistantMessageId), true);
  const hydratedMessages = detail.body.messages.filter((message) => message.id !== runs.body[0]!.assistantMessageId);
  assert.equal(hydratedMessages.some((message) => message.role === "assistant"), false);
});

test("run.started publishes the effective idle timeout the executor actually uses", async (context) => {
  // #1630: the desktop transcript shows elapsed-vs-expected against the
  // server's own no-progress bound instead of inventing an ETA. That is only
  // honest if the run stream carries the value the executor was given.
  const tempRoot = resolve(process.cwd(), ".tmp", `run-idle-budget-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const modelServer = await startTextModel(context);
  const { origin } = await startTestApi(context, tempRoot, undefined, { gatewayIdleTimeoutMs: 123_000 });
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Idle budget project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Idle budget session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const response = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Say hello." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  // Reopening a quiet run needs the record's real age, not the replay moment.
  // Every frame carries it as its own SSE field next to the cursor.
  assert.match(stream, /\nage: \d+\n/u);
  const started = parseSseEvents(stream).find((event) => event.type === "run.started");
  assert.equal(started?.idleTimeoutMs, 123_000);
});

test("environment setup and mutation routes reject unauthenticated callers", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `environment-permission-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const requests = [
    fetch(`${origin}/api/environment-source-settings`),
    fetch(`${origin}/api/environment-setup`, { method: "POST" }),
    fetch(`${origin}/api/environments`, {
      body: JSON.stringify({ language: "python", name: "denied" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    fetch(`${origin}/api/environments/task-denied/install`, {
      body: JSON.stringify({ packages: ["numpy=2.0"] }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    fetch(`${origin}/api/environments/task-denied/uninstall`, {
      body: JSON.stringify({ packages: ["numpy"] }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }),
    fetch(`${origin}/api/environments/task-denied`, {
      method: "DELETE",
    }),
  ];
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map((response) => response.status), [401, 401, 401, 401, 401, 401]);
});

test("authenticated environment catalog routes proxy create, install, uninstall, and delete", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `environment-routes-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const installBodies: Array<Record<string, unknown>> = [];
  const { origin } = await startScientificTestApi(context, tempRoot, (body) => installBodies.push(body));

  const unauthorized = await fetch(`${origin}/api/environments`);
  assert.equal(unauthorized.status, 401);
  const defaultSources = await jsonRequest<EnvironmentSourceSettings>(
    `${origin}/api/environment-source-settings`,
    { headers: authorization },
  );
  assert.deepEqual(defaultSources.body, { condaSource: "upstream", pipSource: "upstream" });
  const selectedSources = await jsonRequest<EnvironmentSourceSettings>(
    `${origin}/api/environment-source-settings`,
    {
      body: JSON.stringify({ condaSource: "tsinghua", pipSource: "huawei" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "PUT",
    },
  );
  assert.deepEqual(selectedSources.body, { condaSource: "tsinghua", pipSource: "huawei" });
  const persistedSources = await jsonRequest<EnvironmentSourceSettings>(
    `${origin}/api/environment-source-settings`,
    { headers: authorization },
  );
  assert.deepEqual(persistedSources.body, { condaSource: "tsinghua", pipSource: "huawei" });
  const setup = await jsonRequest<ScientificEnvironmentSetup>(`${origin}/api/environment-setup`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(setup.body.state, "ready");
  assert.equal(setup.body.components.micromamba.state, "ready");
  assert.equal(setup.body.components.conda.state, "ready");
  const initial = await jsonRequest<Environment[]>(`${origin}/api/environments`, { headers: authorization });
  assert.deepEqual(initial.body.map((environment) => environment.id), ["starter-python", "starter-r"]);
  const readRevisions = () => jsonRequest<EnvironmentRevision[]>(`${origin}/api/environment-revisions`, { headers: authorization });
  assert.equal((await fetch(`${origin}/api/environment-revisions`)).status, 401);
  const initialRevisions = await readRevisions();
  assert.equal(initialRevisions.response.status, 200);
  assert.ok(initialRevisions.body.some(revision => revision.provisioner === "system"));
  const created = await jsonRequest<Environment>(`${origin}/api/environments`, {
    body: JSON.stringify({ language: "python", name: "single-cell" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.kind, "task");
  const denied = await fetch(`${origin}/api/runners/local/environments/${created.body.id}/install`, {
    body: JSON.stringify({ manager: "pip", packages: ["denied-package"] }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const deniedText = await denied.text();
  assert.equal(denied.status, 400, deniedText);
  assert.match(deniedText, /not authorized for this external environment/u);
  assert.doesNotMatch(deniedText, /SENTINEL_SECRET_XYZ/u);
  const installed = await jsonRequest<EnvironmentInstallStatus>(`${origin}/api/environments/${created.body.id}/install`, {
    body: JSON.stringify({ packages: ["scanpy=1.10"] }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(installed.response.status, 201);
  assert.equal(installed.body.status, "succeeded");
  assert.notEqual(installed.body.revision.id, created.body.currentRevisionId);
  const pipInstalled = await jsonRequest<EnvironmentInstallStatus>(`${origin}/api/environments/${created.body.id}/install`, {
    body: JSON.stringify({
      manager: "pip",
      packages: ["mindspore==2.7.0"],
      workspaceRoot: "/forged/browser/workspace",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(pipInstalled.response.status, 201);
  const explicitPipInstalled = await jsonRequest<EnvironmentInstallStatus>(`${origin}/api/environments/${created.body.id}/install`, {
    body: JSON.stringify({
      indexUrl: "https://download.pytorch.org/whl/cpu",
      manager: "pip",
      packages: ["torch", "torchvision"],
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(explicitPipInstalled.response.status, 201);
  const invalidSource = await jsonRequest<{ error: string }>(`${origin}/api/environments/${created.body.id}/install`, {
    body: JSON.stringify({
      indexUrl: "https://pypi.org/simple --trusted-host attacker",
      manager: "pip",
      packages: ["numpy"],
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(invalidSource.response.status, 400);
  assert.match(invalidSource.body.error, /indexUrl/);
  const localWheelInstalled = await jsonRequest<{ error: string }>(`${origin}/api/environments/${created.body.id}/install`, {
    body: JSON.stringify({
      manager: "pip",
      packages: ["wheels/example_pkg-1.2.3-py3-none-any.whl"],
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(localWheelInstalled.response.status, 400);
  assert.match(localWheelInstalled.body.error, /require an Agent Session workspace/);
  assert.deepEqual(installBodies, [
    {
      channels: ["https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/conda-forge"],
      manager: "conda",
      networkProxy: { mode: "environment" },
      packages: ["scanpy=1.10"],
    },
    {
      indexUrl: "https://mirrors.huaweicloud.com/repository/pypi/simple",
      manager: "pip",
      networkProxy: { mode: "environment" },
      packages: ["mindspore==2.7.0"],
    },
    {
      indexUrl: "https://download.pytorch.org/whl/cpu",
      manager: "pip",
      networkProxy: { mode: "environment" },
      packages: ["torch", "torchvision"],
    },
  ]);
  const uninstalled = await jsonRequest<EnvironmentInstallStatus>(`${origin}/api/environments/${created.body.id}/uninstall`, {
    body: JSON.stringify({ packages: ["scanpy"] }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(uninstalled.response.status, 201);
  assert.equal(uninstalled.body.status, "succeeded");
  assert.notEqual(uninstalled.body.revision.id, installed.body.revision.id);
  const deleted = await fetch(`${origin}/api/environments/${created.body.id}`, {
    headers: authorization,
    method: "DELETE",
  });
  assert.equal(deleted.status, 200);
  const final = await jsonRequest<Environment[]>(`${origin}/api/environments`, { headers: authorization });
  assert.equal(final.body.some((environment) => environment.id === created.body.id), false);
  const retained = await readRevisions();
  assert.equal(retained.response.status, 200);
  const byId = new Map(retained.body.map(revision => [revision.id, revision]));
  assert.equal(byId.size, retained.body.length, "reconciling the Runner catalog must not duplicate revisions");
  for (const revision of [...initialRevisions.body, installed.body.revision, uninstalled.body.revision]) {
    assert.deepEqual(byId.get(revision.id), revision, `retained immutable revision ${revision.id}`);
  }
});

test("environment mutations preserve Runner not-found errors, isolate Runner auth failures and reject malformed package lists", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `environment-mutation-errors-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const installBodies: Array<Record<string, unknown>> = [];
  let runnerAuthFailure: 401 | 403 | undefined;
  const { origin } = await startScientificTestApi(context, tempRoot, (body) => installBodies.push(body), () => runnerAuthFailure);
  const headers = { ...authorization, "content-type": "application/json" };

  const before = await jsonRequest<Environment[]>(`${origin}/api/environments`, { headers: authorization });
  const missingInstall = await fetch(`${origin}/api/environments/missing/install`, {
    body: JSON.stringify({ packages: ["numpy"] }), headers, method: "POST",
  });
  assert.equal(missingInstall.status, 404);
  assert.match(await missingInstall.text(), /Runner request failed \(404\)/);
  const missingUninstall = await fetch(`${origin}/api/environments/missing/uninstall`, {
    body: JSON.stringify({ packages: ["numpy"] }), headers, method: "POST",
  });
  assert.equal(missingUninstall.status, 404);
  assert.match(await missingUninstall.text(), /Runner request failed \(404\)/);
  assert.equal(installBodies.length, 0, "a missing environment must not be treated as an install");

  for (const body of [{}, { packages: ["numpy", 2] }, null]) {
    const response = await fetch(`${origin}/api/environments/${before.body[0]!.id}/install`, {
      body: JSON.stringify(body), headers, method: "POST",
    });
    assert.equal(response.status, 400);
    assert.match(await response.text(), /packages must be an array of strings/);
  }
  const malformedUninstall = await fetch(`${origin}/api/environments/${before.body[0]!.id}/uninstall`, {
    body: JSON.stringify({ packages: "numpy" }), headers, method: "POST",
  });
  assert.equal(malformedUninstall.status, 400);
  assert.match(await malformedUninstall.text(), /packages must be an array of strings/);
  assert.equal(installBodies.length, 0, "malformed requests must not reach the Runner");

  for (const status of [401, 403] as const) {
    runnerAuthFailure = status;
    const response = await fetch(`${origin}/api/environments/${before.body[0]!.id}/install`, {
      body: JSON.stringify({ packages: ["numpy"] }), headers, method: "POST",
    });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.ok(body !== null && typeof body === "object" && "code" in body && "error" in body);
    assert.equal(body.code, "RUNNER_AUTH_FAILED");
    assert.ok(typeof body.error === "string");
    assert.match(body.error, /Check the configured Runner credentials/);
  }

  const after = await jsonRequest<Environment[]>(`${origin}/api/environments`, { headers: authorization });
  assert.deepEqual(after.body.map((environment) => [environment.id, environment.currentRevisionId]),
    before.body.map((environment) => [environment.id, environment.currentRevisionId]));
});

test("environment install routes reject cross-manager arguments with HTTP 400", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `environment-cross-manager-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const installBodies: Array<Record<string, unknown>> = [];
  const { origin } = await startScientificTestApi(context, tempRoot, (body) => installBodies.push(body));
  const headers = { ...authorization, "content-type": "application/json" };
  for (const prefix of ["", "/runners/local"]) {
    for (const [requestBody, expected] of [
      [{ manager: "conda", packages: ["numpy"], indexUrl: "https://pypi.org/simple" }, /indexUrl can only be used with manager=pip/u],
      [{ manager: "pip", packages: ["numpy"], channels: ["conda-forge"] }, /channels can only be used with manager=conda/u],
    ] as const) {
      const response = await fetch(`${origin}/api${prefix}/environments/starter-python/install`, {
        body: JSON.stringify(requestBody), headers, method: "POST",
      });
      const text = await response.text();
      assert.equal(response.status, 400, `${prefix || "built-in"} ${JSON.stringify(requestBody)}: ${text}`);
      assert.match(text, expected);
    }
  }
  assert.deepEqual(installBodies, [], "invalid cross-manager requests must not reach the Runner");
});

test("the built-in Runner answers setup queries before its scientific environments exist", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `runner-setup-unconfigured-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const snapshot = Buffer.from("{\"format\":\"scientific-test\"}\n");
  const snapshotHash = createHash("sha256").update(snapshot).digest("hex");
  const revision: EnvironmentRevision = {
    channels: ["conda-forge"], createdAt: new Date().toISOString(), environmentId: "starter-python",
    id: "rev-starter-python", language: "python", languageVersion: "test", packages: [], packageSpecHash: snapshotHash,
    platform: "linux-x64", provisioner: "test", runnerVersion: "test",
    snapshot: { hash: snapshotHash, size: snapshot.length },
  };
  const environment: Environment = {
    createdAt: new Date().toISOString(), currentRevisionId: revision.id, id: "starter-python", kind: "starter",
    language: "python", name: "Starter python", updatedAt: new Date().toISOString(),
  };
  // A Runner whose environments are not installed yet reports its setup and refuses its
  // catalog: exactly the state the settings page opens in on a first start.
  const catalogReads: string[] = [];
  const authorizationBodies: unknown[] = [];
  let state: ScientificEnvironmentSetup["state"] = "not-configured";
  const component = (): ScientificEnvironmentSetup["components"]["conda"] => ({
    action: null, completedAt: null, error: null, message: "Waiting for the installation to start",
    phase: state === "ready" ? "complete" : "pending", startedAt: null, state, updatedAt: new Date().toISOString(),
  });
  const runner = createHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://runner.test");
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(`${JSON.stringify(body)}\n`);
    };
    if (url.pathname === "/health") {
      return send(200, {
        cgroupDelegated: false, cgroupMode: "none", cgroupRoot: "",
        executionAuth: "bearer+hmac-sha256", executionUser: "test", executionTimeoutMs: 60_000,
        maxFileBytes: 0, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 1024, networkPolicy: "none",
        noNewPrivileges: true, runnerVersion: "test", sandbox: "bubblewrap",
        scientificEnvs: state === "ready"
          ? { available: true, enabled: true, languages: ["python"], provisioner: "test", startersReady: true }
          : { available: false, enabled: true, languages: [], provisioner: null, startersReady: false,
            unavailableReason: "Scientific environments are not configured; install them in System Settings" },
        seccompBaseline: "multiarch-v1-profile-aware", status: "ok", workerConcurrency: null,
      });
    }
    if (url.pathname === "/environment-setup") {
      if (request.method === "POST") state = "installing";
      return send(request.method === "POST" ? 202 : 200, {
        allowedChannels: ["conda-forge"], completedAt: null, components: { conda: component(), micromamba: component() },
        error: null, managedProvisioner: true, message: "Scientific environments are not installed yet",
        networkPolicy: "allowed-channels", phase: state === "ready" ? "complete" : "pending", provisioner: null,
        provisionerVersion: null, startedAt: null, starterPackages: { python: ["python=3.12"], r: ["r-base=4.4"] },
        state, updatedAt: new Date().toISOString(),
      } satisfies ScientificEnvironmentSetup);
    }
    if (url.pathname === "/environments/starter-python/authorization" && request.method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      authorizationBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      return send(200, environment);
    }
    if (url.pathname === "/environments" || url.pathname === "/environment-revisions") {
      catalogReads.push(url.pathname);
      if (state !== "ready") {
        return send(500, { error: "Scientific environments are not configured; install them in System Settings" });
      }
      return send(200, url.pathname === "/environments" ? [environment] : [revision]);
    }
    if (url.pathname === `/environment-revisions/${revision.id}/snapshot`) {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(snapshot);
    }
    send(404, { error: "not found" });
  });
  await new Promise<void>((listening) => runner.listen(0, "127.0.0.1", listening));
  context.after(() => new Promise<void>((closed) => runner.close(() => closed())));
  const server = createApiServer(testConfig(tempRoot, `http://127.0.0.1:${(runner.address() as AddressInfo).port}`));
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  context.after(() => new Promise<void>((closed) => { server.close(() => closed()); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unconfigured = await jsonRequest<ScientificEnvironmentSetup>(
    `${origin}/api/runners/local/environment-setup`,
    { headers: authorization },
  );
  assert.equal(unconfigured.response.status, 200, JSON.stringify(unconfigured.body));
  assert.equal(unconfigured.body.state, "not-configured");
  assert.deepEqual(catalogReads, [], "a setup query must not read a catalog the Runner has not built yet");

  const started = await jsonRequest<ScientificEnvironmentSetup>(`${origin}/api/runners/local/environment-setup`, {
    body: JSON.stringify({ confirmed: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(started.response.status, 201);
  assert.equal(started.body.state, "installing");
  assert.deepEqual(catalogReads, [], "an installation that has only started has no catalog to mirror");

  state = "ready";
  const ready = await jsonRequest<ScientificEnvironmentSetup>(
    `${origin}/api/runners/local/environment-setup`,
    { headers: authorization },
  );
  assert.equal(ready.body.state, "ready");
  assert.deepEqual([...new Set(catalogReads)].sort(), ["/environment-revisions", "/environments"]);
  const installed = await jsonRequest<Environment[]>(`${origin}/api/runners/local/environments`, { headers: authorization });
  assert.deepEqual(installed.body.map((item) => item.id), ["starter-python"]);
  const mirrored = await jsonRequest<Environment[]>(`${origin}/api/environments`, { headers: authorization });
  assert.deepEqual(mirrored.body.map((item) => item.id), ["starter-python"]);

  const authorized = await jsonRequest<Environment>(`${origin}/api/runners/local/environments/starter-python/authorization`, {
    body: JSON.stringify({ authorized: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(authorized.response.status, 200, JSON.stringify(authorized.body));
  assert.deepEqual(authorizationBodies, [{ authorized: true }]);
});

test("an active run keeps its effective settings snapshot while later runs use updates", { timeout: 60_000, tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `settings-snapshot-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const delayedModel = await startTextModel(context, true);
  const nextModel = await startTextModel(context);
  const modelA = await createTestModel(origin, { baseUrl: delayedModel.baseUrl, model: "model-a", name: "Model A" });
  const modelB = await createTestModel(origin, { baseUrl: nextModel.baseUrl, model: "model-b", name: "Model B" });
  const skill = await jsonRequest<SkillDetail>(`${origin}/api/skills`, {
    body: JSON.stringify({
      description: "A revision snapshot test skill.",
      instructions: "# Revision one\n\nUse the first revision.",
      name: "snapshot-skill",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(skill.response.status, 201);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({
      name: "Snapshot project",
      settingsOverrides: { enabledSkillIds: [skill.body.id], skillSelectionMode: "selected" },
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: modelA.id, title: "Snapshot session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const firstRun = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Use the first model" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(firstRun.status, 200);
  assert.ok(firstRun.body);
  const firstReader = firstRun.body.getReader();
  const firstDecoder = new TextDecoder();
  let firstStream = "";
  while (!parseSseEvents(firstStream).some((event) => event.type === "run.status" && event.status === "running")) {
    const { done, value } = await firstReader.read();
    if (done) throw new Error(`run ended before reporting a running status:\n${firstStream}`);
    firstStream += firstDecoder.decode(value, { stream: true });
  }
  // `running` includes asynchronous preparation (Runner health, skills, etc.).
  // Wait for the model request to prove revision one is already in use before
  // editing it; otherwise this test races context construction, not snapshots.
  await delayedModel.requested;
  const archiveDuringRun = await fetch(`${origin}/api/sessions/${session.body.id}/archive`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(archiveDuringRun.status, 409);
  const deleteDuringRun = await fetch(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ confirmationId: session.body.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "DELETE",
  });
  assert.equal(deleteDuringRun.status, 409);
  const deleteProjectDuringRun = await fetch(`${origin}/api/projects/${project.body.id}`, {
    body: JSON.stringify({ confirmationId: project.body.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "DELETE",
  });
  assert.equal(deleteProjectDuringRun.status, 409);
  const updated = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ modelId: modelB.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(updated.body.modelId, modelB.id);
  const updatedSkill = await jsonRequest<SkillDetail>(`${origin}/api/skills/${skill.body.id}`, {
    body: JSON.stringify({
      description: "A revision snapshot test skill after editing.",
      expectedRevision: 1,
      instructions: "# Revision two\n\nUse the second revision.",
      name: skill.body.id,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(updatedSkill.body.currentRevision, 2);
  delayedModel.release();
  while (true) {
    const { done, value } = await firstReader.read();
    firstStream += firstDecoder.decode(value, { stream: !done });
    if (done) break;
  }
  assert.match(firstStream, new RegExp(`"modelId":"${modelA.id}"`));

  const secondRun = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Use the updated model" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(secondRun.status, 200);
  await secondRun.text();

  const manifests = await jsonRequest<PromptManifest[]>(
    `${origin}/api/sessions/${session.body.id}/prompt-manifests`,
    { headers: authorization },
  );
  assert.deepEqual(manifests.body.map((manifest) => manifest.modelProfileId), [modelA.id, modelB.id]);
  assert.deepEqual(manifests.body.map((manifest) => manifest.runtimeSettings.modelId), [modelA.id, modelB.id]);
  if (onJiuwenSwarm) {
    // Every installed Skill is on every manifest (see the skill-selection note above), at its latest
    // revision by the time each run started, not the one this test selected.
    assert.ok(manifests.body[0]?.skillRefs.some((ref) => ref.id === skill.body.id && ref.revision === 1));
    assert.ok(manifests.body[1]?.skillRefs.some((ref) => ref.id === skill.body.id && ref.revision === 2));
  } else {
    assert.deepEqual(manifests.body.map((manifest) => manifest.skillRefs[0]?.revision), [1, 2]);
    assert.deepEqual(manifests.body.map((manifest) => manifest.skillRefs.map((ref) => ref.id)), [
      [skill.body.id],
      [skill.body.id],
    ]);

    // The Project runs in `selected` mode, so a `/` attachment outside its whitelist must fail the run
    // instead of widening the active skill set. With the JiuwenSwarm backend there is no whitelist to
    // violate: every Skill is enabled everywhere.
    const blockedAttachment = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
      body: JSON.stringify({
        content: "Use an unselected skill",
        references: [{ id: "life-science-evidence-brief", kind: "skill", label: "life-science-evidence-brief" }],
      }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(blockedAttachment.status, 200);
    assert.match(
      await blockedAttachment.text(),
      /These skills are not enabled for this Session: life-science-evidence-brief/,
    );
    const afterBlocked = await jsonRequest<PromptManifest[]>(
      `${origin}/api/sessions/${session.body.id}/prompt-manifests`,
      { headers: authorization },
    );
    assert.equal(afterBlocked.body.length, manifests.body.length, "a rejected attachment must not record a manifest");
  }
});

test("the raw SKILL.md, file delete and rename routes carry the revision they read", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `skill-raw-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const headers = { ...authorization, "content-type": "application/json" };

  const created = await jsonRequest<SkillDetail>(`${origin}/api/skills`, {
    body: JSON.stringify({
      description: "A package the raw editor writes.",
      instructions: "# Raw\n",
      metadata: { version: "1.0.0" },
      name: "raw-editor-skill",
    }),
    headers,
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  const id = created.body.id;

  // The editor reads the whole document, frontmatter included.
  const markdown = await jsonRequest<{ content: string; revision: number }>(`${origin}/api/skills/${id}/skill-md`, {
    headers: authorization,
  });
  assert.equal(markdown.response.status, 200);
  assert.match(markdown.body.content, /name: raw-editor-skill/u);
  assert.equal(markdown.body.revision, 1);

  const written = await jsonRequest<SkillDetail>(`${origin}/api/skills/${id}/skill-md`, {
    body: JSON.stringify({
      content: "---\nname: raw-editor-skill\ndescription: Rewritten as raw text.\n---\n\n# Raw v2\n",
      expectedRevision: 1,
    }),
    headers,
    method: "PUT",
  });
  assert.equal(written.response.status, 200);
  assert.equal(written.body.currentRevision, 2);
  assert.equal(written.body.description, "Rewritten as raw text.");

  const createdFile = await jsonRequest<SkillDetail>(`${origin}/api/skills/${id}/files/references%2Fnew.md`, {
    body: JSON.stringify({ content: "# New\n", expectedRevision: 2 }),
    headers,
    method: "PUT",
  });
  assert.equal(createdFile.response.status, 200);
  assert.deepEqual(createdFile.body.resources.map((item) => item.path), ["references/new.md"]);

  const renamed = await jsonRequest<SkillDetail>(`${origin}/api/skills/${id}/files/references%2Fnew.md/rename`, {
    body: JSON.stringify({ expectedRevision: 3, to: "references/renamed.md" }),
    headers,
    method: "POST",
  });
  assert.equal(renamed.response.status, 200);
  assert.deepEqual(renamed.body.resources.map((item) => item.path), ["references/renamed.md"]);

  // A delete that names the revision before the rename is a conflict, not a
  // silent overwrite; the route the page retries with succeeds.
  const stale = await fetch(`${origin}/api/skills/${id}/files/references%2Frenamed.md`, {
    body: JSON.stringify({ expectedRevision: 3 }),
    headers,
    method: "DELETE",
  });
  assert.equal(stale.status, 409);
  const deleted = await jsonRequest<SkillDetail>(`${origin}/api/skills/${id}/files/references%2Frenamed.md`, {
    body: JSON.stringify({ expectedRevision: 4 }),
    headers,
    method: "DELETE",
  });
  assert.equal(deleted.response.status, 200);
  assert.deepEqual(deleted.body.resources, []);
});

test("skill lifecycle APIs author, import, edit, select, audit impact, and delete safely", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `skill-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);

  assert.equal((await fetch(`${origin}/api/skills`)).status, 401);
  const initial = await jsonRequest<SkillDescriptor[]>(`${origin}/api/skills`, { headers: authorization });
  assert.equal(initial.response.status, 200);
  assert.deepEqual(initial.body.map((item) => item.id), [
    "antibody-design",
    "assessment-screening",
    "citation-reviewer",
    "code-engineer",
    "computation-reviewer",
    "creative-material-design",
    "evidence-extractor",
    "evolve-design",
    "idea-tree-team",
    "insight-aggregator",
    "life-science-evidence-brief",
    "literature-searcher",
    "report-writer",
    "result-evaluator",
    "science-research-team",
    "skill-creator",
    "structure-pocket-inspection",
  ]);
  assert.equal(initial.body[0]?.readOnly, true);
  assert.equal("instructions" in (initial.body[0] ?? {}), false);
  const fixtureExecutor = initial.body.find((skill) => skill.id === "idea-tree-team");
  assert.deepEqual(fixtureExecutor?.ideaTreeExecutor, {
    authorityKey: "idea-tree-result",
    authorityVersion: "3.0.0",
    available: true,
    developmentOnly: true,
  });

  const dialogueDraft = await jsonRequest<{ name: string; origin: string; sourceSummary: string }>(`${origin}/api/skills/drafts/dialogue`, {
    body: JSON.stringify({ description: "Prepare a repeatable microscopy quantification workflow." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(dialogueDraft.response.status, 200);
  assert.equal(dialogueDraft.body.origin, "dialogue");
  assert.match(dialogueDraft.body.sourceSummary, /review/i);

  const created = await jsonRequest<SkillDetail>(`${origin}/api/skills`, {
    body: JSON.stringify({
      description: "A managed skill created through the API.",
      instructions: "# Managed\n\nFollow the managed instructions.",
      metadata: { version: "1.0.0" },
      name: "managed-api-skill",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.currentRevision, 1);
  assert.equal(created.body.version, "1.0.0");

  const stale = await fetch(`${origin}/api/skills/${created.body.id}`, {
    body: JSON.stringify({
      description: created.body.description,
      expectedRevision: 0,
      instructions: created.body.instructions,
      name: created.body.name,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(stale.status, 409);
  const edited = await jsonRequest<SkillDetail>(`${origin}/api/skills/${created.body.id}`, {
    body: JSON.stringify({
      description: "A managed skill after editing.",
      expectedRevision: 1,
      instructions: "# Managed revision two\n\nUse the updated instructions.",
      name: created.body.name,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(edited.body.currentRevision, 2);

  const archive = Buffer.from(zipSync({
    "imported-api-skill/SKILL.md": strToU8("---\nname: imported-api-skill\ndescription: Imported through multipart.\n---\n\n# Imported\n"),
    "imported-api-skill/references/guide.md": strToU8("Imported reference"),
    "imported-api-skill/scripts/inert.py": strToU8("raise RuntimeError('must not run')"),
  }));
  const importForm = new FormData();
  importForm.set("file", new Blob([archive], { type: "application/zip" }), "imported-api-skill.zip");
  const imported = await jsonRequest<SkillDetail>(`${origin}/api/skills/import`, {
    body: importForm,
    headers: authorization,
    method: "POST",
  });
  assert.equal(imported.response.status, 201);
  assert.deepEqual(imported.body.resources.map((item) => item.path), ["references/guide.md", "scripts/inert.py"]);
  const resource = await jsonRequest<{ content: string; revision: number }>(
    `${origin}/api/skills/${imported.body.id}/resources/references%2Fguide.md`,
    { headers: authorization },
  );
  assert.equal(resource.body.content, "Imported reference");
  assert.equal(resource.body.revision, 1);

  // 导出 answers with the shape the importer accepts back: one root directory
  // named after the Skill, holding SKILL.md and the resources beside it.
  const packageResponse = await fetch(`${origin}/api/skills/${imported.body.id}/package`, { headers: authorization });
  assert.equal(packageResponse.status, 200);
  assert.equal(packageResponse.headers.get("content-type"), "application/zip");
  assert.match(packageResponse.headers.get("content-disposition") ?? "", /imported-api-skill\.zip/);
  const exported = unzipSync(new Uint8Array(await packageResponse.arrayBuffer()));
  assert.deepEqual(Object.keys(exported).sort(), [
    "imported-api-skill/SKILL.md",
    "imported-api-skill/references/guide.md",
    "imported-api-skill/scripts/inert.py",
  ]);
  assert.match(new TextDecoder().decode(exported["imported-api-skill/SKILL.md"]!), /# Imported/);
  assert.equal(
    new TextDecoder().decode(exported["imported-api-skill/references/guide.md"]!),
    "Imported reference",
  );
  assert.equal((await fetch(`${origin}/api/skills/missing-package/package`, { headers: authorization })).status, 404);

  const unsafeArchive = Buffer.from(zipSync({
    "../escape.txt": strToU8("escape"),
    "unsafe-skill/SKILL.md": strToU8("---\nname: unsafe-skill\ndescription: Unsafe archive.\n---\n\n# Unsafe\n"),
  }));
  const unsafeForm = new FormData();
  unsafeForm.set("file", new Blob([unsafeArchive], { type: "application/zip" }), "unsafe.zip");
  assert.equal((await fetch(`${origin}/api/skills/import`, {
    body: unsafeForm,
    headers: authorization,
    method: "POST",
  })).status, 400);

  // Both are rejected before any checkout, so they need no reachable repository.
  assert.equal((await fetch(`${origin}/api/skills/import-git`, {
    body: JSON.stringify({ overwrite: true, repositoryUrl: "https://example.com/skills.git" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  })).status, 400);
  assert.equal((await fetch(`${origin}/api/skills/import-git`, {
    body: JSON.stringify({ commit: "not-a-commit", repositoryUrl: "https://example.com/skills.git" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  })).status, 400);

  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({
      name: "Skill references",
      settingsOverrides: { enabledSkillIds: [created.body.id], modelId: model.id, skillSelectionMode: "selected" },
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(project.response.status, 201);
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({
      title: "Inherits skill",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.deepEqual(session.body.enabledSkillIds, [created.body.id]);
  const standardSession = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({}),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(standardSession.response.status, 200);
  const impact = await jsonRequest<SkillDeletionImpact>(`${origin}/api/skills/${created.body.id}/deletion-impact`, {
    headers: authorization,
  });
  assert.deepEqual(impact.body.references.map((item) => item.scope), ["project"]);
  assert.equal((await fetch(`${origin}/api/skills/${created.body.id}`, {
    headers: authorization,
    method: "DELETE",
  })).status, 409);

  await jsonRequest(`${origin}/api/projects/${project.body.id}/settings`, {
    body: JSON.stringify({ enabledSkillIds: [], modelId: model.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal((await fetch(`${origin}/api/skills/${created.body.id}`, {
    headers: authorization,
    method: "DELETE",
  })).status, 200);
  assert.equal((await fetch(`${origin}/api/skills/life-science-evidence-brief`, {
    headers: authorization,
    method: "DELETE",
  })).status, 409);
  const unknownSetting = await fetch(`${origin}/api/projects/${project.body.id}/settings`, {
    body: JSON.stringify({ enabledSkillIds: ["missing-skill"], modelId: model.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(unknownSetting.status, 400);

  for (const content of ["# Result\n\nOriginal value.\n", "# Result\n\nCorrected value with units.\n"]) {
    const saved = await fetch(`${origin}/api/sessions/${session.body.id}/files`, {
      body: JSON.stringify({ content, path: "reviewed-report.md" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(saved.status, 201);
  }
  const reportArtifacts = await jsonRequest<ScientificArtifact[]>(`${origin}/api/sessions/${session.body.id}/artifacts`, { headers: authorization });
  const report = reportArtifacts.body.find((artifact) => artifact.logicalName === "reviewed-report.md")!;
  const reportVersions = await jsonRequest<ScientificArtifactVersion[]>(`${origin}/api/sessions/${session.body.id}/artifacts/${report.id}/versions`, { headers: authorization });
  assert.deepEqual(reportVersions.body.map((version) => version.version), [1, 2]);
  const diff = await jsonRequest<ArtifactVersionDiff>(`${origin}/api/sessions/${session.body.id}/artifact-versions/${reportVersions.body[1]!.id}/diff`, { headers: authorization });
  assert.ok(diff.body.lines.some((line) => line.kind === "removed" && line.text === "Original value."));
  assert.ok(diff.body.lines.some((line) => line.kind === "added" && line.text === "Corrected value with units."));
});

test("a refused upload answers with the count and the package shape, not just the cap", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `skill-refusal-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);

  const upload = (files: Record<string, Uint8Array>): FormData => {
    const form = new FormData();
    form.set("file", new Blob([Buffer.from(zipSync(files))], { type: "application/zip" }), "skills-main.zip");
    return form;
  };
  const refusalOf = async (form: FormData): Promise<{
    code?: string;
    details?: { refusal?: unknown };
    error?: string;
    status: number;
  }> => {
    const response = await fetch(`${origin}/api/skills/import`, { body: form, headers: authorization, method: "POST" });
    return { ...(await response.json() as { code?: string; details?: { refusal?: unknown }; error?: string }), status: response.status };
  };

  // A repository-wide ZIP reaches the entry cap first. The client cannot write
  // "N 个条目，上限 500" from a sentence that only names the cap.
  const repositoryZip: Record<string, Uint8Array> = {
    "skills-main/SKILL.md": strToU8("---\nname: many\ndescription: Many entries.\n---\n\nBody.\n"),
    "skills-main/alpha/SKILL.md": strToU8("---\nname: alpha\ndescription: One.\n---\n"),
    "skills-main/beta/SKILL.md": strToU8("---\nname: beta\ndescription: Two.\n---\n"),
  };
  for (let index = 0; index < 498; index += 1) repositoryZip[`skills-main/references/${index}.md`] = strToU8("#");
  const entries = await refusalOf(upload(repositoryZip));
  assert.equal(entries.status, 413);
  assert.equal(entries.code, "SKILL_PACKAGE_REFUSED");
  assert.equal(entries.error, "Skill archive exceeds 500 entries");
  assert.deepEqual(entries.details?.refusal, { actual: 501, cap: 500, limit: "entries", reason: "too-large" });

  // Under the cap, the same repository ZIP fails the one-package shape: the
  // skills sit in subdirectories and there is no SKILL.md at the root.
  const shape = await refusalOf(upload({
    "skills-main/alpha/SKILL.md": strToU8("---\nname: alpha\ndescription: One.\n---\n"),
    "skills-main/beta/SKILL.md": strToU8("---\nname: beta\ndescription: Two.\n---\n"),
  }));
  assert.equal(shape.status, 400);
  assert.equal(shape.code, "SKILL_PACKAGE_REFUSED");
  assert.deepEqual(shape.details?.refusal, { reason: "missing-root" });
});

test("POST /api/skills/import answers 400 for empty files and malformed multipart uploads", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `skill-import-malformed-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);

  const cases: Array<{ contentType?: string; expected: string; payload: string }> = [
    {
      contentType: "multipart/form-data; boundary=skill-boundary",
      expected: "Skill import file is empty",
      payload: "--skill-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"empty.zip\"\r\nContent-Type: application/zip\r\n\r\n\r\n--skill-boundary--\r\n",
    },
    {
      contentType: "multipart/form-data",
      expected: "Skill import must be multipart/form-data with a valid boundary",
      payload: "garbled upload without a boundary",
    },
    {
      contentType: "text/plain",
      expected: "Skill import must be multipart/form-data with a valid boundary",
      payload: "not multipart at all",
    },
    {
      contentType: `multipart/form-data; boundary=${"b".repeat(201)}`,
      expected: "Skill import must be multipart/form-data with a valid boundary",
      payload: "--abc\r\n",
    },
    {
      contentType: "multipart/form-data; boundary=skill-boundary",
      expected: "Skill import multipart body is malformed",
      payload: "--skill-boundaryX",
    },
    {
      contentType: "multipart/form-data; boundary=skill-boundary",
      expected: "Skill import multipart headers are malformed",
      payload: "--skill-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"skill.zip\"",
    },
    {
      contentType: "multipart/form-data; boundary=skill-boundary",
      expected: "Skill import multipart body has no closing boundary",
      payload: "--skill-boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"skill.zip\"\r\n\r\nzip-bytes",
    },
    {
      contentType: "multipart/form-data; boundary=skill-boundary",
      expected: "Skill import must contain one file field",
      payload: "--skill-boundary\r\nContent-Disposition: form-data; name=\"description\"\r\n\r\nmetadata\r\n--skill-boundary--\r\n",
    },
  ];

  for (const { contentType, expected, payload } of cases) {
    const headers: Record<string, string> = { ...authorization };
    if (contentType !== undefined) headers["content-type"] = contentType;
    const response = await fetch(`${origin}/api/skills/import`, { body: payload, headers, method: "POST" });
    const text = await response.text();
    const body = JSON.parse(text) as { error?: string };
    assert.equal(response.status, 400, `${contentType ?? "no content-type"}: ${text}`);
    assert.equal(body.error, expected);
    assert.deepEqual(Object.keys(body), ["error"]);
    assert.doesNotMatch(text, /\n\s+at\s/);
  }
});

test("ART-001 a missing artifact version answers 404 on provenance and diff like content", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-version-missing-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Missing artifact version" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Missing artifact version" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  // Two writes of one path give the artifact versions 1 and 2, so the routes below have
  // a real version to describe and to compare against while the ids under test do not exist.
  for (const content of ["# Result\n\nOriginal value.\n", "# Result\n\nCorrected value.\n"]) {
    const saved = await fetch(`${origin}/api/sessions/${session.body.id}/files`, {
      body: JSON.stringify({ content, path: "report.md" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(saved.status, 201);
  }
  const artifacts = await jsonRequest<ScientificArtifact[]>(
    `${origin}/api/sessions/${session.body.id}/artifacts`,
    { headers: authorization },
  );
  const artifact = artifacts.body.find((item) => item.logicalName === "report.md")!;
  const versions = await jsonRequest<ScientificArtifactVersion[]>(
    `${origin}/api/sessions/${session.body.id}/artifacts/${artifact.id}/versions`,
    { headers: authorization },
  );
  assert.deepEqual(versions.body.map((version) => version.version), [1, 2]);

  const answer = async (suffix: string) => {
    const response = await fetch(`${origin}/api/sessions/${session.body.id}/artifact-versions/${suffix}`, { headers: authorization });
    const body = await response.json() as { error?: string };
    return { error: body.error, status: response.status };
  };
  const notFound = { error: "Artifact version not found", status: 404 };
  // A stale version link is the caller's own bad id on every artifact route, and the
  // provenance and diff routes must not answer it as an internal fault.
  assert.deepEqual(await answer("missing/content"), notFound);
  assert.deepEqual(await answer("missing/provenance"), notFound);
  assert.deepEqual(await answer("missing/diff"), notFound);
  // The comparison base is a version id too: one that this artifact does not have, or
  // one retention removed, is missing rather than a server error.
  assert.deepEqual(await answer(`${versions.body[1]!.id}/diff?against=missing`), notFound);
  assert.deepEqual(await answer(`${versions.body[1]!.id}/diff?against=${versions.body[0]!.id + "-gone"}`), notFound);

  // A version that exists keeps its answers.
  const provenance = await jsonRequest<ArtifactVersionProvenance>(
    `${origin}/api/sessions/${session.body.id}/artifact-versions/${versions.body[1]!.id}/provenance`,
    { headers: authorization },
  );
  assert.equal(provenance.response.status, 200);
  const diff = await jsonRequest<ArtifactVersionDiff>(
    `${origin}/api/sessions/${session.body.id}/artifact-versions/${versions.body[1]!.id}/diff`,
    { headers: authorization },
  );
  assert.ok(diff.body.lines.some((line) => line.kind === "added" && line.text === "Corrected value."));
});

test("ART-002 an unknown artifact answers 404 on versions like content and provenance", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-versions-unknown-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Unknown artifact versions" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Unknown artifact versions" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  // Seed a real artifact so the missing artifact id below is the only unknown part of
  // that request and the existing versions route still answers 200 afterwards.
  const saved = await fetch(`${origin}/api/sessions/${session.body.id}/files`, {
    body: JSON.stringify({ content: "# Result\n\nOriginal value.\n", path: "report.md" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(saved.status, 201);
  const artifacts = await jsonRequest<ScientificArtifact[]>(
    `${origin}/api/sessions/${session.body.id}/artifacts`,
    { headers: authorization },
  );
  const artifact = artifacts.body.find((item) => item.logicalName === "report.md")!;

  const getJson = async (url: string) => {
    const response = await fetch(url, { headers: authorization });
    return { body: await response.json() as Record<string, unknown>, status: response.status };
  };
  // A stale artifact link is the caller's own bad id, not a server fault, and its
  // body must stay the plain not-found sentence without internal paths or tokens.
  assert.deepEqual(
    await getJson(`${origin}/api/sessions/${session.body.id}/artifacts/artifact-unknown/versions`),
    { body: { error: "Artifact not found" }, status: 404 },
  );
  assert.deepEqual(
    await getJson(`${origin}/api/sessions/session-unknown/artifacts/${artifact.id}/versions`),
    { body: { error: "Session not found" }, status: 404 },
  );
  const missingVersion = { body: { error: "Artifact version not found" }, status: 404 };
  assert.deepEqual(
    await getJson(`${origin}/api/sessions/${session.body.id}/artifact-versions/missing/content`),
    missingVersion,
  );
  assert.deepEqual(
    await getJson(`${origin}/api/sessions/${session.body.id}/artifact-versions/missing/provenance`),
    missingVersion,
  );
  const existing = await getJson(`${origin}/api/sessions/${session.body.id}/artifacts/${artifact.id}/versions`);
  assert.equal(existing.status, 200);
  assert.ok(Array.isArray(existing.body));
});

test("Agent-created Skill stays in draft until review publishes it to a Library and installs it in the catalog", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `agent-skill-creator-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const modelServer = await startSkillCreatorModel(context);
  const model = await createTestModel(origin, {
    apiToken: "skill-creator-token",
    baseUrl: modelServer.baseUrl,
    model: "skill-creator-test-model",
    name: "Skill creator test model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Agent Skill creation" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Create a reusable Skill" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "/skill-creator 请创建一个带检查清单的 Skill。" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  assert.match(stream, /pending agent-created-demo draft/);
  assert.ok(modelServer.toolNames.some((names) => names.includes("read_skill")), JSON.stringify(modelServer.toolNames));
  assert.ok(modelServer.toolNames.some((names) => names.includes("create_skill")), JSON.stringify(modelServer.toolNames));

  assert.equal((await fetch(`${origin}/api/skills/agent-created-demo`, { headers: authorization })).status, 404);
  const drafts = await jsonRequest<SkillReviewDraftSummary[]>(`${origin}/api/skill-review-drafts`, {
    headers: authorization,
  });
  assert.equal(drafts.body.length, 1);
  assert.equal(drafts.body[0]?.name, "agent-created-demo");
  const draft = await jsonRequest<SkillReviewDraft>(`${origin}/api/skill-review-drafts/${drafts.body[0]!.draftId}`, {
    headers: authorization,
  });
  assert.deepEqual(draft.body.files.map((file) => file.path), ["SKILL.md", "references/checklist.md"]);
  const published = await jsonRequest<ConfirmSkillReviewDraftResult>(`${origin}/api/skill-review-drafts/${draft.body.draftId}/confirm`, {
    body: JSON.stringify({
      expectedUpdatedAt: draft.body.updatedAt,
      files: draft.body.files.map((file) => ({
        content: file.path === "references/checklist.md" ? "# Checklist\n\n- The user reviewed this result.\n" : file.content,
        path: file.path,
      })),
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(published.response.status, 201);
  assert.equal(published.body.libraryId, "project-skills");
  assert.equal(published.body.skillId, "agent-created-demo");
  // Confirming publishes the reviewed package to the Library *and* installs it in
  // the Skill catalog, which is what the Skills page lists and a Session selects.
  const installed = await fetch(`${origin}/api/skills/agent-created-demo`, { headers: authorization });
  assert.equal(installed.status, 200);
  const installedSkill = (await installed.json()) as { currentRevision: number; id: string };
  assert.equal(installedSkill.id, "agent-created-demo");
  assert.equal(installedSkill.currentRevision, 1, "the reviewed package is revision 1, as confirmed");
  const listed = await jsonRequest<{ id: string }[]>(`${origin}/api/skills`, { headers: authorization });
  assert.ok(listed.body.some((skill) => skill.id === "agent-created-demo"), "the Skills list carries it");
  // And a Project created now inherits it through the `all` selection mode.
  const afterConfirm = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "After the Skill was confirmed" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const afterSettings = await jsonRequest<{ effective: { enabledSkillIds: string[] } }>(
    `${origin}/api/projects/${afterConfirm.body.id}/settings`, { headers: authorization },
  );
  assert.ok(afterSettings.body.effective.enabledSkillIds.includes("agent-created-demo"),
    "and it is selectable, not merely listed");
  const libraries = await jsonRequest<SkillLibrary[]>(`${origin}/api/skill-libraries`, { headers: authorization });
  const projectLibrary = libraries.body.find((library) => library.id === "project-skills");
  assert.equal(projectLibrary?.headVersionId, published.body.versionId);
  const versions = await jsonRequest<SkillLibraryVersion[]>(`${origin}/api/skill-libraries/project-skills/versions`, { headers: authorization });
  assert.equal(versions.body.at(-1)?.skills.find((skill) => skill.id === "agent-created-demo")?.version, "1.0.0");
  assert.equal((await jsonRequest<SkillReviewDraftSummary[]>(`${origin}/api/skill-review-drafts`, { headers: authorization })).body.length, 0);
});

test("PDF upload extracts full text and tables into the session workspace", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `paper-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Paper project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const taskModel = await createTestModel(origin);
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: taskModel.id, title: "Paper analysis" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const pdfPath = resolve(tempRoot, "fixture.pdf");
  const pythonPath = testConfig(tempRoot).paperPythonPath;
  await execFileAsync(pythonPath, ["-c", [
    "from reportlab.pdfgen import canvas",
    "import sys",
    "pdf=canvas.Canvas(sys.argv[1], pagesize=(400,500))",
    "pdf.drawString(40,460,'Scientific result with embedded text')",
    "[pdf.line(x,300,x,390) for x in (40,180,320)]",
    "[pdf.line(40,y,320,y) for y in (300,330,360,390)]",
    "pdf.drawString(55,370,'Group'); pdf.drawString(195,370,'Mean')",
    "pdf.drawString(55,340,'Control'); pdf.drawString(195,340,'1.2')",
    "pdf.drawString(55,310,'Treatment'); pdf.drawString(195,310,'2.4')",
    "pdf.save()",
  ].join("\n"), pdfPath]);
  const uploaded = await jsonRequest<PaperAcquisition>(
    `${origin}/api/sessions/${session.body.id}/papers/upload?title=Example%20paper`,
    {
      body: await readFile(pdfPath),
      headers: { ...authorization, "content-type": "application/pdf" },
      method: "POST",
    },
  );
  assert.equal(uploaded.response.status, 201);
  assert.equal(uploaded.body.connectorId, "upload");
  assert.equal(uploaded.body.extraction.pageCount, 1);
  assert.ok(uploaded.body.extraction.textCharacters > 20);
  assert.ok(uploaded.body.extraction.tables.length >= 1);
  assert.equal(uploaded.body.pdf.hash, uploaded.body.extraction.inputSha256);

  const listed = await jsonRequest<PaperAcquisition[]>(`${origin}/api/sessions/${session.body.id}/papers`, {
    headers: authorization,
  });
  assert.equal(listed.body.length, 1);
  assert.equal(listed.body[0]?.status, "succeeded");
  assert.equal(listed.body[0]?.sessionId, session.body.id);
  const textPath = `${uploaded.body.manifestPath.replace(/manifest\.json$/, "")}${uploaded.body.extraction.textPath}`;
  const files = await jsonRequest<WorkspaceFile[]>(`${origin}/api/sessions/${session.body.id}/files`, {
    headers: authorization,
  });
  assert.ok(files.body.some((file) => file.path === textPath), "Extracted text must be discoverable in the session workspace");
  const tablePath = `${uploaded.body.manifestPath.replace(/manifest\.json$/, "")}${uploaded.body.extraction.tables[0]!.csvPath}`;
  const tableResponse = await fetch(`${origin}/api/sessions/${session.body.id}/file?path=${encodeURIComponent(tablePath)}`, {
    headers: authorization,
  });
  assert.equal(tableResponse.status, 200);
  assert.match(await tableResponse.text(), /Treatment,2.4/);
  const textResponse = await fetch(`${origin}/api/sessions/${session.body.id}/file?path=${encodeURIComponent(textPath)}`, {
    headers: authorization,
  });
  assert.equal(textResponse.status, 200);
  assert.match(await textResponse.text(), /Scientific result with embedded text/);
  const workspaceStore = new SessionStore(tempRoot);
  await workspaceStore.load();
  const readTool = createWorkspaceTools(workspaceStore.workspacePath(session.body.id), {
    enabledConnectorIds: [],
    executePython: async () => { throw new Error("PDF text reading does not need Python execution"); },
  }).find((tool) => tool.name === "read_file")!;
  const agentRead = await readTool.execute("read-uploaded-paper", { path: textPath });
  assert.ok(agentRead.content.some((item) => item.type === "text" && item.text.includes("Scientific result with embedded text")),
    "The session agent's read_file tool must receive the parsed text, not PDF bytes");
  const sourceProvenance = await jsonRequest<WorkspaceFileProvenance>(
    `${origin}/api/sessions/${session.body.id}/workspace/provenance?path=${encodeURIComponent(uploaded.body.pdfPath)}`,
    { headers: authorization },
  );
  assert.equal(sourceProvenance.body.currentRevision.origin, "upload");
  assert.equal(sourceProvenance.body.currentRevision.originMeta?.kind, "paper-source");
  const textProvenance = await jsonRequest<WorkspaceFileProvenance>(
    `${origin}/api/sessions/${session.body.id}/workspace/provenance?path=${encodeURIComponent(textPath)}`,
    { headers: authorization },
  );
  assert.equal(textProvenance.body.currentRevision.origin, "system");
  assert.equal(textProvenance.body.currentRevision.originMeta?.kind, "paper-extraction");
  assert.equal(textProvenance.body.lineage[0]?.revisionId, sourceProvenance.body.currentRevision.id);

  let visionAuthorization = "";
  let visionPayload: { messages?: Array<{ content?: unknown[] }> } = {};
  const visionServer = createHttpServer(async (request, response) => {
    visionAuthorization = request.headers.authorization ?? "";
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    visionPayload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as typeof visionPayload;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "The page contains a two-column experimental results table." } }] }));
  });
  await new Promise<void>((resolveListen) => visionServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => visionServer.close(() => resolveClose())));
  const visionOrigin = `http://127.0.0.1:${(visionServer.address() as AddressInfo).port}/v1`;
  const visionModel = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({ apiToken: "ephemeral-vision-token", baseUrl: visionOrigin, model: "vision-test", name: "Vision test", vision: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(visionModel.body.vision, true);
  const vision = await jsonRequest<PaperVisionRun>(
    `${origin}/api/sessions/${session.body.id}/papers/${uploaded.body.id}/vision`,
    {
      body: JSON.stringify({ modelId: visionModel.body.id }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(vision.response.status, 201);
  assert.equal(vision.body.inputPaths.length, 1);
  assert.equal(visionAuthorization, "Bearer ephemeral-vision-token");
  assert.equal(visionPayload.messages?.[0]?.content?.length, 2);
  const visionFile = await fetch(`${origin}/api/sessions/${session.body.id}/file?path=${encodeURIComponent(vision.body.resultPath)}`, {
    headers: authorization,
  });
  assert.match(await visionFile.text(), /two-column experimental results table/);
  const visionProvenance = await jsonRequest<WorkspaceFileProvenance>(
    `${origin}/api/sessions/${session.body.id}/workspace/provenance?path=${encodeURIComponent(vision.body.resultPath)}`,
    { headers: authorization },
  );
  assert.equal(visionProvenance.body.currentRevision.origin, "system");
  assert.equal(visionProvenance.body.currentRevision.originMeta?.kind, "paper-vision-analysis");
  assert.equal(visionProvenance.body.lineage[0]?.revisionId, sourceProvenance.body.currentRevision.id);
  assert.doesNotMatch(await readFile(resolve(tempRoot, "catalog.sqlite"), "utf8"), /ephemeral-vision-token/);
});

test("strokes drawn on the sketchpad are read by a vision model through the ink worker's own grant", async (context) => {
  // The real worker module and the real loopback grant, with a stand-in for the
  // reading library that makes one chat-completions call with an image.
  const python = [process.env.SCIENCE_TEST_PYTHON, resolve(process.cwd(), "../gateway/.venv/bin/python")]
    .find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
  if (!python) {
    context.skip("no gateway Python on this machine");
    return;
  }
  const tempRoot = resolve(process.cwd(), ".tmp", `ink-read-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const previousPythonPath = process.env.PYTHONPATH;
  process.env.PYTHONPATH = [resolve(process.cwd(), "../../test/fixtures/stevin-ink-standin"), resolve(process.cwd(), "../gateway/src")].join(delimiter);
  context.after(() => { if (previousPythonPath === undefined) delete process.env.PYTHONPATH; else process.env.PYTHONPATH = previousPythonPath; });
  const previousGatewayPython = process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH;
  process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH = python;
  context.after(() => {
    if (previousGatewayPython === undefined) delete process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH;
    else process.env.SCIENCE_AGENT_GATEWAY_PYTHON_PATH = previousGatewayPython;
  });

  const seen: Array<{ authorization: string; body: { messages?: Array<{ content?: Array<{ type?: string }> }>; model?: string; stream?: boolean } }> = [];
  const visionServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as (typeof seen)[number]["body"];
    seen.push({ authorization: request.headers.authorization ?? "", body });
    const content = "$\\int_0^1 x\\,dx = \\tfrac12$";
    if (body.stream) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null, index: 0 }], created: 1, id: "ink", model: "vision-test", object: "chat.completion.chunk" })}\n\n`);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop", index: 0 }], created: 1, id: "ink", model: "vision-test", object: "chat.completion.chunk", usage: { completion_tokens: 9, prompt_tokens: 90, total_tokens: 99 } })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content } }], usage: { completion_tokens: 9, prompt_tokens: 90, total_tokens: 99 } }));
  });
  await new Promise<void>((resolveListen) => visionServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => visionServer.close(() => resolveClose())));

  // The worker dials the API at its configured port, so the API listens on a known one.
  const probe = createTcpServer();
  await new Promise<void>((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  const server = createApiServer({ ...testConfig(tempRoot), port });
  await new Promise<void>((resolveListen) => server.listen(port, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${port}`;

  const status = await jsonRequest<InkStatus>(`${origin}/api/ink`, { headers: authorization });
  assert.equal(status.body.available, true);
  assert.deepEqual(status.body.profiles.map((profile) => profile.id), ["mathematics"]);

  const textModel = await createTestModel(origin, { name: "Text only" });
  const visionModel = await createTestModel(origin, {
    apiToken: "provider-vision-key", baseUrl: `http://127.0.0.1:${(visionServer.address() as AddressInfo).port}/v1`,
    model: "vision-test", name: "Vision test", vision: true,
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Sketch" }), headers: { ...authorization, "content-type": "application/json" }, method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: visionModel.id, title: "Sketch" }), headers: { ...authorization, "content-type": "application/json" }, method: "POST",
  });
  const stroke = { id: "s1", pointerId: 1, pointerType: "pen", points: [[10, 10, 0.5, 0, 0, 0], [40, 12, 0.6, 0, 0, 16]], t0: Date.now() };
  const read = (body: unknown) => jsonRequest<InkReading & { code?: string; error?: string }>(`${origin}/api/sessions/${session.body.id}/ink/read`, {
    body: JSON.stringify(body), headers: { ...authorization, "content-type": "application/json" }, method: "POST",
  });

  const refused = await read({ modelId: textModel.id, source: { kind: "strokes", strokes: [stroke] } });
  assert.equal(refused.response.status, 409);
  assert.equal(refused.body.code, "INK_MODEL_NOT_VISION");
  assert.equal(seen.length, 0);

  const reading = await read({ items: true, modelId: visionModel.id, source: { kind: "strokes", strokes: [stroke] } });
  assert.equal(reading.response.status, 200, JSON.stringify(reading.body));
  assert.equal(reading.body.ok, true);
  assert.equal(reading.body.text, "$\\int_0^1 x\\,dx = \\tfrac12$");
  assert.equal(reading.body.modelName, "Vision test");
  assert.deepEqual(reading.body.items, [{ kind: "claim", text: reading.body.text }]);
  assert.ok(reading.body.png);
  // The provider saw its own key and an image; the worker only ever held the grant.
  assert.equal(seen[0]?.authorization, "Bearer provider-vision-key");
  assert.equal(seen[0]?.body.model, "vision-test");
  assert.deepEqual(seen[0]?.body.messages?.[0]?.content?.map((part) => part.type), ["text", "image_url"]);

  // The spend is the session's, under its own kind.
  const ledger = JSON.parse(await readFile(resolve(tempRoot, "model-usage", `${session.body.id}.json`), "utf8")) as Array<{ invocationKind: string; runId?: string; totalTokens: number | null }>;
  assert.deepEqual(ledger.map((row) => [row.invocationKind, row.totalTokens]), [["ink-reading", 99]]);
  // A reading is not a run: with a `runId` the usage page would list each one as a run of its own.
  assert.equal(ledger.some((row) => "runId" in row), false);

  const outside = await read({ modelId: visionModel.id, source: { kind: "workspace-file", path: "../catalog.sqlite.png" } });
  assert.equal(outside.response.status, 400);
});

test("legacy Reviewer does not inject findings or block the main agent", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `review-loop-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, {
    baseUrl: await startReviewerCorrectionModel(context),
    model: "review-correction",
    name: "Review correction model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Review loop" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, reviewMode: "auto", title: "Unsupported claim" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const response = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Report the result." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const stream = await response.text();
  assert.deepEqual(rootSseGolden(stream), [
    "run.started",
    "agent.phase",
    "assistant.response.started",
    "assistant.delta",
    "assistant.response.settled",
    "run.completed",
  ]);
  const started = parseSseEvents(stream).find((event) => event.type === "run.started");
  assert.equal(typeof started?.runId, "string");
  assert.equal(parseSseEvents(stream).filter((event) => event.type === "run.started").length, 1);
  assert.doesNotMatch(stream, /COMPUTED_CLAIM_WITHOUT_EXECUTION|review\.completed/);
  assert.match(stream, /"type":"run.completed"/);
  const detail = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers: authorization });
  assert.deepEqual(detail.body.messages.map((message) => message.kind), ["message", "message"]);
  assert.equal((await fetch(`${origin}/api/sessions/${session.body.id}/reviews`, { headers: authorization })).status, 404);
});

test("API runs a configured OpenAI-compatible model through the gateway and Python", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  const { origin } = await startTestApi(context, tempRoot);
  const toolModel = await startToolModel(context);
  const configuredModel = await createTestModel(origin, {
    apiToken: "ephemeral-test-token",
    apiVariant: "deepseek",
    baseUrl: toolModel.baseUrl,
    model: "test-tool-model",
    name: "Tool test model",
  });

  const health = await jsonRequest<{ runner: RunnerHealth; status: string }>(`${origin}/health`, { headers: authorization });
  assert.equal(health.response.status, 200);
  assert.equal(health.body.status, "ok");
  assert.equal(health.body.runner.seccompBaseline, "multiarch-v1-profile-aware");
  assert.equal(health.body.runner.noNewPrivileges, true);
  assert.equal(health.body.runner.executionAuth, "bearer+hmac-sha256");
  assert.equal(health.body.runner.workerConcurrency, null);
  assert.equal(health.body.runner.executionTimeoutMs, 60_000);

  const unauthorized = await fetch(`${origin}/api/projects`);
  assert.equal(unauthorized.status, 401);

  const projectResult = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Analysis project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(projectResult.response.status, 201);

  const sessionResult = await jsonRequest<Session>(
    `${origin}/api/projects/${projectResult.body.id}/sessions`,
    {
      body: JSON.stringify({ modelId: configuredModel.id, title: "CSV analysis" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(sessionResult.response.status, 201);
  assert.equal(sessionResult.body.modelId, configuredModel.id);
  assert.ok(sessionResult.body.permissionEpochId);

  const originalEpoch = await jsonRequest<PermissionEpoch>(
    `${origin}/api/sessions/${sessionResult.body.id}/permission-epoch`,
    { headers: authorization },
  );
  assert.equal(originalEpoch.body.networkPolicy, "none");
  const rotatedEpoch = await jsonRequest<PermissionEpoch>(
    `${origin}/api/sessions/${sessionResult.body.id}/permission-epoch`,
    {
      body: JSON.stringify({ reason: "Test permission restart" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.notEqual(rotatedEpoch.body.id, originalEpoch.body.id);
  assert.equal(rotatedEpoch.body.reason, "Test permission restart");

  const codePermission = await jsonRequest<{ allowed: false; request: { id: string } }>(
    `${origin}/api/sessions/${sessionResult.body.id}/permission-requests`,
    {
      body: JSON.stringify({ action: "code", resource: "workspace-code", summary: "Run code for the M0 analysis" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(codePermission.body.allowed, false);
  const permissionDecision = await jsonRequest<{ permissionEpoch: PermissionEpoch }>(
    `${origin}/api/permission-requests/${codePermission.body.request.id}/decision`,
    {
      body: JSON.stringify({ decision: "allow_matching" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(permissionDecision.body.permissionEpoch.executeGrantScope, "session");

  const fixture = "label,value\nalpha,1\nbeta,2\ngamma,3\n";
  const upload = await fetch(`${origin}/api/sessions/${sessionResult.body.id}/files`, {
    body: JSON.stringify({ content: fixture, path: "input.csv" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(upload.status, 201);

  const run = await fetch(`${origin}/api/sessions/${sessionResult.body.id}/messages`, {
    body: JSON.stringify({
      content: "Analyze the CSV and make a chart.",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  const streamEvents = stream.split("\n\n").flatMap((frame) => {
    const data = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    return data ? [JSON.parse(data) as TestSseEvent] : [];
  });
  // Keep the failing bridge evidence before teardown removes its workspace/CAS.
  // A completed run and a tool.completed event do not imply a successful tool.
  const checkWithToolEvidence = async (check: () => void): Promise<void> => {
    try { check(); }
    catch (error) {
      try {
        const executions = await jsonRequest<ExecutionRun[]>(
          `${origin}/api/sessions/${sessionResult.body.id}/execution-runs`,
          { headers: authorization, signal: AbortSignal.timeout(5_000) },
        ).catch(() => ({ body: [], response: { status: null } }));
        const output = await Promise.all(executions.body.map(async (execution) => {
          const readOutput = async (hash: string) => {
            try {
              const response = await fetch(`${origin}/api/cas/${hash}`, { headers: authorization, signal: AbortSignal.timeout(5_000) });
              return { status: response.status, text: (await response.text()).slice(0, 16_384) };
            } catch { return { unavailable: true }; }
          };
          const [stdout, stderr] = await Promise.all([readOutput(execution.stdout.hash), readOutput(execution.stderr.hash)]);
          return { id: execution.id, status: execution.status, exitCode: execution.exitCode, createdFiles: execution.createdFiles, modifiedFiles: execution.modifiedFiles, stdout, stderr };
        }));
        const toolEvents = streamEvents.filter(event => ["tool.started", "tool.output", "tool.completed", "run.failed", "run.completed"].includes(event.type));
        const destination = resolve(process.env.CI_RESULTS_DIR || resolve(process.cwd(), ".tmp"), "gateway-python-tool-failure.json");
        await mkdir(resolve(destination, ".."), { recursive: true });
        const evidence = JSON.stringify({ backend: onJiuwenSwarm ? "jiuwenswarm" : "native", toolEvents, executionResponseStatus: executions.response.status, executions: output }, null, 2)
          .replaceAll("ephemeral-test-token", "[redacted]")
          .replaceAll("runner-test-token", "[redacted]")
          .replaceAll("test-token", "[redacted]");
        await writeFile(destination, evidence);
        context.diagnostic(`Gateway/Python failure evidence: ${destination}`);
      } catch { context.diagnostic("Could not collect Gateway/Python failure evidence"); }
      throw error;
    }
  };

  const eventTypes = streamEvents.map((event) => event.type);
  assert.match(stream, /"type":"run.started"/);
  assert.match(stream, new RegExp(`"id":"${configuredModel.id}"`));
  assert.ok(eventTypes.filter((type) => type === "agent.phase").length >= 2);
  assert.ok(eventTypes.filter((type) => type === "assistant.thinking.delta").length >= 2);
  assert.ok(eventTypes.indexOf("agent.phase") < eventTypes.indexOf("assistant.thinking.delta"));
  assert.ok(eventTypes.indexOf("assistant.thinking.delta") < eventTypes.indexOf("tool.started"));
  assert.ok(eventTypes.indexOf("tool.started") < eventTypes.indexOf("tool.completed"));
  assert.match(stream, /"type":"tool.started"/);
  assert.match(stream, /"name":"run_shell"/);
  assert.match(stream, /"type":"assistant.delta"/);
  assert.doesNotMatch(stream, /"type":"review.completed"/);
  assert.match(stream, /"type":"run.completed"/);
  await checkWithToolEvidence(() => {
    for (const name of ["run_shell", "declare_artifact"]) {
      const completed = streamEvents.filter(event => event.type === "tool.completed" && (event.trace as { name?: string } | undefined)?.name === name);
      assert.ok(completed.length > 0, `Missing completed ${name} call`);
      for (const event of completed) {
        const trace = event.trace as { status?: string; output?: string };
        assert.equal(trace.status, "completed", `${name} failed: ${trace.output ?? "see saved tool output"}`);
      }
    }
  });
  const declareRequests = toolModel.requests.filter((request) => request.emitted === "declare_artifact");
  assert.ok(declareRequests.length > 0, "the scripted model must call declare_artifact");
  assert.ok(declareRequests.every((request) => request.offered.includes("declare_artifact")),
    "the scripted model never calls declare_artifact before it is offered");
  if (onJiuwenSwarm) {
    const emitted = toolModel.requests.flatMap((request) => request.emitted ? [request.emitted] : []);
    const discoveryIndex = emitted.indexOf("tool_search");
    const declareIndex = emitted.indexOf("declare_artifact");
    assert.ok(discoveryIndex >= 0 && discoveryIndex < declareIndex,
      `expected tool_search discovery before declare_artifact on JiuwenSwarm: ${JSON.stringify(emitted)}`);
  }
  // At least the run's own 3 calls (initial, after the run_shell result, and after the
  // declare_artifact result), plus one discovery call when declare_artifact is deferred; the session's
  // first-run title refinement (see "Session title refinement persists when the naming model finishes
  // after the run stream closes") shares this same model and can add another asynchronously, any time
  // after the run starts — including after this assertion runs under a slow executor whose real
  // per-turn round trips give that background call more time to land first.
  assert.ok(toolModel.authorizations.length >= 3, `expected at least 3 calls, got ${toolModel.authorizations.length}`);
  assert.ok(toolModel.authorizations.every((header) => header === "Bearer ephemeral-test-token"));

  const filesResult = await jsonRequest<WorkspaceFile[]>(
    `${origin}/api/sessions/${sessionResult.body.id}/files`,
    { headers: authorization },
  );
  await checkWithToolEvidence(() => assert.deepEqual(
    filesResult.body.map((file) => file.path).toSorted(),
    ["a/out.csv", "analysis_chart.svg", "analysis_summary.csv", "b/out.csv", "input.csv"],
  ));
  // The execution-run record lands after the tool's own "completed" round trip settles; under
  // JiuwenSwarm that trip goes through the bridge and can trail the stream's own run.completed by a
  // beat, so poll instead of assuming it is already there the instant the stream closes.
  let runsResult: { body: ExecutionRun[] } = { body: [] };
  for (let attempt = 0; attempt < 200 && runsResult.body.length < 1; attempt += 1) {
    if (attempt > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    runsResult = await jsonRequest<ExecutionRun[]>(
      `${origin}/api/sessions/${sessionResult.body.id}/execution-runs`,
      { headers: authorization },
    );
  }
  await checkWithToolEvidence(() => {
    assert.equal(runsResult.body.length, 1);
    assert.equal(runsResult.body[0]!.status, "succeeded");
  });
  const execution = runsResult.body[0]!;
  assert.equal(execution.permissionEpochId, permissionDecision.body.permissionEpoch.id);
  assert.equal(execution.networkPolicy, "none");
  assert.equal(execution.cgroupMode, "none");
  assert.equal(execution.sandbox, "bubblewrap");
  assert.match(execution.code.hash, /^[a-f0-9]{64}$/);
  assert.match(execution.stdout.hash, /^[a-f0-9]{64}$/);
  assert.match(execution.stderr.hash, /^[a-f0-9]{64}$/);

  const derivationsResult = await jsonRequest<ArtifactDerivation[]>(
    `${origin}/api/sessions/${sessionResult.body.id}/artifact-derivations`,
    { headers: authorization },
  );
  assert.deepEqual(
    derivationsResult.body.map((item) => item.path).toSorted(),
    ["a/out.csv", "analysis_chart.svg", "analysis_summary.csv", "b/out.csv"],
  );
  assert.ok(derivationsResult.body.every((item) => item.executionRunIds[0] === execution.id));
  const artifactsResult = await jsonRequest<ScientificArtifact[]>(
    `${origin}/api/sessions/${sessionResult.body.id}/artifacts`,
    { headers: authorization },
  );
  assert.deepEqual(artifactsResult.body.map((artifact) => artifact.logicalName).toSorted(), ["a/out.csv", "analysis_chart.svg", "analysis_summary.csv", "b/out.csv", "input.csv"]);
  const sameBasenameArtifacts = artifactsResult.body.filter((artifact) => artifact.name.endsWith("/out.csv"));
  assert.deepEqual(sameBasenameArtifacts.map((artifact) => artifact.name).toSorted(), ["a/out.csv", "b/out.csv"]);
  assert.equal(new Set(sameBasenameArtifacts.map((artifact) => artifact.id)).size, 2);
  const chart = artifactsResult.body.find((artifact) => artifact.logicalName === "analysis_chart.svg")!;
  assert.equal(chart.kind, "figure");
  const chartVersions = await jsonRequest<ScientificArtifactVersion[]>(
    `${origin}/api/sessions/${sessionResult.body.id}/artifacts/${chart.id}/versions`,
    { headers: authorization },
  );
  assert.deepEqual(chartVersions.body.map((version) => version.version), [1]);
  assert.equal(chartVersions.body[0]?.inputArtifactVersionIds.length, 1);
  const chartContent = await fetch(
    `${origin}/api/sessions/${sessionResult.body.id}/artifact-versions/${chartVersions.body[0]!.id}/content`,
    { headers: authorization },
  );
  assert.equal(chartContent.headers.get("content-type"), "image/svg+xml");
  assert.match(await chartContent.text(), /3 rows analyzed/);
  const chartProvenance = await jsonRequest<ArtifactVersionProvenance>(
    `${origin}/api/sessions/${sessionResult.body.id}/artifact-versions/${chartVersions.body[0]!.id}/provenance`,
    { headers: authorization },
  );
  assert.equal(chartProvenance.body.code.length, 1);
  assert.equal(chartProvenance.body.executionLog.length, 1);
  assert.equal(chartProvenance.body.executionLog[0]?.workingDirectory, execution.workingDirectory);
  assert.deepEqual(chartProvenance.body.executionLog[0]?.envSnapshot, execution.envSnapshot);
  assert.ok(chartProvenance.body.executionLog[0]?.processEnvironment);
  const environmentObject = await fetch(
    `${origin}/api/cas/${chartProvenance.body.executionLog[0]!.envSnapshot!.hash}`,
    { headers: authorization },
  );
  assert.equal(environmentObject.status, 200);
  assert.deepEqual(chartProvenance.body.executionLog[0]?.processEnvironment, await environmentObject.json());
  // `environments` cross-references store.listEnvironmentRevisions(), which only ever gets populated by
  // syncScientificEnvironmentCatalog (runs/index.ts), itself gated on runnerHealth.scientificEnvs.available.
  // startTestApi's runner never sets RunnerConfig.scientificEnvsEnabled, so that catalog stays permanently
  // empty here regardless of what this execution actually ran on — this assertion could never pass against
  // this harness. Environment-revision coverage belongs in environment.test.ts, which sets up a runner that
  // actually enables scientific environments.
  assert.equal(chartProvenance.body.messages.at(-1)?.content, "Analyze the CSV and make a chart.");
  assert.equal(chartProvenance.body.review.length, 0);
  assert.equal(chartProvenance.body.dependencies[0]?.artifact.logicalName, "input.csv");
  const codeObject = await fetch(`${origin}/api/cas/${execution.code.hash}`, { headers: authorization });
  assert.equal(codeObject.status, 200);
  assert.match(await codeObject.text(), /analysis_summary\.csv/);

  const manifestsResult = await jsonRequest<PromptManifest[]>(
    `${origin}/api/sessions/${sessionResult.body.id}/prompt-manifests`,
    { headers: authorization },
  );
  assert.equal(manifestsResult.body.length, 1);
  assert.equal(manifestsResult.body[0]?.status, "succeeded");
  assert.equal(manifestsResult.body[0]?.modelProfileId, configuredModel.id);
  assert.equal(manifestsResult.body[0]?.inputs.at(-1)?.role, "user");
  assert.ok(manifestsResult.body[0]?.response);

  const completedSession = await jsonRequest<SessionDetail>(
    `${origin}/api/sessions/${sessionResult.body.id}`,
    { headers: authorization },
  );
  const assistantMessage = completedSession.body.messages.find((message) => message.role === "assistant");
  assert.equal(assistantMessage?.modelId, configuredModel.id);
  assert.equal(assistantMessage?.modelName, "Tool test model");
  assert.doesNotMatch(await readFile(resolve(tempRoot, "catalog.sqlite"), "utf8"), /ephemeral-test-token/);
});

test("API runs one observable subagent through task and keeps nested task denied", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const subagentCatalog = ({
    loadedAt: new Date().toISOString(),
    revision: "arxiv-subagent-catalog",
    servers: [{
      enabled: true,
      id: "biomed",
      tools: [{
        description: "get paper",
        inputSchema: {
          additionalProperties: false,
          properties: {
            identifier: {
              maxLength: 80,
              minLength: 1,
              pattern: "^(?:\\d{4}\\.\\d{4,5}|[A-Za-z.-]+/\\d{7})(?:v\\d+)?$",
              type: "string",
            },
          },
          required: ["identifier"],
          type: "object",
        },
        name: "arxiv_get_paper",
        schemaHash: "get_paper",
      }, {
        description: "prepare",
        inputSchema: {
          additionalProperties: false,
          properties: {
            identifier: {
              maxLength: 80,
              minLength: 1,
              pattern: "^(?:\\d{4}\\.\\d{4,5}|[A-Za-z.-]+/\\d{7})(?:v\\d+)?$",
              type: "string",
            },
          },
          required: ["identifier"],
          type: "object",
        },
        name: "arxiv_prepare_paper_download",
        schemaHash: "prepare",
      }, {
        description: "search",
        inputSchema: createPublicBiomedSources(["arxiv"])[0]!.manifest.tools.search!.inputSchema,
        name: "arxiv_search",
        schemaHash: "search",
      }],
      transport: "stdio",
    }],
  }) as unknown as McpCatalog;
  const mcpTransport: McpTransportClient = {
    catalog: async () => subagentCatalog,
    invoke: async () => { throw new Error("subagent flow does not invoke MCP"); },
    reload: async () => subagentCatalog,
  };
  const { origin } = await startTestApi(context, tempRoot, mcpTransport);
  const fixture = await startSubagentModel(context, { subagentType: "code-engineer" });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-test-model",
    name: "Subagent test model",
  });
  const specialist = await jsonRequest<Specialist>(`${origin}/api/specialists`, {
    body: JSON.stringify({
      connectorIds: ["arxiv"],
      description: "Reviews structural biology evidence and limitations.",
      enabledSkillIds: ["structure-pocket-inspection"],
      instructions: "Inspect structural evidence and state any limitations.",
      name: "Structure reviewer",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  fixture.setSpecialistId(specialist.body.id);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const arxivStatus = await jsonRequest<{ availableTools: string[]; status: string }>(
    `${origin}/api/mcp/sources/arxiv/status`,
    { headers: authorization },
  );
  assert.equal(arxivStatus.body.status, "ready");
  assert.deepEqual(arxivStatus.body.availableTools.toSorted(), ["get_paper", "prepare_paper_download", "search"]);

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate workspace inspection." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  assert.deepEqual(rootSseGolden(stream), [
    "run.started",
    "agent.phase",
    "assistant.response.started",
    "assistant.response.settled",
    "tool.started",
    "tool.output",
    "tool.completed",
    "agent.phase",
    "assistant.response.started",
    "assistant.delta",
    "assistant.response.settled",
    "run.completed",
  ]);
  // Two model deltas form one logical step; a live subscriber may also see
  // monotonic transient snapshots before that same step is persisted.
  assert.deepEqual(subagentSseGoldens(stream), [[
    "subagent.updated",
    "subagent.updated",
    "subagent.step",
    "subagent.step",
    "subagent.usage",
    "subagent.updated",
  ]]);
  const evidenceEvents = parseSseEvents(stream).filter(event => event.type === "agent.record");
  assert.equal(evidenceEvents.filter(event => event.name === "context.captured").length, 3);
  assert.equal(evidenceEvents.filter(event => event.name === "model.completed").length, 3);
  assert.ok(evidenceEvents.every(event => {
    const evidence = event.evidence as import("@sciencediscovery/schema").AgentEventEvidence;
    return evidence.agentRunId && evidence.contextRef && Number.isFinite(Date.parse(evidence.recordedAt));
  }));
  const streamedAssistantSteps = parseSseEvents(stream).flatMap((rawEvent) => {
    const event = rawEvent as { step?: SubagentStep; type: string };
    return event.type === "subagent.step" && event.step?.kind === "assistant" ? [event.step] : [];
  });
  assert.equal(new Set(streamedAssistantSteps.map((step) => step.id)).size, 1);
  for (let index = 1; index < streamedAssistantSteps.length; index++) {
    assert.ok(streamedAssistantSteps[index]!.content.startsWith(streamedAssistantSteps[index - 1]!.content),
      "Snapshots of the assistant step must retain all previously streamed text");
  }
  assert.equal(streamedAssistantSteps.at(-1)?.content,
    "Subagent inspected the workspace and returned a concise result.");
  const eventTypes = stream.split("\n\n").flatMap((frame) => {
    const data = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    return data ? [(JSON.parse(data) as { type: string }).type] : [];
  });
  assert.ok(eventTypes.filter((type) => type === "subagent.updated").length >= 2);
  assert.ok(eventTypes.includes("subagent.step"));
  assert.ok(eventTypes.includes("subagent.usage"));
  assert.match(stream, /The subagent completed the delegated analysis/);
  const parentExecutionId = parseSseEvents(stream)
    .find((event) => event.type === "run.started")?.runId;
  assert.equal(typeof parentExecutionId, "string");

  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.response.status, 200);
  assert.equal(subagents.body.length, 1);
  assert.equal(subagents.body[0]?.input.description, "Inspect workspace");
  assert.equal(subagents.body[0]?.input.subagentType, "code-engineer");
  assert.equal(subagents.body[0]?.parentTurnId, parentExecutionId);
  assert.equal(subagents.body[0]?.status, "completed");
  assert.equal(subagents.body[0]?.maxTurns, DEFAULT_SUBAGENT_MAX_TURNS);
  assert.equal(subagents.body[0]?.timeoutSeconds, DEFAULT_SUBAGENT_TIMEOUT_SECONDS);
  assert.equal(subagents.body[0]?.model?.name, "Subagent test model");
  assert.equal(subagents.body[0]?.specialistId, specialist.body.id);
  assert.equal(subagents.body[0]?.handoff?.privateWorkspacePath, `subagents/${subagents.body[0]?.id}`);
  assert.equal(subagents.body[0]?.handoff?.manifestPath, `subagents/${subagents.body[0]?.id}/handoff.json`);
  const assistantSteps = subagents.body[0]?.steps.filter((step) => step.kind === "assistant") ?? [];
  assert.equal(assistantSteps.length, 1);
  assert.equal(assistantSteps[0]?.id, streamedAssistantSteps[0]?.id);
  assert.equal(assistantSteps[0]?.content, "Subagent inspected the workspace and returned a concise result.");
  // The panel reads only the child it opens; the single record must match the
  // one the roster carries, and an unknown id or Session is a 404 rather than
  // an empty success.
  const single = await jsonRequest<Subagent>(
    `${origin}/api/sessions/${session.body.id}/subagents/${subagents.body[0]?.id}`,
    { headers: authorization },
  );
  assert.equal(single.response.status, 200);
  assert.deepEqual(single.body, subagents.body[0]);
  const unknownChild = await jsonRequest(
    `${origin}/api/sessions/${session.body.id}/subagents/no-such-child`,
    { headers: authorization },
  );
  assert.equal(unknownChild.response.status, 404);
  const unknownSession = await jsonRequest(
    `${origin}/api/sessions/no-such-session/subagents/${subagents.body[0]?.id}`,
    { headers: authorization },
  );
  assert.equal(unknownSession.response.status, 404);
  // The run stream stores one record per logical step. The snapshots streamed
  // while a message is still arriving are broadcast to live subscribers and
  // never stored, so this file cannot grow with the length of the message.
  const subagentStream = await jsonRequest<SessionRunEvent[]>(
    `${origin}/api/sessions/${session.body.id}/runs/${parentExecutionId}`
      + `/streams/subagent-${subagents.body[0]?.id}/events`,
    { headers: authorization },
  );
  const storedSteps = subagentStream.body.flatMap((record) =>
    record.event.type === "subagent.step" ? [record.event.step] : []);
  assert.equal(
    storedSteps.length,
    new Set(storedSteps.map((step) => step.id)).size,
    `the stream stored a step more than once: ${JSON.stringify(storedSteps.map((step) => step.id))}`,
  );
  assert.deepEqual(
    storedSteps.filter((step) => step.kind === "assistant").map((step) => step.content),
    ["Subagent inspected the workspace and returned a concise result."],
  );
  assert.deepEqual(subagents.body[0]?.usage, {
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTokens: 20,
    outputTokens: 5,
    totalTokens: 25,
  });

  const subagentRequest = fixture.requests.find((request) =>
    request.messages?.some((message) => message.role === "system"
      && message.content?.includes("Applied subagent preset general-purpose")));
  assert.ok(subagentRequest);
  const leadRequest = fixture.requests.find((request) =>
    request.tools?.some((tool) => tool.function?.name === "task"));
  assert.ok(leadRequest);
  const leadSystemPrompt = leadRequest.messages?.find((message) => message.role === "system")?.content ?? "";
  assert.match(leadSystemPrompt, /<subagent_system>/);
  assert.match(leadSystemPrompt, /SUBAGENT MODE ACTIVE - DECOMPOSE, DELEGATE, SYNTHESIZE/);
  assert.match(leadSystemPrompt, /Maximum 10 task calls in a single model response/);
  assert.match(leadSystemPrompt, /Maximum 50 task calls for the current user request\/run/);
  assert.doesNotMatch(leadSystemPrompt, /If a selected skill defines a required subagent workflow/);
  assert.doesNotMatch(leadSystemPrompt, /Applied subagent preset general-purpose/);
  const subagentToolNames = subagentRequest.tools?.flatMap((tool) =>
    tool.function?.name ? [tool.function.name] : []) ?? [];
  assert.ok(subagentToolNames.includes("read_file"), JSON.stringify(subagentToolNames));
  assert.ok(subagentToolNames.includes("tool_search"), JSON.stringify(subagentToolNames));
  if (!onJiuwenSwarm) {
    // The built-in loop does not offer a sub-agent its own connector tools by default.
    // JiuwenSwarm additionally routes model inputs through the run's discovery registry.
    assert.equal(subagentToolNames.some((name) => name.startsWith("mcp__")), false);
    assert.equal(subagentToolNames.includes("invoke_connector"), false);
  }
  assert.equal(subagentRequest.tools?.some((tool) => tool.function?.name === "task"), false);
  assert.equal(subagentRequest.tools?.some((tool) => tool.function?.name === "update_plan"), true);
  assert.equal(subagentRequest.tools?.some((tool) => tool.function?.name === "propose_remote_job"), false);
  const subagentSystemPrompt = subagentRequest.messages?.find((message) => message.role === "system")?.content ?? "";
  assert.doesNotMatch(subagentSystemPrompt, /<subagent_system>/);
  assert.doesNotMatch(subagentSystemPrompt, /SUBAGENT MODE ACTIVE/);
  assert.match(subagentSystemPrompt, /Applied user specialist Structure reviewer/);
  assert.match(subagentSystemPrompt, /Inspect structural evidence and state any limitations/);
  assert.match(subagentSystemPrompt, /<name>code-engineer<\/name>/);
  assert.match(subagentSystemPrompt, /<name>structure-pocket-inspection<\/name>/);
  assert.doesNotMatch(subagentSystemPrompt, /# Code Engineer/);
  const subagentUserPrompt = subagentRequest.messages?.find((message) => message.role === "user")?.content ?? "";
  assert.match(subagentUserPrompt, new RegExp(`Workspace ID: ${subagents.body[0]?.handoff?.workspaceId}`));
  assert.match(subagentUserPrompt, /parent Workspace is not mounted or readable/);
  assert.match(subagentUserPrompt, /Handoff manifest visible inside your workspace: handoff\.json/);
  assert.ok(fixture.requests.some((request) => request.tools?.some((tool) => tool.function?.name === "task")));
  assert.equal(leadRequest.tools?.some((tool) => tool.function?.name === "update_plan"), true);

  const parentResultRequest = fixture.requests.find((request) =>
    request.messages?.some((message) => message.role === "tool"));
  const taskResultContent = parentResultRequest?.messages?.find((message) => message.role === "tool")?.content ?? "";
  const taskResult = JSON.parse(taskResultContent) as Record<string, unknown>;
  assert.equal(taskResult.id, subagents.body[0]?.id);
  assert.equal(taskResult.status, "completed");
  assert.equal(taskResult.turnCount, 1);
  assert.equal(taskResult.finalText, "Subagent inspected the workspace and returned a concise result.");
  assert.deepEqual(taskResult.usage, {
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputTokens: 20,
    outputTokens: 5,
    totalTokens: 25,
  });
  assert.doesNotMatch(taskResultContent, /Inspect workspace partition/);
  assert.doesNotMatch(taskResultContent, /"steps"|"prompt"/);
});

test("task timeout_seconds is a hard wall-clock budget while a subagent waits on its model", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-wall-clock-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { pauseSubagent: true, taskTimeoutSeconds: 10 });
  context.after(() => fixture.releaseSubagent());
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-wall-clock-model",
    name: "Subagent wall-clock model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent wall-clock project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent wall-clock session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const startedAt = Date.now();
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate a bounded workspace inspection." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  // The outer request includes gateway startup and the parent's final model turn.
  // Measure the child's own persisted interval below for the hard deadline.
  assert.ok(Date.now() - startedAt < 45_000, "the task should not remain blocked on the paused model");
  assert.match(stream, /"type":"run.completed"/);
  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.body[0]?.status, "timed_out");
  assert.equal(subagents.body[0]?.timeoutSeconds, 10);
  assert.match(subagents.body[0]?.error ?? "", /wall-clock timeout after 10 seconds/);
  assert.ok(fixture.requests.some((request) => request.messages?.some((message) =>
    message.role === "system" && message.content?.includes("Applied subagent preset general-purpose"))),
  "the subagent must have reached the paused model");
  const childStartedAt = Date.parse(subagents.body[0]?.createdAt ?? "");
  const childFinishedAt = Date.parse(subagents.body[0]?.finishedAt ?? "");
  assert.ok(Number.isFinite(childStartedAt) && Number.isFinite(childFinishedAt));
  assert.ok(childFinishedAt - childStartedAt < 15_000,
    "the ten-second task deadline should end the paused child promptly");
  fixture.releaseSubagent();
});

test("API does not auto-select a specialist by description for a subagent type", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-specialist-no-match-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { subagentType: "code-engineer" });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-specialist-no-match-model",
    name: "Subagent specialist no-match model",
  });
  const specialist = await jsonRequest<Specialist>(`${origin}/api/specialists`, {
    body: JSON.stringify({
      description: "code-engineer",
      instructions: "Implement code changes and report verification.",
      name: "Code implementer",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent specialist no-match project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent specialist no-match session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate code engineering work." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  assert.match(stream, /The subagent completed the delegated analysis/);

  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.response.status, 200);
  assert.equal(subagents.body.length, 1);
  assert.equal(subagents.body[0]?.input.subagentType, "code-engineer");
  assert.equal(subagents.body[0]?.input.specialistId, undefined);
  assert.equal(subagents.body[0]?.specialistId, undefined);

  const subagentRequest = fixture.requests.find((request) =>
    request.messages?.some((message) => message.role === "system"
      && message.content?.includes("Applied user specialist Code implementer")));
  assert.equal(subagentRequest, undefined);
  assert.equal(specialist.response.status, 201);
});

test("API validates subagent Brief v1 structured output before summarizing task result", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-brief-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { structuredSubagentResult: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-brief-model",
    name: "Subagent Brief model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent Brief project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent Brief session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate structured workspace inspection." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.body[0]?.input.brief?.goal, "Inspect workspace and return structured evidence");
  assert.equal(subagents.body[0]?.handoff?.privateWorkspacePath, `subagents/${subagents.body[0]?.id}`);
  assert.equal(subagents.body[0]?.resultValidation?.status, "passed");
  assert.deepEqual(subagents.body[0]?.structuredResult, { confidence: "high", summary: "Structured inspection" });

  const parentResultRequest = fixture.requests.find((request) =>
    request.messages?.some((message) => message.role === "tool"));
  const taskResultContent = parentResultRequest?.messages?.find((message) => message.role === "tool")?.content ?? "";
  if (onJiuwenSwarm) {
    // JiuwenSwarm re-injects a tool result on the next model turn inside its own wrapper (Python repr, not
    // JSON: `{'result': '...'}`), so the content the model actually saw does not JSON.parse as our own
    // task-result payload; check the same facts through the content's text and the API's own record instead.
    assert.match(taskResultContent, /"status":\s*"completed"/);
    assert.match(taskResultContent, /"summary":\s*"Structured inspection"/);
  } else {
    const taskResult = JSON.parse(taskResultContent) as Record<string, unknown>;
    assert.equal(taskResult.status, "completed");
    assert.deepEqual(taskResult.resultValidation, subagents.body[0]?.resultValidation);
    assert.deepEqual(taskResult.structuredResult, { confidence: "high", summary: "Structured inspection" });
  }
  assert.match(stream, /The subagent completed the delegated analysis/);
  assert.doesNotMatch(taskResultContent, /Inspect workspace partition/);
});

test("subagent handoff skips oversized parent files instead of failing the run setup", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-handoff-limits-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Subagent handoff limits");
  const session = await store.createSession(project.id, "Subagent handoff", { modelId: model.id });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(resolve(workspaceRoot, "small.csv"), "value\n1\n");
  await writeFile(resolve(workspaceRoot, "large.csv"), Buffer.alloc(MAX_SUBAGENT_HANDOFF_FILE_BYTES + 1, "x"));

  const handoff = await prepareSubagentHandoff(store, session.id, "subagent-limit-test", {
    description: "Inspect declared inputs",
    inputPaths: ["small.csv", "large.csv"],
    prompt: "Use the declared inputs.",
  });

  assert.deepEqual(handoff.inputPaths, ["inputs/small.csv"]);
  assert.equal(handoff.skippedInputPaths?.[0]?.path, "large.csv");
  assert.match(handoff.skippedInputPaths?.[0]?.reason ?? "", /single file size limit/);
  const childRoot = store.agentWorkspacePath(session.id, "subagent-limit-test");
  assert.equal((await readFile(resolve(childRoot, "inputs/small.csv"), "utf8")), "value\n1\n");
  const manifest = JSON.parse(await readFile(resolve(childRoot, "handoff.json"), "utf8")) as NonNullable<Subagent["handoff"]>;
  assert.equal(manifest.skippedInputPaths?.[0]?.path, "large.csv");
});

test("subagent handoff copies only declared or referenced parent files", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-handoff-selective-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Subagent handoff selective");
  const session = await store.createSession(project.id, "Subagent handoff", { modelId: model.id });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(resolve(workspaceRoot, "needed.csv"), "value\n1\n");
  await writeFile(resolve(workspaceRoot, "notneeded.csv"), "value\n3\n");
  await writeFile(resolve(workspaceRoot, "unmentioned.csv"), "value\n2\n");

  const handoff = await prepareSubagentHandoff(store, session.id, "subagent-selective-test", {
    description: "Inspect the requested workspace input",
    prompt: "Read /workspace/needed.csv and summarize it.",
  });

  assert.deepEqual(handoff.inputPaths, ["inputs/needed.csv"]);
  const childRoot = store.agentWorkspacePath(session.id, "subagent-selective-test");
  assert.equal((await readFile(resolve(childRoot, "needed.csv"), "utf8")), "value\n1\n");
  await assert.rejects(readFile(resolve(childRoot, "inputs/notneeded.csv")));
  await assert.rejects(readFile(resolve(childRoot, "inputs/unmentioned.csv")));
  await assert.rejects(readFile(resolve(workspaceRoot, "subagents/subagent-selective-test/needed.csv")));
  await writeFile(resolve(childRoot, "needed.csv"), "child changed");
  assert.equal(await readFile(resolve(workspaceRoot, "needed.csv"), "utf8"), "value\n1\n");
  const copiedProvenance = store.getWorkspaceFileProvenance(
    session.id,
    "subagents/subagent-selective-test/inputs/needed.csv",
  );
  assert.equal(copiedProvenance?.currentRevision.origin, "system");
  assert.equal(copiedProvenance?.currentRevision.originMeta?.kind, "subagent-handoff-copy");
  assert.equal(copiedProvenance?.lineage[0]?.path, "needed.csv");
  assert.equal(copiedProvenance?.lineage[0]?.session.id, session.id);
  assert.equal(copiedProvenance?.currentRevision.originMeta?.workspaceId, handoff.workspaceId);
  assert.ok(copiedProvenance?.currentRevision.originMeta?.transferId);
  const manifest = JSON.parse(await readFile(resolve(childRoot, "handoff.json"), "utf8")) as {
    availableParentInputPaths?: string[];
    parentInputPaths?: string[];
  };
  assert.deepEqual(manifest.parentInputPaths, ["needed.csv"]);
  assert.equal(manifest.availableParentInputPaths, undefined);
});

test("subagent handoff accepts /workspace paths in explicit inputPaths", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-handoff-absolute-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Absolute handoff path");
  const session = await store.createSession(project.id, "Session", {}, {}, { allowUnconfiguredModel: true });
  await writeFile(resolve(store.workspacePath(session.id), "input.txt"), "delivered");

  const handoff = await prepareSubagentHandoff(store, session.id, "absolute-child", {
    description: "Read the explicit input",
    inputPaths: ["/workspace/input.txt"],
    prompt: "Inspect the delivered input.",
  });

  assert.deepEqual(handoff.inputPaths, ["inputs/input.txt"]);
  assert.equal(await readFile(resolve(store.agentWorkspacePath(session.id, "absolute-child"), "input.txt"), "utf8"), "delivered");
});

test("subagent handoff resolves a unique nested file named in the prompt", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-handoff-basename-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Nested handoff path");
  const session = await store.createSession(project.id, "Session", {}, {}, { allowUnconfiguredModel: true });
  const parent = store.workspacePath(session.id);
  await mkdir(resolve(parent, "analysis"), { recursive: true });
  await mkdir(resolve(parent, "archive"), { recursive: true });
  await writeFile(resolve(parent, "analysis", "results.csv"), "x,y\n1,2\n");
  await writeFile(resolve(parent, "archive", "ambiguous.csv"), "old");
  await mkdir(resolve(parent, "analysis", "older"), { recursive: true });
  await writeFile(resolve(parent, "analysis", "older", "ambiguous.csv"), "new");

  const handoff = await prepareSubagentHandoff(store, session.id, "basename-child", {
    description: "Evaluate results.csv and ambiguous.csv",
    prompt: "Independently inspect results.csv and ambiguous.csv.",
  });

  assert.deepEqual(handoff.inputPaths, ["inputs/analysis/results.csv"]);
  assert.equal(await readFile(resolve(store.agentWorkspacePath(session.id, "basename-child"), "analysis", "results.csv"), "utf8"), "x,y\n1,2\n");
  await assert.rejects(readFile(resolve(store.agentWorkspacePath(session.id, "basename-child"), "archive", "ambiguous.csv")));
});

test("subagent handoff keeps both aliases on one committed source despite parent changes", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-handoff-source-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Stable handoff");
  const session = await store.createSession(project.id, "Session", {}, {}, { allowUnconfiguredModel: true });
  const parent = store.workspacePath(session.id);
  await writeFile(resolve(parent, "input.txt"), "committed input");
  const start = store.transfers.start.bind(store.transfers);
  context.mock.method(store.transfers, "start", (...args: Parameters<typeof start>) => {
    const transfer = start(...args);
    writeFileSync(resolve(parent, "input.txt"), "a later parent write");
    return transfer;
  });
  await prepareSubagentHandoff(store, session.id, "stable-child", { description: "Read input.txt", prompt: "Inspect the delivered input", inputPaths: ["input.txt"] });
  const child = store.agentWorkspacePath(session.id, "stable-child");
  assert.equal(await readFile(resolve(child, "inputs/input.txt"), "utf8"), "committed input");
  assert.equal(await readFile(resolve(child, "input.txt"), "utf8"), "committed input");
  assert.equal(await readFile(resolve(parent, "input.txt"), "utf8"), "a later parent write");
  const jobs = store.transfers.list({ sessionId: session.id, agentId: "main" });
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0]?.progress.map(({ targetPath, state }) => [targetPath, state]),
    [["inputs/input.txt", "completed"], ["input.txt", "completed"]]);
  const revision = store.getWorkspaceFileProvenance(session.id, "subagents/stable-child/input.txt")!.currentRevision;
  assert.equal(revision.contentHash, jobs[0]?.progress[0]?.sha256);
  assert.equal(revision.originMeta?.sourceSnapshotId, jobs[0]?.sourceSnapshotId);
  await writeFile(resolve(child, "input.txt"), "child write");
  assert.equal(await readFile(resolve(child, "inputs/input.txt"), "utf8"), "committed input");
});

test("subagent handoff keeps a committed audit copy after a mirror conflict", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-handoff-conflict-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  await store.load();
  const project = await store.createProject("Handoff conflict");
  const session = await store.createSession(project.id, "Session", {}, {}, { allowUnconfiguredModel: true });
  const parent = store.workspacePath(session.id);
  await mkdir(resolve(parent, "inputs"));
  await writeFile(resolve(parent, "data.txt"), "first input");
  await writeFile(resolve(parent, "inputs/data.txt"), "second input");
  await writeFile(resolve(parent, "later.txt"), "later input");

  const id = "conflict-child";
  const handoff = await prepareSubagentHandoff(store, session.id, id, {
    description: "Use inputs", prompt: "Inspect the files", inputPaths: ["data.txt", "inputs/data.txt", "later.txt"],
  });
  assert.deepEqual(handoff.inputPaths, ["inputs/data.txt", "inputs/later.txt"]);
  assert.match(handoff.skippedInputPaths?.[0]?.reason ?? "", /Workspace file already exists/);
  const root = store.agentWorkspacePath(session.id, id);
  assert.equal(await readFile(resolve(root, "inputs/data.txt"), "utf8"), "first input");
  assert.equal(await readFile(resolve(root, "inputs/inputs/data.txt"), "utf8"), "second input");
  const auditCopy = store.getWorkspaceFileProvenance(session.id, `subagents/${id}/inputs/inputs/data.txt`);
  const transfer = store.transfers.list({ sessionId: session.id, agentId: "main" }).find(({ state }) => state === "partial");
  assert.ok(transfer);
  assert.equal(auditCopy?.currentRevision.originMeta?.transferId, transfer.id);
  assert.deepEqual(transfer.progress.map(({ state }) => state), ["completed", "failed"]);
});

test("subagent handoff does not implicitly copy the only parent file", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-handoff-no-default-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Subagent handoff no default");
  const session = await store.createSession(project.id, "Subagent handoff", { modelId: model.id });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(resolve(workspaceRoot, "mmc5.csv"), "time,status\n1,0\n");

  const handoff = await prepareSubagentHandoff(store, session.id, "subagent-no-default-test", {
    description: "Analyze the provided CSV.",
    prompt: "Run the requested analysis.",
  });

  assert.deepEqual(handoff.inputPaths, []);
  const childRoot = store.agentWorkspacePath(session.id, "subagent-no-default-test");
  await assert.rejects(readFile(resolve(childRoot, "inputs/mmc5.csv")));
  await assert.rejects(readFile(resolve(childRoot, "mmc5.csv")));
  const manifest = JSON.parse(await readFile(resolve(childRoot, "handoff.json"), "utf8")) as {
    parentInputPaths?: string[];
  };
  assert.deepEqual(manifest.parentInputPaths, []);
});

test("subagent handoff preserves copied input snapshots for audit", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-handoff-audit-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  store.setAvailableSkillIds([]);
  await store.load();
  const model = await store.createModel({ apiToken: "test", baseUrl: "https://models.example.test/v1", model: "test", name: "Test" });
  const project = await store.createProject("Subagent handoff audit");
  const session = await store.createSession(project.id, "Subagent handoff", { modelId: model.id });
  const workspaceRoot = store.workspacePath(session.id);
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(resolve(workspaceRoot, "needed.csv"), "value\n1\n");

  const handoff = await prepareSubagentHandoff(store, session.id, "subagent-cleanup-test", {
    description: "Inspect declared input",
    inputPaths: ["needed.csv"],
    prompt: "Use the declared input.",
  });
  const childRoot = store.agentWorkspacePath(session.id, "subagent-cleanup-test");
  assert.equal((await readFile(resolve(childRoot, "inputs/needed.csv"), "utf8")), "value\n1\n");
  assert.equal((await readFile(resolve(childRoot, "needed.csv"), "utf8")), "value\n1\n");
  assert.ok(JSON.parse(await readFile(resolve(childRoot, "handoff.json"), "utf8")));
});

test("API fails subagents when structured output fails schema validation", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-brief-invalid-schema-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, {
    structuredSubagentOutput: "{\"summary\":\"Structured inspection\"}",
    structuredSubagentResult: true,
  });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-brief-invalid-schema-model",
    name: "Subagent Brief invalid schema model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent Brief invalid schema project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent Brief invalid schema session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate structured workspace inspection." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  await run.text();
  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.body[0]?.status, "failed");
  assert.equal(subagents.body[0]?.resultValidation?.status, "failed");
  assert.match(subagents.body[0]?.error ?? "", /result validation failed/);
  assert.equal(subagents.body[0]?.structuredResult, undefined);
  assert.equal(subagents.body[0]?.rawStructuredResult, "{\"summary\":\"Structured inspection\"}");

  const parentResultRequest = fixture.requests.find((request) =>
    request.messages?.some((message) => message.role === "tool"));
  const taskResultContent = parentResultRequest?.messages?.find((message) => message.role === "tool")?.content ?? "";
  if (onJiuwenSwarm) {
    // See the equivalent check above: JiuwenSwarm re-wraps a tool result (Python repr, not JSON) before
    // handing it to the model on the next turn, so match the facts as text instead of JSON.parse-ing it.
    assert.match(taskResultContent, /"status":\s*"failed"/);
    assert.match(taskResultContent, /"rawStructuredResult":\s*"\{\\\\"summary\\\\":\\\\"Structured inspection\\\\"\}"/);
  } else {
    const taskResult = JSON.parse(taskResultContent) as Record<string, unknown>;
    assert.equal(taskResult.status, "failed");
    assert.equal(taskResult.structuredResult, undefined);
    assert.equal(taskResult.rawStructuredResult, "{\"summary\":\"Structured inspection\"}");
    assert.equal((taskResult.resultValidation as { status?: string } | undefined)?.status, "failed");
  }
});

test("API preserves raw subagent structured output when final JSON parsing fails", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-brief-raw-output-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, {
    structuredSubagentOutput: "analysis complete but no final json",
    structuredSubagentResult: true,
  });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-brief-raw-output-model",
    name: "Subagent Brief raw output model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent Brief raw output project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent Brief raw output session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate structured workspace inspection." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  await run.text();
  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.body[0]?.status, "failed");
  assert.equal(subagents.body[0]?.resultValidation?.status, "failed");
  assert.equal(subagents.body[0]?.rawStructuredResult, "analysis complete but no final json");

  const parentResultRequest = fixture.requests.find((request) =>
    request.messages?.some((message) => message.role === "tool"));
  const taskResultContent = parentResultRequest?.messages?.find((message) => message.role === "tool")?.content ?? "";
  if (onJiuwenSwarm) {
    // See the equivalent check above: JiuwenSwarm re-wraps a tool result (Python repr, not JSON) before
    // handing it to the model on the next turn, so match the facts as text instead of JSON.parse-ing it.
    assert.match(taskResultContent, /"status":\s*"failed"/);
    assert.match(taskResultContent, /analysis complete but no final json/);
  } else {
    const taskResult = JSON.parse(taskResultContent) as Record<string, unknown>;
    assert.equal(taskResult.status, "failed");
    assert.equal(taskResult.rawStructuredResult, "analysis complete but no final json");
  }
});

test("API repairs failed subagent structured JSON output in-turn when subsequent response satisfies schema", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-brief-repair-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, {
    structuredSubagentOutputs: [
      "Here is prose that breaks raw JSON parsing",
      "{\"summary\":\"Structured inspection\",\"confidence\":\"high\"}",
    ],
    structuredSubagentResult: true,
  });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-brief-repair-model",
    name: "Subagent Brief repair model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent Brief repair project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent Brief repair session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate structured workspace inspection." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  await run.text();
  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.body.length, 1);
  assert.equal(subagents.body[0]?.status, "completed");
  assert.equal(subagents.body[0]?.resultValidation?.status, "passed");
  assert.deepEqual(subagents.body[0]?.structuredResult, { confidence: "high", summary: "Structured inspection" });
});

test("API PATCH endpoint updates a non-running subagent brief and rejects running updates", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-brief-patch-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { pauseSubagent: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-brief-patch-model",
    name: "Subagent brief patch model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent brief patch project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent brief patch session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  // Start a run; the subagent pauses while running so we can probe PATCH 409.
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate a paused workspace inspection." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  await fixture.subagentStarted;

  let running: Subagent | undefined;
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const current = await jsonRequest<Subagent[]>(
      `${origin}/api/sessions/${session.body.id}/subagents`,
      { headers: authorization },
    );
    running = current.body.find((subagent) => subagent.status === "running");
    if (running) break;
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 25));
  }
  assert.ok(running, "expected a running subagent before completion");

  const conflict = await fetch(`${origin}/api/sessions/${session.body.id}/subagents/${running!.id}/brief`, {
    body: JSON.stringify({
      brief: {
        collaborationRules: ["Work independently"],
        constraints: ["Use only provided inputs"],
        goal: "Revised goal while running",
        outputRequirements: ["Return findings"],
      },
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /is running/);

  fixture.releaseSubagent();
  await run.text();
  const completed = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  const target = completed.body.find((subagent) => subagent.id === running!.id);
  assert.ok(target, "expected the subagent to persist after completion");
  assert.equal(target!.status, "completed");

  // After completion, PATCH succeeds and the server forces version to auto-increment
  // from 0 (no prior brief) to 1, ignoring the client-supplied version.
  const patched = await jsonRequest<Subagent>(
    `${origin}/api/sessions/${session.body.id}/subagents/${target!.id}/brief`,
    {
      body: JSON.stringify({
        brief: {
          collaborationRules: ["Work independently", "Surface limitations"],
          constraints: ["Use only provided inputs", "Cite file paths"],
          goal: "Revised workspace inspection",
          outputJsonSchema: {
            additionalProperties: false,
            properties: { summary: { type: "string" } },
            required: ["summary"],
            type: "object",
          },
          outputRequirements: ["Return a summary field"],
          version: 99,
        },
      }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "PATCH",
    },
  );
  assert.equal(patched.response.status, 200);
  assert.equal(patched.body.input.brief?.version, 1);
  assert.equal(patched.body.input.brief?.goal, "Revised workspace inspection");
  assert.deepEqual(patched.body.input.brief?.constraints, ["Use only provided inputs", "Cite file paths"]);
  assert.ok(patched.body.steps.some((step) => step.kind === "system" && /Brief updated to v1/.test(step.content)));

  // A second PATCH increments again to v2, proving the version chain is tracked server-side.
  const repatched = await jsonRequest<Subagent>(
    `${origin}/api/sessions/${session.body.id}/subagents/${target!.id}/brief`,
    {
      body: JSON.stringify({
        brief: {
          collaborationRules: ["Work independently"],
          constraints: ["Use only provided inputs"],
          goal: "Further revised inspection",
          outputRequirements: ["Return findings"],
        },
      }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "PATCH",
    },
  );
  assert.equal(repatched.response.status, 200);
  assert.equal(repatched.body.input.brief?.version, 2);
  assert.equal(repatched.body.input.brief?.goal, "Further revised inspection");
  assert.ok(repatched.body.steps.some((step) => step.kind === "system" && /Brief updated to v2/.test(step.content)));

  const reloaded = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(reloaded.body.find((subagent) => subagent.id === target!.id)?.input.brief?.version, 2);

  // Unknown subagent id returns 404.
  const missing = await fetch(`${origin}/api/sessions/${session.body.id}/subagents/missing-id/brief`, {
    body: JSON.stringify({
      brief: {
        collaborationRules: ["x"],
        constraints: ["x"],
        goal: "x",
        outputRequirements: ["x"],
      },
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(missing.status, 404);

  // Invalid brief (empty goal) returns 400.
  const invalid = await fetch(`${origin}/api/sessions/${session.body.id}/subagents/${target!.id}/brief`, {
    body: JSON.stringify({
      brief: {
        collaborationRules: ["x"],
        constraints: ["x"],
        goal: "   ",
        outputRequirements: ["x"],
      },
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(invalid.status, 400);
});

test("manual subagent permission requests use the outer SSE sink and refresh the shared epoch", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-permission-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { subagentUsesPython: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-permission-model",
    name: "Subagent permission model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent permission project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous", modelId: model.id, title: "Subagent permission session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate a Python permission check." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  assert.ok(run.body);
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  let stream = "";
  let permissionRequestId: string | undefined;
  while (!permissionRequestId) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "run ended before the subagent permission request");
    stream += decoder.decode(chunk.value, { stream: true });
    const completed = stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2));
    const required = parseSseEvents(completed).find((event) => event.type === "permission.required");
    permissionRequestId = (required?.request as { id?: string } | undefined)?.id;
  }
  const decision = await jsonRequest<{ permissionEpoch: PermissionEpoch }>(
    `${origin}/api/permission-requests/${permissionRequestId}/decision`,
    {
      body: JSON.stringify({ decision: "allow_matching" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(decision.response.status, 200);
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }
  stream += decoder.decode();

  assert.equal(parseSseEvents(stream).filter((event) => event.type === "permission.required").length, 1);
  assert.equal(parseSseEvents(stream).filter((event) => event.type === "permission.resolved").length, 1);
  assert.match(stream, /"type":"subagent.updated"/);
  assert.match(stream, /"type":"run.completed"/);
  const runId = (parseSseEvents(stream).find((event) => event.type === "run.started")?.runId as string | undefined);
  assert.ok(runId);
  const replay = await listRunEvents(origin, session.body.id, runId);
  assert.ok(replay.some((record) => record.event.type === "permission.required"));
  assert.ok(replay.some((record) =>
    record.event.type === "permission.resolved" && record.event.request.state === "allowed"));
  assert.ok(replay.some((record) =>
    record.event.type === "assistant.delta" || record.event.type === "assistant.thinking.delta"
    || record.event.type === "assistant.snapshot" || record.event.type === "assistant.thinking.snapshot"));
  const executions = await jsonRequest<ExecutionRun[]>(
    `${origin}/api/sessions/${session.body.id}/execution-runs`,
    { headers: authorization },
  );
  assert.equal(executions.body.length, 1);
  assert.equal(executions.body[0]?.permissionEpochId, decision.body.permissionEpoch.id);
});

test("switching an active run to always-allow resolves its pending subagent action", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-active-always-allow-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { subagentUsesPython: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "active-always-allow-model",
    name: "Active always-allow model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Active always-allow project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({
      approvalMode: "ask_for_dangerous",
      modelId: model.id,
      title: "Active always-allow session",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate Python and continue after the policy changes." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.ok(run.body);
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  let stream = "";
  let permissionRequestId: string | undefined;
  while (!permissionRequestId) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "run ended before the permission request");
    stream += decoder.decode(chunk.value, { stream: true });
    const completed = stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2));
    const required = parseSseEvents(completed).find((event) => event.type === "permission.required");
    permissionRequestId = (required?.request as { id?: string } | undefined)?.id;
  }
  const changed = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ approvalMode: "always_allow" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(changed.response.status, 200);
  assert.equal(changed.body.approvalMode, "always_allow");
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }
  stream += decoder.decode();
  assert.match(stream, /"type":"run.completed"/);
  // The switch and the run's own poll both resolve this request; the stream
  // carries the resolution once.
  assert.equal(
    stream.match(/"type":"permission\.resolved"/g)?.length,
    1,
    "the decision is published once even though two paths record it",
  );
  const requests = await jsonRequest<PermissionRequest[]>(
    `${origin}/api/permission-requests?sessionId=${encodeURIComponent(session.body.id)}`,
    { headers: authorization },
  );
  assert.equal(requests.body.find((request) => request.id === permissionRequestId)?.state, "allowed");
  const grants = await jsonRequest<PermissionGrant[]>(`${origin}/api/permission-grants`, {
    headers: authorization,
  });
  assert.deepEqual(grants.body, []);
  const authorizations = await jsonRequest<PermissionAuthorization[]>(
    `${origin}/api/sessions/${session.body.id}/permission-authorizations`,
    { headers: authorization },
  );
  assert.equal(authorizations.body.length, 1);
  assert.equal(authorizations.body[0]?.source, "always_allow");
});

test("a decision recorded outside a run's wait reaches the replay it is reloaded from", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-permission-replay-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const modelServer = await startTextModel(context);
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { baseUrl: modelServer.baseUrl });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Permission replay" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Permission replay" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const answer = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Summarize the paper" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(answer.status, 200);
  await answer.text();
  const runs = await jsonRequest<SessionRun[]>(`${origin}/api/sessions/${session.body.id}/runs`, {
    headers: authorization,
  });
  const runId = runs.body.at(-1)!.id;

  // The shape of an artifact download: raised inside the run, decided later
  // from the Session's authorization card, with no poll inside the run that
  // would notice the answer and publish it.
  const created = await jsonRequest<{ allowed: boolean; request?: PermissionRequest }>(
    `${origin}/api/sessions/${session.body.id}/permission-requests`,
    {
      body: JSON.stringify({
        action: "artifact_download",
        executionId: runId,
        resource: "artifact:biorxiv:10.1101/2025.04.16.649149:v2:pdf",
        summary: "Download biorxiv-2025.04.16.649149-v2.pdf",
      }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(created.response.status, 201);
  const requestId = created.body.request?.id;
  assert.ok(requestId);
  const before = await listRunEvents(origin, session.body.id, runId);
  assert.ok(!before.some((record) => record.event.type === "permission.resolved"
    && record.event.request.id === requestId), "the fixture starts with no resolution on the stream");

  const decision = await jsonRequest(`${origin}/api/permission-requests/${requestId}/decision`, {
    body: JSON.stringify({ decision: "allow_once" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(decision.response.status, 200);

  const replay = await listRunEvents(origin, session.body.id, runId);
  const resolutions = replay.filter((record) => record.event.type === "permission.resolved"
    && record.event.request.id === requestId);
  assert.equal(resolutions.length, 1, "the resolution reaches the replay exactly once");
  assert.equal(resolutions[0]!.event.type === "permission.resolved" && resolutions[0]!.event.request.state, "allowed");
});

test("concurrent permission decisions serialize and return an authoritative conflict", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-permission-conflict-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const created = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Permission conflict" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const createPermission = async (summary: string) => jsonRequest<{
    allowed: boolean;
    request?: PermissionRequest;
  }>(`${origin}/api/sessions/${created.body.firstSession.id}/permission-requests`, {
    body: JSON.stringify({ action: "code", resource: "workspace-code", summary }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const first = await createPermission("Run Python");
  const second = await createPermission("Run shell");
  assert.equal(first.response.status, 201);
  assert.equal(second.response.status, 201);
  assert.ok(first.body.request && second.body.request);

  const decide = (requestId: string) => fetch(`${origin}/api/permission-requests/${requestId}/decision`, {
    body: JSON.stringify({ decision: "allow_matching" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const responses = await Promise.all([decide(first.body.request.id), decide(second.body.request.id)]);
  assert.deepEqual(responses.map((response) => response.status).toSorted(), [200, 409]);
  const bodies = await Promise.all(responses.map(async (response) => ({
    body: await response.json() as ApiError | PermissionDecisionResult,
    status: response.status,
  })));
  const success = bodies.find((item) => item.status === 200)?.body as PermissionDecisionResult | undefined;
  const conflict = bodies.find((item) => item.status === 409)?.body as ApiError | undefined;
  assert.equal(success?.resolvedRequests.length, 2, "allow-matching resolves both pending requests exactly once");
  assert.equal(conflict?.code, "PERMISSION_ALREADY_RESOLVED");
  assert.equal((conflict?.details?.request as PermissionRequest | undefined)?.state, "allowed");

  const grants = await jsonRequest<PermissionGrant[]>(`${origin}/api/permission-grants`, { headers: authorization });
  assert.equal(grants.body.length, 1, "the stale second click does not create another standing grant");
  const requests = await jsonRequest<PermissionRequest[]>(
    `${origin}/api/permission-requests?sessionId=${created.body.firstSession.id}`,
    { headers: authorization },
  );
  assert.deepEqual(requests.body.map((request) => request.state), ["allowed", "allowed"]);
});

/**
 * #1765: the expired card is deliberately left on screen, which makes a late
 * decision reachable. The guarantee that has to hold is that such a decision
 * grants nothing — `allow_matching` most of all, because it would write a
 * Session-wide grant for a run that had already given up and so widen every
 * later run. Proven on the real timeout path rather than a hand-set state.
 */
test("an expired request refuses every late decision and writes no grant", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-permission-expired-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "test-token",
    baseUrl: "https://models.example.test/v1",
    model: "test-model",
    name: "Test model",
  });
  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Permission expired");
  const session = await store.createSession(project.id, "Permission expired");
  const run = await store.createSessionRun({
    prompt: "Wait for permission",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.updateSessionRunStatus(session.id, run.id, "running", { startedAt: new Date().toISOString() });
  const pending = await store.requestPermission(session.id, "code", "workspace-code", "Run Python", {
    executionId: run.id,
    waitTimeoutMs: 1500,
  });
  if (pending.allowed) throw new Error("Expected a pending permission request");
  // The wait running out is what leaves the request `expired`.
  await assert.rejects(
    waitForPermissionDecision(store, pending.request, 10, undefined, {
      emit: () => {},
      runId: run.id,
      sessionId: session.id,
    }),
    /Permission wait timed out/,
  );

  // Every answer, not just one: a card with three buttons is three ways in.
  for (const decision of ["allow_once", "allow_matching", "deny"] as const) {
    await assert.rejects(
      store.decidePermissionRequest(pending.request.id, decision),
      (error: unknown) => error instanceof PermissionRequestExpiredError,
      `${decision} must be refused on an expired request`,
    );
  }
  // The decisive assertion: no standing grant was written by any of them.
  assert.deepEqual(store.listPermissionGrants(), [], "an expired request must not write a Session-wide grant");
  assert.equal(store.getPermissionRequest(pending.request.id)?.state, "expired");
});

/**
 * A model that runs Python through run_shell twice and then answers. Both calls are governed
 * `code` privileges, so the pair is what an approval-mode switch made between
 * them has to act on. `pauseBeforeSecondCall` holds the second turn until the
 * test releases it, which is the window a test needs when the first call was
 * auto-allowed and nothing else would stop the run.
 */
async function startTwoPythonCallModel(
  context: TestContext,
  options: { pauseBeforeSecondCall?: boolean } = {},
): Promise<{ baseUrl: string; releaseSecondCall: () => void }> {
  let releaseSecondCall = () => {};
  const secondCallGate = new Promise<void>((resolveGate) => {
    releaseSecondCall = () => resolveGate();
  });
  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: Array<{ role?: string }> };
    const toolResultCount = body.messages?.filter((message) => message.role === "tool").length ?? 0;
    if (toolResultCount === 1 && options.pauseBeforeSecondCall) await secondCallGate;
    const completionId = `chatcmpl-approval-toggle-${toolResultCount}`;
    const delta = toolResultCount >= 2
      ? { content: "Both Python steps finished.", role: "assistant" }
      : {
          role: "assistant",
          tool_calls: [{
            function: {
              arguments: JSON.stringify({ command: pythonCommand(`print("step ${toolResultCount + 1}")`) }),
              name: "run_shell",
            },
            id: `call-python-${toolResultCount + 1}`,
            index: 0,
            type: "function",
          }],
        };
    const responseChunk = {
      choices: [{ delta, finish_reason: null, index: 0 }],
      created: 1,
      id: completionId,
      model: "approval-toggle-model",
      object: "chat.completion.chunk",
    };
    const finish = {
      choices: [{ delta: {}, finish_reason: toolResultCount >= 2 ? "stop" : "tool_calls", index: 0 }],
      created: 1,
      id: completionId,
      model: "approval-toggle-model",
      object: "chat.completion.chunk",
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify(responseChunk)}\n\n`);
    response.write(`data: ${JSON.stringify(finish)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => {
    modelServer.close(() => resolveClose());
    modelServer.closeAllConnections();
  }));
  return {
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`,
    releaseSecondCall,
  };
}

test("switching to always-allow during a run stops asking for the tool calls that follow", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-toggle-to-always-allow-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startTwoPythonCallModel(context);
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "approval-toggle-model",
    name: "Approval toggle model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Approval toggle project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous", modelId: model.id, title: "Toggle to always allow" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Run two Python steps." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.ok(run.body);
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  let stream = "";
  let permissionRequestId: string | undefined;
  while (!permissionRequestId) {
    const chunk = await reader.read();
    assert.equal(
      chunk.done,
      false,
      `run ended before the first tool asked for permission — ${sseDiagnostics(parseSseEvents(stream))}`,
    );
    stream += decoder.decode(chunk.value, { stream: true });
    const completed = stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2));
    const required = parseSseEvents(completed).find((event) => event.type === "permission.required");
    permissionRequestId = (required?.request as { id?: string } | undefined)?.id;
  }

  const changed = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ approvalMode: "always_allow" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(changed.response.status, 200);
  assert.equal(changed.body.approvalMode, "always_allow");
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }
  stream += decoder.decode();
  assert.ok(
    /"type":"run\.completed"/.test(stream),
    `the run must reach run.completed — ${sseDiagnostics(parseSseEvents(stream))}`,
  );

  const events = parseSseEvents(stream);
  // This case has failed on CI as a bare "1 !== 2". The authorizations are read
  // before the first count assertion — a read-only GET — so every assertion
  // below can name the stream and the permission records it disagreed with.
  const authorizations = await jsonRequest<PermissionAuthorization[]>(
    `${origin}/api/sessions/${session.body.id}/permission-authorizations`,
    { headers: authorization },
  );
  const diagnostics = `${sseDiagnostics(events)} ${authorizationDiagnostics(authorizations.body)}`;
  assert.equal(
    events.filter((event) => event.type === "tool.completed").length,
    2,
    `both Python calls must have run — ${diagnostics}`,
  );
  assert.equal(
    events.filter((event) => event.type === "permission.required").length,
    1,
    `only the call made before the switch may ask — ${diagnostics}`,
  );
  assert.equal(
    authorizations.body.length,
    2,
    `each Python call must record one authorization — ${diagnostics}`,
  );
  const unprompted = authorizations.body.filter((record) => !record.permissionRequestId);
  assert.equal(
    unprompted.length,
    1,
    `the call after the switch must not go through a request — ${diagnostics}`,
  );
  assert.equal(unprompted[0]?.source, "always_allow", `unprompted authorization source — ${diagnostics}`);
  assert.equal(unprompted[0]?.approvalMode, "always_allow", `unprompted authorization mode — ${diagnostics}`);

  // The switch is auditable from the run's own persisted timeline, so a reload
  // replays it rather than depending on the live stream.
  const runId = parseSseEvents(stream).find((event) => event.type === "run.started")?.runId as string | undefined;
  assert.ok(runId);
  const replay = await listRunEvents(origin, session.body.id, runId);
  const recorded = replay.filter((record) => record.event.type === "session.approval_mode.changed");
  assert.equal(recorded.length, 1);
  assert.deepEqual(
    recorded[0]?.event.type === "session.approval_mode.changed"
      ? { approvalMode: recorded[0].event.approvalMode, previousApprovalMode: recorded[0].event.previousApprovalMode }
      : undefined,
    { approvalMode: "always_allow", previousApprovalMode: "ask_for_dangerous" },
  );

  // Re-selecting the mode already in force is not a policy change and must not
  // leave a second audit entry.
  const unchanged = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ approvalMode: "always_allow" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(unchanged.response.status, 200);
  const replayAgain = await listRunEvents(origin, session.body.id, runId);
  assert.equal(
    replayAgain.filter((record) => record.event.type === "session.approval_mode.changed").length,
    1,
  );

  // A switch made between runs is still audited: it lands on the Session's
  // newest run, which is the timeline a reload shows.
  const tightened = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(tightened.response.status, 200);
  const afterIdleSwitch = (await listRunEvents(origin, session.body.id, runId))
    .filter((record) => record.event.type === "session.approval_mode.changed");
  assert.equal(afterIdleSwitch.length, 2);
  const idleSwitch = afterIdleSwitch.at(-1)?.event;
  assert.equal(
    idleSwitch?.type === "session.approval_mode.changed" ? idleSwitch.approvalMode : undefined,
    "ask_for_dangerous",
  );
});

test("a run whose authorization wait expires fails with the question named instead of finishing", async (context) => {
  // The acceptance criterion for #1765, end to end: nobody answers, so the run
  // must stop and say what it stopped on.
  //
  // The loop this pins closed is worth stating, because every part of it was
  // individually reasonable: the wait throws, `ToolRegistry.executeRegistered`
  // turns any thrown tool into an `isError` result, the model reads "denied"
  // and keeps working, and the run reaches `completed` — a finished turn that
  // reports work it never did, under a transcript claiming it ended on an
  // unanswered question. The error is marked fatal so it escapes that absorber;
  // this asserts the consequence rather than the mechanism.
  const tempRoot = resolve(process.cwd(), ".tmp", `api-permission-wait-expiry-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  // Short enough to keep the case quick, long enough that the request is still
  // pending when the wait starts polling.
  const { origin } = await startTestApi(context, tempRoot, undefined, { permissionWaitTimeoutMs: 400 });
  const fixture = await startTwoPythonCallModel(context);
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "approval-toggle-model",
    name: "Approval toggle model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Permission wait expiry" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous", modelId: model.id, title: "Wait expiry" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Run two Python steps." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.ok(run.body);
  // Nothing decides the request: the whole point is that nobody answers.
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  let stream = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }
  stream += decoder.decode();
  const events = parseSseEvents(stream);
  const diagnostics = sseDiagnostics(events);

  // The run ends. `run.completed` here would be the bug: the Python step never
  // ran, so a completed turn would report work that did not happen.
  assert.ok(
    events.some((event) => event.type === "run.failed"),
    `the run must fail rather than finish — ${diagnostics}`,
  );
  assert.ok(
    !events.some((event) => event.type === "run.completed"),
    `an unanswered authorization must not end in run.completed — ${diagnostics}`,
  );
  // The failure is attributed to the wait rather than to a generic failure, so
  // the sentence the reader gets names the limit and the way out.
  const failed = events.find((event) => event.type === "run.failed");
  assert.equal(failed?.errorCode, "timeout", `failure code — ${diagnostics}`);
  assert.match(String(failed?.error), /permission wait timed out after \d+ ms/i);

  // The tool began and then stopped at the authorization, so it must never
  // complete: `tool.started` is expected — the request is raised from inside the
  // tool — while `tool.completed` and `tool.output` are the two records that
  // would mean the command actually ran. The distinction is the whole point:
  // the run stopped at the question rather than working around it.
  assert.equal(
    events.filter((event) => event.type === "tool.completed" || event.type === "tool.output").length,
    0,
    `the tool may not run past the authorization it never got — ${diagnostics}`,
  );
  assert.equal(
    events.filter((event) => event.type === "permission.required").length,
    1,
    `exactly one question was asked — ${diagnostics}`,
  );

  // The persisted record carries the attribution, and carries it only now —
  // the terminal transition — which is what makes the transcript's sentence
  // true rather than a claim written while the run was still going.
  const runId = events.find((event) => event.type === "run.started")?.runId as string | undefined;
  assert.ok(runId, `the run must name itself — ${diagnostics}`);
  const runs = await jsonRequest<Array<{ endedOn?: Record<string, unknown>; error?: string; id: string; status: string }>>(
    `${origin}/api/sessions/${session.body.id}/runs`,
    { headers: authorization },
  );
  const stored = runs.body.find((candidate) => candidate.id === runId);
  assert.ok(stored, `the run must be persisted — ${diagnostics}`);
  assert.equal(stored.status, "failed", `persisted run status — ${diagnostics}`);
  assert.deepEqual(stored.endedOn, {
    action: "code",
    kind: "permission",
    outcome: "expired",
    requestId: stored.endedOn?.requestId,
    resource: "workspace-code",
    waitTimeoutMs: 400,
  });
  assert.equal(typeof stored.endedOn?.requestId, "string");

  // And the question itself is retired rather than withdrawn: the card stays in
  // the transcript as the record of what was asked, and refuses late answers.
  const requests = await jsonRequest<Array<{ state: string }>>(
    `${origin}/api/permission-requests?sessionId=${session.body.id}`,
    { headers: authorization },
  );
  assert.equal(requests.body.length, 1, `one authorization was asked — ${diagnostics}`);
  assert.equal(requests.body[0]?.state, "expired");
});

test("the JiuwenSwarm backend ends the run on an expired authorization too", { tags: ["swarm:required"] }, async (context) => {
  // The case above proves the native loop. This one proves the *default*
  // backend, and it exists because proving only the first was wrong (#1765).
  //
  // The native loop absorbs a tool failure in the tool registry, so marking the
  // error fatal was enough there. JiuwenSwarm has two more absorbers of its
  // own, both of which turn a failure into data the model continues from:
  // `answerApproval` answered an expired wait with "deny" — a *decision*, so the
  // adapter resumed and the run could still complete — and the bridge's
  // dispatch catch rewrote any rejection into a TOOL_DISPATCH_FAILED result.
  // Neither reads the registry's marker. A fix verified on the native loop alone
  // therefore left the shipped configuration behaving exactly as the bug
  // described, which is what this pins.
  //
  // Declaring `swarm:required` is what puts this case on that backend: the
  // shared runner exports SCIENCE_AGENT_EXECUTOR for the group that declares it.
  const tempRoot = resolve(process.cwd(), ".tmp", `api-swarm-permission-wait-expiry-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  // Short enough to keep the case quick; the request is raised from inside the
  // tool, so it is already pending when the wait begins polling.
  const { origin } = await startTestApi(context, tempRoot, undefined, { permissionWaitTimeoutMs: 400 });
  const fixture = await startTwoPythonCallModel(context);
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "approval-toggle-model",
    name: "Approval toggle model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Swarm permission wait expiry" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous", modelId: model.id, title: "Swarm wait expiry" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Run two Python steps." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.ok(run.body);
  // Nobody answers: that is the condition under test, not an oversight.
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  let stream = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }
  stream += decoder.decode();
  const events = parseSseEvents(stream);
  const diagnostics = sseDiagnostics(events);

  // `run.completed` is the bug this whole change is about: the Python step never
  // ran, so a completed turn is a report of work that did not happen.
  assert.ok(
    events.some((event) => event.type === "run.failed"),
    `the run must fail rather than finish on JiuwenSwarm — ${diagnostics}`,
  );
  assert.ok(
    !events.some((event) => event.type === "run.completed"),
    `an unanswered authorization must not end in run.completed — ${diagnostics}`,
  );
  // Same attribution as the native loop, from the same thrown error: the answer
  // is not "cancelled" (the run was not torn down) and not a tool result.
  const failed = events.find((event) => event.type === "run.failed");
  assert.equal(failed?.errorCode, "timeout", `failure code — ${diagnostics}`);
  assert.match(String(failed?.error), /permission wait timed out after \d+ ms/i);

  // The tool stopped at the question. `tool.started` is expected — the request
  // is raised from inside the call — while `tool.completed` and `tool.output`
  // are the records that would mean the command actually ran.
  assert.equal(
    events.filter((event) => event.type === "tool.completed" || event.type === "tool.output").length,
    0,
    `the tool may not run past the authorization it never got — ${diagnostics}`,
  );
  assert.equal(
    events.filter((event) => event.type === "permission.required").length,
    1,
    `exactly one question was asked — ${diagnostics}`,
  );

  // Persisted at the terminal transition, and naming what it stopped on. This
  // is the half that `answerApproval` answering "deny" used to erase: with a
  // decision recorded, the run reached its own ending and never wrote this.
  const runId = events.find((event) => event.type === "run.started")?.runId as string | undefined;
  assert.ok(runId, `the run must name itself — ${diagnostics}`);
  const runs = await jsonRequest<Array<{ endedOn?: Record<string, unknown>; error?: string; id: string; status: string }>>(
    `${origin}/api/sessions/${session.body.id}/runs`,
    { headers: authorization },
  );
  const stored = runs.body.find((candidate) => candidate.id === runId);
  assert.ok(stored, `the run must be persisted — ${diagnostics}`);
  assert.equal(stored.status, "failed", `persisted run status — ${diagnostics}`);
  assert.deepEqual(stored.endedOn, {
    action: "code",
    kind: "permission",
    outcome: "expired",
    requestId: stored.endedOn?.requestId,
    resource: "workspace-code",
    waitTimeoutMs: 400,
  });
  assert.equal(typeof stored.endedOn?.requestId, "string");

  // Retired, not withdrawn: the card stays as the record of what was asked.
  const requests = await jsonRequest<Array<{ state: string }>>(
    `${origin}/api/permission-requests?sessionId=${session.body.id}`,
    { headers: authorization },
  );
  assert.equal(requests.body.length, 1, `one authorization was asked — ${diagnostics}`);
  assert.equal(requests.body[0]?.state, "expired");
});

test("switching to ask during a run stops the tool calls that follow for approval", { tags: ["swarm:required"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-toggle-to-ask-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startTwoPythonCallModel(context, { pauseBeforeSecondCall: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "approval-toggle-model",
    name: "Approval toggle model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Approval tighten project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Toggle to ask" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Run two Python steps." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.ok(run.body);
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  let stream = "";
  while (!parseSseEvents(stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2)))
    .some((event) => event.type === "tool.completed")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "run ended before the first tool call finished");
    stream += decoder.decode(chunk.value, { stream: true });
  }
  assert.equal(
    parseSseEvents(stream).filter((event) => event.type === "permission.required").length,
    0,
    "the first call ran under always-allow and must not have asked",
  );

  const changed = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(changed.response.status, 200);
  assert.equal(changed.body.approvalMode, "ask_for_dangerous");
  fixture.releaseSecondCall();

  let permissionRequestId: string | undefined;
  while (!permissionRequestId) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "run ended before the second tool asked for permission");
    stream += decoder.decode(chunk.value, { stream: true });
    const completed = stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2));
    const required = parseSseEvents(completed).find((event) => event.type === "permission.required");
    permissionRequestId = (required?.request as { id?: string } | undefined)?.id;
  }
  const decision = await jsonRequest(`${origin}/api/permission-requests/${permissionRequestId}/decision`, {
    body: JSON.stringify({ decision: "allow_once" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(decision.response.status, 200);
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }
  stream += decoder.decode();
  assert.match(stream, /"type":"run.completed"/);
  assert.equal(parseSseEvents(stream).filter((event) => event.type === "tool.completed").length, 2);

  const modeChange = parseSseEvents(stream).find((event) => event.type === "session.approval_mode.changed");
  assert.deepEqual(
    modeChange && { approvalMode: modeChange.approvalMode, previousApprovalMode: modeChange.previousApprovalMode },
    { approvalMode: "ask_for_dangerous", previousApprovalMode: "always_allow" },
  );
  const authorizations = await jsonRequest<PermissionAuthorization[]>(
    `${origin}/api/sessions/${session.body.id}/permission-authorizations`,
    { headers: authorization },
  );
  assert.equal(authorizations.body.length, 2);
  const unprompted = authorizations.body.find((record) => record.source === "always_allow");
  const prompted = authorizations.body.find((record) => record.source === "user_once");
  assert.ok(unprompted, "the call made before the switch ran unprompted");
  // The call after the switch was judged under the policy the switch installed.
  assert.equal(prompted?.approvalMode, "ask_for_dangerous");
});

test("manual concurrent actions keep independent live waiters and resume independently", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-independent-permissions-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, {
    requireConcurrentSubagents: true,
    subagentUsesPython: true,
    taskCount: 2,
  });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "independent-permission-model",
    name: "Independent permission model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Independent permission project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous", modelId: model.id, title: "Independent permission session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Run two independent Python subagents." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  assert.ok(run.body);
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  const requestIds = new Set<string>();
  let stream = "";
  while (requestIds.size < 2) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "run ended before both permission requests were emitted");
    stream += decoder.decode(chunk.value, { stream: true });
    const completed = stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2));
    for (const event of parseSseEvents(completed)) {
      const id = event.type === "permission.required"
        ? (event.request as { id?: string } | undefined)?.id
        : undefined;
      if (id) requestIds.add(id);
    }
  }
  const [firstRequestId, secondRequestId] = [...requestIds];

  const firstDecision = await jsonRequest<PermissionDecisionResult>(
    `${origin}/api/permission-requests/${firstRequestId}/decision`,
    {
      body: JSON.stringify({ decision: "allow_once" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(firstDecision.response.status, 200);

  let firstActionCompleted = false;
  let firstActionWaitError: unknown;
  const firstActionDeadline = Date.now() + 60_000;
  try {
    while (!firstActionCompleted) {
      const remaining = firstActionDeadline - Date.now();
      if (remaining <= 0) throw new Error("The first permitted action did not complete while its sibling remained undecided");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([reader.read(), new Promise<never>((_done, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for the first permitted action event")), remaining);
      })]).finally(() => { if (timer) clearTimeout(timer); });
      assert.equal(chunk.done, false, "The run must remain live while the second action is undecided");
      stream += decoder.decode(chunk.value, { stream: true });
      const completed = stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2));
      firstActionCompleted = parseSseEvents(completed).some(event => event.type === "subagent.step"
        && (event.step as SubagentStep | undefined)?.kind === "tool"
        && (event.step as SubagentStep | undefined)?.status === "completed");
    }
  } catch (error) {
    // Resolve the second waiter below even on failure, so teardown never leaves
    // a live permission wait or a stream whose fixture directory was removed.
    firstActionWaitError = error;
  }
  let executions = (await jsonRequest<ExecutionRun[]>(
    `${origin}/api/sessions/${session.body.id}/execution-runs`, { headers: authorization },
  )).body;
  const stillPending = await jsonRequest<PermissionRequest[]>(
    `${origin}/api/permission-requests?sessionId=${encodeURIComponent(session.body.id)}`,
    { headers: authorization },
  );
  const firstActionExecutionCount = executions.length;
  const secondActionState = stillPending.body.find((request) => request.id === secondRequestId)?.state;

  const secondDecision = await jsonRequest<PermissionDecisionResult>(
    `${origin}/api/permission-requests/${secondRequestId}/decision`,
    {
      body: JSON.stringify({ decision: "allow_once" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(secondDecision.response.status, 200);
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }
  stream += decoder.decode();
  assert.notEqual(firstRequestId, secondRequestId);
  assert.notEqual(firstDecision.body.authorization.id, secondDecision.body.authorization.id);
  assert.equal(firstDecision.body.grant, undefined);
  assert.equal(secondDecision.body.grant, undefined);
  assert.equal(firstDecision.body.resolvedRequests.length, 1);
  assert.equal(secondDecision.body.resolvedRequests.length, 1);
  assert.equal(firstActionWaitError, undefined);
  assert.equal(firstActionCompleted, true, "The first action must emit completion before the second permission is resolved");
  assert.equal(firstActionExecutionCount, 1, "the allowed action should run without waiting for the other decision");
  assert.equal(secondActionState, "pending", "the live sibling remains independently decidable");
  assert.match(stream, /"type":"run.completed"/);
  assert.doesNotMatch(stream, /"type":"run.failed"/);
  const resolvedEvents = parseSseEvents(stream).filter((event) => event.type === "permission.resolved");
  assert.equal(resolvedEvents.length, 2);
  assert.ok(resolvedEvents.every((event) => (event.request as PermissionRequest).state === "allowed"));
  const requests = await jsonRequest<PermissionRequest[]>(
    `${origin}/api/permission-requests?sessionId=${encodeURIComponent(session.body.id)}`,
    { headers: authorization },
  );
  assert.equal(requests.body.filter((request) => request.state === "pending").length, 0);
  assert.equal(requests.body.find((request) => request.id === firstRequestId)?.state, "allowed");
  assert.equal(requests.body.find((request) => request.id === secondRequestId)?.state, "allowed");
  executions = (await jsonRequest<ExecutionRun[]>(
    `${origin}/api/sessions/${session.body.id}/execution-runs`,
    { headers: authorization },
  )).body;
  assert.equal(executions.length, 2);
  assert.ok(executions.every((execution) => execution.status === "succeeded"));
});

test("allow-matching resolves every currently pending action covered by the Session grant", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-matching-permissions-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, {
    requireConcurrentSubagents: true,
    subagentUsesPython: true,
    taskCount: 2,
  });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "matching-permission-model",
    name: "Matching permission model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Matching permission project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous", modelId: model.id, title: "Matching permission session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Run two matching Python subagents." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  assert.ok(run.body);
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  const requestIds = new Set<string>();
  let stream = "";
  while (requestIds.size < 2) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "run ended before both matching permission requests were emitted");
    stream += decoder.decode(chunk.value, { stream: true });
    const completed = stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2));
    for (const event of parseSseEvents(completed)) {
      const id = event.type === "permission.required"
        ? (event.request as { id?: string } | undefined)?.id
        : undefined;
      if (id) requestIds.add(id);
    }
  }

  const decision = await jsonRequest<PermissionDecisionResult>(
    `${origin}/api/permission-requests/${[...requestIds][0]}/decision`,
    {
      body: JSON.stringify({ decision: "allow_matching" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(decision.response.status, 200);
  assert.equal(decision.body.grant?.scope, "session");
  assert.equal(decision.body.resolvedRequests.length, 2);
  assert.equal(decision.body.authorizations.length, 2);
  assert.equal(new Set(decision.body.authorizations.map((item) => item.id)).size, 2);

  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }
  stream += decoder.decode();
  assert.match(stream, /"type":"run.completed"/);
  assert.doesNotMatch(stream, /"type":"run.failed"/);

  const requests = await jsonRequest<PermissionRequest[]>(
    `${origin}/api/permission-requests?sessionId=${encodeURIComponent(session.body.id)}`,
    { headers: authorization },
  );
  assert.ok([...requestIds].every((id) =>
    requests.body.find((request) => request.id === id)?.state === "allowed"));
  const executions = await jsonRequest<ExecutionRun[]>(
    `${origin}/api/sessions/${session.body.id}/execution-runs`,
    { headers: authorization },
  );
  assert.equal(executions.body.length, 2);
  assert.ok(executions.body.every((execution) => execution.status === "succeeded"));
});

test("always-allow executes subagent code without permission requests or grants", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-auto-permission-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const subagentPythonCode = "print('x' * 650)";
  const fixture = await startSubagentModel(context, { subagentPythonCode, subagentUsesPython: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-auto-permission-model",
    name: "Subagent auto permission model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent auto permission project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent always-allow session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate an automatic Python execution." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  assert.equal(parseSseEvents(stream).filter((event) => event.type === "permission.required").length, 0);
  assert.match(stream, /"type":"subagent.updated"/);
  assert.match(stream, /"type":"run.completed"/);
  assert.doesNotMatch(stream, /"type":"run.failed"/);
  const streamedToolSteps = parseSseEvents(stream).flatMap((rawEvent) => {
    const event = rawEvent as { step?: SubagentStep; type: string };
    return event.type === "subagent.step" && event.step?.kind === "tool" ? [event.step] : [];
  });
  // CFG-R12: upstream streams transient output snapshots for the same tool.
  // Validate one logical execution and monotonic progress, rather than a
  // timing-dependent number of live broadcasts.
  assert.ok(streamedToolSteps.length >= 2);
  assert.equal(new Set(streamedToolSteps.map((step) => step.id)).size, 1);
  assert.equal(new Set(streamedToolSteps.map((step) => step.toolCallId)).size, 1);
  assert.ok(streamedToolSteps[0]?.toolCallId);
  assert.equal(streamedToolSteps[0]?.status, "running");
  assert.ok(streamedToolSteps.slice(0, -1).every((step) => step.status === "running"));
  assert.equal(streamedToolSteps.filter((step) => step.status === "completed").length, 1);
  const completedToolStep = streamedToolSteps.at(-1)!;
  assert.equal(completedToolStep.status, "completed");
  let previousProgress = "";
  for (const snapshot of streamedToolSteps.slice(1, -1)) {
    assert.ok(snapshot.progress, "An intermediate running snapshot must carry tool output progress");
    assert.equal(snapshot.content, snapshot.progress);
    assert.ok(snapshot.progress.startsWith(previousProgress), "Tool progress must retain previously streamed output");
    previousProgress = snapshot.progress;
  }
  assert.ok(streamedToolSteps.every((step) => step.input === pythonCommand(subagentPythonCode)));
  assert.equal(streamedToolSteps[0]?.content, pythonCommand(subagentPythonCode));
  assert.ok(completedToolStep.content.length > 400);
  assert.match(completedToolStep.content, /x{650}/);

  const permissions = await jsonRequest<PermissionRequest[]>(
    `${origin}/api/permission-requests?sessionId=${encodeURIComponent(session.body.id)}`,
    { headers: authorization },
  );
  assert.deepEqual(permissions.body, []);
  const grants = await jsonRequest<PermissionGrant[]>(
    `${origin}/api/permission-grants`,
    { headers: authorization },
  );
  assert.deepEqual(grants.body, []);
  const authorizations = await jsonRequest<PermissionAuthorization[]>(
    `${origin}/api/sessions/${session.body.id}/permission-authorizations`,
    { headers: authorization },
  );
  assert.equal(authorizations.body.length, 1);
  assert.equal(authorizations.body[0]?.source, "always_allow");
  assert.ok(authorizations.body[0]?.executionId);
  const executions = await jsonRequest<ExecutionRun[]>(
    `${origin}/api/sessions/${session.body.id}/execution-runs`,
    { headers: authorization },
  );
  assert.equal(executions.body.length, 1);
  assert.equal(executions.body[0]?.status, "succeeded");
  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  const toolSteps = subagents.body[0]?.steps.filter((step) => step.kind === "tool") ?? [];
  assert.equal(toolSteps.length, 1);
  const toolStep = toolSteps[0];
  assert.equal(toolStep?.id, completedToolStep.id);
  assert.equal(toolStep?.toolCallId, completedToolStep.toolCallId);
  assert.equal(toolStep?.input, pythonCommand(subagentPythonCode));
  assert.equal(toolStep?.status, "completed");
  assert.ok((toolStep?.content.length ?? 0) > 400);
  assert.match(toolStep?.content ?? "", /x{650}/);
});

test("failed subagent tool steps retain raw input and the full error result", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-failed-tool-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const subagentPythonCode = "raise RuntimeError('y' * 650)";
  const fixture = await startSubagentModel(context, { subagentPythonCode, subagentUsesPython: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-failed-tool-model",
    name: "Subagent failed tool model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent failed tool project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent failed tool session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate a failing Python execution." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  await run.text();
  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  const toolStep = subagents.body[0]?.steps.find((step) => step.kind === "tool");
  assert.equal(toolStep?.input, pythonCommand(subagentPythonCode));
  const execution = toolStep?.details as { state?: string; outcome?: string; exitCode?: number } | undefined;
  // #2058: the Runner completed the execution, and the command's own exit is
  // what failed. The lifecycle state says the first, the outcome the second.
  assert.equal(execution?.state, "completed");
  assert.equal(execution?.outcome, "command-failed");
  assert.equal(execution?.exitCode, 1);
  assert.equal(toolStep?.status, "failed", "A command that exited non-zero must remain a failed step in the subagent timeline");
  assert.ok((toolStep?.content.length ?? 0) > 400);
  assert.match(toolStep?.content ?? "", /RuntimeError/);
  assert.match(toolStep?.content ?? "", /y{650}/);
});

test("API flushes in-flight subagent progress before the run completes", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-progress-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { pauseSubagent: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-progress-model",
    name: "Subagent progress model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent progress project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent progress session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate a long workspace inspection." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  await fixture.subagentStarted;

  let flushed: Subagent | undefined;
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const current = await jsonRequest<Subagent[]>(
      `${origin}/api/sessions/${session.body.id}/subagents`,
      { headers: authorization },
    );
    flushed = current.body.find((subagent) =>
      subagent.status === "running"
      && subagent.steps.some((step) => step.kind === "assistant" && step.content.includes("Subagent inspected")));
    if (flushed) break;
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 25));
  }

  fixture.releaseSubagent();
  await run.text();
  assert.ok(flushed, "expected a running subagent assistant step to be persisted before completion");
  assert.equal(flushed.turnCount, 1);
});

test("API runs two task calls concurrently with independent persisted records", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-concurrency-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { requireConcurrentSubagents: true, taskCount: 2 });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-concurrency-model",
    name: "Subagent concurrency model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent concurrency project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent concurrency session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Inspect two workspace partitions concurrently." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  assert.equal(fixture.getMaxConcurrentSubagents(), 2);
  assert.deepEqual(rootSseGolden(stream), [
    "run.started",
    "agent.phase",
    "assistant.response.started",
    "assistant.response.settled",
    "tool.started",
    "tool.started",
    "tool.output",
    "tool.completed",
    "tool.output",
    "tool.completed",
    "agent.phase",
    "assistant.response.started",
    "assistant.delta",
    "assistant.response.settled",
    "run.completed",
  ]);
  const childGolden = [
    "subagent.updated",
    "subagent.updated",
    "subagent.step",
    "subagent.step",
    "subagent.usage",
    "subagent.updated",
  ];
  assert.deepEqual(subagentSseGoldens(stream), [childGolden, childGolden]);
  const parentExecutionId = parseSseEvents(stream)
    .find((event) => event.type === "run.started")?.runId;
  assert.equal(typeof parentExecutionId, "string");

  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.body.length, 2);
  assert.equal(new Set(subagents.body.map((subagent) => subagent.id)).size, 2);
  assert.equal(new Set(subagents.body.map((subagent) => subagent.parentTurnId)).size, 1);
  assert.ok(subagents.body.every((subagent) => subagent.parentTurnId === parentExecutionId));
  assert.deepEqual(
    subagents.body.map((subagent) => subagent.input.description).toSorted(),
    ["Inspect workspace 1", "Inspect workspace 2"],
  );
  assert.ok(subagents.body.every((subagent) => subagent.status === "completed"));
  assert.ok(subagents.body.every((subagent) =>
    subagent.steps.filter((step) => step.kind === "assistant").length === 1));
  assert.ok(subagents.body.every(subagent => subagent.steps.find(step => step.kind === "assistant")?.content
    === "Subagent inspected the workspace and returned a concise result."));

  const updatedIds = stream.split("\n\n").flatMap((frame) => {
    const data = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    if (!data) return [];
    const event = JSON.parse(data) as { subagent?: Subagent; type: string };
    return event.type === "subagent.updated" && event.subagent ? [event.subagent.id] : [];
  });
  assert.equal(new Set(updatedIds).size, 2);
});

test("API rolls surplus task calls through the bounded per-run concurrency pool", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-subagent-limit-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const quotaResponse = await jsonRequest<Record<string, unknown>>(`${origin}/api/quota-settings`, { headers: authorization });
  const savedQuota = await jsonRequest<Record<string, unknown>>(`${origin}/api/quota-settings`, {
    method: "PUT", headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ ...quotaResponse.body, maxConcurrentSubagents: 2 }),
  });
  assert.equal(savedQuota.body.maxConcurrentSubagents, 2);
  const taskCount = 3;
  const fixture = await startSubagentModel(context, {
    concurrentSubagentTarget: 2,
    requireConcurrentSubagents: true,
    taskCount,
  });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-limit-model",
    name: "Subagent limit model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent limit project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "always_allow", modelId: model.id, title: "Subagent limit session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: `Inspect ${taskCount} workspace partitions concurrently.` }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  const stream = await run.text();
  assert.match(stream, /"type":"run.completed"/);
  assert.equal(fixture.concurrencyBarrierTimedOut(), false,
    `Subagent startup did not reach the concurrency barrier within ${CONCURRENCY_BARRIER_TIMEOUT_MS}ms`);
  assert.equal(fixture.getMaxConcurrentSubagents(), 2);

  const subagents = await jsonRequest<Subagent[]>(
    `${origin}/api/sessions/${session.body.id}/subagents`,
    { headers: authorization },
  );
  assert.equal(subagents.body.length, taskCount);
  assert.ok(subagents.body.every(subagent => subagent.status === "completed"));
  const startedDescriptions = subagents.body.map((subagent) => subagent.input.description).toSorted();
  const allDescriptions = Array.from({ length: taskCount }, (_, index) => `Inspect workspace ${index + 1}`);
  assert.equal(startedDescriptions.length, taskCount);
  assert.deepEqual(startedDescriptions.filter((description) => allDescriptions.includes(description)), startedDescriptions);

  const parentResultRequest = fixture.requests.find((request) =>
    request.messages?.some((message) =>
      message.role === "tool" && message.content?.includes("Subagent concurrency limit reached")));
  assert.equal(parentResultRequest, undefined);
});

test("Web access follows the inherited or overridden connector selection into the model's tools", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `web-access-selection-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const offered: string[][] = [];
  const modelServer = createHttpServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { tools?: Array<{ function?: { name?: string } }> };
    // Session auto-naming sends no tools; only the Agent's own turns matter here.
    if (body.tools?.length) offered.push(body.tools.map((tool) => tool.function?.name ?? ""));
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const delta of [{ content: "Done" }, {}]) {
      response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "content" in delta ? null : "stop", index: 0 }],
        created: 1, id: "chatcmpl-web-access", model: "web-access-model", object: "chat.completion.chunk" })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolveListen) => modelServer.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { modelServer.close(() => resolveClose()); modelServer.closeAllConnections(); }));
  const model = await createTestModel(origin, {
    baseUrl: `http://127.0.0.1:${(modelServer.address() as AddressInfo).port}/v1`, model: "web-access-model", name: "Web access model",
  });
  const json = { ...authorization, "content-type": "application/json" };
  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Web access project" }), headers: json, method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Web access session" }), headers: json, method: "POST",
  });
  const webTools = async () => {
    const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
      body: JSON.stringify({ content: "Search the web for the latest perovskite results." }), headers: json, method: "POST",
    });
    assert.equal(run.status, 200);
    await run.text();
    return offered.at(-1)?.filter((name) => name === "web_search" || name === "web_fetch");
  };

  // A new data directory enables Web access globally; Project and Session inherit it.
  assert.deepEqual(await webTools(), ["web_search", "web_fetch"]);
  const projectSettings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/projects/${project.body.id}/settings`, {
    body: JSON.stringify({ enabledConnectorIds: ["pubmed"] }), headers: json, method: "PUT",
  });
  assert.deepEqual(projectSettings.body.effective.enabledConnectorIds, ["pubmed"]);
  // The Project override replaces the inherited list, so the Session that inherits it has no web tools.
  assert.deepEqual(await webTools(), []);
  const sessionSettings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${session.body.id}/settings`, {
    body: JSON.stringify({ enabledConnectorIds: ["pubmed", "web"], modelId: model.id }), headers: json, method: "PUT",
  });
  assert.equal(sessionSettings.body.sources.enabledConnectorIds, "session");
  assert.deepEqual(await webTools(), ["web_search", "web_fetch"]);
});

test("hierarchical settings and Project/Session lifecycle APIs preserve and delete the expected data", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `settings-lifecycle-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const modelA = await createTestModel(origin, { model: "model-a", name: "Model A" });
  const modelB = await createTestModel(origin, { model: "model-b", name: "Model B" });

  const globalSettings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, {
    body: JSON.stringify({
      enabledConnectorIds: ["uniprot"],
      enabledSkillIds: ["life-science-evidence-brief"],
      modelId: modelA.id,
      reviewModelId: modelA.id,
      semanticReviewEnabled: true,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(globalSettings.response.status, 200);
  assert.equal(globalSettings.body.sources.modelId, "global");

  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Lifecycle project", settingsOverrides: { reviewModelId: modelB.id } }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  // A new Project starts with every installed skill on: an empty enable list
  // under `all` is what that means, not "none of them".
  assert.deepEqual(project.body.settingsOverrides, {
    enabledSkillIds: [],
    enabledSkillLibraries: [],
    reviewModelId: modelB.id,
    skillSelectionMode: "all",
  });
  const renamedProject = await jsonRequest<Project>(`${origin}/api/projects/${project.body.id}`, {
    body: JSON.stringify({ name: "Renamed lifecycle project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(renamedProject.body.name, "Renamed lifecycle project");
  const blankProjectName = await fetch(`${origin}/api/projects/${project.body.id}`, {
    body: JSON.stringify({ name: "   " }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(blankProjectName.status, 400);
  const projectSettings = await jsonRequest<RuntimeSettingsDetails>(
    `${origin}/api/projects/${project.body.id}/settings`,
    {
      body: JSON.stringify({ enabledConnectorIds: ["pubmed"], modelId: modelB.id, semanticReviewEnabled: false }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "PUT",
    },
  );
  assert.equal(projectSettings.body.effective.modelId, modelB.id);
  assert.equal(projectSettings.body.sources.modelId, "project");
  assert.doesNotMatch(JSON.stringify(projectSettings.body), /test-model-token/);

  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ title: "Inherited lifecycle session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  assert.equal(session.body.modelId, modelB.id);
  assert.deepEqual(session.body.settingsOverrides, {});
  const reviewerDefaults = await jsonRequest<{ automaticReviewEnabled: boolean; level: string }>(
    `${origin}/api/sessions/${session.body.id}/reviewer-specialist/settings`,
    { headers: authorization },
  );
  assert.deepEqual(reviewerDefaults.body, { automaticReviewEnabled: true, level: "quick" });
  const reviewerSessionSettings = await jsonRequest<{ automaticReviewEnabled: boolean; level: string }>(
    `${origin}/api/sessions/${session.body.id}/reviewer-specialist/settings`,
    {
      body: JSON.stringify({ automaticReviewEnabled: false, level: "deep" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "PUT",
    },
  );
  assert.deepEqual(reviewerSessionSettings.body, { automaticReviewEnabled: false, level: "deep" });
  const renamedSession = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ title: "Renamed lifecycle session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(renamedSession.body.title, "Renamed lifecycle session");
  const blankSessionTitle = await fetch(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ title: "   " }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(blankSessionTitle.status, 400);
  const inherited = await jsonRequest<RuntimeSettingsDetails>(
    `${origin}/api/sessions/${session.body.id}/settings`,
    { headers: authorization },
  );
  assert.deepEqual(inherited.body.overrides, {});
  assert.equal(inherited.body.sources.modelId, "project");
  assert.equal(inherited.body.sources.reviewModelId, "global");

  const sessionSettings = await jsonRequest<RuntimeSettingsDetails>(
    `${origin}/api/sessions/${session.body.id}/settings`,
    {
      body: JSON.stringify({ enabledConnectorIds: [], modelId: modelA.id }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "PUT",
    },
  );
  assert.deepEqual(sessionSettings.body.effective.enabledConnectorIds, []);
  assert.equal(sessionSettings.body.sources.enabledConnectorIds, "session");
  assert.equal(sessionSettings.body.effective.modelId, modelA.id);
  const invalidSettings = await jsonRequest<{ error: string }>(
    `${origin}/api/sessions/${session.body.id}/settings`,
    {
      body: JSON.stringify({ enabledConnectorIds: ["unknown"] }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "PUT",
    },
  );
  assert.equal(invalidSettings.response.status, 400);
  const afterInvalid = await jsonRequest<RuntimeSettingsDetails>(
    `${origin}/api/sessions/${session.body.id}/settings`,
    { headers: authorization },
  );
  assert.deepEqual(afterInvalid.body.overrides, sessionSettings.body.overrides);

  const upload = await fetch(`${origin}/api/sessions/${session.body.id}/files`, {
    body: JSON.stringify({ content: "preserved", path: "preserved.txt" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(upload.status, 201);
  const archived = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}/archive`, {
    headers: authorization,
    method: "POST",
  });
  assert.ok(archived.body.archivedAt);
  const archivedRename = await fetch(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ title: "Blocked archived rename" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(archivedRename.status, 409);
  const archivedChildResume = await fetch(`${origin}/api/sessions/${session.body.id}/subagents/unknown/resume`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(archivedChildResume.status, 409, "an archived Session rejects Resume before looking up the child");
  const activeList = await jsonRequest<Session[]>(
    `${origin}/api/projects/${project.body.id}/sessions`,
    { headers: authorization },
  );
  const archivedList = await jsonRequest<Session[]>(
    `${origin}/api/projects/${project.body.id}/sessions?state=archived`,
    { headers: authorization },
  );
  assert.deepEqual(activeList.body.map((item) => item.id), [project.body.firstSession.id]);
  assert.deepEqual(archivedList.body.map((item) => item.id), [session.body.id]);
  assert.equal((await fetch(`${origin}/api/sessions/${session.body.id}`, { headers: authorization })).status, 200);
  assert.equal((await fetch(`${origin}/api/sessions/${session.body.id}/files`, {
    body: JSON.stringify({ content: "blocked", path: "blocked.txt" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  })).status, 409);
  assert.equal((await fetch(`${origin}/api/sessions/${session.body.id}/settings`, {
    body: JSON.stringify({}),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  })).status, 409);
  assert.equal((await fetch(`${origin}/api/sessions/${session.body.id}/reviewer-specialist/settings`, {
    body: JSON.stringify({ automaticReviewEnabled: true, level: "quick" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  })).status, 409);
  assert.equal((await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "blocked" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  })).status, 409);

  const restored = await jsonRequest<Session>(`${origin}/api/sessions/${session.body.id}/restore`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(restored.body.archivedAt, undefined);
  const sessionImpact = await jsonRequest<DeletionImpact>(
    `${origin}/api/sessions/${session.body.id}/deletion-impact`,
    { headers: authorization },
  );
  assert.equal(sessionImpact.body.totalSessionCount, 1);
  assert.ok(sessionImpact.body.dataCategories.includes("workspace files"));
  const wrongSessionDelete = await fetch(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ confirmationId: "wrong" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "DELETE",
  });
  assert.equal(wrongSessionDelete.status, 400);
  const sessionRoot = resolve(tempRoot, "projects", project.body.id, "sessions", session.body.id);
  const deletedSession = await fetch(`${origin}/api/sessions/${session.body.id}`, {
    body: JSON.stringify({ confirmationId: session.body.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "DELETE",
  });
  assert.equal(deletedSession.status, 200);
  assert.equal((await fetch(`${origin}/api/sessions/${session.body.id}`, { headers: authorization })).status, 404);
  await waitForRemoval(sessionRoot);

  const activeChild = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ title: "Active child" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const archivedChild = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ title: "Archived child" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  await fetch(`${origin}/api/sessions/${archivedChild.body.id}/archive`, { headers: authorization, method: "POST" });
  const projectImpact = await jsonRequest<DeletionImpact>(
    `${origin}/api/projects/${project.body.id}/deletion-impact`,
    { headers: authorization },
  );
  assert.equal(projectImpact.body.activeSessionCount, 2);
  assert.equal(projectImpact.body.archivedSessionCount, 1);
  assert.deepEqual(
    projectImpact.body.sessionIds.toSorted(),
    [project.body.firstSession.id, activeChild.body.id, archivedChild.body.id].toSorted(),
  );
  const deletedProject = await fetch(`${origin}/api/projects/${project.body.id}`, {
    body: JSON.stringify({ confirmationId: project.body.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "DELETE",
  });
  assert.equal(deletedProject.status, 200);
  assert.equal((await fetch(`${origin}/api/projects/${project.body.id}/settings`, { headers: authorization })).status, 404);
  await waitForRemoval(resolve(tempRoot, "projects", project.body.id));
});

test("deleting a Session or Project settles the evolution searches it owns", async (context) => {
  // A live evolve run is not a conversation run, so the existing 409 guard
  // never sees it. Deleting its Session must stop it and leave no record
  // "running" with its owner gone — and a finished record must survive
  // untouched, or the deletion would rewrite history it did not make.
  const tempRoot = resolve(process.cwd(), ".tmp", `evolve-deletion-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const seedRun = async (sessionId: string, id: string, status: "running" | "succeeded"): Promise<string> => {
    const directory = resolve(tempRoot, "evolution", "runs", id);
    await mkdir(directory, { recursive: true });
    const file = resolve(directory, "run.json");
    await writeFile(file, JSON.stringify({
      algorithm: "puct", candidates: 0, costCents: 0,
      createdAt: new Date().toISOString(),
      goal: { algorithm: "puct" }, id, lastSeq: 0, sessionId, status, tokens: 0,
    }));
    return file;
  };
  const readRun = async (file: string): Promise<{ status: string; finishedAt?: string; error?: string }> =>
    JSON.parse(await readFile(file, "utf8"));

  const { origin } = await startTestApi(context, tempRoot);
  const headers = { ...authorization, "content-type": "application/json" };

  // A Project with two Sessions: deleting it must reach the runs of both.
  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Evolve deletion project" }), headers, method: "POST",
  });
  const secondSession = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ title: "Second live search" }), headers, method: "POST",
  });
  const liveFirst = await seedRun(project.body.firstSession.id, "run-live-first", "running");
  const liveSecond = await seedRun(secondSession.body.id, "run-live-second", "running");
  const finished = await seedRun(project.body.firstSession.id, "run-finished", "succeeded");

  const deletedProject = await fetch(`${origin}/api/projects/${project.body.id}`, {
    body: JSON.stringify({ confirmationId: project.body.id }), headers, method: "DELETE",
  });
  assert.equal(deletedProject.status, 200);
  for (const file of [liveFirst, liveSecond]) {
    const record = await readRun(file);
    assert.equal(record.status, "stopped", `${file} was left with a live search after its Project was deleted`);
    assert.ok(record.finishedAt);
    assert.equal(record.error, undefined, "a deletion is not a failure and must not render as one");
  }
  assert.equal((await readRun(finished)).status, "succeeded");

  // Deleting one Session stops that Session's search only.
  const soloProject = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Evolve deletion solo" }), headers, method: "POST",
  });
  const other = await jsonRequest<Session>(`${origin}/api/projects/${soloProject.body.id}/sessions`, {
    body: JSON.stringify({ title: "Survives the delete" }), headers, method: "POST",
  });
  const soloRun = await seedRun(soloProject.body.firstSession.id, "run-solo", "running");
  const otherRun = await seedRun(other.body.id, "run-other-session", "running");

  const deletedSession = await fetch(`${origin}/api/sessions/${soloProject.body.firstSession.id}`, {
    body: JSON.stringify({ confirmationId: soloProject.body.firstSession.id }), headers, method: "DELETE",
  });
  assert.equal(deletedSession.status, 200);
  assert.equal((await readRun(soloRun)).status, "stopped");
  assert.equal((await readRun(otherRun)).status, "running");

  // A refused delete must not end a search: the confirmation is checked
  // before the sweep, not left to the store after it.
  const wrongConfirmation = await fetch(`${origin}/api/sessions/${other.body.id}`, {
    body: JSON.stringify({ confirmationId: soloProject.body.firstSession.id }), headers, method: "DELETE",
  });
  assert.equal(wrongConfirmation.status, 400);
  assert.equal((await readRun(otherRun)).status, "running");

  // One corrupt evolution record must not make deletion impossible.
  const corruptProject = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Evolve deletion corrupt" }), headers, method: "POST",
  });
  await seedRun(corruptProject.body.firstSession.id, "run-victim", "running");
  const corrupt = resolve(tempRoot, "evolution", "runs", "run-corrupt");
  await mkdir(corrupt, { recursive: true });
  await writeFile(resolve(corrupt, "run.json"), "{ not json");
  const deletedDespiteCorruption = await fetch(`${origin}/api/sessions/${corruptProject.body.firstSession.id}`, {
    body: JSON.stringify({ confirmationId: corruptProject.body.firstSession.id }), headers, method: "DELETE",
  });
  assert.equal(deletedDespiteCorruption.status, 200);
});

test("deleting a session/project mirrors the cleanup to the memory-graph sidecar", async (context) => {
  // Verifies the handler wiring: after deleteSession/deleteProject commit on
  // the store, the fire-and-forget sink posts /cleanup/session and
  // /cleanup/project to the sidecar. The sidecar is a fake loopback that
  // records requests; the memory-graph toggle is flipped on so the sink is
  // not short-circuited (default is off).
  const tempRoot = resolve(process.cwd(), ".tmp", `cleanup-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  const received: { path: string; body: unknown }[] = [];
  const fakeSidecar = createHttpServer((request, response) => {
    let data = "";
    request.on("data", (chunk) => { data += chunk; });
    request.on("end", () => {
      let body: unknown = null;
      try { body = data ? JSON.parse(data) : null; } catch { /* null */ }
      received.push({ path: request.url ?? "/", body });
      response.writeHead(200, { "content-type": "application/json" });
      const path = request.url ?? "";
      if (path === "/health") response.end(JSON.stringify({ status: "healthy" }));
      else if (path === "/internal/neo4j-password") response.end(JSON.stringify({ status: "healthy" }));
      else if (path === "/cleanup/session") response.end(JSON.stringify({ status: "healthy", "marked": 1, "deleted": 1 }));
      else if (path === "/cleanup/project") response.end(JSON.stringify({ status: "healthy", "deleted": 1 }));
      else response.end("{}");
    });
  });
  await new Promise<void>((resolveListen) => fakeSidecar.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => fakeSidecar.close(() => resolveClose())));
  const sidecarUrl = `http://127.0.0.1:${(fakeSidecar.address() as AddressInfo).port}`;

  const server = createApiServer({ ...testConfig(tempRoot, "http://127.0.0.1:1"), memoryGraph: { url: sidecarUrl, internalToken: "test" } });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Two independent projects so the session-delete and project-delete checks
  // don't interfere (deleting a session mutates the other project's impact
  // snapshot). Each project gets a second session so project-cleanup carries
  // >1 session id.
  const projectA = await jsonRequest<{ project: { id: string }; firstSession: { id: string } }>(
    `${origin}/api/projects`, {
      body: JSON.stringify({ name: "Cleanup mirror A" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    });
  assert.equal(projectA.response.status, 201);
  const sessionId = projectA.body.firstSession.id;
  const projectAId = projectA.body.project.id;

  const projectB = await jsonRequest<{ project: { id: string }; firstSession: { id: string } }>(
    `${origin}/api/projects`, {
      body: JSON.stringify({ name: "Cleanup mirror B" }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    });
  assert.equal(projectB.response.status, 201);
  const projectBId = projectB.body.project.id;
  const secondB = await jsonRequest<{ id: string }>(`${origin}/api/projects/${projectBId}/sessions`, {
    body: JSON.stringify({ title: "Second" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(secondB.response.status, 201);

  // Flip the memory-graph toggle ON (no password push — only enabled is set,
  // so the sidecar receives just a /health probe).
  const toggled = await fetch(`${origin}/api/memory/settings`, {
    body: JSON.stringify({ enabled: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(toggled.status, 200);

  // Delete the session → handler fires cleanupSession(sessionId).
  const deletedSession = await fetch(`${origin}/api/sessions/${sessionId}`, {
    body: JSON.stringify({ confirmationId: sessionId }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "DELETE",
  });
  assert.equal(deletedSession.status, 200);

  // Capture the project's deletion-impact snapshot (its session ids at this
  // moment) BEFORE deleting it — the handler reads impact before deleteProject,
  // and cleanupProject must receive exactly this snapshot.
  const projectImpact = await jsonRequest<{ sessionIds: string[] }>(
    `${origin}/api/projects/${projectBId}/deletion-impact`, { headers: authorization });
  assert.equal(projectImpact.response.status, 200);
  const expectedProjectSessionIds = projectImpact.body.sessionIds.toSorted();

  // Delete the project → handler fires cleanupProject(projectId, impact.sessionIds).
  const deletedProject = await fetch(`${origin}/api/projects/${projectBId}`, {
    body: JSON.stringify({ confirmationId: projectBId }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "DELETE",
  });
  assert.equal(deletedProject.status, 200);

  // Wait for the two fire-and-forget posts to land (fire-and-forget does not
  // await; poll until both /cleanup calls appear on the fake sidecar).
  const deadline = Date.now() + 2_000;
  let cleanups: { path: string; body: unknown }[] = [];
  while (Date.now() < deadline) {
    cleanups = received.filter((r) => r.path === "/cleanup/session" || r.path === "/cleanup/project");
    if (cleanups.length >= 2) break;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
  }
  assert.ok(cleanups.some((c) => c.path === "/cleanup/session"),
    "deleteSession must fire cleanupSession → POST /cleanup/session");
  assert.ok(cleanups.some((c) => c.path === "/cleanup/project"),
    "deleteProject must fire cleanupProject → POST /cleanup/project");

  const sessionCall = cleanups.find((c) => c.path === "/cleanup/session")!.body as Record<string, unknown>;
  assert.equal(sessionCall.session_id, sessionId);

  const projectCall = cleanups.find((c) => c.path === "/cleanup/project")!.body as Record<string, unknown>;
  assert.equal(projectCall.project_id, projectBId);
  // impact.sessionIds mirrors the pre-deletion snapshot (both of projectB's
  // sessions); order-independent.
  assert.deepEqual((projectCall.session_ids as string[]).toSorted(), expectedProjectSessionIds);
});

test("CFG-R14 manual HTTP preserves the manual flow and checks a supplied destination snapshot", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `manual-http-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  let dispatched = 0;
  let tunnels = 0;
  let duringProbe: (() => Promise<void>) | undefined;
  // An owned loopback proxy terminates this reserved fake public hostname.
  // No DNS lookup or connection to any external destination can occur.
  const target = createHttpServer(async (request, response) => {
    dispatched++;
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.headers.authorization, "Bearer synthetic-manual-test-key");
    for await (const _chunk of request) { /* drain synthetic input */ }
    await duringProbe?.();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  const sockets = new Set<import("node:stream").Duplex>();
  const proxy = createHttpServer((request, response) => {
    assert.equal(request.url, "http://manual-gateway.invalid:8080/v1/chat/completions");
    request.url = "/v1/chat/completions";
    target.emit("request", request, response);
  });
  proxy.on("connect", (request, socket, head) => {
    tunnels++;
    assert.equal(request.url, "manual-gateway.invalid:8080");
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    target.emit("connection", socket);
    socket.resume();
  });
  await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
  context.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(done => proxy.close(() => done())); });
  const { origin } = await startTestApi(context, tempRoot);
  const proxyRecord = await jsonRequest<ProxySettingsDetails["servers"][number]>(`${origin}/api/proxy/servers`, {
    method: "POST", headers: authorization, body: JSON.stringify({ kind: "custom_url", name: "Owned manual fixture", url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` }),
  });
  assert.equal(proxyRecord.response.status, 201);
  const created = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    method: "POST", headers: authorization,
    body: JSON.stringify({ name: "Manual fixture", model: "fixture", baseUrl: "http://manual-gateway.invalid:8080/v1", apiToken: "synthetic-manual-test-key", proxyPolicy: `proxy:${proxyRecord.body.id}` }),
  });
  assert.equal(created.response.status, 201);
  const endpoint = `${origin}/api/models/${created.body.id}/test`;
  const post = (body: unknown) => jsonRequest<ApiError>(endpoint, { method: "POST", headers: authorization, body: JSON.stringify(body) });
  const legacy = await jsonRequest<ApiError>(endpoint, { method: "POST", headers: authorization });
  assert.equal(legacy.response.status, 400);
  assert.match(JSON.stringify(legacy.body), /Refresh the page/);
  assert.equal((await post({ consent: false })).response.status, 400);
  const expectedDestination = { baseUrl: created.body.baseUrl, profileUpdatedAt: created.body.updatedAt };
  assert.equal((await post({ consent: true, expectedDestination: { ...expectedDestination, baseUrl: "http://other.invalid" } })).response.status, 409);
  assert.equal((await post({ consent: true, expectedDestination: { ...expectedDestination, profileUpdatedAt: "old" } })).response.status, 409);
  assert.equal((await post({ consent: false, expectedDestination })).response.status, 400);
  assert.equal(dispatched, 0, "No wire request before paid consent and a matching supplied destination");
  assert.equal(tunnels, 0);
  const tested = await post({ consent: true, expectedDestination });
  assert.equal(tested.response.status, 200);
  assert.equal((tested.body as unknown as ModelConnectivityTestResult).ok, true, JSON.stringify(tested.body));
  assert.equal(dispatched, 1);
  assert.equal((await post({ consent: true })).response.status, 200, "Existing manual clients need no additional HTTP acknowledgement");
  assert.equal(dispatched, 2, "A separate manual click performs its own paid-consented check");
  assert.doesNotMatch(JSON.stringify(tested.body), /synthetic-manual-test-key/);
  const changedInput = { name: "Revised fixture", baseUrl: created.body.baseUrl, model: created.body.model, apiProtocol: created.body.apiProtocol, apiVariant: created.body.apiVariant };
  const updated = await jsonRequest<ModelProfile>(`${origin}/api/models/${created.body.id}`, { method: "PUT", headers: authorization, body: JSON.stringify(changedInput) });
  assert.equal(updated.response.status, 200);
  assert.notEqual(updated.body.updatedAt, created.body.updatedAt);
  assert.equal((await post({ consent: true, expectedDestination })).response.status, 409);
  assert.equal(dispatched, 2, "A stale target snapshot cannot dispatch after editing");
  duringProbe = async () => {
    const changed = await jsonRequest(`${origin}/api/models/${created.body.id}`, { method: "PUT", headers: authorization, body: JSON.stringify({ ...changedInput, name: "Changed during matrix" }) });
    assert.equal(changed.response.status, 200);
  };
  const matrix = await post({ consent: true, compatibility: true, expectedDestination: { baseUrl: updated.body.baseUrl, profileUpdatedAt: updated.body.updatedAt } });
  assert.equal(matrix.response.status, 200);
  assert.equal(dispatched, 3, "A profile edit during basic check blocks every later matrix dispatch");
});

test("model connectivity endpoint uses the encrypted saved credential", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-connectivity-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  let providerAuthorization = "";
  const provider = createHttpServer(async (request, response) => {
    providerAuthorization = request.headers.authorization ?? "";
    for await (const _chunk of request) {
      // Consume the bounded connectivity request before replying.
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  await new Promise<void>((resolveListen) => provider.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => provider.close(() => resolveClose())));
  const providerOrigin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const { origin } = await startTestApi(context, tempRoot);
  const created = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({
      apiToken: "encrypted-connectivity-token",
      baseUrl: `${providerOrigin}/v1`,
      model: "connectivity-model",
      name: "Connectivity model",
      proxyPolicy: "none",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  assert.equal((await fetch(`${origin}/api/models/${created.body.id}/test`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`${origin}/api/models/${created.body.id}/test`, { method: "POST", headers: authorization, body: "{}" })).status, 400);
  assert.equal(providerAuthorization, "");
  const tested = await jsonRequest<ModelConnectivityTestResult>(`${origin}/api/models/${created.body.id}/test`, {
    headers: authorization,
    body: JSON.stringify({ consent: true }),
    method: "POST",
  });
  assert.equal(tested.response.status, 200);
  assert.equal(tested.body.category, "ok");
  assert.equal(tested.body.ok, true);
  assert.equal(providerAuthorization, "Bearer encrypted-connectivity-token");
  assert.doesNotMatch(JSON.stringify(tested.body), /encrypted-connectivity-token/);
});

test("model connectivity test takes its limit from the profile and stores the last result", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-connectivity-timeout-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const provider = createHttpServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the bounded probe body so the reply is the only variable.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_200));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "OK" } }] }));
  });
  await new Promise<void>((resolveListen) => provider.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => provider.close(() => resolveClose())));
  const providerOrigin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const { origin } = await startTestApi(context, tempRoot);

  const created = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({
      apiToken: "slow-gateway-token",
      baseUrl: `${providerOrigin}/v1`,
      connectivityTimeoutMs: 300,
      model: "slow-model",
      name: "Slow model",
      proxyPolicy: "none",
    }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.body.connectivityTimeoutMs, 300);
  // The list reports the limit a test will wait for: the model's own value,
  // else the deployment's, else the default. A client that assumed the default
  // would show 30 s for a model that is tested at 10 s.
  const inherited = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({
      apiToken: "slow-gateway-token",
      baseUrl: `${providerOrigin}/v1`,
      model: "inherited-model",
      name: "Inherited model",
      proxyPolicy: "none",
    }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(inherited.response.status, 201);
  const limitOf = async (id: string) => {
    const listed = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
    return listed.body.find((candidate) => candidate.id === id)?.effectiveConnectivityTimeoutMs;
  };
  assert.equal(await limitOf(created.body.id), 300);
  const previousLimit = process.env.SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS;
  if (previousLimit === undefined) {
    assert.equal(await limitOf(inherited.body.id), DEFAULT_MODEL_CONNECTIVITY_TIMEOUT_MS);
  }
  process.env.SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS = "10000";
  try {
    assert.equal(await limitOf(inherited.body.id), 10_000, "a deployment limit was not reported for a model without its own");
    assert.equal(await limitOf(created.body.id), 300, "the model's own value must outrank the deployment's");
  } finally {
    if (previousLimit === undefined) delete process.env.SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS;
    else process.env.SCIENCE_AGENT_MODEL_CONNECTIVITY_TIMEOUT_MS = previousLimit;
  }
  const endpoint = `${origin}/api/models/${created.body.id}/test`;
  const timedOut = await jsonRequest<ModelConnectivityTestResult>(endpoint, {
    headers: authorization,
    body: JSON.stringify({ consent: true }),
    method: "POST",
  });
  assert.equal(timedOut.response.status, 200);
  assert.equal(timedOut.body.category, "timeout");
  // The failure is stored with the destination and limit it ran under, and the
  // profile revision stays put so this page may test again.
  const afterTimeout = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
  const timedOutProfile = afterTimeout.body.find((profile) => profile.id === created.body.id)!;
  assert.equal(timedOutProfile.lastConnectivityTest?.category, "timeout");
  assert.equal(timedOutProfile.lastConnectivityTest?.timeoutMs, 300);
  assert.equal(timedOutProfile.lastConnectivityTest?.destination.baseUrl, `${providerOrigin}/v1`);
  assert.equal(timedOutProfile.updatedAt, created.body.updatedAt, "recording a result must not move the revision");
  // One retry may raise the limit without editing the saved profile.
  const retried = await jsonRequest<ModelConnectivityTestResult>(endpoint, {
    headers: authorization,
    body: JSON.stringify({ connectivityTimeoutMs: 5_000, consent: true }),
    method: "POST",
  });
  assert.equal(retried.response.status, 200);
  assert.equal(retried.body.ok, true);
  const afterRetry = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
  const retriedProfile = afterRetry.body.find((profile) => profile.id === created.body.id)!;
  assert.equal(retriedProfile.lastConnectivityTest?.ok, true);
  assert.equal(retriedProfile.lastConnectivityTest?.timeoutMs, 5_000);
  // 「忽略这次结果」 clears it without running another probe.
  assert.equal((await fetch(`${origin}/api/models/missing/test-result`, { headers: authorization, method: "DELETE" })).status, 404);
  const cleared = await fetch(`${origin}/api/models/${created.body.id}/test-result`, { headers: authorization, method: "DELETE" });
  assert.equal(cleared.status, 200);
  const afterClear = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
  assert.equal(afterClear.body.find((profile) => profile.id === created.body.id)?.lastConnectivityTest, undefined);
});

test("overlapping tests of one revision keep the limit each run measured", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-connectivity-key-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const provider = createHttpServer(async (request, response) => {
    for await (const _chunk of request) {
      // Drain the probe body; the delay is the only variable.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_200));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }));
  });
  await new Promise<void>((resolveListen) => provider.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => provider.close(() => resolveClose())));
  const providerOrigin = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const { origin } = await startTestApi(context, tempRoot);
  const created = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({
      apiToken: "overlap-token",
      baseUrl: `${providerOrigin}/v1`,
      model: "overlap-model",
      name: "Overlap model",
      proxyPolicy: "none",
    }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  const endpoint = `${origin}/api/models/${created.body.id}/test`;
  // The short run is in flight when the long one starts. A coordinator key
  // that leaves the limit out would hand the long run the short run's timeout
  // and then store its own 5 s deadline beside that result.
  const shortRun = jsonRequest<ModelConnectivityTestResult>(endpoint, {
    headers: authorization,
    body: JSON.stringify({ connectivityTimeoutMs: 300, consent: true }),
    method: "POST",
  });
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  const longRun = jsonRequest<ModelConnectivityTestResult>(endpoint, {
    headers: authorization,
    body: JSON.stringify({ connectivityTimeoutMs: 5_000, consent: true }),
    method: "POST",
  });
  const [shortResult, longResult] = await Promise.all([shortRun, longRun]);
  assert.equal(shortResult.body.category, "timeout");
  assert.equal(longResult.body.ok, true, "the long run was served the short run's result");
  const listed = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
  const record = listed.body.find((profile) => profile.id === created.body.id)?.lastConnectivityTest;
  assert.equal(record?.category, "ok");
  assert.equal(record?.timeoutMs, 5_000, "the stored limit does not belong to the run that produced the result");
});

test("provider REST discovers models, reports upstream failure, and keeps manual fallback honest", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `provider-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  let discoveryFailure: { body: unknown; status: number } | undefined;
  const receivedAuth: Array<string | undefined> = [];
  const upstream = createHttpServer((request, response) => {
    receivedAuth.push(request.headers.authorization);
    if (request.url !== "/v1/models") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    if (discoveryFailure) {
      response.writeHead(discoveryFailure.status, { "content-type": "application/json" });
      response.end(JSON.stringify(discoveryFailure.body));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      data: [{ id: "fixture-vision", context_length: 131_072, architecture: { input_modalities: ["text", "image"] } }],
    }));
  });
  await new Promise<void>((resolveListen) => upstream.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => upstream.close(() => resolveClose())));
  const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  // Zhipu has no listing endpoint, so its suggestions come from the catalog.
  // The catalog is downloaded at runtime, so the test states the two models it
  // asserts on instead of depending on whatever the live document says today.
  const catalogPath = resolve(tempRoot, "packaged/models-dev.json");
  await mkdir(resolve(tempRoot, "packaged"), { recursive: true });
  await writeFile(catalogPath, JSON.stringify({
    fetchedAt: "2026-08-26T00:00:00.000Z",
    payload: {
      zhipuai: {
        doc: "https://docs.z.ai/guides/overview/pricing",
        id: "zhipuai",
        models: {
          "glm-5.2": { id: "glm-5.2", limit: { context: 200_000 }, name: "GLM-5.2", reasoning: true },
        },
      },
    },
    sourceUrl: "https://models.dev/api.json",
  }), "utf8");

  const { origin } = await startTestApi(context, tempRoot, undefined, { modelCatalogPath: catalogPath });
  const registry = await jsonRequest<{ presets: ModelProviderPreset[]; providers: ModelProvider[] }>(
    `${origin}/api/providers`,
    { headers: authorization },
  );
  assert.equal(registry.response.status, 200);
  assert.equal(registry.body.providers.length, 0);
  assert.equal(
    registry.body.presets.find((preset) => preset.id === "dashscope")?.baseUrl,
    "https://dashscope.aliyuncs.com/compatible-mode/v1",
  );

  const provider = await jsonRequest<ModelProvider>(`${origin}/api/providers`, {
    body: JSON.stringify({
      apiToken: "provider-secret-must-stay-write-only",
      baseUrl: `${upstreamOrigin}/v1`,
      modelDiscovery: "openai-models",
      name: "Fixture gateway",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(provider.response.status, 201);
  assert.equal(provider.body.hasApiToken, true);
  assert.equal("apiToken" in provider.body, false);

  const listing = await jsonRequest<ProviderModelList>(
    `${origin}/api/providers/${provider.body.id}/models`,
    { headers: authorization },
  );
  assert.equal(listing.response.status, 200);
  assert.equal(listing.body.source, "remote");
  assert.deepEqual(listing.body.models[0]?.remote, { contextWindow: 131_072, vision: true });
  assert.deepEqual(receivedAuth, ["Bearer provider-secret-must-stay-write-only"]);

  // The connect card previews the listing of a configuration that is not
  // saved yet: the body's endpoint and key are used and nothing is written.
  const previewBody = JSON.stringify({
    apiToken: "preview-secret",
    baseUrl: `${upstreamOrigin}/v1`,
    modelDiscovery: "openai-models",
    name: "Draft gateway",
  });
  const preview = await jsonRequest<ProviderModelPreview>(`${origin}/api/providers/preview-models`, {
    body: previewBody,
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(preview.response.status, 200);
  assert.equal(preview.body.source, "remote");
  assert.equal(preview.body.models[0]?.id, "fixture-vision");
  assert.deepEqual(preview.body.models[0]?.remote, { contextWindow: 131_072, vision: true });
  assert.equal("profileId" in (preview.body.models[0] ?? {}), false, "a preview cannot know any profile");
  assert.equal(receivedAuth.at(-1), "Bearer preview-secret", "the draft key is sent with the preview request");
  const afterPreview = await jsonRequest<{ providers: ModelProvider[] }>(`${origin}/api/providers`, { headers: authorization });
  assert.equal(afterPreview.body.providers.length, 1, "a preview never saves a provider");

  // A permission failure is honest and has no stable code: only a rejected
  // credential tells the client to rotate the account session.
  discoveryFailure = { body: { error: { message: "model-list permission denied" } }, status: 403 };
  const failedPreview = await jsonRequest<{ code?: string; error: string }>(`${origin}/api/providers/preview-models`, {
    body: previewBody,
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(failedPreview.response.status, 502);
  assert.match(failedPreview.body.error, /403.*model-list permission denied/);
  assert.equal(failedPreview.body.code, undefined);
  const failedRefresh = await jsonRequest<{ code?: string; error: string }>(
    `${origin}/api/providers/${provider.body.id}/models?refresh=1`,
    { headers: authorization },
  );
  assert.equal(failedRefresh.response.status, 502);
  assert.match(failedRefresh.body.error, /403.*model-list permission denied/);
  assert.equal(failedRefresh.body.code, undefined);

  // The credits model authenticates with the account session token. A gateway
  // 401 is the one failure a client can heal: rotate the rejected token, write
  // it to the provider and retry. The stable code is what says so.
  discoveryFailure = {
    body: { error: { code: "invalid_token", message: "access token is not valid" } },
    status: 401,
  };
  const rejectedPreview = await jsonRequest<{ code?: string; error: string }>(`${origin}/api/providers/preview-models`, {
    body: previewBody,
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(rejectedPreview.response.status, 502);
  assert.match(rejectedPreview.body.error, /401.*invalid_token/);
  assert.equal(rejectedPreview.body.code, undefined,
    "a preview lists an unsaved draft with no stored session to refresh");
  const rejectedRefresh = await jsonRequest<{ code?: string; error: string }>(
    `${origin}/api/providers/${provider.body.id}/models?refresh=1`,
    { headers: authorization },
  );
  assert.equal(rejectedRefresh.response.status, 502);
  assert.match(rejectedRefresh.body.error, /401.*invalid_token/);
  assert.equal(rejectedRefresh.body.code, "PROVIDER_CREDENTIAL_REJECTED");

  // Every other upstream answer keeps its plain 502.
  discoveryFailure = { body: { error: { message: "rate limited" } }, status: 429 };
  const rateLimitedRefresh = await jsonRequest<{ code?: string; error: string }>(
    `${origin}/api/providers/${provider.body.id}/models?refresh=1`,
    { headers: authorization },
  );
  assert.equal(rateLimitedRefresh.response.status, 502);
  assert.match(rateLimitedRefresh.body.error, /429.*rate limited/);
  assert.equal(rateLimitedRefresh.body.code, undefined);

  discoveryFailure = { body: { error: { message: "upstream exploded" } }, status: 500 };
  const failedUpstreamRefresh = await jsonRequest<{ code?: string; error: string }>(
    `${origin}/api/providers/${provider.body.id}/models?refresh=1`,
    { headers: authorization },
  );
  assert.equal(failedUpstreamRefresh.response.status, 502);
  assert.match(failedUpstreamRefresh.body.error, /500.*upstream exploded/);
  assert.equal(failedUpstreamRefresh.body.code, undefined);
  discoveryFailure = undefined;

  const fallback = await jsonRequest<ModelProfile>(`${origin}/api/providers/${provider.body.id}/models`, {
    body: JSON.stringify({ model: "verified-manual-id", vision: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(fallback.response.status, 201);
  assert.equal(fallback.body.model, "verified-manual-id");
  assert.equal(fallback.body.providerId, provider.body.id);
  assert.equal(fallback.body.vision, true);

  // A preset-derived provider is not allowed to answer from the catalog: it
  // asks its own endpoint like every other provider. Pointed at a path with no
  // listing route, that is a visible failure rather than a borrowed list.
  const presetProvider = await jsonRequest<ModelProvider>(`${origin}/api/providers`, {
    body: JSON.stringify({ apiToken: "zhipu-token", baseUrl: `${upstreamOrigin}/nolist`, presetId: "zhipu" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(presetProvider.response.status, 201);
  assert.equal(presetProvider.body.modelDiscovery, "openai-models",
    "every preset asks the vendor for its model list");
  const noSubstitute = await jsonRequest<ApiError>(
    `${origin}/api/providers/${presetProvider.body.id}/models`,
    { headers: authorization },
  );
  assert.equal(noSubstitute.response.status, 502);
  assert.doesNotMatch(JSON.stringify(noSubstitute.body), /glm-/,
    "the catalog does not supply a list when the endpoint has none");
  assert.equal(receivedAuth.at(-1), "Bearer zhipu-token", "a saved key is sent with the listing request");

  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  const catalog = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  database.close();
  assert.doesNotMatch(catalog.json, /provider-secret-must-stay-write-only|zhipu-token/);
  assert.doesNotMatch(await readFile(resolve(tempRoot, "catalog.sqlite"), "utf8"), /provider-secret-must-stay-write-only|zhipu-token/);
});

test("adding a listed model stores the endpoint-reported window for later listings and runs", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `provider-endpoint-facts-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  let listed = { context_length: 98_304, id: "fixture-window", max_tokens: 8_192 };
  const upstream = createHttpServer((request, response) => {
    if (request.url !== "/v1/models") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [listed] }));
  });
  await new Promise<void>((resolveListen) => upstream.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => upstream.close(() => resolveClose())));
  const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const { origin } = await startTestApi(context, tempRoot);
  const provider = await jsonRequest<ModelProvider>(`${origin}/api/providers`, {
    body: JSON.stringify({
      apiToken: "fixture-secret",
      baseUrl: `${upstreamOrigin}/v1`,
      modelDiscovery: "openai-models",
      name: "Window fixture",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(provider.response.status, 201);
  const modelsUrl = `${origin}/api/providers/${provider.body.id}/models`;
  const listing = await jsonRequest<ProviderModelList>(modelsUrl, { headers: authorization });
  assert.equal(listing.response.status, 200);
  assert.deepEqual(listing.body.models[0]?.remote, { contextWindow: 98_304, maxOutputTokens: 8_192 });

  const added = await jsonRequest<ModelProfile>(modelsUrl, {
    body: JSON.stringify({ model: "fixture-window" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(added.response.status, 201);
  assert.deepEqual(added.body.endpointFacts, { contextWindow: 98_304, maxOutputTokens: 8_192 });
  const profiles = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
  assert.deepEqual(profiles.body.find((profile) => profile.id === added.body.id)?.endpointFacts,
    { contextWindow: 98_304, maxOutputTokens: 8_192 });

  // A later listing that omits the limits still answers from the saved snapshot.
  listed = { id: "fixture-window" } as never;
  const refreshed = await jsonRequest<ProviderModelList>(`${modelsUrl}?refresh=1`, { headers: authorization });
  assert.equal(refreshed.response.status, 200);
  assert.deepEqual(refreshed.body.models[0]?.remote, { contextWindow: 98_304, maxOutputTokens: 8_192 });

  // A fresh, narrower listing wins over the stored snapshot.
  listed = { context_length: 32_768, id: "fixture-window" } as never;
  const narrowed = await jsonRequest<ProviderModelList>(`${modelsUrl}?refresh=1`, { headers: authorization });
  assert.equal(narrowed.response.status, 200);
  assert.equal(narrowed.body.models[0]?.remote?.contextWindow, 32_768);
  assert.equal(narrowed.body.models[0]?.remote?.maxOutputTokens, 8_192,
    "a field omitted by the live listing keeps the saved value");
  const readdedNarrow = await jsonRequest<ModelProfile>(modelsUrl, {
    body: JSON.stringify({ model: "fixture-window" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(readdedNarrow.response.status, 201);
  assert.deepEqual(readdedNarrow.body.endpointFacts, { contextWindow: 32_768, maxOutputTokens: 8_192 },
    "a live limit updates its field while an omitted field keeps the saved snapshot");

  // Re-adding the model after a listing that only reports vision must not
  // discard the saved endpoint-limit snapshot.
  listed = { id: "fixture-window", vision: true } as never;
  const visionOnly = await jsonRequest<ProviderModelList>(`${modelsUrl}?refresh=1`, { headers: authorization });
  assert.equal(visionOnly.response.status, 200);
  assert.equal(visionOnly.body.models[0]?.remote?.contextWindow, 32_768);
  const readded = await jsonRequest<ModelProfile>(modelsUrl, {
    body: JSON.stringify({ model: "fixture-window" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(readded.response.status, 201);
  assert.deepEqual(readded.body.endpointFacts, { contextWindow: 32_768, maxOutputTokens: 8_192 },
    "re-adding a model keeps saved endpoint facts the live listing omitted");
});

test("the draft connection probe asks the endpoint without saving a provider or a model", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `draft-connection-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  const received: Array<{ authorization?: string; url?: string }> = [];
  const upstream = createHttpServer(async (request, response) => {
    received.push({ authorization: request.headers.authorization, url: request.url });
    for await (const chunk of request) {
      void chunk;
    }
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/chat/completions") {
      response.writeHead(200);
      response.end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "OK", role: "assistant" } }],
        usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    if (request.url === "/v1/models") {
      response.writeHead(200);
      response.end(JSON.stringify({ data: [] }));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolveListen) => upstream.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => upstream.close(() => resolveClose())));
  const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const { origin } = await startTestApi(context, tempRoot);
  const draft = {
    apiToken: "draft-probe-secret",
    baseUrl: `${upstreamOrigin}/v1`,
    model: "draft-model",
    name: "Draft gateway",
    proxyPolicy: "none",
  };
  const post = <T>(body: unknown) => jsonRequest<T>(
    `${origin}/api/providers/test-connection`,
    { body: JSON.stringify(body), headers: { ...authorization, "content-type": "application/json" }, method: "POST" },
  );

  // Consent stays explicit, exactly like `POST /api/models/:id/test`, and a
  // refused probe never reaches the provider or the store.
  const withoutConsent = await post<ApiError>(draft);
  assert.equal(withoutConsent.response.status, 400);
  assert.equal(received.length, 0, "a probe without consent contacts nobody");

  const withEmptyModel = await post<ApiError>({ ...draft, model: "  " });
  assert.equal(withEmptyModel.response.status, 400);
  assert.equal(received.length, 0, "a probe without a model name contacts nobody");

  // Malformed input is a client error classified by this route, never an
  // unclassified TypeError from trim()/validateLiveProvider/normalizeApiToken.
  const nonStringModel = await post<ApiError>({ ...draft, consent: true, model: 5 });
  assert.equal(nonStringModel.response.status, 400);
  const overLongModel = await post<ApiError>({ ...draft, consent: true, model: "m".repeat(513) });
  assert.equal(overLongModel.response.status, 400);
  const nonStringName = await post<ApiError>({ ...draft, consent: true, name: 5 });
  assert.equal(nonStringName.response.status, 400);
  const nonStringToken = await post<ApiError>({ ...draft, consent: true, apiToken: 5 });
  assert.equal(nonStringToken.response.status, 400);
  const nonBooleanTokenOptional = await post<ApiError>({ ...draft, consent: true, tokenOptional: "yes" });
  assert.equal(nonBooleanTokenOptional.response.status, 400);
  const invalidProtocol = await post<ApiError>({ ...draft, consent: true, apiProtocol: "bogus" });
  assert.equal(invalidProtocol.response.status, 400);
  assert.equal(received.length, 0, "malformed draft fields are rejected before contacting the provider");

  const providersBefore = await jsonRequest<{ providers: ModelProvider[] }>(`${origin}/api/providers`, { headers: authorization });
  const modelsBefore = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });

  const tested = await post<ModelConnectivityTestResult>({ ...draft, consent: true });
  assert.equal(tested.response.status, 200);
  assert.equal(tested.body.category, "ok");
  assert.equal(tested.body.ok, true);
  assert.equal(received.length, 1);
  assert.equal(received[0]?.authorization, "Bearer draft-probe-secret", "the body's key is what the probe sends");
  assert.equal(received[0]?.url, "/v1/chat/completions");
  assert.doesNotMatch(JSON.stringify(tested.body), /draft-probe-secret/);

  // A local endpoint opts out of a key; the probe must honour that the same
  // way the saved-profile test does.
  const tokenOptional = await post<ModelConnectivityTestResult>({ ...draft, apiToken: undefined, consent: true, tokenOptional: true });
  assert.equal(tokenOptional.response.status, 200);
  assert.equal(tokenOptional.body.ok, true);
  assert.equal(received.at(-1)?.authorization, undefined);

  // Without a key and without the opt-out, the probe reports the missing token
  // locally instead of dispatching a request.
  const missingToken = await post<ModelConnectivityTestResult>({ ...draft, apiToken: undefined, consent: true });
  assert.equal(missingToken.response.status, 200);
  assert.equal(missingToken.body.category, "missing_token");
  assert.equal(received.length, 2);

  // Nothing the probe used reached the catalog: both reads answer exactly what
  // they answered before it ran, which is what makes a closed dialog harmless.
  const providersAfter = await jsonRequest<{ providers: ModelProvider[] }>(`${origin}/api/providers`, { headers: authorization });
  const modelsAfter = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
  assert.deepEqual(providersAfter.body, providersBefore.body);
  assert.deepEqual(modelsAfter.body, modelsBefore.body);
  assert.doesNotMatch(JSON.stringify(providersAfter.body), /draft-probe-secret/);

  // F1: a draft that names the same endpoint as a saved provider must not
  // rotate that provider's key or rewrite its record. The saved key is the one
  // the next request to the endpoint has to carry.
  const saved = await jsonRequest<ModelProvider>(`${origin}/api/providers`, {
    body: JSON.stringify({
      apiToken: "saved-provider-secret",
      baseUrl: `${upstreamOrigin}/v1`,
      name: "Saved gateway",
      proxyPolicy: "none",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(saved.response.status, 201);
  const savedProvidersBefore = await jsonRequest<{ providers: ModelProvider[] }>(`${origin}/api/providers`, { headers: authorization });
  const savedModelsBefore = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });

  const draftOverSaved = await post<ModelConnectivityTestResult>({
    ...draft,
    apiToken: "draft-probe-secret",
    consent: true,
    name: "Draft over saved",
  });
  assert.equal(draftOverSaved.body.ok, true);
  assert.deepEqual(
    await jsonRequest<{ providers: ModelProvider[] }>(`${origin}/api/providers`, { headers: authorization }).then((answer) => answer.body),
    savedProvidersBefore.body,
    "a draft probe does not rewrite a provider with the same endpoint",
  );
  assert.deepEqual(
    await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization }).then((answer) => answer.body),
    savedModelsBefore.body,
    "a draft probe adds no profile",
  );
  const savedListing = await jsonRequest<ProviderModelList>(`${origin}/api/providers/${saved.body.id}/models`, { headers: authorization });
  assert.equal(savedListing.response.status, 200);
  assert.equal(
    received.at(-1)?.authorization,
    "Bearer saved-provider-secret",
    "the saved provider still uses its own key after the draft probe",
  );
  assert.doesNotMatch(JSON.stringify(savedProvidersBefore.body), /draft-probe-secret/);
  assert.doesNotMatch(JSON.stringify(savedListing.body), /draft-probe-secret/);
});

test("the draft probe uses the catalog's wire variant, so a passing probe matches the saved profile", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `draft-variant-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const catalogPath = resolve(tempRoot, "packaged/models-dev.json");
  await mkdir(resolve(tempRoot, "packaged"), { recursive: true });
  // The Moonshot preset says `deepseek`; the catalog's explicit contract for
  // Kimi K3 says `kimi-k3`. A saved profile takes the catalog value.
  await writeFile(catalogPath, JSON.stringify({
    fetchedAt: "2026-08-26T00:00:00.000Z",
    payload: {
      "moonshotai-cn": {
        api: "https://api.moonshot.cn/v1",
        doc: "https://platform.moonshot.cn/docs",
        id: "moonshotai-cn",
        models: {
          "kimi-k3": { id: "kimi-k3", limit: { context: 262_144 }, name: "Kimi K3", reasoning: true },
        },
      },
    },
    sourceUrl: "https://models.dev/api.json",
  }), "utf8");

  const bodies: string[] = [];
  const upstream = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/chat/completions") {
      bodies.push(body);
      response.writeHead(200);
      response.end(JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "OK", role: "assistant" } }],
        usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolveListen) => upstream.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => upstream.close(() => resolveClose())));
  const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const { origin } = await startTestApi(context, tempRoot, undefined, { modelCatalogPath: catalogPath });
  const draft = {
    apiToken: "catalog-variant-secret",
    baseUrl: `${upstreamOrigin}/v1`,
    consent: true,
    model: "kimi-k3",
    name: "Moonshot draft",
    presetId: "moonshot",
    proxyPolicy: "none",
  };
  const probe = await jsonRequest<ModelConnectivityTestResult>(`${origin}/api/providers/test-connection`, {
    body: JSON.stringify(draft),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(probe.response.status, 200);
  assert.equal(probe.body.ok, true);
  assert.equal(bodies.length, 1);
  const probeBody = JSON.parse(bodies[0]!) as Record<string, unknown>;
  // The old probe used the preset variant and sent `thinking: {type:"disabled"}`.
  assert.equal("thinking" in probeBody, false, "the probe uses the catalog's kimi-k3 variant");
  assert.equal(probeBody.model, "kimi-k3");

  const provider = await jsonRequest<ModelProvider>(`${origin}/api/providers`, {
    body: JSON.stringify({
      apiToken: draft.apiToken,
      baseUrl: draft.baseUrl,
      name: draft.name,
      presetId: draft.presetId,
      proxyPolicy: draft.proxyPolicy,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(provider.response.status, 201);
  assert.equal(provider.body.apiVariant, "deepseek");
  const profile = await jsonRequest<ModelProfile>(`${origin}/api/providers/${provider.body.id}/models`, {
    body: JSON.stringify({ model: "kimi-k3" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(profile.response.status, 201);
  assert.equal(profile.body.apiVariant, "kimi-k3", "the saved profile takes the catalog's variant");

  const savedTest = await jsonRequest<ModelConnectivityTestResult>(`${origin}/api/models/${profile.body.id}/test`, {
    body: JSON.stringify({ consent: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(savedTest.response.status, 200);
  assert.equal(savedTest.body.ok, true);
  assert.equal(bodies.length, 2);
  // The probe and the saved profile's own test send the same wire body, which
  // is what makes the 保存 shortcut honest for catalog-overridden models.
  assert.deepEqual(JSON.parse(bodies[1]!), probeBody);
});

test("model registry persists multiple profiles and assigns them per session", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `models-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  const { origin } = await startTestApi(context, tempRoot);

  const initialModels = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
  assert.deepEqual(initialModels.body, []);

  const unconfiguredProject = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Unconfigured project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const unconfiguredSession = await jsonRequest<Session>(
    `${origin}/api/projects/${unconfiguredProject.body.id}/sessions`,
    {
      body: JSON.stringify({}),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(unconfiguredSession.response.status, 201);
  assert.equal(unconfiguredSession.body.title, UNTITLED_SESSION_TITLE);
  assert.equal(unconfiguredSession.body.modelId, undefined);

  const missingModelSession = await jsonRequest<{ error: string }>(
    `${origin}/api/projects/${unconfiguredProject.body.id}/sessions`,
    {
      body: JSON.stringify({ settingsOverrides: { modelId: "missing-model" } }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  assert.equal(missingModelSession.response.status, 400);
  assert.equal(missingModelSession.body.error, "modelId must reference an existing model profile");

  const invalidModel = await fetch(`${origin}/api/models`, {
    body: JSON.stringify({ baseUrl: "file:///models", model: "invalid", name: "Invalid" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(invalidModel.status, 400);

  const fast = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({
      apiToken: "must-not-persist",
      baseUrl: "https://models.example.test/v1/",
      model: "fast-science",
      name: "Fast science",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const reviewer = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({
      apiToken: "review-token",
      baseUrl: "https://review.example.test/v1",
      model: "careful-reviewer",
      name: "Careful reviewer",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(fast.body.baseUrl, "https://models.example.test/v1");
  assert.equal(fast.body.hasApiToken, true);
  assert.equal("apiToken" in fast.body, false);
  assert.equal(reviewer.response.status, 201);
  assert.equal(reviewer.body.hasApiToken, true);
  assert.equal("builtin" in fast.body, false);
  assert.equal("demoMode" in fast.body, false);

  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Multi-model project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const analysis = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: fast.body.id, title: "Quick analysis" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const review = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: reviewer.body.id, title: "Paper review" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(analysis.body.modelId, fast.body.id);
  assert.equal(review.body.modelId, reviewer.body.id);

  const clearedReviewer = await jsonRequest<ModelProfile>(`${origin}/api/models/${reviewer.body.id}`, {
    body: JSON.stringify({
      apiToken: null,
      baseUrl: reviewer.body.baseUrl,
      model: reviewer.body.model,
      name: reviewer.body.name,
      vision: reviewer.body.vision,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(clearedReviewer.body.hasApiToken, false);

  const reassigned = await jsonRequest<Session>(`${origin}/api/sessions/${analysis.body.id}`, {
    body: JSON.stringify({ modelId: fast.body.id, reviewModelId: reviewer.body.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PATCH",
  });
  assert.equal(reassigned.body.modelId, fast.body.id);
  assert.equal(reassigned.body.reviewModelId, reviewer.body.id);

  const missingTokenRun = await fetch(`${origin}/api/sessions/${review.body.id}/messages`, {
    body: JSON.stringify({ content: "Review the paper" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(missingTokenRun.status, 200);
  const missingTokenStream = await missingTokenRun.text();
  assert.match(missingTokenStream, /"type":"run.failed"/);
  assert.match(missingTokenStream, /"errorCode":"model-credential-missing"/);
  assert.match(missingTokenStream, /saved API token/);
  const unchanged = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${review.body.id}`, { headers: authorization });
  assert.equal(unchanged.body.messages.length, 0);

  const assignedDelete = await fetch(`${origin}/api/models/${reviewer.body.id}`, {
    headers: authorization,
    method: "DELETE",
  });
  assert.equal(assignedDelete.status, 200);
  const reopenedAnalysis = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${analysis.body.id}`, { headers: authorization });
  assert.equal(reopenedAnalysis.body.modelId, fast.body.id);
  const reopenedReview = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${review.body.id}`, { headers: authorization });
  assert.equal(reopenedReview.body.modelId, undefined);
  assert.equal(reopenedReview.body.settingsOverrides.modelId, reviewer.body.id);
  const database = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  const catalog = database.prepare("SELECT json FROM catalog_state WHERE id = 1").get() as { json: string };
  database.close();
  assert.doesNotMatch(catalog.json, /must-not-persist/);
  assert.doesNotMatch(await readFile(resolve(tempRoot, "catalog.sqlite"), "utf8"), /must-not-persist/);
});

test("Workspace HTTP writes wait for the active writer and publish refs before returning", async (context) => {
  const dataDir = resolve(process.cwd(), ".tmp", `workspace-admission-${randomUUID()}`);
  await mkdir(dataDir, { recursive: true });
  let closeApi = async () => {};
  let closeGraph = async () => {};
  let closeStore = () => {};
  context.after(async () => {
    await closeApi();
    await closeGraph();
    closeStore();
    await removeTestRoot(dataDir);
  });
  const uploads: Record<string, unknown>[] = [];
  const graph = createHttpServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      if (request.url === "/observe/upload-file") uploads.push(JSON.parse(body));
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "healthy" }));
    });
  });
  closeGraph = () => new Promise<void>((done) => { graph.close(() => done()); graph.closeAllConnections(); });
  await new Promise<void>((done) => graph.listen(0, "127.0.0.1", done));
  const server = createApiServer({ ...testConfig(dataDir, "http://127.0.0.1:1"), memoryGraph: {
    url: `http://127.0.0.1:${(graph.address() as AddressInfo).port}`, internalToken: "test",
  } });
  closeApi = () => closeApiServer(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const enabled = await fetch(`${origin}/api/memory/settings`, {
    method: "PUT", headers: { ...authorization, "content-type": "application/json" }, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enabled.status, 200);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    method: "POST", headers: { ...authorization, "content-type": "application/json" }, body: JSON.stringify({ name: "Single writer" }),
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    method: "POST", headers: { ...authorization, "content-type": "application/json" }, body: JSON.stringify({ modelId: model.id, title: "Admission" }),
  });
  const store = new SessionStore(dataDir); closeStore = () => store.close(); await store.load();
  const workspace = store.workspacePath(session.body.id);
  const versions = new VersionStore(dataDir);
  for (const multipart of [false, true]) {
    let entered!: () => void; const started = new Promise<void>((done) => { entered = done; });
    let release!: () => void; const gate = new Promise<void>((done) => { release = done; });
    const writer = withWorkspaceMutation(versions, workspace, async () => { entered(); await gate; }, { kind: "running-command" });
    await started;
    const name = multipart ? "multipart.txt" : "file.txt";
    const form = new FormData(); form.append("files", new Blob(["uploaded"]), name);
    let returned = false;
    const upload = fetch(`${origin}/api/sessions/${session.body.id}/${multipart ? "workspace/upload" : "files"}`, {
      method: "POST", headers: multipart ? authorization : { ...authorization, "content-type": "application/json" },
      body: multipart ? form : JSON.stringify({ path: name, content: "uploaded" }),
    }).then((response) => { returned = true; return response; });
    try {
      await new Promise((done) => setTimeout(done, 60));
      assert.equal(returned, false);
      assert.equal(uploads.length, 0, "SourceFile is not published before upload admission");
      await assert.rejects(access(resolve(workspace, name)), { code: "ENOENT" });
    } finally { release(); await writer; }
    const response = await upload;
    assert.equal(response.status, 201, await response.text());
    assert.equal(await readFile(resolve(workspace, name), "utf8"), "uploaded");
    const refs = await RefStore.open(versions);
    try {
      const head = refs.head(workspaceHeadName(workspace)); assert.ok(head);
      const record = await versions.readRecord<{ kind: string }>(head, "WorkspaceMutation");
      assert.equal(record.value.kind, multipart ? "user-upload" : "user-file-write");
      await versions.validateClosure(head);
    } finally { refs.close(); }
    if (multipart) {
      for (let attempt = 0; attempt < 100 && !uploads.length; attempt += 1) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(uploads.length, 1);
      assert.equal(uploads[0]!.file_id, `source_file:session:${session.body.id}:${name}`);
      assert.equal(uploads[0]!.content_hash, createHash("sha256").update("uploaded").digest("hex"));
      assert.equal(uploads[0]!.size, Buffer.byteLength("uploaded"));
    }
  }
});

test("WSP-001 multipart upload preserves hashes and exposes specific workspace preview kinds", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `wsp-upload-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Workspace upload" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Upload session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201);

  const csv = Buffer.from("metric,value\nrows,3\n");
  const json = Buffer.from('{"metric":"rows","value":3}\n');
  const markdown = Buffer.from("# Notes\n");
  const pdf = Buffer.from("%PDF-1.4 binary-pdf-bytes");
  const pdb = Buffer.from("HEADER PROTEIN\nATOM      1  N   ALA A   1\n");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  const unknown = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  const form = new FormData();
  form.append("files", new Blob([csv], { type: "text/csv" }), "input.csv");
  form.append("files", new Blob([json], { type: "application/json" }), "data.json");
  form.append("files", new Blob([markdown], { type: "text/markdown" }), "notes.md");
  form.append("files", new Blob([pdf], { type: "application/pdf" }), "paper.pdf");
  form.append("files", new Blob([pdb], { type: "chemical/x-pdb" }), "protein.pdb");
  form.append("files", new Blob([png], { type: "image/png" }), "chart.png");
  form.append("files", new Blob([unknown], { type: "application/octet-stream" }), "scratch.bin");

  const uploaded = await jsonRequest<WorkspaceUploadResult>(
    `${origin}/api/sessions/${session.body.id}/workspace/upload`,
    { body: form, headers: authorization, method: "POST" },
  );
  assert.equal(uploaded.response.status, 201);
  assert.equal(uploaded.body.errors.length, 0);
  assert.deepEqual(
    uploaded.body.uploaded.map((item) => item.path).sort(),
    ["chart.png", "data.json", "input.csv", "notes.md", "paper.pdf", "protein.pdb", "scratch.bin"],
  );
  const listed = await jsonRequest<WorkspaceFile[]>(
    `${origin}/api/sessions/${session.body.id}/files`,
    { headers: authorization },
  );
  for (const files of [uploaded.body.files, listed.body]) {
    assert.equal(files.find((file) => file.path === "chart.png")?.previewKind, "figure");
    assert.equal(files.find((file) => file.path === "data.json")?.previewKind, "json");
    assert.equal(files.find((file) => file.path === "input.csv")?.previewKind, "dataset");
    assert.equal(files.find((file) => file.path === "notes.md")?.previewKind, "markdown");
    assert.equal(files.find((file) => file.path === "paper.pdf")?.previewKind, "report");
    assert.equal(files.find((file) => file.path === "protein.pdb")?.previewKind, "structure");
    assert.equal(Object.hasOwn(files.find((file) => file.path === "scratch.bin")!, "previewKind"), false);
    assert.equal(files.some((file) => Object.hasOwn(file, "kind")), false);
    assert.equal(files.every((file) => file.provenance?.origin === "upload"), true);
  }

  const initialCsvSummary = listed.body.find((file) => file.path === "input.csv")?.provenance;
  assert.ok(initialCsvSummary);
  const initialCsvProvenance = await jsonRequest<WorkspaceFileProvenance>(
    `${origin}/api/sessions/${session.body.id}/workspace/provenance?path=${encodeURIComponent("input.csv")}`,
    { headers: authorization },
  );
  assert.equal(initialCsvProvenance.response.status, 200);
  assert.equal(initialCsvProvenance.body.currentRevision.origin, "upload");
  assert.equal(initialCsvProvenance.body.sourceSession.id, session.body.id);
  assert.equal(initialCsvProvenance.body.sourceSession.title, "Upload session");
  assert.equal(initialCsvProvenance.body.file.id, initialCsvSummary.fileId);
  assert.equal(initialCsvProvenance.body.currentRevision.id, initialCsvSummary.revisionId);
  assert.equal(initialCsvProvenance.body.artifacts.length, 1);

  const csvHash = createHash("sha256").update(csv).digest("hex");
  const pdfHash = createHash("sha256").update(pdf).digest("hex");
  const pngHash = createHash("sha256").update(png).digest("hex");
  assert.equal(uploaded.body.uploaded.find((item) => item.path === "input.csv")?.hash, csvHash);
  assert.equal(uploaded.body.uploaded.find((item) => item.path === "paper.pdf")?.hash, pdfHash);
  assert.equal(uploaded.body.uploaded.find((item) => item.path === "chart.png")?.hash, pngHash);

  const readCsv = await fetch(`${origin}/api/sessions/${session.body.id}/file?path=input.csv`, { headers: authorization });
  const readPdf = await fetch(`${origin}/api/sessions/${session.body.id}/file?path=paper.pdf`, { headers: authorization });
  const readPng = await fetch(`${origin}/api/sessions/${session.body.id}/file?path=chart.png`, { headers: authorization });
  assert.equal(createHash("sha256").update(Buffer.from(await readCsv.arrayBuffer())).digest("hex"), csvHash);
  assert.equal(createHash("sha256").update(Buffer.from(await readPdf.arrayBuffer())).digest("hex"), pdfHash);
  assert.equal(createHash("sha256").update(Buffer.from(await readPng.arrayBuffer())).digest("hex"), pngHash);

  const overwrite = new FormData();
  overwrite.append("files", new Blob([Buffer.from("metric,value\nrows,4\n")], { type: "text/csv" }), "input.csv");
  const overwritten = await jsonRequest<WorkspaceUploadResult>(
    `${origin}/api/sessions/${session.body.id}/workspace/upload?conflict=overwrite`,
    { body: overwrite, headers: authorization, method: "POST" },
  );
  assert.equal(overwritten.response.status, 201);
  const overwrittenCsv = overwritten.body.files.find((file) => file.path === "input.csv");
  assert.equal(overwrittenCsv?.provenance?.fileId, initialCsvSummary.fileId);
  assert.notEqual(overwrittenCsv?.provenance?.revisionId, initialCsvSummary.revisionId);
  const overwrittenProvenance = await jsonRequest<WorkspaceFileProvenance>(
    `${origin}/api/sessions/${session.body.id}/workspace/provenance?path=input.csv`,
    { headers: authorization },
  );
  assert.deepEqual(overwrittenProvenance.body.revisions.map((revision) => revision.origin), ["upload", "upload"]);
  assert.equal(overwrittenProvenance.body.artifacts[0]?.version, 2);
});

test("WSP-003 rejects traversal upload paths and leaves the host untouched", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `wsp-escape-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Escape" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Escape session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  const form = new FormData();
  form.append("files", new Blob([Buffer.from("owned")]), "../../outside.txt");
  const uploaded = await jsonRequest<{ error?: string }>(
    `${origin}/api/sessions/${session.body.id}/workspace/upload`,
    { body: form, headers: authorization, method: "POST" },
  );
  assert.equal(uploaded.response.status, 400);
  assert.match(uploaded.body.error ?? "", /plain basename|path/);
  const listed = await jsonRequest<WorkspaceFile[]>(
    `${origin}/api/sessions/${session.body.id}/files`,
    { headers: authorization },
  );
  assert.equal(listed.body.length, 0);
  await assert.rejects(stat(resolve(tempRoot, "outside.txt")), { code: "ENOENT" });
  const workspaceOutside = resolve(
    tempRoot,
    "projects",
    project.body.id,
    "sessions",
    session.body.id,
    "workspace",
    "outside.txt",
  );
  await assert.rejects(stat(workspaceOutside), { code: "ENOENT" });
});

test("a case-only upload or file write is refused before changing the workspace", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `wsp-artifact-case-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Artifact case upload" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Artifact case upload" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  const upload = (name: string, content: string, conflict?: string) => {
    const form = new FormData();
    form.append("files", new Blob([content]), name);
    return jsonRequest<WorkspaceUploadResult>(
      `${origin}/api/sessions/${session.body.id}/workspace/upload${conflict ? `?conflict=${conflict}` : ""}`,
      { body: form, headers: authorization, method: "POST" },
    );
  };
  const first = await upload("report.md", "original\n");
  assert.equal(first.response.status, 201);
  assert.equal(first.body.uploaded[0]?.status, "created");

  const projectArtifacts = () => jsonRequest<ScientificArtifact[]>(`${origin}/api/projects/${project.body.id}/artifacts`, { headers: authorization });
  const versions = (artifactId: string) => jsonRequest<ScientificArtifactVersion[]>(
    `${origin}/api/sessions/${session.body.id}/artifacts/${artifactId}/versions`, { headers: authorization });
  const originalArtifact = (await projectArtifacts()).body[0]!;
  const originalVersions = await versions(originalArtifact.id);
  assert.equal(originalVersions.body.length, 1);
  const originalVersion = originalVersions.body[0]!;

  // On a case-insensitive host ?conflict=overwrite would replace report.md
  // before the catalog guard ran. The preflight must fail this entry first and
  // leave the file, the Artifact size and its version untouched.
  const refusedUpload = await upload("REPORT.md", "replacement\n", "overwrite");
  assert.equal(refusedUpload.response.status, 201);
  assert.equal(refusedUpload.body.uploaded[0]?.status, "failed");
  assert.match(refusedUpload.body.errors[0]?.error ?? "", /ARTIFACT_NAME_COLLISION/);
  assert.equal(await (await fetch(`${origin}/api/sessions/${session.body.id}/file?path=report.md`, { headers: authorization })).text(), "original\n");
  assert.deepEqual((await jsonRequest<WorkspaceFile[]>(`${origin}/api/sessions/${session.body.id}/files`, { headers: authorization })).body.map((file) => file.path), ["report.md"]);

  const afterUploadArtifacts = await projectArtifacts();
  assert.deepEqual(afterUploadArtifacts.body.map((artifact) => artifact.id), [originalArtifact.id]);
  const afterUploadVersions = await versions(originalArtifact.id);
  assert.deepEqual(afterUploadVersions.body.map((version) => [version.id, version.version, version.content]), [[originalVersion.id, 1, originalVersion.content]]);

  const refusedWrite = await jsonRequest<{ code?: string; error?: string }>(`${origin}/api/sessions/${session.body.id}/files`, {
    body: JSON.stringify({ content: "replacement\n", path: "REPORT.md" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(refusedWrite.response.status, 409);
  assert.equal(refusedWrite.body.code, "ARTIFACT_NAME_COLLISION");
  assert.match(refusedWrite.body.error ?? "", /report\.md/);
  assert.equal(await (await fetch(`${origin}/api/sessions/${session.body.id}/file?path=report.md`, { headers: authorization })).text(), "original\n");
  assert.deepEqual((await jsonRequest<WorkspaceFile[]>(`${origin}/api/sessions/${session.body.id}/files`, { headers: authorization })).body.map((file) => file.path), ["report.md"]);
  const afterWriteArtifacts = await projectArtifacts();
  assert.deepEqual(afterWriteArtifacts.body.map((artifact) => artifact.id), [originalArtifact.id]);
  assert.deepEqual((await versions(originalArtifact.id)).body.map((version) => [version.id, version.version, version.content]), [[originalVersion.id, 1, originalVersion.content]]);

  // createArtifactVersion trims the stored name; the route preflight must trim
  // too, or trailing whitespace (ignored by Windows on disk) would write first
  // and only then hit the catalog guard.
  const spacedWrite = await jsonRequest<{ code?: string; error?: string }>(`${origin}/api/sessions/${session.body.id}/files`, {
    body: JSON.stringify({ content: "spaced replacement\n", path: "REPORT.md " }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(spacedWrite.response.status, 409);
  assert.equal(spacedWrite.body.code, "ARTIFACT_NAME_COLLISION");
  assert.match(spacedWrite.body.error ?? "", /report\.md/);
  assert.equal(await (await fetch(`${origin}/api/sessions/${session.body.id}/file?path=report.md`, { headers: authorization })).text(), "original\n");
  assert.deepEqual((await jsonRequest<WorkspaceFile[]>(`${origin}/api/sessions/${session.body.id}/files`, { headers: authorization })).body.map((file) => file.path), ["report.md"]);
  assert.deepEqual((await projectArtifacts()).body.map((artifact) => artifact.id), [originalArtifact.id]);
  assert.deepEqual((await versions(originalArtifact.id)).body.map((version) => [version.id, version.version, version.content]), [[originalVersion.id, 1, originalVersion.content]]);
});

test("WSP-004 a reserved device name in an upload answers 400 and names the file", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `wsp-reserved-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Reserved device name" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Reserved device name" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  // The guard refuses the name while the parts are read, before anything is
  // written, so the caller sees its own bad input and can say what to rename.
  const form = new FormData();
  form.append("files", new Blob([Buffer.from("metric,value\nrows,3\n")], { type: "text/csv" }), "CON.csv");
  const refused = await jsonRequest<{ error?: string }>(
    `${origin}/api/sessions/${session.body.id}/workspace/upload`,
    { body: form, headers: authorization, method: "POST" },
  );
  assert.equal(refused.response.status, 400);
  assert.match(refused.body.error ?? "", /CON\.csv/);
  assert.match(refused.body.error ?? "", /reserved device name/);
  // Nothing landed under the refused name, so the workspace still holds nothing.
  const listed = await jsonRequest<WorkspaceFile[]>(
    `${origin}/api/sessions/${session.body.id}/files`,
    { headers: authorization },
  );
  assert.deepEqual(listed.body, []);
});

test("WSP-005 a reserved device name on the file-write route answers 400 and writes nothing", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `wsp-device-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Reserved device name write" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Reserved device name write" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  const write = async (path: string) => jsonRequest<{ error?: string }>(
    `${origin}/api/sessions/${session.body.id}/files`,
    {
      body: JSON.stringify({ content: "x", path }),
      headers: { ...authorization, "content-type": "application/json" },
      method: "POST",
    },
  );
  // Refused on every host: the plain device name, the extension form, the trailing
  // space Windows ignores, the named-stream syntax, and the backslash spelling that
  // is one segment on POSIX but a nested device path on Windows.
  for (const path of ["CON", "nul.txt", "COM1.log", "CON .csv", "nul:stream", "con:$DATA", "CON\\notes.txt", "notes\\CON.txt"]) {
    const refused = await write(path);
    assert.equal(refused.response.status, 400, path);
    assert.match(refused.body.error ?? "", /reserved Windows device/, path);
  }
  const named = await write("CON");
  assert.match(named.body.error ?? "", /"CON"/);
  // A name that merely begins with a reserved word is an ordinary file.
  const accepted = await write("conifer.csv");
  assert.equal(accepted.response.status, 201);
  // Nothing landed under a refused name.
  const listed = await jsonRequest<WorkspaceFile[]>(
    `${origin}/api/sessions/${session.body.id}/files`,
    { headers: authorization },
  );
  assert.deepEqual(listed.body.map((file) => file.path), ["conifer.csv"]);
});

test("same-named uploads remain physically isolated and append one Project artifact version chain", { id: "session-isolation-artifact-version-chain" }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `wsp-iso-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const headers = { ...authorization, "content-type": "application/json" };
  const createLane = async (lane: "a" | "b") => {
    const requests: Array<{ authorization?: string; messages?: Array<{ content?: unknown; role?: string }>; model?: string }> = [];
    const responseText = `Model response owned by session ${lane}`;
    const provider = await startTextModel(context, false, { responseText, requests });
    const apiToken = `fixture-model-token-${lane}`;
    const model = await createTestModel(origin, { baseUrl: provider.baseUrl, model: `model-${lane}`, name: `Model ${lane}`, apiToken });
    const skill = await jsonRequest<SkillDetail>(`${origin}/api/skills`, {
      headers, method: "POST", body: JSON.stringify({ name: `isolation-skill-${lane}`,
        description: `Synthetic skill for lane ${lane}`, instructions: `# Skill for lane ${lane}\n\nUse only inputs from this lane.` }),
    });
    assert.equal(skill.response.status, 201);
    return { model, apiToken, requests, responseText, skill: skill.body };
  };
  const laneA = await createLane("a");
  const laneB = await createLane("b");
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Isolation" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const sessionA = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: laneA.model.id, title: "A", approvalMode: "ask_for_dangerous",
      settingsOverrides: { skillSelectionMode: "selected", enabledSkillIds: [laneA.skill.id], enabledConnectorIds: ["arxiv"] } }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const sessionB = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: laneB.model.id, title: "B", approvalMode: "always_allow",
      settingsOverrides: { skillSelectionMode: "selected", enabledSkillIds: [laneB.skill.id], enabledConnectorIds: ["pubmed"] } }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(sessionA.response.status, 201);
  assert.equal(sessionB.response.status, 201);
  for (const [sessionId, content] of [
    [sessionA.body.id, "session-a"],
    [sessionB.body.id, "session-b"],
  ] as const) {
    const form = new FormData();
    form.append("files", new Blob([Buffer.from(content)]), "input.csv");
    const uploaded = await jsonRequest<WorkspaceUploadResult>(
      `${origin}/api/sessions/${sessionId}/workspace/upload`,
      { body: form, headers: authorization, method: "POST" },
    );
    assert.equal(uploaded.response.status, 201);
  }
  const readA = await (await fetch(`${origin}/api/sessions/${sessionA.body.id}/file?path=input.csv`, { headers: authorization })).text();
  const readB = await (await fetch(`${origin}/api/sessions/${sessionB.body.id}/file?path=input.csv`, { headers: authorization })).text();
  assert.equal(readA, "session-a");
  assert.equal(readB, "session-b");
  const artifacts = await jsonRequest<ScientificArtifact[]>(
    `${origin}/api/projects/${project.body.id}/artifacts`,
    { headers: authorization },
  );
  assert.equal(artifacts.body.length, 1);
  assert.equal(artifacts.body[0]?.name, "input.csv");
  const versions = await jsonRequest<ScientificArtifactVersion[]>(
    `${origin}/api/projects/${project.body.id}/artifacts/${artifacts.body[0]!.id}/versions`,
    { headers: authorization },
  );
  assert.equal(versions.response.status, 200);
  assert.deepEqual(versions.body.map((version) => [version.version, version.sessionId]), [[1, sessionA.body.id], [2, sessionB.body.id]]);
  await Promise.all(([
    [sessionA.body, laneA, "ask_for_dangerous", "session-a", versions.body[0]!, "arxiv"],
    [sessionB.body, laneB, "always_allow", "session-b", versions.body[1]!, "pubmed"],
  ] as const).map(async ([session, lane, approvalMode, content, version, connector]) => {
    const current = await jsonRequest<Session>(`${origin}/api/sessions/${session.id}`, { headers: authorization });
    assert.equal(current.response.status, 200);
    assert.equal(current.body.modelId, lane.model.id);
    assert.equal(current.body.approvalMode, approvalMode);
    assert.deepEqual(current.body.enabledConnectorIds, [connector]);
    const run = await fetch(`${origin}/api/sessions/${session.id}/messages`, {
      headers, method: "POST", signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({ content: `Continue research owned by ${content}.` }),
    });
    assert.equal(run.status, 200);
    const events = parseSseEvents(await run.text());
    assert.ok(events.some((event) => event.type === "run.completed"));
    assert.ok(lane.requests.some((request) => request.model === lane.model.model));
    assert.ok(lane.requests.every((request) => request.authorization === `Bearer ${lane.apiToken}`));
    const reloaded = await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.id}`, { headers: authorization });
    const assistant = reloaded.body.messages.filter((message) => message.role === "assistant");
    assert.deepEqual(assistant.map((message) => message.content), [lane.responseText]);
    const manifests = await jsonRequest<PromptManifest[]>(`${origin}/api/sessions/${session.id}/prompt-manifests`, { headers: authorization });
    assert.ok(manifests.body.length > 0);
    for (const manifest of manifests.body) {
      assert.equal(manifest.modelProfileId, lane.model.id);
      assert.equal(manifest.sessionId, session.id);
      assert.deepEqual(manifest.runtimeSettings.enabledConnectorIds, [connector]);
      assert.ok(manifest.skillRefs.some((ref) => ref.id === lane.skill.id));
      // Swarm currently exposes every installed Skill to every Run.
      if (!onJiuwenSwarm) assert.deepEqual(manifest.skillRefs.map(({ id }) => id), [lane.skill.id]);
    }
    const provenance = await jsonRequest<ArtifactVersionProvenance>(
      `${origin}/api/sessions/${session.id}/artifact-versions/${version.id}/provenance`, { headers: authorization },
    );
    assert.equal(provenance.response.status, 200);
    assert.equal(provenance.body.version.id, version.id);
    assert.equal(provenance.body.version.sessionId, session.id);
    assert.equal(provenance.body.version.content.hash, createHash("sha256").update(content).digest("hex"));
  }));
});

test("GJ-03 retries an upload interrupted between workspace write and artifact registration", { id: "gj03-artifact-registration-retry" }, async (context) => {
  const root = resolve(process.cwd(), ".tmp", `artifact-retry-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    headers: authorization, method: "POST", body: JSON.stringify({ name: "Artifact retry" }),
  });
  assert.equal(project.response.status, 201);
  const sessionUrl = `${origin}/api/sessions/${project.body.firstSession.id}`;
  const artifactsUrl = `${origin}/api/projects/${project.body.id}/artifacts`;
  const content = "value\n42\n";
  const create = SessionStore.prototype.createArtifactVersion;
  let failOnce = true;
  const publish = context.mock.method(SessionStore.prototype, "createArtifactVersion", async function (
    this: SessionStore, input: Parameters<typeof create>[0],
  ) {
    if (failOnce) {
      failOnce = false;
      throw new Error("injected artifact-store failure");
    }
    return create.call(this, input);
  });
  const upload = async () => {
    const form = new FormData();
    form.append("files", new Blob([content]), "result.csv");
    return jsonRequest<WorkspaceUploadResult>(`${sessionUrl}/workspace/upload?conflict=overwrite`, {
      body: form, headers: authorization, method: "POST",
    });
  };
  const failed = await upload();
  assert.equal(failed.response.status, 201);
  assert.deepEqual(failed.body.uploaded.map(({ status }) => status), ["failed"]);
  assert.equal(publish.mock.callCount(), 1);
  const workspaceFile = await fetch(`${sessionUrl}/file?path=result.csv`, { headers: authorization });
  assert.equal(workspaceFile.status, 200);
  assert.equal(await workspaceFile.text(), content);
  assert.deepEqual((await jsonRequest<ScientificArtifact[]>(artifactsUrl, { headers: authorization })).body, []);

  const retried = await upload();
  assert.equal(retried.response.status, 201);
  assert.deepEqual(retried.body.errors, []);
  const { body: artifacts } = await jsonRequest<ScientificArtifact[]>(artifactsUrl, { headers: authorization });
  assert.equal(artifacts.length, 1);
  assert.equal(artifacts[0]?.name, "result.csv");
  const versions = await jsonRequest<ScientificArtifactVersion[]>(`${artifactsUrl}/${artifacts[0]!.id}/versions`, { headers: authorization });
  assert.equal(versions.response.status, 200);
  const hash = createHash("sha256").update(content).digest("hex");
  assert.deepEqual(versions.body.map(({ version, content }) => [version, content.hash]), [[1, hash]]);
  const provenance = await jsonRequest<ArtifactVersionProvenance>(`${sessionUrl}/artifact-versions/${versions.body[0]!.id}/provenance`, { headers: authorization });
  assert.equal(provenance.response.status, 200);
  assert.equal(provenance.body.version.id, versions.body[0]?.id);
  assert.equal(provenance.body.version.content.hash, hash);
  assert.equal(provenance.body.version.sessionId, project.body.firstSession.id);
});

test("artifact outputs endpoint is Session-scoped and rejects an unknown Session", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-outputs-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Artifact outputs API" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(project.response.status, 201, JSON.stringify(project.body));
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ title: "Outputs" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(session.response.status, 201, JSON.stringify(session.body));

  const outputs = await jsonRequest<SessionArtifactOutput[]>(
    `${origin}/api/sessions/${session.body.id}/artifact-outputs`,
    { headers: authorization },
  );
  assert.equal(outputs.response.status, 200, JSON.stringify(outputs.body));
  assert.deepEqual(outputs.body, []);
  assert.equal((await fetch(`${origin}/api/sessions/missing/artifact-outputs`, { headers: authorization })).status, 404);
  const directory = await jsonRequest<SessionArtifactOutput[]>(
    `${origin}/api/sessions/${session.body.id}/artifact-directory`,
    { headers: authorization },
  );
  assert.equal(directory.response.status, 200, JSON.stringify(directory.body));
  assert.deepEqual(directory.body, []);
  assert.equal((await fetch(`${origin}/api/sessions/missing/artifact-directory`, { headers: authorization })).status, 404);
});

test("Artifact deletion endpoint logically deletes without removing history or workspace files", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `artifact-lifecycle-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Artifact deletion" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const otherProject = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Other project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ modelId: model.id, title: "Deletion Session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const form = new FormData();
  form.append("files", new Blob([Buffer.from("value\n1\n")], { type: "text/csv" }), "result.csv");
  const upload = await jsonRequest<WorkspaceUploadResult>(
    `${origin}/api/sessions/${session.body.id}/workspace/upload`,
    { body: form, headers: authorization, method: "POST" },
  );
  assert.equal(upload.response.status, 201);

  const initial = await jsonRequest<ScientificArtifact[]>(
    `${origin}/api/projects/${project.body.id}/artifacts`,
    { headers: authorization },
  );
  assert.equal(initial.body.length, 1);
  const originalArtifact = initial.body[0]!;
  const originalVersions = await jsonRequest<ScientificArtifactVersion[]>(
    `${origin}/api/projects/${project.body.id}/artifacts/${originalArtifact.id}/versions`,
    { headers: authorization },
  );
  assert.equal(originalVersions.body.length, 1);

  const crossProject = await jsonRequest<{ error: string }>(
    `${origin}/api/projects/${otherProject.body.id}/artifacts/${originalArtifact.id}`,
    { headers: authorization, method: "DELETE" },
  );
  assert.equal(crossProject.response.status, 404);

  const deletion = await jsonRequest<{ deleted: string }>(
    `${origin}/api/projects/${project.body.id}/artifacts/${originalArtifact.id}`,
    { headers: authorization, method: "DELETE" },
  );
  assert.equal(deletion.response.status, 200);
  assert.equal(deletion.body.deleted, originalArtifact.id);
  const afterDeletion = await jsonRequest<ScientificArtifact[]>(
    `${origin}/api/projects/${project.body.id}/artifacts`,
    { headers: authorization },
  );
  assert.deepEqual(afterDeletion.body, []);
  const retainedVersions = await jsonRequest<ScientificArtifactVersion[]>(
    `${origin}/api/projects/${project.body.id}/artifacts/${originalArtifact.id}/versions`,
    { headers: authorization },
  );
  assert.deepEqual(retainedVersions.body.map((version) => version.id), [originalVersions.body[0]!.id]);
  const retainedContent = await fetch(
    `${origin}/api/projects/${project.body.id}/artifact-versions/${originalVersions.body[0]!.id}/content`,
    { headers: authorization },
  );
  assert.equal(retainedContent.status, 200);
  assert.equal(await retainedContent.text(), "value\n1\n");
  const workspaceContent = await fetch(
    `${origin}/api/sessions/${session.body.id}/file?path=result.csv`,
    { headers: authorization },
  );
  assert.equal(workspaceContent.status, 200);
  assert.equal(await workspaceContent.text(), "value\n1\n");
  assert.equal((await fetch(
    `${origin}/api/projects/${project.body.id}/artifacts/${originalArtifact.id}`,
    { headers: authorization, method: "DELETE" },
  )).status, 200);

  const replacementForm = new FormData();
  replacementForm.append("files", new Blob([Buffer.from("value\n2\n")], { type: "text/csv" }), "result.csv");
  const replacementUpload = await jsonRequest<WorkspaceUploadResult>(
    `${origin}/api/sessions/${session.body.id}/workspace/upload?conflict=overwrite`,
    { body: replacementForm, headers: authorization, method: "POST" },
  );
  assert.equal(replacementUpload.response.status, 201);
  const replacementArtifacts = await jsonRequest<ScientificArtifact[]>(
    `${origin}/api/projects/${project.body.id}/artifacts`,
    { headers: authorization },
  );
  assert.equal(replacementArtifacts.body.length, 1);
  assert.equal(replacementArtifacts.body[0]?.name, "result.csv");
  assert.notEqual(replacementArtifacts.body[0]?.id, originalArtifact.id);
  const replacementVersions = await jsonRequest<ScientificArtifactVersion[]>(
    `${origin}/api/projects/${project.body.id}/artifacts/${replacementArtifacts.body[0]!.id}/versions`,
    { headers: authorization },
  );
  assert.deepEqual(replacementVersions.body.map((version) => version.version), [1]);
});

test("recovery cancels and replays undecided approvals for run and subagent scopes", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `recover-approvals-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  let store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "test-token",
    baseUrl: "https://models.example.test/v1",
    model: "test-model",
    name: "Test model",
  });
  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Recovery approvals");
  const session = await store.createSession(project.id, "Recovery approvals");
  const run = await store.createSessionRun({
    prompt: "Interrupted by a process exit",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  await store.updateSessionRunStatus(session.id, run.id, "running", { startedAt: new Date().toISOString() });
  const subagent = await store.createSubagent(session.id, run.id, {
    description: "Python delegate",
    prompt: "Run a Python check",
    subagentType: "general-purpose",
  });
  const versions = new VersionStore(tempRoot);
  const history = [{ role: "user", content: "Completed context, not a command to replay" }];
  const after = await versions.putRecord("AgentStateSnapshot", { history });
  const step = await versions.putRecord("TrajectoryStep", { after });
  const refs = await RefStore.open(versions);
  try { await refs.commit(versions, `agents/${encodeURIComponent(`subagent:${subagent.id}`)}/head`, null, step); }
  finally { refs.close(); }

  const runScoped = await store.requestPermission(
    session.id, "code", "workspace-code", "Run python code", { executionId: run.id });
  const subagentScoped = await store.requestPermission(
    session.id, "code", "workspace-code", "Run python code in subagent", { executionId: subagent.id });
  if (runScoped.allowed || subagentScoped.allowed) throw new Error("Expected pending permission requests");

  store = new SessionStore(tempRoot);
  await store.load();
  await recoverSessionRuns(store);

  assert.equal(store.listSubagents(session.id).find((child) => child.id === subagent.id)?.status, "failed", "a crashed child cannot remain permanently busy");
  const recoveredContext = store.listSubagents(session.id).find((child) => child.id === subagent.id)!.contextRef!;
  assert.deepEqual((await versions.readRecord<{ history: unknown[] }>(recoveredContext, "SubagentContext")).value.history, history);
  assert.equal(store.getPermissionRequest(runScoped.request.id)?.state, "cancelled");
  assert.equal(store.getPermissionRequest(subagentScoped.request.id)?.state, "cancelled");
  const replay = await store.listSessionRunEvents(session.id, run.id);
  const resolved = replay.flatMap((record) =>
    record.event.type === "permission.resolved" ? [record.event.request] : []);
  assert.deepEqual(
    resolved.map((request) => request.id).toSorted(),
    [runScoped.request.id, subagentScoped.request.id].toSorted(),
    "both scopes reach a persisted terminal event exactly once",
  );
  for (const request of resolved) {
    assert.equal(request.state, "cancelled");
    assert.ok(request.decidedAt);
  }
  const last = replay.at(-1);
  assert.ok(last?.event.type === "run.status" && last.event.status === "interrupted");
});

test("cancelling a run while a subagent approval is pending persists its terminal state once", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `subagent-cancel-approval-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { subagentUsesPython: true });
  const model = await createTestModel(origin, {
    baseUrl: fixture.baseUrl,
    model: "subagent-cancel-model",
    name: "Subagent cancel model",
  });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Subagent cancel project" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    body: JSON.stringify({ approvalMode: "ask_for_dangerous", modelId: model.id, title: "Subagent cancel session" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    body: JSON.stringify({ content: "Delegate a Python permission check." }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(run.status, 200);
  assert.ok(run.body);
  const reader = run.body.getReader();
  const decoder = new TextDecoder();
  let stream = "";
  let permissionRequestId: string | undefined;
  while (!permissionRequestId) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, "run ended before the subagent permission request");
    stream += decoder.decode(chunk.value, { stream: true });
    const completed = stream.slice(0, Math.max(0, stream.lastIndexOf("\n\n") + 2));
    const required = parseSseEvents(completed).find((event) => event.type === "permission.required");
    permissionRequestId = (required?.request as { id?: string } | undefined)?.id;
  }
  const runId = parseSseEvents(stream).find((event) => event.type === "run.started")?.runId as string | undefined;
  assert.ok(runId);

  const cancel = await fetch(`${origin}/api/sessions/${session.body.id}/runs/current/cancel`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(cancel.status, 200);
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    stream += decoder.decode(chunk.value, { stream: true });
  }

  const replay = await listRunEvents(origin, session.body.id, runId);
  const resolved = replay.filter((record) =>
    record.event.type === "permission.resolved" && record.event.request.id === permissionRequestId);
  assert.equal(resolved.length, 1, "the subagent-scoped approval reaches its terminal event exactly once");
  const record = resolved[0]!;
  assert.equal(record.event.type === "permission.resolved" && record.event.request.state, "cancelled");
  assert.ok(record.event.type === "permission.resolved" && record.event.request.decidedAt);
});

test("stopping a child Agent closes only its wake gate and joins its active model call", { tags: ["status:unreviewed"] }, async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `subagent-stop-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => rm(tempRoot, { recursive: true, force: true }));
  const { origin } = await startTestApi(context, tempRoot);
  const fixture = await startSubagentModel(context, { pauseSubagent: true });
  context.after(() => fixture.releaseSubagent());
  const model = await createTestModel(origin, { baseUrl: fixture.baseUrl, model: "stop-child", name: "Stop child" });
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    method: "POST", headers: { ...authorization, "content-type": "application/json" }, body: JSON.stringify({ name: "Stop child" }),
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    method: "POST", headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ title: "Stop child", modelId: model.id, approvalMode: "always_allow" }),
  });
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    method: "POST", headers: { ...authorization, "content-type": "application/json" }, body: JSON.stringify({ content: "Delegate inspection" }),
  });
  const streamPromise = run.text();
  await fixture.subagentStarted;
  const children = await jsonRequest<Subagent[]>(`${origin}/api/sessions/${session.body.id}/subagents`, { headers: authorization });
  const childId = children.body[0]!.id;
  const stop = await fetch(`${origin}/api/sessions/${session.body.id}/subagents/${childId}/stop`, { method: "POST", headers: authorization });
  assert.equal(stop.status, 200);
  const stream = await streamPromise;
  assert.match(stream, /"type":"run.completed"/);
  assert.doesNotMatch(stream, /"type":"run.cancelled"/);
  const finished = await jsonRequest<Subagent[]>(`${origin}/api/sessions/${session.body.id}/subagents`, { headers: authorization });
  assert.equal(finished.body[0]?.status, "cancelled");
  const db = new DatabaseSync(resolve(tempRoot, "catalog.sqlite"), { readOnly: true });
  try {
    const gate = db.prepare("SELECT stopped FROM agent_instance_wake_gates WHERE session = ? AND agent = ?").get(session.body.id, `subagent:${childId}`);
    assert.equal(gate?.stopped, 1);
    const parent = db.prepare("SELECT stopped FROM agent_wake_gates WHERE session = ?").get(session.body.id);
    assert.equal(parent?.stopped, 0);
  } finally { db.close(); }
  assert.equal((await fetch(`${origin}/api/sessions/${session.body.id}/subagents/not-owned/stop`, { method: "POST", headers: authorization })).status, 404);
  fixture.releaseSubagent();
});

test("delta coalescing merges streamed text without reordering surrounding events", async () => {
  const published: RunStreamEvent[] = [];
  const sink = createDeltaCoalescingSink((event) => { published.push(event); }, 10_000, 1_000);
  void sink.emit({ delta: "Hel", type: "assistant.delta" });
  void sink.emit({ delta: "lo", type: "assistant.delta" });
  void sink.emit({ trace: { id: "tool-1", name: "run_python", status: "running" }, type: "tool.started" });
  void sink.emit({ delta: "wor", type: "assistant.delta" });
  await sink.flush();
  assert.deepEqual(published, [
    { delta: "Hello", type: "assistant.delta" },
    { trace: { id: "tool-1", name: "run_python", status: "running" }, type: "tool.started" },
    { delta: "wor", type: "assistant.delta" },
  ], "a non-delta event closes the window before it publishes");

  const sized: RunStreamEvent[] = [];
  const sizedSink = createDeltaCoalescingSink((event) => { sized.push(event); }, 10_000, 5);
  void sizedSink.emit({ delta: "abc", type: "assistant.delta" });
  void sizedSink.emit({ delta: "def", type: "assistant.delta" });
  assert.deepEqual(sized, [{ delta: "abcdef", type: "assistant.delta" }], "the size cap closes a window");

  const turns: RunStreamEvent[] = [];
  const turnSink = createDeltaCoalescingSink((event) => { turns.push(event); }, 10_000, 1_000);
  void turnSink.emit({ delta: "a", turn: 1, type: "assistant.thinking.delta" });
  void turnSink.emit({ delta: "b", turn: 2, type: "assistant.thinking.delta" });
  void turnSink.emit({ delta: "c", type: "assistant.delta" });
  await turnSink.flush();
  assert.deepEqual(turns, [
    { delta: "a", turn: 1, type: "assistant.thinking.delta" },
    { delta: "b", turn: 2, type: "assistant.thinking.delta" },
    { delta: "c", type: "assistant.delta" },
  ], "turn and stream changes never merge across a boundary");
});

test("delta coalescing publishes a window when its timer fires", async () => {
  const published: RunStreamEvent[] = [];
  const sink = createDeltaCoalescingSink((event) => { published.push(event); }, 20, 1_000);
  void sink.emit({ delta: "slow ", type: "assistant.delta" });
  void sink.emit({ delta: "stream", type: "assistant.delta" });
  await new Promise((settle) => setTimeout(settle, 80));
  assert.deepEqual(published, [{ delta: "slow stream", type: "assistant.delta" }]);
  await sink.flush();
  assert.equal(published.length, 1, "an empty buffer flushes to nothing");
});

test("delta coalescing preserves producer interval and cannot cross evidence boundaries", async () => {
  const published: RunStreamEvent[] = [];
  const sink = createDeltaCoalescingSink(event => { published.push(event); }, 10_000);
  const evidence = { agentId: "main:s", agentRunId: "a", requestExecutionId: "r", turn: 0, recordedAt: "2026-09-15T10:00:00.000Z" };
  await sink.emit({ type: "assistant.delta", responseId: "response", delta: "a", evidence });
  await sink.emit({ type: "assistant.delta", responseId: "response", delta: "b", evidence: { ...evidence, recordedAt: "2026-09-15T10:00:02.000Z" } });
  await sink.emit({ type: "assistant.delta", responseId: "response", delta: "c", evidence: { ...evidence, agentRunId: "b" } });
  await sink.flush();
  assert.equal(published.length, 2);
  assert.deepEqual(published[0], { type: "assistant.delta", responseId: "response", delta: "ab",
    evidence: { ...evidence, endedAt: "2026-09-15T10:00:02.000Z" } });
  assert.equal(published[1]!.evidence!.agentRunId, "b");
  assert.equal("endedAt" in evidence, false, "coalescing must not mutate producer metadata");
});

test("delta coalescing never merges text across response identities", async () => {
  const published: RunStreamEvent[] = [];
  const sink = createDeltaCoalescingSink((event) => { published.push(event); }, 10_000, 1_000);
  void sink.emit({ delta: "first ", responseId: "response-1", type: "assistant.delta" });
  void sink.emit({ delta: "attempt", responseId: "response-1", type: "assistant.delta" });
  // Same type, no turn change — only the response identity differs (a retry
  // after input-overflow recovery). The open window must flush first.
  void sink.emit({ delta: "second ", responseId: "response-2", type: "assistant.delta" });
  void sink.emit({ delta: "attempt", responseId: "response-2", type: "assistant.delta" });
  await sink.flush();
  assert.deepEqual(published, [
    { delta: "first attempt", responseId: "response-1", type: "assistant.delta" },
    { delta: "second attempt", responseId: "response-2", type: "assistant.delta" },
  ], "merged text never crosses a model-response boundary");

  const thinking: RunStreamEvent[] = [];
  const thinkingSink = createDeltaCoalescingSink((event) => { thinking.push(event); }, 10_000, 1_000);
  void thinkingSink.emit({ delta: "reason ", responseId: "response-1", turn: 1, type: "assistant.thinking.delta" });
  // Same response, different channel: thinking and text never interleave.
  void thinkingSink.emit({ delta: "answer", responseId: "response-1", type: "assistant.delta" });
  await thinkingSink.flush();
  assert.deepEqual(thinking, [
    { delta: "reason ", responseId: "response-1", turn: 1, type: "assistant.thinking.delta" },
    { delta: "answer", responseId: "response-1", type: "assistant.delta" },
  ], "channels of one response stay separate windows");
});

test("response lifecycle events flush the open delta window before publishing", async () => {
  const published: RunStreamEvent[] = [];
  const sink = createDeltaCoalescingSink((event) => { published.push(event); }, 10_000, 1_000);
  void sink.emit({ delta: "partial", responseId: "response-1", type: "assistant.delta" });
  void sink.emit({ responseId: "response-1", turn: 1, type: "assistant.response.settled" });
  void sink.emit({ responseId: "response-2", turn: 1, type: "assistant.response.started" });
  await sink.flush();
  assert.deepEqual(published, [
    { delta: "partial", responseId: "response-1", type: "assistant.delta" },
    { responseId: "response-1", turn: 1, type: "assistant.response.settled" },
    { responseId: "response-2", turn: 1, type: "assistant.response.started" },
  ], "lifecycle boundaries order strictly around buffered deltas");
});

test("publishing routes growable payloads into child streams and keeps the main timeline slim", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `stream-routing-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const store = new SessionStore(tempRoot);
  await store.load();
  const model = await store.createModel({
    apiToken: "test-token",
    baseUrl: "https://models.example.test/v1",
    model: "test-model",
    name: "Test model",
  });
  await store.replaceGlobalSettings({ modelId: model.id });
  const project = await store.createProject("Stream routing");
  const session = await store.createSession(project.id, "Stream routing");
  const run = await store.createSessionRun({
    prompt: "Route child streams",
    sessionId: session.id,
    settingsSnapshot: store.resolveRuntimeSettings(session.id).effective,
  });
  const subagent = await store.createSubagent(session.id, run.id, {
    description: "Delegate",
    prompt: "Do the delegated work",
    subagentType: "general-purpose",
  });

  const output = await publishRunEvent(store, session.id, run.id, {
    chunk: "stdout:\n121932799878",
    toolCallId: "call-1",
    type: "tool.output",
  });
  assert.equal(output.sequence, 0, "child payloads carry no main-stream cursor");
  const toolStream = await store.listRunStreamEvents(session.id, run.id, "tool-call-1");
  assert.equal(toolStream.length, 1);
  assert.ok(toolStream[0]?.event.type === "tool.output" && toolStream[0].event.chunk.includes("121932799878"));

  await publishRunEvent(store, session.id, run.id, {
    step: subagent.steps[0]!,
    subagentId: subagent.id,
    type: "subagent.step",
  });
  const subagentStream = await store.listRunStreamEvents(session.id, run.id, `subagent-${subagent.id}`);
  assert.equal(subagentStream.length, 1, "subagent process events live in their own stream");

  const evidence = { agentId: `subagent:${subagent.id}`, agentRunId: "child-run", requestExecutionId: "child-request", turn: 0,
    recordedAt: "2026-09-15T10:00:00.000Z" };
  await publishRunEvent(store, session.id, run.id, { type: "agent.record", name: "context.captured", evidence });
  const childRecords = await store.listRunStreamEvents(session.id, run.id, `subagent-${subagent.id}`);
  assert.equal(childRecords.length, 2);
  assert.deepEqual(childRecords[1]!.event.evidence, evidence);

  await publishRunEvent(store, session.id, run.id, { subagent, type: "subagent.updated" });
  const main = await store.listSessionRunEvents(session.id, run.id);
  assert.deepEqual(main.map((record) => record.event.type), ["subagent.updated"],
    "only the slim milestone reaches the main timeline");
  const milestone = main[0]!;
  assert.ok(milestone.event.type === "subagent.updated" && milestone.event.subagent.steps.length === 0,
    "the persisted milestone does not repeat accumulated steps");
  assert.ok(subagent.steps.length > 0, "the source subagent still owns its steps");
});

test("the model catalog endpoint serves the packaged snapshot and keeps it when a refresh fails", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-catalog-api-${Date.now()}-${process.pid}`);
  await mkdir(resolve(tempRoot, "packaged"), { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  const document = (contextWindow: number) => ({
    openai: {
      doc: "https://developers.openai.com/api/docs/api-reference/introduction",
      id: "openai",
      models: {
        "gpt-5.5": {
          cost: { input: 1.25, output: 10 },
          id: "gpt-5.5",
          limit: { context: contextWindow, output: 128_000 },
          modalities: { input: ["text", "image"], output: ["text"] },
          name: "GPT-5.5",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh"] }],
        },
      },
    },
  });
  const bundledPath = resolve(tempRoot, "packaged/models-dev.json");
  await writeFile(bundledPath, JSON.stringify({
    fetchedAt: "2026-08-20T00:00:00.000Z",
    payload: document(400_000),
    sourceUrl: "https://models.dev/api.json",
  }), "utf8");

  let downloadFails = false;
  const server = createApiServer(
    { ...testConfig(tempRoot, "http://127.0.0.1:1"), modelCatalogPath: bundledPath },
    {
      fetchModelCatalog: async () => {
        if (downloadFails) throw new ModelCatalogFetchError("The model catalog is unreachable: connect ECONNREFUSED");
        return document(1_050_000);
      },
    },
  );
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  assert.equal((await fetch(`${origin}/api/model-catalog`)).status, 401);
  const packaged = await jsonRequest<ModelCatalogDetails>(`${origin}/api/model-catalog`, { headers: authorization });
  assert.equal(packaged.body.snapshot?.origin, "bundled");
  assert.equal(packaged.body.snapshot?.fetchedAt, "2026-08-20T00:00:00.000Z");
  assert.equal(packaged.body.sourceUrl, "https://models.dev/api.json");
  assert.equal(
    packaged.body.snapshot?.records.find((record) => record.key === "gpt-5.5")?.contextWindow,
    400_000,
    "the Web app receives the records it needs for its own synchronous lookups",
  );

  const refreshed = await jsonRequest<ModelCatalogDetails>(`${origin}/api/model-catalog/refresh`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(refreshed.response.status, 200);
  assert.equal(refreshed.body.snapshot?.origin, "downloaded");
  assert.notEqual(refreshed.body.snapshot?.fetchedAt, "2026-08-20T00:00:00.000Z");
  assert.equal(
    refreshed.body.snapshot?.records.find((record) => record.key === "gpt-5.5")?.contextWindow,
    1_050_000,
  );

  downloadFails = true;
  const failure = await jsonRequest<ApiError>(`${origin}/api/model-catalog/refresh`, {
    headers: authorization,
    method: "POST",
  });
  assert.equal(failure.response.status, 502);
  assert.match(failure.body.error, /unreachable/);
  const afterFailure = await jsonRequest<ModelCatalogDetails>(`${origin}/api/model-catalog`, { headers: authorization });
  assert.deepEqual(
    afterFailure.body.snapshot?.fetchedAt,
    refreshed.body.snapshot?.fetchedAt,
    "a failed refresh leaves the last successful catalog in place",
  );
});

test("provider model REST saves stated facts and shows them back on the listing", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `provider-model-facts-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  const upstream = createHttpServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      data: [{ id: "listed-model", context_length: 131_072, max_tokens: 8_192 }],
    }));
  });
  await new Promise<void>((resolveListen) => upstream.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => upstream.close(() => resolveClose())));
  const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const { origin } = await startTestApi(context, tempRoot);
  const provider = await jsonRequest<ModelProvider>(`${origin}/api/providers`, {
    body: JSON.stringify({
      apiToken: "facts-provider-token",
      baseUrl: `${upstreamOrigin}/v1`,
      modelDiscovery: "openai-models",
      name: "Facts gateway",
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });

  // The listing reports 131,072 tokens; the operator knows this deployment
  // actually serves a longer window and states it by hand.
  const added = await jsonRequest<ModelProfile>(`${origin}/api/providers/${provider.body.id}/models`, {
    body: JSON.stringify({
      facts: {
        contextWindow: 1_000_000,
        pricing: { cachedInput: 0.05, currency: "CNY", input: 1, output: 4 },
        thinkingSupported: true,
      },
      model: "listed-model",
      vision: true,
    }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(added.response.status, 201);
  assert.equal(added.body.facts?.contextWindow, 1_000_000);
  assert.equal(added.body.facts?.pricing?.currency, "CNY");
  assert.equal(added.body.vision, true);

  const listing = await jsonRequest<ProviderModelList>(
    `${origin}/api/providers/${provider.body.id}/models`,
    { headers: authorization },
  );
  const row = listing.body.models.find((model) => model.id === "listed-model")!;
  assert.equal(row.remote?.contextWindow, 131_072, "the listing still reports what the vendor said");
  assert.equal(row.user?.contextWindow, 1_000_000, "and the row carries what the user stated");
  const resolved = resolveModelFacts(row);
  assert.equal(resolved.contextWindow, 1_000_000);
  assert.equal(resolved.origins.contextWindow, "user");
  assert.equal(resolved.maxOutputTokens, 8_192, "a fact the user left alone still comes from the listing");
  assert.equal(resolved.origins.maxOutputTokens, "remote");

  // A price that cannot be true is refused rather than stored.
  const rejected = await jsonRequest<ApiError>(`${origin}/api/providers/${provider.body.id}/models`, {
    body: JSON.stringify({ facts: { pricing: { currency: "USD", input: 1 } }, model: "listed-model" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(rejected.response.status, 400);
  assert.match(rejected.body.error, /must state both an input and an output rate/);
});

// Startup connects every enabled MCP source, and a bundled one is a child
// process. Before this was wired up, closing the listener left those children
// running: `node --test` finished every case and then hung forever with
// nothing left to serve, which reads as a broken test run rather than a leak.
test("closing the server closes the MCP transport it connected at startup", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `api-mcp-close-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  // Startup work that was already in flight can still be writing here while
  // the directory is being removed, which is a race in the cleanup, not a
  // finding about the server.
  context.after(() => rm(tempRoot, { force: true, maxRetries: 10, recursive: true, retryDelay: 50 }));
  let closed = 0;
  const mcpTransport: McpTransportClient = {
    ...offlineMcpTransport,
    close: async () => { closed += 1; },
  };
  const server = createProductionApiServer(testConfig(tempRoot), { mcpTransport });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));

  assert.equal(closed, 0, "the transport must stay open while the server is serving");
  await closeApiServer(server);

  assert.equal(closed, 1);
});

// --- WebPage content reverse-proxy from CAS data pool ---------------------

/** Spin up a tiny sidecar whose only job is to serve /web-pages/content-hash
 *  with whatever node set the test scenario needs. Each call resolves the
 *  requested web_page_id against the node list (matching node.id, the same
 *  encoding the API server passes through) and returns that node's
 *  content_hash. Returns the URL + a setter for the next node list. */
async function startFakeSidecar(context: TestContext, initial: { nodes?: Array<Record<string, unknown>>; reason?: string }): Promise<{ setNodes(nodes: Array<Record<string, unknown>>): void; url: string }> {
  let currentNodes = initial.nodes ?? [];
  const server = createHttpServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://sidecar.test");
    if (url.pathname === "/web-pages/content-hash") {
      const webPageId = url.searchParams.get("web_page_id");
      const node = currentNodes.find((n) => n.id === webPageId);
      const contentHash = (node?.extra as Record<string, unknown> | undefined)?.content_hash ?? null;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(`${JSON.stringify({ content_hash: contentHash })}\n`);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(`{}\n`);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  return {
    setNodes(nodes) { currentNodes = nodes; },
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
}

test("WPC-001 GET /api/sessions/<sid>/web-pages/<id>/content returns the CAS body with immutable cache headers", async (context) => {
  // Happy path: the WebPage node carries content_hash, the CAS blob exists,
  // and the endpoint streams it back verbatim with text/plain + immutable.
  const tempRoot = resolve(process.cwd(), ".tmp", `wpc-happy-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  // Land a real CAS blob in the data pool (same pool the broker's dataCas
  // uses).
  const bodyText = "BRCA1 is a tumor suppressor gene.";
  const contentHash = createHash("sha256").update(bodyText).digest("hex");
  const blobPath = resolve(tempRoot, "versioning", "data", "blobs", "sha256", contentHash);
  await mkdir(resolve(tempRoot, "versioning", "data", "blobs", "sha256"), { recursive: true });
  await writeFile(blobPath, bodyText, "utf8");

  const fake = await startFakeSidecar(context, {
    nodes: [
      {
        label: "WebPage",
        id: "url:https://example.test/brca1",
        extra: { url: "https://example.test/brca1", content_hash: contentHash, has_full_content: true },
      },
      { label: "WebPage", id: "wiki/BRCA1", extra: { identifier: "wiki/BRCA1", content_hash: contentHash } },
    ],
  });

  const server = createProductionApiServer({ ...testConfig(tempRoot), memoryGraph: { url: fake.url, internalToken: "test" } });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const project = await jsonRequest<{ project: { id: string }; firstSession: { id: string } }>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "WebPage content happy" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const sessionId = project.body.firstSession.id;
  // Toggle memory-graph on (default is off → /subgraph proxy returns empty).
  const enabled = await fetch(`${origin}/api/memory/settings`, {
    body: JSON.stringify({ enabled: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(enabled.status, 200);

  // URL-keyed WebPage: raw `url:` prefix in the id is what /subgraph returns
  // for a snippet-only/web_search WebPage.
  const urlResponse = await fetch(`${origin}/api/sessions/${sessionId}/web-pages/${encodeURIComponent("url:https://example.test/brca1")}/content`, { headers: authorization });
  assert.equal(urlResponse.status, 200);
  assert.equal(await urlResponse.text(), bodyText);
  assert.equal(urlResponse.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(urlResponse.headers.get("cache-control"), "public, max-age=31536000, immutable");

  // Identifier-keyed WebPage: a wiki path carries a `/` (and is therefore
  // percent-encoded in the URL). The handler must decode and match against
  // the bare id the sidecar returned.
  const idResponse = await fetch(`${origin}/api/sessions/${sessionId}/web-pages/${encodeURIComponent("wiki/BRCA1")}/content`, { headers: authorization });
  assert.equal(idResponse.status, 200);
  assert.equal(await idResponse.text(), bodyText);
});

test("WPC-002 GET /api/sessions/<sid>/web-pages/<id>/content returns 404 for every absent precondition", async (context) => {
  // Each precondition flips one variable from the happy path. The handler
  // must refuse with the documented message — session missing, WebPage
  // missing, content_hash missing, content_hash malformed, CAS blob gone.
  const tempRoot = resolve(process.cwd(), ".tmp", `wpc-404-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  // One real CAS blob + a WebPage that references it. We'll later delete the
  // blob to test the "CAS physically missing" branch.
  const realBody = "real body";
  const realHash = createHash("sha256").update(realBody).digest("hex");
  const blobPath = resolve(tempRoot, "versioning", "data", "blobs", "sha256", realHash);
  await mkdir(resolve(tempRoot, "versioning", "data", "blobs", "sha256"), { recursive: true });
  await writeFile(blobPath, realBody, "utf8");

  const fake = await startFakeSidecar(context, {
    nodes: [
      { label: "WebPage", id: "wp-hash", extra: { url: "https://example.test/has-hash", content_hash: realHash } },
      { label: "WebPage", id: "wp-snippet", extra: { url: "https://example.test/snippet-only" } },
      { label: "WebPage", id: "wp-bad-hash", extra: { url: "https://example.test/bad", content_hash: "not-a-hex-hash" } },
    ],
  });

  const server = createProductionApiServer({ ...testConfig(tempRoot), memoryGraph: { url: fake.url, internalToken: "test" } });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const project = await jsonRequest<{ project: { id: string }; firstSession: { id: string } }>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "WebPage content 404s" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const sessionId = project.body.firstSession.id;
  await fetch(`${origin}/api/memory/settings`, {
    body: JSON.stringify({ enabled: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });

  const expect = async (webPageId: string, expectedMessage: RegExp, expectedStatus = 404) => {
    const response = await fetch(`${origin}/api/sessions/${sessionId}/web-pages/${encodeURIComponent(webPageId)}/content`, { headers: authorization });
    assert.equal(response.status, expectedStatus, `expected ${expectedStatus} for ${webPageId}, got ${response.status}`);
    const body = await response.json() as { error?: string };
    assert.match(body.error ?? "", expectedMessage);
  };

  // session missing
  const missingSession = await fetch(`${origin}/api/sessions/${randomUUID()}/web-pages/wp-hash/content`, { headers: authorization });
  assert.equal(missingSession.status, 404);
  assert.match((await missingSession.json() as { error?: string }).error ?? "", /Session not found/);

  // WebPage missing from subgraph (id not in the sidecar's set)
  await expect("wp-does-not-exist", /WebPage not found or has no content_hash/);
  // WebPage present but no content_hash (snippet-only)
  await expect("wp-snippet", /WebPage not found or has no content_hash/);
  // content_hash malformed (defends against bad upstream data; 64-hex gate)
  await expect("wp-bad-hash", /WebPage not found or has no content_hash/);

  // CAS blob physically missing: delete the file, the endpoint must still
  // refuse rather than silently 500. The route reads the blob once, so a
  // missing object surfaces as ENOENT and becomes this 404.
  await rm(blobPath);
  await expect("wp-hash", /CAS blob missing for this content_hash/);

  // A corrupt copy is not a missing one: it must stay the loud 500 + warn the
  // route logs, never collapse into the same 404. This is the guard for the
  // composition with #680, where has() answers false instead of throwing.
  await writeFile(blobPath, "corrupted data pool copy", "utf8");
  await expect("wp-hash", /WebPage content read failed/, 500);
});

test("WPC-003 the web-page content endpoint requires auth like the rest of /api", async (context) => {
  // Without a Bearer token the gateway must return 401, never 200 — same
  // gate every other /api/sessions/<sid>/... route uses.
  const tempRoot = resolve(process.cwd(), ".tmp", `wpc-auth-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const fake = await startFakeSidecar(context, { nodes: [] });
  const server = createProductionApiServer({ ...testConfig(tempRoot), memoryGraph: { url: fake.url, internalToken: "test" } });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { server.close(() => resolveClose()); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const noAuth = await fetch(`${origin}/api/sessions/${randomUUID()}/web-pages/anything/content`);
  assert.equal(noAuth.status, 401);
});

test("WPC-004 the memory-graph disabled toggle short-circuits the endpoint without crashing", async (context) => {
  // With the toggle OFF, /api/memory/subgraph returns an empty
  // body with reason="memory_graph_disabled", and the new endpoint should
  // translate that into a 404 "not found" — never a 5xx. The user-visible
  // effect is identical to "this session has no WebPage with content".
  const tempRoot = resolve(process.cwd(), ".tmp", `wpc-disabled-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  // Sidecar that errors on /subgraph — disabled toggle should never reach it.
  const sidecarCalls: string[] = [];
  const server = createHttpServer((request, response) => {
    sidecarCalls.push(request.url ?? "");
    response.writeHead(500, { "content-type": "application/json" });
    response.end(`{"error":"sidecar should not be hit"}`);
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
  const sidecarUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const api = createProductionApiServer({ ...testConfig(tempRoot), memoryGraph: { url: sidecarUrl, internalToken: "test" } });
  await new Promise<void>((resolveListen) => api.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { api.close(() => resolveClose()); api.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const project = await jsonRequest<{ project: { id: string }; firstSession: { id: string } }>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Disabled memory graph" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const sessionId = project.body.firstSession.id;
  // The toggle is on by default; this checks the off state, so switch it off.
  const off = await fetch(`${origin}/api/memory/settings`, {
    body: JSON.stringify({ enabled: false }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(off.status, 200);
  sidecarCalls.length = 0;
  const response = await fetch(`${origin}/api/sessions/${sessionId}/web-pages/wp-hash/content`, { headers: authorization });
  assert.equal(response.status, 404);
  assert.match((await response.json() as { error?: string }).error ?? "", /WebPage not found or has no content_hash/);
  assert.equal(sidecarCalls.length, 0, "disabled toggle must short-circuit before any sidecar request");
});

test("memory query routes have direct HTTP contracts for validation, auth and disabled state", { id: "memory-query-http-validation" }, async (context) => {
  const root = resolve(process.cwd(), ".tmp", `memory-route-contract-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const sidecarCalls: string[] = [];
  const sidecar = createHttpServer((request, response) => {
    sidecarCalls.push(request.url ?? "");
    response.writeHead(503, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "sidecar must not be called while disabled" }));
  });
  await new Promise<void>((done) => sidecar.listen(0, "127.0.0.1", done));
  const api = createProductionApiServer({
    ...testConfig(root),
    memoryGraph: { url: `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`, internalToken: "test" },
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(api);
    await new Promise<void>((done) => sidecar.close(() => done()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const jsonHeaders = { ...authorization, "content-type": "application/json" };
  const unauthenticated = await fetch(`${origin}/api/memory/query/match`, { method: "POST", body: JSON.stringify({ query: "paper" }) });
  assert.equal(unauthenticated.status, 401);
  const disabled = await fetch(`${origin}/api/memory/settings`, {
    method: "PUT", headers: jsonHeaders, body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disabled.status, 200);
  for (const [path, body] of [
    ["/api/memory/query/match", {}],
    ["/api/memory/query/match", { query: 42 }],
    ["/api/memory/query/by-node-type", { node_types: "Artifact" }],
    ["/api/memory/query/by-node-type", { node_types: [" "] }],
    ["/api/memory/query/by-edge-type", { edge_types: [] }],
    ["/api/memory/query/by-edge-type", { edge_types: [42] }],
    ["/api/memory/query/chain-exists", { node_id: "n1", kinds: [null] }],
    ["/api/memory/query/by-node-type", {}],
    ["/api/memory/query/by-edge-type", {}],
    ["/api/memory/query/chain", {}],
    ["/api/memory/query/chain-exists", { node_id: "n1" }],
    ["/api/memory/query/scope-expansion", { scope_task_id: "scope" }],
    ["/api/memory/query/group-expansion", { group_id: "group" }],
    ["/api/memory/trace/provenance", {}],
  ] as const) {
    const response = await fetch(`${origin}${path}`, { method: "POST", headers: jsonHeaders, body: JSON.stringify(body) });
    assert.equal(response.status, 400, path);
    assert.match((await response.json() as { error: string }).error, /must be non-empty|must be a non-empty list/, path);
  }
  const queries = [
    ["/api/memory/query/match", { query: "paper", session_id: "s1" }],
    ["/api/memory/query/by-node-type", { node_types: ["Artifact"], session_id: "s1" }],
    ["/api/memory/query/by-edge-type", { edge_types: ["produces"], session_id: "s1" }],
    ["/api/memory/query/chain", { node_id: "artifact-1", session_id: "s1", version: 2 }],
    ["/api/memory/query/chain-exists", { node_id: "artifact-1", session_id: "s1", kinds: ["viewOutput", "viewProducingTask"] }],
    ["/api/memory/query/scope-expansion", { scope_task_id: "scope", session_id: "s1" }],
    ["/api/memory/query/group-expansion", { group_id: "_group:scope:Artifact", session_id: "s1" }],
    ["/api/memory/trace/provenance", { node_id: "artifact-1", session_id: "s1" }],
  ] as const;
  const artifactPath = "/api/memory/query/artifact-provenance?artifact_id=a&version=2&session_id=s1";
  for (const enabled of [false, true]) {
    if (enabled) {
      const response = await fetch(`${origin}/api/memory/settings`, {
        method: "PUT", headers: jsonHeaders, body: JSON.stringify({ enabled: true }),
      });
      assert.equal(response.status, 200);
    }
    const reason = enabled ? "memory_graph_unreachable" : "memory_graph_disabled";
    for (const [path, body] of queries) {
      const response = await jsonRequest<Record<string, unknown>>(`${origin}${path}`, {
        method: "POST", headers: jsonHeaders, body: JSON.stringify(body),
      });
      assert.equal(response.response.status, 200, path);
      if (path.endsWith("chain-exists")) {
        assert.deepEqual(response.body, { viewOutput: false, viewProducingTask: false });
      } else {
        assert.equal(response.body.reason, reason, path);
        const collection = path.endsWith("provenance") ? "chain" : /(?:match|by-node-type)$/.test(path) ? "hits" : "nodes";
        assert.deepEqual(response.body[collection], [], path);
      }
    }
    const artifact = await jsonRequest(`${origin}${artifactPath}`, { headers: authorization });
    assert.equal(artifact.response.status, 200);
    // The graph query endpoint has one fallback reason; the separate artifact
    // endpoint is responsible for reading legacy provenance from the store.
    assert.deepEqual(artifact.body, { reason: "memory_graph_disabled" });
    if (!enabled) assert.deepEqual(sidecarCalls, [], "disabled routes must not contact the sidecar");
  }
  for (const [path] of queries) {
    assert.ok(sidecarCalls.includes(path.slice("/api/memory".length)), `enabled route must call ${path}`);
  }
  assert.ok(sidecarCalls.some(path => path.startsWith("/query/artifact-provenance?")));
  const invalidArtifact = await fetch(`${origin}/api/memory/query/artifact-provenance?artifact_id=a&version=0`, { headers: authorization });
  assert.equal(invalidArtifact.status, 400);
});


test("memory query and provenance routes forward complete success contracts", { id: "memory-query-http-forwarding" }, async (context) => {
  const root = resolve(process.cwd(), ".tmp", `memory-route-success-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  const node = (id: string) => ({
    created_at: "2026-10-01T08:00:00.000Z",
    excerpt: id === "node-1" ? "matched artifact" : "derived node",
    extra: { source: "fixture" },
    id,
    label: "Artifact",
    session_id: "session-1",
  });
  const sidecar = createHttpServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://sidecar.test");
      let body: Record<string, unknown> | undefined;
      if (raw) {
        try { body = JSON.parse(raw) as Record<string, unknown>; } catch { body = undefined; }
      }
      calls.push({ path: url.pathname, ...(body ? { body } : {}) });
      const types = body?.node_types ?? body?.edge_types;
      if (Array.isArray(types) && types.includes("NotAGraphType")) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: "unknown graph type" }));
        return;
      }
      let result: unknown = {};
      if (url.pathname === "/query/match" || url.pathname === "/query/by-node-type") {
        result = { hits: [node("node-1")], total: 1, truncated: false };
      } else if (url.pathname === "/query/by-edge-type") {
        result = { edges: [{ source: "node-1", target: "node-2", type: "produces" }], nodes: [node("node-2")], total: 1, truncated: false };
      } else if (url.pathname === "/query/chain") {
        result = body?.node_id === "missing"
          ? { nodes: [], edges: [], total: 0, truncated: false, reason: "node_not_found" }
          : { nodes: [node("node-1"), node("node-2")], edges: [{ source: "node-1", target: "node-2", type: "produces" }], total: 2, truncated: false };
      } else if (url.pathname === "/query/chain-exists") {
        result = { viewOutput: true, viewProducingTask: false };
      } else if (url.pathname === "/query/scope-expansion" || url.pathname === "/query/group-expansion") {
        if (body?.session_id !== "session-1") {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ detail: { code: "not_found", message: "scope not found in session" } }));
          return;
        }
        result = { nodes: [node("node-2")], edges: [{ source: "scope-1", target: "node-2", type: "produces" }], total: 1, truncated: false };
      } else if (url.pathname === "/trace/provenance") {
        result = body?.node_id === "broken"
          ? { start_node: node("broken"), chain: [], broken: true, truncated: true, reason: "provenance_truncated" }
          : {
              start_node: node("node-1"),
              chain: [{ hop: 1, node: node("node-2"), via_edge: "produces", is_terminal: true }],
              broken: false,
              truncated: false,
            };
      } else if (url.pathname === "/query/artifact-provenance") {
        if (url.searchParams.get("version") === "99") {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ detail: "node not found" }));
          return;
        }
        result = {
          artifact_id: "artifact-1", version: 2, logical_name: "report.md", media_type: "text/markdown",
          content_hash: "sha256:report", turn_id: "turn-1", code_hash: null, stdout_hash: null, stderr_hash: null,
          env_hash: "sha256:env", exit_code: 0, status: "succeeded", finished_at: "2026-10-01T09:00:00.000Z",
          started_at: "2026-10-01T08:59:00.000Z", code_id: null, language: "python", tool: "runner",
          messages_turn_id: "turn-1", dependencies: [{ kind: "artifact", artifact_id: "input-1", version: 1, logical_name: "input.csv", media_type: "text/csv", path: "input.csv" }],
        };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(`${JSON.stringify(result)}\n`);
    });
  });
  await new Promise<void>((done) => sidecar.listen(0, "127.0.0.1", done));
  const api = createProductionApiServer({
    ...testConfig(root),
    memoryGraph: { url: `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`, internalToken: "test" },
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  // One hook, in teardown order: node:test skips the remaining `after` hooks of
  // a test once one of them throws, so a failed rm used to leave the API
  // listening and hang the group. Stop the API first (it owns the fire-and-forget
  // evolution-store writes into `root`), then the sidecar, then retry the rm —
  // and keep the last two in `finally`, so a server that refuses to close still
  // cannot leave the sidecar and the data root behind.
  context.after(async () => {
    try {
      await closeApiServer(api);
    } finally {
      if (sidecar.listening) await new Promise<void>((done) => sidecar.close(() => done()));
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const headers = { ...authorization, "content-type": "application/json" };
  const setting = await fetch(`${origin}/api/memory/settings`, { method: "PUT", headers, body: JSON.stringify({ enabled: true }) });
  assert.equal(setting.status, 200);

  const requestJson = async (path: string, body: Record<string, unknown>) => jsonRequest<Record<string, unknown>>(`${origin}${path}`, {
    method: "POST", headers, body: JSON.stringify(body),
  });
  const match = await requestJson("/api/memory/query/match", { query: "crystal structure", session_id: "session-1" });
  assert.equal(match.body.total, 1);
  assert.equal((match.body.hits as Array<Record<string, unknown>>)[0]?.id, "node-1");
  const byNode = await requestJson("/api/memory/query/by-node-type", { node_types: ["Artifact"], session_id: "session-1" });
  assert.equal((byNode.body.hits as Array<Record<string, unknown>>)[0]?.sessionId, "session-1");
  const byEdge = await requestJson("/api/memory/query/by-edge-type", { edge_types: ["produces"], session_id: "session-1" });
  assert.equal((byEdge.body.edges as Array<Record<string, unknown>>)[0]?.type, "produces");
  for (const query of [
    { route: "by-node-type", field: "node_types", empty: { hits: [] } },
    { route: "by-edge-type", field: "edge_types", empty: { edges: [], nodes: [] } },
  ]) {
    const input = { [query.field]: ["NotAGraphType"], session_id: "session-1" };
    const rejected = await requestJson(`/api/memory/query/${query.route}`, input);
    assert.equal(rejected.response.status, 200);
    assert.deepEqual(rejected.body, { ...query.empty, total: 0, truncated: false, reason: "memory_graph_unreachable" });
    assert.deepEqual(calls.findLast((call) => call.path === `/query/${query.route}`)?.body, input);
  }
  const chain = await requestJson("/api/memory/query/chain", { node_id: "node-1", session_id: "session-1", version: 2, kind: "viewOutput" });
  assert.equal(chain.body.total, 2);
  const missingChain = await requestJson("/api/memory/query/chain", { node_id: "missing", session_id: "session-1", kind: "viewOutput" });
  assert.equal(missingChain.body.reason, "node_not_found");
  const exists = await requestJson("/api/memory/query/chain-exists", { node_id: "node-1", session_id: "session-1", version: 2, kinds: ["viewOutput", "viewProducingTask"] });
  assert.deepEqual(exists.body, { viewOutput: true, viewProducingTask: false });
  const scope = await requestJson("/api/memory/query/scope-expansion", { scope_task_id: "scope-1", session_id: "session-1" });
  assert.equal(scope.body.total, 1);
  const group = await requestJson("/api/memory/query/group-expansion", { group_id: "_group:scope-1:Artifact", session_id: "session-1" });
  assert.equal(group.body.total, 1);
  for (const [query, id] of [
    ["scope-expansion", { scope_task_id: "scope-1" }],
    ["group-expansion", { group_id: "_group:scope-1:Artifact" }],
  ] as const) {
    const body = { ...id, session_id: "session-2" };
    const absent = await requestJson(`/api/memory/query/${query}`, body);
    assert.equal(absent.response.status, 200);
    assert.deepEqual(absent.body, { nodes: [], edges: [], total: 0, truncated: false, reason: "not_found" });
    assert.deepEqual(calls.filter((call) => call.path === `/query/${query}`).map((call) => call.body), [
      { ...id, session_id: "session-1" }, body,
    ]);
  }
  const trace = await requestJson("/api/memory/trace/provenance", { node_id: "node-1", target_label: "Artifact", max_hops: 4, session_id: "session-1", version: 2 });
  assert.equal(trace.body.broken, false);
  assert.equal((trace.body.chain as Array<Record<string, unknown>>)[0]?.viaEdge, "produces");
  const broken = await requestJson("/api/memory/trace/provenance", { node_id: "broken", session_id: "session-1" });
  assert.equal(broken.body.broken, true);
  assert.equal(broken.body.reason, "provenance_truncated");
  const artifact = await jsonRequest<Record<string, unknown>>(`${origin}/api/memory/query/artifact-provenance?artifact_id=artifact-1&version=2&session_id=session-1`, { headers: authorization });
  assert.equal(artifact.body.artifactId, "artifact-1");
  assert.equal(artifact.body.version, 2);
  assert.equal(artifact.body.contentHash, "sha256:report");
  assert.equal((artifact.body.dependencies as Array<Record<string, unknown>>)[0]?.artifactId, "input-1");
  const missingArtifact = await jsonRequest<Record<string, unknown>>(`${origin}/api/memory/query/artifact-provenance?artifact_id=artifact-1&version=99`, { headers: authorization });
  assert.equal(missingArtifact.body.reason, "node_not_found");

  const matchCall = calls.find((call) => call.path === "/query/match");
  assert.deepEqual(matchCall?.body, { query: "crystal structure", session_id: "session-1", mode: "all_terms" });
  assert.deepEqual(calls.find((call) => call.path === "/query/chain")?.body, {
    node_id: "node-1", session_id: "session-1", version: 2, kind: "viewOutput",
  });
  assert.deepEqual(calls.find((call) => call.path === "/trace/provenance")?.body, {
    node_id: "node-1", target_label: "Artifact", max_hops: 4, session_id: "session-1", version: 2,
  });
  const badTraceVersion = await requestJson("/api/memory/trace/provenance", { node_id: "node-1", session_id: "session-1", version: 0 });
  assert.equal(badTraceVersion.response.status, 400);
  assert.match((badTraceVersion.body as { error?: string }).error ?? "", /version must be a positive integer/);
  assert.equal(calls.some((call) => call.path === "/query/artifact-provenance"), true);
});

test("memory delete route deletes one named record without invoking cleanup", { id: "memory-delete-http-contract" }, async (context) => {
  const root = resolve(process.cwd(), ".tmp", `memory-delete-contract-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const sidecar = createHttpServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://sidecar.test");
      let body: Record<string, unknown> | undefined;
      if (raw) {
        try { body = JSON.parse(raw) as Record<string, unknown>; } catch { body = undefined; }
      }
      calls.push({ method: request.method ?? "", path: url.pathname, ...(body ? { body } : {}) });
      if (url.pathname === "/delete/node" && body?.node_id === "missing") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: { code: "node_not_found", message: "absent" } }));
        return;
      }
      if (url.pathname === "/delete/node" && body?.node_id === "refused") {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: { code: "node_type_not_deletable", message: "no" } }));
        return;
      }
      // Issue #1352's split on the write path: the sidecar answered, it just
      // would not take this API's internal token.
      if (url.pathname === "/delete/node" && body?.node_id === "tokenless") {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ detail: "invalid internal token" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(`${JSON.stringify({ status: "healthy", deleted: 1 })}\n`);
    });
  });
  await new Promise<void>((done) => sidecar.listen(0, "127.0.0.1", done));
  const api = createProductionApiServer({
    ...testConfig(root),
    memoryGraph: { url: `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`, internalToken: "test" },
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  context.after(async () => {
    await closeApiServer(api);
    if (sidecar.listening) await new Promise<void>((done) => sidecar.close(() => done()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const headers = { ...authorization, "content-type": "application/json" };
  const post = (body: unknown, auth: boolean) => fetch(`${origin}/api/memory/delete/node`, {
    method: "POST",
    headers: auth ? headers : { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  const setting = await fetch(`${origin}/api/memory/settings`, {
    method: "PUT", headers, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(setting.status, 200);

  assert.equal((await post({ node_id: "evidence-1", node_type: "Evidence" }, false)).status, 401);
  for (const body of [
    {},
    { node_id: "", node_type: "Evidence" },
    { node_id: 42, node_type: "Evidence" },
    { node_id: "evidence-1", node_type: "Claim" },
    { node_id: "evidence-1", node_type: "Evidence", session_id: "" },
    { node_id: "evidence-1", node_type: "Evidence", session_id: 42 },
  ]) {
    const rejected = await post(body, true);
    assert.equal(rejected.status, 400, JSON.stringify(body));
    assert.match((await rejected.json() as { error: string }).error, /must be|must be a/);
  }
  assert.equal(calls.some((call) => call.path === "/delete/node" || call.path.startsWith("/cleanup/")), false,
    "invalid and unauthenticated requests must not reach the sidecar");

  calls.length = 0;
  const deleted = await post({ node_id: "evidence-1", node_type: "Evidence", session_id: "session-1" }, true);
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { status: "healthy", deleted: 1 });
  assert.deepEqual(calls, [{
    method: "POST",
    path: "/delete/node",
    body: { node_id: "evidence-1", node_type: "Evidence", session_id: "session-1" },
  }], "one targeted delete, no bulk cleanup");
  assert.equal(calls.some((call) => call.path.startsWith("/cleanup/")), false);

  const missing = await post({ node_id: "missing", node_type: "Evidence" }, true);
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { code: "node_not_found", error: "Memory node not found" });
  const refused = await post({ node_id: "refused", node_type: "Evidence" }, true);
  assert.equal(refused.status, 400);
  assert.equal((await refused.json() as { code?: string }).code, "node_type_not_deletable");

  // A refused token is not an unreachable service: the write still fails (502,
  // nothing deleted) but the code and message say which of the two it is.
  const tokenless = await post({ node_id: "tokenless", node_type: "Evidence" }, true);
  assert.equal(tokenless.status, 502);
  assert.deepEqual(await tokenless.json(), {
    code: "memory_graph_unauthorized",
    error: "memory graph rejected the internal token",
  });

  await new Promise<void>((done) => sidecar.close(() => done()));
  const unreachable = await post({ node_id: "evidence-1", node_type: "Evidence" }, true);
  assert.equal(unreachable.status, 502);
  assert.deepEqual(await unreachable.json(), {
    code: "memory_graph_unreachable",
    error: "memory graph unreachable",
  });
});

test("a memory sidecar that answers health but refuses authenticated queries reports unauthorized, not healthy", { id: "memory-graph-auth-rejection" }, async (context) => {
  // Issue #1352. The sidecar's `/health` does not need the internal token, so
  // a token mismatch leaves it saying healthy while every `/query/*` answers
  // 401. The status the settings page reads must say unauthorized, and the
  // citation read must carry a reason that is not a transport failure.
  const tempRoot = resolve(process.cwd(), ".tmp", `memory-auth-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const calls: Array<{ authorization: string | undefined; path: string }> = [];
  const sidecar = createHttpServer((request, response) => {
    const path = (request.url ?? "/").split("?")[0] ?? "/";
    calls.push({ authorization: request.headers.authorization, path });
    response.writeHead(path === "/health" ? 200 : 401, { "content-type": "application/json" });
    response.end(path === "/health"
      ? JSON.stringify({ status: "healthy", backend: "local" })
      : JSON.stringify({ detail: "invalid internal token" }));
  });
  let sidecarClosed = false;
  await new Promise<void>((done) => sidecar.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>((done) => {
    if (sidecarClosed) { done(); return; }
    sidecar.close(() => done());
  }));
  const api = createProductionApiServer({
    ...testConfig(tempRoot),
    memoryGraph: { url: `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`, internalToken: "wrong-internal-token" },
  });
  await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
  context.after(() => closeApiServer(api));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const headers = { ...authorization, "content-type": "application/json" };
  const enabled = await fetch(`${origin}/api/memory/settings`, {
    method: "PUT", headers, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enabled.status, 200);

  const health = await jsonRequest<{ memoryGraph: string }>(`${origin}/api/health`, { headers: authorization });
  assert.equal(health.body.memoryGraph, "unauthorized");

  const read = async () => jsonRequest<Record<string, unknown>>(`${origin}/api/memory/query/by-node-type`, {
    method: "POST", headers, body: JSON.stringify({ node_types: ["Evidence"] }),
  });
  const refused = await read();
  assert.equal(refused.response.status, 200);
  assert.equal(refused.body.reason, "memory_graph_unauthorized");
  assert.deepEqual(refused.body.hits, []);
  // The status probe and the card read both used the configured token. The
  // probe is the O(1) ping, never a graph query: a by-node-type probe would
  // depend on graph size and the query work budget. (The settings write above
  // also probes, hence the lower bound rather than a count.)
  const probes = calls.filter((call) => call.path === "/internal/ping");
  assert.ok(probes.length >= 2);
  assert.ok(probes.every((call) => call.authorization === "Bearer wrong-internal-token"));
  assert.equal(calls.filter((call) => call.path === "/query/by-node-type").length, 1,
    "health must not probe with a graph query");

  // A service that is not there is still a different reading.
  sidecarClosed = true;
  await new Promise<void>((done) => sidecar.close(() => done()));
  const offline = await read();
  assert.equal(offline.body.reason, "memory_graph_unreachable");
});

test("WPC-005 a reachable sidecar whose graph is down returns 502, not 404", async (context) => {
  // The sidecar is reachable (HTTP 200) but its Neo4j is unreachable, so it
  // answers { content_hash: null, reason: "memory_graph_unreachable" }. The API
  // server must surface that as a 502 "memory graph unreachable", not a 404
  // "WebPage not found" — otherwise a graph outage reads as "your data is
  // gone" in the UI.
  const tempRoot = resolve(process.cwd(), ".tmp", `wpc-unreachable-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const sidecar = createHttpServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://sidecar.test");
    if (url.pathname === "/web-pages/content-hash") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(`${JSON.stringify({ content_hash: null, reason: "memory_graph_unreachable" })}\n`);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(`{}\n`);
  });
  await new Promise<void>((resolveListen) => sidecar.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => sidecar.close(() => resolveClose())));
  const sidecarUrl = `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`;

  const api = createProductionApiServer({ ...testConfig(tempRoot), memoryGraph: { url: sidecarUrl, internalToken: "test" } });
  await new Promise<void>((resolveListen) => api.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { api.close(() => resolveClose()); api.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const project = await jsonRequest<{ project: { id: string }; firstSession: { id: string } }>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "WebPage content unreachable" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const sessionId = project.body.firstSession.id;
  await fetch(`${origin}/api/memory/settings`, {
    body: JSON.stringify({ enabled: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });

  const response = await fetch(`${origin}/api/sessions/${sessionId}/web-pages/wp-anything/content`, { headers: authorization });
  assert.equal(response.status, 502);
  assert.match((await response.json() as { error?: string }).error ?? "", /memory graph unreachable/);
});

test("WPC-006 a sidecar that rejects the credential returns 502, not 404", async (context) => {
  // The WebPage lookup now distinguishes a rejected internal token from an
  // absent node. The content endpoint must keep that distinction: a 401 is a
  // reason the graph could not answer, so it is a 502, never the 404 the UI
  // reads as "this page is gone".
  const tempRoot = resolve(process.cwd(), ".tmp", `wpc-unauthorized-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const sidecar = createHttpServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://sidecar.test");
    if (url.pathname === "/health") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(`${JSON.stringify({ status: "healthy", backend: "local" })}\n`);
      return;
    }
    // Any authenticated read, including the content-hash lookup, is refused.
    response.writeHead(401, { "content-type": "application/json" });
    response.end(`${JSON.stringify({ detail: "invalid internal token" })}\n`);
  });
  await new Promise<void>((resolveListen) => sidecar.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => sidecar.close(() => resolveClose())));
  const sidecarUrl = `http://127.0.0.1:${(sidecar.address() as AddressInfo).port}`;

  const api = createProductionApiServer({ ...testConfig(tempRoot), memoryGraph: { url: sidecarUrl, internalToken: "wrong-token" } });
  await new Promise<void>((resolveListen) => api.listen(0, "127.0.0.1", resolveListen));
  context.after(() => new Promise<void>((resolveClose) => { api.close(() => resolveClose()); api.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const project = await jsonRequest<{ project: { id: string }; firstSession: { id: string } }>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "WebPage content rejected" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const sessionId = project.body.firstSession.id;
  await fetch(`${origin}/api/memory/settings`, {
    body: JSON.stringify({ enabled: true }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });

  const response = await fetch(`${origin}/api/sessions/${sessionId}/web-pages/wp-anything/content`, { headers: authorization });
  assert.equal(response.status, 502);
  assert.match((await response.json() as { error?: string }).error ?? "", /rejected the internal token/);
});

test("deep checkpoint forwards selected MCP readiness without duplicating main notices", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-mcp-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, {recursive: true});
  context.after(() => removeTestRoot(tempRoot));
  const pubmed = createPublicBiomedSources(["pubmed"])[0]!;
  const catalog: McpCatalog = {revision: "reviewer", loadedAt: "now", servers: [{id: "biomed", enabled: true, transport: "stdio",
    tools: Object.values(pubmed.manifest.tools).map(tool => ({name: tool.mcpToolName!, inputSchema: tool.inputSchema, description: tool.description, schemaHash: "fixture"})),
  }]};
  let sourceCalls = 0;
  const transport: McpTransportClient = {catalog: async () => catalog, reload: async () => catalog, invoke: async () => {
    sourceCalls++;
    return {requestId: "search", serverId: "biomed", toolName: "pubmed_search", isError: false, attempts: [], durationMs: 1,
      content: [{type: "json", value: {sourceId: "pubmed", toolId: "search", retrievedAt: "now", untrusted: true, attribution: "NLM", license: "NCBI", warnings: [],
        records: [{identifier: "12524540", citations: [], primaryCitation: {source: "pubmed", identifier: "12524540", url: "https://pubmed.ncbi.nlm.nih.gov/12524540/"}, title: "Fixture study", url: "https://pubmed.ncbi.nlm.nih.gov/12524540/", abstract: "Observed result", source: "pubmed", warnings: []}],
      }}]} as unknown as McpInvokeResponse;
  }};
  const {origin} = await startTestApi(context, tempRoot, transport);
  // Only pubmed's manifest maps to the fixture's "biomed" server; arxiv's
  // manifest rides a different mcpServerId that this transport never serves,
  // so waiting for both would never return (same trap the first version of
  // this helper fell into server-side).
  await awaitBootTestBoot(origin, { connectors: ["pubmed"] });
  const model = await createTestModel(origin);
  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {headers: authorization, method: "POST", body: JSON.stringify({name: "Review MCP"})});
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {headers: authorization, method: "POST",
    body: JSON.stringify({title: "Review", modelId: model.id, settingsOverrides: {enabledConnectorIds: ["arxiv", "pubmed"]}, approvalMode: "always_allow"})});
  await jsonRequest(`${origin}/api/reviewer-specialist/settings`, {headers: authorization, method: "PUT", body: JSON.stringify({enabled: true})});
  await jsonRequest(`${origin}/api/sessions/${session.body.id}/reviewer-specialist/settings`, {headers: authorization, method: "PUT", body: JSON.stringify({automaticReviewEnabled: false, level: "deep"})});
  const form = new FormData();
  form.append("files", new Blob(["Observed result [1].\n[1] Fixture study. PMID: 12524540"], {type: "text/markdown"}), "report.md");
  const upload = await fetch(`${origin}/api/sessions/${session.body.id}/workspace/upload`, {headers: authorization, method: "POST", body: form});
  assert.equal(upload.status, 201);
  const artifacts = await jsonRequest<ScientificArtifact[]>(`${origin}/api/sessions/${session.body.id}/artifacts`, {headers: authorization});
  const versions = await jsonRequest<ScientificArtifactVersion[]>(`${origin}/api/sessions/${session.body.id}/artifacts/${artifacts.body[0]!.id}/versions`, {headers: authorization});
  const versionId = versions.body[0]!.id;
  const previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR, previousAdapter = process.env.SCIENCE_AGENT_ADAPTER_URL;
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = "http://unused.test";
  context.after(() => {
    if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR; else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
    if (previousAdapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL; else process.env.SCIENCE_AGENT_ADAPTER_URL = previousAdapter;
  });
  // Replace only model execution at the existing AgentHandle boundary; run setup,
  // checkpoint construction, catalog, broker and semantic review stay production.
  const prototype = Object.getPrototypeOf(createJiuwenSwarmAgentFactory({adapterUrl: "http://unused.test"})({} as NativeAgentOptions));
  let checkpoints = 0;
  const deepOptions: NativeAgentOptions[] = [];
  context.mock.method(prototype, "execute", async function(this: {options: NativeAgentOptions}) {
    const options = this.options;
    assert.ok(options.mcpReadiness, "the real run setup must forward unhealthy selection diagnostics");
    assert.match(options.mcpReadiness.summary, /arxiv.*degraded/);
    const decision = await options.mcpReadiness.decide("continue", "PubMed is sufficient for this review", []);
    assert.match(JSON.stringify(decision), /arxiv.*search/);
    if (options.contextScope === "reviewer") {
      deepOptions.push(options);
      return {finalMessages: [{role: "assistant", content: JSON.stringify({citation: {status: "INCONCLUSIVE", findings: [], assessment: "INCONCLUSIVE", locatorIds: [], rationale: "Fixture"}})}]};
    }
    assert.ok(options.mcpTools?.some(tool => tool.sourceId === "pubmed"));
    for (let i = 0; i < 2; i++) {
      await options.reviewCheckpoint!({artifactVersionIds: [versionId], reason: "Validate evidence"}, undefined, `checkpoint-${i}`);
      checkpoints++;
    }
    return {finalMessages: [{role: "assistant", content: "Reviewed"}]};
  });
  const response = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {headers: authorization, method: "POST", body: JSON.stringify({content: "Ask Reviewer Specialist to review the report"})});
  const stream = await response.text();
  assert.equal(response.status, 200);
  assert.equal(checkpoints, 2, stream);
  assert.ok(deepOptions.length > 0, "checkpoint must enter the real semantic Reviewer composition");
  for (const options of deepOptions) {
    assert.ok(options.mcpReadiness);
    assert.match(options.mcpReadiness.summary, /arxiv.*degraded/);
    assert.deepEqual(options.toolPolicy?.allowed, [], "Deep reviewer remains read-only despite receiving readiness metadata");
  }
  assert.ok(sourceCalls > 0, "Reviewer uses the healthy selected source through the broker");
  assert.equal((stream.match(/"type":"mcp.readiness"/g) ?? []).length, 1, "repeated checkpoints do not duplicate main diagnostics");
});


test("subagent workspace forwards disabled selected custom MCP sources", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `subagent-disabled-mcp-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const model = await createTestModel(origin, { name: "Subagent disabled MCP model" });
  const saved = await jsonRequest<{ id: string; name: string }>(`${origin}/api/mcp/servers`, {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: false,
      name: "Disabled subagent MCP",
      transport: "http",
      url: "http://127.0.0.1:1/mcp",
    }),
  });
  assert.equal(saved.response.status, 201);
  const project = await jsonRequest<Project>(`${origin}/api/projects`, {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ name: "Subagent disabled MCP project" }),
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.id}/sessions`, {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({
      approvalMode: "always_allow",
      modelId: model.id,
      settingsOverrides: { enabledConnectorIds: [saved.body.id] },
      title: "Subagent disabled MCP session",
    }),
  });
  assert.equal(session.response.status, 201);
  const previousExecutor = process.env.SCIENCE_AGENT_EXECUTOR;
  const previousAdapter = process.env.SCIENCE_AGENT_ADAPTER_URL;
  process.env.SCIENCE_AGENT_EXECUTOR = "jiuwenswarm";
  process.env.SCIENCE_AGENT_ADAPTER_URL = "http://unused.test";
  context.after(() => {
    if (previousExecutor === undefined) delete process.env.SCIENCE_AGENT_EXECUTOR;
    else process.env.SCIENCE_AGENT_EXECUTOR = previousExecutor;
    if (previousAdapter === undefined) delete process.env.SCIENCE_AGENT_ADAPTER_URL;
    else process.env.SCIENCE_AGENT_ADAPTER_URL = previousAdapter;
  });
  const prototype = Object.getPrototypeOf(
    createJiuwenSwarmAgentFactory({ adapterUrl: "http://unused.test" })({} as NativeAgentOptions),
  );
  const mainOptions: NativeAgentOptions[] = [];
  const subagentOptions: NativeAgentOptions[] = [];
  context.mock.method(prototype, "execute", async function(this: { options: NativeAgentOptions }) {
    const options = this.options;
    if (options.contextScope === "main") {
      mainOptions.push(options);
      const child = await options.runSubagent!({
        description: "Check the disabled MCP connector",
        prompt: "Return a short completion note.",
        subagentType: "general-purpose",
      });
      return { finalMessages: [{ role: "assistant", content: `Delegation finished: ${child.status}` }] };
    }
    if (options.contextScope === "subagent") {
      subagentOptions.push(options);
      return { finalMessages: [{ role: "assistant", content: "SUBAGENT_COMPLETE" }] };
    }
    throw new Error(`unexpected agent scope ${String(options.contextScope)}`);
  });
  const invalidLocale = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ content: "Delegate a small inspection.", uiLocale: "fr" }),
  });
  assert.equal(invalidLocale.status, 400);
  const response = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, {
    method: "POST",
    headers: { ...authorization, "content-type": "application/json" },
    body: JSON.stringify({ content: "Delegate a small inspection.", uiLocale: "zh-CN" }),
  });
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /"type":"run\.completed"/);
  assert.deepEqual(mainOptions[0]?.disabledMcpSources, [
    { sourceId: saved.body.id, name: "Disabled subagent MCP" },
  ]);
  assert.equal(mainOptions[0]?.outputLanguage, "zh-CN");
  assert.ok(subagentOptions.length > 0, "the parent task call must construct the subagent workspace");
  for (const options of subagentOptions) {
    assert.deepEqual(options.disabledMcpSources, [
      { sourceId: saved.body.id, name: "Disabled subagent MCP" },
    ]);
    assert.equal(options.outputLanguage, "zh-CN", "the report-writing subagent receives the run locale");
  }
});

test("approval defaults API covers implicit first Sessions and explicit Session overrides", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `approval-defaults-api-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const model = await createTestModel(origin, { model: "approval-fixture", name: "Approval fixture" });
  const request = <T>(path: string, body: unknown, method = "PUT") => jsonRequest<T>(origin + path, {
    method, headers: { ...authorization, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const global = await request<RuntimeSettingsDetails>("/api/settings", { modelId: model.id, defaultApprovalMode: "always_allow" });
  assert.equal(global.response.status, 200);
  const project = await request<CreateProjectResponse>("/api/projects", { name: "Inherits global" }, "POST");
  assert.equal(project.response.status, 201);
  assert.equal(project.body.firstSession.approvalMode, "always_allow");
  const projectId = project.body.project.id;
  const updated = await request<RuntimeSettingsDetails>(`/api/projects/${projectId}/settings`, { defaultApprovalMode: "ask_for_dangerous" });
  assert.equal(updated.response.status, 200);
  const inherited = await request<Session>(`/api/projects/${projectId}/sessions`, {title:"Project default"}, "POST");
  assert.equal(inherited.response.status, 201);
  assert.equal(inherited.body.approvalMode, "ask_for_dangerous");
  const explicit = await request<Session>(`/api/projects/${projectId}/sessions`, {title:"Explicit override", approvalMode:"always_allow"}, "POST");
  assert.equal(explicit.body.approvalMode, "always_allow");
  await request(`/api/sessions/${explicit.body.id}`, {approvalMode:"ask_for_dangerous"}, "PATCH");
  const current = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/projects/${projectId}/settings`, {headers:authorization});
  assert.equal(current.body.overrides.defaultApprovalMode, "ask_for_dangerous");
  const first = await jsonRequest<Session>(`${origin}/api/sessions/${project.body.firstSession.id}`, {headers:authorization});
  assert.equal(first.body.approvalMode, "always_allow");
  const invalid = await request("/api/settings", {defaultApprovalMode:"invalid"});
  assert.equal(invalid.response.status, 400);
  const invalidSessionDefault = await request(`/api/sessions/${explicit.body.id}`, {defaultApprovalMode:"always_allow"}, "PATCH");
  assert.equal(invalidSessionDefault.response.status, 400);
  const sessionSettings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${explicit.body.id}/settings`, {headers:authorization});
  assert.equal(sessionSettings.body.overrides.defaultApprovalMode, undefined);
  const stillEditable = await request(`/api/sessions/${explicit.body.id}`, {title:"Still editable"}, "PATCH");
  assert.equal(stillEditable.response.status, 200);
});

test("Session-only approval defaults are HTTP client errors without mutations", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `approval-scope-http-${Date.now()}-${process.pid}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const request = <T>(path: string, body: unknown, method = "PUT") => jsonRequest<T>(origin + path, {
    method, headers: { ...authorization, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const project = await request<CreateProjectResponse>("/api/projects", { name: "Approval scope fixture" }, "POST");
  const projectId = project.body.project.id;
  const sessionId = project.body.firstSession.id;
  const before = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${sessionId}/settings`, {headers:authorization});
  const invalidPut = await request(`/api/sessions/${sessionId}/settings`, {defaultApprovalMode:"always_allow"});
  const invalidPost = await request(`/api/projects/${projectId}/sessions`, {title:"Denied creation", settingsOverrides:{defaultApprovalMode:"always_allow"}}, "POST");
  console.log("Approval-scope HTTP probe", JSON.stringify({put:{status:invalidPut.response.status, body:invalidPut.body}, post:{status:invalidPost.response.status, body:invalidPost.body}}));
  assert.deepEqual([invalidPut.response.status, invalidPost.response.status], [400, 400]);
  for (const result of [invalidPut, invalidPost]) {
    assert.match((result.body as {error:string}).error, /only supported at Global and Project scope/);
  }
  const after = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/sessions/${sessionId}/settings`, {headers:authorization});
  assert.deepEqual(after.body.overrides, before.body.overrides);
  const sessions = await jsonRequest<Session[]>(`${origin}/api/projects/${projectId}/sessions`, {headers:authorization});
  assert.deepEqual(sessions.body.map(session => session.id), [sessionId]);
  const validPut = await request<RuntimeSettingsDetails>(`/api/sessions/${sessionId}/settings`, {semanticReviewEnabled:false});
  assert.equal(validPut.response.status, 200);
  assert.equal(validPut.body.overrides.semanticReviewEnabled, false);
  const validPost = await request<Session>(`/api/projects/${projectId}/sessions`, {title:"Valid creation"}, "POST");
  assert.equal(validPost.response.status, 201);
  assert.equal(validPost.body.approvalMode, "ask_for_dangerous");
  assert.equal(validPost.body.settingsOverrides.defaultApprovalMode, undefined);

});

test("CLI auto-created first Session honors explicit Ask despite global Always allow", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `cli-approval-intent-${Date.now()}-${process.pid}`);
  await mkdir(root, {recursive:true});
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const { parseInvocation } = await import("@sciencediscovery/launcher/cli-options");
  const { runCommand } = await import("@sciencediscovery/launcher/run");
  const global = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, {
    method:"PUT", headers:{...authorization,"content-type":"application/json"}, body:JSON.stringify({defaultApprovalMode:"always_allow"}),
  });
  assert.equal(global.response.status, 200);
  const invocation = parseInvocation(["run", "--port", new URL(origin).port, "--host", "127.0.0.1", "--data-dir", root, "--token", "test-token", "--output", "text", "Synthetic CLI boundary probe"], {}, root);
  const printed: string[] = [];
  const requests: Array<{method:string; path:string; body?:unknown}> = [];
  const originalFetch = globalThis.fetch;
  const trackedFetch = context.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = new URL(String(input));
    if (target.origin === origin) requests.push({method:init?.method ?? "GET", path:target.pathname, ...(typeof init?.body === "string" ? {body:JSON.parse(init.body)} : {})});
    return originalFetch(input, init);
  });
  const originalTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", {value:true, configurable:true});
  try {
    // Actual Run creation/streaming fails at the missing-model boundary, before any paid/model/tool call.
    const result = await runCommand({settings:invocation.settings, runSettings:invocation.runSettings!, baseEnv:{}}, line => printed.push(line));
    assert.equal(result.exitCode, 1);
  } finally {
    trackedFetch.mock.restore();
    if (originalTty) Object.defineProperty(process.stdout, "isTTY", originalTty);
    else delete (process.stdout as {isTTY?:boolean}).isTTY;
  }
  const projects = await jsonRequest<Project[]>(`${origin}/api/projects`, {headers:authorization});
  assert.equal(projects.body.length, 1);
  const sessions = await jsonRequest<Session[]>(`${origin}/api/projects/${projects.body[0]!.id}/sessions`, {headers:authorization});
  assert.equal(sessions.body.length, 1);
  console.log("CLI actual HTTP/store probe", JSON.stringify({tty:true, global:global.body.overrides.defaultApprovalMode, printed, requests, storedMode:sessions.body[0]!.approvalMode, expectedMode:"ask_for_dangerous", stoppedAt:"unconfigured-model Run failure"}));
  assert.equal(sessions.body[0]!.approvalMode, "ask_for_dangerous");
  assert.match(printed.join("\n"), /approval=ask_for_dangerous interactive=true/);
});

test("CLI approval flags, explicit Projects and existing Sessions preserve intentional modes", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `cli-approval-cases-${Date.now()}-${process.pid}`);
  await mkdir(root, {recursive:true});
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const { parseInvocation } = await import("@sciencediscovery/launcher/cli-options");
  const { runCommand } = await import("@sciencediscovery/launcher/run");
  const request = <T>(path:string, body:unknown, method = "PUT") => jsonRequest<T>(origin+path, {method, headers:{...authorization,"content-type":"application/json"}, body:JSON.stringify(body)});
  await request("/api/settings", {defaultApprovalMode:"always_allow"});
  const fixture = await request<CreateProjectResponse>("/api/projects", {name:"Existing CLI target"}, "POST");
  const projectId = fixture.body.project.id;
  const sessionId = fixture.body.firstSession.id;
  const cases: Array<{name:string; flags:string[]; tty:boolean; output:"text"|"jsonl"; expected:"always_allow"|"ask_for_dangerous"|"refused"; input?:string; summary?:"preserve_session"}> = [
    {name:"auto-approve new Project", flags:["--auto-approve"], tty:false, output:"jsonl", expected:"always_allow"},
    {name:"explicit Always allow new Project", flags:["--approval","always_allow"], tty:true, output:"text", expected:"always_allow"},
    {name:"explicit Ask new Project", flags:["--approval","ask_for_dangerous"], tty:true, output:"text", expected:"ask_for_dangerous"},
    {name:"JSON explicit mode", flags:[], input:JSON.stringify({content:"Synthetic input mode",approvalMode:"always_allow"}), tty:false, output:"jsonl", expected:"always_allow"},
    {name:"explicit Project creates Ask", flags:["--project",projectId], tty:true, output:"text", expected:"ask_for_dangerous"},
    {name:"existing Session no flag", flags:["--session",sessionId], tty:true, output:"text", expected:"always_allow", summary:"preserve_session"},
    {name:"JSON existing Session no flag", flags:[], input:JSON.stringify({content:"Synthetic existing input",sessionId}), tty:true, output:"jsonl", expected:"always_allow", summary:"preserve_session"},
    {name:"existing Session explicit Ask", flags:["--session",sessionId,"--approval","ask_for_dangerous"], tty:true, output:"text", expected:"ask_for_dangerous"},
    {name:"existing Session explicit auto-approve", flags:["--session",sessionId,"--auto-approve"], tty:false, output:"jsonl", expected:"always_allow"},
    {name:"noninteractive refusal", flags:[], tty:false, output:"jsonl", expected:"refused"},
  ];
  for (const scenario of cases) {
    const invocation = parseInvocation(["run","--host","127.0.0.1","--port",new URL(origin).port,"--data-dir",root,"--token","test-token","--output",scenario.output,"--content",scenario.input ?? "Synthetic CLI case",...scenario.flags], {}, root);
    const printed: string[] = [];
    const requests: Array<{method:string; path:string; body?:Record<string,unknown>}> = [];
    const originalFetch = globalThis.fetch;
    const tracked = context.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?:RequestInit) => {
      const target = new URL(String(input));
      if (target.origin === origin) requests.push({method:init?.method ?? "GET",path:target.pathname,...(typeof init?.body === "string" ? {body:JSON.parse(init.body)} : {})});
      return originalFetch(input, init);
    });
    const originalTty = Object.getOwnPropertyDescriptor(process.stdout,"isTTY");
    const originalWrite = process.stdout.write;
    Object.defineProperty(process.stdout,"isTTY",{value:scenario.tty,configurable:true});
    if (scenario.output === "jsonl") process.stdout.write = ((chunk:string|Uint8Array) => { printed.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      const result = await runCommand({settings:invocation.settings, runSettings:invocation.runSettings!, baseEnv:{}}, line => printed.push(line));
      assert.equal(result.exitCode,1, scenario.name+": synthetic Run stops at the missing-model boundary");
    } finally {
      tracked.mock.restore();
      process.stdout.write = originalWrite;
      if (originalTty) Object.defineProperty(process.stdout,"isTTY",originalTty);
      else delete (process.stdout as {isTTY?:boolean}).isTTY;
    }
    if (scenario.expected === "refused") {
      assert.deepEqual(requests, [], "guard must refuse before contacting HTTP or creating data");
      assert.match(printed.join(""), /NON_INTERACTIVE_NO_AUTO_APPROVE/);
      continue;
    }
    const runRequest = requests.find(row => row.method === "POST" && /^\/api\/sessions\/[^/]+\/runs$/.test(row.path));
    assert.ok(runRequest, scenario.name+": actual Run request reached HTTP");
    const targetId = runRequest.path.split("/")[3]!;
    const saved = await jsonRequest<Session>(`${origin}/api/sessions/${targetId}`,{headers:authorization});
    assert.equal(saved.body.approvalMode,scenario.expected,scenario.name);
    const summary = scenario.summary ?? scenario.expected;
    if (scenario.output === "jsonl") {
      const meta = printed.flatMap(line => line.split("\n")).filter(Boolean).map(line => JSON.parse(line)).find(row => row.type === "meta");
      assert.equal(meta.approvalMode,summary,scenario.name+": JSON metadata matches approval intent");
    } else assert.match(printed.join("\n"),new RegExp(`approval=${summary} interactive=${scenario.expected !== "always_allow" || scenario.summary === "preserve_session"}`),scenario.name);
    if (scenario.summary === "preserve_session") {
      assert.ok(!requests.some(row => row.method === "PATCH"),scenario.name+": no implicit policy reset");
    } else if (scenario.flags.includes("--project")) {
      const created = requests.find(row => row.method === "POST" && row.path.endsWith("/sessions"));
      assert.equal(created?.body?.approvalMode,scenario.expected,"explicit Project creation sends the CLI mode");
    } else {
      // The mode is stated by whichever write made the Session: the CLI's own
      // POST when it adds one to the 项目 it already has, or a PATCH on the
      // first Session a freshly created Project came with. Either way the Run
      // never inherits the saved default.
      const created = requests.find(row => row.method === "POST" && /^\/api\/projects\/[^/]+\/sessions$/.test(row.path));
      if (created) {
        assert.equal(created.body?.approvalMode, scenario.expected, scenario.name+": Session creation states the CLI mode");
      } else {
        const patched = requests.find(row => row.method === "PATCH");
        assert.deepEqual(patched?.body,{approvalMode:scenario.expected},scenario.name+": separate intentional mode PATCH before Run");
      }
    }
    console.log("CLI real HTTP matrix", JSON.stringify({scenario:scenario.name,tty:scenario.tty,storedMode:saved.body.approvalMode,reportedIntent:summary}));
  }
  const global = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`,{headers:authorization});
  const project = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/projects/${projectId}/settings`,{headers:authorization});
  assert.equal(global.body.overrides.defaultApprovalMode,"always_allow");
  assert.equal(project.body.overrides.defaultApprovalMode,undefined);
});

test("the recent-sessions Project is reachable by name, absent from the project list, and protected", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `inbox-project-api-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);

  const created = await jsonRequest<Project>(`${origin}/api/inbox`, { headers: authorization, method: "POST" });
  assert.equal(created.response.status, 200);
  assert.equal(created.body.kind, "inbox");
  const again = await jsonRequest<Project>(`${origin}/api/inbox`, { headers: authorization, method: "POST" });
  assert.equal(again.body.id, created.body.id);

  const project = await jsonRequest<CreateProjectResponse>(`${origin}/api/projects`, {
    body: JSON.stringify({ name: "Visible" }),
    headers: authorization,
    method: "POST",
  });
  const listed = await jsonRequest<Project[]>(`${origin}/api/projects`, { headers: authorization });
  assert.deepEqual(listed.body.map((entry) => entry.id), [project.body.project.id]);

  const session = await jsonRequest<Session>(`${origin}/api/projects/${created.body.id}/sessions`, {
    body: JSON.stringify({ title: "Standalone" }),
    headers: authorization,
    method: "POST",
  });
  assert.equal(session.response.status, 201);
  const sessions = await jsonRequest<Session[]>(`${origin}/api/projects/${created.body.id}/sessions`, { headers: authorization });
  assert.deepEqual(sessions.body.map((entry) => entry.id), [session.body.id]);

  const rename = await jsonRequest<ApiError>(`${origin}/api/projects/${created.body.id}`, {
    body: JSON.stringify({ name: "Renamed" }),
    headers: authorization,
    method: "PATCH",
  });
  assert.equal(rename.response.status, 409);
  const runners = await jsonRequest<Project>(`${origin}/api/projects/${created.body.id}`, {
    body: JSON.stringify({ runnerIds: ["local"] }),
    headers: authorization,
    method: "PATCH",
  });
  assert.deepEqual(runners.body.runnerIds, ["local"]);
  assert.equal((await fetch(`${origin}/api/projects/${created.body.id}/deletion-impact`, { headers: authorization })).status, 409);
  assert.equal((await fetch(`${origin}/api/projects/${created.body.id}`, {
    body: JSON.stringify({ confirmationId: created.body.id }),
    headers: authorization,
    method: "DELETE",
  })).status, 409);
});

test("model deletion HTTP validates replacement options and preserves explicit unavailable choices", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-deletion-http-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const headers = { ...authorization, "content-type": "application/json" };
  const create = async (name: string) => (await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    method: "POST", headers,
    body: JSON.stringify({ name, model: name, baseUrl: "https://models.example.test/v1", apiToken: randomUUID() }),
  })).body;
  const a = await create("A"), b = await create("B");
  const project = await jsonRequest<{ project: Project; firstSession: Session }>(`${origin}/api/projects`, {
    method: "POST", headers, body: JSON.stringify({ name: "Deletion HTTP" }),
  });
  const session = await jsonRequest<Session>(`${origin}/api/projects/${project.body.project.id}/sessions`, {
    method: "POST", headers, body: JSON.stringify({ modelId: a.id }),
  });
  for (const body of [null, [], "bad", { replacementModelId: false }, { replacementModelId: a.id }, { replacementModelId: randomUUID() }]) {
    const response = await fetch(`${origin}/api/models/${a.id}`, { method: "DELETE", headers, body: JSON.stringify(body) });
    assert.equal(response.status, 400);
    const settings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, { headers });
    assert.equal(settings.body.overrides.modelId, a.id);
    assert.equal((await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers })).body.length, 2);
  }
  const deletion = await fetch(`${origin}/api/models/${a.id}`, { method: "DELETE", headers, body: JSON.stringify({ replacementModelId: b.id }) });
  assert.equal(deletion.status, 200);
  assert.equal((await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, { headers })).body.overrides.modelId, b.id);
  const fresh = (await jsonRequest<SessionDetail>(`${origin}/api/sessions/${session.body.id}`, { headers })).body;
  assert.equal(fresh.modelId, undefined);
  assert.equal(fresh.settingsOverrides.modelId, a.id);
  const run = await fetch(`${origin}/api/sessions/${session.body.id}/messages`, { method: "POST", headers, body: JSON.stringify({ content: "Do not silently switch models" }) });
  assert.equal(run.status, 400);
  assert.equal(((await run.json()) as { code: string }).code, "SESSION_MODEL_UNAVAILABLE");
  // Legacy DELETE callers can omit a body and leave the removed default unset.
  assert.equal((await fetch(`${origin}/api/models/${b.id}`, { method: "DELETE", headers })).status, 200);
  assert.equal((await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, { headers })).body.overrides.modelId, undefined);
  const repeatedDelete = await fetch(`${origin}/api/models/${b.id}`, { method: "DELETE", headers });
  assert.equal(repeatedDelete.status, 404);
  assert.match(await repeatedDelete.text(), /Model not found/);
});

test("concurrent model deletion is serialized and leaves one durable result", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `model-deletion-concurrent-${randomUUID()}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));
  const { origin } = await startTestApi(context, tempRoot);
  const headers = { ...authorization, "content-type": "application/json" };
  const created = await jsonRequest<ModelProfile>(`${origin}/api/models`, {
    body: JSON.stringify({ name: "Concurrent delete", model: "concurrent-delete", baseUrl: "https://models.example.test/v1", apiToken: randomUUID() }),
    headers,
    method: "POST",
  });
  assert.equal(created.response.status, 201);
  const responses = await Promise.all([
    fetch(`${origin}/api/models/${created.body.id}`, { headers: authorization, method: "DELETE" }),
    fetch(`${origin}/api/models/${created.body.id}`, { headers: authorization, method: "DELETE" }),
  ]);
  assert.deepEqual(responses.map((response) => response.status).toSorted(), [200, 404]);
  const models = await jsonRequest<ModelProfile[]>(`${origin}/api/models`, { headers: authorization });
  assert.equal(models.body.some((model) => model.id === created.body.id), false);
  const settings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, { headers: authorization });
  assert.notEqual(settings.body.overrides.modelId, created.body.id);
});

test("Git Skill HTTP routes preserve inspect, review, import and publish contracts", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `route-git-skill-contract-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const inspection: GitSkillRepositoryInspection = {
    candidates: [{ diagnostics: [], name: "git-route-skill", packageHash: "hash-1", status: "new", subdirectory: "skills/git-route-skill" }],
    commit: "commit-1",
    ref: "main",
    repositoryUrl: "https://example.test/repo.git",
  };
  const draft: SkillReviewDraftSummary = {
    createdAt: "2026-01-01T00:00:00.000Z",
    draftId: "draft-git-route",
    fileCount: 1,
    name: "git-route-skill",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const imported = { id: "git-route-skill", name: "git-route-skill" } as SkillDetail;
  const published: ConfirmSkillReviewDraftResult = { contentHash: "content-1", libraryId: "project-skills", skillId: "git-route-skill", versionId: "version-1" };
  let inspectInput: unknown;
  let reviewInput: unknown;
  let importInput: unknown;
  let mergeInput: unknown;
  context.mock.method(SkillCatalog.prototype, "inspectGitRepository", async (input: InspectGitSkillRepositoryRequest) => { inspectInput = input; return inspection; });
  context.mock.method(SkillCatalog.prototype, "createGitReviewDrafts", async (input: CreateGitSkillReviewDraftsRequest) => { reviewInput = input; return { commit: input.commit, drafts: [draft] } satisfies CreateGitSkillReviewDraftsResponse; });
  context.mock.method(SkillCatalog.prototype, "importFromGit", async (input: ImportSkillFromGitRequest) => { importInput = input; return imported; });
  context.mock.method(SkillCatalog.prototype, "mergeReviewDrafts", async (input: MergeSkillReviewDraftsRequest) => { mergeInput = input; return draft; });
  context.mock.method(SkillCatalog.prototype, "publishReviewDraft", async () => published);
  const { origin } = await startTestApi(context, root);
  const headers = { ...authorization, "content-type": "application/json" };
  const inspect = await jsonRequest<GitSkillRepositoryInspection>(`${origin}/api/skills/import-git/inspect`, {
    body: JSON.stringify({ ref: "main", repositoryUrl: inspection.repositoryUrl, subdirectory: "skills" }), headers, method: "POST",
  });
  assert.equal(inspect.response.status, 200);
  assert.deepEqual(inspect.body, inspection);
  assert.deepEqual(inspectInput, { ref: "main", repositoryUrl: inspection.repositoryUrl, subdirectory: "skills" });

  const review = await jsonRequest<CreateGitSkillReviewDraftsResponse>(`${origin}/api/skills/import-git/review`, {
    body: JSON.stringify({ commit: inspection.commit, ref: "main", repositoryUrl: inspection.repositoryUrl, subdirectories: ["skills/git-route-skill"] }), headers, method: "POST",
  });
  assert.equal(review.response.status, 201);
  assert.deepEqual(review.body.drafts, [draft]);
  assert.deepEqual(reviewInput, { commit: inspection.commit, ref: "main", repositoryUrl: inspection.repositoryUrl, subdirectories: ["skills/git-route-skill"] });

  const importedResponse = await jsonRequest<SkillDetail>(`${origin}/api/skills/import-git`, {
    body: JSON.stringify({ ref: "main", repositoryUrl: inspection.repositoryUrl, subdirectory: "skills/git-route-skill" }), headers, method: "POST",
  });
  assert.equal(importedResponse.response.status, 201);
  assert.deepEqual(importedResponse.body, imported);
  assert.deepEqual(importInput, { ref: "main", repositoryUrl: inspection.repositoryUrl, subdirectory: "skills/git-route-skill" });

  const merged = await jsonRequest<SkillReviewDraftSummary>(`${origin}/api/skill-review-drafts/merge`, {
    body: JSON.stringify({ draftIds: ["draft-primary", "draft-secondary"], targetDraftId: "draft-primary" }),
    headers,
    method: "POST",
  });
  assert.equal(merged.response.status, 200);
  assert.deepEqual(merged.body, draft);
  assert.deepEqual(mergeInput, { draftIds: ["draft-primary", "draft-secondary"], targetDraftId: "draft-primary" });

  const confirmed = await jsonRequest<ConfirmSkillReviewDraftResult>(`${origin}/api/skill-review-drafts/${draft.draftId}/confirm`, {
    body: JSON.stringify({ expectedUpdatedAt: draft.updatedAt, files: [{ content: "# Git route skill", path: "SKILL.md" }] }), headers, method: "POST",
  });
  assert.equal(confirmed.response.status, 201);
  assert.deepEqual(confirmed.body, published);
});

test("route contracts reject invalid language and preserve native backend semantics", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `route-language-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const headers = { ...authorization, "content-type": "application/json" };
  assert.equal((await fetch(`${origin}/api/jiuwenswarm/language`, { method: "PUT", headers, body: JSON.stringify({ language: "fr" }) })).status, 400);
  assert.equal((await fetch(`${origin}/api/jiuwenswarm/language`, { method: "PUT", headers, body: JSON.stringify({ language: "zh-CN" }) })).status, 200);
  const native = await jsonRequest<{ applied: boolean; backend: string; language: string }>(`${origin}/api/jiuwenswarm/language`, { method: "PUT", headers, body: JSON.stringify({ language: "en" }) });
  assert.deepEqual(native.body, { applied: false, backend: "native", language: "en" });
  assert.equal((await fetch(`${origin}/api/jiuwenswarm/language`, { method: "PUT", body: JSON.stringify({ language: "en" }) })).status, 401);
});

test("JiuwenSwarm language route retries a failed adapter write and caches only successful changes", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `route-language-adapter-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const requests: unknown[] = [];
  const adapter = createHttpServer(async (request, response) => {
    if (request.url !== "/agent/language") {
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    requests.push({ method: request.method, auth: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
    response.writeHead(requests.length === 1 ? 503 : 200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>(done => adapter.listen(0, "127.0.0.1", done));
  context.after(() => new Promise<void>(done => { adapter.close(() => done()); adapter.closeAllConnections(); }));
  const env = {
    SCIENCE_AGENT_EXECUTOR: "jiuwenswarm",
    SCIENCE_AGENT_ADAPTER_URL: `http://127.0.0.1:${(adapter.address() as AddressInfo).port}`,
    SCIENCE_AGENT_ADAPTER_TOKEN: "local-adapter-fixture",
  };
  const previous = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]));
  Object.assign(process.env, env);
  let api: ReturnType<typeof createApiServer>;
  try { api = createApiServer(testConfig(root)); }
  finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  await new Promise<void>(done => api.listen(0, "127.0.0.1", done));
  context.after(() => closeApiServer(api));
  const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const setLanguage = (language: string) => jsonRequest<Record<string, unknown>>(`${origin}/api/jiuwenswarm/language`, {
    method: "PUT", headers: { ...authorization, "content-type": "application/json" }, body: JSON.stringify({ language }),
  });
  const failure = await setLanguage("zh-CN");
  assert.equal(failure.response.status, 502);
  assert.match(String(failure.body.error), /HTTP 503/);
  const success = await setLanguage("zh-CN");
  assert.equal(success.response.status, 200);
  assert.deepEqual(success.body, { applied: true, backend: "jiuwenswarm", language: "zh" });
  assert.deepEqual((await setLanguage("zh")).body, success.body);
  assert.deepEqual(requests, [
    { method: "POST", auth: "Bearer local-adapter-fixture", body: { language: "zh" } },
    { method: "POST", auth: "Bearer local-adapter-fixture", body: { language: "zh" } },
  ]);
});

test("environment revision route reports an unavailable Runner without inventing revisions", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `route-environment-unavailable-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root, undefined, { runnerUrl: "http://127.0.0.1:1" });
  const response = await fetch(`${origin}/api/environment-revisions`, { headers: authorization });
  assert.equal(response.status, 200);
  const revisions = await response.json() as EnvironmentRevision[];
  assert.ok(revisions.length > 0, "the local Runner seeds system revisions even when scientific environment health is unavailable");
  assert.ok(revisions.every((revision) => revision.provisioner === "system"));
});

test("settings, usage and environment revision routes expose side effects and unavailable dependencies", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `route-settings-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const headers = { ...authorization, "content-type": "application/json" };
  const webUsage = await jsonRequest(`${origin}/api/web/usage`, { headers: authorization });
  assert.equal(webUsage.response.status, 200);
  assert.deepEqual(webUsage.body, { cacheHits: 0, failures: 0, fallbacks: 0, fetches: 0, searches: 0 });
  assert.equal((await fetch(`${origin}/api/web/usage`)).status, 401);
  const model = await jsonRequest<ModelProfile>(`${origin}/api/models`, { method: "POST", headers, body: JSON.stringify({ name: "route-model", model: "route-model", baseUrl: "https://models.example.test/v1", apiToken: "token" }) });
  assert.equal(model.response.status, 201);
  assert.equal((await fetch(`${origin}/api/settings`, { method: "PUT", headers, body: JSON.stringify({ modelId: model.body.id }) })).status, 200);
  const mismatch = await jsonRequest<{ cleared: boolean }>(`${origin}/api/settings/clear-model-if-current`, { method: "POST", headers, body: JSON.stringify({ modelId: "other-model" }) });
  assert.equal(mismatch.response.status, 200);
  assert.equal(mismatch.body.cleared, false);
  const unchanged = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, { headers: authorization });
  assert.equal(unchanged.body.overrides.modelId, model.body.id);
  const cleared = await jsonRequest<{ cleared: boolean }>(`${origin}/api/settings/clear-model-if-current`, { method: "POST", headers, body: JSON.stringify({ modelId: model.body.id }) });
  assert.equal(cleared.response.status, 200);
  assert.equal(cleared.body.cleared, true);
  const repeated = await jsonRequest<{ cleared: boolean }>(`${origin}/api/settings/clear-model-if-current`, { method: "POST", headers, body: JSON.stringify({ modelId: model.body.id }) });
  assert.equal(repeated.response.status, 200);
  assert.equal(repeated.body.cleared, false);
  const settings = await jsonRequest<RuntimeSettingsDetails>(`${origin}/api/settings`, { headers: authorization });
  assert.equal(settings.body.overrides.modelId, undefined);
  const revisions = await jsonRequest<EnvironmentRevision[]>(`${origin}/api/environment-revisions`, { headers: authorization });
  assert.equal(revisions.response.status, 200);
  assert.ok(Array.isArray(revisions.body));
  const missingUsage = await fetch(`${origin}/api/sessions/missing-session/usage`, { headers: authorization });
  assert.equal(missingUsage.status, 404);
  const invalidExport = await fetch(`${origin}/api/usage/analytics/export?format=xml`, { headers: authorization });
  assert.equal(invalidExport.status, 400);
  const jsonExport = await fetch(`${origin}/api/usage/analytics/export?format=json`, { headers: authorization });
  assert.equal(jsonExport.status, 200);
  assert.match(jsonExport.headers.get("content-type") ?? "", /application\/json/);
});

test("Git Skill route contracts fail closed for unsafe imports and incomplete review requests", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `route-git-skill-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  context.after(() => removeTestRoot(root));
  const { origin } = await startTestApi(context, root);
  const headers = { ...authorization, "content-type": "application/json" };
  const inspect = async (body: unknown) => fetch(`${origin}/api/skills/import-git/inspect`, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await inspect({ repositoryUrl: "https://user:secret@example.test/repo.git" })).status, 400);
  assert.equal((await inspect({ repositoryUrl: "https://example.test/repo.git", subdirectory: "../escape" })).status, 400);
  assert.equal((await inspect({})).status, 400);
  assert.equal((await fetch(`${origin}/api/skills/import-git/review`, { method: "POST", headers, body: JSON.stringify({}) })).status, 400);
  assert.equal((await fetch(`${origin}/api/skills/import-git`, { method: "POST", headers, body: JSON.stringify({}) })).status, 400);
  const mergeValidation = await fetch(`${origin}/api/skill-review-drafts/merge`, { method: "POST", headers, body: JSON.stringify({ draftIds: ["one"], targetDraftId: "one" }) });
  assert.equal(mergeValidation.status, 400);
  const mergeMissing = await fetch(`${origin}/api/skill-review-drafts/merge`, { method: "POST", headers, body: JSON.stringify({ draftIds: ["one", "two"], targetDraftId: "one" }) });
  assert.equal(mergeMissing.status, 404);
  assert.equal((await fetch(`${origin}/api/skill-review-drafts`, { headers: authorization })).status, 200);
});

test("Git Skill review rejects changed refs and duplicate names, and restores drafts on write failure", { id: "git-skill-review-ref-conflict" }, async (context) => {
  const root = resolve(process.cwd(), ".tmp", `git-review-conflict-${randomUUID()}`);
  const repo = resolve(root, "repo");
  await mkdir(repo, { recursive: true });
  context.after(() => removeTestRoot(root));
  const git = async (...args: string[]) => execFileAsync("git", ["-C", repo, ...args]);
  await git("init", "--initial-branch=review");
  const writeSkill = async (directory: string, body: string, name = "reviewed-method") => {
    const path = resolve(repo, directory);
    await mkdir(path, { recursive: true });
    await writeFile(resolve(path, "SKILL.md"), `---\nname: ${name}\ndescription: A review fixture\n---\n${body}\n`);
  };
  const commit = async (message: string) => {
    await git("add", ".");
    await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", message);
    return (await git("rev-parse", "HEAD")).stdout.trim();
  };
  await writeSkill("first", "Initial method");
  const head = await commit("initial method");
  // Serve the private fixture over the real Git upload-pack protocol on loopback.
  const reservation = createTcpServer();
  await new Promise<void>((done) => reservation.listen(0, "127.0.0.1", done));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((done) => reservation.close(() => done()));
  const daemon = spawn("git", ["daemon", "--verbose", "--export-all", "--strict-paths", "--listen=127.0.0.1",
    `--port=${port}`, `--base-path=${root}`, resolve(repo, ".git")], { stdio: ["ignore", "ignore", "pipe"] });
  context.after(async () => {
    if (daemon.exitCode !== null || daemon.signalCode !== null) return;
    const closed = once(daemon, "close");
    daemon.kill();
    await closed;
  });
  await new Promise<void>((done, reject) => {
    let log = "";
    daemon.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      log += chunk;
      if (log.includes("Ready to rumble")) done();
    });
    daemon.once("error", reject);
    daemon.once("exit", (code) => reject(new Error(`Git fixture exited (${code}): ${log}`)));
  });
  const repositoryUrl = "https://git-review-fixture.invalid/repo/.git";
  const rewrite = `git://127.0.0.1:${port}/`;
  const configCount = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const config = { GIT_CONFIG_COUNT: String(configCount + 1), [`GIT_CONFIG_KEY_${configCount}`]: `url.${rewrite}.insteadOf`, [`GIT_CONFIG_VALUE_${configCount}`]: "https://git-review-fixture.invalid/" };
  const previous = Object.keys(config).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, config);
  context.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { origin } = await startTestApi(context, root);
  const headers = { ...authorization, "content-type": "application/json" };
  const source = { repositoryUrl, ref: "review" };
  const readDrafts = async () => {
    const drafts = await jsonRequest<SkillReviewDraftSummary[]>(`${origin}/api/skill-review-drafts`, { headers });
    assert.equal(drafts.response.status, 200);
    return drafts.body;
  };
  const scan = async () => jsonRequest<GitSkillRepositoryInspection>(`${origin}/api/skills/import-git/inspect`, {
    method: "POST", headers, body: JSON.stringify(source),
  });
  const review = async (commit: string, subdirectories: string[]) => fetch(`${origin}/api/skills/import-git/review`, {
    method: "POST", headers, body: JSON.stringify({ ...source, commit, subdirectories }),
  });
  const scanBefore = await scan();
  assert.equal(scanBefore.response.status, 200, JSON.stringify(scanBefore.body));
  assert.equal(scanBefore.body.commit, head);
  await writeSkill("second", "Same advertised name");
  const next = await commit("move review ref");
  const pinned = await review(head, ["first"]);
  assert.equal(pinned.status, 201);
  const pinnedResult = await pinned.json() as CreateGitSkillReviewDraftsResponse;
  assert.equal(pinnedResult.commit, head);
  assert.deepEqual(pinnedResult.drafts[0]?.provenance?.git, { ...source, commit: head, subdirectory: "first" });
  const before = await readDrafts();
  // Inspecting the new HEAD replaces the snapshot of the original commit.
  const scanAfter = await scan();
  assert.equal(scanAfter.response.status, 200);
  assert.equal(scanAfter.body.commit, next);
  const stale = await review(head, ["first"]);
  assert.equal(stale.status, 409);
  assert.match(await stale.text(), /Git ref moved after inspection/);
  assert.deepEqual(await readDrafts(), before);
  const duplicate = await review(next, ["first", "second"]);
  assert.equal(duplicate.status, 400);
  assert.match(await duplicate.text(), /duplicate Skill names/);
  assert.deepEqual(await readDrafts(), before);
  const accepted = await review(next, ["first"]);
  assert.equal(accepted.status, 201);
  const result = await accepted.json() as CreateGitSkillReviewDraftsResponse;
  assert.equal(result.commit, next);
  const retry = await review(next, ["first"]);
  assert.equal(retry.status, 201);
  const repeated = await retry.json() as CreateGitSkillReviewDraftsResponse;
  assert.equal(repeated.drafts[0]?.draftId, result.drafts[0]?.draftId);
  const saved = await readDrafts();
  assert.equal(result.drafts[0]?.draftId, pinnedResult.drafts[0]?.draftId);
  assert.deepEqual(saved.map(({ draftId }) => draftId).sort(), before.map(({ draftId }) => draftId).sort());

  await writeSkill("first", "Updated method");
  await writeSkill("second", "Independent method", "independent-method");
  const updated = await commit("prepare a two-Skill review");
  // Fail the second file write after the first draft has already been changed.
  // The Git checkout, selection, persistence and rollback stay on the production path.
  type DraftStorage = { saveReviewDraft(draft: { name: string }, create?: boolean): Promise<void> };
  const storage = SkillCatalog.prototype as unknown as DraftStorage;
  const save = storage.saveReviewDraft;
  const attempted: string[] = [];
  const inject = context.mock.method(storage, "saveReviewDraft", async function (
    this: DraftStorage, draft: { name: string }, create?: boolean,
  ) {
    attempted.push(draft.name);
    if (draft.name === "independent-method") throw new Error("injected draft write failure");
    await save.call(this, draft, create);
  });
  try {
    const failed = await review(updated, ["first", "second"]);
    assert.equal(failed.status, 500);
    assert.deepEqual(await failed.json(), { error: "Internal server error" });
    assert.deepEqual(attempted, ["reviewed-method", "independent-method", "reviewed-method"]);
    assert.deepEqual(await readDrafts(), saved);
  } finally { inject.mock.restore(); }
  const afterRollback = await review(updated, ["first", "second"]);
  assert.equal(afterRollback.status, 201);
  const restored = await afterRollback.json() as CreateGitSkillReviewDraftsResponse;
  assert.equal(restored.commit, updated);
  assert.equal(restored.drafts[0]?.draftId, result.drafts[0]?.draftId);
  assert.equal((await readDrafts()).length, saved.length + 1);
});

test("Reviewer HTTP routes refuse invalid starts and expose filtered, stale, and queued records", async (context) => {
  const tempRoot = resolve(process.cwd(), ".tmp", `reviewer-http-${Date.now()}-${process.pid}`);
  await mkdir(tempRoot, { recursive: true });
  context.after(() => removeTestRoot(tempRoot));

  // Seed the same on-disk SessionStore the API will open, so the routes can be
  // exercised without driving a real run to publish a report.
  const seed = new SessionStore(tempRoot);
  await seed.load();
  const project = await seed.createProject("Reviewer HTTP");
  const session = await seed.createSession(project.id, "HTTP audit", {}, {}, { allowUnconfiguredModel: true });
  const first = await seed.createArtifactVersion({
    content: { hash: "a".repeat(64), size: 1 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const second = await seed.createArtifactVersion({
    artifactId: first.artifact.id,
    baseVersionId: first.version.id,
    content: { hash: "b".repeat(64), size: 2 }, kind: "markdown", logicalName: "report.md", mediaType: "text/markdown",
    origin: "llm_declared", sessionId: session.id, sourcePath: "report.md",
  });
  const code = await seed.createArtifactVersion({
    content: { hash: "c".repeat(64), size: 3 }, kind: "other", logicalName: "analysis.py", mediaType: "text/x-python",
    origin: "llm_declared", sessionId: session.id, sourcePath: "analysis.py",
  });
  const review = (version: typeof first.version, id: string): ArtifactReviewRun => ({
    artifactContentHash: version.content.hash,
    artifactId: version.artifactId,
    artifactLogicalName: version.artifactId === code.artifact.id ? "analysis.py" : "report.md",
    artifactVersionId: version.id,
    checkpointId: "checkpoint-http",
    createdAt: "2026-09-09T00:00:00.000Z",
    decision: "ACCEPT_AND_PROCEED",
    findings: [],
    finishedAt: "2026-09-09T00:00:01.000Z",
    id,
    reviewerSpecialistVersion: "test",
    reviewLevel: "quick",
    sessionId: session.id,
    status: "completed",
  });
  await seed.appendArtifactReview(review(first.version, "review-report-v1"));
  await seed.appendArtifactReview(review(code.version, "review-code"));
  const checkpointMessageId = randomUUID();
  const task: ReviewerAuditTask = {
    artifactVersionIds: [second.version.id],
    checkpointMessageId,
    createdAt: "2026-09-09T00:00:00.000Z",
    feedbackPolicy: "record",
    id: randomUUID(),
    inputFingerprint: "http-task-fingerprint",
    origin: "manual",
    reviewLevel: "quick",
    sessionId: session.id,
    status: "queued",
    toolCallId: `manual-review:${checkpointMessageId}`,
  };
  await seed.createReviewerAuditTask(task);
  const feedback: ReviewFeedback = {
    artifactVersionIds: [second.version.id],
    createdAt: "2026-09-09T00:00:00.000Z",
    feedbackFingerprint: "http-feedback-fingerprint",
    findings: [],
    id: randomUUID(),
    policy: "record",
    reviewIds: [task.id],
    sessionId: session.id,
    status: "ready",
    summary: { critical: 0, inconclusive: 0, warning: 0 },
    taskId: task.id,
  };
  await seed.appendReviewFeedback(feedback);
  seed.close();

  const { origin } = await startTestApi(context, tempRoot);
  const jsonHeaders = { ...authorization, "content-type": "application/json" };

  const invalidMessage = await fetch(`${origin}/api/sessions/${session.id}/reviewer-specialist/review`, {
    body: JSON.stringify({ messageId: "not-a-uuid" }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(invalidMessage.status, 400);
  assert.match((await invalidMessage.json() as ApiError).error, /valid reviewer message id/u);

  const invalidLevel = await fetch(`${origin}/api/sessions/${session.id}/reviewer-specialist/settings`, {
    body: JSON.stringify({ automaticReviewEnabled: true, level: "smart" }),
    headers: jsonHeaders,
    method: "PUT",
  });
  assert.equal(invalidLevel.status, 400);
  assert.match((await invalidLevel.json() as ApiError).error, /quick or deep/u);

  const disabled = await jsonRequest<{ enabled: boolean }>(`${origin}/api/reviewer-specialist/settings`, {
    body: JSON.stringify({ enabled: false }),
    headers: jsonHeaders,
    method: "PUT",
  });
  assert.equal(disabled.response.status, 200);
  const disabledStart = await fetch(`${origin}/api/sessions/${session.id}/reviewer-specialist/review`, {
    body: JSON.stringify({ messageId: randomUUID() }),
    headers: jsonHeaders,
    method: "POST",
  });
  assert.equal(disabledStart.status, 409);
  assert.match((await disabledStart.json() as ApiError).error, /Reviewer Specialist is off/u);

  const reviews = await jsonRequest<ArtifactReviewRun[]>(`${origin}/api/sessions/${session.id}/artifact-reviews`, {
    headers: authorization,
  });
  assert.equal(reviews.response.status, 200);
  assert.deepEqual(reviews.body.map((item) => item.id), ["review-report-v1"], "a code Artifact review is not a report verdict");
  assert.equal(reviews.body[0]?.stale, true);
  assert.equal(reviews.body[0]?.staleSinceVersionId, second.version.id);

  const tasks = await jsonRequest<ReviewerAuditTask[]>(`${origin}/api/sessions/${session.id}/reviewer-audit-tasks`, {
    headers: authorization,
  });
  assert.equal(tasks.response.status, 200);
  assert.deepEqual(tasks.body.map((item) => item.id), [task.id]);

  const feedbackList = await jsonRequest<ReviewFeedback[]>(`${origin}/api/sessions/${session.id}/review-feedback`, {
    headers: authorization,
  });
  assert.equal(feedbackList.response.status, 200);
  assert.deepEqual(feedbackList.body.map((item) => item.id), [feedback.id]);
});

// --- External environment routes (#2252, PR2) ---------------------------

async function cleanUpExternalEnvironmentFixture(
  root: string,
  closeApi: () => Promise<void>,
  closeRunner: () => Promise<void>,
): Promise<void> {
  const errors: unknown[] = [];
  for (const close of [closeApi, closeRunner]) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "External environment fixture shutdown failed");
  await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
}

test("external environment fixture keeps its data until API and Runner shutdown complete", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `external-cleanup-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const apiMayClose = Promise.withResolvers<void>();
  const runnerClosing = Promise.withResolvers<void>();
  const runnerMayClose = Promise.withResolvers<void>();
  let startedClosingRunner = false;
  const cleanup = cleanUpExternalEnvironmentFixture(root, async () => {
    await apiMayClose.promise;
    await writeFile(resolve(root, "last-api-write"), "closed");
  }, async () => {
    startedClosingRunner = true;
    runnerClosing.resolve();
    await runnerMayClose.promise;
  });
  context.after(async () => {
    apiMayClose.resolve();
    runnerMayClose.resolve();
    await cleanup;
  });

  assert.equal(startedClosingRunner, false);
  await access(root);
  apiMayClose.resolve();
  await Promise.race([runnerClosing.promise, cleanup]);
  assert.equal(await readFile(resolve(root, "last-api-write"), "utf8"), "closed");
  runnerMayClose.resolve();
  await cleanup;
  await assert.rejects(access(root), { code: "ENOENT" });
});

test("API validates, creates, defaults and deletes external environments without a managed starter", async (context) => {
  const root = resolve(process.cwd(), ".tmp", `external-api-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  let runner: ReturnType<typeof createHttpServer> | undefined;
  let server: ReturnType<typeof createApiServer> | undefined;
  context.after(() => cleanUpExternalEnvironmentFixture(root, async () => {
    if (server) await closeApiServer(server);
  }, async () => {
    const activeRunner = runner;
    if (!activeRunner?.listening) return;
    await new Promise<void>((done, fail) => activeRunner.close(error => error ? fail(error) : done()));
  }));

  const now = new Date().toISOString();
  const makeExternal = (id: string, revisionId: string, name: string): { environment: Environment; revision: EnvironmentRevision; snapshot: Buffer } => {
    const snapshot = Buffer.from(`${JSON.stringify({ interpreterPath: `/envs/${name}/bin/python`, pythonVersion: "3.12.4" })}\n`);
    const hash = createHash("sha256").update(snapshot).digest("hex");
    const environment: Environment = {
      createdAt: now,
      currentRevisionId: revisionId,
      external: {
        architecture: "x86_64",
        inputPath: `/envs/${name}`,
        installAuthorized: false,
        interpreterPath: `/envs/${name}/bin/python`,
        platform: "linux",
        prefixPath: `/envs/${name}`,
        provenanceId: `external-${name}`,
        pythonVersion: "3.12.4",
        validation: { checkedAt: now, packages: [{ name: "numpy", version: "1.26.0" }], status: "valid" },
      },
      id,
      kind: "external",
      language: "python",
      name,
      status: "ready",
      updatedAt: now,
    };
    const revision: EnvironmentRevision = {
      channels: [], createdAt: now, environmentId: id, id: revisionId, language: "python",
      languageVersion: "3.12.4", packages: ["numpy 1.26.0"], packageSpecHash: `external-${name}`,
      platform: "linux", provisioner: "external", runnerVersion: "test",
      snapshot: { hash, size: snapshot.length },
    };
    return { environment, revision, snapshot };
  };

  const first = makeExternal("external-1", "external-rev-1", "sci");
  const environments: Environment[] = [first.environment];
  const revisions: EnvironmentRevision[] = [first.revision];
  const snapshots = new Map<string, Buffer>([[first.revision.id, first.snapshot]]);
  let created = 0;

  runner = createHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://runner.test");
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(`${JSON.stringify(body)}\n`);
    };
    const readBody = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    };
    if (url.pathname === "/health") return send(200, {
      cgroupDelegated: false, cgroupMode: "none", cgroupRoot: "",
      executionAuth: "bearer+hmac-sha256", executionUser: "test", executionTimeoutMs: 60_000,
      maxFileBytes: 0, maxOutputBytes: 1_000_000, maxWorkspaceBytes: 1024, networkPolicy: "none",
      noNewPrivileges: true, runnerVersion: "test", sandbox: "bubblewrap",
      scientificEnvs: {
        available: false, enabled: true, unavailableReason: "Managed starter is not installed",
        external: { readOnlyEnforced: true, supported: true },
        languages: [], provisioner: null, startersReady: false,
      },
      seccompBaseline: "multiarch-v1-profile-aware", status: "degraded", workerConcurrency: null,
    });
    if (url.pathname === "/execution-capability") return send(200, {
      checkedAt: now, dependencyAvailable: true, instanceId: "test-runner", ready: true,
      reason: "ready", sandbox: "bubblewrap", sandboxUsable: true,
    });
    if (url.pathname === "/environments" && request.method === "GET") return send(200, environments);
    if (url.pathname === "/environment-revisions" && request.method === "GET") return send(200, revisions);
    if (url.pathname === "/environments/validate-external" && request.method === "POST") {
      const input = await readBody();
      if (typeof input.interpreterPath !== "string") return send(400, { error: "interpreterPath is required" });
      return send(200, {
        architecture: "x86_64", checkedAt: now, inputPath: input.interpreterPath,
        interpreterPath: "/envs/new/bin/python", packages: [{ name: "numpy", version: "1.26.0" }],
        platform: "linux", prefixPath: "/envs/new", pythonVersion: "3.12.4", status: "valid",
      });
    }
    if (url.pathname === "/environments" && request.method === "POST") {
      const input = await readBody();
      created += 1;
      const next = makeExternal(`external-new-${created}`, `external-rev-new-${created}`, String(input.name ?? "new"));
      environments.push(next.environment);
      revisions.push(next.revision);
      snapshots.set(next.revision.id, next.snapshot);
      return send(201, next.environment);
    }
    const snapshotMatch = url.pathname.match(/^\/environment-revisions\/([^/]+)\/snapshot$/);
    if (snapshotMatch) {
      const snapshot = snapshots.get(decodeURIComponent(snapshotMatch[1]!));
      if (!snapshot) return send(404, { error: "not found" });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(snapshot);
      return;
    }
    const environmentMatch = url.pathname.match(/^\/environments\/([^/]+)$/);
    if (environmentMatch && request.method === "DELETE") {
      const id = decodeURIComponent(environmentMatch[1]!);
      const index = environments.findIndex((environment) => environment.id === id);
      if (index >= 0) environments.splice(index, 1);
      return send(200, { deleted: id });
    }
    return send(404, { error: "not found" });
  });
  await new Promise<void>((done, fail) => runner!.once("error", fail).listen(0, "127.0.0.1", done));
  const runnerUrl = `http://127.0.0.1:${(runner.address() as AddressInfo).port}`;

  server = createApiServer(testConfig(root, runnerUrl));
  await new Promise<void>((done, fail) => server!.once("error", fail).listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const listed = await fetch(`${origin}/api/environments`, { headers: authorization });
  const listedText = await listed.text();
  assert.equal(listed.status, 200, listedText);
  assert.deepEqual((JSON.parse(listedText) as Environment[]).map((environment) => environment.id), ["external-1"]);

  const validation = await fetch(`${origin}/api/environments/validate-external`, {
    body: JSON.stringify({ interpreterPath: "/envs/new/bin/python" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(validation.status, 200);
  assert.equal((await validation.json() as { status: string }).status, "valid");

  const createdResponse = await fetch(`${origin}/api/environments`, {
    body: JSON.stringify({ interpreterPath: "/envs/new/bin/python", kind: "external", language: "python", name: "new" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "POST",
  });
  const createdText = await createdResponse.text();
  assert.equal(createdResponse.status, 201, createdText);
  const createdEnvironment = JSON.parse(createdText) as Environment;
  assert.equal(createdEnvironment.kind, "external");

  const unknownDefault = await fetch(`${origin}/api/environments/default`, {
    body: JSON.stringify({ environmentId: "not-an-environment" }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(unknownDefault.status, 400);

  const setDefault = await fetch(`${origin}/api/environments/default`, {
    body: JSON.stringify({ environmentId: createdEnvironment.id }),
    headers: { ...authorization, "content-type": "application/json" },
    method: "PUT",
  });
  assert.equal(setDefault.status, 200);
  assert.equal((await (await fetch(`${origin}/api/environments/default`, { headers: authorization })).json() as { environmentId: string }).environmentId, createdEnvironment.id);

  const deleted = await fetch(`${origin}/api/environments/${encodeURIComponent(createdEnvironment.id)}`, {
    headers: authorization,
    method: "DELETE",
  });
  assert.equal(deleted.status, 200);
  assert.equal((await (await fetch(`${origin}/api/environments/default`, { headers: authorization })).json() as { environmentId: string | null }).environmentId, null);
});
