// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
//
// The Docker stack supervisor must say which child exited, not just that one
// did. Before #2772 a single API crash only logged an anonymous status, so an
// operator could not tell the API from a sidecar in the log. This runs the real
// `start_stack` function from scripts/start-stack.sh in a fixture root with
// stub commands, so the wait/report path is exercised rather than grepped.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const scriptDir = fileURLToPath(new URL(".", import.meta.url));

/** Build a fixture whose start_stack is the real bash function plus a harness. */
async function createSupervisorRoot(apiCommand) {
  const root = await mkdtemp(join(tmpdir(), "sd-start-stack-sh-"));
  await mkdir(join(root, "scripts"), { recursive: true });
  await cp(join(scriptDir, "swarm-env.sh"), join(root, "scripts", "swarm-env.sh"));
  const source = await readFile(join(scriptDir, "start-stack.sh"), "utf8");
  const marker = '\ncase "$mode" in\n';
  const at = source.indexOf(marker);
  assert.ok(at > 0, "start-stack.sh entry point marker is gone");
  const harness = `
configure_endpoints() { :; }
wait_healthy() { return 0; }
memory_graph_python=""
evolve_python=""
adapter_python=""
api_foreground=0
data_dir="$PWD/.data"
runner_command=(bash -c 'sleep 30')
api_command=(${apiCommand})
set +e
if start_stack; then status=0; else status=$?; fi
set +e
printf 'HARNESS_STATUS=%s\\n' "$status"
exit 0
`;
  await writeFile(join(root, "scripts", "start-stack.sh"), `${source.slice(0, at)}\n${harness}`);
  return root;
}

function runSupervisor(root, args) {
  const child = spawn("bash", [join(root, "scripts", "start-stack.sh"), "--mode", "local", ...args], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  return { exited, output: () => output };
}

for (const scenario of [
  { name: "status", api: "bash -c 'exit 7'", expected: /process 'api' \(pid \d+\) exited with status 7; stopping the stack\./ },
  { name: "signal", api: "bash -c 'kill -TERM $$'", expected: /process 'api' \(pid \d+\) exited with status 143 \(signal TERM\); stopping the stack\./ },
]) {
  test(`start-stack.sh names the child that exited (${scenario.name})`, async () => {
    const root = await createSupervisorRoot(scenario.api);
    try {
      const run = runSupervisor(root, []);
      const code = await run.exited;
      assert.equal(code, 0, `harness exit: ${run.output()}`);
      assert.match(run.output(), /HARNESS_STATUS=(7|143)/);
      assert.match(run.output(), scenario.expected);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
}
