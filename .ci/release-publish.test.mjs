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

test("the GitHub draft stays tag-anchored, and only a signed dispatch at the tag adds the update feed", () => {
  // Publishing is anchored on a version tag: either the tag push itself, or a
  // Release dispatch AT that tag that ticked sign-macos (the signed build that
  // may serve as the macOS update feed). A dispatch on a branch never
  // publishes a draft: no tag names the version it would create. A tag push
  // cannot tick sign-macos, so it publishes only the `-unsigned.dmg` and the
  // uninstaller — never an ad-hoc latest-mac.yml Squirrel.Mac cannot install.
  const job = jobBlock(release, "publish");
  assert.match(
    job,
    /^    if: \$\{\{ \(github\.event_name == 'push' && github\.ref_type == 'tag'\) \|\| \(github\.event_name == 'workflow_dispatch' && github\.ref_type == 'tag' && needs\.version\.outputs\.sign_macos == 'true'\) \}\}$/m,
  );
  assert.match(job, /^      SIGN_MACOS: \$\{\{ needs\.version\.outputs\.sign_macos \}\}$/m);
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

// --- the macOS release assets in the GitHub release --------------------------
//
// A tag push carries no inputs, so its gate builds macOS ad-hoc. Squirrel.Mac
// only installs an update signed like the running app, so an ad-hoc
// latest-mac.yml would offer every installed mac client an upgrade it cannot
// install. What a tag push publishes is therefore the first-install DMG under
// its honest `-unsigned` name plus the supported uninstaller; the update feed
// (zip, zip.blockmap, latest-mac.yml) is staged only when a Release dispatch
// at the tag ticked sign-macos. Either way the publish fails closed: a
// missing or mismatched macOS artifact fails the whole publish, so Linux and
// macOS publish succeed or fail together. These tests run the publish job's
// own verify and publish scripts against the artifact shape the release gate
// uploads, so the rules are exercised rather than grepped.

function publishStep(name) {
  const job = jobBlock(release, "publish");
  const marker = `\n      - name: ${name}`;
  const at = job.indexOf(marker);
  assert.notEqual(at, -1, `the publish job must keep its "${name}" step`);
  const rest = job.slice(at + marker.length);
  const next = rest.search(/\n      - name: /);
  return next === -1 ? rest : rest.slice(0, next);
}

function macVerifyScript() {
  return blockScalar(publishStep("Verify the macOS release assets"), "run");
}

function writeMacArtifacts(root, {
  version = "0.4.3",
  group = "package-macos-arm64-abc1234",
  omit = [],
  omitUninstaller = false,
  extraUninstallerGroup = null,
  ymlVersion,
  ymlZip,
  legacyBlockmap = false,
  extraGroup = null,
} = {}) {
  const dir = join(root, "mac-artifacts", group);
  mkdirSync(dir, { recursive: true });
  const dmg = `ScienceDiscovery-${version}-mac-arm64.dmg`;
  const zip = `ScienceDiscovery-${version}-mac-arm64.zip`;
  const files = {
    [dmg]: "dmg bytes\n",
    [zip]: "zip bytes\n",
    [`${zip}.blockmap`]: "blockmap bytes\n",
    "latest-mac.yml": [
      `version: ${ymlVersion ?? version}`,
      "files:",
      `  - url: ${ymlZip ?? zip}`,
      "    sha512: AAAA",
      "    size: 10",
      `path: ${zip}`,
      "sha512: AAAA",
      "releaseDate: 2026-12-16T00:00:00.000Z",
      "",
    ].join("\n"),
  };
  if (legacyBlockmap) files[zip.replace(/\.zip$/, "") + ".blockmap"] = "legacy\n";
  for (const [name, body] of Object.entries(files)) {
    if (omit.includes(name)) continue;
    writeFileSync(join(dir, name), body, "utf8");
  }
  if (extraGroup) mkdirSync(join(root, "mac-artifacts", extraGroup), { recursive: true });
  if (!omitUninstaller) {
    const uninstaller = join(root, "mac-uninstaller", "package-macos-uninstaller-abc1234");
    mkdirSync(uninstaller, { recursive: true });
    if (!omit.includes("uninstall-mac.command")) {
      writeFileSync(join(uninstaller, "uninstall-mac.command"), "#!/bin/bash\n", "utf8");
    }
  }
  if (extraUninstallerGroup) {
    mkdirSync(join(root, "mac-uninstaller", extraUninstallerGroup), { recursive: true });
  }
}

function runMacVerify({ version = "0.4.3", artifactVersion, signed = false, ...opts } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sd-release-mac-"));
  try {
    writeMacArtifacts(dir, { version: artifactVersion ?? version, ...opts });
    const run = spawnSync("bash", ["-c", macVerifyScript()], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, VERSION: version, SIGN_MACOS: signed ? "true" : "false" },
    });
    const names = existsSync(join(dir, "release")) ? readdirSync(join(dir, "release")).sort() : [];
    const sumsFile = join(dir, "release", "SHA256SUMS");
    const sums = existsSync(sumsFile) ? readFileSync(sumsFile, "utf8") : "";
    return { status: run.status, output: `${run.stdout}${run.stderr}`, names, sums };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run the Publish step against a staged release/ directory, with a `gh`
 *  stub that records the arguments it was called with. */
function runPublish({ signed = false, version = "0.4.3" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sd-release-publish-"));
  try {
    const releaseDir = join(dir, "release");
    const bin = join(dir, "bin");
    mkdirSync(releaseDir, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const staged = [
      `ScienceDiscovery-${version}-hyperbot-linux-x86_64`,
      `ScienceDiscovery-${version}-hyperbot-linux-aarch64`,
      "SHA256SUMS",
      "uninstall-mac.command",
    ];
    if (signed) {
      staged.push(
        `ScienceDiscovery-${version}-mac-arm64.dmg`,
        `ScienceDiscovery-${version}-mac-arm64.zip`,
        `ScienceDiscovery-${version}-mac-arm64.zip.blockmap`,
        "latest-mac.yml",
      );
    } else {
      staged.push(`ScienceDiscovery-${version}-mac-arm64-unsigned.dmg`);
    }
    for (const name of staged) writeFileSync(join(releaseDir, name), `${name}\n`, "utf8");
    writeFileSync(join(dir, "release-notes.md"), "notes\n", "utf8");
    const log = join(dir, "gh.log");
    writeFileSync(log, "", "utf8");
    writeFileSync(join(bin, "gh"), [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${log}'`,
      // No release exists yet for this tag: the create path is taken.
      "if [ \"$1 $2\" = \"release view\" ]; then exit 1; fi",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    const summary = join(dir, "summary.md");
    writeFileSync(summary, "", "utf8");
    const run = spawnSync("bash", ["-c", blockScalar(publishStep("Publish"), "run")], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        TAG: `v${version}`,
        VERSION: version,
        PRERELEASE: "false",
        SIGN_MACOS: signed ? "true" : "false",
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    const verb = calls.find((line) => /^release (create|upload)/.test(line)) ?? "";
    const tokens = verb.split(/\s+/);
    return { status: run.status, output: `${run.stdout}${run.stderr}`, verb, tokens };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the publish job downloads the macOS installer and the uninstaller, and publishes the right set per mode", () => {
  const job = jobBlock(release, "publish");
  assert.match(job, /pattern: package-macos-arm64-\*/,
    "the macOS installer artifact is package-macos-arm64-<sha> (ci.yml Upload the macOS installer)");
  assert.match(job, /pattern: package-macos-uninstaller-\*/,
    "the uninstaller rides in package-macos-uninstaller-<sha> (ci.yml Upload the macOS uninstaller)");

  const unsigned = runPublish();
  assert.equal(unsigned.status, 0, unsigned.output);
  assert.match(unsigned.verb, /^release create v0\.4\.3 --draft /);
  for (const wanted of [
    "release/ScienceDiscovery-0.4.3-hyperbot-linux-x86_64",
    "release/SHA256SUMS",
    "release/ScienceDiscovery-0.4.3-mac-arm64-unsigned.dmg",
    "release/uninstall-mac.command",
  ]) {
    assert.ok(unsigned.tokens.includes(wanted), `an unsigned release publishes ${wanted}:\n${unsigned.verb}`);
  }
  for (const unwanted of [
    "release/ScienceDiscovery-0.4.3-mac-arm64.dmg",
    "release/ScienceDiscovery-0.4.3-mac-arm64.zip",
    "release/ScienceDiscovery-0.4.3-mac-arm64.zip.blockmap",
    "release/latest-mac.yml",
  ]) {
    assert.ok(!unsigned.tokens.includes(unwanted),
      `a tag-push release must not publish ${unwanted} — Squirrel.Mac cannot install an ad-hoc update:\n${unsigned.verb}`);
  }

  const signed = runPublish({ signed: true });
  assert.equal(signed.status, 0, signed.output);
  for (const wanted of [
    "release/ScienceDiscovery-0.4.3-mac-arm64.dmg",
    "release/ScienceDiscovery-0.4.3-mac-arm64.zip",
    "release/ScienceDiscovery-0.4.3-mac-arm64.zip.blockmap",
    "release/latest-mac.yml",
    "release/uninstall-mac.command",
    "release/SHA256SUMS",
  ]) {
    assert.ok(signed.tokens.includes(wanted), `a signed release publishes ${wanted}:\n${signed.verb}`);
  }
  assert.ok(!signed.tokens.includes("release/ScienceDiscovery-0.4.3-mac-arm64-unsigned.dmg"),
    `a signed release does not also publish the unsigned DMG:\n${signed.verb}`);
  assert.ok(job.includes("sha256sum --check SHA256SUMS"),
    "the Linux assembly and checksum proof stays in the same job");
});

test("an unsigned release stages the -unsigned DMG and the uninstaller, never the update feed", () => {
  const run = runMacVerify();
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.names, [
    "SHA256SUMS",
    "ScienceDiscovery-0.4.3-mac-arm64-unsigned.dmg",
    "uninstall-mac.command",
  ]);
  const sums = run.sums.trim().split("\n");
  assert.equal(sums.length, 2, sums.join("\n"));
  assert.ok(sums.every((line) => /^[0-9a-f]{64}  (ScienceDiscovery-|uninstall-mac\.command)/.test(line)), sums.join("\n"));
  assert.match(run.output, /macOS release assets: ScienceDiscovery-0\.4\.3-mac-arm64-unsigned\.dmg/);
});

test("a signed release stages the DMG, the update feed and the uninstaller", () => {
  const run = runMacVerify({ signed: true });
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.names, [
    "SHA256SUMS",
    "ScienceDiscovery-0.4.3-mac-arm64.dmg",
    "ScienceDiscovery-0.4.3-mac-arm64.zip",
    "ScienceDiscovery-0.4.3-mac-arm64.zip.blockmap",
    "latest-mac.yml",
    "uninstall-mac.command",
  ]);
  const sums = run.sums.trim().split("\n");
  assert.equal(sums.length, 5, sums.join("\n"));
  assert.ok(sums.every((line) => /^[0-9a-f]{64}  (ScienceDiscovery-|latest-mac\.yml|uninstall-mac\.command)/.test(line)), sums.join("\n"));
  assert.match(run.output, /macOS update feed: ScienceDiscovery-0\.4\.3-mac-arm64\.dmg, .*uninstall-mac\.command/);
});

test("an unsigned release ignores the artifact's feed files", () => {
  // The ad-hoc build still writes zip/latest-mac.yml/blockmap next to the
  // DMG (its own 5f gate checks them), but none of it is published — so a
  // stale name or version there cannot block or leak into a tag-push release.
  const run = runMacVerify({ ymlVersion: "0.4.2", legacyBlockmap: true });
  assert.equal(run.status, 0, run.output);
  assert.deepEqual(run.names, [
    "SHA256SUMS",
    "ScienceDiscovery-0.4.3-mac-arm64-unsigned.dmg",
    "uninstall-mac.command",
  ]);
});

test("a signed release missing any macOS update asset fails the publish", () => {
  for (const missing of [
    "ScienceDiscovery-0.4.3-mac-arm64.dmg",
    "ScienceDiscovery-0.4.3-mac-arm64.zip",
    "ScienceDiscovery-0.4.3-mac-arm64.zip.blockmap",
    "latest-mac.yml",
    "uninstall-mac.command",
  ]) {
    const run = runMacVerify({ signed: true, omit: [missing] });
    assert.notEqual(run.status, 0, `${missing} must fail the verify step:\n${run.output}`);
    assert.match(run.output, new RegExp(`missing macOS release asset:.*${missing.replace(/\./g, "\\.")}`));
    assert.deepEqual(run.names, [], `${missing}: nothing is staged before the set is complete`);
  }
});

test("an unsigned release missing the DMG or the uninstaller fails the publish", () => {
  for (const missing of ["ScienceDiscovery-0.4.3-mac-arm64.dmg", "uninstall-mac.command"]) {
    const run = runMacVerify({ omit: [missing] });
    assert.notEqual(run.status, 0, `${missing} must fail the verify step:\n${run.output}`);
    assert.match(run.output, new RegExp(`missing macOS release asset:.*${missing.replace(/\./g, "\\.")}`));
    assert.deepEqual(run.names, [], `${missing}: nothing is staged before the set is complete`);
  }
});

test("missing or duplicated macOS artifacts fail instead of guessing", () => {
  const none = runMacVerify({ group: "not-macos", omit: [] });
  assert.notEqual(none.status, 0);
  assert.match(none.output, /expected one macOS installer artifact/);

  const two = runMacVerify({ extraGroup: "package-macos-arm64-def5678" });
  assert.notEqual(two.status, 0);
  assert.match(two.output, /expected one macOS installer artifact/);

  const noUninstaller = runMacVerify({ omitUninstaller: true });
  assert.notEqual(noUninstaller.status, 0);
  assert.match(noUninstaller.output, /expected one macOS uninstaller artifact/);
  assert.deepEqual(noUninstaller.names, []);

  const twoUninstallers = runMacVerify({ extraUninstallerGroup: "package-macos-uninstaller-def5678" });
  assert.notEqual(twoUninstallers.status, 0);
  assert.match(twoUninstallers.output, /expected one macOS uninstaller artifact/);
  assert.deepEqual(twoUninstallers.names, []);
});

test("a latest-mac.yml from another version is refused", () => {
  const run = runMacVerify({ signed: true, ymlVersion: "0.4.2" });
  assert.notEqual(run.status, 0);
  assert.match(run.output, /latest-mac\.yml version '0\.4\.2' != this release's 0\.4\.3/);
  assert.deepEqual(run.names, []);
});

test("a latest-mac.yml that does not list this release's zip is refused", () => {
  const run = runMacVerify({ signed: true, ymlZip: "ScienceDiscovery-0.4.3-mac-arm64-old.zip" });
  assert.notEqual(run.status, 0);
  assert.match(run.output, /latest-mac\.yml does not list this release's zip/);
  assert.deepEqual(run.names, []);
});

test("a legacy 25.x blockmap beside the 26.x one is refused in a signed release", () => {
  // electron-updater requests `${zipUrl.pathname}.blockmap`; the 25.x name
  // (`…-mac-arm64.blockmap`) can never be fetched, and its presence means a
  // stale file from an older build sits beside this release's zip.
  const run = runMacVerify({ signed: true, legacyBlockmap: true });
  assert.notEqual(run.status, 0);
  assert.match(run.output, /legacy-named blockmap/);
  assert.deepEqual(run.names, []);
});

test("a macOS asset set stamped with another version is refused by the file names", () => {
  const run = runMacVerify({ version: "0.4.4", artifactVersion: "0.4.3" });
  assert.notEqual(run.status, 0, "the version this tag claims is 0.4.4, the artifact says 0.4.3");
  assert.match(run.output, /missing macOS release asset: ScienceDiscovery-0\.4\.4-mac-arm64\.dmg/);
  assert.deepEqual(run.names, []);
});
