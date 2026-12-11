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

// Issue #2134: the shell's storage IPC may open a directory, so the path that
// reaches `shell.openPath` has to be built from validated ids under the live
// data dir — never from a path the renderer sent. These cases pin both halves:
// the workspace path the real layout uses, and every shape that must be
// refused before it can reach the OS (absolute paths, `..`, a sibling whose
// name merely starts with the data dir, malformed ids).
//
// Windows-shaped literals mean the same thing on every host: the module picks
// the join dialect from the data dir's own shape (the rule wizard-data-dir.ts
// follows for its path checks), so a Linux runner still exercises `C:\…`.
import test from "node:test";
import assert from "node:assert/strict";

import {
  isStorageId,
  isWithinDataDir,
  MAX_STORAGE_ID_LENGTH,
  resolveSessionWorkspace,
  storageLocations,
} from "../src/storage-location.ts";

test("storage ids: session/project ids are one safe path segment", () => {
  for (const id of ["abc", "project-1", "a.b_c-9", "0f089d82d6acb21d3f4b531c254bbc00d34ac5455206f0fb"]) {
    assert.equal(isStorageId(id), true, `${id} is a legitimate id`);
  }
  for (const id of [
    "",
    ".",
    "..",
    "../x",
    "..\\x",
    "a/b",
    "a\\b",
    "a/../b",
    ".hidden",
    " leading",
    "trailing ",
    "a\u0000b",
    "a:b",
    "a b",
    "a".repeat(MAX_STORAGE_ID_LENGTH + 1),
  ]) {
    assert.equal(isStorageId(id), false, `${JSON.stringify(id)} must be refused as an id`);
  }
  assert.equal(isStorageId(7), false);
  assert.equal(isStorageId(null), false);
  assert.equal(isStorageId({ id: "abc" }), false);
});

test("storage info: the reported data dir is the one the running stack uses", () => {
  // `SCIENCE_DISCOVERY_DATA_DIR` is a real configuration (dev machines and
  // enterprise deployments), and the stack runs on it. Reporting the wizard's
  // recorded value instead would show a directory the app is not writing to.
  assert.deepEqual(
    storageLocations({ SCIENCE_DISCOVERY_DATA_DIR: "E:\\env" }, null, "/logs"),
    { available: true, dataDir: "E:\\env", logsDir: "/logs" },
  );
  // The wizard's explicit choice still wins over the env fallback.
  assert.deepEqual(
    storageLocations({ SCIENCE_DISCOVERY_DATA_DIR: "E:\\env" }, { step: "done", dataDir: "E:\\wizard" }, null),
    { available: true, dataDir: "E:\\wizard", logsDir: null },
  );
  // Nothing configured: the pane shows unknown and disables the button; it is
  // never defaulted to an invented path here.
  assert.deepEqual(storageLocations({}, null, "/logs"), { available: true, dataDir: null, logsDir: "/logs" });
});

test("resolve: the workspace path is the one the store writes", () => {
  const posix = resolveSessionWorkspace("/Users/x/Library/Application Support/ScienceDiscovery", "project-1", "session-2");
  assert.deepEqual(posix, {
    ok: true,
    workspace: "/Users/x/Library/Application Support/ScienceDiscovery/projects/project-1/sessions/session-2/workspace",
  });

  // A trailing separator on the configured data dir must not double it.
  const trailing = resolveSessionWorkspace("/data/sd/", "p", "s");
  assert.deepEqual(trailing, { ok: true, workspace: "/data/sd/projects/p/sessions/s/workspace" });

  // Windows-shaped data dir: native separators on every host, so the value the
  // packaged shell opens does not depend on which machine ran the test.
  const win = resolveSessionWorkspace("C:\\Users\\x\\AppData\\Local\\ScienceDiscovery", "p1", "s1");
  assert.deepEqual(win, {
    ok: true,
    workspace: "C:\\Users\\x\\AppData\\Local\\ScienceDiscovery\\projects\\p1\\sessions\\s1\\workspace",
  });
});

test("resolve: a missing or malformed data dir is refused, never guessed", () => {
  for (const dataDir of [null, undefined, "", "   ", 42]) {
    assert.deepEqual(
      resolveSessionWorkspace(dataDir, "p", "s"),
      { ok: false, reason: "data-dir-missing" },
      `${String(dataDir)} must be reported as missing, not defaulted`,
    );
  }
  for (const dataDir of [
    "data/sd", // relative: would resolve under the process CWD
    "C:relative", // drive-relative: same problem on win32
    "/data/../etc", // traversal inside the configured root
    "/data/./sd",
  ]) {
    assert.deepEqual(
      resolveSessionWorkspace(dataDir, "p", "s"),
      { ok: false, reason: "data-dir-invalid" },
      `${dataDir} must be refused as a data dir`,
    );
  }
});

