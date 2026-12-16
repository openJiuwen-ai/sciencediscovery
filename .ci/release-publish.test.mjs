// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
//
// Release can mirror a version to GitCode and sign its macOS DMG.
//
// What is worth protecting here is not visible from a green gate run:
//   1. a dispatch starts with both switches off unless it ticks them; a version
//      tag push turns push-to-gitcode on by itself, but never starts signing;
//   2. the upload can only ever write a VERSIONED release. The tag it passes is
//      the resolved version, never a date, so the `daily` table a Nightly
//      maintains cannot be touched from this workflow.
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTest } from "../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const publishGitcode = readFileSync(new URL("../.github/workflows/publish-gitcode.yml", import.meta.url), "utf8");

/** The text of one job in a workflow, by job id. */
function jobBlock(workflow, name) {
  const jobs = workflow.slice(workflow.indexOf("\njobs:\n"));
  const block = jobs.split(/\n(?=  [\w-]+:\n)/).slice(1).find((candidate) => candidate.startsWith(`  ${name}:\n`));
  assert.ok(block, `${name} is missing from release.yml`);
  return block;
}

/** The contents of the first `key: |` scalar in a block, dedented. */
function blockScalar(block, key) {
  const lines = block.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^\\s+${key}: \\|\\s*$`).test(line));
  assert.notEqual(start, -1, `${key} literal block is missing`);
  const base = lines[start].search(/\S/);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    if (line.search(/\S/) <= base) break;
    body.push(line.slice(base + 2));
  }
  return `${body.join("\n")}\n`;
}

/** Run the decide step's script the way the runner does, with $GITHUB_OUTPUT. */
function runDecide(inputs = {}, event = "workflow_dispatch", refType = "") {
  const job = jobBlock(release, "version");
  const steps = job.split("\n      - id: ");
  const decide = steps.find((step) => step.startsWith("decide\n"));
  assert.ok(decide, "the version job must carry the decide step");
  const script = blockScalar(decide, "run");
  const dir = mkdtempSync(join(tmpdir(), "sd-release-decide-"));
  try {
    const output = join(dir, "output");
    writeFileSync(output, "", "utf8");
    const env = {
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      GITHUB_EVENT_NAME: event,
      GITHUB_REF_TYPE: refType,
      ...Object.fromEntries(Object.entries(inputs).map(([key, value]) => [`INPUT_${key}`, value])),
    };
    const run = spawnSync("bash", ["-c", script], { env, encoding: "utf8" });
    return { status: run.status, stdout: `${run.stdout}${run.stderr}`, outputs: readFileSync(output, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the two release switches are declared as booleans that start off", () => {
  const on = release.slice(release.indexOf("\n  workflow_dispatch:"), release.indexOf("\npermissions:"));
  for (const name of ["push-to-gitcode", "sign-macos"]) {
    const block = on.split(`\n      ${name}:\n`)[1];
    assert.ok(block, `${name} must be a dispatch input`);
    assert.match(block, /^\s+type: boolean$/m, `${name} must be a boolean`);
    assert.match(block, /^\s+default: false$/m, `${name} must default to false`);
  }
});

test("a dispatch that asks for nothing signs and publishes nothing", () => {
  const run = runDecide();
  assert.equal(run.status, 0, run.stdout);
  assert.match(run.outputs, /^publish=false$/m);
  assert.match(run.outputs, /^sign_macos=false$/m);
  assert.match(run.stdout, /event workflow_dispatch: push-to-gitcode=false sign-macos=false/);
});

test("a version tag push enables push-to-gitcode but not signing", () => {
  // A version tag is a release request: it mirrors and archives the version
  // without an input, while notarization still waits for a dispatch to ask.
  const run = runDecide({}, "push", "tag");
  assert.equal(run.status, 0, run.stdout);
  assert.match(run.outputs, /^publish=true$/m);
  assert.match(run.outputs, /^sign_macos=false$/m);
  assert.match(run.stdout, /event push: push-to-gitcode=true sign-macos=false/);
});

test("a non-tag push does not turn push-to-gitcode on", () => {
  const run = runDecide({}, "push", "branch");
  assert.equal(run.status, 0, run.stdout);
  assert.match(run.outputs, /^publish=false$/m);
  assert.match(run.outputs, /^sign_macos=false$/m);
});

test("each switch turns on independently", () => {
  const publishOnly = runDecide({ PUBLISH: "true" });
  assert.equal(publishOnly.status, 0, publishOnly.stdout);
  assert.match(publishOnly.outputs, /^publish=true$/m);
  assert.match(publishOnly.outputs, /^sign_macos=false$/m);

  const signOnly = runDecide({ SIGN: "true" });
  assert.equal(signOnly.status, 0, signOnly.stdout);
  assert.match(signOnly.outputs, /^publish=false$/m);
  assert.match(signOnly.outputs, /^sign_macos=true$/m);

  const both = runDecide({ PUBLISH: "true", SIGN: "true" });
  assert.equal(both.status, 0, both.stdout);
  assert.match(both.outputs, /^publish=true$/m);
  assert.match(both.outputs, /^sign_macos=true$/m);
});

test("a non-boolean input fails instead of being coerced", () => {
  // The runner would not send this, but a future caller editing the workflow
  // could: coercing "yes" would publish under a version nothing asked for.
  const run = runDecide({ PUBLISH: "yes" });
  assert.notEqual(run.status, 0);
  assert.match(run.stdout, /expected a boolean input, got 'yes'/);
});

test("the gate only signs when the dispatch asked", () => {
  const gate = jobBlock(release, "gate");
  assert.match(gate, /^      macos-signed: \$\{\{ needs\.version\.outputs\.sign_macos == 'true' \}\}$/m);
});

test("the GitCode upload runs only after both gates and only when asked", () => {
  const job = jobBlock(release, "publish-gitcode");
  assert.match(job, /^    needs: \[version, gate, st-external\]$/m);
  assert.match(
    job,
    /^    if: \$\{\{ needs\.version\.outputs\.publish == 'true' && needs\.gate\.result == 'success' && needs\.st-external\.result == 'success' \}\}$/m,
  );
  assert.match(job, /^    uses: \.\/\.github\/workflows\/publish-gitcode\.yml$/m);
  assert.match(job, /^      GITCODE_TOKEN: \$\{\{ secrets\.GITCODE_TOKEN \}\}$/m);
});

test("the upload names the version, never a date", () => {
  const job = jobBlock(release, "publish-gitcode");
  // Both the tag and the version the uploader verifies against are the resolved
  // version. A date here would land assets on the `daily` table.
  assert.match(job, /^      gitcode-tag: \$\{\{ needs\.version\.outputs\.version \}\}$/m);
  assert.match(job, /^      gitcode-version: \$\{\{ needs\.version\.outputs\.version \}\}$/m);
  assert.match(job, /^      require-unified-version: true$/m);
  // GitCode has its own commit history, so the GitHub sha is not a commit
  // there and GitCode rejects it when the release is created. Point at the
  // GitCode branch the mirror lives on instead.
  assert.match(job, /^      gitcode-target: main$/m);
  // A build that skipped notarization says so in the file name.
  assert.match(job, /^      macos-dmg-unsigned: \$\{\{ needs\.version\.outputs\.sign_macos != 'true' \}\}$/m);
  // No build-label: the uploader derives the label from the version for a
  // non-daily tag, and passing a date would be exactly the confusion this test
  // exists to prevent.
  assert.doesNotMatch(job, /build-label/);
  // The release profile packages Hyperbot; the uploader rejects a Linux binary
  // whose name does not carry the suffix this input selects.
  assert.match(job, /^      package-backend: hyperbot$/m);
  assert.match(release, /"ScienceDiscovery-\$\{VERSION\}-hyperbot-linux-"\*/);
});

test("the GitHub draft stays a tag-push affordance", () => {
  // Publishing a draft from a manual validation run would put a version on the
  // releases page that no tag names. Keep that decision where it was.
  const job = jobBlock(release, "publish");
  assert.match(job, /^    if: \$\{\{ github\.event_name == 'push' && github\.ref_type == 'tag' \}\}$/m);
});

test("the shared uploader keeps the daily table and a versioned release apart", () => {
  // The versioned branch refuses a non-daily tag without one version, names the
  // release after the version, and never builds the daily table.
  assert.match(publishGitcode, /release_name="Daily Builds"/);
  assert.match(publishGitcode, /release_name="v\$\{BUILT_VERSION\} Release Note"/);
  assert.match(publishGitcode, /only daily is published without it/);
  assert.match(publishGitcode, /if \[ "\$GC_TAG" = "daily" \]; then[\s\S]*?daily body updated/);
  // Versioned assets are labelled with the version, not with a build date.
  assert.match(publishGitcode, /BUILD_LABEL="\$\{BUILT_VERSION\}"/);
});

// --- the release artifact set, run through the real uploader ----------------
//
// The wiring tests above prove release.yml passes the right inputs. These run
// publish-gitcode.yml's own assembly step against the artifact shape a release
// gate produces, so the naming and the version proof are exercised, not
// assumed. The step stops at its own token check, before any network call.

const uploadJob = jobBlock(publishGitcode, "publish-gitcode");

function assembleScript() {
  const step = uploadJob.split("\n      - name: Assemble and upload")[1];
  assert.ok(step, "publish-gitcode.yml must keep its Assemble and upload step");
  return blockScalar(step, "run");
}

/** A release gate's artifacts: two Linux binaries, one installer each for
 *  Windows and macOS, every one of them named and stamped 0.4.3. */
function writeReleaseArtifacts(root) {
  const groups = {
    "binary-release-x86_64": ["ScienceDiscovery-0.4.3-hyperbot-linux-x86_64"],
    "binary-release-aarch64": ["ScienceDiscovery-0.4.3-hyperbot-linux-aarch64"],
    "windows-desktop-installer": ["ScienceDiscovery-0.4.3-win-x64-setup.exe"],
    "package-macos-arm64-abc1234": ["ScienceDiscovery-0.4.3-mac-arm64.dmg"],
  };
  for (const [group, files] of Object.entries(groups)) {
    const dir = join(root, "artifacts", group);
    mkdirSync(dir, { recursive: true });
    const sums = [];
    for (const file of files) {
      writeFileSync(join(dir, file), `bytes of ${file}\n`, "utf8");
      const digest = execFileSync("sha256sum", [file], { cwd: dir, encoding: "utf8" }).split(/\s+/)[0];
      sums.push(`${digest}  ${file}`);
    }
    writeFileSync(join(dir, "SHA256SUMS"), `${sums.join("\n")}\n`, "utf8");
    if (group.startsWith("binary-release")) {
      writeFileSync(join(dir, "VERSION"), "sciencediscovery=0.4.3\n", "utf8");
    }
  }
}

function runUploader({ tag = "0.4.3", version = "0.4.3", unified = "true", unsigned = "false", mutate } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sd-release-upload-"));
  try {
    writeReleaseArtifacts(dir);
    mutate?.(dir);
    const run = spawnSync("bash", ["-c", assembleScript()], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GC_REPO: "openJiuwen/sciencediscovery",
        GC_TAG: tag,
        GC_VERSION: version,
        GC_BACKEND: "hyperbot",
        GC_UNIFIED_VERSION: unified,
        GC_LABEL: "",
        GC_MACOS_UNSIGNED: unsigned,
        GC_TARGET: "main",
        // Deliberately unset: the step stops here, after naming, before upload.
        GITCODE_TOKEN: "",
      },
    });
    const names = existsSync(join(dir, "upload")) ? readdirSync(join(dir, "upload")).sort() : [];
    return { status: run.status, output: `${run.stdout}${run.stderr}`, names };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a release's artifacts are named after its version and pass the version proof", () => {
  const run = runUploader();
  assert.match(run.output, /verified 4 checksum file\(s\)/);
  assert.match(run.output, /publishing 0\.4\.3 as 0\.4\.3 to openJiuwen\/sciencediscovery@0\.4\.3/);
  // The upload stops on the missing token, i.e. after every local check passed.
  assert.notEqual(run.status, 0);
  assert.match(run.output, /GITCODE_TOKEN is not configured/);
  assert.deepEqual(run.names, [
    "ScienceDiscovery-0.4.3-linux-aarch64",
    "ScienceDiscovery-0.4.3-linux-aarch64.sha256",
    "ScienceDiscovery-0.4.3-linux-x86_64",
    "ScienceDiscovery-0.4.3-linux-x86_64.sha256",
    "ScienceDiscovery-0.4.3-mac-arm64.dmg",
    "ScienceDiscovery-0.4.3-mac-arm64.dmg.sha256",
    "ScienceDiscovery-0.4.3-win-x64-setup.exe",
    "ScienceDiscovery-0.4.3-win-x64-setup.exe.sha256",
  ]);
});

test("an unsigned DMG says so in its published name", () => {
  const run = runUploader({ unsigned: "true" });
  assert.match(run.output, /the macOS DMG is unsigned; publishing it as ScienceDiscovery-0\.4\.3-mac-arm64-unsigned\.dmg/);
  assert.ok(run.names.includes("ScienceDiscovery-0.4.3-mac-arm64-unsigned.dmg"));
  assert.ok(!run.names.includes("ScienceDiscovery-0.4.3-mac-arm64.dmg"));
});

test("a version the artifacts disagree with is refused before anything is renamed", () => {
  const mismatch = runUploader({ version: "0.4.4" });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.output, /gitcode-version is 0\.4\.4 but the gate built 0\.4\.3/);
  assert.deepEqual(mismatch.names, []);

  // A mixed set — one artifact stamped from something else — is refused too.
  const mixed = runUploader({
    mutate: (dir) => {
      const stray = join(dir, "artifacts", "windows-desktop-installer", "ScienceDiscovery-0.4.2-win-x64-setup.exe");
      writeFileSync(stray, "older bytes\n", "utf8");
    },
  });
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.output, /the packaged artefacts disagree on the version/);
});
