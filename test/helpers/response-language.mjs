// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

/** Read the SDK's actual user-turn envelope, not a language word in a system
 * prompt, schema, prior request or tool result. Prompt replacement intentionally
 * removes SDK identity headings; the negotiated response language still applies.
 */
export function preferredResponseLanguage(messages, content) {
  for (const message of [...messages].reverse()) {
    if (message.role !== "user" || typeof message.content !== "string") continue;
    const start = message.content.indexOf("{");
    if (start < 0) continue;
    let envelope;
    try { envelope = JSON.parse(message.content.slice(start)); } catch { continue; }
    if (!envelope || typeof envelope !== "object" || envelope.type !== "user input" || envelope.content !== content) continue;
    return envelope.preferred_response_language === "en" || envelope.preferred_response_language === "zh"
      ? envelope.preferred_response_language : undefined;
  }
  return undefined;
}
