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

import type { RunFailureCode } from "@sciencediscovery/schema";

import type { MessageKey } from "./i18n/index.js";
import { translateActive } from "./i18n/index.js";

/** Plain-language cause and recovery action per stable failure class. */
const FAILURE_MESSAGE_KEYS: Record<RunFailureCode, MessageKey> = {
  SESSION_MODEL_UNAVAILABLE: "composer.modelUnavailable",
  "invalid-tool-call": "runFailure.invalid-tool-call",
  "model-credential-missing": "runFailure.model-credential-missing",
  "hyperbot-unconfigured": "runFailure.hyperbot-unconfigured",
  "rate-limited": "runFailure.rate-limited",
  "semantic-error": "runFailure.semantic-error",
  "server-error": "runFailure.server-error",
  "stream-dropped": "runFailure.stream-dropped",
  "stream-unreadable": "runFailure.stream-unreadable",
  timeout: "runFailure.timeout",
  "transport-error": "runFailure.transport-error",
  unauthorized: "runFailure.unauthorized",
};

/** Keep provider diagnostics separate from the cause and recovery guidance.
 * Older records and unrecognized codes still need an actionable message. */
export function formatRunFailure(code: RunFailureCode | undefined): string {
  const key = code && Object.hasOwn(FAILURE_MESSAGE_KEYS, code)
    ? FAILURE_MESSAGE_KEYS[code]
    : "runFailure.unknown";
  return translateActive(key);
}

/** The classes the gateway reports as one of the two stream failure codes. Kept in
 *  step with `codeForStreamFailure` in `services/api/src/run-failure.ts`.
 *  `aborted` is absent on purpose: it is the reader stopping the run, so there is
 *  no fault to explain. */
const STREAM_CAUSE_BY_CLASS: Readonly<Record<string, MessageKey>> = {
  network: "runFailure.streamCause.stream-dropped",
  timeout: "runFailure.streamCause.stream-dropped",
  parse: "runFailure.streamCause.stream-unreadable",
  invalid_response: "runFailure.streamCause.stream-unreadable",
  empty_completion: "runFailure.streamCause.stream-unreadable",
  reasoning_only: "runFailure.streamCause.stream-unreadable",
};

/**
 * The message key that explains the model stream the gateway recorded, when the
 * backend appended its classification to a fixed upstream string.
 *
 * The backend writes a stable token (`model stream <class>; gateway request <id>`)
 * because it cannot know the interface language. Returning the key rather than the
 * sentence lets a React caller translate through its own locale context: the module
 * level `translateActive` is only updated from an effect, so a component that read
 * it during render would keep the previous language for one paint after a switch.
 */
export function streamCauseKeyFromDiagnostic(message: string): MessageKey | undefined {
  const appended = /\bmodel stream ([a-z_]+);/u.exec(message);
  if (!appended) return undefined;
  return STREAM_CAUSE_BY_CLASS[appended[1] ?? ""];
}
