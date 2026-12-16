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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";


import {
  assertCiContract,
  catalogProblems,
  defaultRepositoryRoot,
  utContractProblems,
  workspaceProjects,
} from "./ci-contract.mjs";
import * as catalog from "./test-catalog.mjs";
import { prepareRealE2EResults } from "./prepare-real-e2e-results.mjs";
import { coverageSourceMapStep, resultsLabel } from "../test/support/tagged/shared.mjs";

// Repository-local, like the other script tests, so a fixture never lands
// outside the checkout CI cleans up.
const testRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".tmp", "ci-script-tests");

test("the Hyperbot SBOM covers both vendored API dependencies at the bundled server revision", async () => {
  const root = defaultRepositoryRoot;
  const dir = join(root, "vendor", "hyperbot");
  const bom = JSON.parse(await readFile(join(dir, "hyperbot.cdx.json"), "utf8"));
  const api = JSON.parse(await readFile(join(root, "services", "api", "package.json"), "utf8"));
  const lock = await readFile(join(root, "pnpm-lock.yaml"), "utf8");
  const revision = execFileSync(process.execPath, [join(root, ".ci", "hyperbot-revision.mjs")], { encoding: "utf8" }).trim();
  assert.equal(bom.bomFormat, "CycloneDX");
  assert.equal(bom.specVersion, "1.5");
  const names = bom.components.map(component => `${component.group}/${component.name}`).sort();
  assert.deepEqual(names, ["@hyperbot/contracts", "@hyperbot/sdk"]);
  for (const component of bom.components) {
    const name = `${component.group}/${component.name}`;
    const filename = `hyperbot-${component.name}-${component.version}.tgz`;
    const archive = join(dir, filename);
    const bytes = await readFile(archive);
    assert.equal(api.dependencies[name], `file:../../vendor/hyperbot/${filename}`);
    const manifest = JSON.parse(execFileSync("tar", ["-xOzf", archive, "package/package.json"], { encoding: "utf8" }));
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, component.version);
    assert.equal(component.hashes.find(hash => hash.alg === "SHA-256")?.content, createHash("sha256").update(bytes).digest("hex"));
    const integrity = createHash("sha512").update(bytes).digest("base64");
    assert.ok(lock.includes(`integrity: sha512-${integrity}, tarball: file:vendor/hyperbot/${filename}`));
    assert.ok(component.externalReferences.some(ref =>
      ref.type === "vcs" && ref.url === `https://github.com/ThinkFlowLab/hyperbot/tree/${revision}/packages/${component.name}`));
  }
});

test("coverage source-map preparation selects TypeScript workspaces, not source-loaded JavaScript", async t => {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "coverage-projects-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const directory of ["packages/network", "packages/model", "services/api", "config", "apps/web"]) {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, directory, "package.json"), "{}");
    if (directory !== "packages/network") await writeFile(join(root, directory, "tsconfig.json"), "{}");
  }
  assert.deepEqual(coverageSourceMapStep(root), ["pnpm", ["--recursive", "--filter", "./config", "--filter", "./packages/model", "--filter", "./services/api", "exec", "tsc", "-p", "tsconfig.json", "--sourceMap"]]);
  // Invalid configuration is still selected: tsc must report it, not silently skip it.
  await writeFile(join(root, "packages/model/tsconfig.json"), "invalid-json");
  assert.ok(coverageSourceMapStep(root)[1].includes("./packages/model"));
});

test("coverage source-map preparation does not run an unfiltered command without TS projects", async t => {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "coverage-js-only-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "packages/network"), { recursive: true });
  await writeFile(join(root, "packages/network/package.json"), "{}");
  assert.equal(coverageSourceMapStep(root), undefined);
});

test("real E2E isolates Ubuntu APT sources for both commands and refuses a missing source file", async t => {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "apt-sources-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sources = join(root, "ubuntu.sources");
  const log = join(root, "calls");
  await writeFile(join(root, "sudo"), '#!/bin/sh\necho "$@" >> "$APT_LOG"\n', { mode: 0o755 });
  const run = () => spawnSync("bash", [join(defaultRepositoryRoot, ".ci/install-real-e2e-bubblewrap.sh")], {
    encoding: "utf8", env: { ...process.env, PATH: `${root}:${process.env.PATH}`, APT_LOG: log, SCIENCE_APT_UBUNTU_SOURCES: sources },
  });
  const missing = run();
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /BLOCKED:.*SCIENCE_APT_UBUNTU_SOURCES/);
  await writeFile(sources, "Types: deb\n");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const prefix = `apt-get -o Dir::Etc::sourcelist=${sources} -o Dir::Etc::sourceparts=-`;
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), [
    `${prefix} -o APT::Get::List-Cleanup=false update`,
    `${prefix} install --yes --no-install-recommends bubblewrap`,
  ]);
});

