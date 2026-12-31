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
// Classic JSX runtime under tsx, so React has to be in scope here.
import React from "react";

import { TEXT, setLanguage } from "../src/text.js";
import { ResearchPackage, copyStatusLine, taskErrorMessage } from "../src/views/ResearchPackage.js";
import { act, create } from "./support/dom-renderer.js";

const t = TEXT.researchPackage;

// The renderer only silences its act() warning when the environment says so.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface PreviewBody {
  estimatedBytes: number;
  archiveBytes?: number;
  maxBytes?: number;
  downloadBytes?: number;
  files: Array<{ path: string; selected?: boolean; size: number }>;
  omissions: string[];
  revision: string;
}

/** The paired answer the export dialog asks for: both profile cards measured on
 *  one revision. The same body is used for every profile so a case pins what it
 *  means with one value. */
function paired(preview: PreviewBody) {
  return { revision: preview.revision, necessary: preview, complete: preview,
    completeWithTrajectory: preview, completeWithMemoryGraph: preview, completeWithTrajectoryAndMemoryGraph: preview };
}

/** A client that answers only the reads this dialog performs. */
function client(options: { detail?: unknown; inspection?: unknown; preview?: PreviewBody } = {}) {
  return {
    request: async (path: string) => {
      if (path.startsWith("/api/sessions/")) return options.detail ?? { id: "s1", messages: [], title: "Session" };
      if (path.includes("/inspect")) {
        return options.inspection ?? { manifest: { omissions: [], source: { title: "pkg" } }, objectCount: 0, recordsBytes: 0 };
      }
      if (path.includes("/preview")) {
        const preview = options.preview ?? { estimatedBytes: 100 * 1024, files: [], omissions: [], revision: "r1" };
        return path.includes("defaults=1") ? paired(preview) : preview;
      }
      return {};
    },
  } as never;
}

/** The dialog installs a focus trap, which reaches for the DOM; there is no DOM
 *  here (tests/TEST-PLAN.md), so the few calls it makes are answered minimally. */
function stubDocument(): () => void {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = {
    activeElement: null,
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
    removeEventListener: () => undefined,
  };
  return () => { globals.document = previous; };
}

const props = { onOpen: () => undefined, onRefresh: async () => undefined, projects: [] };

/** Mount, run the first round of effects, and always unmount afterwards: the
 *  component arms a repeating poll timer, so a test that throws before
 *  unmounting would keep the whole file alive. */
async function withView(
  context: { mock: { timers: { enable(options: { apis: string[] }): void; reset(): void } } },
  element: React.ReactElement,
  body: (view: ReturnType<typeof create>) => void | Promise<void>,
  prepareDocument?: () => () => void,
): Promise<void> {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const restoreDocument = prepareDocument ? prepareDocument() : stubDocument();
  let view!: ReturnType<typeof create>;
  act(() => { view = create(element); });
  try {
    await act(async () => { await Promise.resolve(); });
    await body(view);
  } finally {
    act(() => { view.unmount(); });
    restoreDocument();
    context.mock.timers.reset();
  }
}

const rendered = (view: ReturnType<typeof create>) => JSON.stringify(view.toJSON());

test("the branch dialog shows the hint and never quotes the reply it branches from", async (context) => {
  const reply = "REPLY-EXCERPT-THAT-MUST-NOT-SHOW";
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({ detail: { id: "s1", messages: [{ content: reply, id: "m1", role: "assistant" }], title: "Session" } }),
    request: { kind: "branch", messageId: "m1", projectId: "p1", sessionId: "s1" },
  }), (view) => {
    const markup = rendered(view);
    assert.ok(markup.includes(t.branchHint), "the hint stays");
    assert.equal(markup.includes(reply), false, "no excerpt of the source reply");
    assert.equal(markup.includes("blockquote"), false, "the quote block is gone");
  });
});

test("ticking a workspace file keeps the list and only marks the size as recalculating", async (context) => {
  const preview: PreviewBody = {
    estimatedBytes: 100 * 1024,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: ["INTERNAL-PACKAGING-TEXT"],
    revision: "r1",
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({ preview }),
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    const listsBothFiles = () => {
      const markup = rendered(view);
      return markup.includes("a.csv") && markup.includes("b.csv");
    };
    assert.equal(listsBothFiles(), true, "both files are listed before the click");

    // Skip the select-all box: this case is about ticking one workspace file.
    const grid = view.root.findAllByProps({ className: "research-file-grid" })[0]!;
    const box = grid.findAllByProps({ type: "checkbox" })[0]!;
    // A synchronous act stops after the state update: this is the moment the user
    // sees, while the new estimate is still in flight.
    act(() => {
      (box.props.onChange as (event: unknown) => void)({ target: { checked: false } });
    });
    const markup = rendered(view);
    assert.equal(listsBothFiles(), true, "the file list survives the selection change");
    assert.ok(markup.includes("100.0 KB"), "the last known estimate stays visible on the scope card");
    assert.ok(markup.includes(t.recalculating), "the size line says it is recalculating");
    assert.equal(markup.includes(t.calculating), false, "the dialog is not replaced by the calculating state");
    // A // line inside the fragment's children is text, not a comment: it renders
    // into the session view where the removed entry point used to be, so the render
    // must not contain it (#1057).
    assert.equal(markup.includes("A ready copy is reached through"), false,
      "no explanation comment leaks into the rendered view");
    await act(async () => { await Promise.resolve(); });
    const settled = rendered(view);
    assert.equal(settled.includes(t.recalculating), false, "the estimate settles and the recalculating marker goes");
    assert.ok(settled.includes("100.0 KB"), "the settled size is still shown");
  });
});

test("omissions are one plain sentence with a count, never the packaging list", async (context) => {
  const preview: PreviewBody = {
    estimatedBytes: 100 * 1024,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: ["INTERNAL-PACKAGING-TEXT"],
    revision: "r1",
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({ preview }),
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    // Skip the select-all box: this case is about ticking one workspace file.
    const grid = view.root.findAllByProps({ className: "research-file-grid" })[0]!;
    const box = grid.findAllByProps({ type: "checkbox" })[0]!;
    await act(async () => {
      (box.props.onChange as (event: unknown) => void)({ target: { checked: false } });
    });
    const markup = rendered(view);
    assert.ok(markup.includes(t.omissionsSummary(1)), "one sentence naming how many files are left out");
    assert.equal(markup.includes("INTERNAL-PACKAGING-TEXT"), false, "no internal packaging text in the default view");
  });
});

test("the import review shows the source, the object count and the record bytes", async (context) => {
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: { manifest: { omissions: ["IMPORT-OMISSION-TEXT"], source: { title: "pkg" } }, objectCount: 3, packageChecksum: "c1", recordsBytes: 2048 },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "pkg.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const markup = rendered(view);
    assert.ok(markup.includes("pkg.sdresearch"), "the file name stays");
    assert.ok(markup.includes("3"), "the object count stays");
    // #1024 AC5: the dialog used to print `(size / 1024).toFixed(1) KiB` for a
    // four-byte file, and the manifest's omissions never reached the screen.
    assert.ok(markup.includes("4 B"), "the chosen file's size is formatted by magnitude, not as KiB");
    assert.ok(markup.includes(t.recordsBytes), "the record byte count is labelled");
    assert.ok(markup.includes("2.0 KB"), "2048 records bytes read as 2.0 KB");
    assert.ok(markup.includes("pkg"), "the package's source title is shown");
    // #1024 (reopened): the compact preview carries the package's own omissions
    // under the meta line. One entry counts as one, and the rows sit behind a
    // collapsed disclosure: the count is what a reader needs at a glance.
    const disclosure = view.root.findAll((node) => node.type === "details"
      && String(node.props.className ?? "").includes("research-import-omissions"))[0]!;
    assert.ok(disclosure, "the rows live in a disclosure");
    assert.equal(disclosure.props.open, undefined, "the rows start collapsed");
    assert.equal(disclosure.findAll((node) => node.type === "summary").length, 1, "the count is the disclosure's summary");
    assert.ok(markup.includes(t.importOmissions(1)), "the omissions line counts the manifest's own entries");
    assert.ok(markup.includes("IMPORT-OMISSION-TEXT"), "an entry this build does not know is shown as written");
  });
});

