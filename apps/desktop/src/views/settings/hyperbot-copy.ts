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
 * Wording for the Hyperbot connection first-run guide.
 *
 * The server reports stable field identifiers (`url`, `token`, `modelRoute`,
 * `model`) rather than sentences, because it has no interface language. These
 * helpers turn them into the labels of the active dictionary.
 */

import { TEXT } from "../../text.js";

/** The field labels, in the order the connection needs them. */
export function hyperbotFieldLabels(): Record<string, string> {
  return TEXT.settings.system.hyperbot.fields;
}

export function hyperbotMissingLabels(missing: readonly string[]): string[] {
  const fields = hyperbotFieldLabels();
  return missing.map((field) => fields[field] ?? field);
}
