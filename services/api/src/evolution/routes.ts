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
 * `/api/evolve/*` request handlers.
 *
 * Kept beside the orchestrator rather than inline in `http/index.ts`: the route
 * table there is already 2k lines, and these five handlers share a validator and
 * an SSE writer that have no other callers.
 *
 * The event route mirrors the session-run one: `Accept: text/event-stream` gets
 * a live stream that replays from disk first, anything else gets the JSON list.
 * One shape, two consumers — the dashboard follows live, a reload catches up.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

import type { EvolveEventRecord, EvolveGoal, ModelProfile } from "@sciencediscovery/schema";
import { isEvolveRunActive } from "@sciencediscovery/schema";

import { readJson } from "../http/body.js";
import { sendError, sendJson } from "../http/response.js";
import { SessionStoreHttpError, type SessionStore } from "../store.js";

import type { EvolveOrchestrator } from "./orchestrator.js";
import { persistedGoalIssue } from "./preflight.js";
import { EvolutionStoreError, type EvolutionStore } from "./store.js";

interface CreateRunBody {
  goal?: unknown;
  projectId?: string;
  resumedFromRunId?: string;
  sessionId?: string;
}




/**
 * Whether a Session is an imported snapshot — its role, not a marker on the run.
 *
 * Exported so the route table and its tests execute the same expression: a copy
 * restored before `sourceRunId` existed carries no marker, and the Session's role
 * is the only fact that tells it apart (#1368). A hand-written stand-in on the
 * test side left this line unexecuted (review F3 on #1572).
 */
export function importedSnapshotSessions(
  store: Pick<SessionStore, "getSession">,
): (sessionId: string) => boolean {
  return (sessionId) => store.getSession(sessionId)?.researchSnapshot?.role === "imported_snapshot";
}


export async function handleListRuns(
  response: ServerResponse,
  store: EvolutionStore,
  sessionId: string | null,
  /** Whether this Session is an imported snapshot. The caller owns Session metadata;
   *  a route that only sees runs cannot tell. */
  isImportedSnapshot: (sessionId: string) => boolean = () => false,
): Promise<void> {
  const runs = await store.listRuns(sessionId ?? undefined);
  // A list without a Session is the cross-Session view: one entry per search this
  // installation ran. A run restored from a package is a record of that snapshot and
  // stays visible only through its own Session, so importing the same package again
  // does not add rows here (#1368). The Session-scoped list is untouched: the
  // snapshot's own page still shows what the package carried.
  //
  // Copies restored before `sourceRunId` existed carry no marker. An imported
  // snapshot is read-only, so every run it holds is necessarily a restored copy; the
  // legacy rows are excluded by the Session's role. Copies inside an editable
  // `research_copy` Session are mixed with runs started there and remain an accepted
  // limitation — there is no fact on those rows that tells them apart.
  sendJson(response, 200, sessionId ? runs : runs.filter((run) => !run.sourceRunId && !isImportedSnapshot(run.sessionId)));
}


/**
 * One candidate's source, by the hash the event stream carries.
 *
 * Read off the disk the sidecar wrote it to rather than out of the CAS: a
 * candidate is not an artifact yet. Most of them are refused, and copying every
 * one into content-addressed storage would fill it with programs nobody keeps —
 * the copy happens when a user saves one, which is a decision, not a side
 * effect of having tried it.
 */
export async function handleGetCandidate(
  response: ServerResponse,
  store: EvolutionStore,
  candidates: { read: (runId: string, hash: string) => Promise<string | undefined> },
  runId: string,
  hash: string,
): Promise<void> {
  const run = await readRunOr404(response, store, runId);
  if (!run) return;
  const source = await candidates.read(runId, hash);
  if (source === undefined) {
    // A hash the run never produced, or a source pruned with its run. Either
    // way there is nothing to show, and saying "not found" beats an empty diff
    // that reads as "the candidate changed nothing".
    return sendError(response, 404, "Candidate source not found");
  }
  sendJson(response, 200, { hash, source });
}


export async function handleStopRun(
  response: ServerResponse,
  store: EvolutionStore,
  orchestrator: EvolveOrchestrator,
  runId: string,
): Promise<void> {
  const run = await readRunOr404(response, store, runId);
  if (!run) return;
  if (!isEvolveRunActive(run.status)) {
    // Already finished; report the run rather than an error, because the
    // browser routinely races the terminal event.
    return sendJson(response, 200, run);
  }
  await orchestrator.stop(runId);
  sendJson(response, 202, { runId, stopping: true });
}

