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
 * The research-case index's state for the Session being viewed.
 *
 * This line reports one thing: how much of this scope's derived index is finished.
 * It is deliberately not a health indicator for the cases themselves, because a
 * case is saved whether or not it was ever indexed — so the worst reading here is
 * "find them by keyword", never "your work is missing". That is also why the line
 * keeps its last answer when a re-read fails instead of blanking out: the entries
 * are still there, and a blank would read as loss.
 *
 * A writable session can retry unfinished work. Pressing retry is the only way
 * this component writes anything; every other read is automatic.
 */

import { useCallback, useLayoutEffect, useRef, useState } from "react";

import type { ApiClient } from "../api/client.js";
import {
  caseIndexWork,
  readCaseIndexStatus,
  retryCaseIndex,
  type CaseIndexRetryResult,
  type CaseIndexScopeStatus,
} from "../api/case-index.js";
import { TEXT } from "../text.js";
import { readMemoryMetadata } from "./memory-metadata.js";

/** How often the line re-reads while work remains. A finished index stops it. */
const CASE_INDEX_POLL_MS = 4_000;

interface Props {
  client: ApiClient;
  sessionId: string;
  /** The index is switched off for this deployment; there is nothing to build. */
  disabled?: boolean;
  /** A locked session can show progress but cannot request a rebuild. */
  readOnly?: boolean;
  /**
   * A value that changes when something the index describes has changed — a save,
   * a restore. Polling stops once a scope is idle, so without this a case saved
   * after that would never appear in the panel.
   */
  refreshToken?: string | number;
}

/**
 * The one line that describes the state, chosen by what is wrong first.
 *
 * Order matters: "unavailable" outranks counts because a scope whose backend
 * cannot be reached has no meaningful progress, and "failed" outranks "pending"
 * because a failure is the thing a reader can act on.
 */
export function caseIndexSummary(status: CaseIndexScopeStatus, disabled: boolean): string {
  const text = TEXT.researchCase;
  if (disabled) return text.indexDisabled;
  if (status.unavailable) return text.indexUnavailable(status.unavailable);
  const { pending, building, ready, failed } = status.counts;
  if (failed) return text.indexFailed(failed);
  if (building) return text.indexBuilding(building);
  if (pending) return text.indexPending(pending);
  // A scope whose vectors are still missing is not finished, even when every term
  // entry is ready: a semantic search would silently miss those cases.
  if (status.semanticPending) return text.semanticPending(status.semanticPending);
  if (ready) return text.indexReady(ready);
  return text.indexIdle;
}

// Collapsing the right card unmounts this component. Retain just a completion
// signal for a running write, never its result or permissions across mounts.
const retryFlights = new WeakMap<ApiClient, Map<string, Promise<void>>>();

