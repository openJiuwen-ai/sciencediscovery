// --- the mac smoke's round 0 + Hyperbot fixture + idle-wait wiring ---------
//
// The win twin's six-metric guard (#2584, #2603) measures a THIRD round on
// macOS's log shape: round 0, the no-user-data cold start (wizard launch,
// click 「下一步」 -> the model-config page paints). The mac smoke had two
// rounds only, and CI therefore reported NEITHER cold start on the card the
// owner reads (③ needs round 0's screen=setup paint, ③-with-data needs
// round 1's catalog seed). This file pins the mac translation of what the
// win smoke's perf-smoke-wizard-round.test.mjs pins for the .ps1:
//
//   - round 0 produces BOTH preconditions of the no-user-data span (no
//     wizard-state.json + an empty-catalog data dir of its own);
//   - the click goes through click-wizard-next.mjs over CDP — the renderer's
//     own handler, the span a person with a stopwatch would time;
//   - round 0's data dir rides SCIENCE_DISCOVERY_DATA_DIR (prefill), never
//     the real user dir;
//   - round 1 re-seeds its log offsets so round 0's AGENT-READY cannot be
//     mistaken for its own;
//   - round 0's delta is prepended to the judged log;
//   - the Hyperbot fixture follows the win branch order (external URL first,
//     bundled runtime, then the stub, then none), the stub gets killed in
//     cleanup before the idle wait, and the four SCIENCE_AGENT_HYPERBOT_*
//     values reach the app's launch env despite env -i;
//   - cleanup runs the P-009 idle wait AFTER the app/stub kills, remembering
//     the failure instead of throwing (the finally shape);
//   - the idle-wait script itself takes the path by env, never argv (F16).
//
// These are static pins plus behavioural cases that EXECUTE the bash
// helpers; the full .app launch happens only on the macOS packaging runner.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const appRoot = resolve(here, "..");
const macPath = join(appRoot, "scripts", "perf-smoke-mac.sh");
const idlePath = join(appRoot, "scripts", "perf-wait-install-idle-mac.sh");
const residuePath = join(appRoot, "scripts", "perf-6-uninstall-residue-mac.sh");
const ciPath = join(appRoot, "..", ".github", "workflows", "ci.yml");

const mac = readFileSync(macPath, "utf8");
const idle = readFileSync(idlePath, "utf8");
const residue = readFileSync(residuePath, "utf8");
const ci = readFileSync(ciPath, "utf8");
const clicker = readFileSync(join(appRoot, "scripts", "click-wizard-next.mjs"), "utf8");

/** Source with whole-line comments removed — see the win twin's rationale. */
const stripComments = (src) =>
  src
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

const macCode = stripComments(mac);
const idleCode = stripComments(idle);

/** The slice of the mac smoke from the round-0 guard to round 1's seeding. */
function round0() {
  const start = macCode.indexOf('if [ "${SD_SMOKE_NO_WIZARD_ROUND:-0}" != "1" ]; then');
  const end = macCode.indexOf('seed_wizard_done "$DATA_DIR"');
  assert.ok(mac.includes("--- round 0: the no-user-data cold start"), "the smoke still has a round 0");
  assert.ok(start > 0, "round 0 still has its guard");
  assert.ok(end > start, "round 1 still seeds the wizard-done state after round 0");
  return macCode.slice(start, end);
}

test("round 0 exists and is skipped by an env switch, not by deleting the code", () => {
  const body = round0();
  assert.match(mac, /SD_SMOKE_NO_WIZARD_ROUND/, "round 0 has an opt-out env var");
  // The whole round must sit inside that guard.
  const ifIdx = body.indexOf("if [ ");
  assert.ok(ifIdx === 0, "the guard opens the round block");
});

test("round 0 produces BOTH preconditions of the no-user-data span", () => {
  const body = round0();
  // precondition 1: the real wizard-state.json is REMOVED, so the wizard
  // opens at all (backups were taken earlier; the EXIT trap restores).
  assert.match(body, /rm -f "\$AS_DIR\/\$NAME\/wizard-state\.json"/,
    "round 0 removes the real wizard state so the wizard opens");
  // precondition 2: a data dir of its own, so the catalog is EMPTY and the
  // SPA lands on the model-config page (setup) — sharing round 1's dir
  // would share its seeded catalog and boot to the workspace instead.
  assert.match(body, /W0_DATA_DIR="\$SMOKE_DIR\/data-w0"/,
    "round 0 has its own data dir under the smoke dir");
  // and it is never seeded with a catalog (only round 1 is):
  const w0Slice = body.slice(body.indexOf("W0_DATA_DIR"), body.indexOf("click-wizard-next"));
  assert.doesNotMatch(w0Slice, /seed_catalog/,
    "round 0's data dir is NOT seeded — the empty catalog is the point");
});

