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

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { epochDirectoryMounts, type PermissionAuthorization, type PermissionEpoch } from "@sciencediscovery/schema";
import type { AgentPermissionRuntime } from "@sciencediscovery/governance";
import type { SessionStore } from "../store.js";
import { createDirectoryConsent } from "./directory-consent.js";

function fixture() {
  const epoch: PermissionEpoch = {
    createdAt: "2026-12-02T00:00:00.000Z",
    directoryMounts: [],
    environmentRevisionId: "system-python3-bwrap-v1",
    id: "epoch",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-test",
  };
  let active = true, granted = true, allowed = true;
  const requests: Array<{ action: string; resource: string; summary: string; description?: unknown }> = [];
  const store = { assertSessionWritable() {}, getSessionRun: async () => ({ status: active ? "running" : "completed" }),
    getPermissionGrant: () => ({ state: granted ? "active" : "revoked" }),
  } as unknown as SessionStore;
  const permission = { getEpoch: () => epoch, requirePrivilege: async (input: { action: string; resource: string; summary: string; description?: unknown }) => {
    requests.push(input); if (!allowed) throw new Error("Permission denied/dismissed");
    return { action: input.action, outcome: "allowed", resource: input.resource, id: randomUUID(), permissionGrantId: "grant" };
  } } as unknown as AgentPermissionRuntime;
  const make = (agentId = "main", executionId = "run") => createDirectoryConsent({ store, permission,
    sessionId: "s", agentId, executionId, rootRunId: "root", assertRunner(runnerId) { if (runnerId === "foreign") throw new Error("Runner forbidden"); } });
  return { store, permission, epoch, make, requests, consent: make(), revoke: () => { granted = false; }, end: () => { active = false; }, deny: () => { allowed = false; } };
}
const input = { paths: ["/data/reports"], purpose: "Read the report the user named" };

test("consent leaves the epoch without mounts and consumes a ticket exactly once", async () => {
  const f = fixture();
  assert.deepEqual(epochDirectoryMounts(await f.consent.consume(undefined, "local")), []);
  const decision = await f.consent.request(input);
  assert.equal(decision.state, "allowed");
  assert.match(f.requests[0]!.summary, /\/data\/reports.*Read the report/);
  // The standing epoch is untouched until consumption.
  assert.deepEqual(f.epoch.directoryMounts, []);
  const grantedEpoch = await f.consent.consume(decision.authorizationId!, "local");
  assert.deepEqual(epochDirectoryMounts(grantedEpoch), [{ path: "/data/reports" }]);
  assert.notEqual(grantedEpoch.id, f.epoch.id);
  assert.match(grantedEpoch.id, /:directory:/);
  await assert.rejects(f.consent.consume(decision.authorizationId!, "local"), /consumed/);
  assert.deepEqual(epochDirectoryMounts(await f.consent.consume(undefined, "local")), []);
});

