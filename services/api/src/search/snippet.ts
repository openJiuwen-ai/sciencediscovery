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

/** Longest matching line a hit carries, including its ellipses. */
export const MAX_SNIPPET_CHARS = 200;

/** How many code points of the matching line are kept before the match, so the
 *  reader can see what the sentence was about and not only the word. */
const CONTEXT_BEFORE_MATCH = 30;

export type SnippetOptions = {
  /** Walk the lines from the end, so a body that repeats the query reports the
   *  occurrence nearest the end — the newest turn of a transcript, the tail of
   *  an appended log. */
  fromEnd?: boolean;
};

/** True when `text` holds the second half of a surrogate pair at `index`. */
function splitsSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  return code >= 0xdc00 && code <= 0xdfff;
}

/** `text` cut to at most `limit` code points, never between the halves of a
 *  surrogate pair: an emoji at the cut must not become half a glyph. */
function clipCodePoints(text: string, limit: number): string {
  let used = 0;
  let index = 0;
  while (index < text.length && used < limit) {
    index += (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
    used += 1;
  }
  return text.slice(0, index);
}

/**
 * The line of `content` that carries `query`, clipped around the match: at most
 * `CONTEXT_BEFORE_MATCH` code points before it and the rest of the budget after
 * it, with an ellipsis where the line was cut. Line breaks and runs of spaces
 * collapse to one space, so the result reads as one sentence in a result list.
 *
 * One occurrence is reported, never several: the first matching line, or the
 * last one under `fromEnd`. Lines are matched case-insensitively; the query is
 * trimmed first, and an empty one has no snippet.
 *
 * Cuts land on code points, so a surrogate pair is never split.
 */
export function snippetFor(content: string, query: string, options: SnippetOptions = {}): string | undefined {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return undefined;
  const fromEnd = options.fromEnd ?? false;
  const lines = content.split(/\r?\n/u);
  for (let cursor = fromEnd ? lines.length - 1 : 0; fromEnd ? cursor >= 0 : cursor < lines.length; cursor += fromEnd ? -1 : 1) {
    const line = lines[cursor]!;
    if (!line) continue;
    const at = line.toLocaleLowerCase().indexOf(needle);
    if (at < 0) continue;
    const before = Math.min(CONTEXT_BEFORE_MATCH, at);
    const after = Math.max(0, MAX_SNIPPET_CHARS - before - needle.length - 2);
    const start = splitsSurrogatePair(line, at - before) ? at - before - 1 : at - before;
    const end = splitsSurrogatePair(line, Math.min(line.length, at + needle.length + after))
      ? Math.min(line.length, at + needle.length + after) - 1
      : Math.min(line.length, at + needle.length + after);
    const body = clipCodePoints(line.slice(start, end).replace(/\s+/gu, " ").trim(), MAX_SNIPPET_CHARS - 2);
    if (!body) continue;
    return `${start > 0 ? "…" : ""}${body}${end < line.length ? "…" : ""}`;
  }
  return undefined;
}