const tsinghuaCondaChannel = "https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud/conda-forge";
const ustcCondaChannel = "https://mirrors.ustc.edu.cn/anaconda/cloud/conda-forge";
for (const { name, group, githubActions, channels, unreachable, expectedChannels, absoluteRuntime } of [
  { name: "mocked with a relative runtime path", group: "mocked", githubActions: "true", expectedChannels: "" },
  { name: "mocked with an absolute runtime path", group: "mocked", githubActions: "true", expectedChannels: "", absoluteRuntime: true },
  { name: "real in GitHub Actions", group: "real", githubActions: "true", expectedChannels: tsinghuaCondaChannel },
  { name: "real in GitHub Actions when TUNA refuses the probe", group: "real", githubActions: "true",
    unreachable: tsinghuaCondaChannel, expectedChannels: ustcCondaChannel },
  { name: "real when the Linux index is missing", group: "real", githubActions: "true",
    unreachable: `${tsinghuaCondaChannel}/linux-64/`, expectedChannels: ustcCondaChannel },
  { name: "real when the noarch index is missing", group: "real", githubActions: "true",
    unreachable: `${tsinghuaCondaChannel}/noarch/`, expectedChannels: ustcCondaChannel },
  { name: "real in GitHub Actions when TUNA and USTC refuse the probe", group: "real", githubActions: "true",
    unreachable: `${tsinghuaCondaChannel} ${ustcCondaChannel}`, expectedChannels: "conda-forge" },
  { name: "real in GitHub Actions with an explicit Conda source", group: "real", githubActions: "true", channels: "conda-forge", expectedChannels: "conda-forge" },
  { name: "real outside GitHub Actions", group: "real", githubActions: "", expectedChannels: "" },
]) {
  test(`E2E passes the isolated data directory and Conda source to the stack for ${name}`, async (t) => {
    await mkdir(testRoot, { recursive: true });
    const root = await mkdtemp(join(testRoot, "e2e runtime "));
    t.after(() => rm(root, { force: true, recursive: true }));
    for (const directory of [".ci", ".e2e/node_modules/.bin", "config", "scripts", "test", "bin"]) {
      await mkdir(join(root, directory), { recursive: true });
    }
    await writeFile(join(root, ".ci/run-e2e.sh"), await readFile(join(defaultRepositoryRoot, ".ci/run-e2e.sh")));
    await writeFile(join(root, "config/external-urls.json"), await readFile(join(defaultRepositoryRoot, "config/external-urls.json")));
    await writeFile(join(root, ".ci/api-diagnostics.mjs"), "");
    await writeFile(join(root, ".ci/configure-real-e2e.mjs"), "");
    for (const name of ["e2e.package.json", "e2e.package-lock.json", "playwright.config.ts", "sync-e2e.mjs"]) {
      await writeFile(join(root, "test", name), await readFile(join(defaultRepositoryRoot, "test", name)));
    }
    const sync = spawnSync(process.execPath, ["test/sync-e2e.mjs", "--write"], { cwd: root, encoding: "utf8" });
    assert.equal(sync.status, 0, sync.stderr);
    await writeFile(join(root, "test/check-e2e-meta.mjs"), "// No browser or metadata collection in this fixture.\n");
    const executable = (file, body) => writeFile(join(root, file), `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
    // Exercise the real entry script, replacing only services and external tools.
    // The stack writes a marker before the launcher changes to the Playwright workspace.
    await executable("scripts/start-stack.sh", `
mkdir -p "$SCIENCE_DISCOVERY_DATA_DIR"
printf started > "$SCIENCE_DISCOVERY_DATA_DIR/started.txt"
printf '%s' "$SCIENCE_DISCOVERY_DATA_DIR" > "$PROBE_STACK"
printf '%s' "\${SCIENCE_AGENT_SCIENTIFIC_CHANNELS:-}" > "$PROBE_CONDA_CHANNELS"
exec sleep 30`);
    // The launcher probes each Conda source with a ranged repodata request
    // before starting the stack, then polls health. PROBE_CONDA_UNREACHABLE
    // names a source that must fail the probe; any other reads as reachable.
    await executable("bin/curl", `
for argument in "$@"; do
  case "$argument" in
    */repodata.json.zst)
      case "$argument" in https://*/repodata.json.zst) ;; *) exit 6 ;; esac
      for refused in \${PROBE_CONDA_UNREACHABLE:-}; do
        case "$argument" in *"$refused"*) exit 22 ;; esac
      done
      exit 0 ;;
  esac
done
test -f "$PROBE_STACK"`);
    await executable("bin/ss", "exit 0");
    await executable(".e2e/node_modules/.bin/playwright", `
test "$1" = test
test "$2" = --project=${group}
node -e 'const fs = require("node:fs"), path = require("node:path");
fs.writeFileSync(process.env.PROBE_BROWSER, JSON.stringify({
  startup: process.env.E2E_STARTUP_COMMAND,
  cwd: process.cwd(), data: process.env.SCIENCE_DISCOVERY_DATA_DIR,
  reports: process.env.E2E_JOURNEY_REPORTS, output: process.env.E2E_OUTPUT_DIR,
  marker: fs.existsSync(path.resolve(process.env.SCIENCE_DISCOVERY_DATA_DIR, "started.txt"))
}));'`);
    const runtime = absoluteRuntime ? join(root, ".tmp/absolute runtime") : ".tmp/runtime with spaces";
    const layer = group === "real" ? "e2e-real-legacy" : "e2e-legacy";
    const result = spawnSync("bash", [join(root, ".ci/run-e2e.sh"), group], {
      cwd: root,
      env: {
        ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`,
        CI_E2E_BACKEND: "legacy", CI_E2E_FIXTURE: "standard", CI_E2E_PREPARED: "1", CI_E2E_PREPARE_ONLY: "0",
        E2E_STARTUP_COMMAND: "", CI_E2E_BROWSERS_DIR: "", CI_E2E_STACK_TIMEOUT_SECONDS: "5",
        GITHUB_ACTIONS: githubActions, SCIENCE_AGENT_SCIENTIFIC_CHANNELS: channels ?? "",
        PROBE_CONDA_UNREACHABLE: unreachable ?? "",
        CI_ALLOW_REAL: "1", E2E_LLM_BASE_URL: "http://127.0.0.1", E2E_LLM_MODEL: "test-model", E2E_LLM_TOKEN: "test-token",
        CI_RUNTIME_DIR: runtime, CI_RESULTS_DIR: ".tmp/results with spaces",
        PROBE_STACK: join(root, "stack-data.txt"), PROBE_BROWSER: join(root, "browser-data.json"),
        PROBE_CONDA_CHANNELS: join(root, "conda-channels.txt"),
      },
      encoding: "utf8", timeout: 15_000,
    });
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
    const browser = JSON.parse(await readFile(join(root, "browser-data.json"), "utf8"));
    assert.equal(browser.startup, "./scripts/start-stack.sh --mode local --no-jiuwenswarm --no-node-build");
    assert.equal(browser.cwd, join(root, ".e2e"));
    assert.ok(isAbsolute(browser.data), "Playwright must not receive a relative data directory");
    assert.equal(browser.data, resolve(root, runtime, "data"));
    assert.equal(await readFile(join(root, "stack-data.txt"), "utf8"), browser.data);
    assert.equal(await readFile(join(root, "conda-channels.txt"), "utf8"), expectedChannels);
    assert.equal(browser.marker, true, "Playwright must see the marker written by the stack");
    assert.equal(browser.reports, join(root, ".tmp/results with spaces", layer, "journey-reports"));
    // Written as each test ends, not copied at exit: a cancelled job is killed before its exit trap finishes.
    assert.equal(browser.output, join(root, ".tmp/results with spaces", layer, "test-results"));
  });
}

test("CI uses official PyPI on fixed hosted jobs and preserves runner settings on routed jobs", async () => {
  const ci = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
  const realE2e = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "real-e2e.yml"), "utf8");
  const externalSt = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "external-st.yml"), "utf8");
  const ciJobs = workflowJobs(ci);
  const realJobs = workflowJobs(realE2e);
  const extJobs = workflowJobs(externalSt);

  for (const name of ["binary", "docker", "windows-desktop", "macos-desktop", "desktop-system", "st-real", "st-legacy"]) {
    assert.match(ciJobs[name], /SCIENCE_AGENT_PYPI_INDEX:\s*https:\/\/pypi\.org\/simple/, `ci.yml:${name}`);
  }
  assert.match(extJobs["st-external"], /SCIENCE_AGENT_PYPI_INDEX:\s*https:\/\/pypi\.org\/simple/);

  const indexOverride = /SCIENCE_AGENT_PYPI_INDEX|UV_DEFAULT_INDEX|select-pypi-index\.sh/;
  for (const name of ["ut", "st", "e2e", "desktop-mocked"]) {
    assert.doesNotMatch(ciJobs[name], indexOverride, `ci.yml:${name}`);
  }
  for (const name of ["real-e2e", "desktop-real"]) {
    assert.doesNotMatch(realJobs[name], indexOverride, `real-e2e.yml:${name}`);
  }
});

/** A structured clone of the real catalog that a test can then break. */
function mutableCatalog() {
  return {
    layers: structuredClone(catalog.layers),
    tagDimensions: structuredClone(catalog.tagDimensions),
    testCases: structuredClone(catalog.testCases),
  };
}

function utCase(copy, id) {
  const found = copy.testCases.find((testCase) => testCase.id === id);
  assert.ok(found, `${id} is missing from the catalog`);
  return found;
}

/** A workspace whose one package's tests sit where the caller puts them. */
async function workspaceFixture(t, testFiles) {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "ci-contract-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - services/*\n");
  await writeFile(join(root, "package.json"), JSON.stringify({
    scripts: {
      "ci:l1": "node test/support/tagged/shared.mjs run --profile l1 --slice l1",
      "ci:e2e": "node test/support/tagged/shared.mjs run --slice e2e",
      "ci:st": "node .ci/run-layer.mjs st",
      "ci:ut": "node .ci/run-layer.mjs ut",
    },
  }));
  await mkdir(join(root, "services", "runner"), { recursive: true });
  await writeFile(join(root, "services", "runner", "package.json"),
    JSON.stringify({ name: "@sciencediscovery/runner", scripts: { test: "node --test" } }));
  for (const name of testFiles) await writeFile(join(root, "services", "runner", name), "// a test\n");
  return root;
}


test("the checked-in catalog satisfies the whole CI contract", async () => {
  await assertCiContract();
});

test("UT is one layer case and it runs the UT slice", () => {
  const utCases = catalog.testCases.filter((testCase) => testCase.tags.includes("layer:ut"));
  assert.deepEqual(utCases.map((testCase) => testCase.id), ["ut.all"]);
  assert.deepEqual(utCases[0].command, ["pnpm", "ci:ut"]);
  // No wrapper: the shared runner starts JiuwenSwarm only for tests that declare it.
  assert.deepEqual(catalog.layers.ut, [["node", ["test/support/tagged/shared.mjs", "run", "--slice", "ut"]]]);
});

test("a layer:ut case that runs something other than ci:ut is rejected", async () => {
  const copy = mutableCatalog();
  utCase(copy, "ut.all").command = ["pnpm", "ci:ut:host"];
  const problems = await utContractProblems(copy);
  assert.match(problems.join("\n"), /ut\.all: a layer:ut case must run pnpm ci:ut/);
});

test("an unknown tag value in the scheduler catalog is rejected", () => {
  const copy = mutableCatalog();
  const target = utCase(copy, "ut.all");
  target.tags = target.tags.map((tag) => (tag === "layer:ut" ? "layer:unclassified" : tag));
  assert.match(catalogProblems(copy).join("\n"), /ut\.all: unknown tag layer:unclassified/);
});

test("a case missing a required dimension is rejected", () => {
  const copy = mutableCatalog();
  const target = utCase(copy, "ut.all");
  target.tags = target.tags.filter((tag) => !tag.startsWith("sandbox:"));
  assert.match(catalogProblems(copy).join("\n"), /ut\.all: expected exactly one sandbox:\* tag, found 0/);
});

test("a layer that runs something other than a slice of the shared plan is rejected", async () => {
  const copy = mutableCatalog();
  copy.layers.ut = [["pnpm", ["--recursive", "test"]]];
  const problems = await utContractProblems(copy);
  assert.match(problems.join("\n"), /layer ut runs pnpm --recursive test, which is not a slice of the shared plan/);
});

test("no wrapper may hand JiuwenSwarm to every process of a layer", async () => {
  const copy = mutableCatalog();
  copy.layers.ut = [["bash", ["scripts/with-jiuwenswarm.sh", "node", "test/support/tagged/shared.mjs", "run", "--slice", "ut"]]];
  const problems = await utContractProblems(copy);
  assert.match(problems.join("\n"), /layer ut runs bash scripts\/with-jiuwenswarm\.sh node test\/support\/tagged\/shared\.mjs run --slice ut, which is not a slice of the shared plan/);
  copy.layers.ut = [["bash", ["scripts/some-other-wrapper.sh", "node", "test/support/tagged/shared.mjs", "run", "--slice", "ut"]]];
  assert.match((await utContractProblems(copy)).join("\n"), /some-other-wrapper\.sh .* is not a slice of the shared plan/);
});

test("the opt-in NPU layer is a slice of the shared plan, not a fixed script list", async () => {
  assert.deepEqual(catalog.layers["st-npu"], [
    ["node", ["test/support/tagged/shared.mjs", "run", "--profile", "npu", "--slice", "st", "--label", "st-npu"]],
  ]);
  // The exemption that let this layer run a hand-written script list is gone:
  // the same mutation is now reported, while `st-real` keeps its own script.
  const copy = mutableCatalog();
  copy.layers["st-npu"] = [["python3", ["services/runner/workloads/npu-smoke-test.py"]]];
  assert.match((await utContractProblems(copy)).join("\n"),
    /layer st-npu runs python3 services\/runner\/workloads\/npu-smoke-test\.py/);
  const real = mutableCatalog();
  real.layers["st-real"] = [["bash", ["test/api/run_real_smoke.sh"]]];
  assert.deepEqual(await utContractProblems(real), []);
});

test("a package test file outside the collection scope is rejected", async (t) => {
  // `services/runner/src/**/*.test.ts` is collected; a sibling directory is not.
  const root = await workspaceFixture(t, ["stray.test.mjs"]);
  const problems = await utContractProblems(catalog, root);
  assert.match(problems.join("\n"), /services\/runner\/stray\.test\.mjs is outside the shared runner's collection scope/);
});

test("a package with a test script and no test file is rejected", async (t) => {
  const root = await workspaceFixture(t, []);
  const problems = await utContractProblems(catalog, root);
  assert.match(problems.join("\n"), /@sciencediscovery\/runner has a test script but no test file/);
});

test("a second UT entry point is rejected", async (t) => {
  const root = await workspaceFixture(t, []);
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  manifest.scripts["ci:ut:macos"] = "pnpm build && node --test services/runner/dist/macos-seatbelt.test.js";
  await writeFile(join(root, "package.json"), JSON.stringify(manifest));
  const problems = await utContractProblems(catalog, root);
  assert.match(problems.join("\n"), /script ci:ut:macos is a second UT entry point/);
});

test("an entry point that drifts off the shared runner is rejected", async (t) => {
  const root = await workspaceFixture(t, []);
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  manifest.scripts["ci:e2e"] = "bash .ci/run-e2e.sh";
  await writeFile(join(root, "package.json"), JSON.stringify(manifest));
  const problems = await utContractProblems(catalog, root);
  assert.match(problems.join("\n"), /script ci:e2e must run node test\/support\/tagged\/shared\.mjs run --slice e2e/);
});

test("an entry point's arguments reach the shared runner, also behind the JiuwenSwarm wrapper", () => {
  const forwarded = ["--", "--profile", "daily", "--coverage"];
  const [ut] = catalog.layers.ut;
  // The wrapper starts the backend; the planner's flags still have to arrive,
  // or a nightly would quietly run the merge-gate profile without coverage.
  assert.deepEqual(catalog.stepArguments(ut, forwarded).slice(-4), forwarded);
  assert.deepEqual(catalog.stepArguments(["node", ["test/support/tagged/shared.mjs", "run", "--slice", "st"]], forwarded).slice(-4), forwarded);
  // A step that is not the planner gets none of them.
  assert.deepEqual(catalog.stepArguments(["pnpm", ["install", "--frozen-lockfile"]], forwarded), ["install", "--frozen-lockfile"]);
});

/**
 * The actions/upload-artifact steps of a workflow: each step's name, the paths
 * it uploads and excludes, and whether it asks for hidden files. Read as text,
 * since the steps are regular and nothing here parses YAML.
 */
function artifactUploads(workflow) {
  return workflow.split(/\n(?= *- )/).filter((step) => /uses: actions\/upload-artifact@/.test(step)).map((step) => {
    const lines = step.split("\n");
    const at = lines.findIndex((line) => /^\s*path:/.test(line));
    const inline = lines[at].replace(/^\s*path:\s*/, "").trim();
    const block = [];
    for (const line of lines.slice(at + 1)) {
      if (!line.trim() || line.search(/\S/) <= lines[at].search(/\S/)) break;
      block.push(line.trim());
    }
    const listed = inline === "|" ? block : [inline];
    return {
      name: step.match(/- name:\s*(.+)/)?.[1] ?? "(unnamed)",
      // Undefined for an upload without `name:`. archive: false takes a single
      // file and names the artifact after it, so `name` is left out on purpose
      // there; lookups by artifact must tolerate that (use ?.).
      artifact: step.match(/^\s+name:\s*(.+)$/m)?.[1],
      // `false` only when the step uploads one file without zipping it.
      archive: step.match(/^\s+archive:\s*(\S+)\s*$/m)?.[1] ?? "true",
      always: /^\s*if:\s*always\(\)\s*$/m.test(step),
      condition: step.match(/^\s*if:\s*(.+)$/m)?.[1],
      retention: Number(step.match(/^\s*retention-days:\s*(\d+)/m)?.[1]),
      missing: step.match(/^\s*if-no-files-found:\s*(\S+)/m)?.[1],
      paths: listed.filter((path) => !path.startsWith("!")),
      excluded: listed.filter((path) => path.startsWith("!")).map((path) => path.slice(1)),
      hidden: /^\s*include-hidden-files:\s*true\s*$/m.test(step),
      overwrite: /^\s*overwrite:\s*true\s*$/m.test(step),
    };
  });
}

/** Artifact names a workflow downloads exactly, not by pattern. */
function exactArtifactDownloads(workflow) {
  return workflow.split(/\n(?= *- )/).filter((step) => /uses: actions\/download-artifact@/.test(step)).flatMap((step) => {
    const name = step.match(/^\s+name:\s*(.+)$/m)?.[1];
    return name && !name.includes("${{") ? [name] : [];
  });
}

/** The text of each job of a workflow, by job id. */
function workflowJobs(workflow) {
  workflow = workflow.replaceAll("\r\n", "\n");
  const body = workflow.slice(workflow.search(/^jobs:\s*$/m));
  return Object.fromEntries(body.split(/\n(?= {2}[\w-]+:\s*$)/m).slice(1).map((job) => [job.match(/^ {2}([\w-]+):/)[1], job]));
}

const throughDotDirectory = (upload) =>
  upload.paths.some((path) => path.split("/").some((segment) => segment.startsWith(".")));

test("every artifact upload from a dot-directory includes hidden files", async () => {
  // upload-artifact@v4 leaves out whatever is named with a leading dot, the
  // given path included: `path: .ci-results` uploads nothing and only warns.
  const directory = join(defaultRepositoryRoot, ".github", "workflows");
  const uploads = [];
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".yml"))) {
    for (const upload of artifactUploads(await readFile(join(directory, file), "utf8"))) uploads.push({ file, ...upload });
  }
  const fromDotDirectories = uploads.filter(throughDotDirectory);
  assert.deepEqual(fromDotDirectories.filter((upload) => !upload.hidden).map((upload) => `${upload.file}: ${upload.name}`), []);
  // Not vacuous: the layers' results are among the uploads it checked.
  for (const name of ["Upload UT results", "Upload ST results", "Upload E2E results"]) {
    assert.ok(fromDotDirectories.some((upload) => upload.name === name), `${name} was not found`);
  }
  // And it catches the step as it was.
  const [before] = artifactUploads(
    "      - name: Upload E2E results\n        uses: actions/upload-artifact@v4\n        with:\n          name: e2e-results\n          path: .ci-results\n          if-no-files-found: warn\n",
  );
  assert.ok(throughDotDirectory(before) && !before.hidden);
});

test("each layer uploads the coverage its run wrote, whichever profile ran it", async () => {
  // Nightly runs the gate with `profile: daily`. The runner used to put that
  // run under `daily-ut/`, the fixed `ut/` upload found nothing, and the
  // Coverage job failed on artifacts that were never uploaded. Every profile
  // now writes to the slice's own directory and records itself in plan.json.
  const ci = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
  const jobs = workflowJobs(ci);
  for (const layer of ["ut", "st"]) {
    const uploads = artifactUploads(jobs[layer]);
    const coverage = uploads.find((upload) => upload.name === `Upload ${layer.toUpperCase()} coverage data`);
    const results = uploads.find((upload) => upload.name === `Upload ${layer.toUpperCase()} results`);
    assert.ok(coverage && results, `${layer}: upload steps not found`);
    const written = `.ci-results/${resultsLabel(layer)}/tagged/coverage`;
    assert.deepEqual(coverage.paths, [written]);
    // The results artifact leaves out the same directory, which the coverage artifact carries.
    assert.deepEqual(results.excluded, [written]);
  }
  // The directory does not depend on the profile: the runner takes none.
  assert.equal(resultsLabel.length, 1);
});

test("release coverage is enabled for manual runs and disabled for version tag pushes", async () => {
  const directory = join(defaultRepositoryRoot, ".github", "workflows");
  const [ci, release] = await Promise.all(["ci.yml", "release.yml"].map(async (name) =>
    (await readFile(join(directory, name), "utf8")).replaceAll("\r\n", "\n")));
  assert.match(ci, /^  workflow_call:\n    inputs:\n(?: {6,}[^\n]*\n)*?      skip-coverage:\n(?: {8}description:[^\n]*\n)? {8}type: boolean\n {8}default: false$/m);
  const gate = workflowJobs(release).gate;
  assert.match(gate, /^      profile: release$/m);
  assert.match(gate, /^      skip-coverage: \$\{\{ github\.event_name == 'push' && github\.ref_type == 'tag' \}\}$/m);

  const jobs = workflowJobs(ci);
  const enabled = "!inputs['skip-coverage']";
  for (const layer of ["ut", "st"]) {
    const command = jobs[layer].split("\n").find((line) => line.includes(`run: pnpm ci:${layer} --`));
    assert.ok(command?.includes(`\${{ ${enabled} && '--coverage' || '' }}`), `${layer} coverage flag`);
    const upload = artifactUploads(jobs[layer]).find(({ artifact }) => artifact === `${layer}-coverage`);
    assert.equal(upload?.condition, `always() && ${enabled}`);
  }
  assert.ok(jobs.coverage.split("\n").some((line) => line.startsWith("    if:") && line.endsWith(`&& ${enabled} }}`)));
  assert.doesNotMatch(ci, /github\.workflow != 'Release'/);
});

test("a later job downloads the artifact from the latest attempt", async () => {
  // Re-running a job leaves the previous attempt's artifact beside the new one.
  // download-artifact resolves a name to one package, and that package can be
  // the older attempt: Coverage then treats a passed re-run as incomplete
  // because the manifest still says the first attempt failed. overwrite
  // deletes the previous package before the new upload.
  const directory = join(defaultRepositoryRoot, ".github", "workflows");
  const uploads = [];
  const downloads = new Set();
  for (const file of (await readdir(directory)).filter((name) => name.endsWith(".yml"))) {
    const workflow = await readFile(join(directory, file), "utf8");
    for (const upload of artifactUploads(workflow)) uploads.push(upload);
    for (const name of exactArtifactDownloads(workflow)) downloads.add(name);
  }
  assert.ok(downloads.has("ut-coverage") && downloads.has("st-coverage"));
  const missing = [...downloads].filter((name) => !uploads.some((upload) => upload.artifact === name && upload.overwrite));
  assert.deepEqual(missing, []);
});

const scoreUploadPath = ".tmp/real-e2e-results";

test("real E2E uploads only staged scores and keeps complete evidence separately", async () => {
  const directory = join(defaultRepositoryRoot, ".github", "workflows");
  let checked = 0;
  for (const file of (await readdir(directory)).filter((name) => /\.ya?ml$/.test(name))) {
    const jobs = workflowJobs(await readFile(join(directory, file), "utf8"));
    for (const [jobId, job] of Object.entries(jobs)) {
      const uploads = artifactUploads(job);
      const scores = uploads.filter((upload) => upload.artifact?.startsWith("real-e2e-results-"));
      const evidence = uploads.filter((upload) => upload.artifact?.startsWith("real-e2e-evidence-"));
      if (!scores.length && !evidence.length) continue;
      const label = `${file}: ${jobId}`;
      assert.equal(scores.length, 1, `${label}: one score upload required`);
      assert.equal(evidence.length, 1, `${label}: one diagnostic upload required`);
      assert.deepEqual(scores[0].paths, [scoreUploadPath]);
      assert.deepEqual(evidence[0].paths, [".ci-results"]);
      for (const upload of [...scores, ...evidence]) {
        assert.equal(upload.always, true, `${label}: upload even when tests fail`);
        assert.equal(upload.hidden, true, `${label}: hidden result directories must be included`);
        assert.equal(upload.retention, 7);
        assert.equal(upload.missing, "warn");
        assert.deepEqual(upload.excluded, []);
      }
      assert.match(job, /- name: Stage real E2E scores\n\s+if: always\(\)\n\s+run: node \.ci\/prepare-real-e2e-results\.mjs/);
      assert.ok(job.indexOf("run: node .ci/prepare-real-e2e-results.mjs") < job.indexOf("name: real-e2e-results"));
      checked++;
    }
  }
  assert.ok(checked > 0, "no real E2E uploads checked");
});

test("workflows preserve UT defaults and explicitly budget hosted versus self-hosted ST", async () => {
  // UT keeps its fixed default; ST uses a smaller explicit hosted budget.
  const directory = join(defaultRepositoryRoot, ".github", "workflows");
  for (const name of await readdir(directory)) {
    const workflow = await readFile(join(directory, name), "utf8");
    assert.doesNotMatch(workflow, /CI_UT_WORKERS/, name);
    if (name === "ci.yml") {
      assert.ok(workflow.includes("CI_ST_WORKERS: ${{ needs.policy.outputs.self_hosted == 'true' && '6' || '2' }}"));
    } else assert.doesNotMatch(workflow, /CI_ST_WORKERS/, name);
  }
});

test("mocked E2E keeps the complete HTML and results upload", async () => {
  const ci = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
  const upload = artifactUploads(workflowJobs(ci)["merge-gate"]).find((item) => item.artifact === "e2e-results");
  assert.ok(upload);
  assert.deepEqual(upload.paths, [".ci-results"]);
  assert.deepEqual(upload.excluded, []);
  assert.equal(upload.hidden, true);
  assert.equal(upload.condition, "${{ always() && needs.policy.outputs.docs_only != 'true' && needs.policy.outputs.mocked == 'true' }}");
  assert.equal(upload.missing, "warn");
  assert.equal(upload.retention, 14);
});

test("Windows distribution gate builds the native Electron installer", async () => {
  const ci = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
  const job = workflowJobs(ci)["windows-desktop"];
  assert.ok(job, "windows-desktop job was not found");
  assert.match(job, /runs-on: windows-latest/);
  assert.match(job, /needs\.policy\.outputs\.windows_desktop == 'true'/);
  assert.match(job, /needs: \[policy, l1, binary\]/);
  assert.match(job, /PYTHONUTF8:\s*["']1["']/,
    "Windows JiuwenSwarm setup must force Python UTF-8 stdio");
  assert.match(job, /uv sync --locked --extra candidates/);
  assert.match(job, /node scripts\/jiuwenswarm\.mjs setup/);
  assert.match(job, /fetch-managed-micromamba\.mjs[\s\S]*--platform win32/);
  assert.match(job, /actions\/download-artifact@v4[\s\S]*pattern: windows-runner-sea-\*/);
  assert.match(job, /merge-multiple: true/);
  assert.match(job, /shell: bash\n\s+run: bash scripts\/package-sd-windows\.sh dist --force/,
    "the Windows gate must use the local packaging entry point with prebuilt SEA assets");
  // A single pwsh block reports only the last command's exit code, so the
  // desktop suite must have its own step; otherwise a failing suite is recorded
  // as a green step (#1182 review F1, #1187 review F2). Pinned here so the
  // split cannot be folded back into one step unnoticed.
  assert.match(job, /name: Test the desktop shell\n\s+run: pnpm --dir application test/,
    "the desktop suite must run in its own step");
  assert.match(job, /name: Typecheck the desktop shell\n\s+run: pnpm --dir application typecheck/,
    "typecheck must be a separate step, not a second command in the test step");
  assert.doesNotMatch(job, /Test and typecheck the desktop shell/,
    "the combined step masked a failing suite and must not return");
  const packagingScript = await readFile(join(defaultRepositoryRoot, "scripts", "package-sd-windows.sh"), "utf8");
  // Without the flag, electron-builder may attempt an implicit GitHub publish.
  assert.match(packagingScript, /pnpm -C "\$WIN_DESKTOP" dist --publish never/,
    "the shared installer entry point must build only (#1187)");
  // ?. because the two single-file uploads below carry no `name:`.
  const installer = artifactUploads(job).find((upload) => upload.artifact?.includes("windows-desktop-installer"));
  assert.ok(installer, "Windows installer artifact was not found");
  // The update feed must ship with the installer. electron-updater reads
  // latest.yml before anything else, so a release carrying only the .exe is
  // one where checkForUpdates() rejects and the client silently shows no
  // update at all (#1873). Pinned as a list, not a substring, so dropping the
  // feed back to exe-only fails here instead of shipping an unusable release.
  assert.deepEqual(installer.paths, [
    "application/release/ScienceDiscovery-*-win-x64-setup.exe",
    "application/release/ScienceDiscovery-*-win-x64-setup.exe.blockmap",
    "application/release/latest.yml",
  ]);
  assert.equal(installer.condition, undefined, "upload must run only when all preceding steps succeed");
  assert.match(job, /Get-ChildItem -Path 'application\/release\/ScienceDiscovery-\*-win-x64-setup\.exe' -File/);
  assert.match(job, /if \(\$installers\.Count -ne 1\) \{\s+throw/);
  assert.match(job, /if \(\$installers\[0\]\.Length -le 0\) \{\s+throw/);
  assert.equal(installer.missing, "error");

  // The packaging script gates the same three assets before CI ever uploads
  // them; without its own check the Windows side had no equivalent of
  // build-mac.sh's 5f, which is how the exe-only contract above came to look
  // correct in the first place (#1873).
  assert.match(packagingScript, /gate_update_feed "\$exe2"/,
    "the Windows packaging entry point must gate the update feed before reporting success");
  assert.match(packagingScript, /\[\[ -f "\$yml" \]\] \|\| die "update feed: 缺 latest\.yml/,
    "a missing latest.yml must fail the packaging run, not just the upload");
  assert.match(packagingScript, /\[\[ -f "\$blockmap" \]\] \|\| die "update feed: 缺 \$name\.blockmap/,
    "a missing blockmap must fail the packaging run");
  assert.match(packagingScript, /\[\[ "\$yml_version" = "\$exe_version" \]\]/,
    "a stale yml must fail the packaging run");
  assert.match(packagingScript, /grep -q "url: \$name" "\$yml"/,
    "a yml that does not name this build's carrier must fail the packaging run");
  // The stamp short-circuit returns before the post-build gate, and it is the
  // path a local release actually takes (nobody passes --force for a routine
  // build). Gating only the build branch would leave the common path unchecked,
  // so the skip branch must gate too (#1873).
  assert.match(packagingScript, /if stage_done dist "\$fp" && \[\[ -n "\$exe" \]\]; then\n[\s\S]{0,700}?gate_update_feed "\$exe"/,
    "the stamp short-circuit must gate the feed it is about to hand back");
  assert.match(packagingScript, /gate_update_feed "\$exe"\n\s+log "== dist: 跳过/,
    "the gate must run before the skip message, not after it");

  // ?. because an upload step may carry no `name:` — `archive: false` takes a
  // single file and names the artifact after it.
  const diagnostics = artifactUploads(job).find((upload) => upload.artifact?.includes("windows-desktop-diagnostics-"));
  assert.ok(diagnostics, "Windows packaging diagnostics artifact was not found");
  assert.equal(diagnostics.condition, "failure() || cancelled()");
  assert.equal(diagnostics.missing, "warn");
  assert.deepEqual(diagnostics.paths, [
    "${{ runner.temp }}/windows-package.log",
    "application/release/builder-debug.yml",
    "application/build/resources/version.json",
    "application/build/resources/python/BUILD",
  ]);

  // A second copy of the installer, uploaded as the file itself: the zipped
  // artifact above hides the installer behind an archive name, and this one
  // makes the Artifacts list show `ScienceDiscovery-<version>-win-x64-setup.exe`.
  // It has no `name:` on purpose (the artifact is named after the file), so it
  // is found by its step name instead. Pinned in full, because nothing else
  // fails if this step silently goes back to a zipped upload, starts running
  // after a failed build, or points at a different file.
  const singleFile = artifactUploads(job).find((upload) => upload.name === "Upload the Windows installer as a single file");
  assert.ok(singleFile, "the single-file Windows installer upload was not found");
  assert.equal(singleFile.artifact, undefined, "archive: false names the artifact after the file; a name would be ignored");
  assert.equal(singleFile.archive, "false", "the installer must be uploaded without zipping");
  assert.deepEqual(singleFile.paths, ["application/release/ScienceDiscovery-*-win-x64-setup.exe"]);
  assert.equal(singleFile.condition, undefined, "like the zipped upload, it must run only when all preceding steps succeed");
  assert.equal(singleFile.missing, "error");
  assert.equal(singleFile.retention, 7, "same retention as the zipped upload");
  assert.equal(singleFile.overwrite, false);
});

test("the Linux binary job uploads the binary as a single file next to the zipped release", async () => {
  // Same purpose as the Windows step above: the zipped `binary-release-*`
  // artifact also holds VERSION and SHA256SUMS, and this copy is the binary
  // alone, so the Artifacts list shows `ScienceDiscovery-<version>-linux-<arch>`.
  const ci = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
  const job = workflowJobs(ci)["binary"];
  const zipped = artifactUploads(job).find((upload) => upload.name === "Upload the release binaries");
  const singleFile = artifactUploads(job).find((upload) => upload.name === "Upload the binary as a single file");
  assert.ok(singleFile, "the single-file binary upload was not found");

  assert.equal(singleFile.archive, "false", "the binary must be uploaded without zipping");
  assert.equal(singleFile.artifact, undefined,
    "the name carries the version or the commit, so it cannot be spelled out; archive: false names the artifact after the file");
  assert.deepEqual(singleFile.paths, ["dist/binary-release/ScienceDiscovery-*-linux-${{ matrix.arch }}"]);
  // Exactly the condition, missing-file rule and retention of the zipped upload:
  // outside the package profile a failed build must not fail the job here, and
  // inside it a missing binary must.
  assert.equal(singleFile.condition, zipped.condition);
  assert.equal(singleFile.missing, zipped.missing);
  assert.equal(singleFile.retention, zipped.retention);
  assert.equal(singleFile.overwrite, false);
});

test("Hyperbot E2E provision creates the Worker venv without requiring .venv first", async (t) => {
  const scriptPath = join(defaultRepositoryRoot, ".ci", "provision-hyperbot-e2e.sh");
  const script = await readFile(scriptPath, "utf8");
  assert.doesNotMatch(
    script,
    /venv_dir="\$\(cd "\$\(dirname "\$python"\)\/\.\." && pwd\)"/,
    "cd into dirname($python)/.. fails before uv venv creates .venv",
  );
  assert.match(script, /^\s*venv_dir="\$home\/\.venv"\s*$/m);
  assert.match(script, /^\s*uv venv --python 3\.12 "\$venv_dir"\s*$/m);

  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "hyperbot-provision-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "hyperbot-home");
  const checkout = join(root, "hyperbot");
  await mkdir(join(checkout, "apps", "server"), { recursive: true });
  await mkdir(join(checkout, "packages", "agent-core", "worker"), { recursive: true });
  await writeFile(join(checkout, "package.json"), "{}\n");
  await writeFile(join(checkout, "packages", "agent-core", "worker", "requirements.txt"), "\n");

  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const log = join(root, "commands.log");
  const shellLog = log.replaceAll("'", "'\\''");
  await writeFile(join(bin, "npx"), `#!/usr/bin/env bash\nprintf 'npx %s\\n' "$*" >>'${shellLog}'\nexit 0\n`, { mode: 0o755 });
  await writeFile(join(bin, "uv"), `#!/usr/bin/env bash\nprintf 'uv %s\\n' "$*" >>'${shellLog}'\nexit 0\n`, { mode: 0o755 });

  const python = join(home, ".venv", "bin", "python");
  const result = spawnSync("bash", [scriptPath], {
    cwd: defaultRepositoryRoot,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH || ""}`,
      HYPERBOT_CHECKOUT: checkout,
      SCIENCE_E2E_HYPERBOT_HOME: home,
      SCIENCE_E2E_HYPERBOT_PYTHON: python,
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const commands = await readFile(log, "utf8");
  assert.ok(commands.includes(`uv venv --python 3.12 ${home}/.venv`), commands);
  assert.match(commands, /uv pip install --python /);
});

test("GitCode stages a verifiable checksum beside each renamed package", async t => {
  const workflow = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "publish-gitcode.yml"), "utf8");
  const job = workflowJobs(workflow)["publish-gitcode"];
  const stage = job.match(/case "\$GC_BACKEND" in\n[\s\S]+?\n\s*ls -lh upload/)?.[0];
  assert.ok(stage, "GitCode version check and staging script must be present");
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "gitcode-checksum-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifacts = join(root, "artifacts");
  await mkdir(artifacts);
  await writeFile(join(artifacts, "ScienceDiscovery-1.0.0-hyperbot-linux-x86_64"), "linux bytes");
  await writeFile(join(artifacts, "ScienceDiscovery-1.0.0-mac-arm64.dmg"), "macOS bytes");
  execFileSync("bash", ["-euc", stage], {
    cwd: root,
    env: {
      ...process.env,
      GC_BACKEND: "hyperbot",
      GC_LABEL: "20261210",
      GC_MACOS_UNSIGNED: "false",
      GC_REPO: "test/releases",
      GC_TAG: "daily",
      GC_UNIFIED_VERSION: "true",
      GC_VERSION: "1.0.0",
    },
  });
  const upload = join(root, "upload");
  const names = ["ScienceDiscovery-20261210-linux-x86_64", "ScienceDiscovery-20261210-mac-arm64.dmg"];
  assert.deepEqual((await readdir(upload)).sort(), names.flatMap(name => [name, `${name}.sha256`]));
  execFileSync("sha256sum", ["--check", ...names.map(name => `${name}.sha256`)], { cwd: upload });
});

test("the GitCode upload keeps the storage response body out of its status file", async () => {
  // curl writes the response body to stdout next to the -w fields unless -o
  // names a file. The PUT in `start_upload` left the object storage's
  // `success` there, so result-<name>.txt started with it, the status parsed
  // as `success200`, and the job failed after every asset was attached
  // (#2339). A later edit that drops -o must fail here instead of in a live
  // publish where 30+ minutes of uploading look like a failure.
  // The upload lives in its own reusable workflow because Nightly mirrors to
  // the same GitCode release; Package calls it.
  const workflow = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "publish-gitcode.yml"), "utf8");
  const job = workflowJobs(workflow)["publish-gitcode"];
  assert.ok(job, "publish-gitcode job was not found");
  const uploads = job.split(/\n(?=\s*curl )/).filter((block) => /-X PUT -T "\$f"/.test(block));
  assert.equal(uploads.length, 1, "one storage PUT upload is expected");
  const [put] = uploads;
  assert.match(put, /-o "body-\$name\.txt"/,
    "the response body must go to its own file, not into result-<name>.txt");
  assert.match(put, /> "result-\$name\.txt"/,
    "the -w status fields must stay the only content of result-<name>.txt");
});

test("both publishers of one date write the release's own names", async () => {
  // A Package dispatch with gitcode-tag daily and a Nightly both write one
  // date's daily release, and start_upload deletes a same-name asset before its
  // PUT. So the release of a date holds whichever of the two published last:
  // the published names are the release's names, `ScienceDiscovery-<date>-
  // <platform>`, and no caller prefixes them to claim a corner of the page.
  // Pinned here so a qualifier cannot come back on one side alone.
  const workflow = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "publish-gitcode.yml"), "utf8");
  assert.ok(!workflow.includes("artifact-qualifier"),
    "no caller may prefix a published name: the two callers share one set of names");
  assert.ok(!workflow.includes("QUALIFIER"), "the qualified-name machinery must be gone, not unused");

  const job = workflowJobs(workflow)["publish-gitcode"];
  assert.match(job, /cp "\$f" "upload\/ScienceDiscovery-\$\{BUILD_LABEL\}-\$\{suffix\}"/,
    "the uploaded name is the date and the platform, nothing else");

  // One row per name a date can hold, which is one row per platform.
  for (const row of [
    "mac-arm64\\.dmg\\|macOS \\(arm64\\)",
    "win-x64-setup\\.exe\\|Windows \\(x64\\)",
    "linux-x86_64\\|Linux \\(x86_64\\)",
    "linux-aarch64\\|Linux \\(aarch64\\)",
  ]) assert.match(job, new RegExp(row), `the table has no row for ${row}`);

  // The DMG is the one artifact whose name carries a second fact: whether it
  // was signed. A nightly's is signed when its run asked for it, so the upload
  // reads the caller's answer instead of assuming one, and an unsigned build
  // never publishes under the name the signed one occupies.
  assert.match(job, /GC_MACOS_UNSIGNED: \$\{\{ inputs\['macos-dmg-unsigned'\] \}\}/);
  assert.match(job, /suffix=mac-arm64-unsigned\.dmg/);
  assert.match(job, /mac-arm64-unsigned\.dmg\|macOS \(arm64, unsigned\)/);
});

