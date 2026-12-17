// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd.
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
 * What an answer's images and links point at.
 *
 * A model writes `![架构图](figures/pillars.svg)` and `[脚本](gen_pillars.py)`;
 * both name a file in the Session workspace, and neither can be handed to the
 * browser as a URL: `/api/*` authenticates with a bearer header that an `<img>`
 * request does not carry. The prose therefore reads the file itself first; this
 * module only decides whether a destination is a workspace path, a plain
 * external URL, or nothing the surface can use.
 */
import { ApiRequestError } from "../api/client.js";
import type { DocumentBytes } from "../api/sessions.js";
import { documentKind } from "./preview-kind.js";
import { normalizeWorkspacePath } from "./turn-files.js";

/** How a failed workspace image read is told to the reader. */
export type WorkspaceImageFailure = "failed" | "missing" | "unreadable";

/**
 * Which sentence a failed read earns.
 *
 * Only the server's own 404 means the file is not there. A file over the bound
 * exists but cannot be held, and anything else — a 401, a dropped connection,
 * a 5xx — is a read that could not be completed, not a missing file.
 */
export function workspaceImageFailure(reason: unknown): WorkspaceImageFailure {
  if (reason instanceof ApiRequestError && reason.code === "FILE_TOO_LARGE") return "failed";
  if (reason instanceof ApiRequestError && reason.status === 404) return "missing";
  return "unreadable";
}

/**
 * What one workspace file's bytes were when the listing was read.
 *
 * The transcript caches a file's bytes so re-renders do not fetch it again. The
 * listing is the only thing that says the bytes may have changed, and a run can
 * rewrite a figure; keying the cache (and the reader's identity) by this
 * fingerprint re-reads that file and leaves every other one alone.
 */
export function workspaceFileFingerprint(file: { modifiedAt: string; path: string; size: number }): string {
  return `${file.path}\u0000${file.size}\u0000${file.modifiedAt}`;
}

/**
 * Where one image destination points.
 */
export type WorkspaceImageSource =
  | { kind: "direct"; src: string }
  /** `path` is the place to try first; `candidates` also carries the workspace
   *  root spelling a path written relative to the workspace keeps working. */
  | { kind: "workspace"; path: string; candidates: string[] }
  | { kind: "unsupported" };

/**
 * The workspace path a destination names when it is read from the directory
 * holding `documentPath`.
 *
 * Markdown resolves a relative image against the document that writes it: a
 * report in `reports/` that names `fig.png` means `reports/fig.png`. The result
 * goes through `normalizeWorkspacePath`, and a destination that would climb
 * above the workspace root (`../../outside.png`) is rejected just like any
 * other workspace path.
 */
