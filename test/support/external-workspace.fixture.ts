// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * `os.tmpdir()` cannot be the base for a folder the external-workspace rules
 * judge, and on macOS that is the whole failure: the platform's temp directory
 * is `/var/folders/...`, whose real path is `/private/var/folders/...`. The
 * store refuses anything under `/private` as a sensitive root
 * (`services/api/src/store/external-workspace.ts`), and the Runner refuses a
 * grant whose `realpath` differs from the path it was given
 * (`assertExternalWorkspaceGrant` in `services/runner/src/executor.ts`). Both
 * refusals are by design for a real user's folder, so the fixtures — not the
 * product — must hand out a folder that is a real path of its own.
 *
 * The base is the checkout's ignored `.tmp` (`.gitignore`), reached from this
 * module so it does not depend on the working directory a package's own test
 * command runs from. The folder is removed when the test ends.
 */
const CHECKOUT_TMP = fileURLToPath(new URL("../../.tmp/", import.meta.url));

/**
 * A fresh, empty folder that is a canonical path outside `os.tmpdir()`. Use it
 * for an external Project folder and for a data directory the rules compare
 * against one. It is removed in `context.after` unless `cleanup: false` says
 * the caller owns the removal with `removeCanonicalFolder`.
 */
export async function createCanonicalFolder(
  context: TestContext,
  prefix = "external-workspace-",
  options: { cleanup?: boolean } = {},
): Promise<string> {
  await mkdir(CHECKOUT_TMP, { recursive: true });
  const base = await realpath(CHECKOUT_TMP);
  const folder = await mkdtemp(join(base, prefix));
  // `node:test` runs `after` hooks in registration order, so a hook registered
  // here runs before any hook the case registers later. A case that must close
  // something before the folder goes away passes `cleanup: false` and owns one
  // hook in its own order.
  if (options.cleanup !== false) context.after(() => removeCanonicalFolder(folder));
  // The pin: these cases are only meaningful while the folder is its own real
  // path and outside the temp directory. Reverting the base to `tmpdir()`
  // therefore fails here on Linux too, instead of staying invisible until
  // somebody runs the files on a Mac, which no CI profile does.
  assert.equal(await realpath(folder), folder,
    `external workspace fixture must hand out a canonical folder, not one reached through a symlink: ${folder}`);
  const tempRoot = await realpath(tmpdir());
  assert.ok(folder !== tempRoot && !folder.startsWith(`${tempRoot}${sep}`),
    `external workspace fixture must stay outside os.tmpdir(): ${folder} is under ${tempRoot}`);
  return folder;
}

/** Remove a folder handed out with `cleanup: false`. */
export function removeCanonicalFolder(folder: string): Promise<void> {
  return rm(folder, { recursive: true, force: true });
}
