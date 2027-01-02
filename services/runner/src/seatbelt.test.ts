// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildSeatbeltProfile, canonicalPath, seatbeltHostCwd, seatbeltRegex, seatbeltString, shimsCacheFromHost } from "./seatbelt.js";

/** The operand that names a command's own file descriptors (#2280). */
const descriptorsPattern = '(regex #"^/dev/fd/[0-9]+$")';

/**
 * The distinct `(regex #"...")` operands in a generated profile, comments
 * excluded. One operand may serve several rules, so it is listed once.
 */
function regexOperands(profile: string): string[] {
  const rules = profile.split("\n").filter((line) => !line.trimStart().startsWith(";")).join("\n");
  return [...new Set([...rules.matchAll(/\(regex #"[^"]*"\)/gu)].map((match) => match[0]))].toSorted();
}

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
  // and only on the read side.
  const cacheSiblings = `(regex ${seatbeltRegex(`${join(userTemp, "xcrun_db")}-`)})`;
  assert.ok(profile.includes(`(allow file-read* ${cacheSiblings})`), profile);
  // The whole profile is pinned here, not only the cache: apart from the
  // descriptor pattern of #2280, this is its only regex operand. A regex rule
  // added anywhere else therefore fails this case on a host that cannot run
  // Seatbelt, instead of passing unnoticed.
  assert.deepEqual(regexOperands(profile), [cacheSiblings, descriptorsPattern].toSorted());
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

// #2280: the devices a command routinely needs, and no others. The macOS-only
// file runs the real profile; this pins the rule set on every host.
test("the Seatbelt profile grants the workload's own descriptors and /dev/zero, and no other device", async () => {
  const root = await mkdtemp(join(tmpdir(), "seatbelt-dev-"));
  const profile = await buildSeatbeltProfile({ readPaths: [root], writePaths: [root] });
  // Rules only: the profile's comments name what stays denied on purpose.
  const rules = profile.split("\n").filter((line) => line.trimStart() !== "" && !line.trimStart().startsWith(";"));
  const reads = rules.filter((line) => line.includes("file-read*"));
  const writes = rules.filter((line) => line.includes("file-write*"));
  assert.ok(reads.some((line) => line.includes('(literal "/dev/zero")')), profile);
  assert.ok(reads.some((line) => line.includes('(literal "/dev/fd")')), profile);
  assert.ok(reads.some((line) => line.includes(descriptorsPattern)), profile);
  // Writing a descriptor reaches only the pipes the Runner already captures.
  assert.ok(writes.some((line) => line.includes(descriptorsPattern)), profile);
  // The zero source is read-only, and neither the directory nor a terminal is named.
  assert.ok(!writes.some((line) => line.includes("/dev/zero")), profile);
  assert.ok(!writes.some((line) => line.includes('(literal "/dev/fd")')), profile);
  assert.ok(!rules.some((line) => line.includes("/dev/tty")), profile);
  // The whole of /dev would include the disks.
  assert.ok(!rules.some((line) => line.includes('(subpath "/dev")')), profile);
  // With no shim cache in play, the descriptor pattern is the profile's only
  // regex operand.
  assert.deepEqual(regexOperands(profile), [descriptorsPattern]);
});

// Seatbelt mounts nothing, so the directory it starts in is a host directory:
// the API's logical `/workspace` spelling is resolved against the real root,
// and a cwd that already names a host path is kept as it is (#2071).
test("the Seatbelt cwd resolves a logical workspace path to the host root", async () => {
  const root = await mkdtemp(join(tmpdir(), "seatbelt-workspace-"));
  const child = join(root, "agent", "work");
  await mkdir(child, { recursive: true });
  assert.equal(seatbeltHostCwd(child, root, "/workspace/agent/work"), child);
  assert.equal(seatbeltHostCwd(child, root, "/workspace"), root);
  assert.equal(seatbeltHostCwd(child, root, "."), root);
  // The Runner reports host paths now, so a carried-over cwd is one of those.
  assert.equal(seatbeltHostCwd(child, root, join(child, "agent")), join(child, "agent"));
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