async function filesBelow(root, relative = "") {
  const files = [];
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await filesBelow(root, path));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}

test("the real E2E packaging fixture excludes diagnostics from scores without removing evidence", async (t) => {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "real-e2e-artifacts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const allowed = [
    "benchmark-metrics.json",
    "real-research/e2e/test-results/benchmark-case/benchmark-metrics.json",
    "real-team/e2e/.hidden-case/team-metrics.json",
    "evolve/e2e/test-results/evolve-case/evolve-metrics.json",
    "e2e-real/e2e/test-results/basic-case/case-metrics.json",
    "e2e-real/tagged/plan.json",
    "e2e-real/tagged/summary.json",
    "e2e-real/tagged/preflight.json",
  ].sort();
  const diagnostics = [
    "model-invalid-arguments.jsonl", "model-invalid-arguments.jsonl.1",
    "real-research/e2e/test-results/benchmark-case/trace.zip",
    "real-research/e2e/playwright-report/data/trace.zip",
    "real-research/e2e/playwright-report/index.html",
    "real-research/e2e/test-results/child-trajectories.json",
    "real-team/e2e/test-results/team-children.json",
    "real-team/stack.log", "e2e-real/run.log", "e2e-real/.hidden-log",
    "real-research/prompt.txt", "real-research/model-output.json", "real-research/.env",
    "real-research/not-benchmark-metrics.json", "real-team/team-metrics.json.backup",
    "evolve/.evolve-metrics.json", "real-team/Team-metrics.json", "e2e-real/tagged/catalog.json",
    "e2e-real/not-case-metrics.json", "e2e-real/case-metrics.json.tmp",
    "e2e-real/tagged/nested/plan.json", "e2e-real/tagged/summary.json.log",
    "other/tagged/plan.json", "summary.json", "preflight.json",
    "misnamed-directory/benchmark-metrics.json/trace.zip",
  ];
  const privateFields = {prompt: "PRIVATE_FIXTURE prompt", delivery: {artifacts: [{text: "PRIVATE_FIXTURE output"}]},
    cancel_error: "PRIVATE_FIXTURE cancel error",
    tool_errors: [{content: "PRIVATE_FIXTURE error"}], configuration: {token: "PRIVATE_FIXTURE credential"},
    turns: [{prompt: "PRIVATE_FIXTURE follow-up"}], run: {messages: ["PRIVATE_FIXTURE message"]}};
  const metadata = {schema_version: 1, integration_status: "passed", started_at: "2026-10-06T21:00:00Z",
    finished_at: "2026-10-06T21:01:00Z", generation_duration_ms: 60_000};
  const projected = new Map([
    ["benchmark-metrics.json", {...metadata, case_id: 58, evaluation: {status: "partial", gating: false,
      race: {status: "completed", overall_score: 0.72}, fact: {status: "completed", citation_accuracy: 80,
        verification_coverage: 75, effective_citations: 4}}}],
    ["real-research/e2e/test-results/benchmark-case/benchmark-metrics.json", {...metadata, case_id: "da-13-3", evaluation: {status: "passed", score: 87}}],
    ["real-team/e2e/.hidden-case/team-metrics.json", {...metadata, case: "TC-E2E-01", integration: "timed_out",
      budget_ms: 55 * 60_000, budget_exceeded: true, cancel_requested: true, cancel_http_status: 202, evaluation: {status: "completed", total_score: 92, gating: false}}],
    ["evolve/e2e/test-results/evolve-case/evolve-metrics.json", {...metadata, case: "PUCT-COMPRESS",
      search_status: "succeeded", best_node_index: 0,
      delivery: {skipped: true, reason: "seed_won"},
      evaluation: {status: "completed", score: 0.61, baseline_gate_score: 0.55, best_gate_score: 0.63},
      llm_evaluation: {status: "error", total_score: null, gating: false}}],
    // Shared counts of a real case without its own metrics: plan identity and numbers only.
    ["e2e-real/e2e/test-results/basic-case/case-metrics.json", {schema_version: 1, case: "playwright:test/basic.spec.ts::real/basic.spec.ts/L3-response",
      key: "case-b@linux/amd64", execution_metrics: {generated_tokens: 70006, total_tokens: 90006, tool_calls: 3}}],
    ["e2e-real/tagged/plan.json", {version: 1, profile: "daily", revision: "a".repeat(40), entries: [{id: "case-a"}]}],
    ["e2e-real/tagged/summary.json", {status: "FAIL", planDigest: "b".repeat(64), planned: 1, executed: 1, passed: 0, failed: 1, skipped: 0,
      results: [{key: "case-a@linux/amd64", outcome: "FAIL", actualTarget: {os: "linux", arch: "amd64"}}]}],
    ["e2e-real/tagged/preflight.json", {ok: true, planDigest: "b".repeat(64), problems: []}],
  ]);
  const contents = new Map(diagnostics.map(path => [path,
    path.endsWith("trace.zip") ? Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]) : Buffer.from(JSON.stringify({fixture: path}))]));
  for (const [path, publicData] of projected) {
    const raw = structuredClone(publicData);
    if (path.endsWith("case-metrics.json")) {
      // The raw document holds the collector's measurements, never execution_metrics.
      delete raw.execution_metrics;
      Object.assign(raw, privateFields, {measurements: {generation_output_tokens: 70006, total_tokens: 90006, tool_calls: 3}});
    } else if (path.endsWith("metrics.json")) {
      Object.assign(raw, privateFields);
      // The delivery outcome survives the projection; the identifiers and proof
      // text beside it stay in the evidence bundle.
      raw.delivery = {...publicData.delivery, ...privateFields.delivery, detail: "PRIVATE_FIXTURE delivery detail",
        artifact_id: "PRIVATE_FIXTURE artifact id", versions: [{content: "PRIVATE_FIXTURE result"}]};
      raw.evaluation.reason = "PRIVATE_FIXTURE judge output";
      raw.evaluation.judge_calls = [{response: "PRIVATE_FIXTURE response"}];
      if (raw.evaluation.race) raw.evaluation.race.report = "PRIVATE_FIXTURE article";
      if (raw.llm_evaluation) raw.llm_evaluation.error = "PRIVATE_FIXTURE credential in error";
    } else if (path.endsWith("summary.json")) {
      raw.problems = ["PRIVATE_FIXTURE runtime error"];
      raw.results[0].errors = ["PRIVATE_FIXTURE assertion output"];
    }
    contents.set(path, Buffer.from(JSON.stringify(raw)));
  }
  for (const [path, bytes] of contents) {
    await mkdir(dirname(join(root, ".ci-results", path)), { recursive: true });
    await writeFile(join(root, ".ci-results", path), bytes);
  }
  // A symlink with an allowed name must not copy a log or credential file.
  await mkdir(join(root, ".ci-results", "linked"));
  await symlink("../real-research/.env", join(root, ".ci-results", "linked", "team-metrics.json"));
  await symlink("../real-research", join(root, ".ci-results", "linked", "directory"));
  // Reruns cannot retain stale files from a previous staging operation.
  await mkdir(join(root, scoreUploadPath), { recursive: true });
  await writeFile(join(root, scoreUploadPath, "trace.zip"), "old diagnostic");
  const run = spawnSync(process.execPath, [join(defaultRepositoryRoot, ".ci", "prepare-real-e2e-results.mjs")], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Staged 8 real E2E score\/plan files/);
  const ci = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "real-e2e.yml"), "utf8");
  const uploads = artifactUploads(workflowJobs(ci)["real-e2e"]);
  const scoreDirectory = join(root, uploads.find(upload => upload.artifact?.startsWith("real-e2e-results-")).paths[0]);
  const evidenceDirectory = join(root, uploads.find(upload => upload.artifact?.startsWith("real-e2e-evidence-")).paths[0]);
  assert.deepEqual(await filesBelow(scoreDirectory), allowed);
  assert.deepEqual(await filesBelow(evidenceDirectory), [...contents.keys()].sort());
  for (const path of allowed) {
    const text = await readFile(join(scoreDirectory, path), "utf8");
    assert.deepEqual(JSON.parse(text), projected.get(path));
    assert.doesNotMatch(text, /PRIVATE_FIXTURE/);
  }
  // The delivery outcome is what makes a missing artifact diagnosable without
  // the evidence bundle; the identifiers and proof text next to it are not.
  const evolveScore = JSON.parse(await readFile(join(scoreDirectory, "evolve/e2e/test-results/evolve-case/evolve-metrics.json"), "utf8"));
  assert.equal(evolveScore.search_status, "succeeded");
  assert.equal(evolveScore.best_node_index, 0);
  assert.deepEqual(evolveScore.delivery, {skipped: true, reason: "seed_won"});
  for (const [path, bytes] of contents) assert.deepEqual(await readFile(join(evidenceDirectory, path)), bytes);
});

