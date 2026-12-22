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
 * Prepare a synthetic history-reference research package for the existing
 * desktop import entry. The package carries A/B continue material plus a
 * mapped seq.fa citation. Production engines stay closed. Native retrieval
 * stays unverified.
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
const PACKAGE_NAME = "synthetic-history.sdresearch";
const EXPECTED_NAME = "expected.json";
const CHECKLIST_NAME = "checklist.md";
const PUBLIC_FILES = [CHECKLIST_NAME, EXPECTED_NAME, PACKAGE_NAME].sort();

interface HelperServer {
  origin: string;
  stop: () => Promise<void>;
}

interface RoundPlan {
  canContinue: boolean;
  lastRound: { engineRound: number; commitId: string; items: Array<{ itemId: string }> } | null;
  nextItems: Array<{ itemId: string }> | null;
}

interface HistoryQuery {
  nativeVerified?: boolean;
  hits?: Array<{ caseId: string; citations?: Array<{ name: string; sha256: string }> }>;
  channels?: Array<{ channel: string; status: string; hits: unknown[] }>;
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
  if (entries.length > 0) throw new Error(`directory is not empty: ${dir}`);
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
  const child = spawn(process.execPath, ["--import", "tsx", helper, "start", root, "history"], {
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

function checklistMarkdown(): string {
  return [
    "# 合成历史引用样本操作清单",
    "",
    "只把本目录用于独立空目录。不要导入安装目录、用户数据或其他任务。",
    "本包不含真实数据、凭据、可执行代码、模型或生物序列任务。",
    "",
    "## 正常发行包可测",
    "",
    "1. 打开桌面端「导入会话」，选择 `synthetic-history.sdresearch`。",
    "2. 导入后应打开只读快照，而不是欢迎页。对话列应出现「序列与结构历史」。",
    "3. 查询对象默认应是 `seq.fa`，而不是 `research-cases/` 记录。",
    "4. 只读快照可查询历史；继续运行入口关闭。点「继续聊天」创建可写副本。",
    "5. 打开副本后，从对话列运行卡片进入「任务」面板，查看继续入口和已映射版本。",
    "6. 正式包没有测试适配器时，通道应显示关闭或不可用，且不得把原生检索标成已通过。",
    "",
    "## 必须依赖测试注入",
    "",
    "- 合成 stub 继续执行 `n3`，以及诊断日志只新增一条。",
    "- 序列/结构测试适配器命中、单路失败、通道关闭和撤权。",
    "- 正式发行包不得注入替身或测试入口。",
    "",
    "`nativeVerified` 保持 false。生产引擎目前既不支持完整轮次继承，也不支持轮内恢复。",
    "",
  ].join("\n");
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
    containsBiologicalData: false,
    engine: "stub",
    committedItems: ["A", "B"],
    nextAddedItem: "n3",
    queryObject: "seq.fa",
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
    },
    snapshot: {
      role: "imported_snapshot",
      origin: "snapshot",
      canContinue: false,
      continueStatus: 409,
      historyQueryAllowed: true,
    },
    writableCopy: {
      role: "research_copy",
      originOmitted: true,
      reused: ["A", "B"],
      executedOnce: "n3",
      historyHits: true,
    },
    officialPackage: [
      "导入入口、只读快照、可写副本、任务面板和历史查询界面",
      "默认查询对象为已映射版本",
      "正式包无测试适配器时通道关闭或不可用，nativeVerified 为 false",
    ],
    testInjectionOnly: [
      "stub 继续执行 n3",
      "合成序列/结构适配器命中",
      "单路失败、通道关闭、撤权",
    ],
    publicSampleFiles: PUBLIC_FILES,
    limits: [
      "仅用于独立空目录。",
      "不含真实数据、凭据、可执行代码、模型或生物数据。",
      "不运行生物设计、正式引擎、实验或生产。",
      "生产引擎目前对完整轮次继承和轮内恢复均不支持。",
    ],
  };
}

async function assertPublicSample(outDir: string, expectedFile: string, packageFile: string): Promise<void> {
  const names = (await readdir(outDir)).sort();
  if (JSON.stringify(names) !== JSON.stringify(PUBLIC_FILES)) {
    throw new Error(`public sample must contain only ${PUBLIC_FILES.join(", ")}: ${names.join(",")}`);
  }
  const expected = JSON.parse(await readFile(expectedFile, "utf8")) as { packageFile?: string };
  if (expected.packageFile !== basename(packageFile) || expected.packageFile !== PACKAGE_NAME) {
    throw new Error(`expected packageFile does not match ${basename(packageFile)}`);
  }
}

async function findSeqVersion(origin: string, sessionId: string): Promise<{ versionId: string; sha256: string }> {
  const artifacts = await requestJson<Array<{ id: string; logicalName?: string; name?: string }>>(
    origin,
    `/api/sessions/${sessionId}/artifacts`,
  );
  const seq = artifacts.find((artifact) => String(artifact.logicalName ?? artifact.name ?? "") === "seq.fa"
    || String(artifact.logicalName ?? artifact.name ?? "").startsWith("seq.fa"));
  if (!seq) throw new Error(`session ${sessionId} has no seq.fa`);
  const versions = await requestJson<Array<{ id: string; content: { hash: string } }>>(
    origin,
    `/api/sessions/${sessionId}/artifacts/${seq.id}/versions`,
  );
  const current = versions[versions.length - 1];
  if (!current) throw new Error(`seq.fa on ${sessionId} has no version`);
  return { versionId: current.id, sha256: current.content.hash };
}

async function queryHistory(origin: string, sessionId: string, versionId: string): Promise<HistoryQuery> {
  return await requestJson<HistoryQuery>(origin, `/api/sessions/${sessionId}/research-history/query`, {
    method: "POST",
    body: JSON.stringify({
      object: { versionId },
      channels: ["sequence", "structure"],
    }),
  });
}

async function authorizeHistory(
  origin: string,
  sessionId: string,
  versionId: string,
  sha256: string,
): Promise<string> {
  const saved = await requestJson<{ caseId: string }>(origin, `/api/sessions/${sessionId}/research-cases`, {
    method: "POST",
    body: JSON.stringify({
      goal: "align",
      action: "search",
      outcome: "hit",
      conditions: "synthetic history",
      limitations: "one sequence",
      evidenceVersionIds: [versionId],
    }),
  });
  await requestJson(origin, `/api/sessions/${sessionId}/research-history/import`, {
    method: "POST",
    body: JSON.stringify({
      mappings: [
        {
          channel: "sequence",
          externalId: "mmseqs-1",
          versionId,
          sourceId: "source-a",
          caseId: saved.caseId,
          evidenceVersionId: versionId,
          sha256,
        },
        {
          channel: "structure",
          externalId: "foldseek-1",
          versionId,
          sourceId: "source-b",
          caseId: saved.caseId,
          evidenceVersionId: versionId,
          sha256,
        },
      ],
    }),
  });
  return saved.caseId;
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

async function prepare(outDir: string, sourceDir?: string): Promise<void> {
  assertProductionLimitsClosed();
  await assertEmptyDirectory(outDir);
  const ownedSource = !sourceDir;
  const dataDir = sourceDir ? resolve(sourceDir) : await mkdtemp(resolve(tmpdir(), "synthetic-history-source-"));
  if (sourceDir) await assertEmptyDirectory(dataDir);
  else await mkdir(dataDir, { recursive: true });
  let server = await startHelper(dataDir);
  try {
    const source = await requestJson<{ id: string; firstSession: { id: string } }>(
      server.origin,
      "/api/projects",
      { method: "POST", body: JSON.stringify({ name: "synthetic-history-source" }) },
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
    await server.stop();
    const historySeed = await runFile(process.execPath, [
      "--import", "tsx", helper, "seed-history", dataDir, source.firstSession.id,
    ]);
    server = await startHelper(dataDir);
    const versionId = (JSON.parse(historySeed.stdout) as { versionId: string }).versionId;
    const sha256 = (JSON.parse(historySeed.stdout) as { sha256: string }).sha256;
    await writeFile(resolve(dataDir, "v01-structure-hit"), "1\n");
    const caseId = await authorizeHistory(server.origin, source.firstSession.id, versionId, sha256);
    const sourceQuery = await queryHistory(server.origin, source.firstSession.id, versionId);
    if (sourceQuery.nativeVerified !== false) throw new Error("source query must keep nativeVerified false");
    if (!sourceQuery.hits?.some((hit) => hit.caseId === caseId)) {
      throw new Error(`source history query missed the mapped case: ${JSON.stringify(sourceQuery)}`);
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
    await writeFile(resolve(outDir, CHECKLIST_NAME), checklistMarkdown());
    await assertPublicSample(outDir, resolve(outDir, EXPECTED_NAME), resolve(outDir, PACKAGE_NAME));
    process.stdout.write(`${JSON.stringify({
      packageFile: resolve(outDir, PACKAGE_NAME),
      expectedFile: resolve(outDir, EXPECTED_NAME),
      checklistFile: resolve(outDir, CHECKLIST_NAME),
      bytes: packageBytes.byteLength,
    })}\n`);
  } finally {
    await server.stop();
    if (ownedSource) await rm(dataDir, { force: true, recursive: true });
  }
}

async function verify(packageFile: string, expectedFile: string, dataDir: string): Promise<void> {
  assertProductionLimitsClosed();
  await assertEmptyDirectory(dataDir);
  const expected = JSON.parse(await readFile(expectedFile, "utf8")) as {
    packageFile?: string;
    nativeVerified?: boolean;
    productionEngines?: { fullRoundInheritance?: boolean; inRoundRecovery?: boolean };
  };
  if (expected.nativeVerified !== false) throw new Error("expected checklist must keep nativeVerified false");
  if (expected.productionEngines?.fullRoundInheritance !== false || expected.productionEngines.inRoundRecovery !== false) {
    throw new Error("expected checklist must keep production inheritance and in-round recovery closed");
  }
  if (dirname(resolve(packageFile)) === dirname(resolve(expectedFile))) {
    await assertPublicSample(dirname(resolve(packageFile)), expectedFile, packageFile);
  }
  const packageBytes = await readFile(packageFile);
  const server = await startHelper(dataDir);
  try {
    await writeFile(resolve(dataDir, "v01-structure-hit"), "1\n");
    const target = await requestJson<{ id: string; firstSession: { id: string } }>(
      server.origin,
      "/api/projects",
      { method: "POST", body: JSON.stringify({ name: "synthetic-history-target" }) },
    );
    const inspected = await requestRaw(
      server.origin,
      `/api/projects/${target.id}/research-package/inspect`,
      { method: "POST", body: packageBytes, headers: { "content-type": "application/octet-stream" } },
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
    const snapshotSession = await requestJson<{ researchSnapshot?: { role: string } }>(
      server.origin,
      `/api/sessions/${snapshotSessionId}`,
    );
    if (snapshotSession.researchSnapshot?.role !== "imported_snapshot") {
      throw new Error(`imported session is not a read-only snapshot: ${JSON.stringify(snapshotSession.researchSnapshot)}`);
    }
    const snapshotSeq = await findSeqVersion(server.origin, snapshotSessionId);
    const snapshotQuery = await queryHistory(server.origin, snapshotSessionId, snapshotSeq.versionId);
    if (snapshotQuery.nativeVerified !== false) throw new Error("snapshot query must keep nativeVerified false");
    if (!snapshotQuery.hits?.length) {
      throw new Error(`snapshot history query missed restored citations: ${JSON.stringify(snapshotQuery)}`);
    }
    const snapshotRuns = await requestJson<Array<{ id: string; origin?: string }>>(
      server.origin,
      `/api/evolve/runs?sessionId=${snapshotSessionId}`,
    );
    const snapshotRun = snapshotRuns.find((item) => item.origin === "snapshot");
    if (!snapshotRun) throw new Error("imported snapshot did not restore a read-only run");
    const snapshotPlan = await requestJson<RoundPlan>(server.origin, `/api/evolve/runs/${snapshotRun.id}/round`);
    if (snapshotPlan.canContinue !== false) throw new Error("snapshot plan must stay closed");

    const started = await requestJson<{ id: string }>(
      server.origin,
      `/api/sessions/${snapshotSessionId}/research-continuations`,
      { method: "POST", body: JSON.stringify({ requestId: "synthetic-history-copy" }) },
    );
    const copied = await waitUntilReady(async () =>
      await requestJson(server.origin, `/api/sessions/${snapshotSessionId}/research-continuations/${started.id}`),
    "writable research copy");
    if (copied.state !== "ready" || !copied.entrySessionId) {
      throw new Error(`writable copy did not become ready: ${copied.error ?? copied.state}`);
    }
    const copySeq = await findSeqVersion(server.origin, copied.entrySessionId);
    const copyQuery = await queryHistory(server.origin, copied.entrySessionId, copySeq.versionId);
    if (copyQuery.nativeVerified !== false) throw new Error("copy query must keep nativeVerified false");
    if (!copyQuery.hits?.length) {
      throw new Error(`copy history query missed remapped citations: ${JSON.stringify(copyQuery)}`);
    }
    const copyRuns = await requestJson<Array<{ id: string; origin?: string; sessionId: string }>>(
      server.origin,
      `/api/evolve/runs?sessionId=${copied.entrySessionId}`,
    );
    let copyParent: { id: string; origin?: string } | undefined;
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
    const receipt = await requestJson<{
      childRun: { id: string };
      executionCounts: Record<string, number>;
    }>(server.origin, `/api/evolve/runs/${copyParent.id}/continue`, {
      method: "POST",
      body: JSON.stringify({
        requestId: "synthetic-history-copy-continue",
        sessionId: copied.entrySessionId,
        engineRound: copyPlan.lastRound.engineRound,
        commitId: copyPlan.lastRound.commitId,
        retrievalEnabled: true,
        retrievalObject: { versionId: copySeq.versionId },
        items: copyPlan.nextItems,
      }),
    });
    if (receipt.executionCounts.A !== 0 || receipt.executionCounts.B !== 0 || receipt.executionCounts.n3 !== 1) {
      throw new Error(`copy continue counts drifted: ${JSON.stringify(receipt.executionCounts)}`);
    }
    process.stdout.write(`${JSON.stringify({
      snapshotSessionId,
      copySessionId: copied.entrySessionId,
      snapshotRunId: snapshotRun.id,
      copyRunId: copyParent.id,
      childRunId: receipt.childRun.id,
      snapshotHits: snapshotQuery.hits.length,
      copyHits: copyQuery.hits.length,
      nativeVerified: false,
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