test("round 0's click goes through click-wizard-next.mjs over CDP, never a cheaper route", () => {
  const body = round0();
  // The CDP port rides the launch (win's shape) and the clicker is invoked
  // with it. A failure is NOT fatal (the row reads skipped, not hang).
  assert.match(body, /--remote-debugging-port="\$W0_PORT"/,
    "round 0 launches with the CDP debugging port");
  assert.match(body, /node "\$SCRIPT_DIR\/click-wizard-next\.mjs" "\$W0_PORT"/,
    "the click is produced by click-wizard-next.mjs");
  assert.match(body, /round 0: the Next click was not delivered/,
    "a failed click is reported, not fatal");
  // The three refused routes stay refused (see click-wizard-next.mjs for the
  // full argument): no osascript, no synthetic keyboard event, no direct IPC
  // call. Asserting the absence of the exact commands a future edit might
  // reach for:
  assert.doesNotMatch(body, /osascript/,
    "no osascript GUI scripting — coordinates and accessibility permissions are not on a runner");
  assert.doesNotMatch(body, /wizard-confirm-dir"\)/,
    "no direct IPC invocation of the confirm handler — it would skip the renderer's own guard");
  // The clicker itself still drives the renderer's own element handler.
  assert.match(clicker, /document\.getElementById\("next"\)\.click\(\)/,
    "click-wizard-next.mjs still clicks the button element itself");
});

test("round 0's data dir rides SCIENCE_DISCOVERY_DATA_DIR (prefill), never the real user dir", () => {
  const body = round0();
  assert.match(body, /SCIENCE_DISCOVERY_DATA_DIR=\$W0_DATA_DIR/,
    "the data dir is handed to the page as the prefilled default (wizard-data-dir.ts reads it first)");
  // the win twin's rule: the env seed belongs to THIS launch only — it must
  // not be exported for the rest of the run.
  assert.doesNotMatch(body, /export SCIENCE_DISCOVERY_DATA_DIR/,
    "the env seed is per-launch, never exported");
});

test("round 0 waits for UI-PAINTED then the in-flight pairs before the kill (in the win twin's order)", () => {
  const body = round0();
  // order: UI-PAINTED wait -> jw IS-UP (bounded by the jw-ready budget,
  // nothing-spawned breaks early) -> warmup 200 -> sidecars -> tree kill.
  const paintedAt = body.indexOf("W0_STATE=\"painted\"");
  const jwAt = body.indexOf('w0_delta_grep \'jw IS-UP\'');
  const warmAt = body.indexOf("w0_delta_grep '\\[warmup\\] first-chat .*-> 200'");
  const mgAt = body.indexOf("w0_delta_grep -E 'stack (memory-graph-healthy|memory-graph-skipped)'");
  const killAt = body.indexOf('kill_app_tree "$APP_PID"');
  for (const [name, at] of [["UI-PAINTED", paintedAt], ["jw IS-UP", jwAt], ["warmup", warmAt], ["sidecar mg", mgAt], ["tree kill", killAt]]) {
    assert.ok(at > 0, `round 0 waits for ${name}`);
  }
  assert.ok(paintedAt < jwAt && jwAt < warmAt && warmAt < mgAt && mgAt < killAt,
    "the waits run in the win twin's order: paint -> jw -> warmup -> sidecars -> kill");
  // nothing-spawned breaks the jw wait (a package with no jw runtime must
  // not burn the window)
  assert.match(body, /w0_delta_grep 'jw spawn-jw-app' \|\| break/,
    "the jw wait breaks when nothing spawned jw");
});

test("round 0's delta is captured and prepended to the judged log", () => {
  const body = round0();
  assert.match(body, /W0_DELTA=/, "the delta is captured into a variable");
  // prepend site, at extract time:
  assert.match(mac, /if \[ -n "\$\{W0_DELTA:-\}" \]; then/,
    "the extract step prepends the captured delta");
  const prependAt = macCode.indexOf('printf \'%s\\n\' "$W0_DELTA" > "$JUDGE_LOG"');
  const extractAt = macCode.indexOf('JUDGE_LOG="$SMOKE_DIR/smoke-shell.log"');
  assert.ok(prependAt > extractAt && prependAt > 0,
    "the prepend happens in the extract block, not before it");
});