test("missing or diagnostic-only real E2E results leave an empty score directory", async (t) => {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "real-e2e-empty-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await prepareRealE2EResults(root), []);
  assert.deepEqual(await filesBelow(join(root, scoreUploadPath)), []);
  await mkdir(join(root, ".ci-results"));
  await writeFile(join(root, ".ci-results", "trace.zip"), "diagnostic");
  assert.deepEqual(await prepareRealE2EResults(root), []);
  assert.deepEqual(await filesBelow(join(root, scoreUploadPath)), []);
  assert.equal(await readFile(join(root, ".ci-results", "trace.zip"), "utf8"), "diagnostic");
  // Incomplete writes remain diagnostic evidence, not malformed public scores.
  await writeFile(join(root, ".ci-results", "team-metrics.json"), "PRIVATE_FIXTURE truncated JSON");
  const run = spawnSync(process.execPath, [join(defaultRepositoryRoot, ".ci", "prepare-real-e2e-results.mjs")], {cwd: root, encoding: "utf8"});
  assert.equal(run.status, 0);
  assert.match(run.stderr, /Skipping an invalid real E2E score/);
  assert.doesNotMatch(run.stderr + run.stdout, /PRIVATE_FIXTURE/);
  assert.deepEqual(await filesBelow(join(root, scoreUploadPath)), []);
});

