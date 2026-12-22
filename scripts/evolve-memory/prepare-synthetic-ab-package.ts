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

/**
 * Prepare a synthetic A/B research package for the existing desktop import
 * entry, then check the read-only snapshot, writable copy and replay.
 *
 * The tool reuses the stub HTTP fixture and the complete research-package
 * export. It writes only into independent empty directories. Production
 * engines still cannot inherit a completed round or resume inside a round.
 */

import { spawn, execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { ENGINE_ROUND_CAPABILITIES } from "../../services/api/src/evolution/round-commit.ts";

const runFile = promisify(execFile);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const helper = resolve(repoRoot, "services/api/src/evolution/v01-desktop-http.fixture.ts");
const PACKAGE_NAME = "synthetic-ab.sdresearch";
const EXPECTED_NAME = "expected.json";

interface HelperServer {
  origin: string;
  stop: () => Promise<void>;
}

interface RoundPlan {
  canContinue: boolean;
  lastRound: { engineRound: number; commitId: string; items: Array<{ itemId: string }> } | null;
  nextItems: Array<{ itemId: string }> | null;
}

interface ContinueReceipt {
  childRun: { id: string };
  executionCounts: Record<string, number>;
  reused: string[];
  recomputed: string[];
}

interface ExpectedChecklist {
  packageFile: string;
  committedItems: string[];
  nextAddedItem: string;
  nativeVerified: false;
  productionEngines: {
    fullRoundInheritance: false;
    inRoundRecovery: false;
  };
}

function usage(): never {
  throw new Error([
    "usage:",
    "  prepare --out <emptyDir> [--source <emptyDir>]",
    "  verify --package <file.sdresearch> --expected <expected.json> --data <emptyDir>",
    "  run --prepare <emptyDir> --verify <emptyDir> [--source <emptyDir>]",
  ].join("\n"));
}

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  return args[index + 1];
}

async function assertEmptyDirectory(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const entries = await readdir(dir);
  if (entries.length > 0) {
    throw new Error(`directory is not empty: ${dir}`);
  }
}

async function waitForHealth(origin: string): Promise<void> {
  let last = "no health response";
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`${origin}/health`);
      last = `${response.status} ${await response.text()}`;
      if (response.ok) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`helper health did not become ready: ${last}`);
}

async function startHelper(root: string): Promise<HelperServer> {
  const child = spawn(process.execPath, ["--import", "tsx", helper, "start", root, "diagnostic"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  const origin = await new Promise<string>((resolveOrigin, reject) => {
    const timer = setTimeout(() => reject(new Error(`helper did not start: ${stderr}`)), 30_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      const line = chunk.toString().trim().split("\n")[0];
      if (!line) return;
      clearTimeout(timer);
      resolveOrigin((JSON.parse(line) as { origin: string }).origin);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`helper exited ${code}: ${stderr}`));
    });
  });
  await waitForHealth(origin);
  return {
    origin,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolveStop, rejectStop) => {
        const timer = setTimeout(() => rejectStop(new Error(`helper did not exit: ${stderr}`)), 15_000);
        child.on("exit", () => { clearTimeout(timer); resolveStop(); });
      });
    },
  };
}

