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

import { memo, useMemo } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";

import type { ComposerReference } from "./api/types.js";
import {
  buildChipIndex,
  referenceNodeLabel,
  referencesByUrl,
  remarkGraphChips,
} from "./app/memory-chips.js";
import { fileKind } from "./app/turn-files.js";
import {
  resolveWorkspaceFileLink,
  resolveWorkspaceImageSource,
  type WorkspaceMedia,
} from "./app/workspace-media.js";
import { TEXT } from "./text.js";
import { CodeBlock } from "./views/CodeBlock.js";
import { KindIcon } from "./views/TurnArtifactStrip.js";
import { WorkspaceImage } from "./views/WorkspaceImage.js";

interface Props {
  children: string;
  /** Opens the memory card for a chip in a final report. Without one the
   *  citation still renders as a chip, but it cannot be pressed: a report
   *  shown somewhere with no card surface would otherwise look interactive
   *  and do nothing. */
  onReferenceClick?: (reference: ComposerReference) => void;
  /** Called for a link that may name a file beside the one being read (a
   *  Skill's `references/…`). Returning true means the caller handled it and
   *  the link must not navigate; false leaves the ordinary external link. */
  onFileLink?: (href: string) => boolean;
  /**
   * The workspace path of the document this prose belongs to. A relative image
   * is resolved against its directory before the workspace root, which is how
   * Markdown reads a picture beside the report that names it. Absent in the
   * transcript: an answer's own paths are workspace-relative.
   */
  documentPath?: string;
  /**
   * The aliases a report cites, from the version's own `references`.
   *
   * Plain Markdown has no way to know that `[evidence1]` is a citation; the
   * map is what makes the alias a link at all. Every other Markdown surface
   * in the app renders without this and is unchanged.
   */
  references?: ComposerReference[];
  /**
   * The Session workspace the prose can read: an image written as a relative
   * path is displayed from its bytes, and a link to a file there opens it in
   * the right panel instead of navigating. Absent where the prose has no
   * workspace — a Skill's own instructions keep their links as links.
   */
  workspaceMedia?: WorkspaceMedia;
}

/** Text content of one hast node: a fenced block's source, for its copy
 *  button. */
function textOf(node: HastNode | undefined): string {
  if (node === undefined) return "";
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(textOf).join("");
}

interface HastNode {
  children?: HastNode[];
  properties?: { className?: unknown };
  tagName?: string;
  type?: string;
  value?: string;
}

/** The fence's info string, from the `language-…` class react-markdown puts on
 *  its `<code>`. */
function languageOf(node: HastNode | undefined): string | undefined {
  const code = (node?.children ?? []).find((child) => child.tagName === "code");
  const className = code?.properties?.className;
  const names = Array.isArray(className)
    ? className
    : typeof className === "string" ? className.split(/\s+/u) : [];
  for (const name of names) {
    if (typeof name === "string" && name.startsWith("language-")) return name.slice("language-".length);
  }
  return undefined;
}

/** Let graph:// chip URLs through unchanged (the custom `a` renderer turns
 *  them into buttons); apply the default safety transform to everything else
 *  so javascript: and other unsafe protocols stay stripped. */
function preserveGraphChipUrls(url: string): string {
  return url.startsWith("graph://") ? url : defaultUrlTransform(url);
}

/**
 * Markdown, with nothing taken out of it.
 *
 * This is the renderer a checkpoint card's own body uses: `Markdown` splits an
 * answer and draws the cards, so a card that called `Markdown` again would
 * look for checkpoints in its own body. Keeping the plain renderer here also
 * means the two cannot drift apart — the prose outside a card and the prose
 * inside one are the same element.
 *
 * GitHub-flavoured Markdown is on because tables and task lists are how the
 * model reports most results. Math is not: the prototype renders formulas and
 * the full app bundles KaTeX for them, but carrying that in the first version
 * buys a font and a stylesheet for a case the plain renderer already degrades
 * to readable text.
 *
 * Links open outside the app. Inside an Electron window an unhandled `target`
 * would put a second window on screen, so the shell is configured to hand
 * these to the system browser; in a plain browser this is an ordinary new tab.
 *
 * A table comes out wrapped in a scroller because a table is the one thing here
 * that cannot be made narrower: its columns are as wide as their content, and
 * the widths are the model's, not ours. The workspace panel can be dragged down
 * to 280px, and a table that does not fit has to scroll — its parent clips, so
 * without this the columns on the right would simply be gone.
 *
 * Report citations (`[evidence1]`) become chips: a small button that opens the
 * memory card for the node it names. The chip keeps the alias the report wrote
 * and adds no vocabulary of its own — the reader already sees whether it is
 * evidence or an artifact from the word itself. It is a button rather than a
 * link because it opens a dialog, not a document.
 */