test("every manifest entry is listed, each in readable form, and the count is the full array", async (context) => {
  // #1024 review F1: the count must be the manifest's own length and no entry may
  // be dropped. Reference-shaped rows are rendered as `工作区文件 · path · 读不出`
  // instead of a raw token, but they still count and still appear.
  const memory = "科学记忆以摘要形式保留；完整科学记忆节点和关系未包含在本包中。";
  const scoped = "导出范围省略工作区文件：3。";
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: {
        manifest: {
          omissions: [
            memory,
            "workspace:s1:results/trial-3.csv:unreadable",
            "cas:abc123:unavailable source object",
            scoped,
            "artifact:artifact-7:source session is unavailable",
          ],
          source: { title: "pkg" },
        },
        objectCount: 2,
        packageChecksum: "c3",
        recordsBytes: 10,
      },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "mixed.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const markup = rendered(view);
    assert.ok(markup.includes(t.importOmissions(5)), "the count is the whole manifest array, not a filtered subset");
    // Owner decision: text that came in the package is shown as the package wrote it.
    assert.ok(markup.includes(memory), "a sentence the package wrote is shown verbatim");
    assert.ok(markup.includes(scoped), "including the scope sentence, with its own count");
    const rows = view.root.findAllByProps({ className: "research-import-omissions-list" })[0]!.findAll((node) => node.type === "li");
    assert.equal(rows.length, 5, "one row per manifest entry");
    const labels = rows.map((row) => String(row.props.children));
    assert.ok(labels.some((label) => label.includes(t.omissionText.family.workspace) && label.includes("results/trial-3.csv")
      && label.includes("unreadable")), `the workspace row names its file, and keeps the package's reason: ${JSON.stringify(labels)}`);
    assert.ok(labels.some((label) => label.includes(t.omissionText.family.cas) && label.includes("abc123")), "the CAS row keeps its id");
    assert.ok(labels.some((label) => label.includes(t.omissionText.family.artifact)), "the artifact row is listed too");
    for (const raw of ["workspace:s1:", "cas:abc123", "artifact:artifact-7"]) {
      assert.equal(markup.includes(raw), false, `no raw token leaks into the dialog: ${raw}`);
    }
    // A reference row explains itself on hover; a sentence does not need to.
    const workspaceRow = rows[labels.findIndex((label) => label.includes("results/trial-3.csv"))]!;
    assert.equal(workspaceRow.props.title, t.omissionText.hint.workspace);
  });
});

test("a manifest made only of reference rows still reports a count", async (context) => {
  // The case the review called out: filtering every `<token>:<id>:` row would
  // print `Not included: 0 items` for a package that is missing a file, an
  // artifact and a package object — telling the reader it is complete.
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: {
        manifest: {
          omissions: [
            "workspace:s1:results/trial-3.csv:unreadable",
            "artifact:artifact-7:source session is unavailable",
            "cas:abc123:unavailable source object",
          ],
          source: { title: "pkg" },
        },
        objectCount: 1,
        packageChecksum: "c4",
        recordsBytes: 1,
      },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "refs.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const markup = rendered(view);
    assert.ok(markup.includes(t.importOmissions(3)), "three reference rows are still three omissions");
    assert.equal(markup.includes(t.importOmissions(0)), false, "the card must not claim the package is complete");
    const rows = view.root.findAllByProps({ className: "research-import-omissions-list" })[0]!.findAll((node) => node.type === "li");
    assert.equal(rows.length, 3, "all three rows are rendered");
  });
});

test("a non-string omission is shown, counted, and does not break the dialog", async (context) => {
  // `manifest.omissions` is only checked with `Array.isArray` when the package is
  // parsed, so a crafted package can carry objects or numbers here. The card must
  // render, count them, and show what it received.
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: {
        manifest: { omissions: [{ x: 1 }, 123, JSON.parse('{"toString":null}')], source: { title: "pkg" } },
        objectCount: 0,
        packageChecksum: "c5",
        recordsBytes: 0,
      },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "odd.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const markup = rendered(view);
    assert.ok(markup.includes(t.importOmissions(3)), "the count includes the non-string entries");
    const rows = view.root.findAllByProps({ className: "research-import-omissions-list" })[0]!.findAll((node) => node.type === "li");
    assert.equal(rows.length, 3, "every entry is rendered instead of throwing");
    assert.ok(String(rows[0]!.props.children).includes('{"x":1}'), "an object entry is shown as its JSON");
    assert.ok(String(rows[1]!.props.children).includes("123"), "a number entry is shown as text");
    assert.equal(rows[0]!.props.title, t.omissionText.hint.unparsed, "it is marked as unparsed on hover");
    // `{"toString": null}` has no usable `String()`: building the row key from the
    // entry threw `TypeError: Cannot convert object to primitive value` and the
    // dialog never rendered, so this case pins the guarded path.
    assert.equal(String(rows[2]!.props.children).includes("not readable text")
      || String(rows[2]!.props.children).includes("不是可读文本"), true,
      `the crafted object still renders as text: ${String(rows[2]!.props.children)}`);
  });
});

test("a reference row keeps its file and its whole reason when the reason has colons", async (context) => {
  // The writers put `error.message` in the last field, and a filesystem error is
  // `ENOENT: no such file or directory, open '…'`. Splitting on every colon kept
  // `ENOENT` as the reason and dropped the path, so the dialog named neither the
  // file nor what happened to it (#1024 review of 0acbc7a).
  const enoent = "workspace:s1:results/trial-3.csv:ENOENT: no such file or directory, open '/data/trial-3.csv'";
  const artifactError = "artifact:artifact-7:Error: read failed";
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: {
        manifest: { omissions: [enoent, artifactError], source: { title: "pkg" } },
        objectCount: 1,
        packageChecksum: "c6",
        recordsBytes: 1,
      },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "colons.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const rows = view.root.findAllByProps({ className: "research-import-omissions-list" })[0]!.findAll((node) => node.type === "li");
    assert.equal(rendered(view).includes(t.importOmissions(2)), true, "the count still covers both entries");
    assert.equal(rows.length, 2, "both entries are rows");
    const workspace = String(rows[0]!.props.children);
    assert.ok(workspace.includes(t.omissionText.family.workspace), `the workspace row names its family: ${workspace}`);
    assert.ok(workspace.includes("results/trial-3.csv"), `the workspace row keeps the path: ${workspace}`);
    assert.ok(workspace.includes("ENOENT: no such file or directory"), `the workspace row keeps the whole reason: ${workspace}`);
    const artifact = String(rows[1]!.props.children);
    assert.ok(artifact.includes(t.omissionText.family.artifact), `the artifact row names its family: ${artifact}`);
    assert.ok(artifact.includes("artifact-7"), `the artifact row keeps its id: ${artifact}`);
    assert.ok(artifact.includes("Error: read failed"), `the artifact row keeps the whole reason: ${artifact}`);
  });
});

test("evolve rows keep the run, the candidate hash and the message", async (context) => {
  // A candidate hash is `sha256:<64 hex>` (evolution/candidates.ts), so a real row
  // carries four fields after the token. Reading `fields[0]:fields[1]` as the hash
  // produced `run-1:sha256` and pushed the digest into the reason, where the
  // `missing` mapping then hid it. The three-part short-hash shape and the
  // message-only shape have to keep working too.
  const digest = "a".repeat(64);
  const withCandidate = `evolve:run-1:sha256:${digest}:missing candidate source object`;
  const withShortHash = "evolve:run-9:abc123:missing candidate source object";
  const messageOnly = "evolve:package carries an evolve record that is not a run list";
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: {
        manifest: { omissions: [withCandidate, withShortHash, messageOnly], source: { title: "pkg" } },
        objectCount: 1,
        packageChecksum: "c7",
        recordsBytes: 1,
      },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "evolve.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const rows = view.root.findAllByProps({ className: "research-import-omissions-list" })[0]!.findAll((node) => node.type === "li");
    assert.equal(rows.length, 3, "all three evolve entries are rows");

    const candidate = String(rows[0]!.props.children);
    assert.ok(candidate.includes("run-1"), `the row keeps the run: ${candidate}`);
    assert.ok(candidate.includes(digest), `the row keeps the whole digest: ${candidate}`);
    assert.ok(candidate.includes("sha256"), `the digest stays marked as sha256: ${candidate}`);
    assert.ok(candidate.includes("missing candidate source object"), `the row keeps its reason: ${candidate}`);

    const short = String(rows[1]!.props.children);
    assert.ok(short.includes("run-9") && short.includes("abc123"),
      `the three-part shape keeps the run and the short hash: ${short}`);
    assert.ok(short.includes("missing candidate source object"), `and its reason: ${short}`);

    const message = String(rows[2]!.props.children);
    assert.ok(message.includes(t.omissionText.family.evolve), `the message row names its family: ${message}`);
    assert.ok(message.includes("package carries an evolve record"),
      `a message-only row keeps the package's own text: ${message}`);
  });
});
test("package-written reasons stay in the package's language, not the dialog's", async (context) => {
  // Owner decision (2026-11-21): text that came in the package is shown as the
  // package wrote it; only the dialog's own words follow the interface language.
  // So these three sentences stay English in the zh dialog, on purpose.
  const evidence = "artifact:artifact-7:validation evidence version 4 is unavailable";
  const inputVersion = "artifact:artifact-9:input version rev-abc is unavailable";
  const truncated = "trajectory:sess-1:5 more entries could not be read; the entries listed above are only the first few.";
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: {
        manifest: { omissions: [evidence, inputVersion, truncated], source: { title: "pkg" } },
        objectCount: 1,
        packageChecksum: "c8",
        recordsBytes: 1,
      },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "reasons.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const rows = view.root.findAllByProps({ className: "research-import-omissions-list" })[0]!.findAll((node) => node.type === "li");
    assert.equal(rows.length, 3, "all three entries are rows");

    const evidenceRow = String(rows[0]!.props.children);
    assert.ok(evidenceRow.includes(t.omissionText.family.artifact), `the family name is the dialog's: ${evidenceRow}`);
    assert.ok(evidenceRow.includes("artifact-7"), `the package's id is kept: ${evidenceRow}`);
    assert.ok(evidenceRow.includes("validation evidence version 4 is unavailable"),
      `the package's reason is kept verbatim: ${evidenceRow}`);

    const inputRow = String(rows[1]!.props.children);
    assert.ok(inputRow.includes("input version rev-abc is unavailable"),
      `this reason is kept verbatim too: ${inputRow}`);

    const truncatedRow = String(rows[2]!.props.children);
    assert.ok(truncatedRow.includes("5 more entries could not be read"),
      `the truncated-trajectory reason is kept verbatim: ${truncatedRow}`);

    assert.equal(rendered(view).includes("校验证据版本"), false,
      "no dialog-side translation of package text");
  });
});
test("a nested entry that defeats both conversions still renders", async (context) => {
  // `JSON.stringify` raises RangeError on a deeply nested object, and `String()`
  // raises TypeError when `toString` is not callable, so a crafted entry can
  // defeat both. The dialog must fall back to its own placeholder (#1024 review
  // of e29bd64).
  const deep: Record<string, unknown> = { toString: null };
  let nested: unknown[] = [];
  deep.x = nested;
  for (let level = 0; level < 5000; level += 1) {
    const next: unknown[] = [];
    nested.push(next);
    nested = next;
  }
  let stringifyThrew = false;
  try {
    JSON.stringify(deep);
  } catch {
    stringifyThrew = true;
  }
  assert.equal(stringifyThrew, true, "this fixture must defeat JSON.stringify");
  let stringThrew = false;
  try {
    String(deep);
  } catch {
    stringThrew = true;
  }
  assert.equal(stringThrew, true, "and it must defeat String() too");

  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: {
        manifest: { omissions: [deep], source: { title: "pkg" } },
        objectCount: 0,
        packageChecksum: "c9",
        recordsBytes: 0,
      },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "deep.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const markup = rendered(view);
    assert.ok(markup.includes(t.importOmissions(1)), "the entry is still counted");
    const rows = view.root.findAllByProps({ className: "research-import-omissions-list" })[0]!.findAll((node) => node.type === "li");
    assert.equal(rows.length, 1, "the dialog renders instead of throwing");
    assert.ok(String(rows[0]!.props.children).includes(t.omissionText.unrepresentable),
      `the row carries the dialog's placeholder: ${String(rows[0]!.props.children)}`);
  });
});

