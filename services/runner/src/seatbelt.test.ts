// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { spawnSync } from "node:child_process";

import { buildSeatbeltProfile, canonicalPath, seatbeltPwdShim, seatbeltString, seatbeltWorkspaceMapping } from "./seatbelt.js";

test("Seatbelt strings escape profile metacharacters", () => {
  assert.equal(seatbeltString('a\\b"c'), '"a\\\\b\\"c"');
});

test("offline Seatbelt profile grants only declared writable roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "seatbelt-profile-"));
  const workspace = join(root, "workspace");
  const runtime = join(root, "runtime");
  await Promise.all([mkdir(workspace), mkdir(runtime)]);
  const profile = await buildSeatbeltProfile({ readPaths: [workspace, runtime], writePaths: [workspace] });
  assert.match(profile, /\(deny default\)/);
  assert.match(profile, /allow file-write\*/);
  assert.match(profile, new RegExp(`${workspace.split("/").at(-1)}"\\)`));
  assert.doesNotMatch(profile, new RegExp(`file-write\\*.*${runtime.split("/").at(-1)}"\\)`));
  assert.doesNotMatch(profile, /network-outbound/);
});

test("networked Seatbelt profile grants only its loopback proxy port", async () => {
  const root = await mkdtemp(join(tmpdir(), "seatbelt-network-"));
  const profile = await buildSeatbeltProfile({
    proxyPort: 32123,
    readPaths: [root],
    writePaths: [root],
  });
  assert.match(profile, /network-outbound \(remote ip "localhost:32123"\)/);
  assert.doesNotMatch(profile, /network-outbound\)\s*$/m);
  assert.doesNotMatch(profile, /remote tcp/);
});

test("workspace mapping preserves the logical provenance path", async () => {
  const root = await mkdtemp(join(tmpdir(), "seatbelt-workspace-"));
  const child = join(root, "agent", "work");
  await mkdir(child, { recursive: true });
  const mapping = seatbeltWorkspaceMapping(child, root, "/workspace/agent/work");
  assert.equal(mapping.hostCwd, child);
  assert.equal(mapping.toHostPath("/workspace/agent/work"), child);
  assert.equal(mapping.toLogicalPath(child), "/workspace/agent/work");
});

test("Seatbelt pwd shim reports the host workspace as /workspace", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-pwd-it's-")));
  const nested = join(root, "a b");
  await mkdir(nested);
  const script = `${seatbeltPwdShim(root)}pwd -P; cd "a b"; pwd; cd /; pwd`;
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], { cwd: root, encoding: "utf8" });
  assert.equal(result.stdout, "/workspace\n/workspace/a b\n/\n");
});

test("Seatbelt cd shim translates the logical /workspace path to the host root", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-cd-")));
  const nested = join(root, "a b");
  await mkdir(nested);
  await mkdir(join(root, "sub"));
  // The incident shape: a model-generated `cd /workspace` (the bubblewrap
  // convention the prompt suggests) previously failed with "No such file
  // or directory" because Seatbelt never mounts /workspace.
  const script = `${seatbeltPwdShim(root)}`
    + `cd /workspace && pwd; `
    + `cd "/workspace/a b" && pwd; `
    + `cd / && pwd; `
    + `cd /workspace/a\\ b && pwd; `
    + `cd nonexistent 2>/dev/null || echo "cd-error-propagates"; `
    // A bare `cd` must keep going to $HOME like the unshadowed builtin.
    + `cd /workspace && cd && pwd`;
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, HOME: join(root, "sub") },
  });
  assert.equal(result.status, 0);
  assert.equal(
    result.stdout,
    "/workspace\n/workspace/a b\n/\n/workspace/a b\ncd-error-propagates\n/workspace/sub\n",
  );
});

test("Seatbelt cd shim normalizes dot segments like the kernel would resolve them", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-cd-")));
  await mkdir(join(root, "sub"));
  // /workspace/.. is / (the bubblewrap convention), not the host parent;
  // /workspace/sub/.. is /workspace; /workspace/../tmp is /tmp.
  const script = `${seatbeltPwdShim(root)}`
    + `cd /workspace/.. && pwd; `
    + `cd /workspace/sub/.. && pwd; `
    + `cd /workspace/../tmp && pwd; `
    // A path that leaves the prefix and re-enters it normalizes to the
    // logical name again; the shim must translate it back through the root
    // instead of cd-ing to a literal /workspace (F6).
    + `cd /workspace/../workspace && pwd; `
    + `cd /workspace/sub/../../workspace/sub && pwd`;
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "/\n/workspace\n/tmp\n/workspace\n/workspace/sub\n");
});

test("Seatbelt cd shim stays injection-safe for hostile workspace roots", async () => {
  // A host root containing a backtick pair must not execute when the
  // prelude is sourced: the cd argument is rebuilt from the same
  // single-quoted `root` the pwd half uses.
  const booby = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-cd-bt`echo PWNED`-")));
  const script = `${seatbeltPwdShim(booby)}cd /workspace && pwd`;
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], { cwd: booby, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "/workspace\n");
});
