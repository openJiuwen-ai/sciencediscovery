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

/**
 * The open session's unified background tasks, kept current while it is on
 * screen.
 *
 * A light poll (two seconds) keeps statuses and the capsule count fresh even
 * when no stream is attached. A failed read keeps the last good list and
 * retries on the next tick — the transcript and panel never show an error
 * banner for a background read. Every control action refreshes immediately so
 * the state the server returned is on screen at once, and the poll stays alive
 * after a failure or a hidden window.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import type { ApiClient } from "../api/client.js";
import {
  actBackgroundTask,
  EMPTY_BACKGROUND_COUNTS,
  listBackgroundTasks,
  type BackgroundTaskAction,
  type BackgroundTaskCounts,
  type BackgroundTaskKind,
  type BackgroundTaskView,
} from "../api/background-tasks.js";

/** How often the open session re-reads its background tasks while visible. */
export const BACKGROUND_POLL_MS = 2_000;

export interface BackgroundTaskActionResult {
  ok: boolean;
  error?: string;
}

export interface BackgroundTasksHandle {
  tasks: BackgroundTaskView[];
  counts: BackgroundTaskCounts;
  /** `kind:id` keys of tasks with an action on the wire. A card disables its
   *  controls while its task is held here, so a second press cannot repeat an
   *  action that already answered. */
  pending: ReadonlySet<string>;
  /** Re-read now; resolves when that read has answered. */
  refresh: () => Promise<void>;
  /** Pause, resume or stop one task. A refusal resolves `{ ok: false }` with
   *  the server's own explanation; the list is re-read either way. */
  act: (kind: BackgroundTaskKind, id: string, action: BackgroundTaskAction) => Promise<BackgroundTaskActionResult>;
}

const EMPTY_PENDING: ReadonlySet<string> = new Set();

export function useBackgroundTasks(
  client: ApiClient,
  sessionId: string | undefined,
): BackgroundTasksHandle {
  const [tasks, setTasks] = useState<BackgroundTaskView[]>([]);
  const [counts, setCounts] = useState<BackgroundTaskCounts>(EMPTY_BACKGROUND_COUNTS);
  const [pending, setPending] = useState<ReadonlySet<string>>(EMPTY_PENDING);
  const refreshRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  useEffect(() => {
    setTasks([]);
    setCounts(EMPTY_BACKGROUND_COUNTS);
    setPending(EMPTY_PENDING);
    if (sessionId === undefined) {
      refreshRef.current = () => Promise.resolve();
      return undefined;
    }

    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let chain: Promise<void> = Promise.resolve();

    const clearTimer = () => {
      if (timer !== undefined) {
        globalThis.clearTimeout(timer);
        timer = undefined;
      }
    };
    const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
    const arm = () => {
      clearTimer();
      if (!alive || hidden()) return;
      timer = globalThis.setTimeout(() => {
        timer = undefined;
        void refreshNow();
      }, BACKGROUND_POLL_MS);
    };

    const perform = async (): Promise<void> => {
      if (!alive) return;
      try {
        const next = await listBackgroundTasks(client, sessionId);
        if (!alive) return;
        setTasks(next.tasks);
        setCounts(next.counts);
      } catch {
        // A failed background read is quiet: the last good list stays on
        // screen, and the next poll tries again.
      }
    };

    const refreshNow = (): Promise<void> => {
      clearTimer();
      chain = chain
        .then(perform, perform)
        .then(() => {
          if (alive) arm();
        });
      return chain;
    };
    refreshRef.current = refreshNow;

    const onVisibility = () => {
      if (hidden()) clearTimer();
      else void refreshNow();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);

    void refreshNow();
    return () => {
      alive = false;
      clearTimer();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
      if (refreshRef.current === refreshNow) refreshRef.current = () => Promise.resolve();
    };
  }, [client, sessionId]);

  const refresh = useCallback(() => refreshRef.current(), []);

  const act = useCallback(async (
    kind: BackgroundTaskKind,
    id: string,
    action: BackgroundTaskAction,
  ): Promise<BackgroundTaskActionResult> => {
    const currentSession = sessionRef.current;
    if (currentSession === undefined) return { ok: false };
    const key = `${kind}:${id}`;
    setPending((current) => {
      const next = new Set(current);
      next.add(key);
      return next;
    });
    try {
      await actBackgroundTask(client, currentSession, kind, id, action);
      if (sessionRef.current === currentSession) await refreshRef.current();
      return { ok: true };
    } catch (reason: unknown) {
      if (sessionRef.current === currentSession) {
        await refreshRef.current().catch(() => undefined);
      }
      return { ok: false, error: reason instanceof Error ? reason.message : String(reason) };
    } finally {
      setPending((current) => {
        if (!current.has(key)) return current;
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }, [client]);

  return { tasks, counts, pending, refresh, act };
}
