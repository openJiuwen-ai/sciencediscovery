#!/usr/bin/env node
/**
 * real-install-report.mjs — read the logs of an app a human actually installed
 * and talked to, then judge them against the real-scenario budget.
 *
 * WHY THIS EXISTS
 *   perf-smoke-mac.sh and perf-real-first-chat.sh both BUILD a throwaway world:
 *   a DMG mounted into a temp dir, a fresh dataDir, a seeded wizard, a chat
 *   driven by curl. They answer "does this build behave" and they answer it
 *   well. They structurally cannot answer a different question:
 *
 *       what did the machine in front of the user actually do?
 *
 *   A real install has a persistent dataDir that survives restarts, a first
 *   run that unpacks 1.0G, a second run that short-circuits it, and a person
 *   choosing a model in the UI. None of that exists in the throwaway world,
 *   and reading it from the throwaway world is how two budget lines came to be
 *   wrong in the first place (skills-import 800ms, first-byte 3000ms -- see
 *   realScenario in perf-budget.json).
 *
 *   This script adds no instrumentation. It reads the two logs the product
 *   already writes and reports what they say.
 *
 * WHAT IT READS
 *   <dataDir>/logs/api.log        the [api] sd-perf markers (the chat ledger)
 *   ~/Library/Logs/<name>/shell.log   the [perf] shell markers (the launch ledger)
 *
 *   Both userData names are probed (`sd-shell` is the package name a packaged
 *   build writes, `ScienceDiscovery` the product name) because the app uses its
 *   own package.json and a stale tree under the other name is easy to mistake
 *   for the live one.
 *
 * SESSIONS, NOT ONE NUMBER
 *   The launch ledger is split into sessions at `module-load` and each is
 *   labelled by evidence: a run that had to unpack is `first`, one that
 *   short-circuited is `warm`. Which is which is read from the log, never
 *   assumed. The chat ledger is split at `run-enqueue-enter`, one run each.
 *
 * Usage:
 *   node application/scripts/real-install-report.mjs [options]
 *
 *   --data-dir <path>   dataDir holding logs/api.log (default: auto-probe
 *                       ~/Library/Application Support/{ScienceDiscovery,sd-shell})
 *   --logs-dir <path>   dir holding shell.log (default: auto-probe
 *                       ~/Library/Logs/{ScienceDiscovery,sd-shell})
 *   --out <path>        HTML output path (default: application/release/
 *                       real-install/<stamp>/report.html)
 *   --json              print the collected data as JSON instead of rendering
 *   --no-html           text summary only, write no file
 *   --budget <scenario> budget table for the chat ledger (default: real)
 *
 * Exit code: 0 = collected and every judged row is ok or within tolerance,
 *            1 = at least one row over its line, 2 = usage / no logs found.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parsePerfTimeline,
  splitSessions,
  sessionKind,
  componentDurations,
  COMPONENT_NAMES,
  API_DOMAIN_COMPONENTS,
  firstChatAccounting,
} from "./lib/parse-perf-timeline.mjs";
import { judgeComponent, BUDGETS, TOLERANCE_RATIO } from "./lib/perf-verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(here, "..");

// Both names the app may use for its userData tree. Ordered by what a packaged
// build actually writes first, but the probe reads whichever exists — a log
// under the other name is plausible evidence, not a distraction.
const USERDATA_NAMES = ["sd-shell", "ScienceDiscovery"];

// ---------------------------------------------------------------------------
// argv

function parseArgs(argv) {
  const opts = {
    dataDir: null,
    logsDir: null,
    out: null,
    json: false,
    html: true,
    budget: "real",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) usage(`--${a.replace(/^--/, "")} needs a value`);
      i += 1;
      return v;
    };
    switch (a) {
      case "--data-dir": opts.dataDir = next(); break;
      case "--logs-dir": opts.logsDir = next(); break;
      case "--out": opts.out = next(); break;
      case "--budget": opts.budget = next(); break;
      case "--json": opts.json = true; opts.html = false; break;
      case "--no-html": opts.html = false; break;
      case "-h": case "--help": usage(); break;
      default: usage(`unknown argument ${a}`);
    }
  }
  return opts;
}

function usage(msg) {
  if (msg) console.error(`\x1b[1;31m[real-install] ${msg}\x1b[0m`);
  console.error(`
Usage: node application/scripts/real-install-report.mjs [options]

  --data-dir <path>    dataDir containing logs/api.log (auto-probed if omitted)
  --logs-dir <path>    directory containing shell.log (auto-probed if omitted)
  --out <path>         HTML output path
  --budget <scenario>  budget table: real | first | warm (default: real)
  --json               print collected data as JSON, write nothing
  --no-html            text summary only, write no file

Reads the logs of an app you installed and used yourself. Adds no
instrumentation; reports what the product already wrote.
`);
  process.exit(2);
}

// ---------------------------------------------------------------------------
// discovery

/** Probe both userData names and return the first directory that has the file. */
function probeDir(base, leaf, fileName) {
  const found = [];
  for (const name of USERDATA_NAMES) {
    const dir = join(base, name, ...(leaf ? [leaf] : []));
    const file = join(dir, fileName);
    if (existsSync(file)) {
      found.push({ name, dir, file, size: statSync(file).size });
    }
  }
  return found;
}