test("round 1 re-seeds its log offsets after round 0 (no AGENT-READY theft)", () => {
  // The win twin's measured failure: three consecutive runs died with
  // "no auth token" because round 1 read round 0's AGENT-READY from the
  // pre-round-0 offsets and declared itself ready while its own backend
  // had not started. The mac fix is the offset re-seed between the rounds.
  const reseedAt = macCode.indexOf("LOG_OFFSETS[$i]=\"$(stat -f%z \"$L\")\"");
  const round1LaunchAt = macCode.indexOf('launch_env "$SMOKE_DIR/app-stdout.log"');
  assert.ok(reseedAt > 0 && round1LaunchAt > 0, "the re-seed and the round-1 launch both exist");
  assert.ok(reseedAt < round1LaunchAt,
    "the offset re-seed runs between round 0 and round 1's launch");
  // round 1 also seeds the catalog (the other half of the with-data cold
  // start) — without it round 1 lands on setup and ui-ready reads notApplicable.
  assert.match(mac, /seed_wizard_done "\$DATA_DIR"/, "round 1 seeds the wizard-done state");
  assert.match(mac, /seed_catalog "\$DATA_DIR"/, "round 1 seeds the catalog so it lands on the workspace");
  assert.match(mac, /seed_catalog\(\) \{/,
    "seed_catalog exists (the legacy catalog.json the store imports on first import)");
  assert.match(mac, /"apiProtocol": "openai-chat-completions"/,
    "the seeded profile carries the wire family the store expects");
});

test("round 0 stops the detached jw group by reference before round 1 starts", () => {
  const body = round0();
  // w0_stop_detached_jw is called inside round 0 (after the tree kill), and
  // its own body never kills by bare name — the reference is the evidence.
  assert.ok(body.indexOf("w0_stop_detached_jw") > body.indexOf('kill_app_tree "$APP_PID"'),
    "the detached-jw stop runs after the tree kill, inside round 0");
  const fn = macCode.slice(macCode.indexOf("w0_stop_detached_jw() {"), macCode.indexOf("\nfi", macCode.indexOf("w0_stop_detached_jw() {")));
  assert.match(fn, /grep -F -- "\$SMOKE_DIR"/,
    "the jw stop matches processes referencing the smoke dir (by reference, F22)");
  assert.match(fn, /sd-jw\|jiuwenswarm\|python/,
    "the jw shape list is the smoke's own (never a bare-name kill)");
  // round 2 stops it too (win's Stop-JwApp rule for the warm relaunch):
  const r2 = macCode.slice(macCode.indexOf("round 2: relaunching"));
  assert.match(r2, /w0_stop_detached_jw/,
    "round 2 stops the detached jw before relaunching");
});

// --- the Hyperbot fixture (G7 mac translation) -------------------------------

test("the fixture branch order matches the win Start-HyperbotFixture", () => {
  // SD_SMOKE_HYPERBOT=0 disables the fixture story first; then the
  // operator's SCIENCE_AGENT_HYPERBOT_URL wins (external); then a hyperbot
  // package with a bundled runtime is bundled-runtime; only the remaining
  // hyperbot package gets the stub.
  assert.match(mac, /SD_SMOKE_HYPERBOT/, "the SD_SMOKE_HYPERBOT=0 opt-out exists");
  const order = [
    macCode.indexOf('${SD_SMOKE_HYPERBOT:-1}" != "0"'),
    macCode.indexOf("SCIENCE_AGENT_HYPERBOT_URL:-}"),
    macCode.indexOf('HYPERBOT_FIXTURE="bundled-runtime"'),
    macCode.indexOf("HYPERBOT_WANTS_STUB=1"),
  ];
  for (const at of order) assert.ok(at > 0, "all four branch arms exist");
  assert.ok(order[0] < order[1] && order[1] < order[2] && order[2] < order[3],
    "the branch order is: opt-out, external URL, bundled runtime, stub");
  // the stub actually starts sd-mock-hyperbot.mjs and dies with exit 7 when
  // it cannot start (a fixture fault wearing its own name, the win code):
  assert.match(mac, /sd-mock-hyperbot\.mjs/, "the stub is sd-mock-hyperbot.mjs (win parity)");
  assert.match(mac, /Hyperbot stub failed to start[^\n]*7/,
    "a failed stub start is exit 7, the fixture-fault code");
});

test("the four SCIENCE_AGENT_HYPERBOT_* values reach the app's launch env despite env -i", () => {
  // launch_env is the ONE launch shape every round shares; the fixture env
  // must be part of it (env -i strips an operator's external URL otherwise).
  const fn = macCode.slice(macCode.indexOf("launch_env() {"), macCode.indexOf("\n}", macCode.indexOf("launch_env() {")));
  assert.ok(fn.length > 0, "launch_env exists");
  for (const key of ["SCIENCE_AGENT_HYPERBOT_URL", "SCIENCE_AGENT_HYPERBOT_TOKEN",
    "SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE", "SCIENCE_AGENT_HYPERBOT_MODEL"]) {
    assert.ok(fn.includes(key), `launch_env passes ${key} to the app`);
  }
  // every round launches through it:
  const launches = [...macCode.matchAll(/launch_env "\$SMOKE_DIR\/app-stdout[^"]*"/g)];
  assert.equal(launches.length, 3, `all three rounds launch through launch_env (found ${launches.length})`);
  // the token shape the config parser requires (24+ printable ASCII):
  assert.match(mac, /sd-smoke-hyperbot-fixture-token/,
    "the stub token is the win twin's 30-char fixture token");
});

test("cleanup kills the stub before the idle wait, and remembers (never throws) the wait's failure", () => {
  const fn = macCode.slice(macCode.indexOf("cleanup() {"), macCode.indexOf("\ntrap cleanup EXIT"));
  assert.ok(fn.length > 0, "cleanup exists");
  // order: app tree -> mock model -> hyperbot stub -> idle wait -> wizard restore -> wipe
  const appAt = fn.indexOf('kill_app_tree "$APP_PID"');
  const mockAt = fn.indexOf('kill "$MOCK_PID"');
  const stubAt = fn.indexOf('kill "$HYPERBOT_STUB_PID"');
  const idleAt = fn.indexOf("perf-wait-install-idle-mac.sh");
  const restoreAt = fn.indexOf("cleanup_wizard");
  const wipeAt = fn.indexOf('rm -rf "$SMOKE_DIR"');
  for (const [name, at] of [["app kill", appAt], ["mock kill", mockAt], ["stub kill", stubAt],
    ["idle wait", idleAt], ["wizard restore", restoreAt], ["wipe", wipeAt]]) {
    assert.ok(at > 0, `cleanup still does the ${name}`);
  }
  assert.ok(appAt < stubAt && stubAt < idleAt && idleAt < restoreAt && restoreAt < wipeAt,
    "cleanup order: app -> mock -> stub -> idle wait -> restore -> wipe");
  // the finally shape: a failed wait is REMEMBERED, never thrown (a throw
  // inside cleanup would skip the restore and the wipe and overwrite the
  // smoke's own verdict — the win twin's measured 5.1 regression).
  assert.match(fn, /IDLE_CLEANUP_FAILURE=\$\?/,
    "the idle wait's exit code is captured, not thrown");
  assert.doesNotMatch(fn, /die .*perf-wait-install-idle/,
    "an idle-wait failure never dies inside cleanup");
});

// --- the P-009 idle-wait script itself ----------------------------------------

test("the idle-wait script takes the path by env, never argv (F16)", () => {
  assert.match(idle, /INSTALL_DIR="\$\{SD_INSTALL_DIR_RESIDUE:-\}"/,
    "the path is read from SD_INSTALL_DIR_RESIDUE");
  assert.match(idle, /the path must not ride argv/,
    "the usage error names the F16 rule");
  // WAIT -> STOP -> CONFIRM: the three phases, in order.
  const waitAt = idleCode.indexOf("deadline=$(( SECONDS + WAIT_SECONDS ))");
  const stopAt = idleCode.indexOf("still alive after");
  const confirmAt = idleCode.indexOf("deadline=$(( SECONDS + CONFIRM_SECONDS ))");
  for (const [name, at] of [["WAIT", waitAt], ["STOP", stopAt], ["CONFIRM", confirmAt]]) {
    assert.ok(at > 0, `the ${name} phase exists`);
  }
  assert.ok(waitAt < stopAt && stopAt < confirmAt, "the phases run WAIT -> STOP -> CONFIRM");
  // both path spellings are swept (the residue check's dual-spelling rule):
  assert.match(idle, /INSTALL_GIVEN.*INSTALL_REAL|realpath.*INSTALL_DIR/,
    "both spellings (given + realpath) are swept");
});

test("idle-wait behaviour: a straggler is waited out, stopped, and confirmed clean (exit 0)", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-idle-"));
  const worker = join(root, "worker.sh");
  readFileSync; // keep import honest
  const { writeFileSync } = await import("node:fs");
  writeFileSync(worker, "#!/bin/bash\nsleep 300\n", { mode: 0o755 });
  const child = spawn("bash", [worker], { stdio: "ignore" });
  try {
    // wait for the worker to be visible in ps
    let visible = false;
    for (let i = 0; i < 100 && !visible; i += 1) {
      const ps = spawnSync("ps", ["-o", "command=", "-p", String(child.pid)], { encoding: "utf8" });
      visible = ps.status === 0 && (ps.stdout || "").includes(worker);
      if (!visible) await sleep(50);
    }
    assert.ok(visible, "the synthetic worker is visible in ps");
    const res = spawnSync("bash", [idlePath], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, SD_INSTALL_DIR_RESIDUE: root, SD_IDLE_WAIT_SECONDS: "4", SD_IDLE_CONFIRM_SECONDS: "8" },
    });
    const out = `${res.stdout || ""}${res.stderr || ""}`;
    assert.equal(res.status, 0, `the straggler is stopped and confirmed:\n${out}`);
    assert.match(out, /1 process\(es\) still reference/, "the worker is found by reference");
    assert.match(out, /stopping them/, "the STOP phase ran");
    assert.match(out, /no process references.*any more/, "the CONFIRM phase saw the set empty");
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("idle-wait behaviour: an idle dir exits 0 immediately with no RESIDUE line", { skip: process.platform === "win32" }, () => {
  const res = spawnSync("bash", [idlePath], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, SD_INSTALL_DIR_RESIDUE: "/tmp/sd-idle-nonexistent-dir-xyz" },
  });
  const out = `${res.stdout || ""}${res.stderr || ""}`;
  assert.equal(res.status, 0, `an idle dir exits 0:\n${out}`);
  assert.match(out, /no process references/, "the idle path reports the empty sweep");
  assert.doesNotMatch(out, /RESIDUE/, "no residue report on the idle path");
});