export function resolveRelativeTo(documentPath: string, source: string): string | undefined {
  const segments = documentPath.replaceAll("\\", "/").split("/").slice(0, -1);
  for (const segment of source.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return normalizeWorkspacePath(segments.join("/"));
}

/**
 * Classify an image destination before anything is read.
 *
 * `http(s)` stays a direct image, as it is today. A relative path is a
 * workspace image only when its name says so — the same image-extension set the
 * panel draws — and a path that climbs out of the workspace, a root-relative
 * path and any other scheme name nothing this surface can show. `data:` and
 * `blob:` do not arrive here: react-markdown's URL transform has already
 * emptied them.
 *
 * When the destination comes from a document, `documentPath` makes its own
 * directory the first reading and the workspace root the fallback: a report in
 * `reports/` naming `fig.png` finds `reports/fig.png`, while a path already
 * written from the workspace root (`figures/a.png`) keeps resolving there.
 */
export function resolveWorkspaceImageSource(source: string, documentPath?: string): WorkspaceImageSource {
  const value = source.trim();
  if (/^https?:\/\//i.test(value)) return { kind: "direct", src: value };
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return { kind: "unsupported" };
  const raw = value.split(/[?#]/, 1)[0]?.trim() ?? "";
  if (raw.startsWith("/") || raw.startsWith("~")) return { kind: "unsupported" };
  const decoded = decodeWorkspacePath(raw);
  const relative = documentPath === undefined || documentPath === ""
    ? undefined
    : resolveRelativeTo(documentPath, decoded);
  const root = normalizeWorkspacePath(decoded);
  const candidates: string[] = [];
  for (const path of [relative, root]) {
    if (path !== undefined && !candidates.includes(path)) candidates.push(path);
  }
  if (candidates.length === 0) return { kind: "unsupported" };
  const path = candidates[0]!;
  return documentKind(path) === "image" ? { kind: "workspace", path, candidates } : { kind: "unsupported" };
}

/**
 * The workspace file a link names, when it names one.
 *
 * Only a relative destination that resolves inside the workspace and is in the
 * listing right now counts; everything else keeps the ordinary link behaviour,
 * because a link to a file that is not there would open an error, and a link
 * that is not about a file at all (a page, an anchor) must stay a link.
 */
export function resolveWorkspaceFileLink(
  href: string,
  exists: (path: string) => boolean,
): string | undefined {
  const value = href.trim();
  if (value === "" || value.startsWith("#")) return undefined;
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return undefined;
  const raw = value.split(/[?#]/, 1)[0]?.trim() ?? "";
  if (raw.startsWith("/")) return undefined;
  const path = workspacePathOf(raw);
  if (path === undefined || !exists(path)) return undefined;
  return path;
}

/**
 * The workspace path a destination names, decoded once.
 *
 * react-markdown normalizes a destination before a custom renderer sees it, so
 * a name with a space or a non-ASCII character arrives percent-encoded
 * (`figures/plot%20one.png`). The listing holds the real name, so the
 * encoding is undone here; a stray `%` that is not an escape stays part of the
 * name. The `..` rejection happens after decoding, so `%2e%2e` cannot climb
 * out either.
 */
function workspacePathOf(value: string): string | undefined {
  return normalizeWorkspacePath(decodeWorkspacePath(value));
}

/** Undo react-markdown's percent-encoding once; a stray `%` stays part of the
 *  name. */
function decodeWorkspacePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // A stray `%` is part of the name, not an encoding.
    return value;
  }
}

/**
 * The largest workspace image the prose will read. A data URL carries a third
 * more than its bytes and lives in the transcript's state, and the panel's
 * inline document cap is the same figure; an answer naming a larger file says
 * it cannot be shown instead of pulling the file into memory.
 */
export const MAX_WORKSPACE_IMAGE_BYTES = 24 * 1024 * 1024;

/**
 * How many bytes of workspace files one Session's reader keeps decoded.
 *
 * A transcript with many large images would otherwise hold every one of them
 * for the life of the Session. Past this budget the oldest reads are dropped;
 * an image still on screen keeps its own resolved value, and a later render
 * reads it again.
 */
export const MAX_WORKSPACE_READ_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Drop the oldest settled reads until the cache fits its byte budget.
 *
 * A promise still in flight has no size yet, so it is skipped; the next
 * resolution trims again. Dropping a read never unmounts what is on screen —
 * a component keeps the value it already resolved — it only means a later
 * render reads the file again.
 */
export function trimWorkspaceReads<T>(
  cache: { bytes: number; reads: Map<string, T>; sizes: Map<string, number> },
  maxBytes = MAX_WORKSPACE_READ_CACHE_BYTES,
): void {
  while (cache.bytes > maxBytes) {
    let dropped = false;
    for (const key of cache.reads.keys()) {
      if (!cache.sizes.has(key)) continue;
      cache.bytes -= cache.sizes.get(key) ?? 0;
      cache.sizes.delete(key);
      cache.reads.delete(key);
      dropped = true;
      break;
    }
    if (!dropped) return;
  }
}

/**
 * Record the outcome of one read, but only while it is still the entry the
 * cache holds for its key.
 *
 * A Session switch clears the cache while reads are in flight. Their handlers
 * still run, and without this check they would add bytes for an entry no
 * longer in `reads` (which the trim can never subtract) or delete the new
 * Session's read for the same path. `undefined` is the rejection.
 */
export function settleWorkspaceRead<T>(
  cache: { bytes: number; reads: Map<string, T>; sizes: Map<string, number> },
  key: string,
  read: T,
  byteLength: number | undefined,
  maxBytes = MAX_WORKSPACE_READ_CACHE_BYTES,
): void {
  if (cache.reads.get(key) !== read) return;
  if (byteLength === undefined) {
    cache.reads.delete(key);
    cache.sizes.delete(key);
    return;
  }
  cache.sizes.set(key, byteLength);
  cache.bytes += byteLength;
  trimWorkspaceReads(cache, maxBytes);
}

/** One workspace file's bytes, read with the caller's authenticated client. */
export interface WorkspaceMedia {
  /** Whether the workspace holding these files has this path right now. */
  has: (path: string) => boolean;
  /** Open one in the right panel, where files are read. */
  open: (path: string) => void;
  /** Read one's bytes; the caller scopes the read to the Session. */
  read: (path: string) => Promise<DocumentBytes>;
}