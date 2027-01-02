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

import { MAX_SEARCHABLE_ARTIFACT_BYTES } from "./searchability.js";

/** How much of an artifact body a search may read. Derived from block A's
 *  ceiling rather than repeated: A decides a body is small enough to read, so
 *  the two must move together and a single edit keeps them aligned. */
export const MAX_ARTIFACT_TEXT_BYTES = MAX_SEARCHABLE_ARTIFACT_BYTES;

export type ArtifactTextResult =
  | { ok: true; bytesRead: number; truncated: boolean; text: string }
  | { ok: false; bytesRead: number; reason: "missing" | "not_text" };

/** The one thing this reader needs from the content store: a byte stream. It is
 *  structural on purpose, so a caller cannot accidentally hand it a writer. */
export type ArtifactTextReader = { stream(hash: string): AsyncGenerator<Buffer> };

/**
 * Decode at most `end` bytes as UTF-8, backing off a few bytes when the limit
 * cut a multi-byte character in half. `undefined` means the bytes are not UTF-8
 * — either genuinely, or because even the shortest prefix that fits the limit
 * is invalid.
 */
function decodeUtf8(bytes: Uint8Array, truncated: boolean): string | undefined {
  let end = bytes.length;
  // A UTF-8 sequence is at most four bytes, so at most three of them can be
  // left incomplete at a cut; more than that is not a cut, it is bad input.
  for (let attempt = 0; attempt < 4 && end >= 0; attempt += 1) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
    } catch {
      if (!truncated || end === 0) return undefined;
      end -= 1;
    }
  }
  return undefined;
}

/**
 * Read an artifact version's body as text, for the search's content match.
 *
 * The body is streamed and only the first `limit` bytes are kept, so a large
 * artifact costs the scan its budget and not its whole size in memory. The read
 * is strictly one-way: the store is only asked for a stream.
 *
 * A cut is reported rather than hidden (`truncated: true`), and a cut that lands
 * inside a multi-byte character is moved back to the character boundary, so the
 * text never ends in half a glyph. Bytes that are not UTF-8 are reported as
 * `not_text` instead of being decoded into mojibake. A missing object is
 * `missing`; any other store failure is thrown, because that is not a property
 * of the artifact.
 */
export async function readArtifactText(
  cas: ArtifactTextReader,
  version: { hash: string },
  options: { limit?: number } = {},
): Promise<ArtifactTextResult> {
  const requested = options.limit ?? MAX_ARTIFACT_TEXT_BYTES;
  if (!Number.isFinite(requested) || requested < 1) {
    // `NaN` would make every comparison false and report an empty body, and
    // `Infinity` would remove the memory bound this module exists for.
    throw new RangeError("artifact text limit must be a positive finite number");
  }
  // A caller may ask for more than the block reads; the ceiling still applies.
  const limit = Math.min(MAX_ARTIFACT_TEXT_BYTES, Math.trunc(requested));
  const iterator = cas.stream(version.hash)[Symbol.asyncIterator]();
  const chunks: Buffer[] = [];
  let received = 0;
  let truncated = false;
  try {
    while (received < limit) {
      const next = await iterator.next();
      if (next.done) break;
      const chunk = next.value;
      const room = limit - received;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        received = limit;
        truncated = true;
        break;
      }
      chunks.push(chunk);
      received += chunk.length;
    }
    if (!truncated && received === limit) {
      // Exactly at the limit: one more read says whether anything was left.
      truncated = !(await iterator.next()).done;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, bytesRead: 0, reason: "missing" };
    throw error;
  } finally {
    await iterator.return?.(undefined);
  }
  const text = decodeUtf8(Buffer.concat(chunks, received), truncated);
  if (text === undefined) return { ok: false, bytesRead: received, reason: "not_text" };
  return { ok: true, bytesRead: received, text, truncated };
}
