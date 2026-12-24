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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { TestContext } from "node:test";

import { createPermissionEpoch } from "@sciencediscovery/governance";
import { epochDirectoryMounts, LOCAL_RUNNER_ID, type ComposerReference, type PermissionEpoch } from "@sciencediscovery/schema";
import { createCanonicalFolder, removeCanonicalFolder } from "../../../test/support/external-workspace.fixture.js";
import { localContextMountsFromReferences, permissionEpochForRunner } from "./agent-run/local-context-mounts.js";
import { SessionStore } from "./store.js";

function localPath(path: unknown, pathKind?: unknown, id?: string): ComposerReference {
  return {
    id: id ?? (typeof path === "string" ? path : "x"),
    kind: "local_path",
    label: "ignored",
    ...(path === undefined ? {} : { path }),
    ...(pathKind === undefined ? {} : { pathKind }),
  } as ComposerReference;
}

async function contextFixture(context: TestContext) {
  const root = await createCanonicalFolder(context, "local-context-api-");
  const outsideRoot = await createCanonicalFolder(context, "local-context-outside-");
  const links = await createCanonicalFolder(context, "local-context-links-");
  const file = join(root, "report.txt");
  await mkdir(join(root, "sub"));
  await writeFile(file, "report");
  await writeFile(join(root, "sub", "table.csv"), "a,b\n1,2\n");
  await writeFile(join(outsideRoot, "outside.txt"), "outside");
  const folderLink = join(links, "folder-link");
  const fileLink = join(links, "file-link");
  const sensitiveLink = join(links, "hosts-link");
  const homeLink = join(links, "home-link");
  let linked = true;
  try {
    await symlink(root, folderLink);
    await symlink(file, fileLink);
    await symlink("/etc/hosts", sensitiveLink);
    await symlink(homedir(), homeLink);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") linked = false;
    else throw error;
  }
  return { file, fileLink, folderLink, homeLink, linked, root, sensitiveLink };
}

test("local context mounts keep the approved spelling, infer the kind, and validate symlink targets", async (context) => {
  const { file, fileLink, folderLink, homeLink, linked, root, sensitiveLink } = await contextFixture(context);
  assert.deepEqual(
    await localContextMountsFromReferences([localPath(file, "file"), localPath(root, "directory")]),
    [{ kind: "file", path: file }, { kind: "directory", path: root }],
  );
  assert.deepEqual(await localContextMountsFromReferences([localPath(file)]), [{ kind: "file", path: file }]);
  assert.deepEqual(await localContextMountsFromReferences([localPath(root)]), [{ kind: "directory", path: root }]);
  if (!linked) return;
  assert.deepEqual(
    await localContextMountsFromReferences([localPath(fileLink), localPath(folderLink)]),
    [{ kind: "file", path: fileLink }, { kind: "directory", path: folderLink }],
  );
  await assert.rejects(() => localContextMountsFromReferences([localPath(fileLink, "directory")]), /not a folder/);
  await assert.rejects(() => localContextMountsFromReferences([localPath(folderLink, "file")]), /not a file/);
  await assert.rejects(() => localContextMountsFromReferences([localPath(sensitiveLink)]), /sensitive root/);
  await assert.rejects(
    () => localContextMountsFromReferences([localPath(homeLink)]),
    /home directory itself|sensitive root/,
  );
});

test("local context mounts refuse malformed paths, protected trees, and missing or mismatched targets", async (context) => {
  const { file, root } = await contextFixture(context);
  const reject = (reference: ComposerReference, pattern: RegExp) =>
    assert.rejects(() => localContextMountsFromReferences([reference]), pattern);
  await reject(localPath("relative/report.txt"), /must be absolute/);
  await reject(localPath(`${root}/../${basename(root)}`), /relative segments/);
  await reject(localPath(join(root, "bad\u0000name")), /control characters/);
  await reject(localPath(`/${"a".repeat(1024)}`), /longer than 1024/);
  await reject(localPath("   "), /path is missing or malformed/);
  await reject(localPath(42), /path is missing or malformed/);
  await reject(localPath(undefined, undefined, ""), /path is missing or malformed/);
  await reject(localPath("/tmp/context.txt"), /sandbox-reserved path/);
  await reject(localPath("/etc/hosts"), /sensitive root/);
  await reject(localPath("/"), /sensitive root/);
  await reject(localPath(homedir()), /home directory itself|sensitive root/);
  await reject(localPath(join(homedir(), ".ssh")), /credential location|sensitive root/);
  await reject(localPath(join(homedir(), ".git-credentials")), /credential location|sensitive root/);
  await reject(localPath(join(homedir(), ".config")), /credential location|sensitive root/);
  await reject(localPath(join(homedir(), "Library")), /credential location|sensitive root/);
  for (const allowed of [join(homedir(), ".config", "other"), join(homedir(), "Documents")]) {
    try {
      await localContextMountsFromReferences([localPath(allowed)]);
    } catch (error) {
      assert.doesNotMatch(
        (error as Error).message,
        /credential location|sensitive root|home directory itself/,
        `${allowed} must pass the home credential check even when the target is missing`,
      );
    }
  }
  await reject(localPath(file, "socket"), /file or directory/);
  await reject(localPath(join(root, "missing.txt")), /does not exist/);
  await reject(localPath(file, "directory"), /not a folder/);
  await reject(localPath(root, "file"), /not a file/);
});

