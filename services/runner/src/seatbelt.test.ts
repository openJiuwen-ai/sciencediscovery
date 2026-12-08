// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { spawnSync } from "node:child_process";

import { buildSeatbeltProfile, canonicalPath, seatbeltPwdShim, seatbeltRegex, seatbeltString, seatbeltWorkspaceMapping, shimsCacheFromHost } from "./seatbelt.js";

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

test("the shim cache is read by file, never written, and never its directory", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-shim-")));
  const workspace = join(root, "workspace");
  const userTemp = join(root, "T");
  await Promise.all([mkdir(workspace), mkdir(userTemp)]);
  const shimsCache = await shimsCacheFromHost(userTemp);
  assert.ok(shimsCache);
  assert.equal(shimsCache.file, join(userTemp, "xcrun_db"));
  const profile = await buildSeatbeltProfile({ readPaths: [workspace], shimsCache, writePaths: [workspace] });
  // Read names the cache file and its temporary siblings one by one.
  for (const literal of [`(literal "${join(userTemp, "xcrun_db")}")`, "xcrun_db-"]) {
    const rule = profile.split("\n").find((line) => line.includes("file-read*") && line.includes(literal));
    assert.ok(rule, `file-read* must name ${literal}`);
  }
  // The siblings are matched as a prefix of the same file name, not the directory,
  // and only on the read side — there is exactly one regex rule.
  const regexRules = profile.split("\n").filter((line) => line.includes("(regex #"));
  assert.equal(regexRules.length, 1, regexRules.join("\n"));
  const [cachePattern] = regexRules;
  const pattern = cachePattern ?? "";
  assert.ok(pattern.includes("file-read*"), pattern);
  assert.ok(pattern.includes(`${join(userTemp, "xcrun_db")}-`), pattern);
  // Write is absent on purpose: the grant only silences a warning that stderr
  // stripping already keeps from the model, and it would let sandboxed code
  // leave bytes in a host cache that unsandboxed Xcode tools read. Removing
  // this assertion is how a later reader "fixes" the remaining stderr line.
  assert.doesNotMatch(
    profile,
    /file-write\*[^\n]*xcrun_db/,
    "the shim cache must never be writable: sandboxed code would own host state",
  );
  assert.doesNotMatch(profile, new RegExp(`file-(?:read|write)\\* \\(subpath "${userTemp}"\\)`));
});

test("an absent per-user temp directory leaves the profile unchanged", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-noshim-")));
  const profile = await buildSeatbeltProfile({ readPaths: [root], writePaths: [root] });
  assert.doesNotMatch(profile, /xcrun_db/);
  const blank = await buildSeatbeltProfile({
    readPaths: [root],
    shimsCache: await shimsCacheFromHost("   "),
    writePaths: [root],
  });
  assert.equal(blank, profile);
});

test("regex operands escape path metacharacters without a second pass", () => {
  assert.equal(seatbeltRegex("/a.b/x-"), '#"/a\\.b/x-"');
  assert.equal(seatbeltRegex("/a+b/x-"), '#"/a\\+b/x-"');
  // A quote would otherwise close the Scheme string early.
  assert.equal(seatbeltRegex(`/a"b`), '#"/a\\"b"');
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

test("Seatbelt cd shim normalizes bare and doubled dot segments under the prefix", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-cd-dots-")));
  await mkdir(join(root, "sub"));
  // `.` and `//` segments are not handled in the incident's translation
  // tests but the kernel resolves them: the shim's segment loop must treat
  // them the same way — `cd /workspace/./sub` is `/workspace/sub`,
  // `cd /workspace//sub` is `/workspace/sub`, and a trailing `/.` keeps the
  // prefix root. A regression here degrades into a literal `/workspace/...`
  // cd (the F6 shape) instead of the host path.
  const script = `${seatbeltPwdShim(root)}`
    + `cd /workspace/./sub && pwd; `
    + `cd /workspace//sub && pwd; `
    + `cd /workspace/. && pwd; `
    + `cd /workspace/sub/. && pwd`;
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "/workspace/sub\n/workspace/sub\n/workspace\n/workspace/sub\n");
});

