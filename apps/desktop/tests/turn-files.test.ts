import assert from "node:assert/strict";

import { WORKSPACE_TOOLING_DIRECTORIES } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { SessionArtifactOutput, SessionExecutionRun } from "../src/api/types.js";
import { fileKind, normalizeWorkspacePath, TOOLING_DIRECTORIES, turnFilesByRun } from "../src/app/turn-files.js";
import { turnLineage } from "../src/app/turn-artifacts.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

let seq = 0;
const ref = { hash: "a".repeat(64), size: 12 };

/** One recorded execution, as `GET /api/sessions/:id/execution-runs` returns it. */
function execution(over: Partial<SessionExecutionRun> = {}): SessionExecutionRun {
  seq += 1;
  return {
    cgroupMode: "none",
    code: ref,
    createdFiles: [],
    environmentRevisionId: "env-1",
    exitCode: 0,
    finishedAt: "2026-12-04T10:00:00.000Z",
    id: `exec-${seq}`,
    kernelId: "kernel-1",
    kernelMode: null,
    language: null,
    modifiedFiles: [],
    networkPolicy: "none",
    permissionEpochId: "epoch-1",
    runnerVersion: "1.0.0",
    sandbox: "none",
    sessionId: "s1",
    startedAt: "2026-12-04T09:59:00.000Z",
    status: "succeeded",
    stderr: ref,
    stdout: ref,
    tool: "run_shell",
    toolVersion: "1.1.0",
    turnId: "run-1",
    workingDirectory: "workspace",
    ...over,
  };
}

let artifactSeq = 0;
/** One declared artifact version, at the shape `artifact-outputs` returns. */
function output(over: {
  /** The run, or the subagent, the version names in `turnId`. */
  turnId?: string;
  name?: string;
  sourcePath?: string;
} = {}): SessionArtifactOutput {
  artifactSeq += 1;
  const id = `artifact-${artifactSeq}`;
  return {
    artifact: {
      createdAt: "2026-12-04T10:00:00.000Z",
      createdInSessionId: "s1",
      createdInSessionTitle: "Session",
      currentVersion: 1,
      id,
      kind: "report",
      logicalName: id,
      name: over.name ?? "report.md",
      origin: "llm_declared",
      projectId: "p1",
      sessionId: "s1",
      updatedAt: "2026-12-04T10:00:00.000Z",
    },
    version: {
      artifactId: id,
      content: { hash: "b".repeat(64), size: 2048 },
      createdAt: "2026-12-04T10:00:00.000Z",
      executionRunIds: ["exec-0"],
      id: `${id}-v1`,
      inputArtifactVersionIds: [],
      mediaType: "text/markdown",
      projectId: "p1",
      ...(over.sourcePath === undefined ? {} : { sourcePath: over.sourcePath }),
      sessionId: "s1",
      turnId: over.turnId ?? "run-1",
      version: 1,
    },
  };
}

const LINEAGE = turnLineage(["run-1", "run-2"], [{ id: "child", parentTurnId: "run-2" } as never]);
const paths = (executions: readonly ExecutionRun[], outputs: readonly SessionArtifactOutput[] = []): Map<string, string[]> => {
  const listed = turnFilesByRun(executions, outputs, LINEAGE);
  return new Map([...listed].map(([runId, files]) => [runId, files.map((file) => `${file.change}:${file.path}`)]));
};