test("an unknown family token prints as written, inherited keys included", async (context) => {
  // `FAMILY` used to be a plain object, so `FAMILY["constructor"]` returned the
  // inherited constructor and `constructor:abc:def` rendered as an invented
  // reference (`abc · def`) instead of the raw line (#1024 review of 2cb2f66).
  const unknown = "constructor:abc:def";
  const alsoUnknown = "toString:x";
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: {
        manifest: { omissions: [unknown, alsoUnknown], source: { title: "pkg" } },
        objectCount: 0,
        packageChecksum: "c10",
        recordsBytes: 0,
      },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "unknown.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const rows = view.root.findAllByProps({ className: "research-import-omissions-list" })[0]!.findAll((node) => node.type === "li");
    assert.equal(rows.length, 2, "both entries are rows");
    assert.equal(String(rows[0]!.props.children), unknown, "the constructor token is shown as written");
    assert.equal(String(rows[1]!.props.children), alsoUnknown, "and so is the toString token");
    for (const label of Object.values(t.omissionText.family)) {
      assert.equal(String(rows[0]!.props.children).includes(label), false,
        `no family label is invented for an unknown token: ${label}`);
    }
  });
});

test("a package whose manifest omits nothing says so and renders no list", async (context) => {
  // The zero case is the other half of #1024: the line still states the count,
  // and no list element is invented for an empty array.
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: client({
      inspection: { manifest: { omissions: [], source: { title: "pkg" } }, objectCount: 0, packageChecksum: "c2", recordsBytes: 0 },
    }),
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    const input = view.root.findAllByProps({ type: "file" })[0]!;
    const chosen = new File([new Uint8Array([1, 2, 3, 4])], "empty.sdresearch");
    await act(async () => {
      (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
      await Promise.resolve();
    });
    const markup = rendered(view);
    assert.ok(markup.includes(t.importOmissions(0)), "the line states that nothing was left out");
    assert.equal(view.root.findAllByProps({ className: "research-import-omissions-list" }).length, 0,
      "no list is drawn for an empty manifest array");
    // Nothing to expand, so the line is not a disclosure at all.
    assert.equal(view.root.findAll((node) => node.type === "details").length, 0,
      "an empty omissions array draws no collapsible block");
  });
});

test("a ready copy renders no text and no open affordance", () => {
  // 继续聊天 navigates to the copy by itself; the permanent second entry point is
  // what #1057 removes, so the rule is asserted directly.
  assert.equal(copyStatusLine({ state: "ready" } as never, t), undefined);
  assert.equal(copyStatusLine({ state: "copying" } as never, t), t.copying);
  assert.equal(copyStatusLine({ error: "boom", state: "failed" } as never, t), "boom");
  assert.equal(copyStatusLine(undefined, t), undefined);
  assert.equal("ready" in t, false, "the ready string is gone from both locales");
  assert.equal("open" in t, false, "the open label is gone from both locales");

});

test("the complete export shows and asks for the memory graph switch", async (context) => {
  // The switch used to be pure component state: the preview never saw it, so the
  // estimate and the cap described a package without the memory graph (#1235
  // review 2). The paired answer now carries that profile (#1629), so the default
  // selection reads it without a second request; a custom selection still sends
  // the switch to its own preview.
  const calls: string[] = [];
  const body = (bytes: number): PreviewBody => ({ estimatedBytes: bytes, downloadBytes: bytes,
    files: [{ path: "a.csv", selected: true, size: 10 }], omissions: [], revision: "r1" });
  const tracking = {
    request: async (target: string) => {
      calls.push(target);
      if (target.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      if (target.includes("/preview")) {
        if (target.includes("defaults=1")) return { revision: "r1", necessary: body(100 * 1024),
          complete: body(100 * 1024), completeWithTrajectory: body(600 * 1024),
          completeWithMemoryGraph: body(200 * 1024), completeWithTrajectoryAndMemoryGraph: body(700 * 1024) };
        return body(300 * 1024);
      }
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props, client: tracking,
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    // The unselected card is the complete profile.
    const cards = view.root.findAllByProps({ "aria-pressed": false });
    assert.ok(cards.length > 0, "the complete card is rendered");
    await act(async () => { (cards[0]!.props.onClick as () => void)(); await Promise.resolve(); });

    // The payload switch lives in its own block; picking it from there keeps the
    // select-all and file checkboxes below out of this case.
    const options = view.root.findAllByProps({ className: "research-package-options" })[0]!;
    const switches = options.findAllByProps({ type: "checkbox" });
    assert.equal(switches.length, 1, "the complete profile offers the memory-graph switch");
    await act(async () => {
      (switches[0]!.props.onChange as (event: unknown) => void)({ target: { checked: true } });
      await Promise.resolve();
    });
    const pairRequests = () => calls.filter((path) => path.includes("defaults=1")).length;
    assert.equal(pairRequests(), 1, "the graph variant comes from the paired answer");
    assert.ok(rendered(view).includes("200.0 KB"), "the line shows the paired graph profile");

    // A custom selection is the case that must tell the server about the switch.
    await untickFirstFile(view);
    const previewQueries = calls.filter((path) => path.includes("/preview"));
    assert.ok(previewQueries.some((query) => /includeFullMemoryGraph=1/.test(query)),
      `a custom preview must be asked for the memory graph: ${JSON.stringify(previewQueries.slice(-2))}`);
  });
});


test("unticking a workspace file moves the selection's own size line", async (context) => {
  // The card shows the whole profile, the line under it shows the selection; the
  // review asked for a case that can tell them apart (#1235 review 2, F8).
  const previewFor = (paths: string[]): PreviewBody => ({
    estimatedBytes: paths.length === 0 ? 300 * 1024 : 100 * 1024,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: [],
    revision: "r1",
  });
  const inner = client();
  const perSelection = {
    ...inner,
    request: async (target: string, init?: unknown) => {
      if (target.includes("/preview")) {
        const query = new URLSearchParams(target.slice(target.indexOf("?") + 1));
        const body = previewFor(query.getAll("filePath"));
        return target.includes("defaults=1") ? paired(body) : body;
      }
      return (inner.request as (path: string, init?: unknown) => Promise<unknown>)(target, init);
    },
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: perSelection as never,
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    const before = rendered(view);
    assert.ok(before.includes(t.estimateUncompressed), "the number is labelled as an uncompressed estimate");
    assert.ok(before.includes("300.0 KB"), "the whole-selection estimate is shown");

    const grid = view.root.findAllByProps({ className: "research-file-grid" })[0]!;
    const box = grid.findAllByProps({ type: "checkbox" })[0]!;
    await act(async () => {
      (box.props.onChange as (event: unknown) => void)({ target: { checked: false } });
      await Promise.resolve();
    });
    const settled = rendered(view);
    assert.ok(settled.includes("100.0 KB"), "the line follows the new selection, not the profile card");
    assert.ok(settled.includes(t.estimateUncompressed), "the label keeps its qualifier");
  });
});