// --- the residue check's hyperbot shapes (G8 mac translation) -----------------
// NOTE on placement: `node --test` runs FILES in parallel, and the stub's
// reference-free match would fire on a stub spawned by ANOTHER file's case.
// The behavioural stub case therefore lives in the residue checker's own
// test file (perf-uninstall-check-mac.test.mjs, which runs its cases
// serially); this file keeps the STATIC pins only. (Measured: the two
// files' cases collided exactly that way before the move.)

test("the residue check anchors hyperbot shapes on swept refs, with the stub free of anchors", () => {
  // the shape list is hyperbot-desktop.mjs's, separators ported to '/':
  assert.match(residue, /hyperbot\/bin\/node/, "the runtime node shape is swept");
  assert.match(residue, /hyperbot\/server\/dist\/headless\.js/, "the headless service shape is swept");
  assert.match(residue, /hyperbot\/worker\/worker\.py/, "the worker shape is swept");
  assert.match(residue, /hyperbot\/server\/dist\/main\.js/, "the main.js shape is swept (win parity)");
  // the stub is reference-free (it lives in the repo scripts dir):
  assert.match(residue, /\*sd-mock-hyperbot\.mjs\*/, "the smoke's own stub is swept free of anchors");
  // the anchored arm requires BOTH a swept ref and a shape:
  const fn = residue.slice(residue.indexOf("hyperbot_shape_hit() {"));
  assert.match(fn, /for ref in \$refs/, "the anchored arm iterates the swept refs");
  // self-exclusion (F16): the checker's own tree is dropped from the HB set.
  assert.match(residue, /self_tree/, "the HB sweep excludes the checker's own process tree");
});

