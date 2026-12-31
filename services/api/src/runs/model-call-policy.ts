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

import {
  MAX_RUN_MODEL_RETRIES,
  type RunModelCallPolicy,
} from "@sciencediscovery/schema";

/**
 * #3170: validate the `modelCallPolicy` a caller attaches to a run.
 *
 * A training gateway drives rollouts through the normal send-message route, so
 * the policy arrives as untrusted JSON. Anything that is not a plain object
 * with the two known boolean/integer fields is rejected up front (400) rather
 * than ignored at execution: a rollout that asked to disable resends and got a
 * silent fallback to the deployment default is exactly the double-answer case
 * the issue describes.
 */
export function normalizeModelCallPolicy(
  value: unknown,
): RunModelCallPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new ModelCallPolicyError("modelCallPolicy must be an object");
  }
  for (const key of Object.keys(value)) {
    if (key !== "disableAuxiliaryCalls" && key !== "modelRequestRetries") {
      throw new ModelCallPolicyError(`Unknown modelCallPolicy field "${key}"`);
    }
  }
  const disableAuxiliaryCalls = value.disableAuxiliaryCalls;
  if (disableAuxiliaryCalls !== undefined && typeof disableAuxiliaryCalls !== "boolean") {
    throw new ModelCallPolicyError("modelCallPolicy.disableAuxiliaryCalls must be a boolean");
  }
  const retries = value.modelRequestRetries;
  if (retries !== undefined && (!Number.isInteger(retries) || (retries as number) < 0 || (retries as number) > MAX_RUN_MODEL_RETRIES)) {
    throw new ModelCallPolicyError(
      `modelCallPolicy.modelRequestRetries must be an integer between 0 and ${MAX_RUN_MODEL_RETRIES}`,
    );
  }
  const policy: RunModelCallPolicy = {};
  if (disableAuxiliaryCalls !== undefined) policy.disableAuxiliaryCalls = disableAuxiliaryCalls;
  if (retries !== undefined) policy.modelRequestRetries = retries as number;
  return Object.keys(policy).length ? policy : undefined;
}

/** Thrown by {@link normalizeModelCallPolicy}; the route maps it to 400. */
export class ModelCallPolicyError extends Error {
  constructor(message: string) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