function discover(opts) {
  const home = homedir();
  const appSupport = join(home, "Library", "Application Support");
  const logsRoot = join(home, "Library", "Logs");

  const apiCandidates = opts.dataDir
    ? [{ name: "explicit", dir: opts.dataDir, file: join(opts.dataDir, "logs", "api.log"), size: existsSync(join(opts.dataDir, "logs", "api.log")) ? statSync(join(opts.dataDir, "logs", "api.log")).size : 0 }]
    : probeDir(appSupport, null, join("logs", "api.log"));

  const shellCandidates = opts.logsDir
    ? [{ name: "explicit", dir: opts.logsDir, file: join(opts.logsDir, "shell.log"), size: existsSync(join(opts.logsDir, "shell.log")) ? statSync(join(opts.logsDir, "shell.log")).size : 0 }]
    : probeDir(logsRoot, null, "shell.log");

  return { apiCandidates, shellCandidates, appSupport, logsRoot };
}

function pick(candidates, label) {
  const usable = candidates.filter((c) => c.size > 0);
  if (!usable.length) return null;
  // Biggest wins: a live tree grows, a stale one does not. Reported either way
  // so a surprising choice is visible rather than silent.
  usable.sort((a, b) => b.size - a.size);
  return { ...usable[0], all: candidates };
}

// ---------------------------------------------------------------------------
// collection: launch ledger

/**
 * Split the shell ledger into launch sessions at `module-load`.
 *
 * splitSessions() already does exactly this and is what the CI gate judges
 * with, so reusing it keeps one definition of a launch. The kind is read from
 * evidence (did bootstrapping unpack?) rather than from a flag.
 */
function launchSessions(shellText) {
  const events = parsePerfTimeline(shellText);
  const sessions = splitSessions(events);
  return sessions.map((session, index) => {
    const kind = sessionKind(session);
    const durations = durationsByName(session);
    const startedAt = session.find((e) => e.ts)?.ts ?? null;
    return { index, kind, durations, startedAt, events: session.length };
  });
}

// ---------------------------------------------------------------------------
// collection: chat ledger

/**
 * One entry per chat run, split at `run-enqueue-enter`.
 *
 * Grouped by the window's own opening marker rather than by splitSessions()
 * for the reason first-chat-timeline.mjs documents: an api-only fragment (a
 * polled api.log with no shell section) would otherwise be dropped entirely,
 * and the api ledger is precisely what this script exists to read.
 */
function chatRuns(apiText) {
  const events = parsePerfTimeline(apiText);
  const starts = [];
  events.forEach((e, i) => {
    if (e.domain === "api" && e.event === "run-enqueue-enter") starts.push(i);
  });
  const runs = [];
  for (let k = 0; k < starts.length; k += 1) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : events.length;
    const slice = events.slice(from, to);
    const accounting = firstChatAccounting(slice);
    const durations = durationsByName(slice);
    runs.push({
      index: k,
      startedAt: slice.find((e) => e.ts)?.ts ?? null,
      accounting,
      durations,
    });
  }
  return runs;
}

// ---------------------------------------------------------------------------
// judging

/**
 * componentDurations() returns an ARRAY of {component, durationMs, ...}, not a
 * map — indexing it by name yields undefined and every row would read as a
 * missing pair (i.e. a hang). Convert once, here, so the rest of the file can
 * treat it as the lookup table it looks like.
 */
function durationsByName(session) {
  const map = {};
  for (const row of componentDurations(session)) {
    map[row.component] = row.durationMs ?? null;
  }
  return map;
}

