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
 * The bounded quiet-period assertion for `closeApiServer()` (#2365).
 *
 * A data directory is "quiet" once the server that owned it has been closed: no
 * later write may recreate a file or a directory there, because the caller's
 * next step is usually `rm(dataDir, { recursive: true })`. When a write lands
 * between the two, `rm` fails with `ENOTEMPTY` (or `ENOENT` for a
 * write-temp-then-rename caught between its steps) and the case goes red even
 * though its assertions passed — the ST flake this file exists to catch.
 *
 * The check observes the filesystem rather than trusting the teardown:
 *
 * - a recursive `fs.watch` records the paths the process touched, and
 * - a before/after snapshot of every file's size and mtime proves a write
 *   happened even when the notification describing it arrives late (inotify
 *   callbacks are delivered on the event loop, so an event can be reported
 *   after the window it belongs to).
 *
 * The window is the assertion, not a delay that hides a race: the caller marks
 * the moment `closeApiServer()` returned and this file checks that nothing was
 * written in the `windowMs` that follows. A violation names the paths and, for
 * the operational log under `logs/`, appends the log lines written inside the
 * window — those lines name the writer (`mcp_connection_started`,
 * `mcp_catalog_loaded`, …), which is what a person needs to find the code that
 * is still writing.
 *
 * The window is bounded on purpose. A longer wait only makes a race rarer; the
 * fix for a writer that wakes up seconds after `ready` is to cancel it in
 * teardown, which the regression case in
 * `services/api/src/mcp/catalog-shutdown-st.test.ts` pins with a window that
 * covers that entire delay.
 */
import { closeSync, openSync, readFileSync, readdirSync, readSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

/** Default measurement window. Keep it at a few hundred milliseconds: long
 *  enough for the process to be scheduled and for a pending fire-and-forget
 *  promise to run, short enough that a suite of cases stays cheap. */
export const DEFAULT_QUIET_WINDOW_MS = 300;

interface SnapshotEntry {
  modified: number;
  size: number;
}

/** Synchronous on purpose: the snapshot must be taken on the same turn as the
 *  caller's `markQuiet()`, or a write between the two would be missed. Test data
 *  directories hold hundreds of files at most, so this costs milliseconds. */
function snapshot(dataDir: string): Map<string, SnapshotEntry> {
  const files = new Map<string, SnapshotEntry>();
  const walk = (directory: string): void => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      try {
        const details = statSync(path);
        files.set(path.slice(dataDir.length + 1), { modified: details.mtimeMs, size: details.size });
      } catch {
        // A file removed between readdir and stat is reported as removed by the
        // next snapshot, which is exactly how a recreated-then-deleted file looks.
      }
    }
  };
  walk(dataDir);
  return files;
}

/** The lines appended to one file after `offset`, without reading the whole file
 *  again when nothing was appended. */
