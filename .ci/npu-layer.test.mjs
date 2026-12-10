// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64"] });
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { preflight } from "../test/support/tagged/environment.mjs";
import { execute } from "../test/support/tagged/coordinator.mjs";
import { createPlan, fileDigest } from "../test/support/tagged/plan.mjs";
import { npuProbe, preflightPlan } from "../test/support/tagged/probes.mjs";
import { profiles, slices } from "../test/support/tagged/profiles.mjs";
import { commandLogPath, optInCommand, runLabel } from "../test/support/tagged/shared.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Repository-local, like the other script tests, so a fixture never lands
// outside the checkout CI cleans up.
const fixtureRoot = join(repositoryRoot, ".tmp", "npu-layer-tests");
const smokeSource = "services/runner/workloads/npu-smoke-test.py";

const entry = (id, tags) => ({ id, source: `${id}.test.mjs`, sourceHash: "a".repeat(64), runner: "node", tags });

function selectionPlan(entries) {
  return createPlan(entries, {
    revision: "candidate",
    // Exactly what `st-npu` runs: the npu policy intersected with the ST slice.
    selector: `(${profiles.npu.selector}) and (${slices.st})`,
    targets: profiles.npu.targets,
    profile: "npu",
  });
}

function npuPlan() {
  return selectionPlan([entry("st.npu-chain", ["category:st", "os:linux", "arch:amd64", "npu:required", "model:mock"])]);
}

/** A throwaway directory inside the checkout, removed when the case ends. */
function scratch(t, prefix) {
  mkdirSync(fixtureRoot, { recursive: true });
  const directory = mkdtempSync(join(fixtureRoot, prefix));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
}

