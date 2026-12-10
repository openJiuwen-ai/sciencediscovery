// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
// `ports_accept` is what now gates that return; `is_up` keeps its own, narrower
// question ("already running?") because `cmd_start` uses it to decide whether
// to spawn a second copy.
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
 * Run is_up / ports_accept against a fake `jiuwenswarm-start` whose --status
 * output is `lines`, with `jw` pointed at it. Returns {isUp, portsAccept}.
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
${shellFunction("ports_accept")}
is_up && printf 'isUp=1' || printf 'isUp=0'
printf ' '
ports_accept && printf 'portsAccept=1' || printf 'portsAccept=0'
`;
  const out = execFileSync("bash", ["-c", script], { cwd: repo, encoding: "utf8" });
  const [, isUp, portsAccept] = /isUp=(\d) portsAccept=(\d)/.exec(out) ?? [];
  return { isUp: isUp === "1", portsAccept: portsAccept === "1" };
};

test("start waits for the web port, and is_up keeps its narrower question", async () => {
  const temporary = mkdtempSync(join(tmpdir(), "sd-swarm-ports-"));
  const gateway = await listen();
  const web = await listen();
  const dead = await closedPort();
  try {
    const both = probe(temporary, `Status: running\\n  gateway: ${gateway.port}\\n  web: ${web.port}\\n`);
    assert.deepEqual(both, { isUp: true, portsAccept: true },
      "both ports bound: both probes agree");

    // The state the fixed sleep raced: reported running, gateway up, web not
    // yet bound. is_up says yes — that is its job — and ports_accept says no,
    // which is what keeps `start` from returning into a 502.
    const webMissing = probe(temporary, `Status: running\\n  gateway: ${gateway.port}\\n  web: ${dead}\\n`);
    assert.deepEqual(webMissing, { isUp: true, portsAccept: false },
      "web unbound: is_up still true, ports_accept false");

    const gatewayMissing = probe(temporary, `Status: running\\n  gateway: ${dead}\\n  web: ${web.port}\\n`);
    assert.deepEqual(gatewayMissing, { isUp: false, portsAccept: false },
      "gateway unbound: both false");

    const stopped = probe(temporary, `Status: stopped\\n  gateway: ${gateway.port}\\n  web: ${web.port}\\n`);
    assert.deepEqual(stopped, { isUp: false, portsAccept: false },
      "not running: neither probe may claim readiness");

    // A status line with no web port must not be read as "port 0" or as ready.
    const noWeb = probe(temporary, `Status: running\\n  gateway: ${gateway.port}\\n`);
    assert.deepEqual(noWeb, { isUp: true, portsAccept: false },
      "web port absent: ports_accept false");
  } finally {
    gateway.close();
    web.close();
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("start no longer returns on a fixed delay, and the port budget is validated", () => {
  const start = service.split("cmd_start() {")[1].split("\ncmd_")[0];
  assert.doesNotMatch(start, /\bsleep 6\b/, "the fixed six-second race must be gone");
  assert.match(start, /ports_accept/, "start must gate its return on both ports accepting");
  // The budget is read from the environment, so a typo must fail loudly rather
  // than silently falling back to a number the caller did not ask for.
  assert.match(start, /SCIENCE_DISCOVERY_JIUWENSWARM_PORT_TIMEOUT_SECONDS/);
  assert.match(start, /\^\[1-9\]\[0-9\]\*\$/, "the budget must be validated as positive whole seconds");
  // The loop must be able to exit early: a bound that only ends on timeout
  // would pay the whole budget on every successful start.
  assert.match(start, /ports_accept && break/, "the wait must break as soon as both ports accept");
});