export const MarkdownProse = memo(function MarkdownProse({ children, documentPath, onFileLink, onReferenceClick, references, workspaceMedia }: Props) {
  const chipIndex = useMemo(() => buildChipIndex(references), [references]);
  const byUrl = useMemo(() => referencesByUrl(references), [references]);
  const chipReady = onReferenceClick !== undefined;

  return (
    <ReactMarkdown
      components={{
        a: ({ children: label, href }) => {
          if (href?.startsWith("graph://")) {
            const reference = byUrl.get(href);
            const nodeLabel = reference === undefined ? undefined : referenceNodeLabel(reference.kind);
            return (
              <button
                aria-label={reference === undefined ? undefined : String(label).replace(/^\[|\]$/g, "")}
                className={`graph-chip is-${reference?.kind ?? "other"}`}
                disabled={!chipReady || reference === undefined || nodeLabel === undefined}
                onClick={() => {
                  if (reference !== undefined) onReferenceClick?.(reference);
                }}
                title={reference === undefined ? undefined : TEXT.memory.openChip}
                type="button"
              >
                <span className="graph-chip-label">{String(label).replace(/^\[|\]$/g, "")}</span>
              </button>
            );
          }
          // A link that names a file of the Session workspace opens it in the
          // right panel, where files are read, and is drawn as a file link: the
          // destination is a path, not a page, and navigating would land on a
          // 404. Everything else keeps the ordinary link.
          const filePath = workspaceMedia === undefined || href === undefined
            ? undefined
            : resolveWorkspaceFileLink(href, workspaceMedia.has);
          if (filePath !== undefined && workspaceMedia !== undefined) {
            return (
              <button
                className="md-file-link"
                onClick={() => workspaceMedia.open(filePath)}
                title={TEXT.markdown.fileOpen(filePath)}
                type="button"
              >
                <KindIcon kind={fileKind(filePath)} />
                <span>{label}</span>
              </button>
            );
          }
          // A link to a file beside this one opens that file in the reading
          // surface instead of putting a 404 on a new tab. The caller decides
          // what is a package file; everything else stays an ordinary link.
          return (
            <a
              href={href}
              onClick={onFileLink === undefined || href === undefined
                ? undefined
                : (event) => {
                  if (onFileLink(href)) event.preventDefault();
                }}
              rel="noreferrer"
              target="_blank"
            >
              {label}
            </a>
          );
        },
        img: ({ alt, src }) => {
          const resolved = resolveWorkspaceImageSource(src ?? "", documentPath);
          if (resolved.kind === "workspace") {
            // A surface with no workspace (a Skill's instructions, a tool
            // result) cannot read the path, but it is not a missing image: the
            // alt text stands in, as it does for any destination this renderer
            // cannot draw.
            if (workspaceMedia === undefined) {
              return alt === undefined || alt === "" ? null : <span className="md-image-state">{alt}</span>;
            }
            const path = resolved.candidates.find((candidate) => workspaceMedia.has(candidate));
            return path === undefined
              ? <span className="md-image-state is-error">{TEXT.markdown.imageMissing(resolved.path)}</span>
              : <WorkspaceImage alt={alt} media={workspaceMedia} path={path} />;
          }
          if (resolved.kind === "direct") {
            return <img alt={alt ?? ""} className="md-image" decoding="async" loading="lazy" src={resolved.src} />;
          }
          // A destination this surface cannot draw keeps its alt text rather
          // than leaving a broken image behind.
          return alt === undefined || alt === "" ? null : <span className="md-image-state">{alt}</span>;
        },
        pre: ({ children, node }) => (
          <CodeBlock code={textOf(node).replace(/\n$/u, "")} language={languageOf(node)}>
            {children}
          </CodeBlock>
        ),
        table: ({ children: rows }) => (
          <div className="md-scroll">
            <table>{rows}</table>
          </div>
        ),
      }}
      remarkPlugins={[remarkGfm, [remarkGraphChips, { index: chipIndex }]]}
      urlTransform={preserveGraphChipUrls}
    >
      {children}
    </ReactMarkdown>
  );
});
