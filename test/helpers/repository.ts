// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Repository root, derived from this file's URL rather than from
 * `process.cwd()`.
 *
 * The tagged harness runs a package-local suite (`services/*`, `packages/*`,
 * `apps/*`) with the package directory as its working directory, exactly as
 * that package's own `pnpm test` does. A system test that also drives a
 * sibling process therefore may not read a repository path off the cwd: the
 * same `resolve("services/api/src/server.ts")` means the repository root in
 * one harness and `<package>/services/api/src/server.ts` in the other.
 */
export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** An absolute repository path, for the children those tests start. */
export function repositoryPath(...segments: string[]): string {
  return resolve(repositoryRoot, ...segments);
}

/** The same path as a file URL, for an ES module specifier in generated code. */
export function repositoryUrl(...segments: string[]): string {
  return pathToFileURL(repositoryPath(...segments)).href;
}
