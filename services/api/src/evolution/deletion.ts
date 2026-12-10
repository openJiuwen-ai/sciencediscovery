// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { isEvolveRunActive, isEvolveRunLive } from "@sciencediscovery/schema";

import { apiLog } from "../logging.js";

import type { EvolveOrchestrator } from "./orchestrator.js";
import type { EvolutionStore } from "./store.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stop the searches a Session or Project deletion would orphan.
 *
 * A Session's delete guard only knows the conversation runs it stores; an
 * evolution search lives in the evolution store and keeps spending after the
 * record it was started for is gone. So before the delete commits, every live
 * search those Sessions own is asked to stop, and a record whose process no
 * longer holds it is settled here: `EvolveOrchestrator.stop` only reaches runs
 * in this process's `inFlight`, and a record left `running` with no owner would
 * be invisible spend forever.
 *
 * Snapshot runs are skipped: they are a record of what an imported package
 * carried, not work this installation started (#1368).
 */
export async function stopEvolveRunsForSessions(
  store: Pick<EvolutionStore, "listRuns" | "readRun" | "finishRun">,
  orchestrator: Pick<EvolveOrchestrator, "stop" | "isRunning">,
  sessionIds: Iterable<string>,
  reason: string,
): Promise<{ asked: number; settled: number }> {
  const wanted = new Set(sessionIds);
  if (!wanted.size) return { asked: 0, settled: 0 };
  let runs: Awaited<ReturnType<typeof store.listRuns>>;
  try {
    runs = (await store.listRuns()).filter((run) => wanted.has(run.sessionId) && isEvolveRunLive(run));
  } catch (error) {
    // One unreadable record must not make every Session and Project in the
    // installation undeletable. The delete proceeds; the unread search is the
    // residue this sweep could not name.
    apiLog.warn("evolve_runs_unreadable", { errorMessage: errorMessage(error) });
    return { asked: 0, settled: 0 };
  }
  let asked = 0;
  let settled = 0;
  for (const run of runs) {
    try {
      if (await orchestrator.stop(run.id, { cause: "user", reason })) asked += 1;
      // An in-flight run settles through its own terminal event. Forcing a
      // status here would race that event and could mask a genuine failure.
      if (orchestrator.isRunning(run.id)) continue;
      // The stop can finish a run between the list and this read; a terminal
      // record is not ours to overwrite with a synthetic `stopped`.
      const current = await store.readRun(run.id);
      if (!current || !isEvolveRunActive(current.status)) continue;
      await store.finishRun(run.id, "stopped");
      settled += 1;
    } catch (error) {
      // A deletion that already ran part-way must not be turned into a 500 by
      // one search it could not settle.
      apiLog.warn("evolve_run_stop_failed", { errorMessage: errorMessage(error), runId: run.id });
    }
  }
  if (asked || settled) {
    apiLog.info("evolve_runs_stopped_for_deletion", { asked, reason, settled });
  }
  return { asked, settled };
}
