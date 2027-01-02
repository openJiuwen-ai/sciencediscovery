// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Roots that are user-chosen external Project folders, recorded under the
 * application data directory so every process (API and local Runner) can tell
 * an external root from an application-managed workspace without consulting
 * the catalog.
 *
 * The marker is what lets workspace versioning stay out of the user's folder:
 * an external root never gets a whole-tree baseline or a committed snapshot,
 * and its coordination files live in the data directory rather than beside the
 * folder the user chose.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function externalWorkspaceRegistryDir(dataDir: string): string {
  return join(dataDir, ".external-workspaces");
}

function markerPath(dataDir: string, canonical: string): string {
  return join(externalWorkspaceRegistryDir(dataDir), `${createHash("sha256").update(canonical).digest("hex")}.json`);
}

function coordinationMarkerPath(dataDir: string, canonical: string): string {
  return join(dataDir, ".workspace-coordination", createHash("sha256").update(canonical).digest("hex"));
}

/** Record `root` as a user-chosen external workspace. Idempotent. */
export async function markExternalWorkspaceRoot(dataDir: string, root: string): Promise<string> {
  const canonical = await realpath(root);
  const directory = externalWorkspaceRegistryDir(dataDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(markerPath(dataDir, canonical), `${JSON.stringify({ root: canonical })}\n`, { mode: 0o600 });
  return canonical;
}

/** Forget a marker; used when a Project stops pointing at the folder. */
export async function unmarkExternalWorkspaceRoot(dataDir: string, root: string): Promise<void> {
  const canonical = await realpath(root).catch(() => root);
  await rm(markerPath(dataDir, canonical), { force: true });
}

/** True when this exact canonical root was recorded as an external workspace. */
export async function isExternalWorkspaceRoot(dataDir: string, root: string): Promise<boolean> {
  const canonical = await realpath(root).catch(() => undefined);
  if (!canonical) return false;
  try {
    const record = JSON.parse(await readFile(markerPath(dataDir, canonical), "utf8")) as { root?: unknown };
    return record.root === canonical;
  } catch {
    return false;
  }
}

/**
 * Drop stale coordination for a folder that is being newly assigned to a
 * Project. Only safe when no other Project uses the root and it is not the
 * current root of this Project; the caller enforces both.
 */
export async function resetExternalWorkspaceCoordination(dataDir: string, root: string): Promise<void> {
  const canonical = await realpath(root);
  await rm(coordinationMarkerPath(dataDir, canonical), { recursive: true, force: true });
}
