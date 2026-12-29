// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * Restored archived M07 provenance journey on Windows + HyperBot
 * (`E2E-M07-REQ-01`).
 *
 * The case was archived in the M07 issue-linked strip and is included with the
 * fix PR that resolves its upstream source_file provenance gap. It runs against
 * the installed NSIS client's embedded HyperBot stack with an isolated
 * userData/dataDir; no product source is modified.
 */
import { expect, test } from "@playwright/test";

import {
  apiJson,
  assertNoSecretText,
  collectUiDownload,
  createStub,
  launchConfiguredClient,
  M07_WIN_EPOCHS,
  M07_WIN_TAGS,
  memorySidecar,
  openLocaleWindow,
  openReport,
  relaunchClient,
  removeWorkRoot,
  reportChip,
  requireInstalledWindows,
  runStoreScript,
  sidecarOrigin,
  sidecarUploadFile,
  selectSession,
  waitForMemoryHealthy,
  winWorkRoot,
} from "./packaged-m07-win.ts";
import type { PackagedClientHandle } from "./support.ts";

const tags = [...M07_WIN_TAGS];

const EXECUTION_RUN_SHAPE = (sessionId: string, id: string, turnId: string, refs: {
  code: { hash: string; size: number };
  envSnapshot: { hash: string; size: number } | null;
  stderr: { hash: string; size: number };
  stdout: { hash: string; size: number };
}, over: Record<string, unknown> = {}) => ({
  cgroupMode: "none", code: refs.code, createdFiles: [], environmentRevisionId: null, envSnapshot: refs.envSnapshot,
  exitCode: 0, finishedAt: "2026-10-01T08:30:00.000Z", id, kernelId: `kernel-${id}`, kernelMode: "ephemeral",
  language: "python", modifiedFiles: [], networkPolicy: "none", permissionEpochId: "permission-1",
  runnerVersion: "runner-test", sandbox: "bubblewrap", sessionId, startedAt: "2026-10-01T08:00:00.000Z",
  status: "succeeded", stderr: refs.stderr, stdout: refs.stdout, tool: "run_python", toolVersion: "1",
  turnId, workingDirectory: "/runs", ...over,
});