/** An executable standing in for the NPU interpreter, so no device is needed. */
function interpreter(t, body) {
  const directory = scratch(t, "python-");
  const path = join(directory, "npu-python");
  writeFileSync(path, `#!/bin/sh\nset -eu\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("the npu policy is one rule on the opt-in target and leaves every tier alias alone", () => {
  assert.ok(profiles.npu, "a dedicated npu policy must exist");
  assert.deepEqual(profiles.npu.rules, [{
    category: "st", os: "linux", arch: "amd64", npu: "required",
    model: ["none", "mock"], judge: "none", status: "reviewed", tier: "l2",
  }]);
  assert.deepEqual(profiles.npu.targets, [{ os: "linux", arch: "amd64" }]);
  for (const [name, tier] of [["pr", "l2"], ["merge", "l3"], ["daily", "l4"], ["release", "l5"]]) {
    assert.equal(profiles[name].definedAs, tier, `${name} no longer aliases ${tier}`);
  }
});

test("a command entry's log stays inside the run directory", () => {
  // The identity contains `:` and `/`; using it verbatim made the runner open a
  // nested path that does not exist and die with ENOENT before reporting.
  assert.equal(commandLogPath("/results/st-npu/tagged", `command:${smokeSource}`),
    "/results/st-npu/tagged/command-services__runner__workloads__npu-smoke-test.py.log");
});

test("the opt-in layer reports under its own label, not the slice it borrows", () => {
  // `st-npu` selects ST cases; without the label its plan, evidence and
  // coverage would land in `st/` and could be read as, or overwrite, the ST
  // slice's own run.
  assert.equal(runLabel("st", "st-npu"), "st-npu");
  assert.equal(runLabel("st"), "st");
  assert.equal(runLabel("st", "  "), "st");
  assert.equal(runLabel("st", undefined, true), "query");
  assert.throws(() => runLabel("st", "../escape"), /Invalid --label/);
});

test("the npu policy selects npu:required ST cases and no hermetic one", () => {
  const cases = [
    entry("st.npu-chain", ["category:st", "os:linux", "arch:amd64", "npu:required", "model:mock"]),
    entry("st.hermetic", ["category:st", "os:linux", "arch:amd64"]),
    entry("ut.npu-check", ["category:ut", "os:linux", "arch:amd64", "npu:required"]),
    entry("st.npu-quarantined", ["category:st", "os:linux", "arch:amd64", "npu:required", "status:quarantined"]),
    entry("st.npu-arm", ["category:st", "os:linux", "arch:arm64", "npu:required"]),
  ];
  assert.deepEqual(selectionPlan(cases).entries.map((selected) => selected.id), ["st.npu-chain"]);
  // The hermetic PR plan keeps the hermetic case and never gains the NPU one.
  const pr = createPlan(cases, { revision: "candidate", selector: profiles.pr.selector, targets: profiles.pr.targets });
  assert.deepEqual(pr.entries.map((selected) => selected.id), ["st.hermetic"]);
  for (const name of ["l1", "l2", "l3", "l4", "l5", "pr", "merge", "daily", "release"]) {
    assert.ok(!profiles[name].selector.includes("npu:required"), `${name} must not require an NPU`);
  }
});

test("the NPU probe answers from the runtime, never from an exported variable", async () => {
  const calls = [];
  const answer = (status, stdout) => npuProbe({
    env: { SCIENCE_AGENT_NPU_PYTHON: "/opt/npu/bin/python" },
    spawn: (command, args) => { calls.push([command, ...args]); return { status, stdout }; },
  });
  assert.equal(await answer(0, "Ascend\n")(), true);
  assert.equal(calls[0][0], "/opt/npu/bin/python");
  assert.equal(calls[0][1], "-c");
  assert.match(calls[0][2], /mindspore/);
  // A CPU build, a failing interpreter and a missing one all refuse.
  assert.equal(await answer(0, "CPU\n")(), false);
  assert.equal(await answer(1, "ImportError: No module named mindspore\n")(), false);
  assert.equal(await npuProbe({ env: {}, spawn: () => ({ status: null, stdout: "" }) })(), false);
  const fallback = npuProbe({ env: {}, spawn: (command) => ({ status: 0, stdout: "Ascend\n", command }) });
  assert.equal(await fallback(), true);
});

test("preflight refuses an NPU case without a working probe and accepts it with one", async (t) => {
  const plan = npuPlan();
  const bare = await preflight(plan, { platform: "linux", arch: "x64", env: {} });
  assert.equal(bare.ok, false);
  assert.ok(bare.problems.some((problem) => problem.code === "UNVERIFIED_CAPABILITY" && problem.requirement === "npu"));
  // The production probes are the ones every entry point supplies: an
  // interpreter that cannot report Ascend still refuses...
  const broken = await preflightPlan(plan, {
    platform: "linux", arch: "x64", env: { ...process.env, SCIENCE_AGENT_NPU_PYTHON: interpreter(t, "exit 1") },
  });
  assert.equal(broken.ok, false);
  assert.ok(broken.problems.some((problem) => problem.code === "UNVERIFIED_CAPABILITY" && problem.requirement === "npu"));
  // ...and the same preflight passes when that interpreter reports Ascend.
  const device = await preflightPlan(plan, {
    platform: "linux", arch: "x64", env: { ...process.env, SCIENCE_AGENT_NPU_PYTHON: interpreter(t, "echo Ascend") },
  });
  assert.deepEqual(device.problems, []);
});

test("the runner and the CLI preflight with the Ascend probe, not without one", async (t) => {
  const plan = selectionPlan([{
    id: `command:${smokeSource}`, source: smokeSource, sourceHash: "b".repeat(64), runner: "command",
    command: ["python3", smokeSource], tags: ["category:st", "os:linux", "arch:amd64", "npu:required"],
  }]);
  // The runner every layer step calls writes the verdict it used.
  const directory = scratch(t, "execute-");
  await execute({
    root: repositoryRoot, plan, outputDir: directory,
    env: { ...process.env, SCIENCE_AGENT_NPU_PYTHON: interpreter(t, "echo Ascend"), SCIENCE_AGENT_DATA_DIR: join(directory, "data") },
  });
  assert.equal(JSON.parse(readFileSync(join(directory, "preflight.json"), "utf8")).ok, true);

  // The CLI a person runs to ask the same question answers the same way.
  const doctorRoot = scratch(t, "doctor-");
  const planPath = join(doctorRoot, "npu-plan.json");
  writeFileSync(planPath, `${JSON.stringify(plan)}\n`);
  const doctor = (python) => spawnSync(process.execPath,
    [join(repositoryRoot, "test/support/tagged/cli.mjs"), "doctor", "--plan", planPath, "--output", doctorRoot],
    { env: { ...process.env, SCIENCE_AGENT_NPU_PYTHON: python }, encoding: "utf8" });
  const device = doctor(interpreter(t, "echo Ascend"));
  assert.equal(device.status, 0, device.stderr);
  const broken = doctor(interpreter(t, "exit 1"));
  assert.equal(broken.status, 1);
  assert.ok(JSON.parse(broken.stdout).problems.some((problem) => problem.code === "UNVERIFIED_CAPABILITY"));
});

test("each opt-in entry point carries the argv that runs it from the root", () => {
  // `pnpm --filter ... exec` runs from services/api, where the repository-
  // relative path of the live smoke does not resolve.
  assert.deepEqual(optInCommand("test/api/agent_loop_real_smoke.ts"),
    ["pnpm", "exec", "tsx", "test/api/agent_loop_real_smoke.ts"]);
  assert.deepEqual(optInCommand(smokeSource, {}), ["python3", smokeSource]);
  assert.deepEqual(optInCommand(smokeSource, { SCIENCE_AGENT_NPU_PYTHON: "/opt/npu/bin/python" }),
    ["/opt/npu/bin/python", smokeSource]);
  // The workload's own declaration is what makes the policy select it, and the
  // selected identity must execute: the entry used to carry no argv at all.
  const text = readFileSync(join(repositoryRoot, smokeSource), "utf8");
  const plan = selectionPlan([{
    id: `command:${smokeSource}`, source: smokeSource, sourceHash: fileDigest(text), runner: "command",
    command: optInCommand(smokeSource, {}), tags: JSON.parse(text.match(/science-tags: (\[[^\n]+\])/)[1]),
  }]);
  assert.deepEqual(plan.entries.map((selected) => selected.key), [`command:${smokeSource}@linux/amd64`]);
  const [command, ...argv] = plan.entries[0].command;
  assert.equal(command, "python3");
  assert.deepEqual(argv, [smokeSource]);
});

test("the smoke workload fails on a CPU device target instead of printing a pass", (t) => {
  const tensor = `
float32 = "float32"


class _Array:
    def __init__(self, values):
        self._values = values
    def tolist(self):
        return self._values


class Tensor:
    def __init__(self, values, dtype=None):
        self._values = [int(value) for value in values]
    def __add__(self, other):
        return Tensor([a + b for a, b in zip(self._values, other._values)])
    def asnumpy(self):
        return _Array(self._values)
`;
  const module = (target) => `${tensor}
_TARGET = "${target}"


def set_context(**kwargs):
    # A CPU-only build accepts the request and stays on CPU, which is exactly
    # the case the layer used to report as a pass.
    pass


def get_context(name):
    return _TARGET
`;
  const run = (target) => {
    const directory = scratch(t, "mindspore-");
    writeFileSync(join(directory, "mindspore.py"), module(target));
    return spawnSync("python3", [join(repositoryRoot, smokeSource)], {
      env: { ...process.env, PYTHONPATH: directory },
      encoding: "utf8",
    });
  };
  const cpu = run("CPU");
  assert.equal(cpu.status, 1, `a CPU device target must fail the workload: ${cpu.stdout}${cpu.stderr}`);
  assert.match(cpu.stdout, /"device_target": "CPU"/);
  assert.match(cpu.stderr, /NPU smoke assertion failed/);
  const ascend = run("Ascend");
  assert.equal(ascend.status, 0, ascend.stderr);
  assert.match(ascend.stdout, /"device_target": "Ascend"/);
  assert.match(ascend.stdout, /"result": \[4, 4, 4\]/);
});
