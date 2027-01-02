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
import { accessSync, constants, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import {
  assertSingleWorkspaceMount,
  buildSandboxLaunch,
  containsServiceAccountHome,
  DENIED_DIRECTORY_MOUNT_ROOTS,
  DENIED_DIRECTORY_MOUNT_ROOT_ALIASES,
  directoryMountBindArguments,
  directoryMountsKeyOf,
  isServiceAccountHome,
  resolveDirectoryMounts,
} from "./executor.js";
import { containsDeniedDirectoryMountRoot, DENIED_DIRECTORY_MOUNT_ROOTS as SCHEMA_ROOTS, DENIED_DIRECTORY_MOUNT_ROOT_ALIASES as SCHEMA_ALIASES, isDeniedDirectoryMountRoot, isReservedSandboxMountPath,
  type PermissionDirectoryMount, type PermissionEpoch } from "@sciencediscovery/schema";

/**
 * Why a scratch root needs choosing at all: every fixture directory this
 * suite creates is also passed through resolveDirectoryMounts, so the root
 * must lie outside every guard tree the resolver enforces — denied roots
 * (/etc, /var, ...), sandbox-reserved subtrees (/tmp, /workspace, ...) and
 * the service account's home (hosted CI checks out under $HOME). Each
 * candidate is checked with the same predicates, in the same order, as
 * validatedDirectoryMount checks a real mount, so a root that could only
 * fail later — as a run of confusing per-fixture errors — is refused here
 * with one actionable message instead.
 *
 * SD_TEST_MOUNT_ROOT is fail-closed: an explicit value is a declaration
 * about where the fixtures must live, so an invalid one is refused with
 * its reason (CONTRIBUTING promises exactly that) and no other candidate
 * is tried. Without it, candidates in order: /srv/sd-test-mounts (the
 * documented convention CI and a dev box both provision), /srv (a
 * container root can write it), /Users/Shared on macOS (os.tmpdir()
 * realpaths under the denied /private tree there), and os.tmpdir() —
 * which is only accepted where it actually passes. On win32 the POSIX
 * guards cannot match Windows paths, so tmpdir() always passes and the
 * behaviour is unchanged (provider "none" never resolves POSIX mounts).
 */
function scratchRootProblem(candidate: string): string | undefined {
  if (!candidate || candidate.includes("\0")) return "not a usable path";
  if (!isAbsolute(candidate)) return "not an absolute path";
  const collapsed = candidate.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  if (collapsed.split("/").some((segment) => segment === "." || segment === "..")) {
    return `relative segments in ${collapsed}`;
  }
  if (isReservedSandboxMountPath(collapsed)) {
    return `${collapsed} is inside a sandbox-reserved subtree (/tmp, /workspace, ...)`;
  }
  let real: string;
  try {
    real = realpathSync(collapsed);
  } catch (error) {
    return `cannot resolve ${collapsed} (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }
  if (isDeniedDirectoryMountRoot(real)) {
    return `${real} is inside a denied root (/etc, /var, /usr, ...)`;
  }
  if (isServiceAccountHome(real)) {
    return `${real} is inside the service account's home tree`;
  }
  try {
    accessSync(real, constants.W_OK);
  } catch {
    return `${real} is not writable`;
  }
  return undefined;
}

function scratchRoot(): string {
  const candidates: string[] = [];
  // The override is fail-closed, exactly as CONTRIBUTING promises: an
  // explicit value is a declaration about where the fixtures must live, so
  // an invalid one is refused with its reason instead of being silently
  // swapped for some other candidate the operator never asked for.
  const override = process.env.SD_TEST_MOUNT_ROOT;
  if (override) {
    const problem = scratchRootProblem(override);
    if (problem) {
      throw new Error(
        `SD_TEST_MOUNT_ROOT is not a usable scratch root for the D1 mount suite: ${problem}. `
          + "Point it at a writable directory outside the denied roots, the reserved sandbox paths and your home, "
          + "or unset it and provision /srv/sd-test-mounts the way CI does.",
      );
    }
    return override;
  }
  if (process.platform === "darwin") candidates.push("/Users/Shared");
  if (process.platform !== "win32") {
    // The CI-convention root is what a dev box provisions too (see the
    // message below and CONTRIBUTING), so it is probed before /srv itself:
    // a non-root developer can own /srv/sd-test-mounts while /srv stays
    // root-owned. A host where neither is writable (EACCES) or missing
    // (ENOENT) skips the probe; the remaining candidates still apply.
    for (const shared of ["/srv/sd-test-mounts", "/srv"]) {
      try {
        if (accessSync(shared, constants.W_OK) === undefined) candidates.push(shared);
      } catch {
        // Not writable here.
      }
    }
  }
  candidates.push(tmpdir());
  const failures: string[] = [];
  for (const candidate of candidates) {
    const problem = scratchRootProblem(candidate);
    if (!problem) return candidate;
    failures.push(problem);
  }
  throw new Error(
    `No usable scratch root for the D1 mount suite on this host. Tried: ${failures.join("; ")}. `
      + "Provision one the way CI does (sudo mkdir -p /srv/sd-test-mounts && sudo chown \"$(id -un)\" /srv/sd-test-mounts) "
      + "or point SD_TEST_MOUNT_ROOT at any writable directory outside the denied roots, the reserved sandbox paths and your home.",
  );
}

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
  test("both layers share one denied-root policy: the Runner re-exports the schema trees", () => {
    // The API consent gate imports the same schema constants, so this pins
    // the two layers to one list; a root added on one side alone would
    // make the test fail on the other.
    assert.equal(DENIED_DIRECTORY_MOUNT_ROOTS, SCHEMA_ROOTS);
    assert.equal(DENIED_DIRECTORY_MOUNT_ROOT_ALIASES, SCHEMA_ALIASES);
    assert.ok(isDeniedDirectoryMountRoot("/private"));
    assert.ok(isDeniedDirectoryMountRoot("/private/etc/ssh"));
    assert.ok(isDeniedDirectoryMountRoot("/etc/ssh"));
    assert.ok(!isDeniedDirectoryMountRoot("/data/reports"));
    assert.ok(!isDeniedDirectoryMountRoot("/privateer"));
  });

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

  test("an invalid SD_TEST_MOUNT_ROOT is refused, never silently swapped for another candidate", () => {
    // CONTRIBUTING promises the override is fail-closed; this pins it. The
    // probe would otherwise find /srv/sd-test-mounts or /srv on this host
    // and pass, which is exactly the silent swap the docs rule out.
    const previous = process.env.SD_TEST_MOUNT_ROOT;
    try {
      process.env.SD_TEST_MOUNT_ROOT = "/tmp/d1-fixtures";
      assert.throws(() => scratchRoot(), (error: unknown) =>
        error instanceof Error && /SD_TEST_MOUNT_ROOT is not a usable scratch root/.test(error.message)
          && /sandbox-reserved subtree/.test(error.message));
    } finally {
      if (previous === undefined) delete process.env.SD_TEST_MOUNT_ROOT;
      else process.env.SD_TEST_MOUNT_ROOT = previous;
    }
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
    const dataDir = await mkdtemp(join(scratchRoot(), "d1-mount-"));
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
    const dataDir = await mkdtemp(join(scratchRoot(), "d1-mount-"));
    try {
      const real = await mkdtemp(join(scratchRoot(), "d1-target-"));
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
    const dataDir = await mkdtemp(join(scratchRoot(), "d1-mount-"));
    try {
      const real = await mkdtemp(join(scratchRoot(), "d1-target-"));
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
    const dataDir = await mkdtemp(join(scratchRoot(), "d1-mount-"));
    try {
      const base = { permissionEpoch: epoch([{ mode: "read-write", source: "workspace" }]) };
      // Paths that exist on every POSIX host — Linux and macOS alike — and are
      // NOT sandbox-reserved, so the refusal proves the sensitive-root guard
      // fired rather than the target being missing or the path reserved. On
      // macOS /var realpaths under the denied /private tree, which the alias
      // list refuses with the same sensitive-root message. /usr and /var are
      // asserted separately below precisely because the reserved-path guard
      // fires first for /usr.
      if (process.platform !== "win32") {
        for (const sensitive of ["/etc", "/etc/ssh", "/var", "/var/log"]) {
          await assert.rejects(
            () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: sensitive }] }),
            (error: unknown) => error instanceof Error && /sensitive root/.test(error.message),
            `${sensitive} must be refused as a sensitive root, not as a missing target`,
          );
        }
      }
      // The macOS alias parent itself: /private backs /private/etc and
      // /private/var, so a grant of the parent reaches both denied trees.
      if (process.platform === "darwin") {
        await assert.rejects(
          () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: "/private" }] }),
          (error: unknown) => error instanceof Error && /sensitive root/.test(error.message),
        );
      }
      // The service account's home tree, whatever it is on this host: a
      // mount of the home itself must be refused before the bind. Skipped
      // when the home is itself inside a denied root (root's /root): the
      // root guard fires first there and the home guard is unreachable.
      if (process.platform !== "win32" && homedir() && homedir() !== "/" && !isDeniedDirectoryMountRoot(homedir())) {
        await assert.rejects(
          () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: homedir() }] }),
          (error: unknown) => error instanceof Error && /service account's home tree/.test(error.message),
          `${homedir()} must be refused as the service account's home`,
        );
      }
      // Reserved mount paths fire before realpath: /usr and /var are denied
      // roots AND (only /usr) sandbox-reserved, so their refusal message is
      // the reserved-path one on every POSIX host — an equally real guard.
      if (process.platform !== "win32") {
        for (const reserved of ["/usr", "/usr/bin"]) {
          await assert.rejects(
            () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: reserved }] }),
            (error: unknown) => error instanceof Error && /sandbox-reserved path/.test(error.message),
            `${reserved} must be refused as a reserved mount path`,
          );
        }
      }
      // Descendants of denied roots are refused on every host that has the
      // root at all; on win32 the realpath ENOENT still rejects.
      for (const sensitive of ["/var/lib/docker", "/run/secrets", "/private/etc/ssh", "/private/var/lib"]) {
        await assert.rejects(
          () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: sensitive }] }),
          /does not exist|sensitive root|sandbox-reserved path|service account's home|overlaps the Runner data directory/,
          `${sensitive} must be refused`,
        );
      }
      // The mount path is where the sandbox sees the bind, so a reserved root
      // or anything under one can never be an approved path — /workspace/sub
      // would shadow the workspace subtree the launch owns.
      for (const reserved of ["/workspace", "/workspace/sub", "/tmp", "/tmp/x", "/skills/pkg", "/dev"]) {
        await assert.rejects(
          () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: reserved }] }),
          /does not exist|sandbox-reserved path|sensitive root|service account's home|overlaps the Runner data directory/,
          `${reserved} must never be an approved mount path`,
        );
      }
      // Relative segments in the approved path would let a caller bypass the
      // API gate (/data/../workspace) and reach a reserved subtree.
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: `${dataDir}/../workspace` }] }),
        /relative segments/,
      );
      // The Runner is the final guard, so it enforces the card limits too: a
      // request that never went through the consent gate must not get a mount
      // the card could not have stated. MAX_PATH bounds the description.
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: `/${"a".repeat(1024)}` }] }),
        new RegExp(`longer than 1024 characters`),
      );
      // And the characters that would let a card read as a different sentence.
      for (const spoofing of [`${dataDir}/re\nports`, `${dataDir}/re\u2028ports`, `${dataDir}/re\u202eports`]) {
        await assert.rejects(
          () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: spoofing }] }),
          /control characters/,
          `${JSON.stringify(spoofing)} must be refused by the final guard`,
        );
      }      // The data dir itself and a child of it are both refused: the workspace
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
      const many = Array.from({ length: 17 }, (_, index) => ({ path: `${join(scratchRoot(), `definitely-missing-${index}`)}` }));
      await assert.rejects(
        () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: many }),
        /At most 16 host directory mounts/,
      );
    } finally {
      await rm(dataDir, { force: true, recursive: true });
    }
  });

  test("refuses a target that contains a protected tree, not only one inside it", async () => {
    // The guards above ask whether the target is equal to or below a
    // protected root. A mount whose realpath is an ANCESTOR of one re-exposes
    // the whole tree — /home binds /home/<acct>/.ssh just as surely as
    // /home/<acct> does — and the API never canonicalizes, so a symlink
    // hiding that realpath passes the card. The data-dir check next to these
    // guards already rejects both directions; these two did not.
    const dataDir = await mkdtemp(join(scratchRoot(), "d1-ancestor-"));
    try {
      const base = { permissionEpoch: epoch([{ mode: "read-write", source: "workspace" }]) };
      if (process.platform === "darwin") {
        // /System is not itself denied, but /System/Volumes/Data is: a grant
        // of the parent reaches the denied data volume. Only macOS has the
        // path, so elsewhere the realpath refusal fires first and the message
        // would be the missing-target one.
        await assert.rejects(
          () => resolveDirectoryMounts(dataDir, { ...base, directoryMounts: [{ path: "/System" }] }),
          (error: unknown) => error instanceof Error && /contains a sensitive root/.test(error.message),
          "/System contains /System/Volumes/Data, which the alias list denies",
        );
      }
      // The predicates themselves, host-independently. A scratch parent with a
      // symlinked child named after a denied root would need the realpath to
      // land on the root, which cannot be created per-test; the ancestor
      // relation is asserted directly instead.
      // The predicate is host-independent: the alias list is not
      // platform-gated, so /System contains /System/Volumes/Data everywhere,
      // even where that volume does not exist (the realpath then fails first).
      assert.equal(containsDeniedDirectoryMountRoot("/System"), true, "/System contains the data-volume alias");
      assert.equal(containsDeniedDirectoryMountRoot("/etc"), false, "a denied root is refused by the inside-it guard");
      assert.equal(containsDeniedDirectoryMountRoot("/"), false, "every denial is under /, so / would match everything");
      assert.equal(containsDeniedDirectoryMountRoot("/data/reports"), false);
      assert.equal(containsServiceAccountHome("/"), false);
      const home = homedir();
      if (process.platform !== "win32" && home && home !== "/" && isAbsolute(home)) {
        // The home itself is the inside-it case, not this one. Its parent is
        // the ancestor case — unless the home sits directly under / (root's
        // /root), where the parent is / and the predicate declines.
        assert.equal(containsServiceAccountHome(home), false, "the home itself is the inside-it case");
        const parent = dirname(home);
        if (parent !== "/") assert.equal(containsServiceAccountHome(parent), true, `${parent} contains ${home}`);
      }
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

describe("persistent manager mount-set identity (D1)", () => {
  test("directoryMountsKeyOf is a stable identity for validated mounts, not the array's string form", () => {
    // The resident managers compare the key computed for a request with the
    // key stored when the sandbox started. Building either side from the
    // object array itself yields "[object Object]" for every non-empty set
    // and makes reuse fail its identity check; both sides must come from
    // directoryMountsKeyOf.
    const mounts = [
      { source: "/real/datasets", mountPath: "/data/reports" },
      { source: "/real/other", mountPath: "/mnt/other" },
    ];
    const key = directoryMountsKeyOf(mounts);
    assert.equal(key, "/real/datasets->/data/reports\n/real/other->/mnt/other");
    assert.ok(!key.includes("[object Object]"));
    // Same set in a new array object compares equal; a different set does not.
    assert.equal(directoryMountsKeyOf(mounts.map((m) => ({ ...m }))), key);
    assert.notEqual(directoryMountsKeyOf([{ source: "/real/datasets", mountPath: "/data/reports" }]), key);
    assert.equal(directoryMountsKeyOf([]), "");
  });
});
