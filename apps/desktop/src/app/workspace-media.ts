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
import type { DocumentBytes } from "../api/sessions.js";
import { documentKind } from "./preview-kind.js";
import { normalizeWorkspacePath } from "./turn-files.js";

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

/** Where one image destination points. */
export type WorkspaceImageSource =
  | { kind: "direct"; src: string }
  | { kind: "workspace"; path: string }
  | { kind: "unsupported" };

/**
 * Classify an image destination before anything is read.
 *
 * `http(s)` stays a direct image, as it is today. A relative path is a
 * workspace image only when its name says so — the same image-extension set the
 * panel draws — and a path that climbs out of the workspace, a root-relative
 * path and any other scheme name nothing this surface can show. `data:` and
 * `blob:` do not arrive here: react-markdown's URL transform has already
 * emptied them.
 */
export function resolveWorkspaceImageSource(source: string): WorkspaceImageSource {
  const value = source.trim();
  if (/^https?:\/\//i.test(value)) return { kind: "direct", src: value };
  if (/^[a-z][a-z\d+.-]*:/i.test(value)) return { kind: "unsupported" };
  const raw = value.split(/[?#]/, 1)[0]?.trim() ?? "";
  if (raw.startsWith("/") || raw.startsWith("~")) return { kind: "unsupported" };
  const path = workspacePathOf(raw);
  if (path === undefined) return { kind: "unsupported" };
  return documentKind(path) === "image" ? { kind: "workspace", path } : { kind: "unsupported" };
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
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // A stray `%` is part of the name, not an encoding.
  }
  return normalizeWorkspacePath(decoded);
}

/**
 * The largest workspace image the prose will read. A data URL carries a third
 * more than its bytes and lives in the transcript's state, and the panel's
 * inline document cap is the same figure; an answer naming a larger file says
 * it cannot be shown instead of pulling the file into memory.
 */
export const MAX_WORKSPACE_IMAGE_BYTES = 24 * 1024 * 1024;

/** One workspace file's bytes, read with the caller's authenticated client. */
export interface WorkspaceMedia {
  /** Whether the workspace holding these files has this path right now. */
  has: (path: string) => boolean;
  /** Open one in the right panel, where files are read. */
  open: (path: string) => void;
  /** Read one's bytes; the caller scopes the read to the Session. */
  read: (path: string) => Promise<DocumentBytes>;
}