async function requestJson<T>(origin: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${origin}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      authorization: "Bearer test-token",
      ...(init.body && !(init.body instanceof Uint8Array) && typeof init.body === "string"
        ? { "content-type": "application/json" }
        : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function requestRaw(origin: string, path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${origin}${path}`, {
    ...init,
    signal: AbortSignal.timeout(60_000),
    headers: {
      authorization: "Bearer test-token",
      ...(init.headers ?? {}),
    },
  });
}

function assertProductionLimitsClosed(): void {
  for (const algorithm of ["puct", "openevolve", "cdr"] as const) {
    const capability = ENGINE_ROUND_CAPABILITIES[algorithm];
    if (capability.inheritCompletedRounds !== false || capability.exactResume !== false) {
      throw new Error(`production engine ${algorithm} must keep inheritance and in-round recovery closed`);
    }
  }
}

function expectedChecklist(): Record<string, unknown> {
  return {
    packageFile: PACKAGE_NAME,
    packageLevel: "complete",
    synthetic: true,
    containsRealData: false,
    containsCredentials: false,
    containsExecutableCode: false,
    containsModels: false,
    engine: "stub",
    committedItems: ["A", "B"],
    nextAddedItem: "n3",
    nativeVerified: false,
    productionEngines: {
      fullRoundInheritance: false,
      inRoundRecovery: false,
      algorithms: ["puct", "openevolve", "cdr"],
      note: "生产引擎目前既不支持完整轮次继承，也不支持轮内恢复。本次不放开这些限制。stub 继承只是通用软件夹具。",
    },
    desktopImport: {
      entry: "desktop ResearchPackage import dialog",
      suffix: ".sdresearch",
      inspect: "POST /api/projects/{projectId}/research-package/inspect",
      import: "POST /api/projects/{projectId}/research-package/import?inspectionChecksum=...",
      usage: [
        "只把本目录用于独立空目录，不要导入安装目录、用户数据或其他任务。",
        "在桌面端打开科研证据包导入入口，选择 synthetic-ab.sdresearch。",
        "导入后的会话应是只读快照，继续入口关闭。",
        "创建可写副本后，从已提交的 A、B 继续，应沿用 A 和 B，只新增 n3 一次。",
        "用同一请求号重放继续，应返回同一子运行，执行次数不变。",
      ],
    },
    snapshot: {
      role: "imported_snapshot",
      origin: "snapshot",
      canContinue: false,
      continueStatus: 409,
    },
    writableCopy: {
      role: "research_copy",
      originOmitted: true,
      reused: ["A", "B"],
      executedOnce: "n3",
    },
    replay: {
      sameRequestReturnsSameChild: true,
      executionCountsUnchanged: true,
      diagnosticLogAfterContinue: ["n3"],
      diagnosticLogAfterReplay: ["n3"],
      diagnosticLogAfterRestartReplay: ["n3"],
    },
    publicSampleFiles: [EXPECTED_NAME, PACKAGE_NAME],
    limits: [
      "仅用于独立空目录。",
      "不含真实数据、凭据、可执行代码或模型。",
      "不运行生物设计、正式引擎、实验或生产。",
      "生产引擎目前对完整轮次继承和轮内恢复均不支持。",
    ],
  };
}

async function assertPublicSample(outDir: string, expectedFile: string, packageFile: string): Promise<void> {
  const names = (await readdir(outDir)).sort();
  if (JSON.stringify(names) !== JSON.stringify([EXPECTED_NAME, PACKAGE_NAME].sort())) {
    throw new Error(`public sample must contain only ${EXPECTED_NAME} and ${PACKAGE_NAME}: ${names.join(",")}`);
  }
  const expected = JSON.parse(await readFile(expectedFile, "utf8")) as { packageFile?: string };
  if (expected.packageFile !== basename(packageFile) || expected.packageFile !== PACKAGE_NAME) {
    throw new Error(`expected packageFile does not match ${basename(packageFile)}`);
  }
}

async function readDiagnosticLog(dataDir: string): Promise<string[]> {
  try {
    const text = (await readFile(resolve(dataDir, "diagnostic-items.log"), "utf8")).trim();
    return text ? text.split("\n") : [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function prepare(outDir: string, sourceDir?: string): Promise<void> {
  assertProductionLimitsClosed();
  await assertEmptyDirectory(outDir);
  const ownedSource = !sourceDir;
  const dataDir = sourceDir ? resolve(sourceDir) : await mkdtemp(resolve(tmpdir(), "synthetic-ab-source-"));
  if (sourceDir) await assertEmptyDirectory(dataDir);
  else await mkdir(dataDir, { recursive: true });
  const server = await startHelper(dataDir);
  try {
    const source = await requestJson<{ id: string; firstSession: { id: string } }>(
      server.origin,
      "/api/projects",
      { method: "POST", body: JSON.stringify({ name: "synthetic-ab-source" }) },
    );
    const seeded = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-diagnostic", dataDir, source.firstSession.id, source.id,
    ]);
    const runId = (JSON.parse(seeded.stdout) as { runId: string }).runId;
    const plan = await requestJson<RoundPlan>(server.origin, `/api/evolve/runs/${runId}/round`);
    const committed = plan.lastRound?.items.map((item) => item.itemId) ?? [];
    const added = (plan.nextItems ?? []).filter((item) => !committed.includes(item.itemId)).map((item) => item.itemId);
    if (JSON.stringify(committed) !== JSON.stringify(["A", "B"]) || added.length !== 1 || added[0] !== "n3") {
      throw new Error(`seeded round is not A/B plus n3: ${JSON.stringify({ committed, added })}`);
    }
    const exported = await requestRaw(
      server.origin,
      `/api/projects/${source.id}/research-package?sessionId=${source.firstSession.id}&level=complete`,
    );
    if (!exported.ok) throw new Error(`export failed: ${exported.status} ${await exported.text()}`);
    const packageBytes = Buffer.from(await exported.arrayBuffer());
    if (packageBytes.byteLength < 32) throw new Error("exported package is empty");
    await writeFile(resolve(outDir, PACKAGE_NAME), packageBytes);
    await writeFile(resolve(outDir, EXPECTED_NAME), `${JSON.stringify(expectedChecklist(), null, 2)}\n`);
    await assertPublicSample(outDir, resolve(outDir, EXPECTED_NAME), resolve(outDir, PACKAGE_NAME));
    process.stdout.write(`${JSON.stringify({
      packageFile: resolve(outDir, PACKAGE_NAME),
      expectedFile: resolve(outDir, EXPECTED_NAME),
      bytes: packageBytes.byteLength,
    })}\n`);
  } finally {
    await server.stop();
    if (ownedSource) await rm(dataDir, { force: true, recursive: true });
  }
}

async function waitUntilReady(
  read: () => Promise<{ state: string; error?: string; entrySessionId?: string }>,
  label: string,
): Promise<{ state: string; error?: string; entrySessionId?: string }> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const current = await read();
    if (current.state !== "copying") return current;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function verify(packageFile: string, expectedFile: string, dataDir: string): Promise<void> {
  assertProductionLimitsClosed();
  await assertEmptyDirectory(dataDir);
  const expected = JSON.parse(await readFile(expectedFile, "utf8")) as ExpectedChecklist & {
    packageFile?: string;
    publicSampleFiles?: string[];
  };
  if (expected.nativeVerified !== false) throw new Error("expected checklist must keep nativeVerified false");
  if (expected.productionEngines.fullRoundInheritance !== false || expected.productionEngines.inRoundRecovery !== false) {
    throw new Error("expected checklist must keep production inheritance and in-round recovery closed");
  }
  if (dirname(resolve(packageFile)) === dirname(resolve(expectedFile))) {
    await assertPublicSample(dirname(resolve(packageFile)), expectedFile, packageFile);
  }
  const packageBytes = await readFile(packageFile);
  let server = await startHelper(dataDir);
  try {
    const target = await requestJson<{ id: string; firstSession: { id: string } }>(
      server.origin,
      "/api/projects",
      { method: "POST", body: JSON.stringify({ name: "synthetic-ab-target" }) },
    );
    const inspected = await requestRaw(
      server.origin,
      `/api/projects/${target.id}/research-package/inspect`,
      {
        method: "POST",
        body: packageBytes,
        headers: { "content-type": "application/octet-stream" },
      },
    );
    if (!inspected.ok) throw new Error(`inspect failed: ${inspected.status} ${await inspected.text()}`);
    const inspection = await inspected.json() as { packageChecksum?: string };
    if (!inspection.packageChecksum) throw new Error("inspect did not return a package checksum");
    const imported = await requestRaw(
      server.origin,
      `/api/projects/${target.id}/research-package/import?inspectionChecksum=${encodeURIComponent(inspection.packageChecksum)}`,
      { method: "POST", body: new Uint8Array() },
    );
    if (!imported.ok) throw new Error(`import failed: ${imported.status} ${await imported.text()}`);
    const importedBody = await imported.json() as { importedSessionIds?: string[] };
    const snapshotSessionId = importedBody.importedSessionIds?.[0];
    if (!snapshotSessionId) throw new Error("desktop import did not return an imported session");

    const snapshotSession = await requestJson<{
      researchSnapshot?: { role: string; operationId: string };
    }>(server.origin, `/api/sessions/${snapshotSessionId}`);
    if (snapshotSession.researchSnapshot?.role !== "imported_snapshot") {
      throw new Error(`imported session is not a read-only snapshot: ${JSON.stringify(snapshotSession.researchSnapshot)}`);
    }
    const snapshotRuns = await requestJson<Array<{
      id: string;
      origin?: string;
      lastSeq: number;
    }>>(server.origin, `/api/evolve/runs?sessionId=${snapshotSessionId}`);
    const snapshotRun = snapshotRuns.find((item) => item.origin === "snapshot");
    if (!snapshotRun) throw new Error("imported snapshot did not restore a read-only run");
    const snapshotPlan = await requestJson<RoundPlan>(server.origin, `/api/evolve/runs/${snapshotRun.id}/round`);
    if (snapshotPlan.canContinue !== false) throw new Error("snapshot plan must stay closed");
    const snapshotContinue = await requestRaw(server.origin, `/api/evolve/runs/${snapshotRun.id}/continue`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: "synthetic-ab-snapshot",
        sessionId: snapshotSessionId,
        engineRound: snapshotPlan.lastRound?.engineRound ?? 1,
        commitId: snapshotPlan.lastRound?.commitId ?? "c1",
        retrievalEnabled: false,
        items: snapshotPlan.nextItems ?? [],
      }),
    });
    if (snapshotContinue.status !== 409) {
      throw new Error(`snapshot continue must stay 409, got ${snapshotContinue.status} ${await snapshotContinue.text()}`);
    }
    const snapshotRunsAfter = await requestJson<Array<{ id: string; lastSeq: number }>>(
      server.origin,
      `/api/evolve/runs?sessionId=${snapshotSessionId}`,
    );
    if (snapshotRunsAfter.length !== snapshotRuns.length) throw new Error("snapshot continue created a run");
    if (snapshotRunsAfter.find((item) => item.id === snapshotRun.id)?.lastSeq !== snapshotRun.lastSeq) {
      throw new Error("snapshot lastSeq changed after refused continue");
    }

    const started = await requestJson<{ id: string; state: string; error?: string; entrySessionId?: string }>(
      server.origin,
      `/api/sessions/${snapshotSessionId}/research-continuations`,
      { method: "POST", body: JSON.stringify({ requestId: "synthetic-ab-copy" }) },
    );
    const copied = await waitUntilReady(async () =>
      await requestJson(server.origin, `/api/sessions/${snapshotSessionId}/research-continuations/${started.id}`),
    "writable research copy");
    if (copied.state !== "ready" || !copied.entrySessionId) {
      throw new Error(`writable copy did not become ready: ${copied.error ?? copied.state}`);
    }
    const copySession = await requestJson<{
      researchSnapshot?: { role: string; operationId: string };
    }>(server.origin, `/api/sessions/${copied.entrySessionId}`);
    if (copySession.researchSnapshot?.role !== "research_copy") {
      throw new Error("writable copy role is missing");
    }
    const copyRuns = await requestJson<Array<{
      id: string;
      origin?: string;
      sessionId: string;
    }>>(server.origin, `/api/evolve/runs?sessionId=${copied.entrySessionId}`);
    let copyParent: { id: string; origin?: string; sessionId: string } | undefined;
    let copyPlan: RoundPlan | undefined;
    for (const run of copyRuns) {
      const plan = await requestJson<RoundPlan>(server.origin, `/api/evolve/runs/${run.id}/round`);
      const committed = plan.lastRound?.items.map((item) => item.itemId) ?? [];
      if (plan.canContinue && committed.includes("A") && committed.includes("B")
        && plan.nextItems?.some((item) => item.itemId === "n3")) {
        copyParent = run;
        copyPlan = plan;
      }
    }
    if (!copyParent || !copyPlan?.lastRound || !copyPlan.nextItems) {
      throw new Error("writable copy did not keep the A/B round");
    }
    if (copyParent.origin !== undefined) throw new Error("writable copy must omit origin");
    const logBefore = await readDiagnosticLog(dataDir);
    if (logBefore.length !== 0) throw new Error(`diagnostic log must start empty: ${logBefore.join(",")}`);
    const continueBody = {
      requestId: "synthetic-ab-copy-continue",
      sessionId: copied.entrySessionId,
      engineRound: copyPlan.lastRound.engineRound,
      commitId: copyPlan.lastRound.commitId,
      retrievalEnabled: false,
      items: copyPlan.nextItems,
    };
    const receipt = await requestJson<ContinueReceipt>(
      server.origin,
      `/api/evolve/runs/${copyParent.id}/continue`,
      { method: "POST", body: JSON.stringify(continueBody) },
    );
    if (receipt.executionCounts.A !== 0 || receipt.executionCounts.B !== 0 || receipt.executionCounts.n3 !== 1) {
      throw new Error(`copy continue counts drifted: ${JSON.stringify(receipt.executionCounts)}`);
    }
    const logAfterContinue = await readDiagnosticLog(dataDir);
    if (JSON.stringify(logAfterContinue) !== JSON.stringify(["n3"])) {
      throw new Error(`continue must append one diagnostic line: ${logAfterContinue.join(",")}`);
    }
    const replay = await requestJson<ContinueReceipt>(
      server.origin,
      `/api/evolve/runs/${copyParent.id}/continue`,
      { method: "POST", body: JSON.stringify(continueBody) },
    );
    if (replay.childRun.id !== receipt.childRun.id) throw new Error("replay created a different child run");
    if (replay.executionCounts.A !== 0 || replay.executionCounts.B !== 0 || replay.executionCounts.n3 !== 1) {
      throw new Error(`replay counts drifted: ${JSON.stringify(replay.executionCounts)}`);
    }
    const logAfterReplay = await readDiagnosticLog(dataDir);
    if (JSON.stringify(logAfterReplay) !== JSON.stringify(logAfterContinue)) {
      throw new Error(`replay must not append diagnostic lines: ${logAfterReplay.join(",")}`);
    }
    await server.stop();
    server = await startHelper(dataDir);
    const restarted = await requestJson<ContinueReceipt>(
      server.origin,
      `/api/evolve/runs/${copyParent.id}/continue`,
      { method: "POST", body: JSON.stringify(continueBody) },
    );
    if (restarted.childRun.id !== receipt.childRun.id) throw new Error("restart replay created a different child run");
    const logAfterRestart = await readDiagnosticLog(dataDir);
    if (JSON.stringify(logAfterRestart) !== JSON.stringify(["n3"])) {
      throw new Error(`restart replay must keep one diagnostic line: ${logAfterRestart.join(",")}`);
    }
    process.stdout.write(`${JSON.stringify({
      snapshotRunId: snapshotRun.id,
      copyRunId: copyParent.id,
      childRunId: receipt.childRun.id,
      diagnosticLog: logAfterRestart,
      nativeVerified: false,
      productionEngines: expected.productionEngines,
    })}\n`);
  } finally {
    await server.stop();
  }
}

const args = process.argv.slice(2);
const command = args[0];
if (command === "prepare") {
  const outDir = argValue(args, "--out");
  if (!outDir) usage();
  await prepare(resolve(outDir), argValue(args, "--source") ? resolve(argValue(args, "--source")!) : undefined);
} else if (command === "verify") {
  const packageFile = argValue(args, "--package");
  const expectedFile = argValue(args, "--expected");
  const dataDir = argValue(args, "--data");
  if (!packageFile || !expectedFile || !dataDir) usage();
  await verify(resolve(packageFile), resolve(expectedFile), resolve(dataDir));
} else if (command === "run") {
  const prepareDir = argValue(args, "--prepare");
  const verifyDir = argValue(args, "--verify");
  if (!prepareDir || !verifyDir) usage();
  await prepare(resolve(prepareDir), argValue(args, "--source") ? resolve(argValue(args, "--source")!) : undefined);
  await verify(
    resolve(prepareDir, PACKAGE_NAME),
    resolve(prepareDir, EXPECTED_NAME),
    resolve(verifyDir),
  );
} else {
  usage();
}
