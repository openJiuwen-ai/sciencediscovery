// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient, SessionArtifactOutput } from "../src/api/types.js";
import { formatBytes } from "../src/app/format-bytes.js";
import { turnArtifactsByRun, turnLineage } from "../src/app/turn-artifacts.js";
import type { TurnFile } from "../src/app/turn-files.js";
import { emptyRunStream, type RunStreamState } from "../src/run-stream/model.js";
import { TEXT } from "../src/text.js";
import { AssistantTurns } from "../src/views/AssistantTurn.js";
import { TurnArtifactStrip } from "../src/views/TurnArtifactStrip.js";
import { TurnFilesCard } from "../src/views/TurnFilesCard.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const client = new Proxy({} as ApiClient, {
  get: () => () => Promise.reject(new Error("no request is expected from a static render")),
});

const LINEAGE = turnLineage(["run-1"], []);

function file(path: string, change: "created" | "modified" = "created", size?: number): TurnFile {
  return { change, path, runId: "run-1", ...(size === undefined ? {} : { size }) };
}

/** One finished turn, with the files it wrote and the artifacts it declared. */
function turn(
  run: Partial<RunStreamState>,
  files: readonly TurnFile[],
  artifacts: readonly SessionArtifactOutput[] = [],
): string {
  return renderToStaticMarkup(
    <AssistantTurns
      artifacts={turnArtifactsByRun(artifacts, LINEAGE).get("run-1")}
      client={client}
      files={files}
      onDecide={() => Promise.resolve()}
      onOpenWorkspaceFile={() => undefined}
      onPreviewArtifact={() => undefined}
      run={{ ...emptyRunStream(), modelName: "m", runId: "run-1", ...run }}
      sessionId="s1"
    />,
  );
}

const rowCount = (html: string): number => (html.match(/class="turn-file-row"/gu) ?? []).length;
const DONE = { status: "completed", terminal: true } as const;

/** The card on its own, mounted so its expander and rows can be pressed. */
async function mount(files: readonly TurnFile[], onOpenFile?: (file: TurnFile) => void): Promise<ReactTestRenderer> {
  let card!: ReactTestRenderer;
  await act(async () => {
    card = create(<TurnFilesCard files={files} onOpenFile={onOpenFile} />);
  });
  return card;
}

const buttons = (tree: ReactTestRenderer, className: string) =>
  tree.root.findAll((node) => node.type === "button" && node.props.className === className);