test.describe("packaged-installed M07-01 provenance (windows-amd64)", { tag: tags }, () => {
  /**
   * E2E-META
   * Purpose: Verify the installed client opens upstream artifacts and source files from a cited version, downloads every code block's script, binds managed package environments and process environments to the chosen version, and keeps them consistent across a cold restart (E2E-M07-REQ-01).
   * Steps:
   *   1. Seed two Sessions in one Project with two versions of a result artifact built by python and R runs (two code blocks), two upstream artifacts, two managed environment revisions and process environments; also seed a report citing both the result and a graph-mirrored source-file input.
   *   2. Launch the installed client and its bundled memory-graph sidecar; mirror the source-linked artifact's execution with an uploaded SourceFile input through the sidecar observation route.
   *   3. Open the report, verify the cited version's upstream artifact opens the exact upstream file/version beside the pinned dialog, download both scripts and verify names/bytes, and read both managed and process environments.
   *   4. Switch versions and verify scripts, upstream and environments change together; verify the source_file upstream is present and opens the exact SourceFile object (Q1/S-16).
   *   5. Cold-restart the client and re-verify the same selection, bytes, scripts and environments; scan outputs for credentials.
   * Environment: Installed NSIS client with embedded HyperBot + bundled local memory-graph sidecar; isolated userData/dataDir; local deterministic stub model.
   * Type: mocked
   * LLM: deterministic local OpenAI-compatible stub; no real model endpoint.
   * WebSearch: none
   * PaperSources: none
   * MCP: none
   * OtherExternal: loopback only.
   * Credentials: generated local API token and default sidecar loopback token only.
   * CostSideEffects: temporary userData/dataDir removed in finally.
   */
  test("[windows-amd64] E2E-M07-REQ-01 installed upstream click, multi-code scripts and managed environment bind the chosen version", async ({}, info) => {
    requireInstalledWindows(info);
    test.setTimeout(600_000);
    const { workRoot, userDataDir, dataDir } = winWorkRoot("m07-req-01-");
    const epoch = M07_WIN_EPOCHS[0];
    const stub = await createStub({ replyText: "M07_REQ_01_OK" });
    let client: PackagedClientHandle | undefined;
    try {
      const seeded = runStoreScript<{
        projectId: string; sessionA: string; sessionB: string;
        resultArtifactId: string; v1Id: string; v2Id: string;
        rawArtifactId: string; rawVersionId: string; raw2VersionId: string;
        sourceLinkedArtifactId: string; sourceLinkedVersion: number; sourceLinkedContentHash: string;
        sourceLinkedVersionId: string; sourceRun: {
          id: string; codeHash: string; codeSize: number; stdoutHash: string; stdoutSize: number;
          stderrHash: string; stderrSize: number;
        };
      }>(dataDir, `
        const project = await store.createProject("M07 REQ-01 upstream");
        const sidA = (await store.createSession(project.id, "上游来源会话A", {}, {}, { allowUnconfiguredModel: true })).id;
        const sidB = (await store.createSession(project.id, "报告会话B", {}, {}, { allowUnconfiguredModel: true })).id;
        for (const sid of [sidA, sidB]) {
          await store.appendMessage(sid, "user", "查看产物");
          await store.appendMessage(sid, "assistant", "产物如下。");
        }
        const raw1 = await store.createArtifactVersion({
          content: await cas.put("raw,one\\n"), kind: "dataset", logicalName: "raw.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sidA, turnId: "turn-0",
        });
        const raw2 = await store.createArtifactVersion({
          content: await cas.put("raw,two\\n"), kind: "dataset", logicalName: "raw-2.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sidA, turnId: "turn-0",
        });
        const pySpec = JSON.stringify({ language: "python", packages: ["pandas==2.2.0", "numpy==1.26.4"], platform: "win32-amd64", provisioner: "micromamba" });
        const rSpec = JSON.stringify({ language: "r", packages: ["ggplot2==3.5.1"], platform: "win32-amd64", provisioner: "micromamba" });
        const revisions = store.listEnvironmentRevisions();
        const envPySpec = await cas.put(pySpec);
        const envRSpec = await cas.put(rSpec);
        await store.replaceScientificEnvironmentCatalog(store.listEnvironments(), [
          ...revisions,
          {
            channels: ["conda-forge"], createdAt: "2026-10-01T08:00:00.000Z", environmentId: "env-req01-py",
            id: "env-req01-py", language: "python", languageVersion: "3.12.4", packages: ["pandas==2.2.0", "numpy==1.26.4"],
            packageSpecHash: envPySpec.hash, platform: "win32-amd64", provisioner: "micromamba", runnerVersion: "runner-test",
            snapshot: envPySpec,
          },
          {
            channels: ["conda-forge"], createdAt: "2026-10-01T08:00:00.000Z", environmentId: "env-req01-r",
            id: "env-req01-r", language: "r", languageVersion: "4.4.1", packages: ["ggplot2==3.5.1"],
            packageSpecHash: envRSpec.hash, platform: "win32-amd64", provisioner: "micromamba", runnerVersion: "runner-test",
            snapshot: envRSpec,
          },
        ]);
        const makeRun = async (id, turnId, language, tool, code, stdout, env, envRev, extra = {}) => {
          const run = ${JSON.stringify(EXECUTION_RUN_SHAPE("__SID__", "run-req01", "turn-req01", {
            code: { hash: "", size: 0 }, envSnapshot: null, stderr: { hash: "", size: 0 }, stdout: { hash: "", size: 0 },
          }))};
          run.sessionId = sidA;
          run.id = id;
          run.turnId = turnId;
          run.language = language;
          run.tool = tool;
          run.kernelId = "kernel-" + id;
          run.code = await cas.put(code);
          run.stdout = await cas.put(stdout);
          run.stderr = await cas.put("");
          run.envSnapshot = await cas.put(JSON.stringify(env));
          run.environmentRevisionId = envRev;
          Object.assign(run, extra);
          await store.appendExecutionRun(run);
          return run;
        };
        const codePy1 = "import pandas as pd\\nprint('v1-py')\\n";
        const codeR1 = "cat('v1-r')\\n";
        const codePy2 = "import pandas as pd\\nprint('v2-py')\\n";
        const runPy1 = await makeRun("run-req01-py1", "turn-req01-a", "python", "run_python", codePy1, "py-out-v1\\n", { PY_ENV: "1" }, "env-req01-py");
        const runR1 = await makeRun("run-req01-r1", "turn-req01-a", "r", "run_r", codeR1, "r-out-v1\\n", { R_ENV: "1" }, "env-req01-r");
        const v1 = await store.createArtifactVersion({
          content: await cas.put("result,value\\n1,v1\\n"), executionRunIds: [runPy1.id, runR1.id],
          inputArtifactVersionIds: [raw1.version.id], kind: "dataset", logicalName: "result.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sidA, turnId: "turn-req01-a",
        });
        const runPy2 = await makeRun("run-req01-py2", "turn-req01-b", "python", "run_python", codePy2, "py-out-v2\\n", { PY_ENV: "2" }, "env-req01-py");
        const v2 = await store.createArtifactVersion({
          artifactId: v1.artifact.id, baseVersionId: v1.version.id,
          content: await cas.put("result,value\\n1,v2\\n"), executionRunIds: [runPy2.id],
          inputArtifactVersionIds: [raw2.version.id], kind: "dataset", logicalName: "result.csv",
          mediaType: "text/csv", origin: "llm_declared", sessionId: sidA, turnId: "turn-req01-b",
        });
        const runSource = await makeRun("run-req01-src", "turn-req01-s", "shell", "run_shell",
          "cat notes.txt\\n", "source-linked-log\\n", { SOURCE_ENV: "1" }, "env-req01-py");
        const sourceLinked = await store.createArtifactVersion({
          content: await cas.put("source,linked\\n"), executionRunIds: [runSource.id],
          kind: "dataset", logicalName: "source-linked.csv", mediaType: "text/csv",
          origin: "llm_declared", sessionId: sidA, turnId: "turn-req01-s",
        });
        const report = await store.createArtifactVersion({
          content: await cas.put("# 报告\\n\\n见 [artifact1] 与 [artifact2]。\\n"), kind: "markdown",
          logicalName: "report.md", mediaType: "text/markdown", origin: "llm_declared",
          sessionId: sidB, references: [
            { id: v1.artifact.id, kind: "artifact", label: "artifact1", version: 1 },
            { id: sourceLinked.artifact.id, kind: "artifact", label: "artifact2", version: 1 },
          ],
          turnId: "turn-req01-b",
        });
        return {
          projectId: project.id, sessionA: sidA, sessionB: sidB,
          resultArtifactId: v1.artifact.id, v1Id: v1.version.id, v2Id: v2.version.id,
          rawArtifactId: raw1.artifact.id, rawVersionId: raw1.version.id, raw2VersionId: raw2.version.id,
          sourceLinkedArtifactId: sourceLinked.artifact.id,
          sourceLinkedVersion: sourceLinked.version.version,
          sourceLinkedContentHash: sourceLinked.version.content.hash,
          sourceLinkedVersionId: sourceLinked.version.id,
          sourceRun: {
            id: runSource.id,
            codeHash: runSource.code.hash, codeSize: runSource.code.size,
            stdoutHash: runSource.stdout.hash, stdoutSize: runSource.stdout.size,
            stderrHash: runSource.stderr.hash, stderrSize: runSource.stderr.size,
          },
        };
      `);

      const launched = await launchConfiguredClient({ userDataDir, dataDir, portEpoch: epoch, stub, info });
      client = launched.client;
      await waitForMemoryHealthy(client, info);
      // Upload a SourceFile and mirror the source-linked artifact's execution
      // with that SourceFile as an input so the graph knows the dependency.
      const origin = sidecarOrigin(epoch);
      const fileId = `source_file:session:${seeded.sessionA}:notes.txt`;
      await sidecarUploadFile(origin, info, {
        fileId, mediaType: "text/plain", name: "notes.txt", path: "notes.txt", sessionId: seeded.sessionA,
      });
      const mirrored = await memorySidecar(origin, info, "/observe/execution", {
        code_hash: seeded.sourceRun.codeHash,
        code_hash_size: seeded.sourceRun.codeSize,
        execution_id: seeded.sourceRun.id,
        exit_code: 0,
        finished_at: "2026-10-01T08:30:00.000Z",
        input_source_files: [{ file_id: fileId }],
        language: "shell",
        produced_artifacts: [{
          artifact_id: seeded.sourceLinkedArtifactId,
          content_hash: seeded.sourceLinkedContentHash,
          input_artifact_versions: [],
          logical_name: "source-linked.csv",
          media_type: "text/csv",
          path: "source-linked.csv",
          project_id: seeded.projectId,
          turn_id: "turn-req01-s",
          version: seeded.sourceLinkedVersion,
        }],
        session_id: seeded.sessionA,
        started_at: "2026-10-01T08:00:00.000Z",
        status: "succeeded",
        stderr_hash: seeded.sourceRun.stderrHash,
        stdout_hash: seeded.sourceRun.stdoutHash,
        tool: "run_shell",
        turn_id: "turn-req01-s",
      });
      expect(mirrored.status, mirrored.text).toBe(200);

      let win = launched.win;
      let dialog = win.locator(".artifact-dialog");
      let prov = dialog.locator(".memory-artifact-provenance");
      const downloads: Array<{ bytes: Buffer; name: string }> = [];
      const collect = async (action: () => Promise<void>) => {
        const download = await collectUiDownload(win, action);
        downloads.push(download);
      };
      const openAlias = async (alias: string) => {
        await selectSession(win, "报告会话B");
        await openReport(win, "report.md", "见");
        await reportChip(win, alias).click();
        await expect(dialog).toBeVisible();
      };
      const verifyVersion = async (versionId: string, expected: {
        codeNames: string[]; codeBodies: string[]; envPackages: string[]; logText: string; envVars: string[];
      }) => {
        const picker = dialog.getByRole("combobox", { name: "产物版本" });
        await picker.selectOption(versionId);
        await expect(dialog.locator(".data-table tbody")).toBeVisible();
        await dialog.getByRole("button", { name: "溯源" }).click();
        const codes = prov.locator(".memory-code");
        await expect(codes).toHaveCount(expected.codeBodies.length);
        const scriptButtons = prov.getByRole("button", { name: "下载脚本" });
        await expect(scriptButtons).toHaveCount(expected.codeBodies.length);
        for (let index = 0; index < expected.codeBodies.length; index += 1) {
          await expect(codes.nth(index).locator(".memory-code-body")).toContainText(expected.codeBodies[index]!);
          const before = downloads.length;
          await collect(() => scriptButtons.nth(index).click());
          expect(downloads.length).toBe(before + 1);
          expect(downloads.at(-1)!.bytes.toString("utf8")).toBe(expected.codeBodies[index]);
          expect(downloads.at(-1)!.name).toMatch(/^artifact-v\d+-run-.+\.(py|R|sh)$/u);
        }
        const envTexts: string[] = [];
        for (const text of await prov.locator(".memory-environment").allTextContents()) envTexts.push(text);
        for (const pkg of expected.envPackages) expect(envTexts.join("\n")).toContain(pkg);
        for (const variable of expected.envVars) await expect(prov.locator(".memory-process-environment")).toContainText(variable);
        await expect(prov.locator(".memory-log-body").first()).toContainText(expected.logText);
        const apiProv = await apiJson<{
          code: Array<{ code: string; runId: string; language: string }>;
          executionLog: Array<{ processEnvironment: Record<string, string> | null; stdout: string }>;
          environments: Array<{ packages: string[] }>;
          version: { id: string };
        }>(client!, `/api/sessions/${seeded.sessionB}/artifact-versions/${versionId}/provenance`);
        expect(apiProv.version.id).toBe(versionId);
        expect(apiProv.code.map((item) => item.code)).toEqual(expected.codeBodies);
        expect(apiProv.environments.map((env) => env.packages.join(",")).join("|")).toContain(expected.envPackages[0]!);
      };

      await openAlias("artifact1");
      await dialog.getByRole("button", { name: "溯源" }).click();
      await expect(prov.getByRole("button", { name: /raw\.csv/u })).toBeVisible();
      // Upstream artifact click opens the exact upstream version beside the
      // dialog; the provenance dialog stays pinned to v1.
      await prov.getByRole("button", { name: /raw\.csv/u }).click();
      const panel = win.locator(".workspace-panel");
      await expect(panel.locator(".doc-tab.is-active .doc-tab-name")).toHaveText("raw.csv");
      await expect(panel.locator(".data-table tbody")).toContainText("one");
      await expect(panel.locator(".data-table tbody")).not.toContainText("two");
      await expect(dialog.locator("h2")).toHaveText("result.csv");
      await expect(dialog.getByRole("button", { name: "溯源" })).toHaveAttribute("aria-pressed", "true");
      await verifyVersion(seeded.v1Id, {
        codeNames: ["artifact-v1-run-req01-py1.py", "artifact-v1-run-req01-r1.R"],
        codeBodies: ["import pandas as pd\nprint('v1-py')\n", "cat('v1-r')\n"],
        envPackages: ["pandas==2.2.0", "numpy==1.26.4", "ggplot2==3.5.1"],
        envVars: ["PY_ENV", "R_ENV"],
        logText: "py-out-v1",
      });
      await verifyVersion(seeded.v2Id, {
        codeNames: ["artifact-v2-run-req01-py2.py"],
        codeBodies: ["import pandas as pd\nprint('v2-py')\n"],
        envPackages: ["pandas==2.2.0"],
        envVars: ["PY_ENV"],
        logText: "py-out-v2",
      });
      // Switching back binds the upstream artifact to v1 again.
      await verifyVersion(seeded.v1Id, {
        codeNames: ["artifact-v1-run-req01-py1.py", "artifact-v1-run-req01-r1.R"],
        codeBodies: ["import pandas as pd\nprint('v1-py')\n", "cat('v1-r')\n"],
        envPackages: ["pandas==2.2.0", "ggplot2==3.5.1"],
        envVars: ["PY_ENV", "R_ENV"],
        logText: "py-out-v1",
      });
      await expect(prov.getByRole("button", { name: /raw-2\.csv/u })).toHaveCount(0);

      // S-16/Q1: a SourceFile input must appear as an upstream object and, when
      // the UI exposes it, open the exact object rather than only its name.
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await openAlias("artifact2");
      await dialog.getByRole("button", { name: "溯源" }).click();
      const sourceApi = await apiJson<{
        dependencies: Array<{ artifact?: { logicalName?: string; name?: string }; kind?: string; version?: { id: string } }>;
      }>(client!, `/api/sessions/${seeded.sessionB}/artifact-versions/${seeded.sourceLinkedVersionId}/provenance`);
      const sourceDep = sourceApi.dependencies.find((dep) => dep.kind === "source_file" || dep.artifact?.logicalName === "notes.txt" || dep.artifact?.name === "notes.txt");
      expect(sourceDep, "Q1/S-16: source_file upstream dependency must not be dropped from the cited version's provenance").toBeDefined();
      const sourceUi = prov.locator(".memory-dependency").filter({ hasText: "notes.txt" });
      await expect(sourceUi, "Q1/S-16: upstream source_file must be visible in the provenance panel").toBeVisible();
      expect(await sourceUi.evaluate((element) => element.tagName), "Q1/S-16: upstream source_file must be openable, not a bare label").toBe("BUTTON");
      await win.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // Cold restart: same version selection, bytes, scripts and environments.
      await client.close();
      client = await relaunchClient(client, { dataDir, portEpoch: epoch, userDataDir });
      win = await openLocaleWindow(client);
      dialog = win.locator(".artifact-dialog");
      prov = dialog.locator(".memory-artifact-provenance");
      await openAlias("artifact1");
      await expect(dialog.getByRole("combobox", { name: "产物版本" })).toHaveValue(seeded.v1Id);
      await verifyVersion(seeded.v1Id, {
        codeNames: ["artifact-v1-run-req01-py1.py", "artifact-v1-run-req01-r1.R"],
        codeBodies: ["import pandas as pd\nprint('v1-py')\n", "cat('v1-r')\n"],
        envPackages: ["pandas==2.2.0", "ggplot2==3.5.1"],
        envVars: ["PY_ENV", "R_ENV"],
        logText: "py-out-v1",
      });
      const collectTexts = [
        await win.locator("body").innerText(),
        ...downloads.map((entry) => entry.bytes.toString("utf8")),
      ];
      assertNoSecretText(collectTexts, [client.apiToken, stub.apiToken, "sciencediscovery-memory-graph-local"]);
    } finally {
      try { await client?.close(); } catch { /* primary failure */ }
      await stub.stop().catch(() => undefined);
      removeWorkRoot(workRoot);
    }
  });
});