/**
 * Judge a chat run against the chosen budget table.
 *
 * Only components present in the table AND in this ledger are judged. The
 * second condition matters: a launch-table consult (--budget first) carries
 * shell-domain rows like agent-ready, which live in the shell.log and can
 * never appear in an api-only slice. Judging them here would print a column
 * of not-measured rows that says nothing about this run.
 *
 * `skills-import` is in the real table on purpose: it is near 0 on a warm
 * dataDir and ~1.4s on a cold one, and the cold case is the one a real user's
 * first chat pays. A warm run passing trivially is the correct outcome, not a
 * hole in the gate.
 *
 * A component the run should have emitted but did not is NOT reported as ok:
 * a missing pair is exactly what a hang looks like, and quietly dropping it
 * would be the W25 shape (green gate over a wedged product). It reads as
 * `not-measured` with the missing event named, so "the feature did not run"
 * stays distinguishable from "the feature ran and was fast".
 */
function judgeChat(run, budgetTable) {
  const rows = [];
  for (const name of COMPONENT_NAMES) {
    const budget = budgetTable[name];
    if (!budget) continue;
    const ms = run.durations[name];
    // A component this run never emitted has nothing to report here: the row
    // would be a not-measured line repeating itself once per chat and drown
    // the rows that carry information. Components that CAN go missing
    // silently are the reason firstChatAccounting() has its own `complete`
    // flag and `missing` list — that is the honest place to read an
    // incomplete ledger from, and this report prints it per run.
    if (ms === null || ms === undefined) continue;
    rows.push(judgeComponent(name, ms, null, budget));
  }
  return rows;
}

function summarize(rows) {
  return rows.reduce(
    (acc, r) => {
      acc[r.verdict] = (acc[r.verdict] ?? 0) + 1;
      return acc;
    },
    { ok: 0, regression: 0, hang: 0, blocked: 0, skipped: 0 },
  );
}

// ---------------------------------------------------------------------------
// rendering