for (const [name, review, expected] of [
  ["scored", { evaluator: "puct-artifact-review-v1", status: "scored", total_score: 86.25, gating: false }, "scored | 86.25 | false"],
  ["zero score", { status: "scored", total_score: 0, gating: false }, "scored | 0 | false"],
  ["judge timeout", { status: "error", total_score: null, gating: false }, "error | N/A | false"],
  ["review not reached", undefined, "not_run | N/A | false"],
  ["invalid fields", { status: "PRIVATE_FIXTURE\n| response", total_score: "PRIVATE_FIXTURE", gating: "PRIVATE_FIXTURE" }, "unknown | N/A | false"],
]) {
  test(`PUCT worker summary reports ${name} without exposing judge evidence`, async (t) => {
    await mkdir(testRoot, { recursive: true });
    const root = await mkdtemp(join(testRoot, "puct-summary-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const relative = "e2e-real/test-results/puct/evolve-metrics.json";
    const source = join(root, ".ci-results", relative);
    const summaryPath = join(root, "step-summary.md");
    const privateFields = { error: "PRIVATE_FIXTURE error", prompt: "PRIVATE_FIXTURE prompt",
      request: { token: "PRIVATE_FIXTURE credential" }, response: "PRIVATE_FIXTURE model response" };
    const scorecard = review ? { ...privateFields, evaluator: "PRIVATE_FIXTURE evaluator", ...review } : undefined;
    const metrics = { case: "PUCT-COMPRESS", integration_status: "passed", ...privateFields,
      // Malformed outcome fields cannot reach the score artifact either.
      search_status: "PRIVATE_FIXTURE status", best_node_index: -1,
      delivery: {skipped: "PRIVATE_FIXTURE flag", reason: "PRIVATE_FIXTURE reason"},
      ...(scorecard ? { llm_evaluation: scorecard } : {}) };
    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, JSON.stringify(metrics));
    if (scorecard) await writeFile(join(dirname(source), "llm-scorecard.json"), JSON.stringify(scorecard));
    const priorSummary = "### Real E2E\n\nplanned: 1, passed: 1\n\n";
    await writeFile(summaryPath, priorSummary);
    const run = spawnSync(process.execPath, [join(defaultRepositoryRoot, ".ci", "prepare-real-e2e-results.mjs")], {
      cwd: root, encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: summaryPath },
    });
    assert.equal(run.status, 0, run.stderr);
    const summary = await readFile(summaryPath, "utf8");
    assert.ok(summary.startsWith(priorSummary), "keep the existing case accounting summary");
    assert.match(summary, /\| evaluator \| status \| total_score \| gating \|/);
    assert.ok(summary.includes(`| puct-artifact-review-v1 | ${expected} |`), summary);
    assert.match(summary, /Unofficial, non-gating/);
    assert.doesNotMatch(summary + run.stdout + run.stderr, /PRIVATE_FIXTURE/);
    assert.ok(!summary.includes(root), "do not expose local evidence paths");
    const staged = JSON.parse(await readFile(join(root, scoreUploadPath, relative), "utf8"));
    assert.equal(staged.integration_status, "passed", "judge outcome does not change delivery outcome");
    assert.equal(staged.search_status, undefined);
    assert.equal(staged.best_node_index, undefined);
    assert.equal(staged.delivery, undefined);
    assert.doesNotMatch(JSON.stringify(staged), /PRIVATE_FIXTURE/);
    if (review && typeof review.total_score !== "string") {
      assert.equal(staged.llm_evaluation.total_score, review.total_score);
      assert.equal(staged.llm_evaluation.gating, false);
    }
    assert.deepEqual(await filesBelow(join(root, scoreUploadPath)), [relative]);
    assert.deepEqual(JSON.parse(await readFile(source, "utf8")), metrics);
    if (scorecard) assert.deepEqual(JSON.parse(await readFile(join(dirname(source), "llm-scorecard.json"), "utf8")), scorecard);
  });
}

