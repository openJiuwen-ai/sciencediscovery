// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { TestContext } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createTest } from "../../test/support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:macos", "arch:amd64", "arch:arm64", "model:none"],
});
const execute = promisify(execFile);

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "owned-signed-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scripts = join(root, "application", "scripts");
  const binaries = join(root, "bin");
  const trace = join(root, "trace.txt");
  const stage = join(root, "application", "release");
  await Promise.all([mkdir(scripts, { recursive: true }), mkdir(binaries)]);
  const wrapper = join(scripts, "build-mac-signed-from-scratch.sh");
  await copyFile(new URL("../scripts/build-mac-signed-from-scratch.sh", import.meta.url), wrapper);
  await Promise.all([
    writeFile(join(scripts, "build-mac-from-scratch.sh"), `printf 'provision skip=%s\n' "$FROM_SCRATCH_SKIP_BUILD" >> "$OWNED_TRACE"
exit "$OWNED_PROVISION_CODE"
`),
    writeFile(join(scripts, "build-mac.sh"), `printf 'pack sign=%s cwd=%s\n' "$SD_MAC_SIGN" "$(basename "$PWD")" >> "$OWNED_TRACE"
if [ "$OWNED_PACK_CODE" -ne 0 ]; then exit "$OWNED_PACK_CODE"; fi
if [ "$OWNED_EMIT_DMG" -eq 1 ]; then mkdir -p release; printf 'owned boundary fixture\n' > release/owned-mac-arm64.dmg; fi
`),
    writeFile(join(binaries, "xcrun"), `#!/usr/bin/env bash
printf 'notary %s\n' "$*" >> "$OWNED_TRACE"
exit "$OWNED_NOTARY_CODE"
`, { mode: 0o700 }),
  ]);
  const p12 = join(root, "identity.p12");
  const p8 = join(root, "notary.p8");
  await Promise.all([writeFile(p12, "owned fixture identity"), writeFile(p8, "owned fixture key")]);
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:SD_MAC_|SD_NOTARY_|BASH_ENV$)/u.test(name)));
  const local = { SD_MAC_IDENTITY: "Owned release identity" };
  const portable = { ...local, SD_MAC_P12: p12, SD_MAC_P8: p8, SD_MAC_P12_PASS: "owned-fixture-only",
    SD_MAC_KEY_ID: "OWNEDKEY", SD_MAC_ISSUER_ID: "owned-issuer" };
  const run = async (overrides: Record<string, string> = {}) => {
    const options = { cwd: root, timeout: 10_000, env: { ...inherited, PATH: `${binaries}:${inherited.PATH}`,
      OWNED_TRACE: trace, OWNED_PROVISION_CODE: "0", OWNED_PACK_CODE: "0", OWNED_NOTARY_CODE: "0", OWNED_EMIT_DMG: "1", ...overrides } };
    try {
      const { stdout, stderr } = await execute("bash", [wrapper], options);
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
      if (typeof failure.code !== "number") throw error;
      return { code: failure.code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  };
  const calls = async () => {
    try { return (await readFile(trace, "utf8")).trim().split("\n"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  };
  return { run, calls, local, portable, stage, root };
}

test("the macOS signed-build entry refuses an absent identity before any notary probe or provisioning call", async t => {
  const f = await setup(t);
  const result = await f.run();
  assert.equal(result.code, 1);
  assert.match(result.stderr, /SD_MAC_IDENTITY is required/u);
  assert.deepEqual(await f.calls(), []);
});

test("partial portable signing material reports the missing variables before inspecting or provisioning files", async t => {
  const f = await setup(t);
  const result = await f.run({ ...f.local, SD_MAC_P8: f.portable.SD_MAC_P8 });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /p12\/p8 mode started.*incomplete/u);
  assert.match(result.stderr, /SD_MAC_P12_PASS.*SD_MAC_KEY_ID.*SD_MAC_ISSUER_ID/u);
  assert.deepEqual(await f.calls(), []);
});

test("the portable signing preflight rejects a directory substituted for the certificate file", async t => {
  const f = await setup(t);
  const result = await f.run({ ...f.portable, SD_MAC_P12: f.root });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /SD_MAC_P12 not a file/u);
  assert.deepEqual(await f.calls(), []);
});

test("the portable signing preflight checks the notary key file once the certificate path is valid", async t => {
  const f = await setup(t);
  const result = await f.run({ ...f.portable, SD_MAC_P8: join(f.root, "missing.p8") });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /SD_MAC_P8 not a file/u);
  assert.deepEqual(await f.calls(), []);
});

test("an unusable named login-keychain profile is probed once and prevents provisioning", async t => {
  const f = await setup(t);
  const result = await f.run({ ...f.local, SD_NOTARY_PROFILE: "owned absent profile", OWNED_NOTARY_CODE: "1" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /'owned absent profile' not usable/u);
  assert.deepEqual(await f.calls(), ["notary notarytool history --keychain-profile owned absent profile"]);
});

test("a login-keychain build reaches the signed gate in order and uses the default profile", async t => {
  const f = await setup(t);
  const result = await f.run(f.local);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(await f.calls(), ["notary notarytool history --keychain-profile sd-notary", "provision skip=1", "pack sign=1 cwd=application"]);
  assert.match(result.stdout, /SIGNED RELEASE DONE/u);
  assert.equal(await readFile(join(f.stage, "owned-mac-arm64.dmg"), "utf8"), "owned boundary fixture\n");
});

test("failed provisioning preserves its subprocess exit code and prevents the signed packaging step", async t => {
  const f = await setup(t);
  const result = await f.run({ ...f.portable, OWNED_PROVISION_CODE: "17" });
  assert.equal(result.code, 17);
  assert.deepEqual(await f.calls(), ["provision skip=1"]);
  assert.doesNotMatch(result.stdout, /SIGNED RELEASE DONE/u);
});

test("the wrapper propagates a packaging gate failure after portable preflight and suppresses the release announcement", async t => {
  const f = await setup(t);
  const result = await f.run({ ...f.portable, OWNED_PACK_CODE: "19" });
  assert.equal(result.code, 1);
  assert.deepEqual(await f.calls(), ["provision skip=1", "pack sign=1 cwd=application"]);
  assert.match(result.stderr, /build-mac\.sh failed/u);
  assert.doesNotMatch(result.stdout, /SIGNED RELEASE DONE/u);
});

test("a zero-exit packaging boundary without a DMG fails the release evidence check", async t => {
  const f = await setup(t);
  const result = await f.run({ ...f.portable, OWNED_EMIT_DMG: "0" });
  assert.equal(result.code, 1);
  assert.deepEqual(await f.calls(), ["provision skip=1", "pack sign=1 cwd=application"]);
  assert.match(result.stderr, /no DMG under application\/release/u);
  assert.doesNotMatch(result.stdout, /SIGNED RELEASE DONE/u);
});