test("the residue check reports the hyperbot arm alongside the other two", () => {
  assert.match(residue, /s61_report_arm "hyperbot-shape" "\$S61_HB_PIDS"/,
    "a hang prints the hyperbot-shape arm's ps rows");
  assert.match(residue, /hyperbot-shape \[\$\(s61_flat "\$S61_HB_PIDS"\)\]/,
    "each re-check round prints the hyperbot pids it still sees");
  // S6.2 covers the HB pid set's listeners (lsof -p csv):
  assert.match(residue, /lsof -nP -iTCP -sTCP:LISTEN -p "\$HB_CSV"/,
    "the port sweep covers listeners owned by the hyperbot pid set");
});

// --- the CI wiring (B5) --------------------------------------------------------

test("ci.yml: the mac D7 residue check runs AFTER the idle wait, which fails the job on a stuck tree", () => {
  const idleStep = ci.indexOf("      - name: Wait out install-dir workers before the residue sweep");
  const d7 = ci.indexOf("      - name: Uninstall residue check (processes, ports, data footprint)");
  assert.ok(idleStep > 0, "the idle-wait step exists in the macos-desktop job");
  assert.ok(d7 > 0, "the D7 residue step still exists");
  assert.ok(idleStep < d7, "the idle wait runs BEFORE D7 (P-009: sweep only an idle tree)");
  // the step sweeps the smoke's own throwaway dir (from the hand-off JSON),
  // and a nonzero exit stops the job:
  const step = ci.slice(idleStep, d7);
  assert.match(step, /SD_INSTALL_DIR_RESIDUE="\$SMOKE_DIR"/,
    "the path rides the env var (F16), sourced from the hand-off's smokeDir");
  assert.match(step, /perf-wait-install-idle-mac\.sh/,
    "the step invokes the mac idle-wait script");
  // the macos-desktop job's D7, not the Windows one: the mac job block owns it.
  const macJobAt = ci.indexOf("  macos-desktop:");
  const winJobAt = ci.indexOf("  windows-desktop:");
  assert.ok(macJobAt > 0 && (winJobAt < 0 || idleStep > macJobAt),
    "the idle-wait step lives inside the macos-desktop job");
});