describe("the file list under a turn (#1797)", () => {
  it("waits for the run to end before it lists anything", () => {
    const files = [file("pillars.png")];
    assert.doesNotMatch(turn({ status: "running", terminal: false }, files), /turn-files/u);
    assert.match(turn(DONE, files), /turn-files/u);
    // A turn that wrote nothing has no list at all, not an empty one.
    assert.doesNotMatch(turn(DONE, []), /turn-files/u);
  });

  it("names a single file in one row, with what it is and how big", () => {
    const html = turn(DONE, [file("figures/pillars.png", "created", 434_176)]);
    const t = TEXT.turnFiles;
    assert.ok(html.includes(`${t.editedName("figures/pillars.png")}</span>`), "the row names the file");
    assert.ok(html.includes(`${t.created} · ${t.kinds.figure} · ${formatBytes(434_176)}`));
    assert.equal(rowCount(html), 0, "one file is its own row; there is no list under it");
    assert.equal((html.match(/class="turn-file-head"/gu) ?? []).length, 1);
    assert.ok(html.includes("turn-artifact-icon is-figure"), "the tile says what kind of file it is");
  });

  it("heads several files with the count, and gives each one a row", () => {
    const html = turn(DONE, [
      file("data/input.csv", "modified"),
      file("figures/pillars.png", "created", 434_176),
      file("gen_pillars.py", "created", 2_048),
    ]);
    const t = TEXT.turnFiles;
    assert.ok(html.includes(t.editedCount(3)));
    assert.ok(html.includes(t.summary(2, 1)), "the heading says how many are new and how many changed");
    assert.equal(rowCount(html), 3);
    // The list keeps the order it is given, which is path order.
    const at = [html.indexOf("data/input.csv"), html.indexOf("figures/pillars.png"), html.indexOf("gen_pillars.py")];
    const ascending = [...at].sort((left, right) => left - right);
    assert.deepEqual(ascending, at);
    assert.ok(html.includes(`${t.modified} · ${t.kinds.dataset}</span>`), "a file with no known size names no size");
    assert.ok(html.includes("turn-artifact-icon is-script"), "a list of several files has the script tile");
  });

  it("shows the lines each file added and removed, and sums the heading", async () => {
    const html = renderToStaticMarkup(<TurnFilesCard
      files={[
        { change: "created", path: "gen_pillars.py", runId: "run-1", added: 120, deleted: 0, size: 2_048 },
        { change: "modified", path: "data/metrics.json", runId: "run-1", added: 4, deleted: 1 },
      ]}
      onOpenFile={() => undefined}
    />);
    assert.ok(html.includes("turn-file-added") && html.includes("+120"), "the row counts what it added");
    assert.ok(html.includes("turn-file-deleted") && html.includes("−1"), "and what it removed");
    // The heading sums what the server could count.
    assert.ok(html.includes("+124"));
    assert.ok(html.includes("−1"));
  });

  it("shows no counts for a binary file", () => {
    const html = renderToStaticMarkup(<TurnFilesCard files={[
      { change: "created", path: "figures/pillars.png", runId: "run-1", binary: true, size: 434_176 },
    ]} />);
    assert.doesNotMatch(html, /turn-file-added|turn-file-deleted/u);
  });

  it("shows four rows and folds the rest behind an expander", async () => {
    const files = ["a.py", "b.py", "c.py", "d.py", "e.py", "f.py"].map((path) => file(path));
    const card = await mount(files);
    assert.equal(buttons(card, "turn-file-row").length, 4);
    assert.ok(JSON.stringify(card.toJSON()).includes(TEXT.turnFiles.expand(2)));
    await act(async () => { buttons(card, "turn-file-toggle")[0]!.props.onClick(); });
    assert.equal(buttons(card, "turn-file-row").length, 6);
    assert.ok(JSON.stringify(card.toJSON()).includes(TEXT.turnFiles.collapse));
    await act(async () => { buttons(card, "turn-file-toggle")[0]!.props.onClick(); });
    assert.equal(buttons(card, "turn-file-row").length, 4);
    card.unmount();
  });

  it("opens the file of its row in the panel, by its path", async () => {
    const opened: string[] = [];
    const several = await mount([file("a.py"), file("b.py")], (clicked) => opened.push(clicked.path));
    await act(async () => { buttons(several, "turn-file-row")[1]!.props.onClick(); });
    several.unmount();
    const single = await mount([file("figures/pillars.png")], (clicked) => opened.push(clicked.path));
    await act(async () => { buttons(single, "turn-file-head")[0]!.props.onClick(); });
    single.unmount();
    assert.deepEqual(opened, ["b.py", "figures/pillars.png"]);
  });

  it("names a file without making it a door where the transcript is read-only", () => {
    // No opener: the rows are still drawn, as buttons that cannot be pressed.
    const readonly = renderToStaticMarkup(<TurnFilesCard files={[file("a.py"), file("b.py")]} />);
    assert.equal((readonly.match(/<button[^>]*disabled=""[^>]*>/gu) ?? []).length, 2);
    assert.ok(readonly.includes("a.py") && readonly.includes("b.py"));
  });

  it("comes before the turn's artifact cards", () => {
    const html = turn(DONE, [file("gen_pillars.py")], [{
      artifact: {
        createdAt: "2026-12-04T10:00:00.000Z", createdInSessionId: "s1", createdInSessionTitle: "Session",
        currentVersion: 1, id: "a1", kind: "figure", logicalName: "a1", name: "pillars.png",
        origin: "llm_declared", projectId: "p1", sessionId: "s1", updatedAt: "2026-12-04T10:00:00.000Z",
      },
      version: {
        artifactId: "a1", content: { hash: "b".repeat(64), size: 434_176 }, createdAt: "2026-12-04T10:00:00.000Z",
        executionRunIds: ["e1"], id: "a1-v1", inputArtifactVersionIds: [], mediaType: "image/png",
        projectId: "p1", sessionId: "s1", turnId: "run-1", version: 1,
      },
    }]);
    assert.ok(html.indexOf("turn-files") < html.indexOf("turn-artifacts"), "what the turn wrote comes before what it declared");
  });

  it("keeps the files before the artifact cards when the turn has an answer", () => {
    // The case above takes the answerless path, where the strip still follows
    // the run's line. With a persisted answer the turn takes the main path, and
    // the file list, the cards and the reply's actions all close the message.
    const html = turn({ ...DONE, finalContent: "The analysis is complete." }, [file("gen_pillars.py")], [{
      artifact: {
        createdAt: "2026-12-04T10:00:00.000Z", createdInSessionId: "s1", createdInSessionTitle: "Session",
        currentVersion: 1, id: "a1", kind: "figure", logicalName: "a1", name: "pillars.png",
        origin: "llm_declared", projectId: "p1", sessionId: "s1", updatedAt: "2026-12-04T10:00:00.000Z",
      },
      version: {
        artifactId: "a1", content: { hash: "b".repeat(64), size: 434_176 }, createdAt: "2026-12-04T10:00:00.000Z",
        executionRunIds: ["e1"], id: "a1-v1", inputArtifactVersionIds: [], mediaType: "image/png",
        projectId: "p1", sessionId: "s1", turnId: "run-1", version: 1,
      },
    }]);
    assert.ok(html.includes("The analysis is complete."), "the answer is drawn");
    assert.ok(html.indexOf("turn-files") > 0, "the file list is drawn");
    assert.ok(html.indexOf("turn-files") < html.indexOf("turn-artifacts"), "what the turn wrote comes before what it declared");
    assert.ok(html.indexOf("turn-artifacts") < html.indexOf("answer-tools"), "the reply's actions close the turn");
  });

  it("keeps the word that says the run failed above its files and cards on the main path", () => {
    // The case below takes the answerless path. A run that fails with an answer
    // takes the main path, and the stop word must still come first: files are
    // named between that word and the listing of the whole workspace.
    const html = turn({
      ...DONE,
      error: { message: "boom" },
      finalContent: "The analysis stopped early.",
      status: "failed",
    }, [file("gen_pillars.py")], [{
      artifact: {
        createdAt: "2026-12-04T10:00:00.000Z", createdInSessionId: "s1", createdInSessionTitle: "Session",
        currentVersion: 1, id: "a1", kind: "figure", logicalName: "a1", name: "pillars.png",
        origin: "llm_declared", projectId: "p1", sessionId: "s1", updatedAt: "2026-12-04T10:00:00.000Z",
      },
      version: {
        artifactId: "a1", content: { hash: "b".repeat(64), size: 434_176 }, createdAt: "2026-12-04T10:00:00.000Z",
        executionRunIds: ["e1"], id: "a1-v1", inputArtifactVersionIds: [], mediaType: "image/png",
        projectId: "p1", sessionId: "s1", turnId: "run-1", version: 1,
      },
    }]);
    const failure = html.indexOf("run-failure");
    const list = html.indexOf("turn-files");
    const cards = html.indexOf("turn-artifacts");
    assert.ok(failure >= 0 && list > failure, "the failure is said before the files");
    assert.ok(cards > list, "the files come before the cards");
  });

  it("comes between the word that says a run stopped and the listing of the workspace", () => {
    const html = turn({
      error: { message: "boom" },
      status: "failed",
      terminal: true,
      terminalFiles: [{ modifiedAt: "2026-01-01T00:00:00.000Z", path: "pillars.png", size: 434_176 }],
    }, [file("pillars.png")]);
    const failure = html.indexOf("run-failure");
    const list = html.indexOf("turn-files");
    const workspace = html.indexOf("stopped-files");
    assert.ok(failure >= 0 && list > failure, "the failure is said first");
    assert.ok(workspace > list, "the files the run wrote are named before the whole workspace");
  });
});

