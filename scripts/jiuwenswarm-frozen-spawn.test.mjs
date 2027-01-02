// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
// [D3 P1-3 / F2] The spawn-based instanceStatus cases, split from
// jiuwenswarm-frozen.test.mjs so the tag can say what the fixture means:
// these two cases stage a POSIX shebang stub and spawn it through
// execFile, which Node (>= 22, the repo floor) refuses for .cmd/.bat
// without a shell on win32. A file-level tag (no os:windows) is the only
// shape that satisfies both sides — a declaration-level { skip } aborts
// audit collection (DYNAMIC_REGISTRATION), and a runtime t.skip() throws
// "Forbidden runtime skip" under the frozen plan runner's context Proxy
// (test/support/tagged/node-worker.mjs). With this file untagged for
// windows, a Windows plan never selects these cases; on a POSIX plan the
// guard below is dead code kept for a loud failure if the tags ever
// regress.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import { jwConfig, resolveVenvEntry, instanceStatus } from "./jiuwenswarm.mjs";

function makeTree(temporary) {
  // <temporary> plays cfg.root (.sciencediscovery-data/jiuwenswarm):
  // frozen payload at <root>/frozen/sd-jw/sd-jw.exe (P1-5 layout).
  mkdirSync(join(temporary, "frozen/sd-jw"), { recursive: true });
  writeFileSync(join(temporary, "frozen/sd-jw/sd-jw.exe"), "");
  mkdirSync(join(temporary, "src/.venv/Scripts"), { recursive: true });
  writeFileSync(join(temporary, "src/.venv/Scripts/python.exe"), "");
  return join(temporary, "src/.venv");
}

// [W39/D3 follow-up] The frozen exe prints its --status table on STDERR
// (PyInstaller's bootloader pre-attaches a root stderr handler, so jw's
// basicConfig(stream=sys.stdout) is a no-op in the frozen build), while the
// venv rail prints it on stdout. instanceStatus must parse both rails: a
// stdout-only read made every frozen first-launch fail with
// "Could not read the instance ports" and the adapter started without its
// JiuwenSwarm endpoints.
for (const [label, { stdout, stderr }] of [
  ["venv rail: status table on stdout", { stdout: "Instance: sciencediscovery\nStatus: running\nPorts:\n  gateway: 20001\n  web: 20000\n  agent_server: 19092\n", stderr: "" }],
  ["frozen rail: status table on stderr", { stdout: "", stderr: "Instance: sciencediscovery\nStatus: running\nPorts:\n  gateway: 20001\n  web: 20000\n  agent_server: 19092\n" }],
]) {
  test(`instanceStatus parses both stream rails (${label})`, async (t) => {
    if (process.platform === "win32") {
      t.skip("execFile cannot start a .cmd stub without a shell — POSIX spawn rail only (F2)");
      return;
    }
    const root = `${join(tmpdir(), "sd-frozen-status-")}-${Date.now()}`;
    const venv = makeTree(root);
    // A stub "frozen exe": a shebang + exec-bit node script — the only
    // interpreter guaranteed on the POSIX hosts these cases now run on
    // (the real exe is a PyInstaller binary that cannot be staged in a
    // unit test). argv is reserved for the dispatcher contract
    // (start --status ...), so the fixture travels through the environment.
    const fakeExe = join(root, "fake-status");
    writeFileSync(fakeExe, `#!/usr/bin/env node
      const { stdout, stderr } = JSON.parse(process.env.SD_FAKE_STATUS_STREAMS ?? "{}");
      if (stdout) process.stdout.write(stdout);
      if (stderr) process.stderr.write(stderr);
    `);
    chmodSync(fakeExe, 0o755);
    // The frozen short-circuit routes every jwEntry spawn through the exe —
    // stub it instead of faking an entry_points.txt.
    process.env.SD_JW_FROZEN_EXE = fakeExe;
    process.env.SD_FAKE_STATUS_STREAMS = JSON.stringify({ stdout, stderr });
    try {
      const cfg = jwConfig({ JIUWENSWARM_ROOT: root });
      const spec = resolveVenvEntry(venv, "jiuwenswarm-start");
      assert.equal(spec.exe, fakeExe, "stub exe must win via SD_JW_FROZEN_EXE");
      assert.deepEqual(spec.args, ["start"]);
      const status = await instanceStatus({ ...cfg, home: root });
      assert.equal(status.running, true, "Status: running must parse from either stream");
      assert.deepEqual(status.ports, { gateway: "20001", web: "20000", agent_server: "19092" });
    } finally {
      delete process.env.SD_JW_FROZEN_EXE;
      delete process.env.SD_FAKE_STATUS_STREAMS;
    }
  });
}
