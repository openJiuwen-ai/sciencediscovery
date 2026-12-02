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
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertSingleWorkspaceMount,
  buildSandboxLaunch,
  directoryMountBindArguments,
  resolveDirectoryMounts,
} from "./executor.js";
import type { PermissionDirectoryMount, PermissionEpoch } from "@sciencediscovery/schema";

/** Minimal epoch for the mount invariants; directoryMounts is the D1 extra. */
function epoch(mounts: PermissionEpoch["mounts"], directoryMounts?: PermissionDirectoryMount[]): PermissionEpoch {
  return {
    createdAt: "2026-12-02T00:00:00.000Z",
    directoryMounts,
    environmentRevisionId: "system-python3-bwrap-v1",
    id: "epoch-test",
    mounts,
    networkPolicy: "none",
    reason: "test",
    secretRefs: [],
    sessionId: "session-test",
  };
}

describe("directory mount validation (D1)", () => {
  test("bind arguments mount every validated source read-only at its approved path", () => {
    assert.deepEqual(
      directoryMountBindArguments([
        { source: "/real/a", mountPath: "/approved/a" },
        { source: "/real/b", mountPath: "/approved/b" },
      ]),
      ["--ro-bind", "/real/a", "/approved/a", "--ro-bind", "/real/b", "/approved/b"],
    );
    assert.deepEqual(directoryMountBindArguments([]), []);
  });

  test("assertSingleWorkspaceMount keeps the one-rw-workspace invariant and allows extra read-only host mounts", () => {
    const workspace = [{ mode: "read-write" as const, source: "workspace" as const }];
    assert.doesNotThrow(() => assertSingleWorkspaceMount(epoch(workspace), "test"));
    assert.doesNotThrow(() => assertSingleWorkspaceMount(epoch(workspace, [{ path: "/data/reports" }]), "test"));
    // The old hard rule's failure modes still fail.
    assert.throws(() => assertSingleWorkspaceMount(epoch([]), "test"), /exactly one read-write workspace mount/);
    assert.throws(() => assertSingleWorkspaceMount(
      epoch([...workspace, { mode: "read-write" as const, source: "workspace" as const }]), "test"),
      /exactly one read-write workspace mount/);
    assert.throws(() => assertSingleWorkspaceMount(
      epoch([{ mode: "read-only" as const, source: "workspace" as const }]), "test"),
      /exactly one read-write workspace mount/);
  });

  test("an epoch without directoryMounts resolves to no extra mounts (old-epoch compat)", async () => {
    const mounts = await resolveDirectoryMounts("/nonexistent-data", {
      permissionEpoch: epoch([{ mode: "read-write", source: "workspace" }]),
    });
    assert.deepEqual(mounts, []);
  });

  test("rejects missing paths, files and symlink targets that do not resolve to directories", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "d1-mount-"));
    try {
      const file = join(dataDir, "plain-file");
      await writeFile(file, "x");
      const request = {
        permissionEpoch: epoch([{ mode: "read-write", source: "workspace" }]),
        directoryMounts: [{ path: join(dataDir, "missing") }],
      };
      await assert.rejects(() => resolveDirectoryMounts(dataDir, request), /does not exist/);

      request.directoryMounts = [{ path: file }];
      await assert.rejects(() => resolveDirectoryMounts(dataDir, request), /not a directory/);
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  test("realpath canonicalizes the source, dedupes by approved path and merges epoch plus request mounts", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "d1-mount-"));
    try {
      const real = await mkdtemp(join(tmpdir(), "d1-target-"));
      try {
        // A symlink to the same directory: the request names the link, the
        // epoch names the target, and the result must bind the realpath at
        // the approved (requested) path. Creating symlinks needs elevated
        // privileges on Windows hosts; where the fixture cannot be built, the
        // same duplicate path in both lists still proves the merge dedupes.
        let textualDuplicate = false;
        const link = join(dataDir, "link");
        try {
          await symlink(real, link);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
          textualDuplicate = true;
        }
        const request = textualDuplicate
          ? { permissionEpoch: epoch([{ mode: "read-write", source: "workspace" }], [{ path: real }]),
              directoryMounts: [{ path: real }, { path: real }] }
          : { permissionEpoch: epoch([{ mode: "read-write", source: "workspace" }], [{ path: real }]),
              directoryMounts: [{ path: link }, { path: real }] };
        const mounts = await resolveDirectoryMounts(dataDir, request);
        if (textualDuplicate) {
          assert.deepEqual(mounts, [{ source: real, mountPath: real }]);
        } else {
          // The epoch's real path is first (source and mountPath both real);
          // the request's link collapses onto the same approved path as real
          // only when link textually equals real, otherwise it is a distinct
          // approved path for the same source — an honest second mount the
          // resolver keeps. But here epoch used real and request used link:
          // the dedupe is by mountPath, so both survive unless equal.
          assert.ok(mounts.length >= 1);
          assert.ok(mounts.every((mount) => mount.source === real));
          assert.ok(mounts.some((mount) => mount.mountPath === real));
          assert.ok(mounts.some((mount) => mount.mountPath === link));
        }
      } finally {
        await rm(real, { force: true, recursive: true });
      }
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  test("a symlinked approval binds the realpath at the approved path", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "d1-mount-"));
    try {
      const real = await mkdtemp(join(tmpdir(), "d1-target-"));
      try {
        const link = join(dataDir, "approved-link");
        try {
          await symlink(real, link);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EPERM") {
            return; // Windows symlink privilege: the pinned policy cannot be probed here.
          }
          throw error;
        }
        const mounts = await resolveDirectoryMounts(dataDir, {
          permissionEpoch: epoch([{ mode: "read-write", source: "workspace" }]),
          directoryMounts: [{ path: link }],
        });
        // The card approved `link`; the sandbox must see the bind exactly
        // there, while the bound source is the canonical target.
        assert.deepEqual(mounts, [{ source: real, mountPath: link }]);
      } finally {
        await rm(real, { force: true, recursive: true });
      }
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  test("refuses the sensitive roots, data-dir overlap and more than 16 mounts", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "d1-mount-"));
    try {
      const base = { permissionEpoch: epoch([{ mode: "read-write", source: "workspace" }]) };
      for (const sensitive of ["/etc", "/etc/ssh", "/root", "/root/.ssh", "/var/lib", "/usr", "/var", "/run/secrets", "/private/etc/ssh", "/private/var/lib"]) {
        // These roots exist on POSIX; on win32 realpath throws ENOENT first,
        // which still rejects — assert the rejection message either way.
        // Descendants (/etc/ssh, /root/.ssh, /var/lib) are the credential read
        // the root refusal exists to stop, and the /private/* forms cover the
        // macOS realpath aliases.
        await assert.rejects(
          () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: sensitive }] }),
          /does not exist|sensitive root|sandbox-reserved path|service account's home|overlaps the Runner data directory/,
          `${sensitive} must be refused`,
        );
      }
      // The data dir itself and a child of it are both refused: the workspace
      // mounts already cover the authorized trees, and a parent of it would
      // re-expose secrets.
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: dataDir }] }),
        /overlaps the Runner data directory/,
      );
      const child = join(dataDir, "projects");
      await mkdir(child, { recursive: true });
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: child }] }),
        /overlaps the Runner data directory/,
      );
      // 17 distinct nonexistent paths: the count cap fires before any
      // filesystem probing matters.
      const many = Array.from({ length: 17 }, (_, index) => ({ path: `/tmp/definitely-missing-${index}` }));
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: many }),
        /At most 16 host directory mounts/,
      );
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });
});

