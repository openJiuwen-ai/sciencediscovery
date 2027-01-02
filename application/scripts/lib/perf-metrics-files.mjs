// perf-metrics-files.mjs — the ONE place that knows the perf-metrics artifact
// file names, for every reader and writer in the chain.
//
// WHY THIS MODULE EXISTS
// ----------------------
// Before this change, seven scripts in four languages each hard-coded their own
// file name (`size.json`, `sessions.json`, `trend.json`, ...). Three of the six
// watched metrics shared ONE file (`sessions.json` held ③ cold start, ④ warm
// start AND ⑤ first chat), and `trend.json` named nothing about what it was.
// Renaming seven scattered literals is how a rename goes half-done; and the
// cross-run history chain has to keep reading 14-day-old artifacts after the
// rename, which means every reader needs BOTH names. That is not something to
// duplicate.
//
// THE CONTRACT
// ------------
//   write  -> new name only. One writer, one file, no dual write.
//   read   -> new name first, fall back to the legacy name.
//
// Why no dual write: during the 14-day retention window a directory would hold
// BOTH names for the same data, and any divergence between the two copies
// becomes a new and much harder-to-diagnose ambiguity than the one being fixed.
// Legacy artifacts age out on their own; the fallback branch is dead code after
// that window and is tracked for removal in the todo.
//
// PLATFORM
// --------
// The main body of every name is byte-identical across platforms; only the
// trailing `-win` / `-mac` / `-linux` differs. A reader must therefore try
// EVERY platform variant (an artifact dir downloaded on any machine can hold
// any of them), while a writer picks exactly one from the platform it runs on.
//
// `linux` is not a desktop platform: it ships a single-file binary, so it has
// no Electron sessions and therefore no ③④. It still files ①②⑥ and ⑤ under
// the same metric numbers — the number comes from the six-metric parent, not
// from how many metrics a platform happens to measure, so a shared status
// board can never see two different metrics wearing one number. Its ⑤ arrives
// in the D3 `sessions` shape rather than this module's flat `rows` (see
// readSessionsView), because Linux's api-only gate has no shell session to
// slice at.
//
// ③④⑤ AND THE LEGACY `sessions.json`
// -----------------------------------
// The split is derived, not invented: `API_DOMAIN_COMPONENTS` (plus the e2e
// window row) names the first-chat rows, and the session `kind` separates
// first from warm. `readSessionsView()` reassembles the three files back into
// the ONE-session-array shape the renderer has always consumed, so the split is
// invisible above this module — the renderer's ⑤ two-round merge (and the F24/
// F27/F28/F29/F30 fixes inside it) needs no change at all.
//
// Pure paths + fs reads/writes only: no judging, no parsing, no printing.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { API_DOMAIN_COMPONENTS } from "./parse-perf-timeline.mjs";

/** Rows that belong to ⑤ first chat: the eight segments PLUS the end-to-end
 * window row every gap reconciles against.
 *
 * `API_DOMAIN_COMPONENTS` is built by filtering PAIRS on `from[0]==="api" &&
 * to[0]==="api"`, and `first-chat-e2e` is itself such a pair — so it is
 * already in the exported list (9 rows, measured). Appending it again here
 * would make it 10 and file the window row twice. */
export const CHAT_ROWS = [...API_DOMAIN_COMPONENTS];

const isChatRow = (component) => CHAT_ROWS.includes(component);

/** Metric ids, in watch order. The leading number IS part of the file name
 * (`perf-1-installer-size-win.json`), so it lives in the id rather than being
 * bolted on at format time: the id and the file name can never drift apart.
 *
 * `history` carries no number on purpose — it is the cross-run chain, not one
 * of the six watched metrics, and numbering it would claim a metric it does not
 * measure.
 *
 * `kind` is the D3 doc `kind` field the writers already emit; it is NOT the
 * file name and is kept stable on purpose (the renderer and the two-strike
 * chain both key off rows, not on this field). */
export const METRIC_IDS = [
  "1-installer-size",
  "2-install-duration",
  "3-cold-start",
  "4-warm-start",
  "5-first-chat",
  "6-uninstall-residue",
  "6-residue-scan-targets",
  "7-prompt-size",
  "history",
];

