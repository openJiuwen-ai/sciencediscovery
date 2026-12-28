// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient, SessionArtifactOutput } from "../src/api/types.js";
import { formatBytes } from "../src/app/format-bytes.js";
import { turnArtifactsByRun, turnLineage, type TurnArtifacts } from "../src/app/turn-artifacts.js";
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

let artifactSeq = 0;
function declared(over: { description?: string; name?: string; sourcePath?: string; title?: string } = {}): SessionArtifactOutput {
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

function file(path: string, change: "created" | "modified" = "created", size?: number): TurnFile {
  return { change, path, runId: "run-1", ...(size === undefined ? {} : { size }) };
}

/** One finished turn, with explicit artifact selection (or none at all). */
function turnWithArtifacts(
  run: Partial<RunStreamState>,
  files: readonly TurnFile[],
  artifacts?: TurnArtifacts,
): string {
  return renderToStaticMarkup(
    <AssistantTurns
      artifacts={artifacts}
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

/** One finished turn, with the files it wrote and the artifacts it declared. */
function turn(
  run: Partial<RunStreamState>,
  files: readonly TurnFile[],
  artifacts: readonly SessionArtifactOutput[] = [],
): string {
  return turnWithArtifacts(run, files, turnArtifactsByRun(artifacts, LINEAGE).get("run-1"));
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

  it("hides the fallback list on a cleanly completed turn that declared artifacts", () => {
    const files = [file("gen_pillars.py")];
    const html = turn(DONE, files, [declared({ sourcePath: "report.md", name: "Report" })]);
    assert.doesNotMatch(html, /class="turn-files"/u);
    assert.match(html, /class="turn-artifacts"/u);
    assert.match(html, /report\.md/u);
  });

  it("keeps the fallback list on a completed turn that declared no artifacts", () => {
    const html = turn(DONE, [file("gen_pillars.py")]);
    assert.match(html, /class="turn-files"/u);
    assert.ok(html.includes("gen_pillars.py"));
    assert.doesNotMatch(html, /class="turn-artifacts"/u);
  });

  it("keeps the fallback list on every non-clean terminal state, with partial or hidden-only artifacts", () => {
    const files = [file("gen_pillars.py")];
    const nonClean: Partial<RunStreamState>[] = [
      { error: { message: "boom" }, status: "failed", terminal: true },
      { status: "cancelled", terminal: true },
      { status: "interrupted", terminal: true },
      { terminal: true },
      { error: { message: "error on completion" }, status: "completed", terminal: true },
    ];
    for (const run of nonClean) {
      const partial = turn(run, files, [declared({ sourcePath: "report.md" })]);
      assert.match(partial, /class="turn-files"/u, `partial artifacts: ${JSON.stringify(run)}`);
      assert.match(partial, /class="turn-artifacts"/u, `partial artifacts: ${JSON.stringify(run)}`);
      const hiddenOnly = turnWithArtifacts(run, files, { visible: [], hidden: 1 });
      assert.match(hiddenOnly, /class="turn-files"/u, `hidden-only artifacts: ${JSON.stringify(run)}`);
    }
    // A hidden-only artifact set still counts as declared on a clean completion.
    assert.doesNotMatch(turnWithArtifacts(DONE, files, { visible: [], hidden: 1 }), /class="turn-files"/u);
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

  it("comes before the turn's artifact cards on a non-clean terminal run", () => {
    const html = turn(
      { error: { message: "boom" }, status: "failed", terminal: true },
      [file("gen_pillars.py")],
      [declared({ sourcePath: "report.md" })],
    );
    assert.ok(html.indexOf("turn-files") < html.indexOf("turn-artifacts"), "fallback files still precede declared artifacts on a stopped run");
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
