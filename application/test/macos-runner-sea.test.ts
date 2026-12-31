// #2940: macOS 0.4.4 Remote Hosts connect failed with
// "This installation is missing its Linux x64 Runner SEA artifact..."
// because assemble-backend.mjs skipped the Linux Runner SEA for darwin
// payloads and only required it in the win32 manifest.
//
// This guard pins the option-A contract (ship the Linux x64/arm64 Runner SEA
// in every desktop payload, macOS included):
//   - the staging decision/required-files list are pure and tested here,
//   - assemble-backend drives every dialect through them (no darwin skip),
//   - build-mac.sh / build-mac-from-scratch.sh require the SEA before and
//     after assembly (it is Linux-built, so the Mac needs it staged),
//   - CI's macos-desktop waits for the binary job and downloads the same
//     runner-SEA artifacts windows-desktop consumes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel: string): string => readFileSync(join(HERE, "..", rel), "utf8");
const readRepo = (rel: string): string => readFileSync(join(HERE, "..", "..", rel), "utf8");
const loadRunnerSea = () => import("../scripts/lib/runner-sea.mjs");

test("runnerSeaPlan ships the Linux Runner SEA for darwin and win32 alike", async () => {
  const { runnerSeaPlan } = await loadRunnerSea();
  // Both desktop families stage the SEA whenever it is present.
  for (const platform of ["win32-x64", "darwin-arm64", "darwin-x64"]) {
    const staged = runnerSeaPlan({ expectRunnerSea: false, hasSeaDir: true, platform });
    assert.equal(staged.action, "copy", platform);
    assert.match(staged.message, new RegExp(platform), `${platform}: message names the payload`);
  }
});

test("runnerSeaPlan fails a darwin --expect-runner-sea build when the SEA is absent", async () => {
  const { runnerSeaPlan } = await loadRunnerSea();
  // The old behavior was the opposite: darwin + --expect-runner-sea failed
  // even with the SEA staged, and darwin without the flag silently skipped.
  for (const platform of ["win32-x64", "darwin-arm64", "darwin-x64"]) {
    const missing = runnerSeaPlan({ expectRunnerSea: true, hasSeaDir: false, platform });
    assert.equal(missing.action, "fail", platform);
    assert.match(missing.message, /services\/runner\/dist\/sea/);
    assert.match(missing.message, /runner:binary/);
    const optional = runnerSeaPlan({ expectRunnerSea: false, hasSeaDir: false, platform });
    assert.equal(optional.action, "skip", platform);
    assert.match(optional.message, /Linux Runner SEA assets not present/);
    assert.doesNotMatch(optional.message, /skipped by design/);
  }
});

test("runnerSeaRequiredFiles requires both architectures' binary and metadata", async () => {
  const { RUNNER_SEA_ARCHITECTURES, runnerSeaRequiredFiles } = await loadRunnerSea();
  assert.deepEqual(RUNNER_SEA_ARCHITECTURES, ["linux-x64", "linux-arm64"]);
  const files = runnerSeaRequiredFiles("/payload");
  assert.deepEqual(
    files.map((file: string) => file.replaceAll("\\", "/")),
    [
      "/payload/backend/node_modules/@sciencediscovery/runner/dist/sea/linux-x64/sciencediscovery-runner",
      "/payload/backend/node_modules/@sciencediscovery/runner/dist/sea/linux-x64/sciencediscovery-runner.json",
      "/payload/backend/node_modules/@sciencediscovery/runner/dist/sea/linux-arm64/sciencediscovery-runner",
      "/payload/backend/node_modules/@sciencediscovery/runner/dist/sea/linux-arm64/sciencediscovery-runner.json",
    ],
    "loadRunnerExecutable reads the .json metadata before the binary; both must be required",
  );
});

test("assemble-backend stages and requires the Runner SEA for every desktop payload", () => {
  const assemble = read("scripts/assemble-backend.mjs");
  assert.match(assemble, /import \{ runnerSeaPlan, runnerSeaRequiredFiles \} from "\.\/lib\/runner-sea\.mjs";/);
  // The darwin skip and the win32-only manifest gate are gone.
  assert.doesNotMatch(assemble, /skipped by design/);
  assert.doesNotMatch(assemble, /never ships the Linux remote-Runner/);
  assert.doesNotMatch(assemble, /dialect\.family === "win32" && \(expectRunnerSea/);
  // The copy path is driven by the shared decision, and the required-files
  // manifest is family-independent.
  assert.match(assemble, /runnerSeaPlan\(\{ expectRunnerSea, hasSeaDir: existsSync\(runnerSeaDir\)/);
  assert.match(
    assemble,
    /if \(expectRunnerSea \|\| existsSync\(runnerSeaDir\)\) \{\n\s+requiredFiles\.push\(\.\.\.runnerSeaRequiredFiles\(out\)\);/,
  );
});

test("build-mac scripts gate the Linux Runner SEA before and inside the payload", () => {
  const build = read("scripts/build-mac.sh");
  // Step 0 preflight: SEA cannot be built on macOS, so fail before the
  // multi-hour assemble when the Linux-built artifacts are missing.
  assert.match(build, /for arch_dir in linux-x64 linux-arm64; do/);
  assert.match(build, /services\/runner\/dist\/sea\/\$arch_dir\/\$sea_file/);
  // Step 2 passes the installer gate for the darwin payload.
  assert.match(build, /node scripts\/assemble-backend\.mjs --platform darwin-arm64 --expect-runner-sea/);
  // Step 3 spot-checks the payload layout runner-executable.ts resolves.
  assert.match(build, /\$OUT_DIR\/backend\/node_modules\/@sciencediscovery\/runner\/dist\/sea\/\$arch_dir\/sciencediscovery-runner/);
  assert.match(build, /\$SEA_BIN\.json/);

  const fromScratch = read("scripts/build-mac-from-scratch.sh");
  assert.match(fromScratch, /if \[ -z "\$\{FROM_SCRATCH_SKIP_BUILD:-\}" \]; then[\s\S]*?services\/runner\/dist\/sea\/\$arch_dir\/\$sea_file/);
});

test("CI macos-desktop waits for the Linux binary job and downloads the Runner SEA", () => {
  const ci = readRepo(".github/workflows/ci.yml");
  const start = ci.indexOf("\n  macos-desktop:\n");
  assert.notEqual(start, -1, "macos-desktop job not found");
  const next = ci.indexOf("\n  merge-gate:\n", start);
  const job = ci.slice(start, next === -1 ? undefined : next);
  assert.match(job, /needs: \[policy, l1, binary\]/);
  assert.match(job, /actions\/checkout@v4[\s\S]*actions\/download-artifact@v4/);
  assert.match(job, /actions\/download-artifact@v4[\s\S]*pattern: runner-sea-\*/);
  assert.match(job, /path: services\/runner\/dist\/sea/);
  // download-artifact lands the ELF binaries as 0644; build-mac.sh step 3e
  // requires -x, so the job must restore the executable bit.
  assert.match(job, /chmod \+x[\s\S]*linux-x64\/sciencediscovery-runner[\s\S]*linux-arm64\/sciencediscovery-runner/);
  assert.match(job, /merge-multiple: true/);
  // The producer stages both architectures under the shared artifact prefix.
  assert.match(ci, /name: runner-sea-\$\{\{ matrix\.sea_dir \}\}/);
});