/**
 * The file-name table. `legacy` is the pre-rename name (a single string, or
 * null for files that never existed under an old name); the new name is
 * derived from the id + platform by `metricFileName`.
 */
const METRICS = {
  "1-installer-size": { kind: "size", legacy: "size.json" },
  "2-install-duration": { kind: "install", legacy: "install.json" },
  // ③④⑤ share ONE legacy name: the split is what this rename is for.
  "3-cold-start": { kind: "cold-start", legacy: "sessions.json" },
  "4-warm-start": { kind: "warm-start", legacy: "sessions.json" },
  "5-first-chat": { kind: "first-chat", legacy: "sessions.json" },
  "6-uninstall-residue": { kind: "uninstall", legacy: "uninstall.json" },
  "6-residue-scan-targets": { kind: "residue-scan-targets", legacy: "smoke-paths.json" },
  // [SD-PERF] 7th metric: prompt characters sent to the model before the first
  // chat's first request. No legacy name — it did not exist before this rename.
  "7-prompt-size": { kind: "prompt-size", legacy: null },
  history: { kind: "history", legacy: "trend.json" },
};

export const PLATFORM_TAGS = ["win", "mac", "linux"];

/** The new name for a metric on one platform. */
export function metricFileName(id, platform) {
  const spec = METRICS[id];
  if (!spec) throw new Error(`perf-metrics-files: unknown metric id "${id}"`);
  if (!PLATFORM_TAGS.includes(platform)) {
    throw new Error(`perf-metrics-files: unknown platform "${platform}" (want ${PLATFORM_TAGS.join(" / ")})`);
  }
  return `perf-${id}-${platform}.json`;
}

/** The platform this process is writing for.
 *
 * `process.platform` is the authority — a host whose platform no reader can
 * place would produce a file nothing can find, so it is refused rather than
 * guessed. `SD_PERF_MACHINE` (the D3 machine tag CI sets, e.g.
 * `windows-latest-x64` / `macos-15-arm64` / `linux-x64`) is the fallback for
 * the one case process.platform cannot answer: a cross-platform driver that
 * knows which machine it is collecting for.
 *
 * Linux is a first-class writer, not a fallback: the binary release job runs
 * `perf-two-strike.mjs` on ubuntu runners, so refusing linux would crash the
 * chain on the very platform main added. */
export function writerPlatform(env = process.env) {
  if (process.platform === "win32") return "win";
  if (process.platform === "darwin") return "mac";
  if (process.platform === "linux") return "linux";
  const tag = String(env.SD_PERF_MACHINE || "").toLowerCase();
  if (tag.includes("win")) return "win";
  if (tag.includes("mac") || tag.includes("darwin") || tag.includes("osx")) return "mac";
  if (tag.includes("linux")) return "linux";
  throw new Error(
    "perf-metrics-files: cannot tell which platform this run is for — " +
      "neither process.platform (win32/darwin/linux) nor SD_PERF_MACHINE names one",
  );
}

/** Every name a reader should try for a metric, newest first.
 *
 * Both platform variants come before the legacy name: a directory carrying a
 * NEW file is new regardless of which platform wrote it, and only when no new
 * file exists at all does the legacy name apply. */
export function readCandidates(id) {
  return [...PLATFORM_TAGS.map((p) => metricFileName(id, p)), METRICS[id].legacy].filter(Boolean);
}

/** The metric id whose file a given file name is (new or legacy), or null.
 * Used to label what a directory actually holds. */
export function metricIdOfFileName(name) {
  for (const id of METRIC_IDS) {
    if (readCandidates(id).includes(name)) return id;
  }
  return null;
}

// --- read -------------------------------------------------------------------

/** Read one metric doc from a dir: new name first, legacy name as fallback.
 *
 * Returns `{ doc, file, legacy }` or null when no candidate exists. A CORRUPT
 * file is NOT null and NOT an error — it comes back as
 * `{ doc: { parseError, path, kind: "corrupt" }, file, legacy }`, which is the
 * exact shape the renderer's `loadJson` has always produced for a bad file.
 * The renderer's F19 rule depends on it: a corrupt gate output is a "not run"
 * with a reason, never a usable document and never a silent pass.
 *
 * `legacy: true` marks a file read through the fallback — the reader may want
 * to say so, and the removal of this branch is tracked as a todo. */
