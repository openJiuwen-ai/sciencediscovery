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
 * A pre-research Idea Tree, read-only.
 *
 * Sessions created before the research API carry their tree on the legacy graph
 * route (`GET /api/sessions/:id/idea-tree/graph`), which returns the graph and a
 * flag saying a tree run happened. There is nothing to control there — no
 * research id, no stream, no lifecycle — so this surface only draws what the
 * route returned and lets a node be read. It never starts, retries or resumes
 * anything, which is the same rule the research panel keeps.
 */

import { useEffect, useRef, useState } from "react";
import type { IdeaTreeGraph, IdeaTreeNode } from "@sciencediscovery/schema";
import type { ApiClient } from "../../api/client.js";
import { ApiRequestError } from "../../api/client.js";
import { getIdeaTreeGraph } from "../../api/idea-tree.js";
import { TEXT } from "../../text.js";
import { IdeaNodeDetail, IdeaTreeView } from "./IdeaTree.js";

const t = TEXT.ideaTree;

/** The same short startup backoff the research list uses: a legacy graph read
 *  during cold start waits for the Evolve sidecar without becoming a permanent
 *  notice, and the ready transition covers a slower start. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

export interface LegacyIdeaTreeState {
  graph?: IdeaTreeGraph;
  loading: boolean;
  error?: string;
}

/**
 * The legacy tree, when the session has one and no research does.
 *
 * `enabled` is what keeps this off the ordinary path: a session with researches
 * is described by them, and asking the legacy route as well would only add a
 * request whose answer is ignored. A 503 is a temporary startup state, not an
 * empty tree, so it is reported instead of being read as "no legacy tree here",
 * and retried briefly (and on the Evolve ready transition) so a cold start
 * recovers without a manual action.
 */
export function useLegacyIdeaTree(
  client: ApiClient,
  sessionId: string | undefined,
  enabled: boolean,
  evolveReady = false,
): LegacyIdeaTreeState {
  const [state, setState] = useState<LegacyIdeaTreeState>({ loading: false });
  const recoverRef = useRef<() => void>(() => undefined);
  const readySeen = useRef(evolveReady);

  useEffect(() => {
    if (!sessionId || !enabled) {
      recoverRef.current = () => undefined;
      setState({ loading: false });
      return undefined;
    }
    // A different session (or a re-enabled read) starts from nothing: the previous
    // session's graph and error must not be painted while this session's read is
    // pending or if it fails. In-session retries call `load` directly and keep the
    // state they are retrying within.
    setState({ loading: true });
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let inFlight = false;
    let queued = false;
    let failed503 = false;
    const clearRetry = () => {
      if (timer !== undefined) {
        globalThis.clearTimeout(timer);
        timer = undefined;
      }
    };
    const load = async (retry = false): Promise<void> => {
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      clearRetry();
      if (!retry) attempt = 0;
      setState((current) => ({ ...current, loading: true }));
      try {
        const response = await getIdeaTreeGraph(client, sessionId);
        if (!active) return;
        failed503 = false;
        attempt = 0;
        clearRetry();
        setState({ graph: response.graph ?? undefined, loading: false });
      } catch (reason: unknown) {
        if (!active) return;
        if (reason instanceof ApiRequestError && reason.status === 503) {
          failed503 = true;
          setState((current) => ({ graph: current.graph, loading: false, error: t.unavailable }));
          if (!queued && attempt < RETRY_DELAYS_MS.length) {
            const delay = RETRY_DELAYS_MS[attempt]!;
            attempt += 1;
            clearRetry();
            timer = globalThis.setTimeout(() => {
              timer = undefined;
              if (active) void load(true);
            }, delay);
          }
        } else {
          failed503 = false;
          attempt = 0;
          clearRetry();
          setState((current) => ({
            graph: current.graph,
            loading: false,
            error: reason instanceof Error ? reason.message : String(reason),
          }));
        }
      } finally {
        inFlight = false;
        if (active && queued) {
          queued = false;
          attempt = 0;
          clearRetry();
          void load();
        }
      }
    };
    const recover = () => {
      if (inFlight) {
        queued = true;
        return;
      }
      if (failed503) void load();
    };
    recoverRef.current = recover;
    void load();
    return () => {
      active = false;
      clearRetry();
      if (recoverRef.current === recover) recoverRef.current = () => undefined;
    };
  }, [client, enabled, sessionId]);

  useEffect(() => {
    const was = readySeen.current;
    readySeen.current = evolveReady;
    if (evolveReady && !was) recoverRef.current();
  }, [evolveReady]);

  return state;
}

export function LegacyIdeaCard({ graph, onOpen }: { graph: IdeaTreeGraph; onOpen: () => void }) {
  return (
    <button className="evolve-run-card idea-run-card is-legacy" onClick={onOpen} type="button">
      <span aria-hidden="true" className="evolve-run-mark"><span className="idea-legacy-dot" /></span>
      <span className="evolve-run-text">
        <span className="evolve-run-title">{t.legacyCard}</span>
        <span className="evolve-run-meta"><span>{t.legacyHint}</span></span>
      </span>
      <span className="evolve-run-state is-quiet">{t.legacyCount(graph.nodes.length)}</span>
    </button>
  );
}

/** The legacy tree in the task tab: the drawing, one node's detail, no controls. */
export function LegacyIdeaTreePanel({ graph, onClose }: { graph: IdeaTreeGraph; onClose?: () => void }) {
  const [selectedId, setSelectedId] = useState<string>();
  const selected: IdeaTreeNode | undefined = selectedId === undefined
    ? undefined
    : graph.nodes.find((node) => node.id === selectedId);
  return (
    <section className="idea-panel" aria-label={t.detail.tree}>
      <header className="idea-panel-header">
        <div>
          <span className="eyebrow">{t.legacyCard}</span>
          <h2>{graph.objective || t.detail.tree}</h2>
        </div>
        {onClose ? <button aria-label={TEXT.settings.close} className="icon-button" onClick={onClose} type="button">×</button> : null}
      </header>
      <p className="idea-panel-reason">{t.legacyHint}</p>
      <div className="idea-panel-body">
        <IdeaTreeView graph={graph} onSelect={(node) => setSelectedId(node.id)} selectedId={selectedId} />
        {selected ? <IdeaNodeDetail node={selected} /> : null}
      </div>
    </section>
  );
}