test("local Runner receives context mounts while remote Runners receive only D1 ticket mounts", () => {
  const ticketMount = { path: "/d1/ticket" };
  const contextMount = { kind: "file" as const, path: "/local/context" };
  const epoch = createPermissionEpoch("session", "Local context", undefined, undefined, undefined, [ticketMount, contextMount]);
  assert.equal(permissionEpochForRunner(epoch, LOCAL_RUNNER_ID), epoch);
  const remote = permissionEpochForRunner(epoch, "remote-runner");
  assert.notEqual(remote, epoch);
  assert.deepEqual(epochDirectoryMounts(remote), [ticketMount]);
  assert.deepEqual(epochDirectoryMounts(epoch), [ticketMount, contextMount], "the original epoch is not mutated");

  const ticketOnly = createPermissionEpoch("session", "Ticket", undefined, undefined, undefined, [ticketMount]);
  assert.equal(permissionEpochForRunner(ticketOnly, "remote-runner"), ticketOnly);
  const plain = createPermissionEpoch("session", "Plain");
  assert.equal(permissionEpochForRunner(plain, "remote-runner"), plain);
});

async function storeFixture(context: TestContext) {
  const dataDir = await createCanonicalFolder(context, "local-context-store-", { cleanup: false });
  const store = new SessionStore(dataDir);
  await store.load();
  context.after(async () => {
    try {
      await store.whenDeletionsSettle();
      store.close();
    } finally {
      await removeCanonicalFolder(dataDir);
    }
  });
  const project = await store.createProject("Local context");
  return { project, store };
}

test("extending the Permission Epoch mounts context read-only and keeps it across every rotation", async (context) => {
  const { project, store } = await storeFixture(context);
  const session = await store.createSession(project.id, "Context", {}, {}, { allowUnconfiguredModel: true });
  const initial = store.getSessionPermissionEpoch(session.id)!;
  assert.deepEqual(epochDirectoryMounts(initial), []);

  const extended = await store.extendSessionPermissionEpoch(
    session.id,
    [{ kind: "file", path: "/ctx/notes.txt" }, { path: "/ctx/project" }],
    "Local context added",
  );
  assert.notEqual(extended.id, initial.id);
  assert.equal(extended.reason, "Local context added");
  assert.deepEqual(extended.directoryMounts, [
    { kind: "file", path: "/ctx/notes.txt" },
    { kind: "directory", path: "/ctx/project" },
  ]);
  assert.equal(store.getSession(session.id)?.permissionEpochId, extended.id);
  assert.equal(store.getSessionPermissionEpoch(session.id)?.id, extended.id);
  assert.equal(store.listPermissionEpochs(session.id).length, 2);

  // Re-sending an already mounted set is a no-op: no new epoch, same sandbox.
  const unchanged = await store.extendSessionPermissionEpoch(
    session.id,
    [{ kind: "file", path: "/ctx/notes.txt" }, { kind: "directory", path: "/ctx/project" }],
    "Already present",
  );
  assert.equal(unchanged.id, extended.id);
  assert.equal(store.listPermissionEpochs(session.id).length, 2);

  const manual = await store.rotatePermissionEpoch(session.id, "Manual rotation");
  assert.deepEqual(epochDirectoryMounts(manual), extended.directoryMounts);

  const pending = await store.requestPermission(session.id, "code", "local-context-code", "Run local context code");
  assert.equal(pending.allowed, false);
  if (pending.allowed) throw new Error("Expected a permission request");
  const decided = await store.decidePermissionRequest(pending.request.id, "allow_matching");
  assert.deepEqual(epochDirectoryMounts(decided.permissionEpoch), extended.directoryMounts);
  assert.ok(decided.grant);
  assert.equal((await store.revokePermissionGrant(decided.grant.id)).state, "revoked");
  assert.deepEqual(
    epochDirectoryMounts(store.getSessionPermissionEpoch(session.id)!),
    extended.directoryMounts,
    "revoking a grant rotates the epoch without dropping context mounts",
  );

  const approval = await store.setApprovalMode(session.id, "always_allow");
  assert.deepEqual(epochDirectoryMounts(approval.permissionEpoch), extended.directoryMounts);

  // A network policy rotation keeps the standing context mounts, and a later
  // extension keeps the rotated network snapshot.
  const rotated = await store.replaceSandboxNetworkSettings({ mode: "open" });
  assert.deepEqual(rotated.rotatedSessionIds, [session.id]);
  const rotatedEpoch = store.getSessionPermissionEpoch(session.id)!;
  assert.notEqual(rotatedEpoch.id, approval.permissionEpoch.id);
  assert.equal(rotatedEpoch.networkPolicy, "open");
  assert.deepEqual(epochDirectoryMounts(rotatedEpoch), extended.directoryMounts);
  const added = await store.extendSessionPermissionEpoch(
    session.id,
    [{ kind: "file", path: "/ctx/extra.txt" }],
    "More local context",
  );
  assert.equal(added.networkPolicy, "open");
  assert.deepEqual(epochDirectoryMounts(added), [
    { kind: "file", path: "/ctx/notes.txt" },
    { kind: "directory", path: "/ctx/project" },
    { kind: "file", path: "/ctx/extra.txt" },
  ]);
});