function appendedLines(path: string, offset: number): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = statSync(path).size;
    if (size <= offset) return [];
    const buffer = Buffer.alloc(size - offset);
    readSync(fd, buffer, 0, buffer.length, offset);
    return buffer.toString("utf8").split("\n").filter((line) => line.trim().length > 0);
  } catch {
    // An unreadable log is not the verdict; the snapshot diff already is.
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface DataDirQuietWatch {
  /** Everything written from now on counts as "after close". Call it on the
   *  line that follows `await closeApiServer(server)`. */
  markQuiet(): void;
  /** Wait `windowMs` and fail, naming the writer, if the directory was written
   *  to after `markQuiet()`. Resolves when it stayed quiet. */
  assertQuiet(windowMs?: number): Promise<void>;
  /** Stop watching. Always safe to call, also after a failed assertion. */
  stop(): void;
}

export interface DataDirQuietOptions {
  /** How many offending paths / log lines the failure message lists. */
  limit?: number;
}

interface Change {
  description: string;
  path: string;
}

/**
 * Watch `dataDir` for writes, then assert it stays silent after a close.
 *
 * ```ts
 * const quiet = watchDataDirQuiet(root);
 * await closeApiServer(server);
 * quiet.markQuiet();
 * await quiet.assertQuiet();   // 300 ms
 * ```
 */
export function watchDataDirQuiet(dataDir: string, options: DataDirQuietOptions = {}): DataDirQuietWatch {
  const limit = options.limit ?? 10;
  const events: Array<{ at: number; path: string }> = [];
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dataDir, { recursive: true });
    watcher.on("change", (_event, name) => { events.push({ at: Date.now(), path: String(name ?? "") }); });
    // A watcher error (the directory removed under it) must not throw into the
    // case: the snapshot diff still answers.
    watcher.on("error", () => undefined);
  } catch {
    // The directory may already be gone; the snapshot diff still answers.
  }
  let quietFrom: number | undefined;
  let before = new Map<string, SnapshotEntry>();
  const logOffsets = new Map<string, number>();

  return {
    markQuiet() {
      quietFrom = Date.now();
      before = snapshot(dataDir);
      for (const path of before.keys()) {
        if (!path.startsWith("logs/") || !path.endsWith(".log")) continue;
        logOffsets.set(path, before.get(path)!.size);
      }
    },
    async assertQuiet(windowMs = DEFAULT_QUIET_WINDOW_MS) {
      const from = quietFrom;
      if (from === undefined) throw new Error("DataDirQuietWatch.assertQuiet() needs markQuiet() first");
      // The window itself: it is what "quiet after close" means here, not a
      // sleep that makes a race less likely to be observed.
      await new Promise<void>((resolveWindow) => setTimeout(resolveWindow, windowMs));
      const after = snapshot(dataDir);
      const changes: Change[] = [];
      for (const [path, entry] of after) {
        const previous = before.get(path);
        if (!previous) changes.push({ path, description: `created ${path} (${entry.size} bytes)` });
        else if (previous.size !== entry.size || previous.modified !== entry.modified) {
          changes.push({ path, description: `modified ${path} (${previous.size} -> ${entry.size} bytes)` });
        }
      }
      for (const path of before.keys()) if (!after.has(path)) changes.push({ path, description: `removed ${path}` });
      if (!changes.length) return;
      const touched = new Set(changes.map((change) => change.path));
      // Notifications are a hint, not the verdict: an event can belong to a write
      // this process made before `markQuiet()`, because inotify callbacks are
      // delivered on the event loop.
      const latePaths = [...new Set(events.filter((event) => event.at >= from).map((event) => event.path))]
        .filter((path) => ![...touched].some((changed) => changed.endsWith(path)));
      // The operational log lines written inside the window: these name the
      // writer (`mcp_connection_started`, `mcp_catalog_loaded`, …) instead of
      // only the file the write happened to touch. A log the window created has
      // no recorded offset, so its whole content belongs to the window.
      const logLines = [...new Set([...logOffsets.keys(), ...touched])]
        .filter((path) => path.startsWith("logs/") && path.endsWith(".log"))
        .flatMap((path) => appendedLines(join(dataDir, path), logOffsets.get(path) ?? 0));
      const lines = [
        `the data directory was written to after closeApiServer() returned (within ${windowMs} ms):`,
        ...changes.slice(0, limit).map((change) => `  - ${change.description}`),
        ...(changes.length > limit ? [`  - …and ${changes.length - limit} more change(s)`] : []),
        ...(latePaths.length ? [`  filesystem notifications for: ${latePaths.slice(0, limit).join(", ")}`] : []),
        ...(logLines.length
          ? ["  log lines written in that window (the writer):",
            ...logLines.slice(0, limit).map((line) => `    ${line}`)]
          : []),
      ];
      throw new Error(lines.join("\n"));
    },
    stop() {
      watcher?.close();
      watcher = undefined;
    },
  };
}
