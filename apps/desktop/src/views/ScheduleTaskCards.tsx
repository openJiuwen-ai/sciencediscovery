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

import { useEffect, useRef, useState } from "react";

import type { ApiClient } from "../api/client.js";
import { listSchedules, type ScheduleTask } from "../api/schedules.js";
import { scheduleTimingLabel } from "../app/schedules.js";
import { TEXT } from "../text.js";

export interface ScheduleCreateCardModel {
  id: string;
  title: string;
  timing: ScheduleTask["timing"];
  createdAt: string;
  deleted: boolean;
  /** The assistant message whose turn created this task; fixed for the card's life.
   *  `null` means no creating turn existed when first observed. */
  anchorMessageId?: string | null;
  /** Whether the anchor (including an explicit null) is final. */
  anchorResolved?: boolean;
  task?: ScheduleTask;
}

interface MessageRef { id: string; role: string; createdAt: string }

/** Resolve a created-task card's transcript anchor.
 *  While the transcript is unsettled, a missing assistant turn keeps the card
 *  unresolved instead of pinning it to the current last message; the
 *  last-message fallback for panel-created tasks is only valid once settled. */
export function scheduleAnchorFor(messages: readonly MessageRef[], createdAt: string, settled: boolean): string | undefined {
  const at = Date.parse(createdAt);
  if (!Number.isFinite(at)) return undefined;
  const atOrAfter = messages.find((message) => message.role === "assistant" && Date.parse(message.createdAt) >= at);
  if (atOrAfter) return atOrAfter.id;
  return settled ? messages.at(-1)?.id : undefined;
}

export interface ScheduleCardsOptions {
  detailReady?: boolean;
  turnActive?: boolean;
  onScheduleActive?: (active: boolean) => void;
}

function storageKey(sessionId: string): string { return `schedule-create-cards:${sessionId}`; }

function readCached(sessionId: string): ScheduleCreateCardModel[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey(sessionId)) ?? "[]") as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is ScheduleCreateCardModel => typeof item === "object" && item !== null && typeof (item as ScheduleCreateCardModel).id === "string")
        .map((item) => ({
          ...item,
          createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
          deleted: item.deleted === true,
        }))
      : [];
  } catch { return []; }
}

function writeCached(sessionId: string, cards: ScheduleCreateCardModel[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(storageKey(sessionId), JSON.stringify(cards));
  } catch { /* best effort */ }
}

/** Poll a session's scheduled tasks into creation cards; a card stays with the
 *  task after it is deleted and marks itself 已删除, like the reference turn-tail card. */
export function useScheduleCards(
  client: ApiClient,
  sessionId: string | undefined,
  messages: readonly MessageRef[],
  options: ScheduleCardsOptions = {},
): ScheduleCreateCardModel[] {
  const onScheduleActive = options.onScheduleActive;
  const [cards, setCards] = useState<ScheduleCreateCardModel[]>(() => {
    return sessionId ? readCached(sessionId) : [];
  });
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  useEffect(() => {
    if (!sessionId) { setCards([]); onScheduleActive?.(false); return undefined; }
    setCards(readCached(sessionId));
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await listSchedules(client, sessionId, controller.signal);
        if (controller.signal.aborted) return;
        onScheduleActive?.(result.schedules.some((task) => task.state === "active"));
        setCards((current) => {
          const previous = new Map(current.map((card) => [card.id, card]));
          const next = new Map<string, ScheduleCreateCardModel>();
          for (const card of current) next.set(card.id, { ...card, deleted: true, task: undefined });
          for (const task of result.schedules) {
            const old = previous.get(task.id);
            const settled = options.detailReady !== false && options.turnActive !== true;
            const anchor = old?.anchorMessageId !== undefined
              ? { anchorMessageId: old.anchorMessageId, anchorResolved: old.anchorResolved ?? true }
              : (() => {
                const found = scheduleAnchorFor(messagesRef.current, task.createdAt, settled);
                if (found !== undefined) return { anchorMessageId: found, anchorResolved: true };
                if (settled) return { anchorMessageId: null, anchorResolved: true };
                return {};
              })();
            next.set(task.id, {
              id: task.id, title: task.title, timing: task.timing,
              createdAt: old?.createdAt ?? task.createdAt,
              ...anchor,
              deleted: false, task,
            });
          }
          const list = [...next.values()];
          writeCached(sessionId, list);
          return list;
        });
      } catch { /* keep the last card state */ }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 3_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [client, onScheduleActive, options.detailReady, options.turnActive, sessionId]);

  return cards;
}

interface Props {
  client: ApiClient;
  sessionId?: string;
  onOpen: (task: ScheduleTask) => void;
  onScheduleActive?: (active: boolean) => void;
}

/** Standalone list form of the cards (used by tests); the conversation anchors
 *  the same records beside the turn that created each task. */
export function ScheduleTaskCards({ client, sessionId, onOpen, onScheduleActive }: Props) {
  const cards = useScheduleCards(client, sessionId, [], { onScheduleActive });
  if (cards.length === 0) return null;
  return (
    <div className="schedule-card-list">
      {cards.map((card) => (
        <div className="schedule-task-card" data-schedule-id={card.id} key={card.id}>
          {card.task && !card.deleted ? (
            <button aria-label={TEXT.automation.card.openLabel(card.title)} className="schedule-task-card-open" onClick={() => onOpen(card.task!)} type="button">
              <span aria-hidden="true" className="schedule-task-card-icon">
                <svg fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 24 24" width="17">
                  <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
                </svg>
              </span>
              <span className="schedule-task-card-body">
                <span className="schedule-task-card-title">{card.title}</span>
                <span className="schedule-task-card-frequency">{scheduleTimingLabel(card.timing)}</span>
              </span>
              <span className="schedule-task-card-action">{TEXT.automation.card.open}</span>
            </button>
          ) : (
            <div className="schedule-task-card-open is-deleted">
              <span aria-hidden="true" className="schedule-task-card-icon">
                <svg fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 24 24" width="17">
                  <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
                </svg>
              </span>
              <span className="schedule-task-card-body">
                <span className="schedule-task-card-title">{card.title}</span>
                <span className="schedule-task-card-frequency">{TEXT.automation.card.deleted}</span>
              </span>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
