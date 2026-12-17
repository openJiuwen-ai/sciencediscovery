// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { createTest } from "../../test/support/tagged/compat.mjs";
import { repositoryPath } from "../../test/helpers/repository.ts";
import { patchVerifyCommand, patchVerifyFailureDetail, stagedPatchTag } from "../scripts/lib/patch-consistency.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});
const python = process.platform === "win32" ? "python" : "python3";
const tag = "owned-release";
const receiptName = ".sciencediscovery-patches.json";

type Receipt = { tag: string; patches: Record<string, string>; files: Record<string, string> };

function patch(file: string, previous: string, next: string): string {
  return `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${previous}\n+${next}\n`;
}

function addition(file: string, next: string): string {
  return `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${next}\n`;
}

function successful(result: ReturnType<typeof command>) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function command(exe: string, args: string[], cwd: string) {
  return spawnSync(exe, args, { cwd, encoding: "utf8", timeout: 20_000, windowsHide: true });
}

async function put(root: string, filename: string, contents: string) {
  const path = join(root, filename);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, contents);
}

async function setup(t: TestContext, withGit = false) {
  const root = await mkdtemp(join(tmpdir(), "sd-swarm-patch-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const layout = async (bundle: string) => {
    const script = join(bundle, "scripts", "swarm-patches.py");
    const patches = join(bundle, "jiuwen_swarm", "patches", tag);
    const target = join(bundle, "site-packages");
    await mkdir(dirname(script), { recursive: true });
    await mkdir(patches, { recursive: true });
    await mkdir(target, { recursive: true });
    await copyFile(repositoryPath("scripts/swarm-patches.py"), script);
    const run = (mode: "apply" | "verify") => command(python, [script, mode, target, tag], root);
    const gate = () => {
      const request = patchVerifyCommand({ jwPython: python, swarmPatchesPy: script, jwPayloadDir: target, tag: stagedPatchTag(target) });
      assert.ok(request, "Packager must have a staged receipt before starting verification");
      return command(request.exe, request.args, root);
    };
    return {
      bundle, target, patches, script, run, gate,
      write: (name: string, contents: string) => put(target, name, contents),
      read: async (name: string) => (await readFile(join(target, name), "utf8")).replaceAll("\r\n", "\n"),
      writePatch: (name: string, contents: string) => put(patches, name, contents),
      receipt: async () => JSON.parse(await readFile(join(target, receiptName), "utf8")) as Receipt,
    };
  };
  const f = await layout(join(root, "staged payload"));
  await f.write("swarm/result.py", 'VALUE = "base"\n');
  await f.write("swarm/user_notes.txt", "Original local notes\n");
  const git = (...args: string[]) => successful(command("git", ["-c", "core.autocrlf=false", "-c", "user.name=ST",
    "-c", "user.email=st@example.invalid", ...args], f.target));
  if (withGit) {
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    git("add", ".");
    git("commit", "-qm", "Pinned fixture");
    git("tag", tag);
  }
  const original = 'VALUE = "base"';
  const published = 'VALUE = "packaged"';
  return { root, ...f, layout, original, published };
}

test("the packaged verifier uses the staged sibling patch data when only the staged patch differs", async t => {
  const f = await setup(t);
  const filename = "0001-owned.patch";
  await f.writePatch(filename, patch("swarm/result.py", f.original, f.published));
  successful(f.run("apply"));
  const before = await f.read(receiptName);
  await f.writePatch(filename, patch("swarm/result.py", f.original, 'VALUE = "next build"'));
  const result = f.gate();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Swarm patch verification failed/);
  assert.match(patchVerifyFailureDetail({ jwPayloadDir: f.target, tag, exitCode: result.status, stderr: result.stderr }),
    /re-applies the current patch set/);
  assert.equal(await f.read("swarm/result.py"), f.published + "\n");
  assert.equal(await f.read(receiptName), before);
});

test("moving a staged bundle to a Unicode directory preserves independent verification and receipt bytes", async t => {
  const f = await setup(t);
  await f.writePatch("0001-owned.patch", patch("swarm/result.py", f.original, f.published));
  successful(f.run("apply"));
  const expected = await readFile(join(f.target, receiptName));
  const moved = join(f.root, "安装副本");
  await rename(f.bundle, moved);
  const target = join(moved, "site-packages");
  const request = patchVerifyCommand({ jwPython: python, swarmPatchesPy: join(moved, "scripts", "swarm-patches.py"),
    jwPayloadDir: target, tag: stagedPatchTag(target) });
  assert.ok(request);
  const before = (await stat(join(target, receiptName))).mtimeMs;
  successful(command(request.exe, request.args, f.root));
  assert.deepEqual(await readFile(join(target, receiptName)), expected);
  assert.equal((await stat(join(target, receiptName))).mtimeMs, before);
});