test("the export estimate is the gzip download, with the uncompressed size and limit beside it (#1347)", async (context) => {
  // Issue #1347: an 824,320 B tar (~805 KB) is downloaded as a 189,132 B gzip file.
  // The dialog printed the tar as 预计大小, about four times what the user saved.
  const preview: PreviewBody = {
    estimatedBytes: 824_320, archiveBytes: 824_320, maxBytes: 5 * 1024 * 1024 * 1024,
    downloadBytes: 206_080,
    files: [{ path: "a.csv", selected: true, size: 10 }], omissions: [], revision: "r1",
  };
  const dialogClient = client({ preview });
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: dialogClient,
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    const markup = rendered(view);
    // The card's 预计大小 is the size of the file that is downloaded.
    assert.match(markup, /"research-package-size"[\s\S]{0,200}201\.3 KB/,
      "the profile card shows the compressed download size");
    assert.equal(/"research-package-size"[\s\S]{0,200}805\.0 KB/.test(markup), false,
      "the card no longer shows the uncompressed tar as the estimate");
    // Both numbers appear together on the selection line, each with its own label.
    assert.match(markup, /预计下载[\s\S]{0,80}201\.3 KB[\s\S]{0,80}未压缩估算[\s\S]{0,80}805\.0 KB/);
    // The dialog states that the downloaded file is compressed, as the web one does.
    assert.ok(markup.includes(t.downloadNote), markup);
    // The cap keeps measuring the uncompressed archive.
    assert.ok(markup.includes("未压缩上限：5.0 GB"), markup);
  });
});

