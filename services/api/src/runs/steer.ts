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

import type { ChatMessage } from "@sciencediscovery/schema";

/** One accepted steer and whether a model request has actually carried it. */
export interface SteerEntry {
  deliveredAt?: string;
  message: ChatMessage;
  /** Model-facing content when it differs from the stored message body, such
   *  as a queued message whose composer references expand into context notes. */
  promptContent?: string;
}

/**
 * The steer control a running executor can read.
 *
 * External executors keep their own conversation: a message written into this
 * inbox is not part of that history, so every task request re-attaches it. The
 * model gateway is the one place both the Hyperbot and JiuwenSwarm executors
 * pass through.
 */
export interface SteerControl {
  /** Every steer accepted for this run, in arrival order. */
  all(): readonly SteerEntry[];
  /** Steers no task request has carried yet. */
  pending(): readonly SteerEntry[];
  /** Mark the steers a request carried; the run's stream reports each once. */
  applied(ids: readonly string[]): void;
}

/** A steer is re-attached to every later task request, so the run's total is
 *  what a provider pays repeatedly. The limits bound that total, not one
 *  message: a single long correction is allowed while the run can afford it. */
export const MAX_STEERS_PER_RUN = 8;
export const MAX_STEER_CHARS_PER_RUN = 16_000;

export type SteerRefusal = "too_many" | "too_large";

export class SteerInbox implements SteerControl {
  private readonly entries = new Map<string, SteerEntry>();
  private closed = false;

  constructor(private readonly onApplied: (messages: readonly ChatMessage[]) => void) {}

  /** The model-facing text of one steer: the expanded prompt content when a
   *  queued message carried composer references, otherwise the stored body. */
  private static modelText(content: string, promptContent?: string): string {
    return promptContent ?? content;
  }

  /** Why this text cannot join the run, or `undefined` when it can.
   *
   *  The budget counts what every later model request actually re-attaches —
   *  `promptContent` when the steer expands references or runtime notices —
   *  not just the stored body, or a reference-heavy message could exceed the
   *  limit once and be paid for on every request. */
  acceptance(content: string, promptContent?: string): SteerRefusal | undefined {
    if (this.entries.size >= MAX_STEERS_PER_RUN) return "too_many";
    const attached = [...this.entries.values()].reduce((total, entry) =>
      total + SteerInbox.modelText(entry.message.content, entry.promptContent).length, 0);
    return attached + SteerInbox.modelText(content, promptContent).length > MAX_STEER_CHARS_PER_RUN ? "too_large" : undefined;
  }

  /** `false` means the run ended or its budget filled before the write landed:
   *  the caller must not claim delivery. */
  push(message: ChatMessage, promptContent?: string): boolean {
    if (this.closed || this.acceptance(message.content, promptContent) !== undefined) return false;
    this.entries.set(message.id, { message, ...(promptContent !== undefined ? { promptContent } : {}) });
    return true;
  }

  isClosed(): boolean {
    return this.closed;
  }

  /** Stop accepting steers and return the ones no model request carried. */
  close(): readonly SteerEntry[] {
    this.closed = true;
    return this.pending();
  }

  all(): readonly SteerEntry[] {
    return [...this.entries.values()];
  }

  pending(): readonly SteerEntry[] {
    return [...this.entries.values()].filter((entry) => entry.deliveredAt === undefined);
  }

  applied(ids: readonly string[]): void {
    const messages: ChatMessage[] = [];
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry === undefined || entry.deliveredAt !== undefined) continue;
      entry.deliveredAt = new Date().toISOString();
      messages.push(entry.message);
    }
    if (messages.length) this.onApplied(messages);
  }
}

/**
 * Live inboxes, keyed by run. They live in this process only: a run that
 * outlives an API restart has no in-flight turn left to steer, and the route
 * reports it as not running.
 */
const liveInboxes = new Map<string, SteerInbox>();

export function registerSteerInbox(runId: string, inbox: SteerInbox): void {
  liveInboxes.set(runId, inbox);
}

export function getSteerInbox(runId: string): SteerInbox | undefined {
  return liveInboxes.get(runId);
}

/** Stop accepting steers and return the ones no model request carried. */
export function releaseSteerInbox(runId: string): readonly SteerEntry[] {
  const inbox = liveInboxes.get(runId);
  if (inbox === undefined) return [];
  liveInboxes.delete(runId);
  return inbox.close();
}
