// Pins the metric glossary — the ONE place both reports state what each of the
// six metrics IS and how its card-level number is derived.
//
// WHY THIS SUITE EXISTS
// ---------------------
// A card-level number with no stated derivation gets misread, and the six are
// NOT derived the same way: ①②③④⑤ each take ONE row (③④ the span the owner
// hand-times, ⑤ the window minus its model segment), and ⑥ has no number at
// all. Those facts used to live only in code comments, so a reader of the HTML
// saw six numbers and no way to tell which was which.
//
// ③④ used to be stated as a SUM of overlapping components, and the prose was
// true while the number under it was wrong: measured on the 12-15 run, ③
// printed 99.2s and ④ printed 40.5s against the owner's own hand-timed 18s and
// 12s. The glossary's trap even warned that the sum is not what a user waits
// for — one fold above a number that was that sum.
//
// The tests below pin the things that would let the two reports drift apart
// again, or let the prose quietly start disagreeing with the code that
// actually computes the number:
//
//   1. shape      — six entries, the ids and titles both reports already use
//   2. aggregation— the machine-readable form of "how", per metric
//   3. agreement  — the stated derivation matches what the renderers compute
//   4. trap       — the metrics whose derivation contradicts the obvious guess
//                   say so in prose
//   5. html       — the fragment is escaped, and states the framing up front
//   6. one source — a renderer states no derivation of its own
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

// pathToFileURL for the same reason as the other suites: import() takes a URL,
// and a bare `D:\...` path is not one on Windows.
const glossaryUrl = (f) => pathToFileURL(join(here, "scripts", "lib", f)).href;
const {
  METRIC_GLOSSARY, LAUNCH_COMPONENTS, glossaryOf, glossaryHtml, cardDerivationHtml,
} = await import(glossaryUrl("perf-metric-glossary.mjs"));
const { API_DOMAIN_COMPONENTS, COMPONENT_NAMES } = await import(glossaryUrl("parse-perf-timeline.mjs"));

const htmlOf = (file) => readFileSync(join(here, "scripts", file), "utf8");

// The escaper the renderers actually pass. A glossary test that escaped with
// its own helper would pass while the real document emitted raw prose.
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

test("the glossary covers exactly the six metrics, with the ids both reports use", () => {
  assert.equal(METRIC_GLOSSARY.length, 6, "six watched metrics means six entries");
  // Ids are the contract: a renderer looks a metric up by id, so a renamed id
  // silently drops a card's derivation line instead of failing loudly.
  assert.deepEqual(
    METRIC_GLOSSARY.map((m) => m.id),
    ["size", "install", "session-first", "session-warm", "first-chat", "uninstall"],
    "the ids are the ones METRICS / docWithRows already push",
  );
  // Titles are printed verbatim as the card title, so a drift here shows up as
  // a glossary row that names a metric no card carries.
  assert.deepEqual(
    METRIC_GLOSSARY.map((m) => m.title),
    ["① 安装包大小", "② 安装时长", "③ 首次初始化", "④ 热启动", "⑤ 首对话", "⑥ 卸载残留"],
    "titles match the card titles both renderers print",
  );
  for (const m of METRIC_GLOSSARY) {
    for (const field of ["means", "how", "trap"]) {
      assert.ok(typeof m[field] === "string" && m[field].length > 0, `${m.id}.${field} must be prose, not empty`);
    }
  }
});

test("each metric's aggregation is stated, and no metric is a sum any more", () => {
  // The one thing a reader most needs: is this number a sum or a single row?
  //
  // ③④ used to be "sum", and that was the bug: their components overlap
  // (agent-ready contains shell-boot and ui-ready), so the card's big number
  // was several times the launch a user actually waits for — measured on the
  // 12-15 run, ③ printed 99.2s and ④ printed 40.5s while the owner's own
  // hand-timed spans were 18s and 12s. Every metric now takes ONE row.
  const byId = Object.fromEntries(METRIC_GLOSSARY.map((m) => [m.id, m.aggregation]));
  assert.deepEqual(byId, {
    size: "single",
    install: "single",
    "session-first": "single",
    "session-warm": "single",
    "first-chat": "single",
    uninstall: "none",
  });
});