test("a missing file created by a previously applied patch is rebuilt from the pinned checkout", async t => {
  const f = await setup(t, true);
  const generated = "swarm/generated.py";
  await f.writePatch("0001-owned.patch", patch("swarm/result.py", f.original, f.published));
  await f.writePatch("0002-generated.patch", addition(generated, 'STATUS = "available"'));
  successful(f.run("apply"));
  const receipt = await f.receipt();
  await rm(join(f.target, generated));
  assert.equal(f.gate().status, 1);
  successful(f.run("apply"));
  successful(f.gate());
  assert.equal(await f.read(generated), 'STATUS = "available"\n');
  assert.deepEqual(await f.receipt(), receipt);
});

test("pinned reapplication repairs an altered patch output while preserving an unrelated local edit", async t => {
  const f = await setup(t, true);
  await f.writePatch("0001-owned.patch", patch("swarm/result.py", f.original, f.published));
  successful(f.run("apply"));
  await f.write("swarm/result.py", 'VALUE = "local patched edit"\n');
  await f.write("swarm/user_notes.txt", "Updated local notes\n");
  const result = f.run("apply");
  successful(result);
  assert.match(result.stdout, /restoring pinned state/);
  assert.match(result.stdout, /swarm\/result\.py/);
  assert.equal(await f.read("swarm/user_notes.txt"), "Updated local notes\n");
  assert.equal(await f.read("swarm/result.py"), f.published + "\n");
  successful(f.gate());
});

test("an upgraded patch series removes an obsolete generated file from the staged receipt and checkout", async t => {
  const f = await setup(t, true);
  const obsolete = "swarm/obsolete.py";
  await f.writePatch("0001-owned.patch", patch("swarm/result.py", f.original, f.published));
  await f.writePatch("0002-obsolete.patch", addition(obsolete, "OLD = True"));
  successful(f.run("apply"));
  assert.ok((await f.receipt()).files[obsolete]);
  await rm(join(f.patches, "0002-obsolete.patch"));
  const upgrade = f.run("apply");
  successful(upgrade);
  assert.match(upgrade.stdout, /obsolete\.py \(added by a patch; removed\)/);
  await assert.rejects(stat(join(f.target, obsolete)), { code: "ENOENT" });
  assert.deepEqual(Object.keys((await f.receipt()).files), ["swarm/result.py"]);
  successful(f.gate());
});

test("the release gate refuses to invoke a verifier when the staged patch receipt is missing", async t => {
  const f = await setup(t);
  await f.writePatch("0001-owned.patch", patch("swarm/result.py", f.original, f.published));
  successful(f.run("apply"));
  const receipt = await f.read(receiptName);
  await rm(join(f.target, receiptName));
  const stagedTag = stagedPatchTag(f.target);
  assert.equal(stagedTag, null);
  assert.equal(patchVerifyCommand({ tag: stagedTag, jwPayloadDir: f.target, jwPython: python, swarmPatchesPy: f.script }), null);
  const startup = f.run("verify");
  assert.equal(startup.status, 1);
  assert.match(startup.stderr, /FileNotFoundError/);
  assert.equal(await f.read("swarm/result.py"), f.published + "\n");
  await f.write(receiptName, receipt);
  successful(f.gate());
});

test("a partially applied wheel can resume the remaining independent patch and verify both outputs", async t => {
  const f = await setup(t);
  await f.write("swarm/worker.py", "WORK = False\n");
  await f.writePatch("0001-owned.patch", patch("swarm/result.py", f.original, f.published));
  await f.writePatch("0002-worker.patch", patch("swarm/worker.py", "WORK = False", "WORK = True"));
  successful(command("git", ["apply", join(f.patches, "0001-owned.patch")], f.target));
  assert.equal(await f.read("swarm/result.py"), f.published + "\n");
  assert.equal(await f.read("swarm/worker.py"), "WORK = False\n");
  successful(f.run("apply"));
  successful(f.gate());
  const receipt = await f.receipt();
  assert.deepEqual(Object.keys(receipt.files), ["swarm/result.py", "swarm/worker.py"]);
  assert.equal(await f.read("swarm/worker.py"), "WORK = True\n");
});

test("the receipt records the digests of patch inputs and the generated files independently", async t => {
  const f = await setup(t);
  const filename = "0001-owned.patch";
  const original = patch("swarm/result.py", f.original, f.published);
  const second = addition("swarm/delivery.py", "AVAILABLE = True");
  await f.writePatch(filename, original);
  await f.writePatch("0002-delivery.patch", second);
  successful(f.run("apply"));
  const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
  const recorded = await f.receipt();
  assert.deepEqual(recorded.patches, { [filename]: digest(original), "0002-delivery.patch": digest(second) });
  assert.equal(await f.read("swarm/delivery.py"), "AVAILABLE = True\n");
  assert.equal(await f.read("swarm/result.py"), f.published + "\n");
  assert.deepEqual(recorded.files, {
    "swarm/delivery.py": digest(await readFile(join(f.target, "swarm/delivery.py"))),
    "swarm/result.py": digest(await readFile(join(f.target, "swarm/result.py"))),
  });
  assert.equal(recorded.tag, tag);
  successful(f.gate());
});
