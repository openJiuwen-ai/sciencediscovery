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

import type { ModelConnectivityTestResult } from "../api/types.js";
import { TEXT } from "../text.js";

/**
 * A failed connectivity test as the interface states it.
 *
 * The category is what the client knows for certain, and every category has a
 * sentence in the reader's language; the API's own sentence is English and
 * names an internal diagnosis. The category therefore decides the line, and the
 * API sentence follows it as `detail` — visible, not a tooltip: one category
 * covers more than one cause (`network` is an unreachable endpoint as well as a
 * proxy that would not resolve; `invalid_response` is a byte limit, an
 * unsupported protocol or a missing capability answer), and those differences
 * are only in the API's words. A category this client does not know falls back
 * to the API sentence, so a new one never becomes less informative than today.
 */
export interface ModelTestFailure {
  /** The API's own sentence, when it says more than the category line. */
  detail?: string;
  /** The sentence the reader acts on. */
  message: string;
}

export function modelTestFailure(test: ModelConnectivityTestResult): ModelTestFailure {
  const raw = test.message.trim();
  const localized = TEXT.wizard.testCategories[test.category];
  if (localized === undefined) {
    return { message: raw !== "" ? raw : TEXT.errors.generic };
  }
  return raw !== "" && raw !== localized
    ? { detail: raw, message: localized }
    : { message: localized };
}

/**
 * The one-line form, for a surface that has a single line for a probe result —
 * the settings list's row. The category sentence comes first, the API's own
 * sentence follows it after a separator, so the row says what to fix and still
 * carries the diagnosis.
 */
export function modelTestFailureLine(failure: ModelTestFailure): string {
  return failure.detail === undefined ? failure.message : `${failure.message} · ${failure.detail}`;
}
