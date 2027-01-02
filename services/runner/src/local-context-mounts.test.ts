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
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { accessSync, constants } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  containsServiceAccountHome,
  directoryMountBindArguments,
  isServiceAccountHome,
  resolveDirectoryMounts,
} from "./executor.js";
import {
  homeContextPathDenial,
  isDeniedDirectoryMountRoot,
  type PermissionDirectoryMount,
  type PermissionEpoch,
} from "@sciencediscovery/schema";

/**
 * Context fixtures use the same convention as the D1 suite: a writable root
 * outside the denied trees. The local developer fallback under the user's home
 * is accepted only because the mounts here carry a kind (user-selected
 * context), which is exactly the policy under test. CI provisions
 * /srv/sd-test-mounts; this test does not require it, but prefers it.
 */
function contextScratchRoot(): string {
  const override = process.env.SD_TEST_MOUNT_ROOT;
  if (override) return override;
  if (process.platform !== "win32") {
    for (const shared of ["/srv/sd-test-mounts", "/srv"]) {
      try {
        if (accessSync(shared, constants.W_OK) === undefined) return shared;
      } catch {
        // Not writable here.
      }
    }
  }
  return homedir();
}

function epoch(directoryMounts?: PermissionDirectoryMount[]): PermissionEpoch {
  return {
    createdAt: "2026-12-23T00:00:00.000Z",
    directoryMounts,
    environmentRevisionId: "system-python3-bwrap-v1",
    id: "epoch-context-test",
    mounts: [{ mode: "read-write", source: "workspace" }],
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-context-test",
  };
}

async function withFixture(run: (root: string, dataDir: string, folder: string, file: string) => Promise<void>): Promise<void> {
  const root = contextScratchRoot();
  if (process.platform !== "win32" && isDeniedDirectoryMountRoot(root)) {
    throw new Error(`No usable context scratch root: ${root} is inside a denied mount root`);
  }
  const dataDir = await mkdtemp(join(root, "sd-context-data-"));
  const targets = await mkdtemp(join(root, "sd-context-targets-"));
  try {
    const folder = join(targets, "folder");
    await mkdir(folder);
    const file = join(folder, "notes.txt");
    await writeFile(file, "local context\n");
    await run(root, dataDir, folder, file);
  } finally {
    await rm(targets, { force: true, recursive: true });
    await rm(dataDir, { force: true, recursive: true });
  }
}

describe("user-selected read-only context mounts", () => {
  test("the shared home helper allows documents and refuses the home root, its ancestors and credentials", () => {
    assert.equal(homeContextPathDenial("/home/me", "/home/me"), "the user's home directory itself");
    assert.equal(homeContextPathDenial("/home/me", "/home"), "an ancestor of the user's home directory");
    assert.equal(homeContextPathDenial("/home/me", "/home/me/.ssh"), "the credential location ~/.ssh");
    assert.equal(homeContextPathDenial("/home/me", "/home/me/.ssh/id_ed25519"), "the credential location ~/.ssh");
    assert.equal(homeContextPathDenial("/home/me", "/home/me/.config/gcloud/credentials.db"), "the credential location ~/.config/gcloud");
    assert.equal(homeContextPathDenial("/home/me", "/home/me/.config"), "an ancestor of the credential location ~/.config/gcloud");
    assert.equal(homeContextPathDenial("/home/me", "/home/me/Library"), "an ancestor of the credential location ~/Library/Keychains");
    assert.equal(homeContextPathDenial("/home/me", "/home/me/.ssh2"), undefined);
    assert.equal(homeContextPathDenial("/home/me", "/home/me/.config/other"), undefined);
    assert.equal(homeContextPathDenial("/home/me", "/home/me/Documents"), undefined);
    assert.equal(homeContextPathDenial("/home/me", "/home/me/Documents/data.csv"), undefined);
    assert.equal(homeContextPathDenial("/home/me", "/home/other/Documents/data.csv"), undefined);
  });

  test("a user-selected file is validated, canonicalized and bound read-only at its approved path", async () => {
    await withFixture(async (_root, dataDir, _folder, file) => {
      const canonical = await realpath(file);
      const mounts = await resolveDirectoryMounts(dataDir, {
        permissionEpoch: epoch([{ kind: "file", path: file }]),
      });
      assert.deepEqual(mounts, [{ source: canonical, mountPath: file }]);
      assert.deepEqual(directoryMountBindArguments(mounts), ["--ro-bind", canonical, file]);
      assert.ok(!directoryMountBindArguments(mounts).includes("--bind"));
    });
  });

  test("a user-selected directory is mounted read-only at its approved path", async () => {
    await withFixture(async (_root, dataDir, folder, _file) => {
      const canonical = await realpath(folder);
      const mounts = await resolveDirectoryMounts(dataDir, {
        permissionEpoch: epoch([{ kind: "directory", path: folder }]),
      });
      assert.deepEqual(mounts, [{ source: canonical, mountPath: folder }]);
    });
  });

  test("kind mismatches are refused instead of binding the wrong filesystem object", async () => {
    await withFixture(async (_root, dataDir, folder, file) => {
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { permissionEpoch: epoch([{ kind: "file", path: folder }]) }),
        /is not a file/,
      );
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { permissionEpoch: epoch([{ kind: "directory", path: file }]) }),
        /is not a directory/,
      );
    });
  });

  test("a user-selected file under the user's home is accepted outside credential subtrees", async () => {
    const home = homedir();
    if (process.platform === "win32" || !home || isDeniedDirectoryMountRoot(home)) return;
    const dataDir = await mkdtemp(join(home, "sd-context-home-data-"));
    const targetDir = await mkdtemp(join(home, "sd-context-home-"));
    try {
      const file = join(targetDir, "home-document.txt");
      await writeFile(file, "home context\n");
      const mounts = await resolveDirectoryMounts(dataDir, {
        permissionEpoch: epoch([{ kind: "file", path: file }]),
      });
      assert.equal(mounts.length, 1);
      assert.equal(mounts[0]?.source, await realpath(file));
      assert.equal(mounts[0]?.mountPath, file);
    } finally {
      await rm(targetDir, { force: true, recursive: true });
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  test("agent-requested directory grants keep D1's whole service-account-home refusal", async () => {
    const home = homedir();
    if (process.platform === "win32" || !home || home === "/" || isDeniedDirectoryMountRoot(home)) return;
    await withFixture(async (_root, dataDir) => {
      assert.equal(isServiceAccountHome(home), true);
      assert.equal(containsServiceAccountHome(dirname(home)), true);
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { permissionEpoch: epoch([{ path: home }]) }),
        /service account's home tree/,
      );
    });
  });
});
