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

import { SEATBELT_EXECUTABLE_SUBPATHS, SEATBELT_READ_SUBPATHS } from "./seatbelt.js";
import {
  directShellPathEntries,
  hostShellPathEntries,
  isPathWithinAllowedSubpaths,
  joinPathEntries,
  parsePathsFile,
  readMacosExtraPathEntries,
} from "./system-path.js";

test("parsePathsFile keeps clean absolute entries and drops comments, relative paths, and colons", () => {
  const parsed = parsePathsFile([
    "# macOS default paths",
    "",
    "  /usr/local/bin  ",
    "relative/bin",
    "./bin",
    "/opt/homebrew/bin:/evil/bin",
    "/bad\0path",
    "/Library/TeX/texbin/",
  ].join("\n"));
  assert.deepEqual(parsed, ["/usr/local/bin", "/Library/TeX/texbin"]);
});

test("Seatbelt subpath filtering enforces exact boundaries and symlink real targets", () => {
  assert.ok(!SEATBELT_EXECUTABLE_SUBPATHS.includes("/private/etc" as never));
  assert.ok(SEATBELT_READ_SUBPATHS.includes("/private/etc"));
  assert.equal(
    isPathWithinAllowedSubpaths("/opt/homebrewx/bin", SEATBELT_EXECUTABLE_SUBPATHS, (p) => p),
    false,
  );
  assert.equal(
    isPathWithinAllowedSubpaths("/usr/localx/bin", ["/usr/local"], (p) => p),
    false,
  );
  assert.equal(
    isPathWithinAllowedSubpaths("/Library/TeX/texbin", SEATBELT_EXECUTABLE_SUBPATHS, () => "/usr/local/texlive/2025/bin/universal-darwin"),
    true,
  );
  assert.equal(
    isPathWithinAllowedSubpaths("/usr/local/bin", SEATBELT_EXECUTABLE_SUBPATHS, () => "/opt/private/bin"),
    false,
  );
  assert.equal(
    isPathWithinAllowedSubpaths("/private/etc", SEATBELT_EXECUTABLE_SUBPATHS, (p) => p),
    false,
  );
});

test("readMacosExtraPathEntries sorts /etc/paths.d, deduplicates, checks existence, and respects Seatbelt scope", () => {
  const existing = new Set([
    "/Library/TeX/texbin",
    "/opt/X11/bin",
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
  ]);
  const files: Record<string, string> = {
    "/etc/paths": "/usr/local/bin\n/usr/bin\n/bin\n/usr/sbin\n/sbin\n",
    "/etc/paths.d/20-tex": "/Library/TeX/texbin\n",
    "/etc/paths.d/10-x11": "/opt/X11/bin\n",
    "/etc/paths.d/.hidden": "/opt/homebrew/sbin\n",
  };
  const shared = {
    readFile: (path: string) => files[path],
    readDir: (dir: string) => (dir === "/etc/paths.d" ? ["20-tex", ".hidden", "10-x11"] : []),
    isDirectory: (dir: string) => existing.has(dir),
  };

  assert.deepEqual(readMacosExtraPathEntries(shared), [
    "/usr/local/bin",
    "/opt/X11/bin",
    "/Library/TeX/texbin",
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
  ]);

  assert.deepEqual(
    readMacosExtraPathEntries({ ...shared, allowedSubpaths: SEATBELT_EXECUTABLE_SUBPATHS }),
    [
      "/usr/local/bin",
      "/Library/TeX/texbin",
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
    ],
  );
});

test("directShellPathEntries keeps core system dirs first on macOS and stays minimal on Linux", () => {
  const existing = new Set(["/opt/homebrew/bin", "/opt/X11/bin", "/usr/local/bin"]);
  const mock = {
    platform: "darwin" as const,
    readFile: (path: string) => (path === "/etc/paths" ? "/usr/local/bin\n/usr/bin\n" : undefined),
    readDir: (dir: string) => (dir === "/etc/paths.d" ? ["x11"] : []),
    isDirectory: (dir: string) => existing.has(dir),
  };
  assert.deepEqual(directShellPathEntries({
    ...mock,
    readFile: (path: string) => {
      if (path === "/etc/paths") return "/usr/local/bin\n/usr/bin\n";
      if (path === "/etc/paths.d/x11") return "/opt/X11/bin\n";
      return undefined;
    },
  }), [
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
    "/usr/local/bin",
    "/opt/X11/bin",
    "/opt/homebrew/bin",
  ]);
  assert.deepEqual(directShellPathEntries({ ...mock, platform: "linux" }), ["/usr/bin", "/bin"]);
});

test("hostShellPathEntries preserves inherited order and appends missing macOS system/Homebrew dirs", () => {
  const mock = {
    platform: "darwin" as const,
    readFile: (path: string) => (path === "/etc/paths" ? "/usr/local/bin\n/usr/bin\n" : undefined),
    readDir: () => [],
    isDirectory: (dir: string) => dir === "/opt/homebrew/bin" || dir === "/usr/local/bin",
  };
  assert.deepEqual(
    hostShellPathEntries("/Users/u/.local/bin:/usr/bin:/bin", mock),
    [
      "/Users/u/.local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      "/usr/local/bin",
      "/opt/homebrew/bin",
    ],
  );
  assert.deepEqual(
    hostShellPathEntries("/usr/bin:/bin", { ...mock, platform: "linux" }),
    ["/usr/bin", "/bin"],
  );
});

test("joinPathEntries drops empty/undefined entries and deduplicates preserving first occurrence", () => {
  assert.equal(joinPathEntries([undefined, "", "/a", "/b", "/a", "/c"]), "/a:/b:/c");
});
