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

import { readdir, realpath } from "node:fs/promises";

/**
 * Bind `/dev/null` over the host's Python/R interpreters so a sandboxed run
 * cannot silently leave the selected environment and execute the host Python.
 *
 * `exceptions` names realpaths that must stay runnable. An external venv's
 * `bin/python` is a symlink into the host interpreter; masking that target
 * would make every `/execute` on the venv fail at `execve`. The caller passes
 * the selected interpreter's realpath here.
 */
export async function hostInterpreterMaskArguments(
  binDirectory = "/usr/bin",
  exceptions: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const entries = await readdir(binDirectory);
  const names = entries.filter((name) => /^(?:python(?:3(?:\.\d+)?)?|R|Rscript)$/.test(name));
  // Mask the *resolved* target, not the name. On Debian-family hosts these are
  // real files and the two are the same; on RHEL-family hosts they are symlinks
  // through /etc/alternatives, and binding onto a symlink makes bwrap follow it
  // and try to create the mountpoint at the far end — inside the read-only
  // /usr bind, which fails the whole launch with
  //   bwrap: Can't create file at /usr/bin/python: No such file or directory
  // and takes every run_python with it. Masking the shared target instead
  // leaves each symlink pointing at /dev/null, which is what the mask is for.
  const targets = new Set<string>();
  for (const name of names) {
    try {
      const target = await realpath(`${binDirectory}/${name}`);
      if (!exceptions.has(target)) targets.add(target);
    } catch {
      // A dangling alternatives link has nothing to mask; skip it rather than
      // failing every sandbox launch on this host.
    }
  }
  return [...targets].sort().flatMap((target) => ["--ro-bind", "/dev/null", target]);
}