test("other real workers do not get a PUCT review summary", async (t) => {
  await mkdir(testRoot, { recursive: true });
  const root = await mkdtemp(join(testRoot, "other-review-summary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const summaryPath = join(root, "step-summary.md");
  await writeFile(summaryPath, "Existing summary\n");
  await prepareRealE2EResults(root, { summaryPath });
  await mkdir(join(root, ".ci-results"), { recursive: true });
  await writeFile(join(root, ".ci-results", "team-metrics.json"), JSON.stringify({
    case: "TC-E2E-01", llm_evaluation: { status: "scored", total_score: 92, gating: false },
  }));
  await prepareRealE2EResults(root, { summaryPath });
  assert.equal(await readFile(summaryPath, "utf8"), "Existing summary\n");
});

// A freeze build runs PyInstaller from the venv that provisioned it, so every
// provisioning path must install the same pinned build tool. The mac chain ends
// in scripts/jiuwenswarm.mjs's `setup` (application/scripts/build-mac-from-
// scratch.sh step 3): run 47995254953 died in assemble with "No module named
// PyInstaller" after that twin lost the pinned install its bash twin kept.
// Comments and the `import PyInstaller` self-heal probes mention the package
// too, so these helpers read only real `uv pip install` invocations.
//
// .github/workflows/ci.yml is a fifth path: the Windows packaging job provisions
// the sd-services venv itself and starts scripts/package-sd-windows.sh at
// `dist`, so the script's `data` stage never installs the freeze tool there and
// package.yml run 48034708234 died at assemble's §5.5b (Issue #2201). Its step
// packs the pins into `$want`/`$hooksWant` and only references them on the
// install line, so it needs its own reader.
const freezeToolPins = ["pyinstaller==6.20.0", "pyinstaller-hooks-contrib==2026.4"];

function shellWords(text) {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2] ?? match[3]);
}

