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

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  filterWorkspaceChangePaths,
  hasWorkspacePythonToolingMarker,
  isWorkspacePythonToolingMarker,
  isWorkspaceToolingDirectoryName,
  isWorkspaceToolingPath,
  WORKSPACE_TOOLING_DIRECTORIES,
  workspacePythonToolingDirectories,
} from "./workspace-ignore.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("the shared policy covers every tooling directory the three lists used", () => {
  for (const name of [".cache", ".git", ".hg", ".mypy_cache", ".pytest_cache", ".svn", ".venv",
    "__pycache__", "deps", "node_modules", "site-packages", "venv"]) {
    assert.equal(isWorkspaceToolingDirectoryName(name), true, name);
    assert.ok(WORKSPACE_TOOLING_DIRECTORIES.includes(name), name);
  }
  assert.equal(isWorkspaceToolingDirectoryName("pylib"), false);
});

test("structural markers recognize Python package targets and virtualenv roots", () => {
  assert.equal(hasWorkspacePythonToolingMarker(["pptx", "python_pptx-0.6.21.dist-info", "bin"]), true);
  assert.equal(hasWorkspacePythonToolingMarker(["pkg.egg-info"]), true);
  assert.equal(hasWorkspacePythonToolingMarker(["bin", "lib", "pyvenv.cfg"]), true);
  assert.equal(hasWorkspacePythonToolingMarker(["dist-info", ".egg-info", "report.md"]), false);
  assert.equal(isWorkspacePythonToolingMarker("pyvenv.cfg"), true);
  assert.equal(isWorkspacePythonToolingMarker("not-pyvenv.cfg"), false);
});

test("egg-info does not hide a nested source project that also carries build metadata", () => {
  for (const metadata of ["pyproject.toml", "setup.py", "setup.cfg", "PKG-INFO"]) {
    assert.equal(hasWorkspacePythonToolingMarker(["pkg.egg-info", metadata, "pkg"]), false, metadata);
  }
  assert.equal(hasWorkspacePythonToolingMarker(["pkg.egg-info", "pkg"]), true,
    "an install target egg-info without project metadata is still tooling");
  assert.equal(hasWorkspacePythonToolingMarker(["pkg.dist-info", "setup.py"]), true,
    "dist-info remains structural tooling even beside project metadata");
  assert.equal(hasWorkspacePythonToolingMarker(["pyvenv.cfg", "setup.py"]), true,
    "a virtualenv marker remains structural tooling even beside project metadata");

  const related = [
    "project/setup.py",
    "project/pkg/__init__.py",
    "project/pkg.egg-info/PKG-INFO",
    "project/results/report.md",
    "pylib/pkg.egg-info/PKG-INFO",
    "pylib/vendor.py",
  ];
  const directories = workspacePythonToolingDirectories(related);
  assert.equal(directories.has("project"), false,
    "the nested project's own setup.py protects it from its egg-info marker");
  assert.equal(directories.has("pylib"), true, "an install target with no metadata is still tooling");
  assert.deepEqual(filterWorkspaceChangePaths(related, related), [
    "project/setup.py",
    "project/pkg/__init__.py",
    "project/pkg.egg-info/PKG-INFO",
    "project/results/report.md",
  ]);
});

test("a marker names its direct non-root parent as a structural tooling directory", () => {
  const paths = [
    "pylib/python_pptx-0.6.21.dist-info/METADATA",
    "pylib/pptx/__init__.py",
    "pylibs/other.egg-info/PKG-INFO",
    ".deps/pylib/dep.dist-info/METADATA",
    "env/pyvenv.cfg",
    "myproject.egg-info/PKG-INFO",
    "report.md",
  ];
  const directories = workspacePythonToolingDirectories(paths);
  assert.deepEqual([...directories].sort(), [".deps/pylib", "env", "pylib", "pylibs"]);
  assert.equal(isWorkspaceToolingPath("myproject.egg-info/PKG-INFO", directories), false,
    "a root-level project egg-info must not hide the repository");
  assert.equal(isWorkspaceToolingPath("report.md", directories), false);
});

test("filtering change paths drops vendored and structural tooling while keeping deliverables", () => {
  const related = [
    "pylib/pptx-0.6.21.dist-info/METADATA",
    "pylib/pptx/__init__.py",
    "report.md",
    ".venv/lib/python3.12/site-packages/numpy/__init__.py",
  ];
  assert.deepEqual(
    filterWorkspaceChangePaths([...related, "figures/plot.png"], related),
    ["report.md", "figures/plot.png"],
  );
});
