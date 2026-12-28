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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { resolve } from "node:path";

import { sandboxWorkspacePaths } from "./workspace.js";

// The Windows desktop Runner uses direct execution (`sandbox: "none"`), so its
// managed Bash starts in the real workspace and has no `/workspace` mount or
// shim. A host path therefore has to keep its `C:\...` spelling (#2283).
test("a Windows direct-execution command keeps its host path spelling", () => {
  const root = resolve("C:\\Users\\runner\\AppData\\Local\\ScienceDiscovery\\workspace");
  const command = `cat "${root}\\notes.md"`;
  assert.equal(sandboxWorkspacePaths(root, command, "none"), command);
  assert.equal(sandboxWorkspacePaths(root, `ls ${root}`, "none"), `ls ${root}`);

  // The AppContainer provider (sdbox.exe) isolates by ACL, not by a mount
  // namespace: the container sees host paths, so a rewrite to /workspace
  // would produce a path no command inside it could resolve (issue #1690).
  assert.equal(sandboxWorkspacePaths(root, command, "appcontainer"), command);
  assert.equal(sandboxWorkspacePaths(root, `ls ${root}`, "appcontainer"), `ls ${root}`);

  // Mounted-path backends and an unknown answer keep the `/workspace` rewrite.
  assert.equal(sandboxWorkspacePaths(root, `ls ${root}`, "bubblewrap"), "ls /workspace");
  assert.equal(sandboxWorkspacePaths(root, `ls ${root}`), "ls /workspace");
});
