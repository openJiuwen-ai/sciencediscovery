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

/**
 * Best-effort removal of a test's own temporary data directory (#2365).
 *
 * The directory a case gives the API is exclusive to that case (`mkdtemp`), so a
 * leftover is a cleanup problem, never the case's result. Before this helper a
 * failed `rm` inside an `after` hook failed the case — and with it the whole ST
 * job — even though every assertion had passed, which is how an `ENOTEMPTY`
 * caused by a late write turned into "this PR is red for unrelated reasons".
 *
 * Two rules this helper keeps:
 *
 * - It never throws, and a final failure is a `warn` that names the directory
 *   left behind, so a leftover stays visible instead of accumulating silently.
 * - It never hides why: a `catch {}` around `rm` would lose the diagnosis, so the
 *   error's code and message are part of the warning. The real fix for a
 *   leftover is `closeApiServer()` not writing after it returns (see
 *   `data-dir-quiet.ts`, the quiet-period assertion), not a longer retry.
 *
 * It is not a replacement for a repository-wide migration of every
 * `rm(dir, { recursive: true })`: apply it where a real server wrote into the
 * directory, which is where an `ENOTEMPTY` can come from.
 */
import { rm } from "node:fs/promises";

export interface CleanupTempDirOptions {
  /** Retries Node performs itself for `EBUSY`/`ENOTEMPTY`/`EPERM`... Keep the
   *  default small: retries cover a transient handle, not a live writer. */
  maxRetries?: number;
  /** Milliseconds between those retries. */
  retryDelay?: number;
  /** Label used in the warning, when the caller has a better name than the path. */
  label?: string;
  /** Receives the warning instead of `console.warn`; a test seam. */
  warn?: (message: string) => void;
  /** Removes the directory; defaults to `fs.rm`. A test seam for the failure
   *  path, so the warn-and-leave behaviour is exercised without depending on a
   *  filesystem that refuses to delete something. */
  remove?: (directory: string, options: { force: boolean; maxRetries: number; recursive: boolean; retryDelay: number }) => Promise<void>;
}

/**
 * Remove one test-owned temporary directory, and report whether it is gone.
 *
 * `true` means removed. `false` means it is still there and was warned about;
 * callers must not turn that into a failed assertion.
 */
export async function cleanupTempDir(directory: string, options: CleanupTempDirOptions = {}): Promise<boolean> {
  const remove = options.remove ?? rm;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  try {
    await remove(directory, {
      force: true,
      maxRetries: options.maxRetries ?? 10,
      recursive: true,
      retryDelay: options.retryDelay ?? 100,
    });
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    const message = error instanceof Error ? error.message : String(error);
    const name = options.label ? `${options.label} (${directory})` : directory;
    warn(`cleanupTempDir: left ${name} behind instead of failing the case (${code}: ${message})`);
    return false;
  }
}