/**
 * Re-create a failed search from the goal its record already holds.
 *
 * The desktop has no create-run route — runs normally come from the agent's
 * `create_evolve_run` tool after a design turn — so retry has to be its own
 * narrow route. It only ever starts a run from an existing failed record, so
 * the frozen scorecard, baseline and budget cannot be replaced by the client
 * and no new design turn is paid for. The orchestrator decides whether the
 * goal is still runnable (failed status, one live search per session, current
 * isolation) and returns a refusal the caller can show. */
export async function handleRetryRun(
  response: ServerResponse,
  store: EvolutionStore,
  orchestrator: EvolveOrchestrator,
  runId: string,
  sessions?: Pick<SessionStore, "assertSessionWritable">,
): Promise<void> {
  const run = await readRunOr404(response, store, runId);
  if (!run) return;
  // A corrupt or incomplete record must be refused before retry reads the goal
  // or creates a replacement run: a persisted goal missing its scorecard is a
  // client-visible validation error, not an internal crash.
  const malformed = persistedGoalIssue(run.goal);
  if (malformed) {
    return sendError(
      response,
      422,
      `Corrupt evolve run record ${run.id}: ${malformed}`,
      "EVOLVE_RUN_RECORD_INVALID",
    );
  }
  // A retry starts a new run, which writes to the Session, so an archived or
  // evidence-locked Session must be refused before anything is spent. The
  // stop route does not need this because it cannot create a run; the agent's
  // create path checks the same property before `create_evolve_run`.
  try {
    sessions?.assertSessionWritable(run.sessionId);
  } catch (error) {
    if (error instanceof SessionStoreHttpError) {
      return sendError(response, error.statusCode, error.message, error.code);
    }
    if (error instanceof Error && error.message === "Session is archived and read-only") {
      return sendError(response, 409, error.message);
    }
    throw error;
  }
  if (run.status !== "failed") {
    return sendError(response, 409, "Only a failed search can be retried.");
  }
  const result = await orchestrator.retry(run);
  if ("refusedBecause" in result) return sendError(response, 409, result.refusedBecause);
  sendJson(response, 201, result.run);
}

/**
 * Events, either as a list or as a live SSE stream.
 *
 * The stream replays from the log first and only then attaches to the live
 * feed, with records buffered in between — attaching after the replay would
 * drop anything that arrived while the file was being read, which on a fast
 * search is most of the interesting part.
 */
export async function handleRunEvents(
  request: IncomingMessage,
  response: ServerResponse,
  store: EvolutionStore,
  orchestrator: EvolveOrchestrator,
  runId: string,
  after: number,
): Promise<void> {
  const run = await readRunOr404(response, store, runId);
  if (!run) return;

  const wantsSse = /\btext\/event-stream\b/.test(request.headers.accept ?? "");
  if (!wantsSse) {
    sendJson(response, 200, await store.readEvents(runId, after));
    return;
  }

  response.writeHead(200, {
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "content-type": "text/event-stream; charset=utf-8",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
  });
  response.flushHeaders();

  let lastSequence = after;
  let buffering = true;
  const buffered: EvolveEventRecord[] = [];
  let sawTerminal = !isEvolveRunActive(run.status);

  const deliver = (record: EvolveEventRecord): void => {
    if (record.sequence <= lastSequence) return;
    lastSequence = record.sequence;
    writeSse(response, record);
    if (record.event.type === "search_finished") sawTerminal = true;
  };

  const unsubscribe = orchestrator.subscribe(
    runId,
    (record) => {
      if (buffering) {
        buffered.push(record);
        return;
      }
      deliver(record);
      if (sawTerminal) response.end();
    },
    // A run can settle without a `search_finished` — staging failed, or the
    // sidecar was never reached. Without this the socket waits for an event
    // that is never coming.
    () => { response.end(); },
  );
  response.once("close", unsubscribe);

  for (const record of await store.readEvents(runId, after)) deliver(record);
  buffering = false;
  for (const record of buffered.toSorted((left, right) => left.sequence - right.sequence)) deliver(record);
  if (sawTerminal) response.end();
}

function writeSse(response: ServerResponse, record: EvolveEventRecord): void {
  if (response.destroyed || response.writableEnded) return;
  response.write(`id: ${record.sequence}\n`);
  response.write(`data: ${JSON.stringify(record)}\n\n`);
}

async function readRunOr404(
  response: ServerResponse,
  store: EvolutionStore,
  runId: string,
): Promise<Awaited<ReturnType<EvolutionStore["readRun"]>>> {
  let run;
  try {
    run = await store.readRun(runId);
  } catch (error) {
    // An invalid id (path traversal, empty) reads as "not found" to the caller;
    // the store already refused to touch the filesystem.
    if (error instanceof EvolutionStoreError) {
      sendError(response, 404, "Evolve run not found");
      return undefined;
    }
    throw error;
  }
  if (!run) {
    sendError(response, 404, "Evolve run not found");
    return undefined;
  }
  return run;
}

