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

import { useEffect, useState } from "react";

import { documentPayload } from "../app/document-payload.js";
import { workspaceImageFailure, type WorkspaceMedia } from "../app/workspace-media.js";
import { TEXT } from "../text.js";

type ImageState =
  | { kind: "loading" }
  | { kind: "loaded"; path: string; src: string }
  | { kind: "missing"; path: string }
  | { kind: "failed"; path: string }
  | { kind: "unreadable"; path: string };

/**
 * One workspace image inside prose.
 *
 * The file is read with the Session's authenticated client and handed to
 * `<img>` as a data URL; the server's own file route cannot be used here
 * because an `<img>` request carries no bearer header. A path the workspace
 * does not have says so, and a file whose bytes cannot be drawn says that
 * instead of leaving a broken image. Pressing the picture opens it in the right
 * panel, where the image viewer has the width and the actual-size switch.
 */
export function WorkspaceImage({ alt, fallbackPath, media, path }: {
  alt?: string;
  /** The workspace-root candidate to try when the document-relative `path`
   *  answers 404. Only a genuine missing file advances to it. */
  fallbackPath?: string;
  media: WorkspaceMedia;
  path: string;
}) {
  const [state, setState] = useState<ImageState>({ kind: "loading" });
  useEffect(() => {
    let active = true;
    setState({ kind: "loading" });
    const candidates = fallbackPath === undefined || fallbackPath === path ? [path] : [path, fallbackPath];
    void (async () => {
      for (const candidate of candidates) {
        try {
          const document = await media.read(candidate);
          if (!active) return;
          const payload = documentPayload(document.bytes, candidate, document.mediaType);
          setState(payload.dataUrl === undefined
            ? { kind: "failed", path: candidate }
            : { kind: "loaded", path: candidate, src: payload.dataUrl });
          return;
        } catch (reason) {
          if (!active) return;
          const failure = workspaceImageFailure(reason);
          // Only a real 404 means this candidate is absent; a file that exists
          // but is too large or unreadable is not the same as a missing one.
          if (failure === "missing") continue;
          setState({ kind: failure, path: candidate });
          return;
        }
      }
      if (active) setState({ kind: "missing", path });
    })();
    return () => {
      active = false;
    };
  }, [fallbackPath, media, path]);
  if (state.kind === "loading") return <span className="md-image-state">{TEXT.markdown.imageLoading(path)}</span>;
  if (state.kind === "missing") return <span className="md-image-state is-error">{TEXT.markdown.imageMissing(state.path)}</span>;
  if (state.kind === "failed") return <span className="md-image-state is-error">{TEXT.markdown.imageFailed(state.path)}</span>;
  if (state.kind === "unreadable") return <span className="md-image-state is-error">{TEXT.markdown.imageUnreadable(state.path)}</span>;
  return (
    <button
      className="md-image-button"
      onClick={() => media.open(state.path)}
      title={TEXT.markdown.imageOpen}
      type="button"
    >
      <img
        alt={alt ?? state.path}
        className="md-image"
        decoding="async"
        loading="lazy"
        onError={() => setState({ kind: "failed", path: state.path })}
        src={state.src}
      />
    </button>
  );
}