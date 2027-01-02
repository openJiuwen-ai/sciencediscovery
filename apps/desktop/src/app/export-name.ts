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
 * The two halves of a suggested export filename, shared by every export so the
 * save dialogs behave the same: the title, with the characters a filename
 * cannot hold squeezed out, and a local minute stamp.
 */

/** Bytes the title half of a suggested name may occupy. A caller's suffix — a
 *  minute stamp, `_轨迹_`, `.ndjson` — adds about 30 bytes, so this keeps the
 *  whole component under the 255-byte limit Linux and APFS enforce, even when
 *  the title is Chinese. */
const MAX_NAME_BYTES = 180;

/** A title a save dialog will accept. Applied to translated fallbacks too: a
 *  label with a colon or a slash must not compose a name the dialog rejects. */
export function scrubExportName(value: string): string {
  const cleaned = value.trim().replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ");
  // Cap by encoded size rather than code units: `slice(0, 120)` would let 120
  // Chinese characters reach 360 bytes and the save dialog refuse the name.
  let name = "";
  for (const char of cleaned) {
    if (new TextEncoder().encode(name + char).length > MAX_NAME_BYTES) break;
    name += char;
  }
  return name;
}

/** Local time as `20261203_0941`, the stamp a suggested export name carries. */
export function exportTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
}