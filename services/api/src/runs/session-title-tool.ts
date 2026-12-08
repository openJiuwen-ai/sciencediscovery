// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { SESSION_TITLE_MAX_CHARACTERS, type Session } from "@sciencediscovery/schema";
import type { AgentTool } from "@sciencediscovery/tools";
import { Type } from "typebox";
import type { SessionStore } from "../store.js";

const parameters = Type.Object({
  title: Type.String({ minLength: 1, maxLength: SESSION_TITLE_MAX_CHARACTERS }),
  expected_title: Type.String({ description: "The current session title, exactly as returned by this tool's last result (or known from context). If unsure, guess; a title_changed result returns the live title to copy." }),
  reason: Type.Union([Type.Literal("initial_topic"), Type.Literal("topic_change"), Type.Literal("user_request")], {
    description: "Use user_request for an explicit user rename request. Legacy initial_topic and topic_change calls do not rename the session.",
  }),
}, { additionalProperties: false });

/** Only the lead receives this capability; the session identity is never model-controlled. */
export function createSessionTitleTool(
  store: Pick<SessionStore, "getSession" | "compareAndSetSessionTitle">,
  sessionId: string,
  onUpdated: (session: Session) => Promise<void>,
): AgentTool<typeof parameters> {
  return {
    deferred: true,
    name: "rename_session",
    label: "Rename session",
    // Keep the schema/description free of the live title so tools[] stays cacheable across renames.
    // The live title is returned in execute results (including title_changed) for expected_title CAS.
    description: "Rename the current session only when the user explicitly requests it, with a concise title of at most 24 characters. Automatic naming is handled in the background. Copy the current title into expected_title from this tool's last result (or known context). Respect manual titles and concurrent edits; if the title changed, report the conflict instead of overwriting it.",
    parameters,
    async execute(_id, input, signal) {
      signal?.throwIfAborted();
      const title = input.title.replace(/\s+/gu, " ").trim();
      if (!title || Array.from(title).length > SESSION_TITLE_MAX_CHARACTERS) {
        throw new Error(`Session title must contain 1–${SESSION_TITLE_MAX_CHARACTERS} characters`);
      }
      const current = store.getSession(sessionId);
      if (!current || current.archivedAt) throw new Error("Session is unavailable or archived");
      const result = (value: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value });
      if (input.reason !== "user_request") return result({ renamed: false, reason: "explicit_request_required", title: current.title });
      if (current.title === title) return result({ renamed: false, reason: "unchanged", title });
      const updated = await store.compareAndSetSessionTitle(sessionId, input.expected_title, title, "user_request");
      if (!updated) return result({ renamed: false, reason: "title_changed", title: store.getSession(sessionId)?.title });
      await onUpdated(updated);
      return result({ renamed: true, title: updated.title });
    },
  };
}