export function readMetricDoc(dir, id) {
  for (const name of readCandidates(id)) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    try {
      return { doc: JSON.parse(readFileSync(path, "utf8")), file: name, path, legacy: name === METRICS[id].legacy };
    } catch (e) {
      return { doc: { parseError: e.message, path, kind: "corrupt" }, file: name, path, legacy: name === METRICS[id].legacy };
    }
  }
  return null;
}

/** Read every metric that exists in a dir. Returns `{ id: {doc, file, legacy} }`
 * for the metrics that are present; absent metrics are simply absent. */
export function readAllMetricDocs(dir) {
  const out = {};
  for (const id of METRIC_IDS) {
    const hit = readMetricDoc(dir, id);
    if (hit) out[id] = hit;
  }
  return out;
}

// --- [SD-PERF] 7th metric: prompt characters ---------------------------------

/** The component name of the ⑦ headline row and its three breakdown rows.
 *
 * The rows reuse the D3 row shape: `durationMs` carries the CHARACTER COUNT
 * (exactly as ① carries MB in it), so every reader that keys off `durationMs`
 * — trend chains, sparklines, the two-strike rows list — sees the number
 * without a new field, while the report layer prints it with unit `chars`.
 * `verdict` is always `observed`: phase 1 is observation only (no numeric
 * line, no hang, no exit-code effect). */
export const PROMPT_SIZE_COMPONENT = "prompt-size";
export const PROMPT_SIZE_PARTS = [
  { component: "prompt-size-system", field: "systemChars", note: "system prompt 字符数（最终 systemPrompt.length）" },
  { component: "prompt-size-history", field: "historyChars", note: "history 字符数（消息列表 JSON.stringify 后的长度）" },
  { component: "prompt-size-tools", field: "toolsChars", note: "tools 字符数（工具定义 JSON.stringify 后的长度）" },
];

/** Build the ⑦ rows from one prompt-size measurement
 * (`{ chars, systemChars, historyChars, toolsChars, messages }`).
 * The breakdown rows sum to the headline by construction. */
export function promptSizeRows(size) {
  const note = `首对话首轮任务请求发出前提示词字符数 = system + history + tools（messages ${size.messages} 条）；仅 hyperbot 后端；一期仅观测，无数值线`;
  return [
    {
      component: PROMPT_SIZE_COMPONENT,
      durationMs: size.chars,
      chars: size.chars,
      systemChars: size.systemChars,
      historyChars: size.historyChars,
      toolsChars: size.toolsChars,
      messages: size.messages,
      verdict: "observed",
      budget: null,
      note,
    },
    ...PROMPT_SIZE_PARTS.map(({ component, field, note: partNote }) => ({
      component,
      durationMs: size[field],
      chars: size[field],
      verdict: "observed",
      budget: null,
      note: partNote,
    })),
  ];
}

// --- ③④⑤: split / reassemble ------------------------------------------------

/** Split a judged-session array into the three metric docs' row sets.
 *
 * A session's rows are partitioned by DOMAIN first (api rows are ⑤'s, whatever
 * session saw the chat) and by session KIND second (the rest is ③ or ④). The
 * e2e window row goes to ⑤ with the eight segments — it IS the ⑤ total.
 *
 * Rows keep their `sessionKind`, so the two-strike key
 * (`machine/sessionKind/component`) is unchanged by the split.
 *
 * @returns {{ coldStart: object[], warmStart: object[], firstChat: object[] }}
 *   row arrays; a metric with no rows is an empty array (the caller decides
 *   whether that means "do not write the file").
 */
