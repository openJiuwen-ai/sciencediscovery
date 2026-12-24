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
}

/** The session's scheduled tasks as cards in the conversation flow. Clicking a
 *  card opens its detail directly in the right-side automation panel. */
export function ScheduleTaskCards({ client, sessionId, onOpen }: Props) {
  const [tasks, setTasks] = useState<ScheduleTask[]>([]);

  useEffect(() => {
    if (!sessionId) { setTasks([]); return undefined; }
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await listSchedules(client, sessionId, controller.signal);
        if (!controller.signal.aborted) setTasks(result.schedules);
      } catch {
        // The conversation surface stays quiet; the task list simply keeps its last state.
      }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 3_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [client, sessionId]);

  if (tasks.length === 0) return null;
  return (
    <div className="schedule-card-list">
      {tasks.map((task) => (
        <div className="schedule-task-card" data-schedule-id={task.id} key={task.id}>
          <button aria-label={TEXT.automation.card.openLabel(task.title)} className="schedule-task-card-open" onClick={() => onOpen(task)} type="button">
            <span aria-hidden="true" className="schedule-task-card-icon">
              <svg fill="none" height="17" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6" viewBox="0 0 24 24" width="17">
                <circle cx="12" cy="12" r="8" /><path d="M12 7.5V12l3 2" />
              </svg>
            </span>
            <span className="schedule-task-card-body">
              <span className="schedule-task-card-title">{task.title}</span>
              <span className="schedule-task-card-frequency">{scheduleTimingLabel(task.timing)}</span>
            </span>
            <span className="schedule-task-card-action">{TEXT.automation.card.open}</span>
          </button>
        </div>
      ))}
    </div>
  );
}
