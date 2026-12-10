// read-perf-budget.cjs - read a hang budget out of perf-budget.json.
//
// WHY THIS FILE EXISTS: perf-smoke-win.ps1 used inline `node -e '<js>'` to read
// the budget, and PowerShell 5.1 does not preserve that JS as one argument --
// the quotes are stripped before the native call, so node receives a mangled
// evaluation string (measured on 5.1.26100.9818: the array literal loses its
// quotes and node reports either "Unexpected token ','" as ESM or
// "warmup is not defined"). The smoke then dies with "cannot read the budget
// file" and never measures the first chat -- a tooling failure that looks like
// a broken chat chain. A script file sidesteps argument quoting entirely.
//
// Usage:
//   node scripts/read-perf-budget.cjs chat-bound  <perf-budget.json>  -> sum of the 8 first-chat hangMs
//   node scripts/read-perf-budget.cjs warmup-done <perf-budget.json>  -> warm session warmup-done hangMs
//   node scripts/read-perf-budget.cjs first-chat-bound <perf-budget.json> -> first-chat-e2e hangMs (absent -> 0)
const { readFileSync } = require("node:fs");

const FIRST_CHAT_SEGMENTS = [
  "run-enqueue", "run-schedule", "agent-build", "skills-list",
  "skills-import", "model-dispatch", "first-byte", "recording-done",
];

const [mode, budgetPath] = process.argv.slice(2);
if (!mode || !budgetPath) {
  console.error("usage: read-perf-budget.cjs <chat-bound|warmup-done|first-chat-bound> <perf-budget.json>");
  process.exit(2);
}

// The budget path rides ARGV (process.argv[2]), never the JS source: an
// embedded Windows path reaches node as require("C:\Users\...") where \U \p \t
// are illegal escapes (F55). This file is the F71b replacement for the inline
// `node -e` form, which PowerShell 5.1 mangles by stripping its quotes.
let doc;
try {
  doc = JSON.parse(readFileSync(budgetPath, "utf8"));
} catch (e) {
  console.error(`read-perf-budget: cannot read ${budgetPath}: ${e.message}`);
  process.exit(2);
}

const sessions = doc.sessions || {};
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

let value = 0;
if (mode === "chat-bound") {
  const first = sessions.first || {};
  value = FIRST_CHAT_SEGMENTS.reduce((sum, c) => sum + num((first[c] || {}).hangMs), 0);
} else if (mode === "warmup-done") {
  value = num((sessions.warm || {})["warmup-done"] && (sessions.warm || {})["warmup-done"].hangMs);
} else if (mode === "first-chat-bound") {
  // Issue #2131: the window carries its own budget; absent means the build
  // predates the window marker, and the caller decides what that implies.
  value = num((sessions.first || {})["first-chat-e2e"] && (sessions.first || {})["first-chat-e2e"].hangMs);
} else {
  console.error(`read-perf-budget: unknown mode '${mode}'`);
  process.exit(2);
}

console.log(value);