describe("sandbox launch with host directory mounts (D1)", () => {
  function launch(directoryBinds?: Array<{ source: string; mountPath: string }>) {
    return buildSandboxLaunch({
      chdir: "/workspace",
      ...(directoryBinds?.length ? { directoryBinds } : {}),
      disableUserns: true,
      environmentBinds: [],
      hostInterpreterMasks: [],
      hostRuntimeSupport: { bindArgs: [], env: {} },
      language: "python",
      pathEnv: "/usr/bin",
      procMode: "new",
      workspaceBindArgs: ["--bind", "/data/workspace", "/workspace"],
    });
  }

  test("injects --ro-bind pairs for validated mounts, never shadowing /workspace", () => {
    const args = launch([
      { source: "/data/reports", mountPath: "/data/reports" },
      { source: "/real/datasets", mountPath: "/mnt/datasets" },
    ]).args;
    const flat = args.join(" ");
    assert.ok(flat.includes("--ro-bind /data/reports /data/reports"));
    assert.ok(flat.includes("--ro-bind /real/datasets /mnt/datasets"));
    // Never a writable --bind for a host directory.
    assert.ok(!flat.includes("--bind /data/reports"));
    // The directory mounts land after the workspace bind (whose target is
    // /workspace), so a host directory can never shadow the workspace.
    const workspaceBind = args.indexOf("/workspace");
    const directoryBind = args.indexOf("/data/reports");
    assert.ok(workspaceBind >= 0 && directoryBind > workspaceBind);
    // Isolation is untouched: everything the baseline asserts still holds.
    assert.ok(args.includes("--unshare-all"));
    assert.ok(args.includes("--cap-drop"));
    assert.ok(args.includes("--seccomp"));
  });

  test("an empty mount list leaves the launch arguments byte-identical", () => {
    assert.deepEqual(launch().args, launch([]).args);
    assert.deepEqual(launch().args, launch(undefined).args);
  });
});