function withoutShellComment(line) {
  // A '#' starts a comment only at a word boundary, so a spec may keep one.
  return line.replace(/(^|\s)#.*$/, "$1");
}

function shellLogicalLines(source) {
  return source.replace(/\\\r?\n/g, " ").split(/\r?\n/);
}

function shellInstallSpecs(source) {
  return shellLogicalLines(source)
    .map(withoutShellComment)
    .filter(line => /\buv pip install\b/.test(line))
    .flatMap(line => shellWords(line).filter(token => /^pyinstaller/i.test(token)));
}

// `run("uv", ["pip", "install", ..., "pyinstaller==..."])` — the Node twin
// writes its argv as an array, so a textual `uv pip install` marker never
// appears in scripts/jiuwenswarm.mjs. Strip comments and anchor the marker to
// a statement start first, so a commented-out or string-embedded call cannot
// stand in for the real install the freeze build needs.
function mjsUvCalls(source) {
  const calls = [];
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
  const marker = /(?:^|\n)\s*(?:await\s+)?run\(\s*["']uv["']\s*,\s*\[/g;
  for (let match = marker.exec(code); match; match = marker.exec(code)) {
    const open = match.index + match[0].length - 1;
    const close = code.indexOf("]", open);
    assert.notEqual(close, -1, 'unterminated run("uv", [...]) call in scripts/jiuwenswarm.mjs');
    calls.push([...code.slice(open + 1, close).matchAll(/"([^"]*)"|'([^']*)'/g)].map(match => match[1] ?? match[2]));
    marker.lastIndex = close + 1;
  }
  return calls;
}

function mjsInstallSpecs(source) {
  return mjsUvCalls(source)
    .filter(args => args[0] === "pip" && args[1] === "install")
    .flatMap(args => args.filter(arg => /^pyinstaller/i.test(arg)));
}

// The Windows packaging step is YAML around PowerShell, so it is read by step
// name: dropping or renaming the step must leave no provisioning path behind.
const ciFreezeStepName = "Install the freeze build tool into the shared Python environment";

function yamlStepRunBlock(source, stepName) {
  const lines = source.split(/\r?\n/);
  const header = lines.findIndex(line => {
    const match = /^(\s*)-\s+name:\s*(.*?)\s*$/.exec(line);
    return match !== null && match[2] === stepName;
  });
  if (header === -1) return null;
  const stepIndent = lines[header].search(/\S/);
  let end = header + 1;
  while (end < lines.length && (lines[end].search(/\S/) === -1 || lines[end].search(/\S/) > stepIndent)) end += 1;
  const block = lines.slice(header + 1, end);
  const offset = block.findIndex(line => /^\s*run:\s*\|\s*$/.test(line));
  if (offset === -1) return null;
  // A block scalar's lines are indented relative to its key, and the content is
  // what a shell sees after YAML strips that indentation. Strip the content
  // indentation, not the key's, so the extracted text keeps its own columns: a
  // PowerShell here-string terminates only in column 0.
  const content = block.slice(offset + 1);
  const indents = content.filter(line => line.search(/\S/) !== -1).map(line => line.search(/\S/));
  const blockIndent = indents.length === 0 ? 0 : Math.min(...indents);
  return content.map(line => line.search(/\S/) === -1 ? "" : line.slice(blockIndent)).join("\n");
}

// A here-string opener is `@` plus a quote that OPENS a string at the end of the
// line: `@"`, `$text = @"`, `(@'`, `Write-Host @"`. The quote has to open, so
// `$probe = "a @"` — where the last quote closes the quoted string it belongs
// to — is not an opener and must not swallow what follows.
function hereStringOpener(code) {
  const text = code.trimEnd();
  const quote = text.at(-1);
  if ((quote !== '"' && quote !== "'") || text.at(-2) !== "@") return null;
  let open = null;
  for (let index = 0; index < text.length; index += 1) {
    // The final quote decides: it opens a here-string only when no string is
    // waiting for it to close.
    if (index === text.length - 1) return open === null ? quote : null;
    const char = text[index];
    if (open !== null) {
      if (char === open) open = null;
      continue;
    }
    if (char === "'" || char === '"') open = char;
  }
  return null;
}

// PowerShell comments hide an install just as JS comments do: `<# ... #>`
// blocks and `#` to end of line outside a quote. Stripping them before matching
// keeps a commented-out step body from satisfying the contract. A here-string
// (`@" … "@`, `@' … '@`) is data for the command that consumes it, so its body
// is dropped as a whole: an install written inside one runs nothing. Its
// terminator counts only in column 0, exactly like PowerShell, so an indented
// `"@` inside the body does not end the string early.
function withoutPowerShellComment(source) {
  const code = [];
  let hereString = null;
  for (const line of source.replace(/<#[\s\S]*?#>/g, "").split(/\r?\n/)) {
    if (hereString !== null) {
      if (line === `${hereString}@`) hereString = null;
      continue;
    }
    let kept = "";
    let quote = null;
    for (const char of line) {
      if (quote !== null) {
        kept += char;
        if (char === quote) quote = null;
        continue;
      }
      if (char === "#") break;
      if (char === "'" || char === '"') quote = char;
      kept += char;
    }
    const opener = hereStringOpener(kept);
    if (opener !== null) {
      hereString = opener;
      continue;
    }
    code.push(kept);
  }
  return code.join("\n");
}

// Resolve `$want = '6.20.0'`-style literals in execution order before reading
// the install line, because the real step interpolates its pins (`"pyinstaller==
// $want"`) instead of spelling them out. A reference that is assigned nowhere,
// or only after the line, keeps its `$name` and therefore cannot match a pin.
function powerShellInstallSpecs(source) {
  const pins = new Map();
  const specs = [];
  for (const line of withoutPowerShellComment(source).split(/\r?\n/)) {
    const assignment = /^\s*\$(\w+)\s*=\s*(['"])([^'"]*)\2\s*$/.exec(line);
    if (assignment !== null) {
      pins.set(assignment[1].toLowerCase(), assignment[3]);
      continue;
    }
    // Anchor the marker to a statement start: an install quoted inside a
    // Write-Host or probe string is not the provisioning call.
    if (!/^\s*(?:&\s*)?uv\s+pip\s+install\b/i.test(line)) continue;
    specs.push(...shellWords(line)
      .map(word => word.replace(/\$\{(\w+)\}|\$(\w+)/g,
        (reference, braced, plain) => pins.get((braced ?? plain).toLowerCase()) ?? reference))
      .filter(word => /^pyinstaller/i.test(word)));
  }
  return specs;
}

function ciWindowsFreezeInstallSpecs(ciYaml) {
  const run = yamlStepRunBlock(ciYaml, ciFreezeStepName);
  return run === null ? [] : powerShellInstallSpecs(run);
}

test("the ci.yml freeze step holds a real pinned install, not a comment or a string", () => {
  const step = (body, shell = "pwsh") => [
    "jobs:",
    "  package:",
    "    steps:",
    "      - name: Install a decoy tool",
    "        run: |",
    '          uv pip install "pyinstaller==6.19.0"',
    `      - name: ${ciFreezeStepName}`,
    `        shell: ${shell}`,
    "        run: |",
    ...body.map(line => `          ${line}`),
    "      - name: After the freeze step",
    "        run: |",
    "          echo done",
  ].join("\n");
  const body = [
    '$want = \'6.20.0\'',
    '$hooksWant = \'2026.4\'',
    '# uv pip install "pyinstaller==6.19.0"',
    'uv pip install --python $python "pyinstaller==$want" "pyinstaller-hooks-contrib==$hooksWant"',
  ];
  assert.deepEqual(powerShellInstallSpecs(yamlStepRunBlock(step(body), ciFreezeStepName)).sort(), [...freezeToolPins].sort(),
    "the real step, and only that step, yields both pinned specs");
  assert.equal(yamlStepRunBlock(step(body), "Install the freeze build tool into another environment"), null,
    "the contract reads the step by name, not by position");
  assert.deepEqual(ciWindowsFreezeInstallSpecs(step(body).replace(`- name: ${ciFreezeStepName}`, "- name: Unrelated")), [],
    "a renamed step must not yield install specs");
  assert.deepEqual(powerShellInstallSpecs(body.filter(line => !line.startsWith("uv pip install")).join("\n")), [],
    "a commented-out install line must not count");
  assert.deepEqual(powerShellInstallSpecs(`<#\n${body.join("\n")}\n#>`), [],
    "a block-commented install must not count");
  assert.deepEqual(powerShellInstallSpecs(`Write-Host 'uv pip install "pyinstaller==$want" "pyinstaller-hooks-contrib==$hooksWant"'`), [],
    "an install quoted inside another statement must not count");
  // A here-string is a string: the pins are defined above it, so an install
  // wrapped in one would otherwise resolve and hide a step that installs
  // nothing — the slow path this guard exists for. The opener takes the usual
  // shapes (`@"`, `$text = @"`, `(@'`), not only a bare `@"`.
  const hereString = ['@"', body.at(-1), '"@'];
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), ...hereString].join("\n")), [],
    "an install wrapped in an expandable here-string must not count");
  assert.deepEqual(ciWindowsFreezeInstallSpecs(step([...body.slice(0, 2), ...hereString])), [],
    "a here-string in the ci.yml step is not a provisioning path");
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), "@'", body.at(-1), "'@"].join("\n")), [],
    "an install wrapped in a literal here-string must not count");
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), '$text = @"', body.at(-1), '"@'].join("\n")), [],
    "an assignment-prefixed expandable here-string must not count");
  assert.deepEqual(ciWindowsFreezeInstallSpecs(step([...body.slice(0, 2), '$text = @"', body.at(-1), '"@'])), [],
    "an assignment-prefixed here-string in the ci.yml step is not a provisioning path");
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), "$text = @'", body.at(-1), "'@"].join("\n")), [],
    "an assignment-prefixed literal here-string must not count");
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), "$text = ( @'", body.at(-1), "'@"].join("\n")), [],
    "a parenthesised here-string opener must not count");
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), ...hereString, body.at(-1)].join("\n")), [...freezeToolPins],
    "a here-string beside the real install leaves exactly the two pinned specs");
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), '$probe = "a @"', body.at(-1)].join("\n")), [...freezeToolPins],
    "a @\" inside a finished quoted string does not swallow the real install");
  // PowerShell ends a here-string only on a terminator in column 0, so an
  // indented one inside the body keeps the following install inside the string.
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), '  @"', '  "@', body.at(-1)].join("\n")), [],
    "an indented here-string terminator must not end the string early");
  assert.deepEqual(ciWindowsFreezeInstallSpecs(step([...body.slice(0, 2), '  @"', '  "@', body.at(-1)])), [],
    "an indented terminator in the ci.yml step is not a provisioning path");
  assert.deepEqual(powerShellInstallSpecs([...body.slice(0, 2), '@"', 'swallowed', '"@', body.at(-1)].join("\n")), [...freezeToolPins],
    "a here-string closed in column 0 leaves the real install after it readable");
  // The extracted run block keeps its own columns after YAML indentation is
  // stripped, so a deeper content indent still reads as column 0 code, and a
  // terminator at that indent is what closes a here-string.
  const deep = lines => [
    "jobs:",
    "  package:",
    "    steps:",
    `      - name: ${ciFreezeStepName}`,
    "        shell: pwsh",
    "        run: |",
    ...lines.map(line => line === "" ? "" : `              ${line}`),
    "      - name: After the freeze step",
    "        run: |",
    "          echo done",
  ].join("\n");
  assert.deepEqual(ciWindowsFreezeInstallSpecs(deep(body)), [...freezeToolPins],
    "a deeper YAML content indent is still read");
  assert.deepEqual(ciWindowsFreezeInstallSpecs(deep([...body.slice(0, 2), '@"', "swallowed", '"@', body.at(-1)])),
    [...freezeToolPins], "a terminator at the content indent is column 0 once YAML strips it");
  assert.deepEqual(ciWindowsFreezeInstallSpecs(deep([...body.slice(0, 2), '@"', '  "@', body.at(-1)])), [],
    "a terminator indented inside the content is not column 0 and keeps the install inside the string");
  assert.deepEqual(powerShellInstallSpecs('uv pip install --python $python "pyinstaller==$want"'),
    ["pyinstaller==$want"], "a pin that no literal assignment defines must not resolve to a version");
});

