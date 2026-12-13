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
 * A narrow causal hint for a known rejected creation (#2468 A9-04).
 *
 * A creation call refused before dispatch is a fact about admission: no code
 * ran, so the output file was never written. A later read of that same,
 * explicitly named path may say so next to the true ENOENT. Nothing here
 * infers a dependency graph: a path is remembered only when the rejected call
 * named exactly one creation target, and the hint is offered only for that
 * same normalized path in the same run.
 */

/** The normalized workspace-relative path, or undefined when it is not a
 *  single, comparably spelled target. */
export function normalizeHintPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  if (!trimmed || trimmed.length > 1_000 || trimmed.includes("://")) return undefined;
  return trimmed;
}

/** A single shell redirection target (`> out` / `>> out`), and nothing else.
 *  A command with several targets is ambiguous and yields no hint. */
export function redirectTarget(command: unknown): string | undefined {
  if (typeof command !== "string") return undefined;
  const targets = [...command.matchAll(/(?:^|[^>])>>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))/gu)]
    .map((match) => match[1] ?? match[2] ?? match[3])
    .filter((value): value is string => typeof value === "string");
  const unique = [...new Set(targets.map((value) => normalizeHintPath(value)).filter(Boolean))];
  return unique.length === 1 ? unique[0] : undefined;
}

export class RejectedCreationHints {
  private readonly rejected = new Map<string, string>();

  /** Remember that this call was refused before dispatch, when it names one
   *  creation target (`write_file`'s path, or one shell redirection). */
  noteRejection(call: { name: string; parameters: Record<string, unknown> }): void {
    const path = call.name === "write_file"
      ? normalizeHintPath(call.parameters["path"])
      : call.name === "run_shell" ? redirectTarget(call.parameters["command"]) : undefined;
    if (path && !this.rejected.has(path)) this.rejected.set(path, "rejected before dispatch");
  }

  /** The sentence a later read of the same path may add. It never claims the
   *  file was created and never explains a path that was not named. */
  explain(call: { name: string; parameters: Record<string, unknown> }, content: string): string | undefined {
    if (call.name !== "read_file") return undefined;
    const path = normalizeHintPath(call.parameters["path"]);
    if (!path || !this.rejected.has(path)) return undefined;
    if (!/ENOENT|no such file|does not exist|cannot find/iu.test(content)) return undefined;
    return `Note: the earlier creation of ${path} in this request was rejected before dispatch, so that call ran no code and wrote no file. `
      + "The ENOENT above is accurate; this note only records what the rejected call did not do.";
  }
}