describe("the files a turn wrote (#1797)", () => {
  it("lists what a run's executions created and what they changed", () => {
    const listed = paths([
      execution({ createdFiles: ["figures/pillars.png", "gen_pillars.py"], id: "a" }),
      execution({ createdFiles: ["notes/draft.md"], id: "b", modifiedFiles: ["figures/pillars.png"] }),
    ]);
    // A file the run created and a later step edited is still one it created.
    assert.deepEqual(listed.get("run-1"), [
      "created:figures/pillars.png",
      "created:gen_pillars.py",
      "created:notes/draft.md",
    ]);
  });

  it("marks a file the run only changed as modified", () => {
    const listed = paths([execution({ modifiedFiles: ["data/input.csv"] })]);
    assert.deepEqual(listed.get("run-1"), ["modified:data/input.csv"]);
  });

  it("leaves out the files the run's declared artifacts stand for", () => {
    const declared = [
      // The model declared this one by a `./` path and gave the artifact a name
      // of its own; the version still names the file.
      output({ name: "Five pillars", sourcePath: "./figures/pillars.png", turnId: "run-1" }),
      // A kind the artifact strip folds behind its overflow row is still declared.
      output({ name: "results/metrics.json", turnId: "run-1" }),
      // Declared by another run: it says nothing about what this run wrote.
      output({ name: "earlier.csv", turnId: "run-2" }),
    ];
    const listed = paths([
      execution({ createdFiles: ["figures/pillars.png", "results/metrics.json", "earlier.csv", "gen_pillars.py"] }),
    ], declared);
    assert.deepEqual(listed.get("run-1"), ["created:earlier.csv", "created:gen_pillars.py"]);
  });

  it("leaves a child agent's executions out: its files are in its own workspace", () => {
    const listed = paths([
      // The child runs in a workspace of its own; its recorded paths are
      // relative to that root, and a row here opens the session's workspace.
      execution({ createdFiles: ["child/summary.md"], turnId: "child" }),
      execution({ createdFiles: ["main.md"], turnId: "run-2" }),
      // Neither is an execution whose turn the transcript does not know at all.
      execution({ createdFiles: ["orphan.md"], turnId: "stranger" }),
    ]);
    assert.deepEqual(listed.get("run-2"), ["created:main.md"]);
    assert.equal(listed.has("child"), false);
    assert.equal(listed.has("stranger"), false);
  });

  it("reads the latest settled record of an execution by its finish time", () => {
    const listed = paths([
      // A reconciliation appended a settled outcome after an earlier one; the
      // later finish is the record to read, whatever order they arrived in.
      execution({ createdFiles: ["old.csv"], finishedAt: "2026-12-04T10:00:00.000Z", id: "retried" }),
      execution({ createdFiles: ["new.csv"], finishedAt: "2026-12-04T10:05:00.000Z", id: "retried" }),
      execution({ createdFiles: ["late-arrival.csv"], finishedAt: "2026-12-04T10:02:00.000Z", id: "retried" }),
    ]);
    assert.deepEqual(listed.get("run-1"), ["created:new.csv"]);
  });

  it("skips a remote execution and reads only the settled record of an execution", () => {
    const listed = paths([
      // Its files are in the remote machine's workspace; nothing is here to open.
      execution({ createdFiles: ["remote.csv"], id: "remote", remoteHostAlias: "lab-01" }),
      // First seen as unconfirmed, then reconciled: the settled record is the one to read.
      execution({ createdFiles: [], id: "reconciled", status: "unconfirmed" }),
      execution({ createdFiles: ["settled.csv"], id: "reconciled", status: "succeeded" }),
      // A later row must not replace a settled one.
      execution({ createdFiles: ["late.csv"], id: "reconciled", status: "unconfirmed" }),
      // Never settled: it says nothing about what it wrote.
      execution({ createdFiles: ["unknown.csv"], id: "pending", status: "unconfirmed" }),
    ]);
    assert.deepEqual(listed.get("run-1"), ["created:settled.csv"]);
  });

  it("lists the files of a failed or cancelled execution too", () => {
    // A run that fails before it declares an artifact is the case the list is
    // for: the files it wrote are on disk, and nothing else in the transcript
    // names them.
    const listed = paths([
      execution({ createdFiles: ["pillars.png"], status: "failed", exitCode: 1 }),
      execution({ createdFiles: ["partial.csv"], status: "cancelled", exitCode: null }),
    ]);
    assert.deepEqual(listed.get("run-1"), ["created:partial.csv", "created:pillars.png"]);
  });

  it("leaves tooling directories out, sharing the workspace ignore policy", () => {
    const listed = paths([
      execution({ createdFiles: ["__pycache__/plot.cpython-312.pyc", "plot.py", ".venv/lib/site-packages/numpy/version.py"] }),
    ]);
    assert.deepEqual(listed.get("run-1"), ["created:plot.py"]);
    assert.deepEqual(
      [...TOOLING_DIRECTORIES].sort(),
      [...WORKSPACE_TOOLING_DIRECTORIES].sort(),
      "the desktop and server workspace scans must consume the same shared policy",
    );
  });

  it("leaves arbitrary Python package-target and virtualenv directories out by structure", () => {
    const executions = [
      execution({
        createdFiles: [
          "pylib/python_pptx-0.6.21.dist-info/METADATA",
          "pylib/pptx/__init__.py",
          "pylibs/pkg.egg-info/PKG-INFO",
          "pylibs/pkg/__init__.py",
          ".deps/pylib/dep.dist-info/METADATA",
          ".deps/pylib/dep.py",
          "env/pyvenv.cfg",
          "env/lib/site.py",
          "plot.py",
          "report.md",
        ],
        lineChanges: {
          "pylib/pptx/__init__.py": { added: 100_000, deleted: 0 },
          "plot.py": { added: 12, deleted: 0 },
        },
      }),
    ];
    assert.deepEqual(paths(executions).get("run-1"), ["created:plot.py", "created:report.md"]);
    assert.deepEqual(turnFilesByRun(executions, [], LINEAGE).get("run-1") ?? [], [
      { change: "created", path: "plot.py", runId: "run-1", added: 12, deleted: 0 },
      { change: "created", path: "report.md", runId: "run-1" },
    ]);
  });

  it("keeps files from a nested source project whose egg-info is project metadata", () => {
    const executions = [
      execution({
        createdFiles: [
          "project/setup.py",
          "project/pkg/__init__.py",
          "project/pkg.egg-info/PKG-INFO",
          "project/results/report.md",
          "pylib/pkg.egg-info/PKG-INFO",
          "pylib/vendor.py",
        ],
        lineChanges: {
          "project/pkg/__init__.py": { added: 3, deleted: 0 },
          "pylib/vendor.py": { added: 50_000, deleted: 0 },
        },
      }),
    ];
    assert.deepEqual(paths(executions).get("run-1"), [
      "created:project/pkg.egg-info/PKG-INFO",
      "created:project/pkg/__init__.py",
      "created:project/results/report.md",
      "created:project/setup.py",
    ]);
  });

  it("uses the workspace listing's project metadata to protect a nested project's changed files", () => {
    const files = turnFilesByRun([
      execution({
        createdFiles: [
          "project/pkg/__init__.py",
          "project/pkg.egg-info/PKG-INFO",
          "project/results/report.md",
        ],
      }),
    ], [], LINEAGE, [
      { modifiedAt: "2026-12-04T10:00:00.000Z", path: "project/setup.py", size: 40 },
    ]).get("run-1") ?? [];
    assert.deepEqual(files.map((file) => file.path), [
      "project/pkg.egg-info/PKG-INFO",
      "project/pkg/__init__.py",
      "project/results/report.md",
    ]);
  });

  it("sums the line counts one file's executions reported", () => {
    const files = turnFilesByRun([
      execution({ createdFiles: ["gen_pillars.py"], lineChanges: { "gen_pillars.py": { added: 120, deleted: 0 } } }),
      execution({ modifiedFiles: ["gen_pillars.py"], lineChanges: { "gen_pillars.py": { added: 4, deleted: 1 } } }),
    ], [], LINEAGE).get("run-1") ?? [];
    // The row keeps its "created" change; the later edits add to its counts.
    assert.deepEqual(files, [{ change: "created", path: "gen_pillars.py", runId: "run-1", added: 124, deleted: 1 }]);
  });

  it("shows the run's net change when the server reports it, not the sum of writes", () => {
    // Two writes that cancel: each wrote a line, the run changed nothing, and
    // the comparison the row opens says the same.
    const files = turnFilesByRun([
      execution({
        modifiedFiles: ["report.md"],
        lineChanges: { "report.md": { added: 1, deleted: 1 } },
        runLineChanges: { "report.md": { added: 0, deleted: 0 } },
      }),
      execution({
        modifiedFiles: ["report.md"],
        lineChanges: { "report.md": { added: 1, deleted: 1 } },
        runLineChanges: { "report.md": { added: 0, deleted: 0 } },
      }),
    ], [], LINEAGE).get("run-1") ?? [];
    assert.deepEqual(files, [{ change: "modified", path: "report.md", runId: "run-1", added: 0, deleted: 0 }]);
  });

  it("marks a file binary instead of counting its lines", () => {
    const files = turnFilesByRun([
      execution({
        createdFiles: ["figures/pillars.png"],
        lineChanges: { "figures/pillars.png": { added: 0, deleted: 0, binary: true } },
      }),
    ], [], LINEAGE).get("run-1") ?? [];
    assert.deepEqual(files, [{ change: "created", path: "figures/pillars.png", runId: "run-1", binary: true }]);
  });

  it("drops a path the server reports absent, and keeps the one it reports present", () => {
    const listed = turnFilesByRun(
      [execution({
        createdFiles: ["figures/pillars.png", "removed-later.csv"],
        existingFiles: { "figures/pillars.png": true, "removed-later.csv": false },
      })],
      [],
      LINEAGE,
    ).get("run-1") ?? [];
    // The run wrote `removed-later.csv` too, but its live record is gone: a row
    // for it would open a comparison the server cannot answer.
    assert.deepEqual(listed, [{ change: "created", path: "figures/pillars.png", runId: "run-1" }]);
  });

  it("keeps a path whose presence the server did not report", () => {
    const listed = turnFilesByRun(
      [execution({ createdFiles: ["removed-later.csv"] })],
      [],
      LINEAGE,
    ).get("run-1") ?? [];
    assert.deepEqual(listed, [{ change: "created", path: "removed-later.csv", runId: "run-1" }]);
  });

  it("takes a file's size from the listing even when the listing does not carry it", () => {
    const workspace = [
      { modifiedAt: "2026-12-04T10:00:00.000Z", path: "figures/pillars.png", size: 434_176 },
    ];
    const listed = turnFilesByRun(
      [execution({
        createdFiles: ["figures/pillars.png"],
        existingFiles: { "figures/pillars.png": true },
      })],
      [],
      LINEAGE,
      workspace,
    ).get("run-1") ?? [];
    assert.deepEqual(listed, [
      { change: "created", path: "figures/pillars.png", runId: "run-1", size: 434_176 },
    ]);
  });

  it("draws nothing for a run whose executions wrote no file", () => {
    assert.equal(paths([execution({ createdFiles: [], modifiedFiles: [] })]).size, 0);
    assert.equal(paths([]).size, 0);
  });

  it("lists a run's files once per path however many executions name it", () => {
    const listed = paths([
      execution({ modifiedFiles: ["report.md"] }),
      execution({ modifiedFiles: ["report.md"] }),
    ]);
    assert.deepEqual(listed.get("run-1"), ["modified:report.md"]);
  });
});

describe("a workspace path as the transcript compares it", () => {
  it("reads one path in its several spellings", () => {
    assert.equal(normalizeWorkspacePath("./figures/plot.png"), "figures/plot.png");
    assert.equal(normalizeWorkspacePath("figures//plot.png"), "figures/plot.png");
    assert.equal(normalizeWorkspacePath("figures\\plot.png"), "figures/plot.png");
    assert.equal(normalizeWorkspacePath("plot.png"), "plot.png");
  });

  it("refuses a path that climbs out of the workspace, and an empty one", () => {
    assert.equal(normalizeWorkspacePath("../secrets.txt"), undefined);
    assert.equal(normalizeWorkspacePath("./"), undefined);
  });
});

describe("what a file is called", () => {
  it("reads a file's kind from its name", () => {
    assert.equal(fileKind("figures/pillars.svg"), "figure");
    assert.equal(fileKind("results/table.xlsx"), "dataset");
    assert.equal(fileKind("metrics.json"), "json");
    assert.equal(fileKind("notes.md"), "markdown");
    assert.equal(fileKind("page.html"), "html");
    assert.equal(fileKind("gen_pillars.py"), "script");
    assert.equal(fileKind("paper.pdf"), "other");
  });
});
