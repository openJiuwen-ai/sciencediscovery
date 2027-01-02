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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Where the character that produced lowered unit `loweredIndex` starts in
 * `line`. Lowercasing is not length-preserving: U+0130 `İ` becomes two UTF-16
 * units, so an offset taken from the lowered copy drifts right by one per such
 * character and a long enough prefix puts the window past the match. This walks
 * the original string and counts what each code point produced, which is what
 * turns a lowered offset back into one `slice` can use.
 */
function toOriginalIndex(line: string, loweredIndex: number): number {
  let original = 0;
  let lowered = 0;
  for (const char of line) {
    if (lowered + char.toLocaleLowerCase().length > loweredIndex) return original;
    lowered += char.toLocaleLowerCase().length;
    original += char.length;
  }
  return original;
}

/**
 * Where `needle` starts in `line`, in units of the original string.
 *
 * A case-insensitive match on the original string is the offset the slice needs.
 * When the `i` flag cannot fold a character in the needle (a query containing
 * `İ`, whose lowercase is the two-unit `i̇`), the lowered offset is translated
 * back through `toOriginalIndex` instead of being used as-is, so the fallback
 * cannot shift the window either.
 */
function matchIndex(line: string, needle: string): number {
  // The case-insensitive match on the original string is the authority: a
  // lowered copy is not a faithful index source — lowering is context-sensitive
  // (word-final Σ becomes ς, not σ) and not length-preserving (İ becomes two
  // units). Only when `i` cannot fold the needle does the lowered offset stand
  // in, translated back through `toOriginalIndex`.
  const direct = new RegExp(escapeRegExp(needle), "iu").exec(line);
  if (direct) return direct.index;
  const lowered = line.toLocaleLowerCase().indexOf(needle);
  return lowered < 0 ? -1 : toOriginalIndex(line, lowered);
}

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
 * it, with an ellipsis on each side that was cut. Line breaks and runs of spaces
 * collapse to one space, so the result reads as one sentence in a result list.
 *
 * The ellipses are reserved only when they are emitted, and the trailing one is
 * decided after the clip rather than from the pre-clip window: a query close to
 * the whole budget still leaves a marked, honest cut instead of a silently
 * truncated match.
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
    const at = matchIndex(line, needle);
    if (at < 0) continue;
    const before = Math.min(CONTEXT_BEFORE_MATCH, at);
    const start = splitsSurrogatePair(line, at - before) ? at - before - 1 : at - before;
    const head = start > 0;
    // The trailing ellipsis is reserved up front; the body gets what is left
    // once the leading one (if any) and the match itself are paid for.
    const available = MAX_SNIPPET_CHARS - (head ? 1 : 0) - 1;
    const after = Math.max(0, available - (at - start) - needle.length);
    const endCandidate = Math.min(line.length, at + needle.length + after);
    const end = splitsSurrogatePair(line, endCandidate) ? endCandidate - 1 : endCandidate;
    const collapsed = line.slice(start, end).replace(/\s+/gu, " ").trim();
    const body = clipCodePoints(collapsed, available);
    if (!body) continue;
    const cut = body.length < collapsed.length || end < line.length;
    return `${head ? "…" : ""}${body}${cut ? "…" : ""}`;
  }
  return undefined;
}