// --- the round-1 chat still works after the round-0 insertions ----------------

test("the first-chat chain and the F33 rail survive the round-0 insertions", () => {
  // settle_warmup is still called from BOTH post-round-0 rounds:
  const calls = [...mac.matchAll(/^\s*settle_warmup\s+"([^"]+)"/gm)].map((m) => m[1]);
  assert.equal(calls.length, 2, `settle_warmup still runs in exactly two rounds (found: ${calls.join(", ")})`);
  // the chat assertion at extract time is unchanged:
  assert.match(mac, /first chat sent but no run-enqueue done pair reached the judged log/,
    "the F33 rail-2 assertion survives");
  // and the smoke still dies 7 on a failed chat (F33 rail 1):
  assert.match(mac, /first chat failed[^\n]*7/,
    "a failed first chat is still exit 7");
});

// --- the bot review's five findings (F1-F5), pinned so none can regress ------
//
// Every finding below was fixed in the same commit. The behavioural cases
// EXTRACT the real bash function from the script (comments stripped) and run
// it in a throwaway harness, so a regression that removes the propagation or
// the branch itself — not just a renamed variable — turns the test red.

/** The source of one top-level bash function, from the stripped script. */
function bashFn(src, name) {
  const start = src.indexOf(`${name}() {`);
  assert.ok(start >= 0, `${name}() not found`);
  const end = src.indexOf("\n}", start);
  assert.ok(end > start, `${name}() has no closing brace`);
  return src.slice(start, end + 2);
}

