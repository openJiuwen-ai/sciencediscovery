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

import { useEffect, useState } from "react";

import type { ApiClient } from "../api/client.js";
import { listSchedules, type ScheduleTask } from "../api/schedules.js";
import { scheduleTimingLabel } from "../app/schedules.js";
import { TEXT } from "../text.js";

interface Props {
  client: ApiClient;
  sessionId?: string;
  onOpen: (task: ScheduleTask) => void;
  /** Whether this Session currently has active tasks that may deliver turns. */
  onScheduleActive?: (active: boolean) => void;
}

interface CardRecord { id: string; title: string; timing: ScheduleTask["timing"]; deleted: boolean }

function storageKey(sessionId: string): string { return `schedule-create-cards:${sessionId}`; }

function readCached(sessionId: string): CardRecord[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey(sessionId)) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is CardRecord => typeof item === "object" && item !== null && typeof (item as CardRecord).id === "string") : [];
  } catch { return []; }
}

function writeCached(sessionId: string, cards: CardRecord[]): void {
  if (typeof localStorage === "undefined") return;
  try { localStorage.setItem(storageKey(sessionId), JSON.stringify(cards)); } catch { /* best effort */ }
}

/** Created scheduled tasks as transcript cards; a card stays with the task after
 *  it is deleted and marks itself 已删除, like the reference turn-tail card. */
export function ScheduleTaskCards({ client, sessionId, onOpen, onScheduleActive }: Props) {
  const [cards, setCards] = useState<CardRecord[]>(() => sessionId ? readCached(sessionId) : []);
  const [live, setLive] = useState<ScheduleTask[]>([]);

  useEffect(() => {
    if (!sessionId) { setCards([]); setLive([]); onScheduleActive?.(false); return undefined; }
    setCards(readCached(sessionId));
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await listSchedules(client, sessionId, controller.signal);
        if (controller.signal.aborted) return;
        setLive(result.schedules);
        onScheduleActive?.(result.schedules.some((task) => task.state === "active"));
        setCards((current) => {
          const next = new Map<string, CardRecord>();
          for (const card of current) next.set(card.id, { ...card, deleted: true });
          for (const task of result.schedules) {
            next.set(task.id, { id: task.id, title: task.title, timing: task.timing, deleted: false });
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
  }, [client, onScheduleActive, sessionId]);

  if (cards.length === 0) return null;
  return (
    <div className="schedule-card-list">
      {cards.map((card) => {
        const task = live.find((entry) => entry.id === card.id);
        return (
          <div className="schedule-task-card" data-schedule-id={card.id} key={card.id}>
            {task && !card.deleted ? (
              <button aria-label={TEXT.automation.card.openLabel(card.title)} className="schedule-task-card-open" onClick={() => onOpen(task)} type="button">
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
        );
      })}
    </div>
  );
}