export function CaseIndexStatus({ client, sessionId, disabled = false, readOnly = false, refreshToken }: Props) {
  const [status, setStatus] = useState<CaseIndexScopeStatus | undefined>();
  const [retrying, setRetrying] = useState(false);
  const [outcome, setOutcome] = useState<CaseIndexRetryResult | undefined>();

  // A retry may settle after the panel is gone. Invalidate its follow-up
  // status read at commit time, before another session can be displayed.
  const owner = useRef<{
    client: ApiClient;
    sessionId: string;
    phase: "idle" | "writing" | "checking";
  } | null>(null);
  const refreshNow = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    setRetrying(false);
    setOutcome(undefined);
    if (disabled || readOnly) return;
    const flight = retryFlights.get(client)?.get(sessionId);
    const request: NonNullable<typeof owner.current> = { client, sessionId, phase: flight ? "writing" : "idle" };
    owner.current = request;
    if (flight) {
      setRetrying(true);
      void flight.then(() => {
        if (owner.current !== request) return;
        request.phase = "checking";
        refreshNow.current?.();
      });
    }
    return () => { owner.current = null; };
  }, [client, disabled, readOnly, sessionId]);

  useLayoutEffect(() => { setStatus(undefined); }, [client, disabled, sessionId]);

  const read = useCallback(async (signal: AbortSignal): Promise<CaseIndexScopeStatus | undefined> => {
    try {
      return await readMemoryMetadata(signal, request => readCaseIndexStatus(client, sessionId, request));
    } catch {
      // A read that fails is not an answer, so the previous one stays on screen.
      return undefined;
    }
  }, [client, sessionId]);

  // There is one timer and one authoritative status read across polling,
  // new messages and retry follow-ups. A superseded GET cannot publish or
  // schedule another poll, even if it finishes after a newer GET.
  useLayoutEffect(() => {
    if (disabled) return;
    let generation = 0;
    let readController: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      if (timer !== undefined) clearTimeout(timer);
      const current = ++generation;
      // Only status reads belong to this panel. A retry write survives collapse.
      readController?.abort();
      readController = new AbortController();
      const next = await read(readController.signal);
      if (current !== generation) return;
      if (next) setStatus(next);

      // A newer message can replace the retry's status GET. Let the winning
      // read release the button, but never release it during the POST.
      const request = owner.current;
      if (request?.phase === "checking") {
        request.phase = "idle";
        setRetrying(false);
      }

      // Recover from a transient read failure without replaying a write.
      if (!next || (!next.configuredOff && (caseIndexWork(next) > 0 || next.unavailable))) {
        timer = setTimeout(() => void tick(), CASE_INDEX_POLL_MS);
      }
    };
    refreshNow.current = () => void tick();
    void tick();
    return () => {
      refreshNow.current = null;
      generation += 1;
      readController?.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [disabled, read, refreshToken]);

  if (disabled) return null;
  if (!status) return null;
  // Hidden only when nothing optional is running and nothing is broken. A term
  // index that is off by configuration is quiet — unless a channel it left running
  // is failing, which the reader needs to see and can retry.
  const channelDown = status.backends?.some((backend) => backend.name !== "keyword" && backend.enabled
    && Boolean(backend.unavailable)) ?? false;
  const termOff = status.configuredOff ?? false;
  if (termOff && !status.semanticPending && !channelDown) return null;

  const work = caseIndexWork(status);
  const onRetry = async (): Promise<void> => {
    const request = owner.current;
    if (!request || request.client !== client || request.sessionId !== sessionId || request.phase !== "idle") return;
    let writes = retryFlights.get(client);
    if (writes?.has(sessionId)) return;
    if (!writes) {
      writes = new Map();
      retryFlights.set(client, writes);
    }
    const finished = Promise.withResolvers<void>();
    writes.set(sessionId, finished.promise);
    request.phase = "writing";
    setRetrying(true);
    setOutcome(undefined);
    try {
      const result = await retryCaseIndex(client, sessionId);
      if (owner.current !== request) return;
      setOutcome(result);
      request.phase = "checking";
      refreshNow.current?.();
    } catch {
      // The line keeps reporting what it last saw; the failure is not the
      // reader's to interpret as "cases are gone".
      if (owner.current === request) {
        request.phase = "idle";
        setRetrying(false);
      }
    } finally {
      writes.delete(sessionId);
      if (!writes.size) retryFlights.delete(client);
      finished.resolve();
    }
  };

  // Keep facts across locale changes and render the message in the current language.
  const outcomeText = !outcome ? undefined
    : outcome.unavailable ? TEXT.researchCase.indexUnavailable(outcome.unavailable)
    : outcome.semantic?.failed ? TEXT.researchCase.semanticPending(outcome.semantic.failed)
    : TEXT.researchCase.indexRetryDone(outcome.ready, outcome.failed);

  const failedReasons = status.entries
    .filter((entry) => entry.state === "failed" && entry.error)
    .slice(0, 3);

  return (
    <section className="case-index-status" aria-live="polite">
      <div className="case-index-heading">
        <span>{TEXT.researchCase.indexTitle}</span>
        <span className="case-index-scope">{TEXT.researchCase.indexScope(status.scopeId)}</span>
      </div>
      <p className={status.unavailable ? "case-index-line is-degraded" : "case-index-line"}>
        {caseIndexSummary(status, false)}
      </p>
      {failedReasons.length ? (
        <ul className="case-index-failures">
          {failedReasons.map((entry) => (
            <li key={entry.caseId}>
              <code>{entry.caseId.slice(0, 12)}</code>
              {" — "}
              {TEXT.researchCase.indexEntryFailed(entry.error ?? "")}
            </li>
          ))}
        </ul>
      ) : null}
      {outcomeText ? <p className="case-index-outcome">{outcomeText}</p> : null}
      {status.backends?.length ? (
        <ul className="case-index-backends">
          {status.backends.map((backend) => (
            <li key={backend.name} className={backend.unavailable ? "is-down" : backend.enabled ? "is-on" : "is-off"}>
              <span className="case-index-backend-name">
                {backend.name === "keyword" ? TEXT.researchCase.backendKeyword
                  : backend.name === "index" ? TEXT.researchCase.backendIndex
                    : TEXT.researchCase.backendSemantic}
              </span>
              <span className="case-index-backend-state">
                {backend.unavailable ? TEXT.researchCase.backendDown(backend.unavailable)
                  : backend.enabled ? TEXT.researchCase.backendOn : TEXT.researchCase.backendOff}
              </span>
              {backend.model ? (
                <span className="case-index-backend-model">{TEXT.researchCase.backendModel(backend.model)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {!readOnly && (work > 0 || status.unavailable || channelDown) ? (
        <button className="case-index-retry" disabled={retrying} onClick={() => void onRetry()} type="button">
          {retrying ? TEXT.researchCase.indexRetrying : TEXT.researchCase.indexRetry}
        </button>
      ) : null}
    </section>
  );
}
