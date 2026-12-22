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
 * Continue a synthetic stub run from its last committed round.
 *
 * Production engines and snapshot runs stay read-only and say why. A second
 * click reuses the same request id so one continue cannot create two children.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { EvolveRun } from "@sciencediscovery/schema";

import type { ApiClient } from "../../api/client.js";
import {
  continueEvolveRun,
  getEvolveContinuePlan,
  type EvolveContinuePlan,
  type EvolveContinueResult,
} from "../../api/evolve.js";
import { TEXT } from "../../text.js";

interface Props {
  client: ApiClient;
  onError: (message: string) => void;
  onRunChanged: () => void;
  run: EvolveRun;
}

function localReason(run: EvolveRun): string | undefined {
  if (run.origin === "snapshot") return TEXT.evolve.continueRound.snapshot;
  if (run.goal.engine !== "stub") return TEXT.evolve.continueRound.production;
  return undefined;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Stable continue identity for one parent run and committed round.
 *  Short legal concatenations stay readable. Longer identities hash so the
 *  request id cannot grow past the server limit across chained continues. */
export async function continueRequestId(runId: string, engineRound: number, commitId: string): Promise<string> {
  const legacy = `desktop-${runId}-${commitId}`;
  if (legacy.length <= 128 && REQUEST_ID_PATTERN.test(legacy)) return legacy;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${runId}\n${engineRound}\n${commitId}`),
  );
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `desktop-${hex}`;
}

function roundIdentity(plan: EvolveContinuePlan | undefined): string | undefined {
  if (!plan?.lastRound) return undefined;
  return `${plan.lastRound.engineRound}\n${plan.lastRound.commitId}`;
}

export function EvolveContinuePanel({ client, onError, onRunChanged, run }: Props) {
  const [plan, setPlan] = useState<EvolveContinuePlan | undefined>();
  const [result, setResult] = useState<EvolveContinueResult | undefined>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const requestId = useRef<string | undefined>(undefined);
  const planEpoch = useRef(0);
  const shownRun = useRef(run.id);
  const shownRound = useRef<string | undefined>(undefined);
  const onErrorRef = useRef(onError);
  const onRunChangedRef = useRef(onRunChanged);
  onErrorRef.current = onError;
  onRunChangedRef.current = onRunChanged;
  const blocked = localReason(run);

  useEffect(() => {
    const epoch = ++planEpoch.current;
    if (shownRun.current !== run.id) {
      shownRun.current = run.id;
      shownRound.current = undefined;
      requestId.current = undefined;
      setPlan(undefined);
      setResult(undefined);
      setFailed(false);
    }
    if (blocked || typeof client.request !== "function") {
      setRefreshing(false);
      return;
    }
    // A progress update must not submit the plan from the previous read.
    setRefreshing(true);
    let cancelled = false;
    void getEvolveContinuePlan(client, run.id).then((next) => {
      if (cancelled || epoch !== planEpoch.current) return;
      const nextRound = roundIdentity(next);
      if (shownRound.current !== nextRound) {
        requestId.current = undefined;
        setResult(undefined);
        setFailed(false);
      }
      shownRound.current = nextRound;
      setPlan(next);
      setRefreshing(false);
    }).catch((reason: unknown) => {
      if (cancelled || epoch !== planEpoch.current) return;
      setRefreshing(false);
      onErrorRef.current(reason instanceof Error ? reason.message : String(reason));
    });
    return () => { cancelled = true; };
  }, [blocked, client, run.id, run.lastSeq, run.status]);

  const submit = useCallback(async (): Promise<void> => {
    if (busy || refreshing || !plan?.canContinue || !plan.lastRound) return;
    const epoch = planEpoch.current;
    const round = roundIdentity(plan);
    if (!requestId.current) {
      requestId.current = await continueRequestId(run.id, plan.lastRound.engineRound, plan.lastRound.commitId);
    }
    if (epoch !== planEpoch.current || round !== shownRound.current) return;
    setBusy(true);
    try {
      const next = await continueEvolveRun(client, run.id, {
        requestId: requestId.current,
        sessionId: run.sessionId,
        engineRound: plan.lastRound.engineRound,
        commitId: plan.lastRound.commitId,
        items: plan.nextItems ?? plan.lastRound.items,
      });
      if (epoch !== planEpoch.current || round !== shownRound.current) return;
      setResult(next);
      setFailed(false);
      onRunChangedRef.current();
    } catch (reason: unknown) {
      if (epoch !== planEpoch.current || round !== shownRound.current) return;
      setFailed(true);
      onErrorRef.current(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }, [busy, client, plan, refreshing, run.id, run.sessionId]);

  const reason = blocked
    ?? (plan && !plan.canContinue ? (plan.reason ?? TEXT.evolve.continueRound.noRound) : undefined);

  return (
    <section className="evolve-section evolve-continue">
      <h3 className="evolve-section-title">{TEXT.evolve.continueRound.title}</h3>
      <p className="evolve-continue-hint">{TEXT.evolve.continueRound.hint}</p>
      {run.resumedFromRunId ? <p>{TEXT.evolve.continueRound.parent(run.resumedFromRunId)}</p> : null}
      {reason ? <p className="evolve-continue-reason">{reason}</p> : null}
      {!reason && plan?.canContinue && plan.lastRound ? (
        <p className="evolve-continue-hint">{TEXT.evolve.continueRound.nextSource(
          plan.lastRound.items.map((item) => item.itemId).join(", ") || TEXT.evolve.continueRound.none,
          (plan.nextItems ?? []).filter((item) =>
            !plan.lastRound!.items.some((prior) => prior.itemId === item.itemId),
          ).map((item) => item.itemId).join(", ") || TEXT.evolve.continueRound.none,
        )}</p>
      ) : null}
      {!refreshing && !reason && plan?.canContinue ? (
        <button
          className="evolve-continue-button"
          disabled={busy}
          onClick={() => void submit()}
          type="button"
        >
          {busy ? TEXT.evolve.continueRound.continuing : TEXT.evolve.continueRound.continue}
        </button>
      ) : null}
      {!refreshing && failed ? (
        <>
          <p className="evolve-continue-reason">{TEXT.evolve.continueRound.failed}</p>
          <button className="evolve-continue-button" disabled={busy} onClick={() => void submit()} type="button">
            {TEXT.evolve.continueRound.retry}
          </button>
        </>
      ) : null}
      {result ? (
        <div className="evolve-continue-result">
          <p>{TEXT.evolve.continueRound.parent(result.parentRunId)}</p>
          <p>{TEXT.evolve.continueRound.child(result.childRun.id)}</p>
          <p>{TEXT.evolve.continueRound.reused(result.reused.join(", ") || TEXT.evolve.continueRound.none)}</p>
          <p>{TEXT.evolve.continueRound.recomputed(result.recomputed.join(", ") || TEXT.evolve.continueRound.none)}</p>
        </div>
      ) : null}
    </section>
  );
}