test("the stated sum matches what ③④ actually sum, and ⑤ stays a single row", () => {
  // The glossary says ③④ add up "每个已测组件" — this pins that "组件" there
  // means the launch components (everything that is not a first-chat row), so
  // the prose cannot stay true while the list it describes grows a chat row.
  assert.ok(LAUNCH_COMPONENTS.length > 0, "the launch list is read from the parser, never restated");
  for (const c of LAUNCH_COMPONENTS) {
    assert.ok(!API_DOMAIN_COMPONENTS.includes(c), `${c} is a launch component, so it must not be an api-domain row`);
  }
  assert.equal(
    LAUNCH_COMPONENTS.length + API_DOMAIN_COMPONENTS.length,
    COMPONENT_NAMES.length,
    "launch + api partition every component the parser knows — no orphan, no double count",
  );
  // The window row is what ⑤ takes; it must never be inside the summed list.
  assert.ok(API_DOMAIN_COMPONENTS.includes("first-chat-e2e"), "the e2e window is an api-domain row");
  assert.ok(!LAUNCH_COMPONENTS.includes("first-chat-e2e"), "the e2e window must never be summed into ③④");
});

test("the two derivations that contradict the obvious guess both say so", () => {
  // ③④'s total is NOT wall-clock (agent-ready contains shell-boot), and ⑤
  // must NOT be summed (its segments nest). If either sentence is dropped, a
  // reader goes back to the misreading this module exists to prevent.
  //
  // The negation is asserted, not just the keyword: a sentence saying "the sum
  // IS wall-clock" mentions wall-clock too, and would pass a bare /墙上时钟/.
  const first = glossaryOf("session-first");
  assert.match(first.trap, /不是墙上时钟/, "③ must say the sum is NOT wall-clock — the negation, not the keyword");
  assert.match(first.trap, /agent-ready/, "③ must name the overlap that makes it not wall-clock");

  const chat = glossaryOf("first-chat");
  assert.match(chat.trap, /绝不能.*相加/, "⑤ must say outright that summing is wrong");
  assert.match(chat.trap, /first-chat-e2e|窗口/, "⑤ must point at the single row it takes");
  // ④ shares ③'s algorithm, so it must carry the same warning rather than
  // leaving a reader to assume the second card is a different kind of number.
  assert.match(glossaryOf("session-warm").trap, /不是墙上时钟/, "④ must repeat the not-wall-clock warning");

  // and the positive half: each `how` says which kind of derivation it is, so
  // the table never leaves a reader guessing.
  for (const m of METRIC_GLOSSARY) {
    const expected = { single: "取单值", sum: "相加", none: "没有数值" }[m.aggregation];
    assert.ok(m.how.includes(expected), `${m.id}.how must open by stating its derivation (${expected})`);
  }
});

test("the explainer fragment states the framing, escapes its prose, and carries no dead link", () => {
  const html = glossaryHtml(esc);
  assert.match(html, /<details class="card glossary">/, "it is a collapsible card, like the report's other details cards");
  assert.match(html, /不是同一种算法/, "the lead must warn that the six are not derived the same way");
  // one row per metric, plus the header row
  const rows = html.match(/<tr>/g) ?? [];
  assert.equal(rows.length, 7, "six metric rows under one header row");
  for (const m of METRIC_GLOSSARY) {
    assert.ok(html.includes(esc(m.title)), `${m.id} title appears`);
    assert.ok(html.includes(esc(m.how)), `${m.id} derivation appears`);
    assert.ok(html.includes(esc(m.trap)), `${m.id} trap appears`);
  }
  // No anchors: the explainer sits above the cards and linking to them was
  // never approved, so a dead href must not creep back in.
  assert.doesNotMatch(html, /<a /, "the glossary carries no anchor links");
});

test("the fragment escapes through the CALLER's escaper, not a private one", () => {
  // The prose happens to contain nothing that needs escaping today, so a test
  // that rendered it and looked for raw markup would pass whether or not the
  // escaping was wired up at all. What has to be pinned is the mechanism: one
  // escaping policy per document, owned by the renderer. A spy proves the
  // helper routes every prose string through the escaper it was handed.
  const seen = [];
  const spy = (s) => { seen.push(String(s)); return `«${s}»`; };
  const html = glossaryHtml(spy);
  for (const m of METRIC_GLOSSARY) {
    for (const field of ["title", "means", "how", "trap"]) {
      assert.ok(seen.includes(m[field]), `${m.id}.${field} must be passed through the caller's escaper`);
    }
  }
  // and the escaped value is what reaches the document
  assert.ok(html.includes(`«${METRIC_GLOSSARY[0].title}»`), "the escaper's return value is what is printed");
});

