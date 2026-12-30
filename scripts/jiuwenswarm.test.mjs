// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, existsSync } from "node:fs";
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

test("swarm_runtime_exec keeps a background launch pid on the real child process", () => {
  const temporary = mkdtempSync(join(tmpdir(), "sd-swarm-exec-"));
  try {
    const script = `set -euo pipefail
source scripts/swarm-env.sh
export JIUWENSWARM_HOME=${JSON.stringify(temporary)}
swarm_runtime_exec sleep 5 &
pid=$!
sleep 0.2
ps -o comm= -p "$pid" | tr -d '[:space:]'
kill "$pid" 2>/dev/null || true
wait "$pid" 2>/dev/null || true
`;
    const out = execFileSync("bash", ["-c", script], { cwd: repo, encoding: "utf8" });
    assert.equal(out.trim(), "sleep", "background pid must be the real command, not a bash function subshell");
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

for (const scenario of ["retry-success", "exhausted", "foreign", "empty", "wrong-tag", "move-failure"]) {
  test(`SDK provisioning isolates and cleans downloads (${scenario})`, () => {
    const temporary = mkdtempSync(join(tmpdir(), "sd-sdk-clone-"));
    try {
      const upstream = join(temporary, "upstream");
      const root = join(temporary, "install");
      const src = join(root, "src");
      const bin = join(temporary, "bin");
      const counter = join(temporary, "attempts");
      mkdirSync(upstream);
      mkdirSync(root);
      mkdirSync(bin);
      const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      const git = (...args) => execFileSync(realGit, args, { cwd: upstream, encoding: "utf8" });
      git("init", "--quiet");
      writeFileSync(join(upstream, "payload"), "owned SDK contents\n");
      git("add", "payload");
      git("-c", "user.name=SDK fixture", "-c", "user.email=sdk@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "fixture");
      git("-c", "tag.gpgsign=false", "tag", "workswarm0.2.6");
      writeFileSync(join(bin, "git"), `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == clone ]]; then
  attempt=0
  [[ ! -f "$CLONE_COUNTER" ]] || read -r attempt < "$CLONE_COUNTER"
  attempt=$((attempt + 1))
  printf '%s\\n' "$attempt" > "$CLONE_COUNTER"
  if (( attempt <= CLONE_FAILURES )); then
    mkdir -p "\${@: -1}"
    printf 'partial transfer' > "\${@: -1}/partial"
    exit 1
  fi
elif [[ "$SCENARIO" == wrong-tag ]]; then
  printf 'unexpected-tag\\n'
  exit 0
fi
exec "$REAL_GIT" "$@"
`, { mode: 0o755 });
      if (scenario === "move-failure") {
        writeFileSync(join(bin, "mv"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
      }
      if (scenario === "empty" || scenario === "foreign") mkdirSync(src);
      if (scenario === "foreign") writeFileSync(join(src, ".owned"), "do not overwrite");
      const result = spawnSync("bash", ["-ec", `${shellFunction("clone_pinned_sdk")}\nclone_pinned_sdk`], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REAL_GIT: realGit,
          jw_root: root, jw_src: src, jw_tag: "workswarm0.2.6", jw_git_url: `file://${upstream}`,
          CLONE_COUNTER: counter, CLONE_FAILURES: scenario === "retry-success" ? "2" : scenario === "exhausted" ? "3" : "0",
          SCENARIO: scenario },
        encoding: "utf8", timeout: 30_000,
      });
      assert.ifError(result.error);
      const success = scenario === "retry-success" || scenario === "empty";
      if (success) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(join(src, "payload"), "utf8"), "owned SDK contents\n");
        assert.equal(execFileSync(realGit, ["-C", src, "describe", "--tags", "--exact-match"], { encoding: "utf8" }).trim(), "workswarm0.2.6");
        assert.equal(existsSync(join(src, "partial")), false);
      } else {
        assert.notEqual(result.status, 0, result.stderr);
        if (scenario === "foreign") assert.equal(readFileSync(join(src, ".owned"), "utf8"), "do not overwrite");
        else assert.equal(existsSync(src), false);
      }
      assert.equal(existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0,
        scenario === "foreign" ? 0 : ["retry-success", "exhausted"].includes(scenario) ? 3 : 1);
      assert.deepEqual(readdirSync(root).filter(name => name.startsWith(".sdk-clone.")), []);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
}

// uv sync fetches openjiuwen from gitcode during setup, and the adjacent
// pinned PyInstaller install is another network-backed provisioning step.
// Both installers must retry transient failures a bounded number of times,
// log every attempt distinctly, and still fail closed as SWARM_UNAVAILABLE
// (which scripts/with-jiuwenswarm.sh reports as BLOCKED) when exhausted.
function makeSetupFixture() {
  const temporary = mkdtempSync(join(tmpdir(), "sd-jw-setup-"));
  const bin = join(temporary, "bin");
  const root = join(temporary, "root");
  const src = join(root, "src");
  const home = join(temporary, "home");
  const instance = "sd-setup-test";
  const state = join(temporary, "state");
  const uvLog = join(temporary, "uv.log");
  const sleepLog = join(temporary, "sleep.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(src, ".git"), { recursive: true });
  mkdirSync(join(src, ".venv", "bin"), { recursive: true });
  mkdirSync(state, { recursive: true });
  // The Node twin probes `import PyInstaller` before its pinned uv pip install;
  // exit non-zero so the install step runs in every scenario.
  writeFileSync(join(src, ".venv", "bin", "python"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(src, ".venv", "bin", "jiuwenswarm-init"), `#!/usr/bin/env bash
set -euo pipefail
name=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --name) name="$2"; shift 2 ;;
    *) shift ;;
  esac
done
workspace="\${JIUWENSWARM_HOME:-$HOME}/.jiuwenswarm-instances/$name"
mkdir -p "$workspace/config"
printf 'progressive_tool_enabled: true\\n' > "$workspace/config/config.yaml"
exit 0
`, { mode: 0o755 });
  writeFileSync(join(bin, "git"), `#!/usr/bin/env bash
if [[ "\${1:-}" == "--version" ]]; then echo "git version 2.0.0"; exit 0; fi
if [[ "\${1:-}" == "-C" && "\${3:-}" == "describe" ]]; then echo "workswarm0.2.6"; exit 0; fi
echo "unexpected fake git args: $*" >&2
exit 1
`, { mode: 0o755 });
  writeFileSync(join(bin, "python3"), `#!/usr/bin/env bash
if [[ "\${1:-}" == "-" ]]; then cat >/dev/null; fi
exit 0
`, { mode: 0o755 });
  writeFileSync(join(bin, "sleep"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(sleepLog)}
`, { mode: 0o755 });
  writeFileSync(join(bin, "uv"), `#!/usr/bin/env bash
set -uo pipefail
printf '%s\\n' "$*" >> "$UV_LOG"
case "\${1:-}" in
  --version) exit 0 ;;
  sync)
    count=0
    [[ ! -f "$UV_STATE/sync.count" ]] || read -r count < "$UV_STATE/sync.count"
    count=$((count + 1))
    printf '%s\\n' "$count" > "$UV_STATE/sync.count"
    if (( count <= UV_SYNC_FAILURES )); then
      echo "error: Failed to download and build openjiuwen @ gitcode" >&2
      exit 1
    fi
    ;;
  pip)
    count=0
    [[ ! -f "$UV_STATE/pip.count" ]] || read -r count < "$UV_STATE/pip.count"
    count=$((count + 1))
    printf '%s\\n' "$count" > "$UV_STATE/pip.count"
    if (( count <= UV_PIP_FAILURES )); then
      echo "error: Failed to install pinned PyInstaller" >&2
      exit 1
    fi
    ;;
  *)
    echo "unexpected fake uv args: $*" >&2
    exit 1
    ;;
esac
exit 0
`, { mode: 0o755 });
  return { temporary, bin, root, src, home, instance, state, uvLog, sleepLog };
}

function setupFixtureEnv(fixture, { syncFailures, pipFailures, runtimeDir }) {
  const env = {
    ...process.env,
    PATH: `${fixture.bin}:${process.env.PATH}`,
    UV_LOG: fixture.uvLog,
    UV_STATE: fixture.state,
    UV_SYNC_FAILURES: String(syncFailures),
    UV_PIP_FAILURES: String(pipFailures),
    SCIENCE_AGENT_JIUWENSWARM_OVERRIDES: "1",
    SCIENCE_AGENT_PYTHON_PATH: join(fixture.bin, "python3"),
    JIUWENSWARM_ROOT: fixture.root,
    JIUWENSWARM_SRC: fixture.src,
    JIUWENSWARM_HOME: fixture.home,
    JIUWENSWARM_INSTANCE: fixture.instance,
    JIUWENSWARM_TAG: "workswarm0.2.6",
  };
  if (runtimeDir) env.CI_RUNTIME_DIR = runtimeDir;
  return env;
}

const fileCount = path => existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
const uvScenarios = [
  { name: "sync recovers after two transient failures", syncFailures: 2, pipFailures: 0, status: 0, syncCalls: 3, pipCalls: 1 },
  { name: "sync exhausting three attempts fails closed", syncFailures: 3, pipFailures: 0, status: 1, syncCalls: 3, pipCalls: 0 },
  { name: "pip install recovers after two transient failures", syncFailures: 0, pipFailures: 2, status: 0, syncCalls: 1, pipCalls: 3 },
  { name: "pip install exhausting three attempts fails closed", syncFailures: 0, pipFailures: 3, status: 1, syncCalls: 1, pipCalls: 3 },
];

function assertUvProvisioningResult(fixture, result, scenario, { shell = false } = {}) {
  assert.ifError(result.error);
  assert.equal(result.status, scenario.status, result.stderr);
  assert.equal(fileCount(join(fixture.state, "sync.count")), scenario.syncCalls, "sync attempts are bounded to three");
  assert.equal(fileCount(join(fixture.state, "pip.count")), scenario.pipCalls, "pip install attempts are bounded to three");
  const uvLines = readFileSync(fixture.uvLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
  const syncLines = uvLines.filter(line => line.startsWith("sync "));
  const pipLines = uvLines.filter(line => line.startsWith("pip "));
  assert.equal(syncLines.length, scenario.syncCalls);
  assert.ok(syncLines.every(line => line === "sync --python 3.12 --no-default-groups"),
    `sync args must stay exact: ${syncLines.join(" | ")}`);
  assert.equal(pipLines.length, scenario.pipCalls);
  assert.ok(pipLines.every(line => line.startsWith("pip install ")
    && line.includes("pyinstaller==6.20.0") && line.includes("pyinstaller-hooks-contrib==2026.4")),
    `pinned install args must stay exact: ${pipLines.join(" | ")}`);
  assert.match(result.stderr, /JiuwenSwarm: uv sync attempt 1\/3\.\.\./);
  if (scenario.syncFailures > 0) {
    for (const attempt of [1, 2, 3]) {
      assert.match(result.stderr, new RegExp(`JiuwenSwarm: uv sync attempt ${attempt}\/3`));
    }
    assert.match(result.stderr, /uv sync attempt 1\/3 failed; retrying in 1s/);
    assert.match(result.stderr, /uv sync attempt 2\/3 failed; retrying in 2s/);
  }
  if (scenario.pipFailures > 0) {
    for (const attempt of [1, 2, 3]) {
      assert.match(result.stderr, new RegExp(`JiuwenSwarm: uv pip install attempt ${attempt}\/3`));
    }
    assert.match(result.stderr, /uv pip install attempt 1\/3 failed; retrying in 1s/);
    assert.match(result.stderr, /uv pip install attempt 2\/3 failed; retrying in 2s/);
  }
  const retryDelays = scenario.syncFailures > 0 || scenario.pipFailures > 0
    ? "1\n2\n" : undefined;
  const sleeps = existsSync(fixture.sleepLog) ? readFileSync(fixture.sleepLog, "utf8") : undefined;
  // The Node twin uses real timers instead of the fake sleep binary on PATH.
  if (shell) assert.equal(sleeps, retryDelays);
  if (scenario.status !== 0) {
    assert.match(result.stderr, /SWARM_UNAVAILABLE/);
    assert.match(result.stderr, /giving up \(SWARM_UNAVAILABLE\)/);
    assert.match(result.stderr, /failed after 3 attempts/);
    assert.doesNotMatch(result.stderr, /Done\. Start it with:/);
    if (scenario.syncFailures > 0) assert.match(result.stderr, /uv sync failed after 3 attempts/);
    if (scenario.pipFailures > 0) assert.match(result.stderr, /uv pip install failed after 3 attempts/);
    if (shell) assert.equal(existsSync(join(fixture.home, ".sciencediscovery-owned")), false);
  } else {
    assert.match(result.stderr, /Done\. Start it with:/);
    if (shell) assert.equal(existsSync(join(fixture.home, ".sciencediscovery-owned")), true);
  }
}

for (const scenario of uvScenarios) {
  test(`bash setup retries provisioning uv steps with logs (${scenario.name})`, () => {
    const fixture = makeSetupFixture();
    try {
      const result = spawnSync("bash", ["scripts/jiuwenswarm.sh", "setup"], {
        cwd: repo, env: setupFixtureEnv(fixture, scenario), encoding: "utf8", timeout: 30_000,
      });
      assertUvProvisioningResult(fixture, result, scenario, { shell: true });
    } finally { rmSync(fixture.temporary, { recursive: true, force: true }); }
  });
}

for (const scenario of uvScenarios) {
  test(`Node setup retries provisioning uv steps with logs (${scenario.name})`, () => {
    const fixture = makeSetupFixture();
    try {
      const result = spawnSync(process.execPath, ["scripts/jiuwenswarm.mjs", "setup"], {
        cwd: repo, env: setupFixtureEnv(fixture, scenario), encoding: "utf8", timeout: 30_000,
      });
      assertUvProvisioningResult(fixture, result, scenario);
    } finally { rmSync(fixture.temporary, { recursive: true, force: true }); }
  });
}

test("with-jiuwenswarm keeps BLOCKED/SWARM_UNAVAILABLE when provisioning retries are exhausted", () => {
  const fixture = makeSetupFixture();
  try {
    const result = spawnSync("bash", ["scripts/with-jiuwenswarm.sh", "true"], {
      cwd: repo,
      env: setupFixtureEnv(fixture, { syncFailures: 3, pipFailures: 0, runtimeDir: join(fixture.temporary, "runtime") }),
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /BLOCKED: JiuwenSwarm could not be installed/);
    assert.match(result.stderr, /SWARM_UNAVAILABLE/);
  } finally { rmSync(fixture.temporary, { recursive: true, force: true }); }
});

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

test("CI_SWARM_AUTO_PORTS updates both instances.yaml and bootstrap .env when stopped", () => {
  const temporary = mkdtempSync(join(tmpdir(), "sd-swarm-ports-"));
  try {
    const home = join(temporary, "home");
    const bin = join(temporary, "src/.venv/bin");
    const stubPkg = join(temporary, "pylib");
    const instance = "sd-port-test";
    const workspace = join(home, ".jiuwenswarm-instances", instance);
    mkdirSync(join(workspace, "config"), { recursive: true });
    mkdirSync(join(home, ".jiuwenswarm"), { recursive: true });
    mkdirSync(bin, { recursive: true });
    mkdirSync(stubPkg, { recursive: true });
    writeFileSync(join(stubPkg, "yaml.py"), `import json
def safe_load(text):
    return json.loads(text)
def safe_dump(data):
    return json.dumps(data)
`);
    writeFileSync(join(workspace, "config/config.yaml"), "progressive_tool_enabled: true\n");
    writeFileSync(join(workspace, ".env"), "AGENT_SERVER_PORT=19092\nWEB_PORT=20000\nGATEWAY_PORT=20001\nFRONTEND_PORT=6173\n");
    const registryPath = join(home, ".jiuwenswarm/instances.yaml");
    writeFileSync(registryPath, JSON.stringify({
      instances: { [instance]: { ports: { agent_server: 19092, web: 20000, gateway: 20001, frontend: 6173 } } },
    }));
    writeFileSync(join(bin, "python"), `#!/usr/bin/env bash\nPYTHONPATH="${stubPkg}" exec python3 "$@"\n`, { mode: 0o755 });
    const start = service.indexOf("\napply_config() {");
    const end = service.indexOf("\n}\n", service.indexOf("\nPY\n  fi\n", start));
    assert.ok(start >= 0 && end > start, "apply_config must exist in scripts/jiuwenswarm.sh");
    const applyConfigFn = service.slice(start + 1, end + 3);
    const runApply = (extraEnv, running = false) => {
      const script = [
        "set -euo pipefail",
        `JIUWENSWARM_HOME=${JSON.stringify(home)}`,
        `jw_instance=${JSON.stringify(instance)}`,
        `jw_bin=${JSON.stringify(bin)}`,
        "instance_workspace() { echo \"$JIUWENSWARM_HOME/.jiuwenswarm-instances/$jw_instance\"; }",
        `is_up() { return ${running ? 0 : 1}; }`,
        applyConfigFn,
        "apply_config",
      ].join("\n");
      execFileSync("bash", ["-c", script], {
        cwd: repo,
        env: { ...process.env, ...extraEnv },
        encoding: "utf8",
      });
    };
    runApply({ CI_SWARM_AUTO_PORTS: "1" });
    const envText = readFileSync(join(workspace, ".env"), "utf8");
    const registry = JSON.parse(readFileSync(registryPath, "utf8"));
    const ports = ["AGENT_SERVER_PORT", "WEB_PORT", "GATEWAY_PORT", "FRONTEND_PORT"].map(key => {
      const match = envText.match(new RegExp(`^${key}=(\\d+)$`, "m"));
      assert.ok(match, `${key} missing from .env`);
      return Number(match[1]);
    });
    assert.equal(new Set(ports).size, 4, `ports must be distinct: ${ports.join(",")}`);
    assert.deepEqual(registry.instances[instance].ports, {
      agent_server: ports[0], web: ports[1], gateway: ports[2], frontend: ports[3],
    });
    // Running instances keep their live ports untouched even when CI_SWARM_AUTO_PORTS=1.
    runApply({ CI_SWARM_AUTO_PORTS: "1" }, true);
    assert.deepEqual(JSON.parse(readFileSync(registryPath, "utf8")).instances[instance].ports, {
      agent_server: ports[0], web: ports[1], gateway: ports[2], frontend: ports[3],
    });
    // Explicit override updates both files when stopped.
    runApply({ CI_SWARM_AUTO_PORTS: "0", CI_SWARM_GATEWAY_PORT: "29123" });
    assert.match(readFileSync(join(workspace, ".env"), "utf8"), /^GATEWAY_PORT=29123$/m);
    assert.equal(JSON.parse(readFileSync(registryPath, "utf8")).instances[instance].ports.gateway, 29123);
  } finally { rmSync(temporary, { recursive: true, force: true }); }
});

/** Reserve a set of distinct loopback ports, then release them for the fixture. */
function allocateFreePorts(count) {
  return new Promise((resolvePorts, reject) => {
    const child = spawn(process.execPath, ["-e", `
      const net = require("node:net");
      const servers = [];
      (async () => {
        for (let i = 0; i < ${count}; i++) {
          const server = net.createServer();
          await new Promise((resolve, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", resolve); });
          servers.push(server);
        }
        process.stdout.write(JSON.stringify(servers.map(server => server.address().port)));
        for (const server of servers) server.close();
      })().catch(error => { console.error(error); process.exit(1); });
    `], { stdio: ["ignore", "pipe", "inherit"] });
    let buffer = "";
    child.stdout.on("data", chunk => { buffer += chunk; });
    child.once("error", reject);
    child.once("exit", code => {
      if (code !== 0) { reject(new Error(`port allocation exited ${code}`)); return; }
      try { resolvePorts(JSON.parse(buffer)); } catch (error) { reject(error); }
    });
  });
}

/** Start an external TCP listener owned by the test process, not by cmd_start. */
function spawnExternalListeners(ports) {
  return new Promise((resolveReady, reject) => {
    const child = spawn(process.execPath, ["-e", `
      const net = require("node:net");
      let remaining = process.argv.length - 1;
      for (const port of process.argv.slice(1).map(Number)) {
        net.createServer(socket => socket.end()).listen(port, "127.0.0.1", () => {
          if (--remaining === 0) process.stdout.write("ready\\n");
        });
      }
      setInterval(() => {}, 1000);
    `, ...ports.map(String)], { stdio: ["ignore", "pipe", "ignore"] });
    let buffer = "";
    child.stdout.on("data", chunk => {
      buffer += chunk;
      if (buffer.includes("ready")) resolveReady(child);
    });
    child.once("error", reject);
    child.once("exit", code => { if (!buffer.includes("ready")) reject(new Error(`external listener exited ${code}`)); });
  });
}

/**
 * Run the shipped `cmd_start` shell logic with a real `apply_config` port
 * probe (stubbed socket/yaml only) and a fake `jiuwenswarm-start`. Ports come
 * from the caller's dynamically allocated free pool. The fake launcher keeps
 * `--stop` intentionally non-destructive (it only clears status), so the test
 * proves cmd_start itself terminates the real launcher process tree.
 */
function runStartRetryScenario(temporary, scenario, ports, { timeout = 30_000 } = {}) {
  const home = join(temporary, "home");
  const state = join(temporary, "state");
  const bin = join(home, "src/.venv/bin");
  const stubPkg = join(temporary, "pylib");
  const instance = "sd-start-retry";
  const workspace = join(home, ".jiuwenswarm-instances", instance);
  mkdirSync(join(workspace, "config"), { recursive: true });
  mkdirSync(join(home, ".jiuwenswarm"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stubPkg, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(stubPkg, "yaml.py"), `import json
def safe_load(text):
    return json.loads(text)
def safe_dump(data):
    return json.dumps(data)
`);
  writeFileSync(join(stubPkg, "socket.py"), `import os
AF_INET = 2
SOCK_STREAM = 1
def _next_port():
    path = os.environ["TEST_PORT_COUNTER"]
    index = int(open(path, encoding="utf-8").read().strip() or "0") if os.path.exists(path) else 0
    ports = os.environ["TEST_PORTS"].split(",")
    if index >= len(ports):
        raise RuntimeError("test port pool exhausted")
    open(path, "w", encoding="utf-8").write(str(index + 1))
    return int(ports[index])
class socket:
    def __init__(self, *args, **kwargs):
        self._port = None
    def bind(self, address):
        self._port = _next_port()
    def getsockname(self):
        return ("127.0.0.1", self._port)
    def close(self):
        pass
`);
  writeFileSync(join(workspace, "config/config.yaml"), "progressive_tool_enabled: true\n");
  writeFileSync(join(workspace, ".env"), "AGENT_SERVER_PORT=19092\nWEB_PORT=20000\nGATEWAY_PORT=20001\nFRONTEND_PORT=6173\n");
  writeFileSync(join(home, ".jiuwenswarm/instances.yaml"), JSON.stringify({
    instances: { [instance]: { ports: { agent_server: 19092, web: 20000, gateway: 20001, frontend: 6173 } } },
  }));
  writeFileSync(join(bin, "python"), `#!/usr/bin/env bash\nPYTHONPATH=${JSON.stringify(stubPkg)} exec python3 "$@"\n`, { mode: 0o755 });
  writeFileSync(join(bin, "jiuwenswarm-start"), `#!/usr/bin/env bash
set -uo pipefail
state=${JSON.stringify(state)}
home=${JSON.stringify(home)}
instance=${JSON.stringify(instance)}
scenario=${JSON.stringify(scenario)}
node_bin=${JSON.stringify(process.execPath)}
mode=""
for argument in "$@"; do
  case "$argument" in
    app|--status|--stop) mode="$argument"; break ;;
  esac
done
case "$mode" in
  --status)
    if [[ -f "$state/status" ]]; then cat "$state/status"; else printf 'Status: stopped\\n'; fi
    ;;
  --stop)
    printf 'stop\\n' >> "$state/stops"
    rm -f "$state/status"
    exit 0
    ;;
  app)
    attempt=0
    [[ ! -f "$state/attempts" ]] || read -r attempt < "$state/attempts"
    attempt=$((attempt + 1))
    printf '%s\\n' "$attempt" > "$state/attempts"
    env_file="$home/.jiuwenswarm-instances/$instance/.env"
    gateway="$(sed -n 's/^GATEWAY_PORT=//p' "$env_file" | head -n1)"
    web="$(sed -n 's/^WEB_PORT=//p' "$env_file" | head -n1)"
    printf '%s %s\\n' "$gateway" "$web" >> "$state/ports"
    printf '%s\\n' "$$" > "$state/launcher-$attempt.pid"
    printf '%s\\n' "$$" >> "$state/pids"
    if (( attempt > 1 )); then
      previous=$((attempt - 1))
      for role in launcher child; do
        pid_file="$state/$role-$previous.pid"
        [[ -f "$pid_file" ]] || continue
        previous_pid="$(cat "$pid_file")"
        if [[ -n "$previous_pid" ]] && kill -0 "$previous_pid" 2>/dev/null; then
          status_text="$(ps -o stat= -p "$previous_pid" 2>/dev/null | tr -d '[:space:]')"
          if [[ -n "$status_text" && "$status_text" != Z* ]]; then
            printf '%s %s alive\\n' "$role" "$previous_pid" >> "$state/previous-alive"
          fi
        fi
      done
    fi
    if [[ "$scenario" == "non-bind-failure" ]]; then
      printf 'Traceback: startup configuration failed before binding ports\\n' >&2
      exit 1
    fi
    if [[ "$scenario" == "exhausted" || ( "$scenario" == "retry-success" && "$attempt" -eq 1 ) ]]; then
      printf "OSError: [Errno 98] error while attempting to bind on address ('127.0.0.1', %s): [errno 98] address already in use\\n" "$gateway" >&2
      exit 1
    fi
    if [[ "$scenario" == "delayed-owned-bind" && "$attempt" -eq 1 ]]; then
      "$node_bin" -e 'const net=require("node:net");for(const p of process.argv.slice(1).map(Number))net.createServer(s=>s.end()).listen(p,"127.0.0.1");setInterval(()=>{},1000);' "$gateway" "$web" </dev/null >/dev/null 2>&1 &
      printf '%s\\n' "$!" > "$state/child-$attempt.pid"
      printf '%s\\n' "$!" >> "$state/pids"
      printf 'Status: running\\n  gateway: %s\\n  web: %s\\n' "$gateway" "$web" > "$state/status"
      sleep 5
      printf "OSError: [Errno 98] error while attempting to bind on address ('127.0.0.1', %s): [errno 98] address already in use\\n" "$gateway" >&2
      exit 1
    fi
    if [[ "$scenario" == "foreign-delayed-retry" && "$attempt" -eq 1 ]]; then
      sleep 60 &
      printf '%s\\n' "$!" > "$state/child-$attempt.pid"
      printf '%s\\n' "$!" >> "$state/pids"
      printf 'Status: running\\n  gateway: %s\\n  web: %s\\n' "$gateway" "$web" > "$state/status"
      sleep 5
      printf "OSError: [Errno 98] error while attempting to bind on address ('127.0.0.1', %s): [errno 98] address already in use\\n" "$gateway" >&2
      exit 1
    fi
    "$node_bin" -e 'const http=require("node:http");for(const p of process.argv.slice(1).map(Number))http.createServer((q,s)=>{s.statusCode=404;s.end("ok");}).listen(p,"127.0.0.1");setInterval(()=>{},1000);' "$gateway" "$web" </dev/null >/dev/null 2>&1 &
    printf '%s\\n' "$!" > "$state/child-$attempt.pid"
    printf '%s\\n' "$!" >> "$state/pids"
    printf 'Status: running\\n  gateway: %s\\n  web: %s\\n' "$gateway" "$web" > "$state/status"
    trap 'exit 0' TERM INT
    while :; do sleep 0.2; done
    ;;
esac
`, { mode: 0o755 });
  const start = service.indexOf("\napply_config() {");
  const end = service.indexOf("\n}\n", service.indexOf("\nPY\n  fi\n", start));
  assert.ok(start >= 0 && end > start, "apply_config must exist in scripts/jiuwenswarm.sh");
  const applyConfigFn = service.slice(start + 1, end + 3);
  const script = [
    "set -uo pipefail",
    `export JIUWENSWARM_HOME=${JSON.stringify(home)}`,
    `export JIUWENSWARM_INSTANCE=${JSON.stringify(instance)}`,
    `jw_instance=${JSON.stringify(instance)}`,
    `jw_data_dir="$JIUWENSWARM_HOME/.jiuwenswarm"`,
    `jw_bin=${JSON.stringify(bin)}`,
    `jw_log=${JSON.stringify(join(home, `jiuwenswarm-${instance}.log`))}`,
    `repository_root=${JSON.stringify(repo)}`,
    "export CI_SWARM_AUTO_PORTS=1",
    `export TEST_PORT_COUNTER=${JSON.stringify(join(state, "port-counter"))}`,
    `export TEST_PORTS=${JSON.stringify(ports.join(","))}`,
    'instance_workspace() { echo "$JIUWENSWARM_HOME/.jiuwenswarm-instances/$jw_instance"; }',
    "is_up() { return 1; }",
    "verify_compatibility_patches() { :; }",
    'swarm_runtime() { env "$@"; }',
    'swarm_runtime_exec() { exec env "$@"; }',
    'jw() { local tool="$1"; shift; "$jw_bin/$tool" "$@"; }',
    shellFunction("port_budget_seconds"),
    shellFunction("log_has_bind_conflict"),
    shellFunction("listener_ownership"),
    shellFunction("instance_pids"),
    shellFunction("terminate_instance"),
    shellFunction("web_http_accepts"),
    shellFunction("status_state"),
    shellFunction("tcp_accepts"),
    applyConfigFn,
    shellFunction("cmd_start"),
    "cmd_start",
  ].join("\n");
  const result = spawnSync("bash", ["-c", script], {
    cwd: repo,
    env: { ...process.env, NODE_BIN: process.execPath },
    encoding: "utf8",
    timeout,
  });
  const pidsFile = join(state, "pids");
  if (existsSync(pidsFile)) {
    for (const pid of readFileSync(pidsFile, "utf8").split(/\s+/).filter(Boolean)) {
      try { process.kill(Number(pid), "SIGTERM"); } catch {}
    }
  }
  return { result, state };
}

for (const scenario of ["retry-success", "exhausted"]) {
  test(`start retries a probe-close port bind conflict with fresh ports (${scenario})`, async () => {
    const temporary = mkdtempSync(join(tmpdir(), "sd-start-retry-"));
    try {
      const ports = await allocateFreePorts(12);
      const { result, state } = runStartRetryScenario(temporary, scenario, ports);
      assert.ifError(result.error);
      const attempts = Number(readFileSync(join(state, "attempts"), "utf8").trim());
      const used = readFileSync(join(state, "ports"), "utf8").trimEnd().split("\n");
      const stops = existsSync(join(state, "stops"))
        ? readFileSync(join(state, "stops"), "utf8").trim().split("\n").filter(Boolean).length : 0;
      if (scenario === "retry-success") {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(attempts, 2, "one bind conflict then a successful retry");
        assert.equal(used.length, 2);
        assert.notEqual(used[0], used[1], "the retry must use a freshly probed port pair");
        assert.match(result.stderr, /attempt 1\/3 hit a port bind conflict/);
        assert.match(result.stderr, /instance sd-start-retry is up/);
        assert.ok(stops >= 1, "the failed instance is stopped before the retry");
      } else {
        assert.notEqual(result.status, 0, "persistent bind conflicts must still fail");
        assert.equal(attempts, 3, "retry budget is bounded to three attempts");
        assert.equal(used.length, 3);
        assert.equal(new Set(used).size, 3, "each attempt probes fresh ports");
        assert.match(result.stderr, /SWARM_UNAVAILABLE/);
        assert.match(result.stderr, /EADDRINUSE/);
        assert.equal(stops, 3, "every failed instance is cleaned up before the next attempt or failure");
      }
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
}

test("a delayed EADDRINUSE after both TCP ports accept still triggers fresh-port retry", { timeout: 25_000 }, async () => {
  const temporary = mkdtempSync(join(tmpdir(), "sd-start-retry-"));
  try {
    const ports = await allocateFreePorts(12);
    const { result, state } = runStartRetryScenario(temporary, "delayed-owned-bind", ports);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(Number(readFileSync(join(state, "attempts"), "utf8").trim()), 2,
      "the instance that logs EADDRINUSE after TCP accepts must be retried, not reported up");
    assert.match(result.stderr, /attempt 1\/3 hit a port bind conflict/);
    assert.match(result.stderr, /instance sd-start-retry is up/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("a foreign listener on probed ports triggers retry and the old process tree is gone before retry", { timeout: 25_000 }, async () => {
  const temporary = mkdtempSync(join(tmpdir(), "sd-start-retry-"));
  let closeExternal;
  try {
    const ports = await allocateFreePorts(12);
    // First attempt: web=ports[1], gateway=ports[2].
    const external = await spawnExternalListeners([ports[1], ports[2]]);
    closeExternal = () => { try { external.kill("SIGKILL"); } catch {} };
    const { result, state } = runStartRetryScenario(temporary, "foreign-delayed-retry", ports);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(Number(readFileSync(join(state, "attempts"), "utf8").trim()), 2,
      "a foreign listener on a probed port must not be reported up");
    assert.match(result.stderr, /attempt 1\/3 hit a port bind conflict/);
    assert.match(result.stderr, /instance sd-start-retry is up/);
    assert.equal(existsSync(join(state, "previous-alive")), false,
      "the failed launcher and its child must be terminated before the retry starts");
    for (const role of ["launcher", "child"]) {
      const pid = Number(readFileSync(join(state, `${role}-1.pid`), "utf8").trim());
      let alive = false;
      try {
        const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
        alive = Boolean(stat) && !stat.startsWith("Z");
      } catch {}
      assert.equal(alive, false, `old ${role} process ${pid} must be gone before retrying`);
    }
  } finally {
    closeExternal?.();
    rmSync(temporary, { recursive: true, force: true });
  }
});

test("a non-bind startup failure fails immediately without retrying", { timeout: 15_000 }, async () => {
  const temporary = mkdtempSync(join(tmpdir(), "sd-start-retry-"));
  try {
    const ports = await allocateFreePorts(12);
    const { result, state } = runStartRetryScenario(temporary, "non-bind-failure", ports);
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.equal(Number(readFileSync(join(state, "attempts"), "utf8").trim()), 1,
      "only bind collisions are retried");
    assert.match(result.stderr, /exited before its ports came up/);
    assert.doesNotMatch(result.stderr, /hit a port bind conflict/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
