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
 * The one 「测试」 limit the settings row and the add-model dialog both edit.
 *
 * The bounds mirror the service's `#1750` contract. An out-of-range entry is
 * refused here, before the whole-record PUT or the draft probe; the service
 * still clamps anything another client sends. The value is typed in seconds
 * because that is how people describe a wait, and stored in milliseconds
 * because that is what the probe takes.
 */
export const MODEL_TIMEOUT_DEFAULT_SECONDS = 30;
export const MODEL_TIMEOUT_MIN_SECONDS = 1;
export const MODEL_TIMEOUT_MAX_SECONDS = 60;

/** The seconds to show for a stored profile value (or the default). */
export function modelTimeoutSeconds(ms: number | undefined): string {
  return String(Math.round(((ms ?? MODEL_TIMEOUT_DEFAULT_SECONDS * 1000) / 1000) * 1000) / 1000);
}

/** What the reader typed, in milliseconds; `undefined` when it is not a whole
 *  number of seconds inside the bounds. */
export function parseModelTimeoutSeconds(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const seconds = Number(trimmed);
  if (!Number.isInteger(seconds) || seconds < MODEL_TIMEOUT_MIN_SECONDS || seconds > MODEL_TIMEOUT_MAX_SECONDS) return undefined;
  return seconds * 1000;
}
