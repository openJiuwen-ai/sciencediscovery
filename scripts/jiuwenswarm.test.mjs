// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
const repo = fileURLToPath(new URL("../", import.meta.url));

for (const selection of [undefined, "relative runtime", "/tmp/explicit runtime"]) {
  test(`Swarm commands resolve one runtime root (${selection ?? "home default"})`, () => {
    const temporary = mkdtempSync(join(tmpdir(), "sd-swarm-path-"));
    try {
      const bin = join(temporary, "src/.venv/bin");
      mkdirSync(bin, { recursive: true });
      const trace = join(temporary, "trace");
      writeFileSync(join(bin, "jiuwenswarm-start"), `#!/usr/bin/env bash
printf '%s\\n' "$HOME" "$JIUWENSWARM_HOME" "$JIUWENSWARM_DATA_DIR" "$*" >> '${trace}'
printf 'Status: stopped\\n  gateway: 20001\\n  web: 20000\\n'
`, { mode: 0o755 });
      const env = { ...process.env, SCIENCE_AGENT_JIUWENSWARM_OVERRIDES: "1", JIUWENSWARM_SRC: join(temporary, "src"), TRACE: trace };
      delete env.JIUWENSWARM_HOME;
      delete env.JIUWENSWARM_INSTANCE;
      if (selection !== undefined) env.JIUWENSWARM_HOME = selection;
      const root = selection === undefined ? join(process.env.HOME || homedir(), ".sciencediscovery/jiuwenswarm") : resolve(repo, selection);
      const output = execFileSync("bash", ["scripts/jiuwenswarm.sh", "env"], { cwd: repo, env, encoding: "utf8" });
      assert.match(output, /JIUWENSWARM_GATEWAY_URL=ws:\/\/127.0.0.1:20001\/tui/);
      execFileSync("bash", ["scripts/jiuwenswarm.sh", "stop"], { cwd: repo, env });
      const lines = readFileSync(trace, "utf8").trimEnd().split("\n");
      for (let index = 0; index < lines.length; index += 4) {
        assert.equal(lines[index], root);
        assert.equal(lines[index + 1], root);
        assert.equal(lines[index + 2], join(root, ".jiuwenswarm"));
        assert.match(lines[index + 3], /^(--status|--stop) sciencediscovery$/);
      }
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
}

test("stack starts its selected instance before resolving ports that may belong to another root", () => {
  const temporary = mkdtempSync(join(tmpdir(), "sd-swarm-start-"));
  try {
    writeFileSync(join(temporary, "jiuwenswarm.sh"), `#!/usr/bin/env bash
printf '%s\\n' "$1" >> "$TRACE"
case "$1" in
  start) touch "$TRACE.started" ;;
  env) test -f "$TRACE.started" || exit 1
    printf 'export JIUWENSWARM_GATEWAY_URL=ws://127.0.0.1:%s/tui\\n' "$TEST_PORT"
    printf 'export JIUWENSWARM_MGMT_URL=ws://127.0.0.1:20000/ws\\n' ;;
esac
`, { mode: 0o755 });
    const stack = readFileSync(join(repo, "scripts/start-stack.sh"), "utf8");
    const block = stack.slice(stack.indexOf("    # Where the JiuwenSwarm instance listens;"), stack.indexOf('    local gateway_port="${JIUWENSWARM_GATEWAY_URL##*:}"'));
    const env = { ...process.env, TRACE: join(temporary, "trace"), TEST_PORT: "20001", SCRIPT_DIR: temporary };
    env.JIUWENSWARM_GATEWAY_URL = "ws://foreign:1/tui";
    env.JIUWENSWARM_MGMT_URL = "ws://foreign:2/ws";
    execFileSync("bash", ["-ec", `script_dir="$SCRIPT_DIR"; use_jiuwenswarm=1; ${block}`], { env });
    assert.deepEqual(readFileSync(env.TRACE, "utf8").trim().split("\n"), ["start", "env"]);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

for (const optIn of [false, true]) {
  test(`inherited Swarm controls require explicit override opt-in (${optIn})`, () => {
    const env = { ...process.env, SCIENCE_AGENT_JIUWENSWARM_OVERRIDES: optIn ? "1" : "0",
      JIUWENSWARM_HOME: "/standalone", JIUWENSWARM_DATA_DIR: "/foreign-data", JIUWENSWARM_UNKNOWN: "foreign" };
    const output = execFileSync("bash", ["-ec", 'source scripts/swarm-env.sh; configure_swarm_environment; printf "%s|%s|%s" "${JIUWENSWARM_HOME:-}" "${JIUWENSWARM_DATA_DIR:-}" "${JIUWENSWARM_UNKNOWN:-}"'],
      { cwd: repo, env, encoding: "utf8" });
    assert.equal(output, optIn ? "/standalone||" : "||");
  });
}

for (const explicit of [false, true]) {
  test(`Docker keeps its persisted runtime namespace (override=${explicit})`, () => {
    const temporary = mkdtempSync(join(tmpdir(), "sd-swarm-docker-"));
    try {
      const stack = readFileSync(join(repo, "scripts/start-stack.sh"), "utf8");
      const start = stack.indexOf("  # Preserve the container's existing persisted-home layout");
      const end = stack.indexOf('\n\n  if [[ ! -x "$gateway_python"', start);
      const env = { ...process.env, SCIENCE_AGENT_ADAPTER: "1", DATA: temporary };
      delete env.JIUWENSWARM_HOME;
      if (explicit) env.JIUWENSWARM_HOME = join(temporary, "chosen");
      const result = execFileSync("bash", ["-ec", `data_dir="$DATA"; ${stack.slice(start, end)}\nprintf '%s' "$JIUWENSWARM_HOME"`], { env, encoding: "utf8" });
      assert.equal(result, join(temporary, explicit ? "chosen" : ".home"));
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
}

// `start` used to return as soon as `--status` said running plus a fixed
// `sleep 6`, probing only the gateway. The pid file is written when
// JiuwenSwarm forks its children, BEFORE it waits for its own services, so
// the web channel can still be unbound when the caller starts talking — and
// every management call the adapter makes goes to the web port over a
// connection it opens once with no retry, so the first message came back 502.
// `status_state` + `tcp_accepts` are what now gate that return; `is_up` keeps
// its own, narrower question ("already running?") because `cmd_start` uses it
// to decide whether to spawn a second copy.
//
// Real listening sockets, not a stubbed probe: the functions open
// /dev/tcp connections, so the only honest check is against a port that is
// really bound and one that really is not.
const service = readFileSync(join(repo, "scripts/jiuwenswarm.sh"), "utf8");

/** Extract one top-level shell function by name, so the test runs the shipped text. */
const shellFunction = (name) => {
  const start = service.indexOf(`\n${name}() {`);
  assert.ok(start >= 0, `${name} must exist in scripts/jiuwenswarm.sh`);
  const end = service.indexOf("\n}\n", start);
  return service.slice(start + 1, end + 3);
};

const listen = () => new Promise((resolvePort, reject) => {
  const child = spawn(process.execPath, ["-e", `
    const server = require("node:net").createServer();
    server.listen(0, "127.0.0.1", () => { process.stdout.write(String(server.address().port)); });
    process.stdin.resume();
  `], { stdio: ["pipe", "pipe", "inherit"] });
  let buffer = "";
  child.stdout.on("data", (chunk) => { buffer += chunk; });
  child.once("error", reject);
  child.once("exit", (code) => { if (code !== 0 && !buffer) reject(new Error(`listener exited ${code}`)); });
  const poll = setInterval(() => {
    if (!buffer) return;
    clearInterval(poll);
    resolvePort({ port: Number(buffer), close: () => child.kill() });
  }, 10);
});

/** A port nothing listens on: bind it, read the number, release it. */
const closedPort = () => new Promise((resolvePort, reject) => {
  const probe = spawn(process.execPath, ["-e", `
    const server = require("node:net").createServer();
    server.listen(0, "127.0.0.1", () => { process.stdout.write(String(server.address().port)); server.close(); });
  `], { stdio: ["ignore", "pipe", "inherit"] });
  let buffer = "";
  probe.stdout.on("data", (chunk) => { buffer += chunk; });
  probe.once("error", reject);
  probe.once("exit", () => resolvePort(Number(buffer)));
});

/**
 * Run is_up / status_state / the TCP pair against a fake `jiuwenswarm-start`
 * whose --status output is `lines`, with `jw` pointed at it.
 * Returns {isUp, state, portsAccept}.
 */
const probe = (temporary, lines) => {
  const bin = join(temporary, "src/.venv/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "jiuwenswarm-start"), `#!/usr/bin/env bash
printf '%b' '${lines}'
`, { mode: 0o755 });
  const script = `
set -uo pipefail
jw_instance=sciencediscovery
jw() { local tool="$1"; shift; "${bin}/$tool" "$@"; }
${shellFunction("is_up")}
${shellFunction("status_state")}
${shellFunction("tcp_accepts")}
is_up && printf 'isUp=1' || printf 'isUp=0'
printf ' '
if ports="$(status_state)"; then state=0; else state=$?; fi
printf 'state=%s' "$state"
printf ' '
if [[ "$state" == 0 ]]; then
  read -r gateway web <<<"$ports"
  if tcp_accepts "$gateway" && tcp_accepts "$web"; then printf 'portsAccept=1'; else printf 'portsAccept=0'; fi
else
  printf 'portsAccept=0'
fi
`;
  const out = execFileSync("bash", ["-c", script], { cwd: repo, encoding: "utf8" });
  const [, isUp, state, portsAccept] = /isUp=(\d) state=(\d) portsAccept=(\d)/.exec(out) ?? [];
  return { isUp: isUp === "1", state: Number(state), portsAccept: portsAccept === "1" };
};

test("start waits for the web port, and is_up keeps its narrower question", async () => {
  const temporary = mkdtempSync(join(tmpdir(), "sd-swarm-ports-"));
  const gateway = await listen();
  const web = await listen();
  const dead = await closedPort();
  try {
    const both = probe(temporary, `Status: running\\n  gateway: ${gateway.port}\\n  web: ${web.port}\\n`);
    assert.deepEqual(both, { isUp: true, state: 0, portsAccept: true },
      "both ports bound: both probes agree");

    // The state the fixed sleep raced: reported running, gateway up, web not
    // yet bound. is_up says yes — that is its job — and the TCP pair says no,
    // which is what keeps `start` from returning into a 502.
    const webMissing = probe(temporary, `Status: running\\n  gateway: ${gateway.port}\\n  web: ${dead}\\n`);
    assert.deepEqual(webMissing, { isUp: true, state: 0, portsAccept: false },
      "web unbound: is_up still true, the pair false");

    const gatewayMissing = probe(temporary, `Status: running\\n  gateway: ${dead}\\n  web: ${web.port}\\n`);
    assert.deepEqual(gatewayMissing, { isUp: false, state: 0, portsAccept: false },
      "gateway unbound: both false");

    // State 2 is what lets the wait stop on a crash instead of running out the
    // budget and then blaming the ports. A single boolean could not carry it.
    const stopped = probe(temporary, `Status: stopped\\n  gateway: ${gateway.port}\\n  web: ${web.port}\\n`);
    assert.deepEqual(stopped, { isUp: false, state: 2, portsAccept: false },
      "not running: state 2, and no readiness claim");

    // A status line with no web port must not be read as "port 0" or as ready.
    const noWeb = probe(temporary, `Status: running\\n  gateway: ${gateway.port}\\n`);
    assert.deepEqual(noWeb, { isUp: true, state: 1, portsAccept: false },
      "web port absent: state 1, keep waiting");

    // An unreadable --status is NOT evidence of death: a failed status call
    // must keep the wait going rather than report a crash that did not happen.
    const unreadable = probe(temporary, ``);
    assert.deepEqual(unreadable, { isUp: false, state: 1, portsAccept: false },
      "empty status: state 1, not state 2");
  } finally {
    gateway.close();
    web.close();
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("start waits on a wall-clock deadline and stops when the instance stops running", () => {
  const start = service.split("cmd_start() {")[1].split("\ncmd_")[0];
  assert.doesNotMatch(start, /\bsleep 6\b/, "the fixed six-second race must be gone");
  assert.doesNotMatch(start, /ports_accept/, "ports_accept is gone; the wait uses status_state + tcp_accepts");
  assert.match(start, /status_state/, "start must read the status to learn the ports");
  assert.match(start, /tcp_accepts "\$gateway" && tcp_accepts "\$web"/,
    "the wait must gate its return on BOTH ports accepting");
  // Counting rounds would make the enforced bound rounds x (status cost + 0.25s)
  // while the message claims ready_budget_s. A real deadline is the fix.
  assert.doesNotMatch(start, /seq 1 \$\(\( ready_budget_s \* 4 \)\)/,
    "the port wait must not be bounded by a round count");
  assert.match(start, /deadline=\$\(\( SECONDS \+ ready_budget_s \)\)/,
    "the port wait must be bounded by elapsed time");
  assert.match(start, /SECONDS >= deadline/, "the loop must test the deadline");
  // A crash after the fork must leave the wait early with a message that names
  // the crash, not the ports.
  assert.match(start, /state == 2/, "the wait must recognise a non-running status");
  assert.match(start, /exited before its ports came up/,
    "a stopped instance must be reported as an exit, not as a port failure");
  // An unreadable status keeps waiting: a failed status call is not death.
  assert.match(start, /State 1 \(unreadable\) keeps waiting/);
});

test("the port budget parses exactly as the packaged launcher parses it", () => {
  // The value goes in through the environment, not an inline assignment: a
  // literal tab or backslash in an inline `VAR="..."` would be read as the
  // characters backslash-t, and the test would then be pinning a value the
  // function never receives.
  const budget = (value) => {
    const script = `
set -uo pipefail
${shellFunction("port_budget_seconds")}
if out="$(port_budget_seconds 2>/dev/null)"; then printf 'ok:%s' "$out"; else printf 'reject'; fi
`;
    const env = { ...process.env };
    if (value === undefined) delete env.SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS;
    else env.SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS = value;
    return execFileSync("bash", ["-c", script], { cwd: repo, encoding: "utf8", env });
  };
  // Accepted: plain digits, and the surrounding whitespace a .env or CI
  // variable can easily carry. These are the forms that must NOT diverge.
  for (const [value, seconds] of [["180", "180"], [" 180", "180"], ["180 ", "180"], ["\t180\t", "180"], ["0180", "180"], ["600", "600"]]) {
    assert.equal(budget(value), `ok:${seconds}`, `${JSON.stringify(value)} must read as ${seconds}s`);
  }
  // Blank falls back to the default rather than failing, on both paths.
  for (const value of [undefined, "", "   "]) {
    assert.equal(budget(value), "ok:180", `${JSON.stringify(value)} must fall back to 180s`);
  }
  // Rejected: non-positive, fractional, and the non-decimal forms Number()
  // used to accept — the shell cannot match those without re-implementing that
  // parse, so both paths now refuse them.
  for (const value of ["0", "000", "-1", "180.5", "1e9", "0x10", "invalid", "Infinity", "1 80"]) {
    assert.equal(budget(value), "reject", `${JSON.stringify(value)} must be rejected`);
  }
  // Capped where seconds x 1000 stops being a safe integer — the launcher's
  // own bound, so both paths refuse the same values.
  assert.equal(budget("9007199254740"), "ok:9007199254740");
  for (const value of ["9007199254741", "9007199254740991"]) {
    assert.equal(budget(value), "reject", `${value} must be rejected`);
  }
  // A large-but-safe budget is accepted, and is now only a long deadline: the
  // wait no longer turns it into `seq 1 <budget * 4>`, which is what made a
  // large value dangerous before.
  assert.equal(budget("999999999"), "ok:999999999");
  // The message is the launcher's, verbatim — one contract, one wording.
  const script = `set -uo pipefail\n${shellFunction("port_budget_seconds")}\nport_budget_seconds`;
  const result = spawnSync("bash", ["-c", script], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS: "1e9" },
  });
  assert.equal(result.stderr.trim(),
    "SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS must be positive whole seconds");
});