test("Seatbelt cd shim collapses a dot-dot pair back under the prefix", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-cd-dd-")));
  await mkdir(join(root, "sub"));
  // `a/..` cancels out below the root: the kernel lands on `/workspace`,
  // and the shim's normalized output must land there too rather than
  // escaping above the prefix (`__above` must stay 0 while both segments
  // are inside the prefix).
  const script = `${seatbeltPwdShim(root)}`
    + `cd /workspace/sub/.. && pwd; `
    + `cd /workspace/sub/../sub && pwd; `
    + `cd /workspace/./.. && pwd`;
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "/workspace\n/workspace/sub\n/\n");
});

test("Seatbelt cd shim forwards the dash operand without rewriting it", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-cd-dash-")));
  await mkdir(join(root, "sub"));
  // `cd -` is a genuine single-operand form the shim must forward as-is:
  // builtin cd resolves OLDPWD itself (a rewrite here would break history
  // navigation). The previous directory deliberately differs from the
  // workspace root — with OLDPWD == root a shim that rewrote `-` to the
  // root would still print /workspace and the case could not tell
  // forwarding from rewriting (F2). `cd -`'s directory echo on stdout is
  // redirected away so only the mapped pwd line is asserted. There is
  // deliberately no two-argument case: bash's cd takes one operand and
  // rejects a second with "too many arguments" (bash 5) — silently
  // ignoring it is a bash 3.2 quirk, not a contract.
  const script = `${seatbeltPwdShim(root)}`
    + `cd /workspace/sub && cd /workspace && cd - >/dev/null && pwd`;
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "/workspace/sub\n");
});

test("Seatbelt pwd shim stays quiet outside the workspace root", async () => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-pwd-out-")));
  // The pwd half only maps paths that begin with the host root; anywhere
  // else (like /tmp's parent /) must pass through unchanged so commands
  // that inspect foreign paths are never lied to.
  const script = `${seatbeltPwdShim(root)}cd / && pwd`;
  const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", script], { cwd: root, encoding: "utf8" });
  assert.equal(result.stdout, "/\n");
});

test("a granted host directory is readable at its approved path, symlink or not", async () => {
  // bwrap binds the realpath AT the approved path, so the sandbox sees the
  // exact spelling the card used. Seatbelt has no bind, only path grants, so
  // the approved path and its canonical target both have to be granted: the
  // literal entry is what makes the link itself walkable, and the canonical
  // entry is what makes the resolved tree readable. Without the literal one
  // the documented contract ("the sandbox sees the directory at the approved
  // path") fails for every symlinked approval.
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-d1-")));
  const real = join(root, "real-data");
  const approved = join(root, "approved-link");
  const workspace = join(root, "workspace");
  await Promise.all([mkdir(real), mkdir(workspace)]);
  await symlink(real, approved);

  const profile = await buildSeatbeltProfile({
    directoryReadPaths: [approved],
    readPaths: [workspace],
    writePaths: [workspace],
  });
  assert.ok(profile.includes(`(subpath "${approved}")`), "the approved path itself must be readable");
  assert.ok(profile.includes(`(subpath "${real}")`), "the canonical target must be readable");
  // The grant is read-only by construction: neither spelling is writable.
  const writeRules = profile.split("allow file-write*")[1] ?? "";
  assert.ok(!writeRules.includes(approved), "a host directory must never be writable");
  assert.ok(!writeRules.includes(real), "a host directory must never be writable");
});

test("a granted directory whose two spellings coincide is emitted once", async () => {
  // When the approved path is already canonical the two spellings are the same
  // string; the profile must not carry the same subpath twice.
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), "seatbelt-d1-plain-")));
  const data = join(root, "reports");
  await mkdir(data);
  const profile = await buildSeatbeltProfile({ directoryReadPaths: [data], readPaths: [], writePaths: [] });
  assert.equal(profile.split(`(subpath "${data}")`).length - 1, 1);
});