export function splitSessionRows(sessions) {
  const out = { coldStart: [], warmStart: [], firstChat: [] };
  for (const s of sessions || []) {
    for (const r of s.rows || []) {      if (isChatRow(r.component)) out.firstChat.push(r);
      else if (s.kind === "warm") out.warmStart.push(r);
      else if (s.kind === "first") out.coldStart.push(r);
      // A session with no kind flag never reaches a file: judgeSession already
      // refuses to guess for those (rows: [] with a note), and dropping an
      // unknown-kind row here keeps that refusal intact rather than filing it
      // under ③ by default.
    }
  }
  return out;
}

/** The ⑤ doc's extra fields beyond `rows`: the accounting ledger.
 *
 * The ledger describes the first-chat window (its parts, their sum, the
 * residual), so it belongs to ⑤ — a cold-start artifact carrying first-chat
 * numbers would be the same "one measurement, two sections" error the renderer's
 * F24 note was written about.
 *
 * `firstChat` is taken from the session that actually judged a chat, and
 * `accounting.failed` carries every failure (both sessions', if both failed) so
 * a red run explains itself without re-deriving it.
 *
 * F3: the gate keeps its accounting verdict at the DOCUMENT level
 * (`doc.accounting.failed`, perf-gate.mjs), and its sessions are
 * `{kind, rows, summary, firstChat?}` — they carry no `accounting` of their
 * own. So the per-session sweep below found nothing on every real run and ⑤
 * always recorded `"accounting": {"failed": []}`: an artifact-only reader got a
 * red `exitCode` with no reason, which is the exact case the field exists for.
 * Measured on a two-round fixture with both `first-chat-run-end` marks removed:
 * `perf-gate --json` exits 1 naming two failures (`reason: incomplete`), while
 * `perf-5-first-chat-*.json` recorded `exitCode: 1` and `accounting.failed: []`.
 *
 * `docFailures` is therefore the authority. The per-session form is kept for
 * any session that ever carries one (a future writer may stamp it there), and
 * the two are merged without duplicating: a document-level failure already
 * names its `session`, so it is not re-indexed. */
export function firstChatLedger(sessions, docFailures) {
  const withLedger = (sessions || []).filter((s) => s && s.firstChat);
  const source = withLedger.find((s) => s.firstChat.complete) ?? withLedger[0] ?? null;
  const perSession = (sessions || []).flatMap((s, session) =>
    (s && s.accounting && Array.isArray(s.accounting.failed) ? s.accounting.failed : [])
      // re-index onto this doc's own session order: the ledger records which
      // SESSION failed, and the session index is only meaningful next to the
      // sessions that produced it.
      .map((f) => ({ ...f, session })),
  );
  const fromDoc = (Array.isArray(docFailures) ? docFailures : []).map((f) => ({ ...f }));
  return {
    ...(source ? { firstChat: source.firstChat } : {}),
    accounting: {
      // The gate's own list already carries `session`, so it rides through
      // unchanged. Per-session entries only add anything a document-level list
      // did not already say; the identity check keeps one failure from being
      // filed twice when a writer stamps it in both places.
      failed: [
        ...fromDoc,
        ...perSession.filter((f) => !fromDoc.some((d) => d.session === f.session && d.reason === f.reason)),
      ],
    },
  };
}

/** Reassemble the three files into the ONE-session-array shape the renderer
 * has always consumed.
 *
 * This is the whole point of doing the split behind a module: `perf-report-html`
 * keeps its session cards, its ⑤ two-round merge, and every fix inside them
 * (F24/F27/F28/F29/F30) without a single change, because what it reads has the
 * shape it has always read. The file layout changed; the data model did not.
 *
 * `parseError` is carried through when any of the three is corrupt, so the
 * renderer's "解析失败" branch still fires with a reason.
 *
 * @returns {{ doc: object|null, parseError: string|null }}
 *   doc is null when none of the three files exists (the "未运行" case).
 */