test("a commented-out or quoted install call is not a provisioning path", () => {
  // The guard must read code, not text: if mjsUvCalls counted a commented-out
  // or string-embedded call, the Node twin could drop the real install and this
  // contract would still pass — the exact failure run 47995254953 exposed.
  const call = 'run("uv", ["pip", "install", "pyinstaller==6.20.0", "pyinstaller-hooks-contrib==2026.4"]);';
  assert.deepEqual(mjsInstallSpecs(`// ${call}\n`), [], "a commented-out call must not yield install specs");
  assert.deepEqual(mjsInstallSpecs(`const example = ${JSON.stringify(call)};\n`), [], "a string-embedded call must not yield install specs");
  assert.deepEqual(mjsInstallSpecs(`await ${call}\n`), freezeToolPins, "the real call yields both pinned specs");
});

test("every provisioning path installs the same pinned freeze build tool", async () => {
  const parsers = new Map([
    ["scripts/jiuwenswarm.sh", shellInstallSpecs],
    ["scripts/jiuwenswarm.mjs", mjsInstallSpecs],
    ["application/scripts/build-mac-from-scratch.sh", shellInstallSpecs],
    ["scripts/package-sd-windows.sh", shellInstallSpecs],
    [".github/workflows/ci.yml", ciWindowsFreezeInstallSpecs],
  ]);
  const sources = new Map(await Promise.all([...parsers.keys()].map(async path =>
    [path, await readFile(join(defaultRepositoryRoot, path), "utf8")])));
  const failure = 'assemble died with "No module named PyInstaller" in run 47995254953';
  const expected = [...freezeToolPins].sort();
  for (const [path, installSpecs] of parsers) {
    assert.deepEqual(installSpecs(sources.get(path)).sort(), expected,
      `${path} must install exactly ${freezeToolPins.join(" + ")}; a bare name or a >=/~= range resolves another release and ${failure}`);
  }
  assert.ok(shellLogicalLines(sources.get("scripts/jiuwenswarm.sh")).some(line =>
    line.includes("uv sync") && shellWords(withoutShellComment(line)).includes("--no-default-groups")),
    'scripts/jiuwenswarm.sh must keep --no-default-groups and install PyInstaller explicitly');
  assert.ok(mjsUvCalls(sources.get("scripts/jiuwenswarm.mjs")).some(args =>
    args[0] === "sync" && args.includes("--no-default-groups")),
    'scripts/jiuwenswarm.mjs must keep --no-default-groups and install PyInstaller explicitly');
});

test("the Linux first-chat smoke runs on daily and package, and never on release", async () => {
  // The step was daily-only, so a package dispatch skipped it and shipped
  // Linux binaries with no first-chat record while macOS carried one. The
  // whole fix is this one `if:`, so nothing else in the job would notice a
  // later refactor dropping `package` — or silently adding `release`, which
  // the comment above the step deliberately keeps out.
  const ci = await readFile(join(defaultRepositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
  const binary = workflowJobs(ci).binary;
  const step = binary.split(/\n(?= *- )/).find((item) => /name:\s*Linux first-chat smoke \+ api gate/.test(item));
  assert.ok(step, "the Linux first-chat smoke step must exist in the binary job");
  const condition = step.match(/^\s+if:\s*(.+)$/m)?.[1];
  assert.ok(condition, "the step must keep an explicit `if:`");
  for (const tier of ["daily", "package"]) {
    assert.match(condition, new RegExp(`profile == '${tier}'`), `${tier} must run the smoke`);
  }
  // A tier the comment above the step excludes must stay excluded.
  assert.doesNotMatch(condition, /'release'/, "release must stay out of the condition");
});