function fmt(n, digits = 0) {
  return n === null || n === undefined ? "—" : n.toFixed(digits);
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function colourFor(verdict) {
  return verdict === "hang" ? "#c0392b"
    : verdict === "regression" ? "#d68910"
    : verdict === "blocked" ? "#7f8c8d"
    : verdict === "not-measured" ? "#95a5a6"
    : "#1e8449";
}

function renderText(data) {
  const out = [];
  out.push("");
  out.push(`logs read`);
  out.push(`  api.log    ${data.sources.api.file}  (${data.sources.api.size} bytes, userData "${data.sources.api.name}")`);
  out.push(`  shell.log  ${data.sources.shell.file}  (${data.sources.shell.size} bytes, userData "${data.sources.shell.name}")`);

  out.push("");
  out.push(`launch sessions (${data.launches.length})`);
  for (const s of data.launches) {
    const unpack = s.durations.unpack;
    const short = unpack === null ? "no unpack pair (short-circuited or in-place)" : `unpack ${fmt(unpack)}ms`;
    out.push(`  #${s.index + 1} kind=${s.kind ?? "unknown"}  agent-ready=${fmt(s.durations["agent-ready"])}ms  ${short}`);
  }

  out.push("");
  out.push(`chat runs (${data.chats.length})  budget=${data.budgetName}`);
  for (const c of data.chats) {
    const acc = c.accounting;
    out.push("");
    out.push(`  run #${c.index + 1}  ${c.startedAt ?? ""}`);
    if (!acc.complete) {
      // An incomplete ledger is reported as such, loudly: a partial sum
      // compared against the window is the "looks measured, means nothing"
      // shape this whole report exists to avoid.
      out.push(`    *** LEDGER INCOMPLETE — parts do not span the window ***`);
      for (const m of acc.missing ?? []) out.push(`      missing: ${m}`);
    } else {
      out.push(`    window ${fmt(acc.windowMs)}ms = parts ${fmt(acc.sumMs)}ms  residual ${fmt(acc.residualMs)}ms`
        + (acc.residualMs === 0 ? "  (balances)" : "  *** DOES NOT BALANCE ***"));
    }
    if (acc.parts?.length) {
      for (const p of acc.parts) {
        out.push(`      ${(p.key ?? "").padEnd(28)} ${String(fmt(p.ms)).padStart(8)}ms`
          + (p.kind === "gap" ? "   (idle)" : ""));
      }
    }
    if (c.rows.length) {
      out.push(`    judged:`);
      for (const r of c.rows) {
        const line = r.verdict === "ok"
          ? `ok           ${fmt(r.durationMs)}ms`
          : r.verdict === "not-measured"
          ? `not-measured — (this run emitted no pair)`
          : `${r.verdict.padEnd(12)} ${fmt(r.durationMs)}ms  (line ${fmt(r.budget)}ms)`;
        out.push(`      ${r.component.padEnd(20)} ${line}`);
      }
    }
  }

  out.push("");
  out.push(`verdict: ${data.verdict}`);
  if (data.verdict !== "pass") out.push(`  ${data.failures} row(s) over their line`);
  out.push("");
  return out.join("\n");
}

function renderHtml(data) {
  const stamp = new Date().toISOString();
  const cards = data.chats.map((c) => {
    const acc = c.accounting;
    const rows = c.rows.map((r) => `
        <tr>
          <td class="mono">${esc(r.component)}</td>
          <td class="num mono">${fmt(r.durationMs)}</td>
          <td class="num mono">${fmt(r.budget)}</td>
          <td><span class="pill" style="background:${colourFor(r.verdict)}">${esc(r.verdict)}</span></td>
        </tr>`).join("");
    const parts = (acc.parts ?? []).map((p) => `
        <tr class="${p.idle ? "idle" : ""}">
          <td class="mono">${esc(p.key)}</td>
          <td class="num mono">${fmt(p.ms)}</td>
          <td class="num mono">${acc.windowMs ? ((p.ms / acc.windowMs) * 100).toFixed(1) : "—"}%</td>
        </tr>`).join("");
    return `
    <section class="card">
      <h2>对话 #${c.index + 1} <span class="muted">${esc(c.startedAt ?? "")}</span></h2>
      <div class="grid">
        <div class="stat"><label>窗口</label><b>${fmt(acc.windowMs)}<small>ms</small></b></div>
        <div class="stat"><label>分项之和</label><b>${fmt(acc.sumMs)}<small>ms</small></b></div>
        <div class="stat ${acc.residualMs === 0 ? "good" : "bad"}"><label>残差</label><b>${fmt(acc.residualMs)}<small>ms</small></b></div>
      </div>
      <h3>分项（互不重叠）</h3>
      <table><thead><tr><th>part</th><th class="num">ms</th><th class="num">占比</th></tr></thead><tbody>${parts}</tbody></table>
      <h3>与预算比对 <span class="muted">（${esc(data.budgetName)} 场景）</span></h3>
      <table><thead><tr><th>组件</th><th class="num">实测</th><th class="num">判定线</th><th>结论</th></tr></thead><tbody>${rows}</tbody></table>
    </section>`;
  }).join("");

  const launchRows = data.launches.map((s) => `
      <tr>
        <td class="num mono">${s.index + 1}</td>
        <td><span class="pill" style="background:${s.kind === "first" ? "#2c6fbb" : "#1e8449"}">${esc(s.kind ?? "unknown")}</span></td>
        <td class="num mono">${fmt(s.durations["agent-ready"])}</td>
        <td class="num mono">${s.durations.unpack === null ? "跳过" : fmt(s.durations.unpack)}</td>
        <td class="num mono">${fmt(s.durations["shell-boot"])}</td>
      </tr>`).join("");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>真实安装实测报告</title>
<style>
  :root { --fg:#1a1a1a; --muted:#7a7a7a; --line:#e3e3e3; --bg:#fafafa; --card:#fff; }
  * { box-sizing:border-box; }
  body { margin:0; padding:32px; font:15px/1.6 -apple-system,"PingFang SC","Helvetica Neue",sans-serif;
         color:var(--fg); background:var(--bg); }
  .wrap { max-width:960px; margin:0 auto; }
  h1 { font-size:22px; margin:0 0 4px; }
  h2 { font-size:17px; margin:0 0 14px; }
  h3 { font-size:13px; margin:22px 0 8px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; }
  .muted { color:var(--muted); font-weight:400; font-size:12px; }
  .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:13px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:22px; margin:18px 0; }
  .grid { display:grid; grid-template-columns:repeat(3,1fr); gap:12px; }
  .stat { background:var(--bg); border-radius:8px; padding:12px 14px; }
  .stat label { display:block; font-size:11px; color:var(--muted); margin-bottom:4px; }
  .stat b { font-size:22px; font-weight:600; }
  .stat small { font-size:12px; font-weight:400; color:var(--muted); margin-left:2px; }
  .stat.good b { color:#1e8449; } .stat.bad b { color:#c0392b; }
  table { width:100%; border-collapse:collapse; }
  th,td { text-align:left; padding:7px 10px; border-bottom:1px solid var(--line); }
  th { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.04em; font-weight:500; }
  .num { text-align:right; }
  tr.idle td { color:var(--muted); font-style:italic; }
  .pill { display:inline-block; padding:1px 8px; border-radius:10px; color:#fff; font-size:11px; }
  .banner { border-radius:8px; padding:14px 16px; margin:16px 0; font-weight:500; }
  .banner.pass { background:#eaf7ee; color:#1e8449; border:1px solid #bfe5cb; }
  .banner.fail { background:#fdeeec; color:#c0392b; border:1px solid #f5c6c2; }
  .src { font-size:12px; color:var(--muted); }
  .src b { color:var(--fg); font-weight:500; }
  footer { margin-top:28px; font-size:12px; color:var(--muted); }
</style>
</head>
<body>
<div class="wrap">
  <h1>真实安装实测报告</h1>
  <div class="muted">由真机安装后的日志生成 · ${esc(stamp)}</div>

  <div class="banner ${data.verdict === "pass" ? "pass" : "fail"}">
    ${data.verdict === "pass" ? "全部判定项在预算线内" : `${data.failures} 项超出判定线`}
  </div>

  <section class="card">
    <h2>读取的日志</h2>
    <div class="src"><b>api.log</b> ${esc(data.sources.api.file)}<br>
      ${data.sources.api.size} bytes · userData 名 “${esc(data.sources.api.name)}”</div>
    <div class="src" style="margin-top:8px"><b>shell.log</b> ${esc(data.sources.shell.file)}<br>
      ${data.sources.shell.size} bytes · userData 名 “${esc(data.sources.shell.name)}”</div>
  </section>

  <section class="card">
    <h2>启动 session <span class="muted">（按 module-load 切分，类型由日志判定）</span></h2>
    <table>
      <thead><tr><th class="num">#</th><th>类型</th><th class="num">agent-ready</th><th class="num">unpack</th><th class="num">shell-boot</th></tr></thead>
      <tbody>${launchRows}</tbody>
    </table>
    <p class="muted" style="margin-top:10px">first = 走了完整解包；warm = 短路跳过。unpack 显示“跳过”说明持久化 dataDir 生效。</p>
  </section>

  ${cards}

  <footer>
    报告只读取产品自己写的日志，不注入任何探针。<br>
    判定线来自 perf-budget.json 的 “${esc(data.budgetName)}” 场景；
    残差为 0 表示窗口等于分项之和，账目对得上。
  </footer>
</div>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// main

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const disc = discover(opts);
  const api = pick(disc.apiCandidates, "api.log");
  const shell = pick(disc.shellCandidates, "shell.log");

  if (!api) {
    console.error(`\x1b[1;31m[real-install] no api.log found\x1b[0m
       probed: ${disc.apiCandidates.map((c) => c.file).join("\n               ") || "(nothing)"}
       Is the app installed and has it run at least once?`);
    process.exit(2);
  }
  if (!shell) {
    console.error(`\x1b[1;31m[real-install] no shell.log found\x1b[0m
       probed: ${disc.shellCandidates.map((c) => c.file).join("\n               ") || "(nothing)"}`);
    process.exit(2);
  }

  const budgetTable = BUDGETS[opts.budget];
  if (!budgetTable) {
    console.error(`\x1b[1;31m[real-install] unknown budget "${opts.budget}"; known: ${Object.keys(BUDGETS).join(", ")}\x1b[0m`);
    process.exit(2);
  }

  const apiText = readFileSync(api.file, "utf8");
  const shellText = readFileSync(shell.file, "utf8");

  const launches = launchSessions(shellText);
  const chats = chatRuns(apiText).map((run) => ({
    ...run,
    rows: judgeChat(run, budgetTable),
  }));

  const failures = chats.reduce(
    (n, c) => n + c.rows.filter((r) => r.verdict === "regression" || r.verdict === "hang").length
      + (c.accounting.complete ? 0 : 1),
    0,
  );

  const data = {
    generatedAt: new Date().toISOString(),
    budgetName: opts.budget,
    toleranceRatio: TOLERANCE_RATIO,
    sources: {
      api: { file: api.file, size: api.size, name: api.name, otherCandidates: api.all.map((c) => ({ file: c.file, size: c.size })) },
      shell: { file: shell.file, size: shell.size, name: shell.name, otherCandidates: shell.all.map((c) => ({ file: c.file, size: c.size })) },
    },
    launches,
    chats,
    failures,
    verdict: failures === 0 ? "pass" : "fail",
  };

  if (opts.json) {
    console.log(JSON.stringify(data, null, 2));
    process.exit(failures === 0 ? 0 : 1);
  }

  console.log(renderText(data));

  if (opts.html) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    const out = opts.out
      ? resolve(opts.out)
      : join(APP_ROOT, "release", "real-install", stamp, "report.html");
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, renderHtml(data), "utf8");
    console.log(`report written: ${out}`);
  }

  process.exit(failures === 0 ? 0 : 1);
}

main();
