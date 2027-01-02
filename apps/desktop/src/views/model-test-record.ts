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

import type { ModelConnectivityTestRecord, ModelProfile } from "../api/types.js";
import { TEXT } from "../text.js";
import { modelTestFailure, modelTestFailureLine } from "./model-test-failure.js";

/** The row's one line for a stored result; the time is added by the row. */
export function modelTestRecordLine(record: ModelConnectivityTestRecord): string {
  return record.ok
    ? TEXT.settings.model.testOk(record.latencyMs)
    : TEXT.settings.model.testFailed(modelTestFailureLine(modelTestFailure(record)));
}

/**
 * Whether the stored result still describes the profile's current endpoint.
 *
 * A result is kept across edits on purpose — it is what the reader saw — but
 * "this passed" must not be read as "this configuration passes" after the
 * base URL or protocol moved. The variant comparison only applies when the
 * profile states one; otherwise the service resolved it and the record's own
 * value is the only truth.
 */
export function modelTestDestinationChanged(
  record: ModelConnectivityTestRecord,
  profile: Pick<ModelProfile, "apiProtocol" | "apiVariant" | "baseUrl">,
): boolean {
  return record.destination.baseUrl !== profile.baseUrl
    || (profile.apiProtocol !== undefined && record.destination.apiProtocol !== profile.apiProtocol)
    || (profile.apiVariant !== undefined && record.destination.apiVariant !== profile.apiVariant);
}

/** One protocol row of the compatibility matrix, as the row and the copied
 *  diagnosis both state it. */
export function modelTestProtocolLine(protocol: NonNullable<ModelConnectivityTestRecord["protocols"]>[number]): string {
  return `${protocol.apiProtocol}: basic=${protocol.basic.category}`
    + ` streaming=${protocol.streaming.category}`
    + ` tools=${protocol.tools.category}`
    + ` usage=${protocol.usage}`;
}

/**
 * A plain-text diagnosis of one stored probe, built to be pasted into a chat
 * or an issue. Field names stay in English on purpose: this text leaves the
 * localised surface and is read next to the API's own English sentences.
 */
export function modelTestDiagnostics(
  record: ModelConnectivityTestRecord,
  profile: Pick<ModelProfile, "model" | "name">,
): string {
  const lines = [
    `${profile.name} (${profile.model})`,
    `${record.ok ? "ok" : "failed"} · ${record.category} · ${record.latencyMs} ms`,
    record.message,
    `endpoint: ${record.destination.baseUrl}`,
    `protocol: ${record.destination.apiProtocol}${record.destination.apiVariant === undefined ? "" : ` / ${record.destination.apiVariant}`}`,
    ...(record.providerStatus === undefined ? [] : [`provider status: ${record.providerStatus}`]),
    `probe limit: ${record.timeoutMs} ms`,
    `tested at: ${record.testedAt}`,
  ];
  // The compatibility matrix reports one line per protocol, in the order the
  // service listed them.
  for (const protocol of record.protocols ?? []) lines.push(modelTestProtocolLine(protocol));
  return lines.join("\n");
}
