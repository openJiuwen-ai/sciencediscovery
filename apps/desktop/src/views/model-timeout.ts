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

import type { ModelProfile } from "../api/types.js";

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

/**
 * The limit a test of this profile waits for right now.
 *
 * The service resolves it — the profile's own value, then the deployment's,
 * then the product default — and reports it beside the stored field. The
 * product default is only the fallback for a service that does not report it.
 */
export function effectiveModelTimeoutMs(
  profile: Pick<ModelProfile, "connectivityTimeoutMs" | "effectiveConnectivityTimeoutMs">,
): number {
  return profile.effectiveConnectivityTimeoutMs ?? profile.connectivityTimeoutMs ?? MODEL_TIMEOUT_DEFAULT_SECONDS * 1000;
}

/** The seconds to show for a limit in milliseconds. */
export function modelTimeoutSeconds(ms: number): string {
  return String(Math.round((ms / 1000) * 1000) / 1000);
}

/**
 * What saving `typedMs` changes on the profile, or `undefined` when it changes
 * nothing.
 *
 * Only a stored value equal to the typed one is a no-op. A model without a
 * value of its own always takes what is typed: its limit otherwise comes from
 * the deployment, which the reader may want to replace with a number of their
 * own.
 */
export function modelTimeoutChange(
  profile: Pick<ModelProfile, "connectivityTimeoutMs">,
  typedMs: number,
): number | undefined {
  return profile.connectivityTimeoutMs === typedMs ? undefined : typedMs;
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
