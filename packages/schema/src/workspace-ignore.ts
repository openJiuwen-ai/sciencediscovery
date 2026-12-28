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
 * One workspace tooling-ignore policy shared by the workspace scanner, the
 * Desktop transcript, CAS snapshots and Runner change reporting. Directory
 * names cover known tooling trees; structural markers catch arbitrary Python
 * package-target and virtualenv directories such as `pylib/`, `pylibs/` or
 * `.deps/pylib/` without enumerating those basenames.
 */
export const WORKSPACE_TOOLING_DIRECTORIES: readonly string[] = [
  ".cache",
  ".git",
  ".hg",
  ".mypy_cache",
  ".pytest_cache",
  ".svn",
  ".venv",
  "__pycache__",
  "deps",
  "node_modules",
  "site-packages",
  "venv",
];

const TOOLING_DIRECTORY_NAMES = new Set(WORKSPACE_TOOLING_DIRECTORIES);

const DIST_INFO_SUFFIX = ".dist-info";
const EGG_INFO_SUFFIX = ".egg-info";

/** Suffixes of directories that a Python package installer creates directly inside a target directory. */
export const WORKSPACE_PYTHON_TOOLING_SUFFIXES: readonly string[] = [DIST_INFO_SUFFIX, EGG_INFO_SUFFIX];

/** Marker file created directly in a Python virtualenv root. */
export const WORKSPACE_PYTHON_VENV_MARKER = "pyvenv.cfg";

/** Direct project/build metadata files that distinguish a source project from an install target. */
export const WORKSPACE_PYTHON_PROJECT_METADATA: readonly string[] = ["pyproject.toml", "setup.py", "setup.cfg", "PKG-INFO"];

const PROJECT_METADATA_NAMES = new Set(WORKSPACE_PYTHON_PROJECT_METADATA);

/** Whether a directory basename is a known tooling directory at any depth. */
export function isWorkspaceToolingDirectoryName(name: string): boolean {
  return TOOLING_DIRECTORY_NAMES.has(name);
}

/** Whether an entry name is project/build metadata that marks a source project. */
export function isWorkspacePythonProjectMetadata(name: string): boolean {
  return PROJECT_METADATA_NAMES.has(name);
}

function isDistInfoName(name: string): boolean {
  return name.length > DIST_INFO_SUFFIX.length && name.endsWith(DIST_INFO_SUFFIX);
}

function isEggInfoName(name: string): boolean {
  return name.length > EGG_INFO_SUFFIX.length && name.endsWith(EGG_INFO_SUFFIX);
}

/**
 * Whether one directory entry name directly inside a directory identifies that
 * directory as a Python package target or virtualenv marker candidate. The
 * marker must be a real name with a non-empty stem, not the bare suffix itself.
 * A bare `*.egg-info` candidate is guarded by {@link hasWorkspacePythonToolingMarker}
 * because an ordinary source project can also carry one.
 */
export function isWorkspacePythonToolingMarker(name: string): boolean {
  if (name === WORKSPACE_PYTHON_VENV_MARKER) return true;
  return isDistInfoName(name) || isEggInfoName(name);
}

/**
 * Whether a directory's direct children classify it as a Python package target
 * or virtualenv. `pyvenv.cfg` and `*.dist-info` always do; `*.egg-info` does
 * only when the same directory has no project/build metadata, so a nested
 * source project with an editable-install or sdist egg-info stays visible.
 */
export function hasWorkspacePythonToolingMarker(entryNames: Iterable<string>): boolean {
  let hasEggInfo = false;
  let hasProjectMetadata = false;
  for (const name of entryNames) {
    if (name === WORKSPACE_PYTHON_VENV_MARKER || isDistInfoName(name)) return true;
    if (isEggInfoName(name)) hasEggInfo = true;
    else if (isWorkspacePythonProjectMetadata(name)) hasProjectMetadata = true;
  }
  return hasEggInfo && !hasProjectMetadata;
}

/**
 * Workspace-relative directories that directly contain a Python tooling marker.
 * A marker directly under the workspace root is a project-level build artifact
 * (for example `myproject.egg-info`) and must not hide the whole repository, so
 * only nested marker parents become excluded prefixes. An `*.egg-info` parent
 * is skipped when a related path is that parent's own project/build metadata
 * file (`setup.py`, `pyproject.toml`, `setup.cfg` or `PKG-INFO`).
 */
export function workspacePythonToolingDirectories(paths: Iterable<string>): Set<string> {
  const parsed: string[][] = [];
  const protectedProjects = new Set<string>();
  for (const rawPath of paths) {
    const segments = rawPath.replaceAll("\\", "/").split("/").filter((segment) => segment !== "" && segment !== ".");
    if (segments.length === 0) continue;
    parsed.push(segments);
    if (segments.length > 1 && isWorkspacePythonProjectMetadata(segments[segments.length - 1]!)) {
      protectedProjects.add(segments.slice(0, -1).join("/"));
    }
  }
  const directories = new Set<string>();
  for (const segments of parsed) {
    for (let index = 1; index < segments.length; index += 1) {
      const name = segments[index]!;
      const parent = segments.slice(0, index).join("/");
      if (name === WORKSPACE_PYTHON_VENV_MARKER || isDistInfoName(name)) directories.add(parent);
      else if (isEggInfoName(name) && !protectedProjects.has(parent)) directories.add(parent);
    }
  }
  return directories;
}

const NO_PYTHON_TOOLING_DIRECTORIES: ReadonlySet<string> = new Set();

/** Whether a workspace-relative path lies inside tooling state. `pythonToolingDirectories`
 *  holds structural prefixes from {@link workspacePythonToolingDirectories}. */
export function isWorkspaceToolingPath(
  path: string,
  pythonToolingDirectories: ReadonlySet<string> = NO_PYTHON_TOOLING_DIRECTORIES,
): boolean {
  const segments = path.replaceAll("\\", "/").split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => isWorkspaceToolingDirectoryName(segment))) return true;
  if (pythonToolingDirectories.size === 0) return false;
  const normalized = segments.join("/");
  for (const directory of pythonToolingDirectories) {
    if (normalized === directory || normalized.startsWith(`${directory}/`)) return true;
  }
  return false;
}

/**
 * Filter Runner/TurnFiles change-reporting paths against the shared basename
 * and structural policy. `relatedPaths` supplies the wider set of paths from
 * which structural tooling directories are discovered (normally all paths in
 * the execution snapshot, or all execution paths for a turn).
 */
export function filterWorkspaceChangePaths(
  paths: readonly string[],
  relatedPaths: Iterable<string> = paths,
): string[] {
  const structural = workspacePythonToolingDirectories(relatedPaths);
  return paths.filter((path) => !isWorkspaceToolingPath(path, structural));
}