test("resolve: an invalid id is refused before any path is built", () => {
  for (const bad of ["", ".", "..", "../etc", "a/b", "a\\b", "a".repeat(MAX_STORAGE_ID_LENGTH + 1)]) {
    const asProject = resolveSessionWorkspace("/data/sd", bad, "s");
    assert.deepEqual(asProject, { ok: false, reason: "invalid-id" }, `project id ${JSON.stringify(bad)}`);
    const asSession = resolveSessionWorkspace("/data/sd", "p", bad);
    assert.deepEqual(asSession, { ok: false, reason: "invalid-id" }, `session id ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(resolveSessionWorkspace("/data/sd", null, "s"), { ok: false, reason: "invalid-id" });
  assert.deepEqual(resolveSessionWorkspace("/data/sd", "p", undefined), { ok: false, reason: "invalid-id" });
});

test("resolve: the returned workspace always belongs to the data dir", () => {
  const cases = [
    ["/data/sd", "p", "s"],
    ["C:\\sd", "p", "s"],
    ["\\\\server\\share\\sd", "p", "s"],
  ] as const;
  for (const [dataDir, projectId, sessionId] of cases) {
    const resolved = resolveSessionWorkspace(dataDir, projectId, sessionId);
    assert.equal(resolved.ok, true, `${dataDir} should resolve`);
    if (!resolved.ok) continue;
    assert.equal(isWithinDataDir(resolved.workspace, dataDir), true, `${resolved.workspace} is under ${dataDir}`);
  }
});

test("containment: the data dir itself and anything below it is inside", () => {
  assert.equal(isWithinDataDir("/data/sd", "/data/sd"), true, "the data dir itself is openable");
  assert.equal(isWithinDataDir("/data/sd/", "/data/sd"), true, "a trailing separator changes nothing");
  assert.equal(isWithinDataDir("/data/sd/projects/p", "/data/sd"), true);
  assert.equal(isWithinDataDir("/data/sd/projects/p/sessions/s/workspace", "/data/sd/"), true);
  // win32 identity: case-insensitive, both separators folded.
  assert.equal(isWithinDataDir("C:\\Data\\SD\\projects\\p", "c:\\data\\sd"), true);
  assert.equal(isWithinDataDir("C:/Data/SD/projects/p", "c:\\data\\sd"), true);
});

test("containment: prefix deception, siblings and parents are refused", () => {
  // The `/data-x` trap: a bare `startsWith(dataDir)` would accept it.
  assert.equal(isWithinDataDir("/data-x", "/data"), false);
  assert.equal(isWithinDataDir("/data-x/projects/p", "/data"), false);
  assert.equal(isWithinDataDir("/data2/sd", "/data/sd"), false);
  assert.equal(isWithinDataDir("/data", "/data/sd"), false, "the parent is not inside the child");
  assert.equal(isWithinDataDir("C:\\data-x", "C:\\data"), false);
  assert.equal(isWithinDataDir("C:\\data\\sd2", "C:\\data\\sd"), false);
  assert.equal(isWithinDataDir("D:\\data\\sd", "C:\\data\\sd"), false, "another drive is outside");
});

test("containment: absolute-outside, relative and traversal shapes are refused", () => {
  assert.equal(isWithinDataDir("/etc/passwd", "/data/sd"), false);
  assert.equal(isWithinDataDir("projects/p", "/data/sd"), false, "a relative path is not a location");
  // `..` is refused even when the literal prefix still starts with the root:
  // comparePathKey does not normalize, so `/data/sd/../etc` would otherwise
  // pass the prefix test and reach openPath as an escape.
  assert.equal(isWithinDataDir("/data/sd/../etc", "/data/sd"), false);
  assert.equal(isWithinDataDir("/data/sd/projects/../..", "/data/sd"), false);
  assert.equal(isWithinDataDir("C:\\data\\sd\\..\\Windows", "C:\\data\\sd"), false);
  assert.equal(isWithinDataDir("C:\\data\\sd\\projects\\..\\..\\Windows", "C:\\data\\sd"), false);
  assert.equal(isWithinDataDir("/data/sd\u0000/x", "/data/sd"), false, "a NUL truncates the OS path");
});

test("containment: a missing or malformed side is never a pass", () => {
  assert.equal(isWithinDataDir("", "/data/sd"), false);
  assert.equal(isWithinDataDir("/data/sd", ""), false);
  assert.equal(isWithinDataDir(null, "/data/sd"), false);
  assert.equal(isWithinDataDir("/data/sd", null), false);
  assert.equal(isWithinDataDir("/data/sd", "data/sd"), false, "a relative root cannot contain anything");
  assert.equal(isWithinDataDir("/data/sd", "/data/../sd"), false, "a traversal root is refused");
  // A POSIX root is over-refused on purpose: `/` normalizes to the empty key,
  // and accepting it would make every absolute path the session's workspace.
  assert.equal(isWithinDataDir("/data", "/"), false);
});
