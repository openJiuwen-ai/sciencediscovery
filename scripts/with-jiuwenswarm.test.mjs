// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
const repo = fileURLToPath(new URL("../", import.meta.url));

// Both instance helpers and the adapter are stand-ins: this is the wrapper's
// own control flow (which helper it drives, which interpreter it runs the
// adapter with, what it hands the command and what it stops), not JiuwenSwarm.
const shellHelper = `#!/usr/bin/env bash
set -u
echo "sh $1" >> "$TRACE"
case "$1" in
  start) touch "$STATE/running" ;;
  stop) rm -f "$STATE/running" ;;
  status) [[ -f "$STATE/running" ]] ;;
  env)
    printf 'export JIUWENSWARM_GATEWAY_URL=ws://127.0.0.1:20001/tui\\n'
    printf 'export JIUWENSWARM_MGMT_URL=ws://127.0.0.1:20002/ws\\n' ;;
esac
`;
const nodeHelper = [
  'import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";',
  'import { join } from "node:path";',
  "const command = process.argv[2];",
  'appendFileSync(process.env.TRACE, `mjs ${command}\\n`);',
  'const running = join(process.env.STATE, "running");',
  'if (command === "start") writeFileSync(running, "");',
  'if (command === "stop") rmSync(running, { force: true });',
  'if (command === "status") process.exit(existsSync(running) ? 0 : 1);',
  'if (command === "env") {',
  '  console.log("export JIUWENSWARM_GATEWAY_URL=ws://127.0.0.1:20001/tui");',
  '  console.log("export JIUWENSWARM_MGMT_URL=ws://127.0.0.1:20002/ws");',
  "}",
].join("\n");
const fakePython = `#!/usr/bin/env bash
case "$1" in
  -c) exec node -e 'const server = require("node:net").createServer(); server.listen(0, "127.0.0.1", () => { console.log(server.address().port); server.close(); })' ;;
  -m|-) exec node "$FAKE_SERVER" ;;
esac
`;
const fakeServer = [
  'import { appendFileSync } from "node:fs";',
  'import { createServer } from "node:http";',
  "const server = createServer((request, response) => {",
  '  if (request.url !== "/agent/info") { response.writeHead(404).end(); return; }',
  '  appendFileSync(process.env.TRACE, `adapter ${process.env.JIUWENSWARM_GATEWAY_URL} ${process.env.JIUWENSWARM_MGMT_URL}\\n`);',
  '  response.writeHead(200, { "content-type": "application/json" });',
  '  response.end(JSON.stringify({ adapter: true, executor: "jiuwenswarm", jiuwenswarm: { reachable: true } }));',
  "});",
  'server.listen(Number(process.env.SCIENCE_AGENT_PORT || 0), "127.0.0.1", () => {',
  '  console.log(`SD_BOUND_ADAPTER_PORT=${server.address().port}`);',
  "});",
].join("\n");
const uv = `#!/usr/bin/env bash
set -eu
[[ "$1" == sync ]] || exit 2
python="$UV_PROJECT_ENVIRONMENT/bin/python"
[[ "$FAKE_VENV_LAYOUT" == windows ]] && python="$UV_PROJECT_ENVIRONMENT/Scripts/python.exe"
mkdir -p "$(dirname "$python")"
cp "$FAKE_PYTHON" "$python"
`;
const uname = '#!/usr/bin/env bash\nprintf \'%s\\n\' "$FAKE_UNAME"\n';

const listening = port => new Promise(done => {
  const socket = createConnection({ port, host: "127.0.0.1" });
  socket.once("connect", () => { socket.destroy(); done(true); });
  socket.once("error", () => done(false));
});

for (const { host, venv, helper } of [
  { host: "Linux", venv: "posix", helper: "sh" },
  { host: "MINGW64_NT-10.0-19045", venv: "windows", helper: "mjs" },
  { host: "Darwin", venv: "posix", helper: "mjs" },
]) {
  test(`the JiuwenSwarm wrapper hands over a reachable adapter and stops what it started (${host}, ${venv} venv)`, async () => {
    // A space in every path: the wrapper must keep them whole.
    const temporary = mkdtempSync(join(tmpdir(), "sd-with-swarm-"));
    const root = join(temporary, "repo with space"), state = join(temporary, "state with space"), bin = join(temporary, "bin");
    const trace = join(temporary, "trace");
    try {
      for (const directory of ["scripts", "services/adapter"]) mkdirSync(join(root, directory), { recursive: true });
      mkdirSync(state, { recursive: true });
      mkdirSync(bin, { recursive: true });
      copyFileSync(join(repo, "scripts/with-jiuwenswarm.sh"), join(root, "scripts/with-jiuwenswarm.sh"));
      writeFileSync(join(root, "scripts/jiuwenswarm.sh"), shellHelper, { mode: 0o755 });
      writeFileSync(join(root, "scripts/jiuwenswarm.mjs"), nodeHelper);
      writeFileSync(join(temporary, "python"), fakePython, { mode: 0o755 });
      writeFileSync(join(temporary, "server.mjs"), fakeServer);
      writeFileSync(join(bin, "uv"), uv, { mode: 0o755 });
      writeFileSync(join(bin, "uname"), uname, { mode: 0o755 });
      const env = {
        ...process.env, PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
        CI_RUNTIME_DIR: state, FAKE_SERVER: join(temporary, "server.mjs"), FAKE_PYTHON: join(temporary, "python"),
        FAKE_VENV_LAYOUT: venv, FAKE_UNAME: host, JIUWENSWARM_INSTANCE: "sd-wrapper-test", STATE: state, TRACE: trace,
      };
      for (const name of ["JIUWENSWARM_HOME", "SCIENCE_AGENT_TEST_ADAPTER_PORT"]) delete env[name];
      const output = execFileSync("bash", [join(root, "scripts/with-jiuwenswarm.sh"), process.execPath, "-e", [
        "fetch(process.env.SCIENCE_AGENT_ADAPTER_URL + '/agent/info').then(response => response.json()).then(info => {",
        "  console.log(JSON.stringify({ executor: process.env.SCIENCE_AGENT_EXECUTOR, url: process.env.SCIENCE_AGENT_ADAPTER_URL, info }));",
        "});",
      ].join(" ")], { env, encoding: "utf8" });
      const handed = JSON.parse(output.trim());
      assert.equal(handed.executor, "jiuwenswarm");
      assert.match(handed.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(handed.info.jiuwenswarm.reachable, true);
      const interpreter = venv === "windows" ? "Scripts/python.exe" : "bin/python";
      assert.equal(readFileSync(join(state, "with-jiuwenswarm", "adapter-env", interpreter), "utf8"), fakePython);
      const lines = readFileSync(trace, "utf8").trimEnd().split("\n");
      // The adapter reports the instance endpoints on every readiness probe
      // and on the command's own request.
      const endpoints = "adapter ws://127.0.0.1:20001/tui ws://127.0.0.1:20002/ws";
      assert.ok(lines.includes(endpoints), "the adapter did not receive the instance endpoints");
      assert.deepEqual(lines.filter(line => !line.startsWith("adapter ")), [
        `${helper} setup`, `${helper} status`, `${helper} start`, `${helper} env`, `${helper} stop`,
      ]);
      assert.equal(await listening(Number(new URL(handed.url).port)), false, "the adapter outlived the command");
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  });
}