describe("the artifact cards under a turn", () => {
  let seq = 0;
  function declared(over: { description?: string; name?: string; sourcePath?: string; title?: string } = {}): SessionArtifactOutput {
    seq += 1;
    const id = `artifact-${seq}`;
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
        ...(over.description === undefined ? {} : { description: over.description }),
        ...(over.title === undefined ? {} : { title: over.title }),
      },
      version: {
        artifactId: id,
        content: { hash: "b".repeat(64), size: 2048 },
        createdAt: "2026-12-04T10:00:00.000Z",
        executionRunIds: ["e1"],
        id: `${id}-v1`,
        inputArtifactVersionIds: [],
        mediaType: "text/markdown",
        projectId: "p1",
        ...(over.sourcePath === undefined ? {} : { sourcePath: over.sourcePath }),
        sessionId: "s1",
        turnId: "run-1",
        version: 1,
      },
    };
  }

  function strip(output: SessionArtifactOutput): string {
    return renderToStaticMarkup(
      <TurnArtifactStrip artifacts={turnArtifactsByRun([output], LINEAGE).get("run-1")} onPreviewArtifact={() => undefined} />,
    );
  }

  /** What a card prints on its first line. */
  const firstLine = (html: string): string =>
    /class="turn-artifact-name">([^<]*)</u.exec(html)?.[1] ?? "";

  it("names the file first and the model's sentence second", () => {
    const html = strip(declared({
      description: "The five architecture pillars, as one figure",
      name: "Five pillars",
      sourcePath: "./figures/pillars.md",
    }));
    assert.equal(firstLine(html), "figures/pillars.md");
    assert.ok(html.includes("The five architecture pillars, as one figure"));
  });

  it("says the kind, version and size where the model wrote no sentence", () => {
    const html = strip(declared());
    const t = TEXT.turnArtifacts;
    assert.equal(firstLine(html), "report.md");
    assert.ok(html.includes(`${t.kinds.report} · ${t.version(1)} · ${formatBytes(2048)}`));
  });

  it("lets a title given to the artifact stand in for its file's name", () => {
    assert.equal(firstLine(strip(declared({ title: "Final report" }))), "Final report");
  });

  it("carries no heading of its own", () => {
    const html = turn(DONE, [], [declared()]);
    assert.doesNotMatch(html, /turn-artifacts-title/u);
    // The section is still named for readers who do not see the cards.
    assert.ok(html.includes(`<section aria-label="${TEXT.turnArtifacts.title}" class="turn-artifacts">`));
  });
});