function runHarness(body, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sd-fix-"));
  try {
    const script = join(dir, "harness.sh");
    writeFileSync(script, body, "utf8");
    return spawnSync("bash", [script], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, ...env },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// F1 — cleanup() must carry the idle wait's failure out of the smoke.
// Bot: "Add a regression test that mutates/removes the propagation (e.g.
// idle-wait returns 1 + gate 0 must make the smoke exit non-zero), not just
// a static match on IDLE_CLEANUP_FAILURE=$?."
test("F1: cleanup propagates the idle wait's failure to the smoke's exit code", () => {
  const cleanup = bashFn(macCode, "cleanup");
  // The three cases the fix must decide: a green verdict + a failed wait ->
  // that failure's code; a non-zero verdict -> its own code (never overridden);
  // a green verdict + a clean wait -> 0.
  const harness = (verdict, waitRc) => `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=""
SMOKE_DIR="/tmp/sd-f1-nodir"
KEEP=0
APP_PID=""
MOCK_PID=""
HYPERBOT_STUB_PID=""
kill_app_tree() { :; }
cleanup_wizard() { :; }
# a stand-in idle-wait script (same basename the cleanup calls) that exits waitRc
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
printf '#!/usr/bin/env bash\\nexit ${waitRc}\\n' > "$tmp/perf-wait-install-idle-mac.sh"
chmod +x "$tmp/perf-wait-install-idle-mac.sh"
SCRIPT_DIR="$tmp"
${cleanup}
trap cleanup EXIT
${verdict === 0 ? "exit 0" : `exit ${verdict}`}
`;
  // The script's own cleanup_wizard loop is stubbed above; the real one reads
  // BACKUPS (empty in the harness) — stub it so an empty array never trips
  // bash 3.2's set -u.
  const green = runHarness(harness(0, 1));
  assert.notEqual(green.status, 0,
    `idle-wait=1 + gate=0 must make the smoke exit non-zero\n${green.stdout}${green.stderr}`);
  assert.equal(green.status, 1, `the exit code is the wait's own (1)\n${green.stdout}${green.stderr}`);
  assert.match(green.stdout + green.stderr, /a process was still running out of the install dir/,
    "the failure is reported, not silent");
  const redGate = runHarness(harness(3, 1));
  assert.equal(redGate.status, 3,
    `a non-zero verdict keeps its own code (3), not the wait's\n${redGate.stdout}${redGate.stderr}`);
  const clean = runHarness(harness(0, 0));
  assert.equal(clean.status, 0,
    `a green verdict + clean wait still exits 0\n${clean.stdout}${clean.stderr}`);
});

// F2 — the external fixture branch must survive set -u when the operator set
// only SCIENCE_AGENT_HYPERBOT_URL. Bot: "Add a behavioural test that runs the
// external branch with only SCIENCE_AGENT_HYPERBOT_URL set."
test("F2: launch_env's external branch passes only the operator's set values under set -u", () => {
  const fn = bashFn(macCode, "launch_env");
  // Record what env -i would receive by replacing the launcher with a printer.
  const body = `#!/usr/bin/env bash
set -euo pipefail
HYPERBOT_FIXTURE="external"
REAL_HOME="$HOME"
BIN="/bin/true"
LAUNCH_APP_ARGS=()
${fn}
launch_env /dev/null
`;
  const res = runHarness(body, { SCIENCE_AGENT_HYPERBOT_URL: "https://ext.example/api" });
  assert.equal(res.status, 0,
    `the external branch with only the URL set must not die under set -u\n${res.stdout}${res.stderr}`);
  assert.doesNotMatch(res.stdout + res.stderr, /unbound variable/,
    "no unbound-variable abort on the external branch");
  // No stub placeholder may leak into the external launch: statically the
  // external branch names no HYPERBOT_STUB_ variable.
  const ext = fn.slice(fn.indexOf('= "external"'));
  assert.doesNotMatch(ext, /HYPERBOT_STUB_/,
    "the external branch never expands a stub-only variable (F2)");
  assert.match(ext, /SCIENCE_AGENT_HYPERBOT_URL=\$\{SCIENCE_AGENT_HYPERBOT_URL\}/,
    "the operator's URL is passed through");
  // and a non-set one stays unset — the branch emits the key only when set:
  assert.match(ext, /\[ -n "\$\{SCIENCE_AGENT_HYPERBOT_TOKEN:-\}" \]/,
    "the token is guarded by a presence test, never blindly emitted");
});

// F3 — portable mktemp + fail-closed. Bot: "Use a portable template such as
// mktemp \"${TMPDIR:-/tmp}/sd-idle-procs.XXXXXX\" and fail closed ... if
// creation fails."
test("F3: idle-wait uses a portable mktemp template and fails closed if it cannot create it", () => {
  assert.match(idle, /mktemp "\$\{TMPDIR:-\/tmp\}\/sd-idle-procs\.XXXXXX"/,
    "the template carries XXXXXX and honours TMPDIR (GNU + BSD)");
  assert.doesNotMatch(idleCode, /mktemp -t /,
    "the BSD-only -t form is gone");
  assert.match(idle, /PROCS_FILE="\$\(mktemp[^\n]*\)" \\\n\s*\|\| \{ echo[^\n]*FAIL[^\n]*exit 2; \}/,
    "a failed temp-file creation fails closed with exit 2 and a FAIL line");
  // Behaviour: an unwritable TMPDIR must exit 2 (not fail open to "idle").
  const dir = mkdtempSync(join(tmpdir(), "sd-f3-"));
  try {
    const res = spawnSync("bash", [idlePath], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, SD_INSTALL_DIR_RESIDUE: dir, TMPDIR: join(dir, "missing-subdir") },
    });
    const out = `${res.stdout || ""}${res.stderr || ""}`;
    assert.equal(res.status, 2, `an uncreatable temp file must fail closed with 2\n${out}`);
    assert.match(out, /refusing to run fail-open/, "the FAIL line names the fail-open refusal");
    assert.doesNotMatch(out, /no process references/, "it never claims the dir is idle");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// F4 — cleanup stops the detached jw group BEFORE the idle wait. Bot: "Call
// w0_stop_detached_jw from cleanup() before the idle wait, alongside the
// app/mock/stub kills."
test("F4: cleanup stops the detached jw group before the idle wait", () => {
  const fn = bashFn(macCode, "cleanup");
  // The call exists and runs between the stub kill and the idle wait.
  const stubKillAt = fn.indexOf('kill "$HYPERBOT_STUB_PID"');
  const jwAt = fn.indexOf("w0_stop_detached_jw");
  const idleAt = fn.indexOf("perf-wait-install-idle-mac.sh");
  assert.ok(jwAt > stubKillAt && stubKillAt >= 0, "the jw stop runs after the stub kill");
  assert.ok(jwAt < idleAt, "the jw stop runs BEFORE the idle wait (no 60s burn on jw)");
  // Behaviour: the harness defines w0_stop_detached_jw as the marker; cleanup
  // must actually invoke it (proves the command -v guard resolves a defined
  // function and calls it, not just that the text exists).
  const res = runHarness(`#!/usr/bin/env bash
set -euo pipefail
SMOKE_DIR="/tmp/sd-f4-nodir"
KEEP=0
APP_PID=""; MOCK_PID=""; HYPERBOT_STUB_PID=""
kill_app_tree() { :; }
cleanup_wizard() { :; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
printf '#!/usr/bin/env bash\\nexit 0\\n' > "$tmp/perf-wait-install-idle-mac.sh"
chmod +x "$tmp/perf-wait-install-idle-mac.sh"
SCRIPT_DIR="$tmp"
w0_stop_detached_jw() { echo "JW-STOP-called"; }
${fn}
trap cleanup EXIT
exit 0
`);
  assert.equal(res.status, 0, `cleanup must stay green here\n${res.stdout}${res.stderr}`);
  assert.match(res.stdout, /JW-STOP-called/, "cleanup actually invoked w0_stop_detached_jw");
});

// F5 — round 0's delta reads treat a rotated (smaller) shell.log as offset 0,
// matching log_delta_ready's F15 branch. Bot: "Treat size < W0_OFFSETS[i] as
// offset 0 (fresh rotated file) in the three round-0 delta reads/capture".
test("F5: round 0's three delta readers treat a rotated log as offset 0", () => {
  // The three sites share the same guard text `[ "$size" -lt "${W0_OFFSETS[$i]}" ]`:
  const cmp = macCode.match(/\[ "\$size" -lt "\$\{W0_OFFSETS\[\$i\]\}" \]/g) || [];
  assert.ok(cmp.length >= 3, `all three round-0 readers have the rotation branch (found ${cmp.length})`);
  // Behaviour for w0_delta_grep (the gate's own reader): a rotated log (size
  // smaller than the offset) whose bytes carry the marker must match.
  const grepFn = bashFn(macCode, "w0_delta_grep");
  const dir = mkdtempSync(join(tmpdir(), "sd-f5-"));
  try {
    const log = join(dir, "shell.log");
    writeFileSync(log, "old\nUI-PAINTED screen=setup\n", "utf8");
    const body = `#!/usr/bin/env bash
set -euo pipefail
LOG_PATHS=("${log}")
W0_OFFSETS=(999999)
${grepFn}
if w0_delta_grep 'UI-PAINTED'; then echo "MATCHED"; else echo "MISSED"; fi
`;
    const res = runHarness(body);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /MATCHED/,
      `a rotated (smaller) log must match from byte 0\n${res.stdout}${res.stderr}`);
    // and a log smaller than the offset WITHOUT the marker must not match:
    writeFileSync(log, "old\nno marker here\n", "utf8");
    const res2 = runHarness(body);
    assert.match(res2.stdout, /MISSED/, "a rotated log without the marker does not match");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