export function readSessionsView(dir) {
  const cold = readMetricDoc(dir, "3-cold-start");
  const warm = readMetricDoc(dir, "4-warm-start");
  const chat = readMetricDoc(dir, "5-first-chat");

  const corrupt = [cold, warm, chat].filter((h) => h && h.doc && h.doc.parseError);
  if (corrupt.length > 0) {
    // The renderer names the file in its message, so the first corrupt one wins
    // and its file name rides along.
    return { doc: { parseError: corrupt[0].doc.parseError, path: corrupt[0].path, kind: "corrupt", file: corrupt[0].file }, parseError: corrupt[0].doc.parseError };
  }
  if (!cold && !warm && !chat) return { doc: null, parseError: null };

  // LEGACY shape: all three metrics read the SAME `sessions.json`, and that file
  // already IS the session-array view the renderer wants. It needs no
  // reassembly — feeding it through the split would throw its rows away,
  // because the reassembly below reads a per-metric `.rows` this shape has not
  // got. Handing it back whole is also the exact behavior the renderer had
  // before the rename, which is what a legacy read must reproduce.
  //
  // F6: this is the whole-document branch, so it must only run when the dir is
  // purely pre-rename. `sessions.json` is the legacy name of ALL THREE metrics,
  // so a MIXED dir — a leftover `sessions.json` plus even one new file from a
  // later run — made every hit report `legacy: true` and the branch discarded
  // the newer measurement entirely, serving stale numbers as the current run
  // with nothing to warn about. Measured on such a dir (legacy warm 9999 ms
  // alongside new ③ 6167 ms / ④ 1577 ms): the view came back as the legacy doc
  // alone, both new files gone. The writers are all-or-nothing per run, so no
  // CI flow produces the mix today; a manual re-run into a downloaded artifact
  // dir, or an in-place upgrade of a dir already carrying the old layout, does.
  //
  // So: prefer the new layout whenever ANY of the three came from a new-name
  // file. The legacy hit still contributes its scalar fields (machine /
  // generatedAt / log / mode) through `docs` below, because it IS one of the
  // three hits — that keeps a pre-rename pack rendering and lets a partially
  // migrated dir read its newest files.
  const hits = [cold, warm, chat];
  const anyNew = hits.some((h) => h && !h.legacy);
  const legacy = hits.find((h) => h && h.legacy);
  if (!anyNew && legacy && Array.isArray(legacy.doc.sessions)) {
    return { doc: legacy.doc, parseError: null };
  }

  const sessions = [];
  const byKind = { first: null, warm: null };
  const ensure = (kind) => {
    if (!byKind[kind]) {
      byKind[kind] = { kind, rows: [] };
      sessions.push(byKind[kind]);
    }
    return byKind[kind];
  };
  // Rows of one metric doc, in either shape it is written: the flat `rows`
  // the desktop gates emit, or the D3 `sessions[]` array the api-only gate
  // emits. A row from the array keeps its session's kind when it carries none.
  // ⑤ was the first metric read this way (a Linux ⑤ with nine judged rows
  // rendered as 未运行 before it); ③④ need it too, because the same split
  // writes every metric on Linux.
  const rowsOfHit = (hit) => {
    if (!hit || hit.legacy) return [];
    if (Array.isArray(hit.doc.rows)) return hit.doc.rows;
    return (Array.isArray(hit.doc.sessions) ? hit.doc.sessions : [])
      .flatMap((s) => (s?.rows ?? []).map((r) => ({ sessionKind: r.sessionKind ?? s?.kind, ...r })));
  };
  // ③④'s rows carry sessionKind on each row (the writers stamp it); the
  // session object needs the kind too, and when a doc was written without the
  // per-row stamp the doc's own kind is the fallback.
  for (const [hit, kind] of [[cold, "first"], [warm, "warm"]]) {
    if (!hit) continue;
    for (const r of rowsOfHit(hit)) ensure(r.sessionKind || kind).rows.push(r);
  }
  // ⑤'s rows merge into whichever session produced them: the renderer's ⑤ block
  // collects api rows PER session and merges across rounds, so a chat row must
  // land on its own session, not on a synthetic one.
  //
  // TWO SHAPES, ONE METRIC. The desktop gates write ⑤ flat (`rows`, because the
  // split filed it out of the session array); Linux's api-only gate writes the
  // D3 `sessions` array, because it has no Electron shell session to slice at
  // and groups by the chat window's own opening marker instead. Both files are
  // named `perf-5-first-chat-<plat>.json`, so reading only `rows` made a Linux
  // ⑤ with nine judged rows render as 未运行 — a file that exists and measured
  // something, reported as a gate that never ran.
  if (chat) {
    // The D3 fallback is gated on a NEW-name hit. `sessions.json` is the legacy
    // name of all three metrics AND it carries a `sessions` array, so an
    // ungated fallback resurrected the stale run's rows out of a leftover
    // pre-rename file — exactly what the mixed-dir branch above exists to
    // prevent (F6: a leftover sessions.json next to a new-name file must not
    // serve the stale run). A legacy hit contributes only its scalar fields
    // through `docs` below, never its rows.
    const chatRows = !chat.legacy && Array.isArray(chat.doc.sessions)
      ? chat.doc.sessions.flatMap((s) => (s?.rows ?? []).map((r) => ({ sessionKind: r.sessionKind ?? s?.kind, ...r })))
      : chat.doc.rows || [];
    for (const r of chatRows) ensure(r.sessionKind || "first").rows.push(r);
    // The ledger rides on the session that judged the chat — the renderer looks
    // for a session whose firstChat is complete (see acctSource there). The
    // desktop shape carries it on the doc; the D3 shape carries one per session.
    // Same gate as the rows: a legacy document's ledger belongs to the stale run.
    const ledger = !chat.legacy
      ? chat.doc.firstChat ?? (chat.doc.sessions ?? []).find((s) => s?.firstChat)?.firstChat
      : null;
    if (ledger) {
      const owner = sessions.find((s) => s.kind === (chat.doc.ledgerSessionKind || "first")) ?? sessions[0];
      if (owner) owner.firstChat = ledger;
    }
  }
  // session-level note: preserved when a writer stamped one on the doc.
  for (const [hit, kind] of [[cold, "first"], [warm, "warm"]]) {
    if (hit && hit.doc.note) {
      const owner = sessions.find((s) => s.kind === kind);
      if (owner) owner.note = hit.doc.note;
    }
  }

  // machine/generatedAt/exitCode come from whichever doc carries them — the
  // renderer's banner and the two-strike chain read these off the view.
  const docs = [cold, warm, chat].filter(Boolean).map((h) => h.doc);
  const pick = (field) => docs.map((d) => d[field]).find((v) => v !== undefined && v !== null);
  return {
    doc: {
      machine: pick("machine") ?? "unknown",
      generatedAt: pick("generatedAt") ?? null,
      log: pick("log") ?? null,
      mode: pick("mode") ?? null,
      toleranceRatio: pick("toleranceRatio") ?? null,
      budgetSource: pick("budgetSource") ?? null,
      // [SD-PERF] G9: the api gate stamps agentBackend (read from /health's
      // agentExecutor on Linux); the renderer reads it as a backend source
      // when neither the size doc nor the smoke hand-off carries one.
      agentBackend: pick("agentBackend") ?? null,
      sessions,
      exitCode: pick("exitCode") ?? null,
    },
    parseError: null,
  };
}

// --- write ------------------------------------------------------------------

/** Write one metric doc under its NEW name (never the legacy name).
 *
 * The platform is resolved from this process; pass `platform` explicitly only
 * when a driver writes on behalf of another machine. Creates the dir when
 * needed. Returns the file name written.
 *
 * Best-effort is the CALLER's decision, not this function's: the gates treat an
 * unwritable metrics dir as a collection problem, not a verdict, so they wrap
 * this in their own try/catch and keep going. */
export function writeMetricDoc(dir, id, doc, platform = writerPlatform()) {
  const name = metricFileName(id, platform);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(doc, null, 2) + "\n");
  return name;
}

/** The D3 doc skeleton every writer fills in. Keeps `kind` stable per metric so
 * a consumer reading rows never has to branch on the file name. */
export function metricDoc(id, { machine, rows, exitCode, generatedAt, ...rest }) {
  return {
    machine: machine || "unknown",
    generatedAt: generatedAt || new Date().toISOString(),
    kind: METRICS[id].kind,
    ...rest,
    rows,
    exitCode,
  };
}

export { METRICS as METRIC_SPECS, isChatRow };