test("a card's derivation line is the how, never the trap", () => {
  for (const m of METRIC_GLOSSARY) {
    const line = cardDerivationHtml(esc, m.id);
    assert.ok(line.includes(esc(m.how)), `${m.id} card line carries the derivation`);
    assert.ok(!line.includes(esc(m.trap)), `${m.id} card line must not repeat the trap — that is the explainer's job`);
  }
  // An unknown id is a card we do not describe; it must degrade to nothing
  // rather than throw, because a renderer iterates whatever cards it built.
  assert.equal(cardDerivationHtml(esc, "no-such-metric"), "", "an unknown id renders nothing");
  assert.equal(glossaryOf("no-such-metric"), null, "an unknown id looks up to null");
});

test("[SD-PERF-⑤b] ⑤b is a sub-metric of ⑤: the glossary keeps six entries and the later-chat card gets its own derivation", () => {
  // The owner asked for a 后续对话 duration case NEXT TO 首对话. It is the
  // same smoke, same session, 2nd message onward — a seventh top-level entry
  // would make the glossary contradict 「六个指标」 on every report, so the
  // sub-metric hangs under ⑤ and is looked up by its own id.
  assert.equal(METRIC_GLOSSARY.length, 6, "⑤b must not become a seventh watched metric");
  const parent = glossaryOf("first-chat");
  assert.ok(Array.isArray(parent.subMetrics) && parent.subMetrics.some((s) => s.id === "later-chat"),
    "⑤ carries ⑤b as a sub-metric");
  const sub = glossaryOf("later-chat");
  assert.ok(sub, "the later-chat id resolves");
  assert.equal(sub.title, "⑤b 后续对话", "the sub-metric's title is the card title the report prints");
  assert.ok(/later-chat-app/.test(sub.how) && /已去除模型/.test(sub.how), "the derivation names the row and the model-removed label");
  assert.notEqual(sub.how, parent.how, "⑤b's derivation is its own sentence, never ⑤'s");
  const line = cardDerivationHtml(esc, "later-chat");
  assert.ok(line.includes(esc(sub.how)), "the ⑤b card prints its own derivation line");
  assert.ok(!line.includes(parent.how), "and never ⑤'s");
});

test("both renderers import the glossary instead of restating a derivation", () => {
  // The reason this module exists is that the two reports used to each word
  // the same metric themselves. A renderer that grows its own derivation
  // sentence is exactly the drift that returns.
  for (const file of ["perf-report-html.mjs", "real-install-report.mjs"]) {
    const src = htmlOf(file);
    assert.match(
      src,
      /import \{[^}]*glossaryHtml[^}]*cardDerivationHtml[^}]*\} from "\.\/lib\/perf-metric-glossary\.mjs"/,
      `${file} must import both helpers from the shared module`,
    );
    assert.match(src, /\$\{glossaryHtml\(esc\)\}/, `${file} must render the top-of-report explainer`);
    assert.match(src, /cardDerivationHtml\(esc, /, `${file} must print the per-card derivation`);
    // The distinguishing phrases live in the glossary only. If a renderer
    // starts carrying its own copy, the two can drift again.
    assert.ok(!src.includes("墙上时钟"), `${file} must not restate the wall-clock trap`);
    assert.ok(!src.includes("绝不能把下面各段相加"), `${file} must not restate the ⑤ nesting trap`);
  }
});