test("a file already inside a mounted folder is not mounted twice, and a Session can mount at most 16 items", async (context) => {
  const { project, store } = await storeFixture(context);
  const session = await store.createSession(project.id, "Nested", {}, {}, { allowUnconfiguredModel: true });

  const file = await store.extendSessionPermissionEpoch(
    session.id,
    [{ kind: "file", path: "/ctx/proj/a.txt" }],
    "File first",
  );
  assert.deepEqual(epochDirectoryMounts(file), [{ kind: "file", path: "/ctx/proj/a.txt" }]);
  const folder = await store.extendSessionPermissionEpoch(
    session.id,
    [{ kind: "directory", path: "/ctx/proj" }],
    "Folder covers it",
  );
  assert.deepEqual(epochDirectoryMounts(folder), [{ kind: "directory", path: "/ctx/proj" }]);
  const fileAgain = await store.extendSessionPermissionEpoch(
    session.id,
    [{ kind: "file", path: "/ctx/proj/a.txt" }],
    "Already covered",
  );
  assert.equal(fileAgain.id, folder.id, "a file under the folder adds no new epoch");
  const folderAgain = await store.extendSessionPermissionEpoch(
    session.id,
    [{ kind: "directory", path: "/ctx/proj/" }],
    "Duplicate spelling",
  );
  assert.equal(folderAgain.id, folder.id, "a trailing slash on the same folder is already mounted");

  await assert.rejects(
    () => store.extendSessionPermissionEpoch(session.id, [{ path: "   " }], "Malformed"),
    /path is malformed/,
  );

  const capSession = await store.createSession(project.id, "Cap", {}, {}, { allowUnconfiguredModel: true });
  const sixteen = Array.from({ length: 16 }, (_, index) => ({
    kind: "file" as const,
    path: `/ctx/f${index}.txt`,
  }));
  const full = await store.extendSessionPermissionEpoch(capSession.id, sixteen, "Sixteen");
  assert.equal(epochDirectoryMounts(full).length, 16);
  const duplicate = await store.extendSessionPermissionEpoch(
    capSession.id,
    [{ kind: "file", path: "/ctx/f0.txt" }],
    "Duplicate at the cap",
  );
  assert.equal(duplicate.id, full.id);
  await assert.rejects(
    () => store.extendSessionPermissionEpoch(capSession.id, [{ kind: "file", path: "/ctx/f16.txt" }], "Seventeen"),
    /at most 16/,
  );
  assert.equal(epochDirectoryMounts(store.getSessionPermissionEpoch(capSession.id)!).length, 16);
});

test("the stored epoch type keeps the new optional directoryMounts field readable", () => {
  const old: PermissionEpoch = {
    createdAt: "2026-12-22T00:00:00.000Z",
    environmentRevisionId: "system",
    id: "old",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "created before local context",
    secretRefs: [],
    sessionId: "session",
  };
  assert.deepEqual(epochDirectoryMounts(old), []);
});
