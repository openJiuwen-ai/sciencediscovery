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

import type { ChatMessage } from "../api/types.js";
import type { RunReplay } from "../run-stream/replay.js";

/**
 * The message a retry sends again (#1844).
 *
 * A run remembers the persisted message it started from by id, and a retry is
 * that message sent again — byte for byte, because the reader's prompt is the
 * thing worth keeping. The text is read from the transcript rather than
 * reconstructed from events: an answer may be pruned, but the question is what
 * the retry needs.
 *
 * `undefined` when the anchor is gone or is not a user message. Sending a guess
 * would be a different message, which is exactly what this feature avoids.
 */
export function retryAnchorContent(
  replay: RunReplay,
  messages: readonly ChatMessage[],
): string | undefined {
  if (replay.userMessageId === undefined) return undefined;
  const anchor = messages.find((message) => message.id === replay.userMessageId);
  if (anchor === undefined || anchor.role !== "user") return undefined;
  return anchor.content;
}