test("the profile cards only show sizes measured on one revision (#1629)", async (context) => {
  // Issue #1629: the two cards loaded independently and rendered each answer the
  // moment it arrived, so a session that changed while the dialog was open could
  // show sizes from two different revisions — a pair that cannot be compared and
  // may even read 完整导出 < 必要导出. Both sizes come from one paired answer now;
  // they are only shown when every part of that answer shares one defined revision.
  const body = (bytes: number, revision: string): PreviewBody => ({
    estimatedBytes: bytes, downloadBytes: bytes,
    files: [{ path: "a.csv", selected: true, size: 10 }], omissions: [], revision,
  });
  const dialogClient = (pair: unknown, selected: PreviewBody) => ({
    request: async (path: string) => {
      if (path.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      if (path.includes("/preview")) return path.includes("defaults=1") ? pair : selected;
      return {};
    },
  } as never);
  /** Do the two profile cards quote a size (rather than the unavailable dash)? */
  const cardQuotes = (view: ReturnType<typeof create>, size: RegExp) =>
    new RegExp(`"research-package-size"[\\s\\S]{0,200}${size.source}`).test(rendered(view));
  const open = async (pair: unknown, selected: PreviewBody, body_: (view: ReturnType<typeof create>) => void) =>
    await withView(context, React.createElement(ResearchPackage, {
      ...props, client: dialogClient(pair, selected),
      request: { kind: "export", projectId: "p1", sessionId: "s1" },
    }), body_);

  // The complete card was measured on a newer revision than the necessary card.
  await open({ revision: "r1", necessary: body(111 * 1024, "r1"), complete: body(222 * 1024, "r2") },
    body(333 * 1024, "r1"), (view) => {
      assert.equal(view.root.findAllByProps({ className: "research-package-size" }).length, 2, "both cards are rendered");
      assert.equal(cardQuotes(view, /111\.0 KB|222\.0 KB/), false,
        "no card may quote a size from an unpaired revision");
      assert.match(rendered(view), /"research-package-size"[\s\S]{0,120}—/,
        "the cards read unavailable instead of incomparable sizes");
    });

  // A custom selection can be measured later than the pair (the evidence moved
  // while the user was ticking files); then the cards' sizes describe another
  // revision and stay hidden while the custom line shows its own answer.
  await open({ revision: "r1", necessary: body(111 * 1024, "r1"), complete: body(222 * 1024, "r1") },
    body(333 * 1024, "r2"), async (view) => {
      await untickFirstFile(view);
      assert.equal(cardQuotes(view, /111\.0 KB|222\.0 KB/), false, "a stale pair keeps its sizes hidden");
      assert.match(rendered(view), /"research-package-size"[\s\S]{0,120}—/, "the cards read unavailable");
      // The custom selection's own line still describes what it measured.
      assert.ok(rendered(view).includes("333.0 KB"), "the custom line keeps its size");
    });
});

test("a deleted scope from the paired preview reports it and stops calculating (#1629)", async (context) => {
  // The API ends a polled deleted scope as HTTP 200 `{state:"deleted"}`, not a 404
  // (#1072). The pair path used to store that object, so no profile existed, no
  // error was set, and the dialog stayed on 正在计算… forever with export disabled
  // and no retry. It must report the gone scope like the session read does.
  const deletedClient = {
    request: async (path: string) => {
      if (path.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      if (path.includes("defaults=1")) return { state: "deleted" };
      if (path.includes("/preview")) return { estimatedBytes: 1024, files: [], omissions: [], revision: "r1" };
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props, client: deletedClient,
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    const markup = rendered(view);
    assert.ok(markup.includes(t.sourceUnavailable), "the deleted scope is reported");
    assert.equal(markup.includes(t.calculating), false, "the dialog stops promising a size");
    assert.equal(markup.includes(t.retryPreview), false, "a deleted scope cannot be retried into existence");
    assert.equal(exportAction(view)!.props.disabled, true, "no export is authorized from a gone scope");
    assert.ok(/"research-package-selected-size"[\s\S]{0,120}—/.test(markup), "the size line reads unavailable");
  });
});

test("the default selection line uses the paired measurement, never a second one (#1629)", async (context) => {
  // Issue #1629 review F1: the cards came from the paired defaults answer, but the
  // selected-scope 预计下载 line still came from a standalone preview. One profile
  // then had two numbers, and selecting 完整导出 could show a line below 必要导出.
  // The line now reads the paired variant for the level/graph toggle; a custom file
  // selection is the only case that asks for its own preview.
  const calls: string[] = [];
  const body = (bytes: number): PreviewBody => ({ estimatedBytes: bytes, downloadBytes: bytes,
    files: [{ path: "a.csv", selected: true, size: 10 }], omissions: [], revision: "r1" });
  const pair = {
    revision: "r1",
    necessary: body(111 * 1024),
    complete: body(222 * 1024),
    completeWithTrajectory: body(666 * 1024),
    completeWithMemoryGraph: body(333 * 1024),
    completeWithTrajectoryAndMemoryGraph: body(777 * 1024),
  };
  const dialogClient = {
    request: async (path: string) => {
      if (path.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      if (path.includes("/preview")) {
        calls.push(path);
        return path.includes("defaults=1") ? pair : body(555 * 1024);
      }
      return {};
    },
  } as never;
  /** The markup of the 预计下载 line only, so a card value cannot satisfy it. */
  const line = (view: ReturnType<typeof create>) => {
    const markup = rendered(view);
    return markup.slice(markup.indexOf("research-package-selected-size"), markup.indexOf("research-package-selected-size") + 600);
  };
  const standalone = () => calls.filter((path) => !path.includes("defaults=1")).length;
  await withView(context, React.createElement(ResearchPackage, {
    ...props, client: dialogClient,
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    assert.match(line(view), /111\.0 KB/, "必要导出 reads the paired necessary profile");
    assert.equal(line(view).includes("555.0 KB"), false, "no standalone measurement for the default scope");
    assert.equal(standalone(), 0, "the default selection does not ask for a second preview");

    const completeCard = view.root.findAllByProps({ "aria-pressed": false })[0]!;
    await act(async () => { (completeCard.props.onClick as () => void)(); await Promise.resolve(); });
    assert.match(line(view), /222\.0 KB/, "完整导出 reads the paired complete profile, not a standalone one");
    assert.equal(line(view).includes("555.0 KB"), false);

    const options = view.root.findAllByProps({ className: "research-package-options" })[0]!;
    const graphSwitch = options.findAllByProps({ type: "checkbox" })[0]!;
    await act(async () => {
      (graphSwitch.props.onChange as (event: unknown) => void)({ target: { checked: true } });
      await Promise.resolve();
    });
    assert.match(line(view), /333\.0 KB/, "the graph toggle reads its paired variant");
    assert.equal(standalone(), 0, "the toggles still need no extra request");

    await untickFirstFile(view);
    assert.equal(standalone(), 1, "a custom file selection asks for its own preview");
    assert.match(line(view), /555\.0 KB/, "the custom selection's own measurement is shown");
  });
});

test("reopening the export dialog starts a fresh pending budget", async (context) => {
  // A stalled preview used to greet the reopened dialog as already exhausted
  // (#1235 review 2, F11).
  const pendingClient = {
    request: async (target: string) => {
      if (target.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      if (target.includes("/preview")) {
        const error = new Error("still computing") as Error & { code?: string };
        error.code = "EXPORT_PREVIEW_PENDING";
        throw error;
      }
      return {};
    },
  } as never;
  function Harness() {
    const [request, setRequest] = React.useState<unknown>({ kind: "export", projectId: "p1", sessionId: "s1" });
    return React.createElement(React.Fragment, null,
      React.createElement(ResearchPackage, { ...props, client: pendingClient, request: request as never }),
      React.createElement("button", {
        id: "reopen",
        onClick: () => setRequest({ kind: "export", projectId: "p1", sessionId: "s1" }),
        type: "button",
      }, "reopen"));
  }
  await withView(context, React.createElement(Harness), async (view) => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await act(async () => { context.mock.timers.tick(1_500); await Promise.resolve(); });
    }
    assert.ok(rendered(view).includes(t.pendingLong), "the first open runs out its budget");

    const reopen = view.root.findAllByProps({ id: "reopen" })[0]!;
    await act(async () => { (reopen.props.onClick as () => void)(); await Promise.resolve(); });
    assert.equal(rendered(view).includes(t.pendingLong), false, "the reopened dialog waits afresh");
  });
});

test("a localized poll answer reaches the alert instead of the details block", () => {
  // The poll settles a deleted task and the retry limit with these sentences; they
  // used to fall through to the generic failure and appear as technical detail
  // (#1235 review 2, F9).
  assert.equal(taskErrorMessage(t.exportMissing), t.exportMissing);
  assert.equal(taskErrorMessage(t.exportPollingFailed), t.exportPollingFailed);
  assert.equal(taskErrorMessage("Export task not found"), t.taskMissing);
  assert.equal(taskErrorMessage("socket hang up"), undefined,
    "an unrecognized server text stays in the details block");
});

test("both metadata refusals reach the alert as the localized sentence", () => {
  // Two server sentences carry this one condition, and the dialog must show
  // neither of them verbatim: the upload refusal from `inspect`/`import`, and the
  // export task's writer refusal (#1539).
  assert.equal(
    taskErrorMessage("This file is not a valid research package: one of its metadata entries is over the size limit."),
    t.packageMetadataTooLarge,
    "the import refusal is phrased by the dialog, not passed through");
  assert.equal(
    taskErrorMessage("A research package cannot carry records.json larger than 64 MiB (this selection would be 669 MiB), because the same build reads that entry whole when importing. Export again with the full trajectory turned off, or choose the necessary export level."),
    t.packageMetadataTooLarge,
    "the export task's refusal is phrased by the dialog too");
  assert.equal(taskErrorMessage("socket hang up"), undefined,
    "a text it cannot phrase still stays in the details block");
});

test("a new export request starts with the payload switches off", async (context) => {
  // The component stays mounted across opens (App renders it unconditionally), so a
  // switch ticked for one package used to come back ticked for the next (#1235
  // review 3). Only the profile card cleared it, and only when leaving 完整导出.
  function Harness() {
    const [request, setRequest] = React.useState<unknown>({ kind: "export", projectId: "p1", sessionId: "s1" });
    return React.createElement(React.Fragment, null,
      React.createElement(ResearchPackage, { ...props, client: client(), request: request as never }),
      React.createElement("button", {
        id: "reopen",
        onClick: () => setRequest({ kind: "export", projectId: "p1", sessionId: "s1" }),
        type: "button",
      }, "reopen"));
  }
  const options = (view: ReturnType<typeof create>) => view.root.findAllByProps({ className: "research-package-options" })[0];
  await withView(context, React.createElement(Harness), async (view) => {
    // Open the complete profile, then tick the payload switch.
    await act(async () => { (view.root.findAllByProps({ "aria-pressed": false })[0]!.props.onClick as () => void)(); await Promise.resolve(); });
    const ticked = options(view)!.findAllByProps({ type: "checkbox" })[0]!;
    await act(async () => {
      (ticked.props.onChange as (event: unknown) => void)({ target: { checked: true } });
      await Promise.resolve();
    });
    assert.equal(options(view)!.findAllByProps({ type: "checkbox" })[0]!.props.checked, true, "the memory-graph switch is on before reopening");

    const reopen = view.root.findAllByProps({ id: "reopen" })[0]!;
    await act(async () => { (reopen.props.onClick as () => void)(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(options(view), undefined, "the reopened dialog starts on 必要导出, where the switches are hidden");

    await act(async () => { (view.root.findAllByProps({ "aria-pressed": false })[0]!.props.onClick as () => void)(); await Promise.resolve(); });
    assert.equal(options(view)!.findAllByProps({ type: "checkbox" })[0]!.props.checked, false,
      "choosing complete again shows the memory-graph switch off");
  });
});

/** An `EXPORT_PREVIEW_PENDING` refusal, shaped like the API client's error. */
function pendingPreview(): Error & { code: string } {
  const error = new Error("still computing") as Error & { code?: string };
  error.code = "EXPORT_PREVIEW_PENDING";
  return error as Error & { code: string };
}

/** True for the preview query the dialog sends after the file set changes. */
function asksForCustomFiles(path: string): boolean {
  return path.includes("/preview") && new URLSearchParams(path.slice(path.indexOf("?") + 1)).has("customFiles");
}

/** The footer's single primary action (Start export while the export dialog is open). */
function exportAction(view: ReturnType<typeof create>) {
  return view.root.findAllByType("button").find((button) => button.props.className === "primary-button");
}

/** The dialog's button carrying the given label. */
function buttonWithText(view: ReturnType<typeof create>, text: string) {
  return view.root.findAllByType("button").find((button) => button.props.children === text);
}

/** Untick the first workspace file in the previewed list. */
async function untickFirstFile(view: ReturnType<typeof create>) {
  const grid = view.root.findAllByProps({ className: "research-file-grid" })[0]!;
  const box = grid.findAllByProps({ type: "checkbox" })[0]!;
  await act(async () => {
    (box.props.onChange as (event: unknown) => void)({ target: { checked: false } });
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Switch Select all off, which sends an explicit empty file list. */
async function clearSelection(view: ReturnType<typeof create>) {
  const selectAll = view.root.findAllByProps({ className: "research-select-all" })[0]!;
  const all = selectAll.findAllByProps({ type: "checkbox" })[0]!;
  await act(async () => {
    (all.props.onChange as (event: unknown) => void)({ target: { checked: false } });
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Advance the preview's 1.5 s retry timer and let each answer settle. */
async function tickPreviewRetries(context: { mock: { timers: { tick(ms: number): void } } }, times: number) {
  for (let attempt = 0; attempt < times; attempt += 1) {
    await act(async () => { context.mock.timers.tick(1_500); await Promise.resolve(); });
  }
}

/** Press 仍要导出 and let the acknowledged state render. */
async function acknowledgeOverCap(view: ReturnType<typeof create>) {
  await act(async () => { (buttonWithText(view, t.exportAnyway)!.props.onClick as () => void)(); await Promise.resolve(); });
}

/** Press Start export and let the request settle. */
async function pressStartExport(view: ReturnType<typeof create>) {
  await act(async () => { (exportAction(view)!.props.onClick as () => void)(); await Promise.resolve(); await Promise.resolve(); });
}

/** A client for the export dialog whose previews behave as the case needs: the
 *  named preview body, an optional custom-file preview refusal and an optional
 *  over-cap answer, while recording the export request bodies. */
function exportClient(options: {
  bodies: Array<Record<string, unknown>>;
  preview: PreviewBody;
  customPreview?: () => Error;
  overCap?: { archiveBytes: number; maxBytes: number };
}) {
  const inner = client({ preview: options.preview });
  return {
    ...inner,
    request: async (path: string, init?: { body?: unknown }) => {
      if (options.customPreview && asksForCustomFiles(path)) throw options.customPreview();
      if (options.overCap && path.includes("/preview")) {
        const body = { ...options.preview, ...options.overCap };
        return path.includes("defaults=1") ? paired(body) : body;
      }
      if (path.endsWith("/exports")) {
        options.bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return { filename: "pkg.sdresearch", id: "task-1", status: "failed", error: "boom" };
      }
      return (inner.request as (path: string, init?: unknown) => Promise<unknown>)(path, init);
    },
  } as never;
}

test("a recalculation out of pending answers does not re-enable Start export", async (context) => {
  // #1440 F1: the old estimate may stay on screen (#1057), but the previous
  // preview's revision must not authorize a selection it never described.
  const bodies: Array<Record<string, unknown>> = [];
  const preview: PreviewBody = {
    estimatedBytes: 100 * 1024,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: [],
    revision: "r1",
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: exportClient({ bodies, customPreview: pendingPreview, preview }),
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    assert.equal(exportAction(view)!.props.disabled, false, "the first preview authorizes its own selection");

    await untickFirstFile(view);
    await tickPreviewRetries(context, 6);
    const markup = rendered(view);
    assert.ok(markup.includes(t.pendingLong), "the dialog says the recalculation is taking unusually long");
    assert.ok(markup.includes("100.0 KB"), "the last known estimate is still visible");
    assert.equal(exportAction(view)!.props.disabled, true,
      "a selection whose preview never succeeded must not become export-ready");
    assert.equal(bodies.length, 0, "no export request is built from the stale preview");
  });
});

test("a failed recalculation does not re-enable Start export", async (context) => {
  // The same hole as above on the non-pending branch: a 500 left `estimating`
  // false while the previous preview still carried a revision (#1440 F1).
  const bodies: Array<Record<string, unknown>> = [];
  const preview: PreviewBody = {
    estimatedBytes: 100 * 1024,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: [],
    revision: "r1",
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: exportClient({
      bodies,
      customPreview: () => Object.assign(new Error("preview failed"), { status: 500 }),
      preview,
    }),
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    assert.equal(exportAction(view)!.props.disabled, false, "the first preview authorizes its own selection");

    await untickFirstFile(view);
    assert.ok(rendered(view).includes("preview failed"), "the refusal is reported");
    assert.equal(exportAction(view)!.props.disabled, true,
      "the failed recalculation does not authorize the previous preview's revision");
    assert.equal(bodies.length, 0, "no export request is sent from the stale preview");
  });
});

test("profile card previews stop at the pending budget and a manual retry restarts them", async (context) => {
  // #1440 F2: the two profile cards used to retry forever, outliving the
  // selected preview's six-answer budget.
  const previews: string[] = [];
  const allPending = {
    request: async (path: string) => {
      if (path.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      if (path.includes("/preview")) { previews.push(path); throw pendingPreview(); }
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: allPending,
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    const pairRequests = () => previews.filter((path) => path.includes("defaults=1")).length;
    await tickPreviewRetries(context, 6);
    assert.equal(pairRequests(), 6, "the card pair spends exactly its pending budget");
    const settled = previews.length;
    assert.ok(rendered(view).includes(t.pendingLong), "the stalled sentence is shown");
    await tickPreviewRetries(context, 4);
    assert.equal(previews.length, settled, "no further preview requests once the budget is spent");

    const retry = buttonWithText(view, t.retryPreview);
    assert.ok(retry, "the stalled state offers the manual retry");
    await act(async () => { (retry.props.onClick as () => void)(); await Promise.resolve(); });
    assert.equal(pairRequests(), 7, "the manual retry asks the card pair once more");
    assert.equal(previews.length, settled + 1,
      "the retry restarts the pair; the default selection has no second request");
  });
});

test("both revision-change failures reach the alert and the failed row", async (context) => {
  // #1440 F3: both server sentences are the client's own actionable copy, not
  // an unrecognized text behind 技术细节 under a generic 操作失败.
  const serverSentences = [
    "会话内容已更新，请使用最新大小预览重新导出。",
    "导出期间会话内容发生变化，请基于最新内容重新导出。",
  ];
  for (const sentence of serverSentences) {
    const preview: PreviewBody = { estimatedBytes: 100 * 1024, files: [], omissions: [], revision: "r1" };
    const inner = client({ preview });
    const revisionClient = {
      ...inner,
      request: async (path: string, init?: { body?: unknown }) => {
        if (path.endsWith("/exports")) return { filename: "pkg.sdresearch", id: "task-1", status: "queued" };
        if (path.includes("/exports/")) return { filename: "pkg.sdresearch", id: "task-1", status: "failed", error: sentence };
        return (inner.request as (path: string, init?: unknown) => Promise<unknown>)(path, init);
      },
    };
    function Harness() {
      const [request, setRequest] = React.useState<unknown>({ kind: "export", projectId: "p1", sessionId: "s1" });
      return React.createElement(React.Fragment, null,
        React.createElement(ResearchPackage, { ...props, client: revisionClient as never, request: request as never }),
        React.createElement("button", {
          id: "reopen",
          onClick: () => setRequest({ kind: "export", projectId: "p1", sessionId: "s1" }),
          type: "button",
        }, "reopen"));
    }
    await withView(context, React.createElement(Harness), async (view) => {
      assert.equal(exportAction(view)!.props.disabled, false, "the successful preview authorizes the export");
      await act(async () => { (exportAction(view)!.props.onClick as () => void)(); await Promise.resolve(); });
      // The dialog closes and the poll settles the queued task as failed.
      await act(async () => {
        context.mock.timers.tick(1_000);
        for (let flush = 0; flush < 6; flush += 1) await Promise.resolve();
      });
      const toast = rendered(view);
      assert.ok(toast.includes(t.taskRevisionChanged), `the alert carries the localized sentence: ${sentence}`);
      assert.equal(toast.includes(t.failed), false, "the alert is not the generic 操作失败");

      const reopen = view.root.findAllByProps({ id: "reopen" })[0]!;
      await act(async () => { (reopen.props.onClick as () => void)(); await Promise.resolve(); });
      assert.ok(rendered(view).includes(t.taskRevisionChanged), "the failed row leads with the localized sentence");
      const rawRows = view.root.findAllByProps({ className: "research-package-raw" });
      assert.equal(rawRows.length, 1, "the server's own wording is still reachable");
      const raw = rawRows[0]!.findAllByType("code")[0]!;
      assert.equal(String(raw.props.children), sentence, "the server sentence stays under 技术细节");
    });
  }
});

test("over-cap acknowledgment does not carry over to another selection", async (context) => {
  // #1440 F4: with the same revision and byte count, a changed file set must be
  // warned again; the acknowledgment belongs to the selection it was given for.
  const CAP = 512 * 1024 * 1024;
  const bodies: Array<Record<string, unknown>> = [];
  const preview: PreviewBody = {
    estimatedBytes: CAP + 1,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: [],
    revision: "r1",
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: exportClient({ bodies, overCap: { archiveBytes: CAP + 1, maxBytes: CAP }, preview }),
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    assert.equal(exportAction(view)!.props.disabled, true, "the unacknowledged over-cap selection is gated");
    await acknowledgeOverCap(view);
    assert.equal(exportAction(view)!.props.disabled, false, "acknowledging this selection unblocks it");

    await untickFirstFile(view);
    const markup = rendered(view);
    assert.equal(markup.includes(t.overLimitConfirmed), false,
      "the previous selection's confirmation is not shown as if it covered this one");
    assert.ok(buttonWithText(view, t.exportAnyway), "the changed selection is warned about again");
    assert.equal(exportAction(view)!.props.disabled, true, "and is gated until it is acknowledged");
    assert.equal(bodies.length, 0, "no over-cap export is sent for a selection the user was not warned about");

    await acknowledgeOverCap(view);
    await pressStartExport(view);
    assert.equal(bodies.length, 1, "the acknowledged selection can export");
    assert.equal(bodies[0]!.allowOverCap, true, "only this selection's acknowledgment travels");
  });
});

test("revision-change server sentences map to the localized sentence", () => {
  // Both sentences fail the task in services/api/src/research-package-exports.ts.
  assert.equal(taskErrorMessage("会话内容已更新，请使用最新大小预览重新导出。"),
    "会话内容已更新，请先重新计算大小预览，再重新导出。");
  assert.equal(taskErrorMessage("导出期间会话内容发生变化，请基于最新内容重新导出。"),
    "会话内容已更新，请先重新计算大小预览，再重新导出。");
  assert.equal(taskErrorMessage("socket hang up"), undefined,
    "an unrecognized server text still stays in the details block");
});

test("a pending empty-selection preview does not re-enable Start export from the default preview", async (context) => {
  // `Select all` off sends `filePaths: []`, which is not the default selection
  // (`filePaths` omitted). They must not share a selection key: otherwise the
  // first preview keeps authorizing an export of no files (#1440 repair).
  const bodies: Array<Record<string, unknown>> = [];
  const preview: PreviewBody = {
    estimatedBytes: 100 * 1024,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: [],
    revision: "r1",
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: exportClient({ bodies, customPreview: pendingPreview, preview }),
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    assert.equal(exportAction(view)!.props.disabled, false, "the default selection is authorized by its preview");

    await clearSelection(view);
    const grid = view.root.findAllByProps({ className: "research-file-grid" })[0]!;
    assert.equal(grid.findAllByProps({ type: "checkbox" }).every((row) => row.props.checked === false), true,
      "the empty selection is on screen");
    await tickPreviewRetries(context, 6);
    const markup = rendered(view);
    assert.ok(markup.includes(t.pendingLong), "the empty selection's preview stalled");
    assert.ok(markup.includes("100.0 KB"), "the previous estimate stays visible (#1057)");
    assert.equal(exportAction(view)!.props.disabled, true,
      "the default preview must not authorize the empty selection");
    assert.equal(bodies.length, 0, "no export request is built for the unverified empty selection");
  });
});

test("a failed empty-selection preview does not re-enable Start export from the default preview", async (context) => {
  // The same collision on the non-pending branch (#1440 repair).
  const bodies: Array<Record<string, unknown>> = [];
  const preview: PreviewBody = {
    estimatedBytes: 100 * 1024,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: [],
    revision: "r1",
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: exportClient({
      bodies,
      customPreview: () => Object.assign(new Error("preview failed"), { status: 500 }),
      preview,
    }),
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    assert.equal(exportAction(view)!.props.disabled, false, "the default selection is authorized by its preview");

    await clearSelection(view);
    assert.ok(rendered(view).includes("preview failed"), "the empty selection's refusal is reported");
    assert.equal(exportAction(view)!.props.disabled, true,
      "the default preview must not authorize the empty selection");
    assert.equal(bodies.length, 0, "no export request is built for the unverified empty selection");
  });
});

test("an over-cap acknowledgment for the default selection does not cover the empty selection", async (context) => {
  // `files === undefined` and `files === []` collided in the acknowledgment key
  // too, so switching Select all off kept `allowOverCap: true` for a file set
  // the user was never warned about (#1440 repair).
  const CAP = 512 * 1024 * 1024;
  const bodies: Array<Record<string, unknown>> = [];
  const preview: PreviewBody = {
    estimatedBytes: CAP + 1,
    files: [{ path: "a.csv", selected: true, size: 10 }, { path: "b.csv", selected: true, size: 20 }],
    omissions: [],
    revision: "r1",
  };
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: exportClient({ bodies, overCap: { archiveBytes: CAP + 1, maxBytes: CAP }, preview }),
    request: { kind: "export", projectId: "p1", sessionId: "s1" },
  }), async (view) => {
    assert.equal(exportAction(view)!.props.disabled, true, "the unacknowledged over-cap default selection is gated");
    await acknowledgeOverCap(view);
    assert.equal(exportAction(view)!.props.disabled, false, "acknowledging the default selection unblocks it");

    await clearSelection(view);
    const markup = rendered(view);
    assert.equal(markup.includes(t.overLimitConfirmed), false,
      "the default selection's confirmation is not shown as if it covered the empty one");
    assert.ok(buttonWithText(view, t.exportAnyway), "the empty selection is warned about again");
    assert.equal(exportAction(view)!.props.disabled, true, "and is gated until it is acknowledged");
    assert.equal(bodies.length, 0, "no over-cap export is sent for the unacknowledged empty selection");

    await acknowledgeOverCap(view);
    await pressStartExport(view);
    assert.equal(bodies.length, 1, "the acknowledged empty selection can export");
    assert.equal(bodies[0]!.allowOverCap, true, "only this selection's acknowledgment travels");
    assert.deepEqual(bodies[0]!.filePaths, [], "and the request packages the empty file set it was acknowledged for");
  });
});
test("a failed estimate keeps the service sentence in the technical details", async (context) => {
  const closed = () => Object.assign(new Error("Export preview service is closed"), { status: 503, code: "EXPORT_PREVIEW_SERVICE_CLOSED" });
  const failing = {
    request: async (path: string) => {
      if (path.startsWith("/api/sessions/")) return { id: "s1", messages: [], title: "Session" };
      if (path.includes("/preview")) throw closed();
      return {};
    },
  } as never;
  try {
    for (const [language, lead] of [["zh-CN", t.estimateFailed], ["en", "Could not estimate the size"]] as const) {
      // `setLanguage` touches documentElement when a document exists; set it before
      // `withView` installs its DOM stub, and restore the default afterwards.
      setLanguage(language);
      await withView(context, React.createElement(ResearchPackage, {
        ...props,
        client: failing,
        request: { kind: "export", projectId: "p1", sessionId: "s1" },
      }), async (view) => {
        const alerts = () => view.root.findAll((node) => node.props?.role === "alert");
        for (let attempt = 0; attempt < 20 && !alerts().length; attempt += 1) await act(async () => { await Promise.resolve(); });
        assert.equal(alerts().length, 1, `${language}: one alert`);
        const alert = alerts()[0]!;
        assert.deepEqual(alert.findAllByType("p").map((node) => node.children.join("")), [lead]);
        const details = alert.findAllByType("details");
        assert.equal(details.length, 1, `${language}: the raw text is under a disclosure`);
        assert.equal(details[0]!.findAllByType("summary")[0]!.children.join(""), language === "zh-CN" ? t.detailsRaw : "Technical details");
        assert.ok(alert.findAllByType("code").some((node) => node.children.join("") === "Export preview service is closed"));
      });
    }
  } finally {
    setLanguage("zh-CN");
  }
});

/** Let the component's promise chains settle without involving the fake clock. */
async function settleMicrotasks() {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface InspectCall {
  path: string;
  method?: string;
  signal?: AbortSignal;
}

function importDialog(view: ReturnType<typeof create>) {
  return view.root.findAll((node) => node.type === "section"
    && String(node.props.className ?? "").includes("research-package-dialog"))[0];
}

function inspectionBody(packageChecksum?: string) {
  return {
    manifest: { omissions: [], source: { title: "pkg" } },
    objectCount: 1,
    recordsBytes: 2,
    ...(packageChecksum === undefined ? {} : { packageChecksum }),
  };
}

async function choosePackage(view: ReturnType<typeof create>, name = "pending.sdresearch") {
  const input = view.root.findAllByProps({ type: "file" })[0]!;
  const chosen = new File(["archive"], name);
  await act(async () => {
    (input.props.onChange as (event: unknown) => void)({ target: { files: [chosen] } });
    await settleMicrotasks();
  });
  return chosen;
}

/** A document stub that records keydown listeners and exposes the dialog panel,
 *  so the Escape route can be exercised without a browser. */
function interactiveDocument() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const panel = {
    focus: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const document = {
    activeElement: null,
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    },
    querySelector: (selector: string) => selector === ".research-package-dialog" ? panel : null,
    querySelectorAll: (selector: string) => selector === '[role="dialog"]' ? [panel] : [],
  };
  return { document, listeners };
}

function installDocument(document: unknown): () => void {
  const globals = globalThis as { document?: unknown };
  const previous = globals.document;
  globals.document = document;
  return () => { globals.document = previous; };
}

function pressEscape(listeners: Map<string, Set<(event: unknown) => void>>) {
  const event = {
    key: "Escape",
    shiftKey: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation: () => undefined,
  };
  for (const listener of [...(listeners.get("keydown") ?? [])]) listener(event);
}

test("closing the import dialog during inspection aborts the request and discards a late receipt", async (context) => {
  const calls: InspectCall[] = [];
  const pending = deferred<ReturnType<typeof inspectionBody>>();
  let inspectSignal: AbortSignal | undefined;
  const slowInspect = {
    request: async (path: string, init?: { method?: string; signal?: AbortSignal }) => {
      calls.push({ path, method: init?.method, signal: init?.signal });
      if (path.includes("/inspect") && init?.method === "POST") {
        inspectSignal = init.signal;
        return pending.promise;
      }
      if (path.includes("/inspect") && init?.method === "DELETE") return { discarded: true };
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: slowInspect,
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    await choosePackage(view);
    assert.ok(inspectSignal, "the inspection request carries an abort signal");
    assert.equal(inspectSignal!.aborted, false);
    const close = view.root.findAllByProps({ className: "modal-close" })[0]!;
    const cancel = view.root.findAllByProps({ className: "secondary-button" })[0]!;
    assert.equal(close.props.disabled, false, "the close button stays usable while inspecting");
    assert.equal(cancel.props.disabled, false, "the cancel button stays usable while inspecting");
    assert.equal(importDialog(view) === undefined ? 0 : 1, 1);

    await act(async () => {
      (close.props.onClick as () => void)();
      await settleMicrotasks();
    });
    assert.equal(inspectSignal!.aborted, true, "closing aborts the in-flight inspection");
    assert.equal(importDialog(view) === undefined ? 0 : 1, 0, "the dialog closes immediately");

    await act(async () => {
      pending.resolve(inspectionBody("late/hash"));
      await settleMicrotasks();
    });
    const discard = calls.find((call) => call.method === "DELETE");
    assert.ok(discard, "a receipt that arrives after the cancel is handed back");
    assert.equal(discard!.path, "/api/projects/p1/research-package/inspect?inspectionChecksum=late%2Fhash");
    assert.equal(view.root.findAllByProps({ className: "research-package-error" }).length, 0, "no abandoned error is left on the page");
  });
});

test("Escape cancels an in-flight inspection and closes the import dialog", async (context) => {
  const document = interactiveDocument();
  const pending = deferred<ReturnType<typeof inspectionBody>>();
  let inspectSignal: AbortSignal | undefined;
  const slowInspect = {
    request: async (path: string, init?: { method?: string; signal?: AbortSignal }) => {
      if (path.includes("/inspect") && init?.method === "POST") {
        inspectSignal = init.signal;
        return pending.promise;
      }
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client: slowInspect,
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    await choosePackage(view);
    assert.ok(inspectSignal);
    await act(async () => {
      pressEscape(document.listeners);
      await settleMicrotasks();
    });
    assert.equal(inspectSignal!.aborted, true, "Escape aborts the inspection");
    assert.equal(importDialog(view) === undefined ? 0 : 1, 0, "Escape closes the dialog");
    await act(async () => {
      pending.resolve(inspectionBody());
      await settleMicrotasks();
    });
  }, () => installDocument(document.document));
});

test("closing the import dialog after inspection discards the staged upload", async (context) => {
  const calls: InspectCall[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      calls.push({ path, method: init?.method });
      if (path.includes("/inspect") && init?.method === "POST") return inspectionBody("checked/hash");
      if (path.includes("/inspect") && init?.method === "DELETE") return { discarded: true };
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client,
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    await choosePackage(view);
    const markup = rendered(view);
    assert.ok(markup.includes("pkg"), "the completed inspection is shown");
    const close = view.root.findAllByProps({ className: "modal-close" })[0]!;
    const cancel = view.root.findAllByProps({ className: "secondary-button" })[0]!;
    assert.equal(close.props.disabled, false);
    assert.equal(cancel.props.disabled, false);
    const backdrop = view.root.findAllByProps({ className: "modal-backdrop" })[0]!;
    await act(async () => {
      (backdrop.props.onClick as () => void)();
      await settleMicrotasks();
    });
    const discard = calls.find((call) => call.method === "DELETE");
    assert.ok(discard, "closing hands back the finished inspection");
    assert.equal(discard!.path, "/api/projects/p1/research-package/inspect?inspectionChecksum=checked%2Fhash");
    assert.equal(importDialog(view) === undefined ? 0 : 1, 0);
    assert.equal(view.root.findAllByProps({ className: "research-package-error" }).length, 0);
  });
});

test("an import in flight keeps the close paths locked and never discards the receipt", async (context) => {
  const calls: InspectCall[] = [];
  const pendingImport = deferred<{ importedSessionIds: string[]; alreadyImported: boolean }>();
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      calls.push({ path, method: init?.method });
      if (path.includes("/inspect") && init?.method === "POST") return inspectionBody("checked/hash");
      if (path.includes("/import") && init?.method === "POST") return pendingImport.promise;
      if (path.includes("/inspect") && init?.method === "DELETE") return { discarded: true };
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client,
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    await choosePackage(view);
    const primary = view.root.findAllByProps({ className: "primary-button" })[0]!;
    assert.equal(primary.props.disabled, false, "an inspection makes import available");
    await act(async () => {
      (primary.props.onClick as () => void)();
      await settleMicrotasks();
    });
    const close = view.root.findAllByProps({ className: "modal-close" })[0]!;
    const cancel = view.root.findAllByProps({ className: "secondary-button" })[0]!;
    assert.equal(close.props.disabled, true, "import keeps the close button locked");
    assert.equal(cancel.props.disabled, true, "import keeps the cancel button locked");
    const backdrop = view.root.findAllByProps({ className: "modal-backdrop" })[0]!;
    await act(async () => {
      (backdrop.props.onClick as () => void)();
      await settleMicrotasks();
    });
    assert.equal(importDialog(view) === undefined ? 0 : 1, 1, "the backdrop cannot dismiss an import in flight");
    assert.equal(calls.some((call) => call.method === "DELETE"), false, "the receipt is kept for the import in flight");

    await act(async () => {
      pendingImport.resolve({ importedSessionIds: ["s1"], alreadyImported: false });
      await settleMicrotasks();
    });
    assert.equal(importDialog(view) === undefined ? 0 : 1, 0, "the successful import closes the dialog");
    assert.equal(calls.some((call) => call.method === "DELETE"), false, "a successful import never discards its receipt");
  });
});


test("closing after switching the import destination discards the project that owns the inspection", async (context) => {
  const calls: InspectCall[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      calls.push({ path, method: init?.method });
      if (path.includes("/inspect") && init?.method === "POST") return inspectionBody("checked/hash");
      if (path.includes("/inspect") && init?.method === "DELETE") return { discarded: true };
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client,
    projects: [{ id: "p1", name: "P1" }, { id: "p2", name: "P2" }] as never,
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    await choosePackage(view);
    const destination = view.root.findAllByProps({ className: "research-import-select" })[0]!;
    await act(async () => {
      (destination.props.onChange as (event: unknown) => void)({ target: { value: "p2" } });
      await settleMicrotasks();
    });
    const close = view.root.findAllByProps({ className: "modal-close" })[0]!;
    await act(async () => {
      (close.props.onClick as () => void)();
      await settleMicrotasks();
    });
    const discard = calls.find((call) => call.method === "DELETE");
    assert.ok(discard, "closing hands back the upload against the inspected project");
    assert.equal(discard!.path, "/api/projects/p1/research-package/inspect?inspectionChecksum=checked%2Fhash");
    assert.equal(calls.some((call) => call.method === "DELETE" && call.path.includes("/projects/p2/")), false,
      "the destination select does not decide who owns the receipt");
    assert.equal(importDialog(view) === undefined ? 0 : 1, 0);
  });
});

test("clearing the selected import file discards its finished inspection", async (context) => {
  const calls: InspectCall[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      calls.push({ path, method: init?.method });
      if (path.includes("/inspect") && init?.method === "POST") return inspectionBody("checked/hash");
      if (path.includes("/inspect") && init?.method === "DELETE") return { discarded: true };
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client,
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    await choosePackage(view);
    const reselect = view.root.findAllByProps({ type: "file" })[0]!;
    await act(async () => {
      (reselect.props.onChange as (event: unknown) => void)({ target: { files: [] } });
      await settleMicrotasks();
    });
    const discard = calls.find((call) => call.method === "DELETE");
    assert.ok(discard, "clearing the file hands back the upload it inspected");
    assert.equal(discard!.path, "/api/projects/p1/research-package/inspect?inspectionChecksum=checked%2Fhash");
    assert.equal(view.root.findAllByProps({ className: "research-file-card" }).length, 0);
  });
});

