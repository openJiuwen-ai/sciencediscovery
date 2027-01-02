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
const { API_DOMAIN_COMPONENTS, COMPONENT_NAMES, pairOf } = await import(glossaryUrl("parse-perf-timeline.mjs"));
// [SD-PERF-小指标] the small-metric table is checked against the pair table
const { SUBMETRIC_OF, SUBMETRIC_WINDOW, submetricsOf, isSubmetricOf } = await import(glossaryUrl("perf-submetrics.mjs"));
// [SD-PERF] 7th metric: its three breakdown rows are emitted by the metric
// file module (not paired), so the ⑦ branch checks against that list.
const { PROMPT_SIZE_PARTS } = await import(glossaryUrl("perf-metrics-files.mjs"));
const PROMPT_SIZE_PART_COMPONENTS = PROMPT_SIZE_PARTS.map((p) => p.component);

const htmlOf = (file) => readFileSync(join(here, "scripts", file), "utf8");
// The size gate's piece list is not exported (it is a script), so it is read
// from its budget table by text — the same way this suite reads the renderers.
const SIZE_PIECES = [...htmlOf("perf-1-installer-size.mjs").matchAll(/^\s{6}("?)(installer|backend|hyperbot|python|micromamba|envs-template)\1:\s*\{/gm)]
  .map((m) => m[2]);
// Same for ⑥: its three sweeps are emitted by the residue scripts, not paired.
const RESIDUE_SWEEPS = ["processes", "ports", "data-footprint"];

// The escaper the renderers actually pass. A glossary test that escaped with
// its own helper would pass while the real document emitted raw prose.
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

test("the glossary covers exactly the seven metrics, with the ids both reports use", () => {
  assert.equal(METRIC_GLOSSARY.length, 7, "seven watched metrics means seven entries");
  // Ids are the contract: a renderer looks a metric up by id, so a renamed id
  // silently drops a card's derivation line instead of failing loudly.
  assert.deepEqual(
    METRIC_GLOSSARY.map((m) => m.id),
    ["size", "install", "session-first", "session-warm", "first-chat", "uninstall", "prompt-size"],
    "the ids are the ones METRICS / docWithRows already push",
  );
  // Titles are printed verbatim as the card title, so a drift here shows up as
  // a glossary row that names a metric no card carries.
  assert.deepEqual(
    METRIC_GLOSSARY.map((m) => m.title),
    ["① 安装包大小", "② 安装时长", "③ 首次初始化", "④ 热启动", "⑤ 首对话", "⑥ 卸载残留", "⑦ 提示词数量"],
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
    "prompt-size": "single",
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
  assert.match(html, /不是同一种算法/, "the lead must warn that the seven are not derived the same way");
  // one row per metric, plus the header row
  const rows = html.match(/<tr>/g) ?? [];
  assert.equal(rows.length, 8, "seven metric rows under one header row");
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

test("[SD-PERF-⑤b] ⑤b is a sub-metric of ⑤: the glossary keeps seven entries and the later-chat card gets its own derivation", () => {
  // The owner asked for a 后续对话 duration case NEXT TO 首对话. It is the
  // same smoke, same session, 2nd message onward — a separate top-level entry
  // would make the glossary contradict 「七个指标」 on every report, so the
  // sub-metric hangs under ⑤ and is looked up by its own id.
  assert.equal(METRIC_GLOSSARY.length, 7, "⑤b must not become an eighth watched metric");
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
      expectLines: 7,
    },
    {
      name: "full seven metrics (judged branch)",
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
      // 7 metrics + the ⑤b sub-metric card (its own derivation, never ⑤'s).
      expectLines: 8,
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
      expectLines: 8,
    },
  ];

  for (const shape of SHAPES) {
    const dir = mkdtempSync(join(tmpdir(), "glossary-derive-"));
    try {
      for (const [name, body] of Object.entries(shape.files())) writeFileSync(join(dir, name), body);
      const res = spawnSync(process.execPath, [join(here, "scripts", "perf-report-html.mjs"), dir], { encoding: "utf8" });
      assert.equal(res.status, 0, `${shape.name}: stderr: ${res.stderr}`);
      const html = readFileSync(join(dir, "win安装包性能报告.html"), "utf8");
      const lines = [...html.matchAll(/<p class="derive">([^<]*)<\/p>/g)].map((m) => m[1]);
      assert.equal(lines.length, shape.expectLines,
        `${shape.name}: one derivation line per card — a branch that dropped it shows up here`);
      for (const m of METRIC_GLOSSARY) {
        assert.ok(lines.includes(esc(m.how)), `${shape.name}: ${m.id} card prints its own derivation`);
      }
      // [SD-PERF-⑤b] the ⑤b card prints its own derivation whenever it renders
      // (every shape with a sessions.json), and never ⑤'s.
      if (shape.expectLines === 8) {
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

// [SD-PERF-小指标] (owner's rule, 2026-12-19: 「只选在大指标范围的小指标」)
//
// The small metrics used to be "every other row the launch produced": the ③
// card listed thirteen rows under a 25.9s headline, several of them not part
// of that number at all (warmup-done ends AFTER the screen is painted), the
// nested ones doubled the explanation (skills-list inside agent-build), and
// the computed app-time row restated the headline under another name with a
// mock model. The table in perf-submetrics.mjs is the fix; these tests pin
// it against the pair table so it cannot drift back.

test("小指标: every listed small metric is a real paired component, and every card id is one the report renders", () => {
  // A component the pair table does not know cannot be placed inside any
  // window, so a typo in the table would silently list nothing.
  const CARD_IDS = ["size", "install", "session-first", "session-warm", "first-chat", "later-chat", "uninstall", "prompt-size"];
  assert.deepEqual(Object.keys(SUBMETRIC_OF).sort(), [...CARD_IDS].sort(), "the table has an entry per card and nothing else");
  for (const [card, comps] of Object.entries(SUBMETRIC_OF)) {
    for (const c of comps) {
      // ①⑥ are not time spans (bytes / sweeps), so they are not in PAIRS.
      // They must still be rows their own gate actually emits: ①'s pieces are
      // declared in the size gate's budget table, ⑥'s sweeps by the residue
      // scripts (both platforms emit the same three names).
      if (card === "size") {
        assert.ok(SIZE_PIECES.includes(c), `size: ${c} is a piece the size gate weighs`);
      } else if (card === "uninstall") {
        // win.ps1 writes `component = "x"`; mac.sh appends `x|verdict`.
        const emitted = (script) => new RegExp(`component = "${c}"|^\\s*rows\\+=\\("${c}\\|`, "m").test(htmlOf(script));
        for (const script of ["perf-6-uninstall-residue-win.ps1", "perf-6-uninstall-residue-mac.sh"]) {
          assert.ok(emitted(script), `uninstall: ${c} is a sweep ${script} emits`);
        }
        assert.ok(RESIDUE_SWEEPS.includes(c), `uninstall: ${c} is one of the three residue sweeps`);
      } else if (card === "prompt-size") {
        // [SD-PERF] 7th metric: the parts are the three breakdown rows the
        // prompt-size mark emits (system / history / tools), not event pairs.
        assert.ok(PROMPT_SIZE_PART_COMPONENTS.includes(c), `prompt-size: ${c} is one of the three breakdown fields`);
      } else {
        assert.ok(pairOf(c), `${card}: ${c} is paired by the pair table`);
      }
    }
  }
  // Display order is the owner's reading order: the big number first, then
  // the parts in the order the machine goes through them.
  assert.deepEqual(submetricsOf("first-chat"), ["run-enqueue", "run-schedule", "agent-build", "hyperbot-dispatch", "first-byte"]);
  assert.equal(isSubmetricOf("first-chat", "hyperbot-dispatch"), true);
  assert.equal(isSubmetricOf("first-chat", "hyperbot-submit"), false, "the host round trip is not listed twice with the dispatch it precedes");
  assert.equal(isSubmetricOf("session-first", "warmup-done"), false, "a row that ends after the window is not a part of it");
  assert.deepEqual(submetricsOf("later-chat"), [], "⑤b lists no segment: the parser stamps none for a later chat");
  assert.deepEqual(submetricsOf("no-such-card"), []);
});

test("小指标: for ③④⑤, every listed small metric's two events lie INSIDE the big metric's own window", () => {
  // The containment is stated in EVENTS, on the two orderings the product
  // actually stamps them in (materials/用户口径-六指标起止打点.md). A row is a
  // part of the big number only when its start is not before the window's
  // start AND its end is not after the window's end, on that ordering.
  const LAUNCH_ORDER = [
    "module-load", "startupFlow-enter", "stack-spawned", "hyperbot-start", "hyperbot-ready",
    "runner-spawn", "runner-healthy", "api-spawn", "HEALTH-200", "memory-graph-spawn", "memory-graph-healthy",
    "evolve-spawn", "evolve-healthy", "AGENT-READY", "loadUi-loadURL", "UI-PAINTED", "warmup-first-chat",
  ];
  const CHAT_ORDER = [
    "run-enqueue-enter", "run-enqueue-done", "run-schedule-enter", "run-schedule-done",
    "agent-build-enter", "skills-list", "skills-import", "agent-build-done", "hyperbot-submit-enter",
    "hyperbot-submit-done", "model-dispatch-enter", "first-byte-enter", "first-byte-done", "recording-done",
    "first-chat-run-end-mark",
  ];
  const ORDER = { "session-first": LAUNCH_ORDER, "session-warm": LAUNCH_ORDER, "first-chat": CHAT_ORDER };
  // The origin the launch window uses when the log has a wizard stamp; the
  // fallback (module-load) is the same origin the sub-rows fall back to.
  const originOf = (pair, card) => (card.startsWith("session") ? (pair.fromFallback ?? pair.from) : pair.from)[1];
  for (const [card, windowComp] of Object.entries(SUBMETRIC_WINDOW)) {
    const win = pairOf(windowComp);
    assert.ok(win, `${card}: the window component ${windowComp} is paired`);
    const order = ORDER[card];
    const ws = order.indexOf(originOf(win, card));
    const we = order.indexOf(win.to[1]);
    assert.ok(ws >= 0 && we >= 0 && ws < we, `${card}: the window is a span on the event order`);
    for (const comp of SUBMETRIC_OF[card]) {
      const p = pairOf(comp);
      const a = order.indexOf((p.fromFallback ?? p.from)[1]);
      const b = order.indexOf(p.to[1]);
      assert.ok(a >= 0 && b >= 0, `${card}: ${comp}'s events are on the order`);
      assert.ok(a >= ws && b <= we,
        `${card}: ${comp} (${p.from[1]} → ${p.to[1]}) must lie inside ${windowComp} (${ws}..${we} on the order), got ${a}..${b}`);
    }
    // The rows the rule EXCLUDES, pinned by name so re-adding one fails here.
    for (const outside of card.startsWith("session") ? ["warmup-done"] : ["recording-done"]) {
      assert.ok(!isSubmetricOf(card, outside), `${card}: ${outside} lies outside the window and is not a small metric`);
    }
  }
  // ③ and ④ end on DIFFERENT screens, so the same event closes both windows;
  // a sub-row ending on UI-PAINTED (shell-ui) is inside both by construction.
  assert.equal(pairOf("wizard-ui-ready").toScreen, "setup");
  assert.equal(pairOf("ui-ready").toScreen, "ready");
  assert.equal(pairOf("wizard-ui-ready").from[1], "startupFlow-enter", "③ starts where the owner's stopwatch starts");
});