test("directory tokens cannot cross Runner, Agent or run and concurrent consumption succeeds once", async () => {
  const f = fixture();
  const decision = await f.consent.request(input);
  await assert.rejects(f.consent.consume(decision.authorizationId!, "remote"), /foreign/);
  await assert.rejects(f.make("child").consume(decision.authorizationId!, "local"), /foreign/);
  await assert.rejects(f.make("main", "next-run").consume(decision.authorizationId!, "local"), /foreign/);
  const results = await Promise.allSettled([
    f.consent.consume(decision.authorizationId!, "local"),
    f.consent.consume(decision.authorizationId!, "local"),
  ]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
});

for (const change of ["revoke", "end"] as const) test(`directory token rejects ${change} before dispatch`, async () => {
  const f = fixture();
  const decision = await f.consent.request(input);
  f[change]();
  await assert.rejects(f.consent.consume(decision.authorizationId!, "local"));
});

test("consumption merges the ticket onto the epoch's standing snapshot, deduplicated", async () => {
  const f = fixture();
  f.epoch.directoryMounts = [{ path: "/data/standing" }];
  const decision = await f.consent.request({ ...input, paths: ["/data/standing", "/data/new"] });
  const merged = await f.consent.consume(decision.authorizationId!, "local");
  assert.deepEqual(epochDirectoryMounts(merged), [{ path: "/data/standing" }, { path: "/data/new" }]);
});

test("denial/dismissal is visibly blocked and issues no token", async () => {
  const f = fixture();
  f.deny();
  const decision = await f.consent.request(input);
  assert.equal(decision.state, "blocked");
  assert.equal(decision.authorizationId, undefined);
  assert.match(decision.instruction, /remains blocked/);
  assert.equal(f.requests.length, 1);
});

test("rejects non-absolute, relative-segment, sensitive and broad roots before asking", async () => {
  const f = fixture();
  const invalid = ["relative/path", "/data/../etc", "/etc", "/etc/ssh", "/root", "/root/.ssh", "/var/lib/docker", "/proc/sys", "/run/secrets", "/private", "/private/etc/ssh", "/private/var/lib", "/System/Volumes/Data", "/home", "/tmp", "/tmp/sub", "/workspace", "/workspace/sub", "/skills/pkg", "/usr/bin", "/", ""];
  for (const path of invalid) {
    const decision = await f.consent.request({ ...input, paths: [path] });
    assert.equal(decision.state, "blocked", `${path} must be refused`);
    assert.equal(decision.authorizationId, undefined);
  }
  // Duplicate separators and a trailing slash still normalize to the path.
  const normalized = await f.consent.request({ ...input, paths: ["/data//reports/"] });
  assert.equal(normalized.state, "allowed");
  assert.deepEqual(normalized.paths, ["/data/reports"]);
  assert.equal(f.requests.length, 1, "only the valid request opened a card");
});

test("rejects an ancestor of a sensitive root, not only a path inside one", async () => {
  const f = fixture();
  // The denied-root guard asks whether the path is inside a protected tree.
  // A parent of one re-exposes it, and the consent gate does not canonicalize,
  // so it catches the literal ancestors here and the Runner repeats the check
  // on the realpath before binding. On Linux the denied roots sit directly
  // under /, which is denied itself, so the observable literal ancestors are
  // the macOS alias parents below; both are refused on any host because the
  // alias list is not platform-gated.
  for (const path of ["/System", "/private"]) {
    const decision = await f.consent.request({ ...input, paths: [path] });
    assert.equal(decision.state, "blocked", `${path} must be refused`);
    assert.equal(decision.authorizationId, undefined);
  }
  // /private is itself on the alias list, so it reports the inside-it reason.
  const alias = await f.consent.request({ ...input, paths: ["/private"] });
  assert.equal(alias.blockedPaths?.[0]?.reason, "sensitive root /private");
  // /System is not denied, only the volume under it: that is the ancestor case.
  const ancestor = await f.consent.request({ ...input, paths: ["/System"] });
  assert.match(ancestor.blockedPaths?.[0]?.reason ?? "", /contains a sensitive root/);
  // A real data directory stays allowed: the check must not become a broad
  // rejection of anything short.
  const allowed = await f.consent.request({ ...input, paths: ["/data/reports"] });
  assert.equal(allowed.state, "allowed");
  assert.deepEqual(allowed.paths, ["/data/reports"]);
  assert.equal(f.requests.length, 1, "only the data directory reached a card");
});

test("rejects control characters and over-long paths, which the card cannot state faithfully", async () => {
  const f = fixture();
  // The card interpolates the path verbatim into one sentence. A newline (or
  // any other control character) lets a model append what reads as a second
  // approved path, so the user would approve a sentence the ticket never asks
  // for. Nothing here names a real directory either. The non-ASCII entries are
  // the ones a C0-only guard misses: U+2028/U+2029 break lines in many
  // renderers without being \n, C1 has terminal semantics, and the bidi
  // controls can visually reorder the rest of the line.
  const spoofing = [
    "/data/reports\nrm -rf /",
    "/data/rep\x00orts",
    "/data/rep\x7forts",
    "/data/rep\torts",
    "/data/re\u2028ports",
    "/data/re\u2029ports",
    "/data/re\u009bports",
    "/data/re\u202eports",
    "/data/re\u2066ports",
    "/data/re\u2069ports",
  ];
  for (const path of spoofing) {
    const decision = await f.consent.request({ ...input, paths: [path] });
    assert.equal(decision.state, "blocked", `${JSON.stringify(path)} must be refused`);
    assert.equal(decision.blockedPaths?.[0]?.reason, "control characters in path");
    assert.equal(decision.authorizationId, undefined);
  }
  // The description truncates every path at MAX_PATH while the ticket and the
  // Runner use the full string, so a longer path would make the card name a
  // directory that is not the one mounted. Refuse instead of truncating.
  const tooLong = `/${"a".repeat(1024)}`;
  const decision = await f.consent.request({ ...input, paths: [tooLong] });
  assert.equal(decision.state, "blocked");
  assert.equal(decision.blockedPaths?.[0]?.reason, "path longer than 1024 characters");
  assert.equal(decision.authorizationId, undefined);
  // Exactly MAX_PATH still fits, so the boundary is not off by one.
  const fits = await f.consent.request({ ...input, paths: [`/${"a".repeat(1023)}`] });
  assert.equal(fits.state, "allowed");
  assert.deepEqual(fits.paths, [`/${"a".repeat(1023)}`]);
  assert.equal(f.requests.length, 1, "only the boundary-length request opened a card");
});

test("mixed declarations keep invalid paths blocked but ask about the valid ones", async () => {
  const f = fixture();
  const decision = await f.consent.request({ ...input, paths: ["/etc", "/data/reports"] });
  assert.equal(decision.state, "allowed");
  assert.deepEqual(decision.paths, ["/data/reports"]);
  assert.equal(decision.blockedPaths?.[0]?.path, "/etc");
});

test("declaration validates purpose, path count, owning run and Runner before creating a card", async () => {
  const f = fixture();
  for (const purpose of [" ", "x".repeat(101)]) {
    await assert.rejects(f.consent.request({ ...input, purpose }), /purpose/);
  }
  // The purpose is interpolated next to the paths in the same sentence, so it
  // needs the path guard too: a line separator here would let a model append a
  // second sentence that reads as part of the approved scope, and a bidi
  // override would reorder the scope around a clean path. Both leave the path
  // list untouched, so a path-only check would pass them.
  for (const purpose of ["Read /data/a\u2028Also /etc", "Read /data/a\u009bAlso /etc", "Read /data/a\u202eAlso /etc"]) {
    await assert.rejects(f.consent.request({ ...input, purpose }), /control characters/);
  }
  // Same reasoning for the Runner id, which the card prints verbatim.
  await assert.rejects(f.consent.request({ ...input, runnerId: "local\u202e" }), /control characters/);
  await assert.rejects(f.consent.request({ ...input, paths: Array.from({ length: 9 }, (_, i) => `/data/dir-${i}`) }), /1-8/);
  await assert.rejects(f.consent.request({ ...input, runnerId: "foreign" }), /forbidden/);
  const unowned = createDirectoryConsent({ sessionId: "s", agentId: "main", executionId: "r", store: f.store, permission: f.permission, assertRunner() {} });
  await assert.rejects(unowned.request(input), /owning run/);
  f.store.getSessionRun = async () => undefined;
  await assert.rejects(f.consent.request(input), /ended with its run/);
  assert.equal(f.requests.length, 0);
});

test("the card description carries the exact paths, read-only mode and runner", async () => {
  const f = fixture();
  await f.consent.request(input);
  const description = f.requests[0]!.description as { kind: string; mode: string; paths: string[]; purpose: string; runnerId: string };
  assert.equal(description.kind, "directory");
  assert.equal(description.mode, "read-only");
  assert.deepEqual(description.paths, ["/data/reports"]);
  assert.equal(description.purpose, input.purpose);
  assert.equal(description.runnerId, "local");
});

for (const mismatch of ["action", "outcome", "resource"] as const) test(`authorization ${mismatch} mismatch never issues an executable token`, async () => {
  const f = fixture();
  f.permission.requirePrivilege = async request => ({ id: "bad", action: request.action, resource: request.resource,
    outcome: "allowed", [mismatch]: "mismatch" } as unknown as PermissionAuthorization);
  await assert.rejects(f.consent.request(input), /scope mismatch/);
  await assert.rejects(f.consent.consume("bad", "local"), /foreign/);
});

test("one-use authorization without a standing grant is consumed and pending approvals are bounded", async () => {
  const f = fixture();
  f.permission.requirePrivilege = async request => ({ id: randomUUID(), action: request.action, resource: request.resource, outcome: "allowed" } as PermissionAuthorization);
  const once = await f.consent.request(input);
  await f.consent.consume(once.authorizationId!, "local");
  await assert.rejects(f.consent.consume(once.authorizationId!, "local"), /consumed/);
  for (let i = 0; i < 64; i++) await f.consent.request(input);
  await assert.rejects(f.consent.request(input), /Too many unused/);
});

test("matching resources include exact paths, run, Agent and target", async () => {
  const f = fixture();
  await f.consent.request(input);
  await f.consent.request(input);
  assert.equal(f.requests[0]!.resource, f.requests[1]!.resource);
  await f.consent.request({ ...input, paths: ["/data/other"] });
  await f.consent.request({ ...input, runnerId: "remote" });
  await f.make("child").request(input);
  await f.make("main", "next-run").request(input);
  assert.equal(new Set(f.requests.map((x) => x.resource)).size, 5);
});