test("every rendered card carries its derivation line, in all three card shapes", () => {
  // The import check above only proves the helper is CALLED somewhere.
  // perf-report-html's cardSection has three return branches — judged, rows
  // but not judged, and no rows at all — and the derivation line sits inside
  // each one, so deleting any single branch's line still leaves the import
  // intact. This asserts the OUTPUT, once per branch.
  //
  //   empty dir        -> every card takes the no-rows branch
  //   full six metrics -> every card takes the judged branch
  //   ⑤ exemption      -> ⑤ takes the rows-but-not-judged branch
  const SIZE_OK = {
    machine: "ci-test", generatedAt: "t", kind: "size", installer: { mb: 554.2 },
    platform: "darwin", rows: [{ component: "installer", durationMs: 554.2, verdict: "ok", budget: 830, sessionKind: "size" }],
    summary: { hang: 0, regression: 0, ok: 1 }, exitCode: 0,
  };
  const INSTALL_OK = {
    machine: "ci-test", generatedAt: "t", kind: "install", installer: "/x.dmg",
    rows: [{ component: "install-dit", durationMs: 52000, verdict: "ok", budget: 180000, sessionKind: "install" }],
    exitCode: 0,
  };
  const UNINSTALL_OK = {
    machine: "ci-test", generatedAt: "t", kind: "uninstall", app: "/gone.app", exitCode: 0,
    rows: [
      { component: "processes", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
      { component: "ports", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
      { component: "data-footprint", durationMs: null, verdict: "ok", sessionKind: "uninstall" },
    ],
  };
  const SHAPES = [
    {
      name: "empty dir (no-rows branch)",
      files: () => ({}),
      expectLines: 6,
    },
    {
      name: "full six metrics (judged branch)",
      files: () => ({
        "size.json": JSON.stringify(SIZE_OK),
        "install.json": JSON.stringify(INSTALL_OK),
        "uninstall.json": JSON.stringify(UNINSTALL_OK),
        "sessions.json": JSON.stringify({
          machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
          sessions: [
            {
              kind: "first", summary: { ok: 3, regression: 0, hang: 0, blocked: 0, skipped: 0 },
              rows: [
                { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
                { component: "run-enqueue", durationMs: 310, verdict: "ok", budget: 10000, sessionKind: "first" },
                { component: "recording-done", durationMs: 2400, verdict: "ok", budget: 60000, sessionKind: "first" },
              ],
            },
            {
              kind: "warm", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 0 },
              rows: [{ component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" }],
            },
          ],
        }),
      }),
      // 6 metrics + the ⑤b sub-metric card (its own derivation, never ⑤'s).
      expectLines: 7,
    },
    {
      name: "⑤ exemption (rows-but-not-judged branch)",
      files: () => ({
        "size.json": JSON.stringify(SIZE_OK),
        "install.json": JSON.stringify(INSTALL_OK),
        "uninstall.json": JSON.stringify(UNINSTALL_OK),
        "sessions.json": JSON.stringify({
          machine: "ci-test", generatedAt: "t", mode: "full", exitCode: 0,
          sessions: [
            {
              kind: "first", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 2 },
              rows: [
                { component: "shell-boot", durationMs: 6170, verdict: "ok", budget: 30000, sessionKind: "first" },
                { component: "run-enqueue", durationMs: null, verdict: "skipped", budget: 10000, sessionKind: "first", note: "no chat in this session" },
                { component: "recording-done", durationMs: null, verdict: "skipped", budget: 60000, sessionKind: "first", note: "no chat in this session" },
              ],
            },
            {
              kind: "warm", summary: { ok: 1, regression: 0, hang: 0, blocked: 0, skipped: 0 },
              rows: [{ component: "shell-boot", durationMs: 1547, verdict: "ok", budget: 30000, sessionKind: "warm" }],
            },
          ],
        }),
      }),
      expectLines: 7,
    },
  ];

  for (const shape of SHAPES) {
    const dir = mkdtempSync(join(tmpdir(), "glossary-derive-"));
    try {
      for (const [name, body] of Object.entries(shape.files())) writeFileSync(join(dir, name), body);
      const res = spawnSync(process.execPath, [join(here, "scripts", "perf-report-html.mjs"), dir], { encoding: "utf8" });
      assert.equal(res.status, 0, `${shape.name}: stderr: ${res.stderr}`);
      const html = readFileSync(join(dir, "perf_report.html"), "utf8");
      const lines = [...html.matchAll(/<p class="derive">([^<]*)<\/p>/g)].map((m) => m[1]);
      assert.equal(lines.length, shape.expectLines,
        `${shape.name}: one derivation line per card — a branch that dropped it shows up here`);
      for (const m of METRIC_GLOSSARY) {
        assert.ok(lines.includes(esc(m.how)), `${shape.name}: ${m.id} card prints its own derivation`);
      }
      // [SD-PERF-⑤b] the ⑤b card prints its own derivation whenever it renders
      // (every shape with a sessions.json), and never ⑤'s.
      if (shape.expectLines === 7) {
        assert.ok(lines.includes(esc(glossaryOf("later-chat").how)), `${shape.name}: the ⑤b card carries its own derivation`);
      }
      // and the explainer is rendered once, not per card
      assert.equal((html.match(/<details class="card glossary">/g) ?? []).length, 1,
        `${shape.name}: the explainer appears exactly once`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
