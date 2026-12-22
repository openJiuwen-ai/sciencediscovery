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

import type { SessionDetail } from "../api/types.js";
import type { RunStreamState } from "../run-stream/model.js";
import type { RunReplay } from "../run-stream/replay.js";
import type { PendingMessage } from "./use-workspace.js";

/** The three ways into a new session, one pill each on the welcome page. The
 *  key is also the icon's name in `assets/landing/`. */
export type LandingCategory = "research" | "experiment" | "analysis";

export const LANDING_CATEGORIES: readonly LandingCategory[] = ["research", "experiment", "analysis"];

export interface LandingSeed {
  /** Bumped on every choice, so picking the same topic twice still lands. */
  nonce: number;
  text: string;
}

/** Everything the transcript is drawn from. */
export interface TranscriptSnapshot {
  detail?: SessionDetail;
  pending?: PendingMessage;
  replays: readonly RunReplay[];
  run: RunStreamState;
}

/**
 * True when the open session has nothing to show yet: no persisted turn, no
 * message waiting to be sent, and no run — neither a replay nor the one still
 * streaming.
 *
 * The welcome page and the transcript both ask this. It is the same question
 * the transcript used to answer inline; keeping it here is what lets App decide
 * whether the composer belongs centred on the page or pinned under the
 * transcript.
 */
export function isEmptyTranscript({ detail, pending, replays, run }: TranscriptSnapshot): boolean {
  if (pending !== undefined || replays.length > 0) return false;
  if (run.turns.length > 0 || run.finalContent !== undefined) return false;
  // An imported snapshot or writable copy can arrive with no messages. Those
  // sessions still carry research records, Evolve runs and history evidence,
  // so the welcome page must not hide the conversation column.
  if (detail?.researchSnapshot) return false;
  return (detail?.messages.length ?? 0) === 0;
}

/** What the welcome page is keyed by.
 *
 *  The page holds the category it was last given, so that a chip stays with the
 *  turn it was chosen for. That state belongs to one session: React's key is
 *  what ends it, and it has to end even when nothing is drawn between the two
 *  sessions. An existing session is named by its id. A draft has none — 新增会话
 *  clears the open session and creates the next one without a blank page in
 *  between — so each draft is named by its epoch instead; two drafts in a row
 *  (a create that failed, then another click) are still two pages. */
export function landingKey(session: { draftEpoch: number; sessionId?: string }): string {
  return session.sessionId ?? `draft-${session.draftEpoch}`;
}

/** The Session's configuration queue, as the landing decision reads it. */
export interface LandingConfiguration {
  /** A failed read is not "nothing to show": the page has something to say. */
  error?: unknown;
  legacyRequests: readonly unknown[];
  loading: boolean;
  requests: readonly unknown[];
}

/**
 * Whether the welcome page is what the session area shows.
 *
 * One definition, read by the page itself and by the header above it: the header
 * names a conversation that has content, so the empty page must not draw it. The
 * configuration queue is part of the question rather than a second one — a
 * request waiting for an answer is content, and its card needs the header's
 * context — which is also why a failed read keeps the transcript: it has an error
 * to show.
 */
export function isLandingPage({ configuration, loadingSession, running, transcript }: {
  configuration: LandingConfiguration;
  loadingSession: boolean;
  running: boolean;
  transcript: TranscriptSnapshot;
}): boolean {
  return !loadingSession && !running && isEmptyTranscript(transcript)
    && !configuration.requests.length && !configuration.legacyRequests.length
    && !configuration.loading && !configuration.error;
}

/**
 * Whether the task header is drawn at all.
 *
 * An empty Session's page is the welcome page, and the header — the name, the
 * timestamp, the 对话/轨迹 switch, the panel button — belongs to a conversation
 * that has something to read.
 *
 * Two things keep the rule honest:
 *
 *  - The trajectory view is not the welcome page, and the header holds the switch
 *    that leaves it, so hiding the header there would take away the way back.
 *    That exception is for a Session only: a draft has no board, and the frame
 *    between 新建会话 and the view reset must not draw the bar over the welcome
 *    page (the `Trajectory` element is not even mounted without a Session).
 *  - A read-only Session is not the welcome page's to rewrite. An archived
 *    Session and an imported evidence snapshot carry the only notice that says
 *    why they refuse writes, and #2217 leaves them unchanged; with an empty
 *    transcript they would otherwise lose the bar, the notice and the way back.
 *  - A Session whose own record has not arrived yet is not *known* to be empty.
 *    `landing` is true for that frame too (the transcript it reads is the empty
 *    one it has), and hiding the header for it would make the header blink on
 *    every open of an ordinary conversation. So while a Session is open and its
 *    record is still in flight, the header stays; a draft — which has no record
 *    coming — and a Session whose record arrived empty both lose it.
 */
export function showsSessionHeader({ detail, landing, readOnly, sessionId, view }: {
  detail: { messages: readonly unknown[] } | undefined;
  landing: boolean;
  readOnly: boolean;
  sessionId: string | undefined;
  view: "conversation" | "trajectory";
}): boolean {
  if (readOnly || !landing) return true;
  if (view === "trajectory" && sessionId !== undefined) return true;
  return sessionId !== undefined && detail === undefined;
}