test("unmounting the import dialog after inspection discards the staged upload", async (context) => {
  const calls: InspectCall[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      calls.push({ path, method: init?.method });
      if (path.includes("/inspect") && init?.method === "POST") return inspectionBody("checked/hash");
      if (path.includes("/inspect") && init?.method === "DELETE") return { discarded: true };
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client,
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    await choosePackage(view);
    assert.ok(rendered(view).includes("pkg"), "the completed inspection is on screen before unmount");
  });
  const discard = calls.find((call) => call.method === "DELETE");
  assert.ok(discard, "unmount hands back the finished inspection");
  assert.equal(discard!.path, "/api/projects/p1/research-package/inspect?inspectionChecksum=checked%2Fhash");
});

test("importing into another destination discards the earlier inspection", async (context) => {
  const calls: InspectCall[] = [];
  const client = {
    request: async (path: string, init?: { method?: string }) => {
      calls.push({ path, method: init?.method });
      if (path.includes("/inspect") && init?.method === "POST") return inspectionBody("checked/hash");
      if (path.includes("/inspect") && init?.method === "DELETE") return { discarded: true };
      if (path.includes("/import") && init?.method === "POST") return { importedSessionIds: ["s9"], alreadyImported: false };
      return {};
    },
  } as never;
  await withView(context, React.createElement(ResearchPackage, {
    ...props,
    client,
    projects: [{ id: "p1", name: "P1" }, { id: "p2", name: "P2" }] as never,
    request: { kind: "import", projectId: "p1" },
  }), async (view) => {
    await choosePackage(view);
    const destination = view.root.findAllByProps({ className: "research-import-select" })[0]!;
    await act(async () => {
      (destination.props.onChange as (event: unknown) => void)({ target: { value: "p2" } });
      await settleMicrotasks();
    });
    const primary = view.root.findAllByProps({ className: "primary-button" })[0]!;
    assert.equal(primary.props.disabled, false, "the inspected file can be imported into the chosen destination");
    await act(async () => {
      (primary.props.onClick as () => void)();
      await settleMicrotasks();
    });
    const imported = calls.find((call) => call.method === "POST" && call.path.includes("/import"));
    assert.ok(imported);
    assert.equal(imported!.path, "/api/projects/p2/research-package/import",
      "a different destination imports the file itself, not the other project's receipt");
    const discard = calls.find((call) => call.method === "DELETE");
    assert.ok(discard, "the unused inspection is handed back after the import succeeds");
    assert.equal(discard!.path, "/api/projects/p1/research-package/inspect?inspectionChecksum=checked%2Fhash");
  });
});
