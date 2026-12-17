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
 * The Idea Tree task panel: progress, the tree, one node's detail, and the controls.
 *
 * Live updates come from the research's SSE stream, whose deltas are folded into the
 * view the client holds; the stream closes once the research stops, so a reconnect
 * refetches rather than replaying. A stream that fails is not the end of the panel: it
 * refetches and reconnects with a backoff, because the only other thing an error leaves
 * behind is a stale frame. Nothing here starts a research: reopening a session must show the
 * persisted state without beginning anything, which is why the only actions are the
 * ones the research's own status allows.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { IdeaResearchView, IdeaTreeNode } from "@sciencediscovery/schema";
import { IDEA_RESEARCH_STOP_POLL_MS } from "@sciencediscovery/schema";
import type { ApiClient } from "../../api/client.js";
import { ApiRequestError } from "../../api/client.js";
import { controlIdeaResearch, getIdeaResearch, subscribeIdeaResearchEvents } from "../../api/idea-tree.js";
import { TEXT } from "../../text.js";
import { useTopmostEscapeWhileOpen } from "../use-dialog-escape.js";
import { IdeaNodeDetail, IdeaTreeView } from "./IdeaTree.js";
import { ideaResearchPhaseLabel } from "./IdeaResearchLabels.js";

const t = TEXT.ideaTree;

/** A 503 means the Evolve sidecar is not up; that is a prerequisite, not an empty tree. */
function isUnavailable(reason: unknown): boolean {
  return reason instanceof ApiRequestError && reason.status === 503;
}

/** A refusal that arrives after the client-side guard, e.g. because another window
 *  advanced the research. Its code carries the numbers, so the error bar can
 *  explain it in the reader's language instead of printing the engine's English. */
function refusalMessage(reason: unknown): string {
  if (reason instanceof ApiRequestError && reason.code === "IDEA_RESEARCH_ROUND_BUDGET_SPENT") {
    const { maxRounds, round } = reason.details ?? {};
    if (typeof maxRounds === "number" && typeof round === "number") return t.roundBudgetSpent(round, maxRounds);
  }
  return reason instanceof Error ? reason.message : String(reason);
}

/** How many consecutive reconnect attempts a dropped stream gets before the panel
 *  stops retrying by itself and leaves the error on screen with 重试. */
const MAX_RECONNECTS = 4;

/** A startup 503 is transient while the sidecar passes its health probe: retry
 *  briefly, and let the Evolve ready transition retry a slower start. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

const LIVE = ["running", "pausing"];

export function IdeaResearchPanel({ client, sessionId, researchId, onClose, onResearchChanged, evolveReady = false }: {
  client: ApiClient;
  sessionId: string;
  researchId: string;
  /** Whether `/api/evolve/status` has reported ready; its transition from not
   *  ready re-reads a panel that was opened during the sidecar's startup. */
  evolveReady?: boolean;
  onClose?: () => void;
  /** Reported with the view whenever the panel learns a newer one from its own
   *  writes or reads, together with the session it was opened in. The card at the
   *  transcript's foot shows the same research from the session list, and a resume
   *  creates nothing that would make the shell read that list again, so the panel
   *  is the only place that knows. The session id travels with it because the
   *  panel can be closed while a request is still in flight: an answer for the
   *  session that is gone must not be written into the one on screen, and an
   *  answer for the session still shown is wanted even after the panel is gone. */
  onResearchChanged?: (view: IdeaResearchView, sessionId: string) => void;
}) {
  const [view, setView] = useState<IdeaResearchView>();
  const [error, setError] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 结束 is irreversible, so it asks first; the tree the research already grew
   *  stays, but the research cannot be resumed. */
  const [confirmEnd, setConfirmEnd] = useState(false);
  /** Bumped when the reader asks for another attempt after the reconnects ran out;
   *  it re-runs the stream effect. */
  const [resubscribe, setResubscribe] = useState(0);
  /** The selected node by id, not by value: a stream frame replaces the nodes it
   *  carries, so holding the old object would show a node that no longer matches the
   *  tree.
   *
   *  Selecting is a toggle (#2429): the detail below the tree has no close control
   *  of its own, and a second press on the same node is the way back to the whole
   *  drawing. A press on another node moves the detail there. */
  const [selectedId, setSelectedId] = useState<string>();
  /** Whether a clamped description shows in full. The text is the reader's own,
   *  so the block is clamped to six rendered lines and this is the way to the
   *  rest. */
  const [objectiveExpanded, setObjectiveExpanded] = useState(false);
  /** Whether the clamp is actually hiding text. A short text can wrap past six
   *  lines and a long one can fit inside them, so the authored line count and
   *  length cannot answer this: the rendered box has to. */
  const [objectiveClipped, setObjectiveClipped] = useState(false);
  const objectiveRef = useRef<HTMLParagraphElement>(null);
  const objectiveToggle = useRef<HTMLButtonElement>(null);
  /** The last measurement's answer, so the collapse hand-off can tell whether
   *  the control it just focused is about to be removed. */
  const objectiveClippedRef = useRef(false);
  /** Set when a collapse may take the control away, so the keyboard is handed
   *  to the paragraph rather than dropped on the page. */
  const keepKeyboard = useRef(false);
  /** Full screen is a mode of this column, not a second view: the panel stays
   *  mounted, so the tree, the selected node and the scroll position are the
   *  ones the reader left when they step back out (#1645). */
  const [fullscreen, setFullscreen] = useState(false);
  /** The unavailable branch draws no header, and therefore no way out of the
   *  mode: clearing it here keeps what is rendered and what is state in step, so
   *  a recovering sidecar cannot drop the reader back into full screen unasked
   *  (#1645 F4). */
  useEffect(() => {
    if (unavailable) setFullscreen(false);
  }, [unavailable]);
  /** Escape leaves the mode, and only while this column is the top layer. The
   *  shared hook takes the dialog token when the mode opens and gives it back
   *  when it closes, so a menu opened over the full screen answers the key first
   *  and this one keeps it only on top (#1645). The callback is stable because
   *  the hook re-binds its listener when it changes. */
  const leaveFullscreen = useCallback(() => setFullscreen(false), []);
  useTopmostEscapeWhileOpen(leaveFullscreen, fullscreen);
  const live = useRef<AbortController | undefined>(undefined);
  /** Held in a ref so reporting a view cannot change the identity of the reads
   *  and effects below: a caller that passes an inline lambda must not make the
   *  panel refetch. */
  const changed = useRef(onResearchChanged);
  useEffect(() => { changed.current = onResearchChanged; }, [onResearchChanged]);
  /** Whether the six-line clamp is hiding text, read from the rendered box.
   *
   *  `useLayoutEffect` because a passive one measures after the first paint: the
   *  header would grow a line later, which is visible as a jump and leaves the
   *  first frame without its control. The deps cover both ways the paragraph
   *  mounts: another research (its objective) and a remount after 503 → 重试
   *  (the view itself). */
  useLayoutEffect(() => {
    const node = objectiveRef.current;
    if (!node) return undefined;
    const measure = () => {
      // Expanded, this paragraph is the scroller rather than the clamped box, so
      // measuring it would report "nothing is hidden" and unmount the control the
      // reader is about to press again. The collapsed measurement is kept until
      // the text is clamped again (#1657 review, F3).
      if (objectiveExpanded) return;
      const clipped = node.scrollHeight - node.clientHeight > 1;
      objectiveClippedRef.current = clipped;
      setObjectiveClipped(clipped);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [view, objectiveExpanded]);

  /** Collapsing must not strand the keyboard. The control stays mounted while the
   *  clamp hides text, so the focus normally stays on it; the paragraph is the
   *  fallback if a render ever removes the control the click came from. */
  useLayoutEffect(() => {
    if (!keepKeyboard.current) return;
    const target = objectiveToggle.current;
    if (target !== null && typeof target.focus === "function") {
      target.focus();
      // A resize between the expand and the collapse can make the text fit: the
      // measurement in the same commit then removes this control. Keep the flag
      // for the commit that actually removes it; clear it only when the last
      // measurement says the control survives (#1657 review, F9).
      if (objectiveClippedRef.current) keepKeyboard.current = false;
      return;
    }
    keepKeyboard.current = false;
    const paragraph = objectiveRef.current;
    // Both are host nodes in the renderer, but `?.` is not a guard: a node-like
    // stand-in without `focus` would throw here instead of moving on.
    if (paragraph !== null && typeof paragraph.focus === "function") paragraph.focus();
  }, [objectiveClipped, objectiveExpanded]);

  /** A read or a control can answer after the panel is gone — the reader closed
   *  it, opened another research, or switched sessions — so its own state is only
   *  written while it is mounted. Reporting is different: the answer is still the
   *  truth for the session it was asked in, and that session, not the panel, is
   *  what decides whether it still applies. */
  const mounted = useRef(true);
  const unavailableRef = useRef(false);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const retryAttempt = useRef(0);
  const activeLoad = useRef<Promise<string | undefined> | undefined>(undefined);
  const queuedLoad = useRef<{ keepError?: string; resetRetry: boolean } | undefined>(undefined);
  const queuedWaiters = useRef<Array<(status: string | undefined) => void>>([]);
  const loadRef = useRef<(keepError?: string, resetRetry?: boolean) => Promise<string | undefined>>(async () => undefined);
  const readySeen = useRef(evolveReady);

  const changeUnavailable = useCallback((value: boolean) => {
    unavailableRef.current = value;
    setUnavailable(value);
  }, []);

  const clearRetryTimer = useCallback(() => {
    if (retryTimer.current !== undefined) {
      globalThis.clearTimeout(retryTimer.current);
      retryTimer.current = undefined;
    }
  }, []);

  const scheduleRetry = useCallback(() => {
    if (!mounted.current || retryTimer.current !== undefined) return;
    if (retryAttempt.current >= RETRY_DELAYS_MS.length) return;
    const delay = RETRY_DELAYS_MS[retryAttempt.current]!;
    retryAttempt.current += 1;
    retryTimer.current = globalThis.setTimeout(() => {
      retryTimer.current = undefined;
      if (mounted.current) void loadRef.current();
    }, delay);
  }, []);

  /** `keepError` is a control refusal that outlives the reload: the read refreshes the
   *  tree, but its own success or failure must not erase why the control was refused. */
  const performLoad = useCallback(async (keepError: string | undefined, resetRetry: boolean) => {
    clearRetryTimer();
    if (resetRetry) retryAttempt.current = 0;
    try {
      const next = await getIdeaResearch(client, sessionId, researchId);
      changed.current?.(next, sessionId);
      if (!mounted.current) return undefined;
      const recovering = unavailableRef.current;
      setView(next);
      // A later read that works is what makes the unavailable notice go away:
      // the service came back, and the panel should not keep saying it is down.
      changeUnavailable(false);
      setError(keepError);
      retryAttempt.current = 0;
      clearRetryTimer();
      // A stream 503 left the view on a live status while the stream stopped:
      // recovering the read must restart the subscription as well.
      if (recovering && LIVE.includes(next.research.status)) setResubscribe((count) => count + 1);
      return next.research.status;
    } catch (reason: unknown) {
      if (!mounted.current) return undefined;
      if (isUnavailable(reason)) {
        changeUnavailable(true);
        if (keepError !== undefined) setError(keepError);
        scheduleRetry();
      } else {
        changeUnavailable(false);
        clearRetryTimer();
        retryAttempt.current = 0;
        setError(keepError ?? refusalMessage(reason));
      }
      return undefined;
    }
  }, [client, changeUnavailable, clearRetryTimer, researchId, scheduleRetry, sessionId]);

  /** Single-flight read: an automatic trigger that arrives while a read is on
   *  the wire queues one fresh read after it instead of starting a duplicate. */
  const load = useCallback((keepError?: string, resetRetry = false): Promise<string | undefined> => {
    const request = { ...(keepError !== undefined ? { keepError } : {}), resetRetry };
    if (activeLoad.current !== undefined) {
      queuedLoad.current = request;
      return new Promise((resolve) => { queuedWaiters.current.push(resolve); });
    }
    const run = (async () => {
      let current: { keepError?: string; resetRetry: boolean } | undefined = request;
      let result: string | undefined;
      while (current !== undefined && mounted.current) {
        queuedLoad.current = undefined;
        result = await performLoad(current.keepError, current.resetRetry);
        current = queuedLoad.current;
      }
      queuedLoad.current = undefined;
      activeLoad.current = undefined;
      const waiters = queuedWaiters.current;
      queuedWaiters.current = [];
      for (const resolve of waiters) resolve(result);
      return result;
    })();
    activeLoad.current = run;
    return run;
  }, [performLoad]);
  loadRef.current = load;

  useEffect(() => {
    retryAttempt.current = 0;
    void load(undefined, true);
    return () => { clearRetryTimer(); };
  }, [clearRetryTimer, load]);

  useEffect(() => () => {
    mounted.current = false;
    clearRetryTimer();
  }, [clearRetryTimer]);

  // The status poll already watches a starting sidecar; its ready transition
  // re-reads a panel that was waiting on the startup 503 without a click.
  useEffect(() => {
    const was = readySeen.current;
    readySeen.current = evolveReady;
    if (evolveReady && !was && (unavailableRef.current || activeLoad.current !== undefined)) {
      void load(undefined, true);
    }
  }, [evolveReady, load]);

  // Follow the research only while the engine says it is live. A dropped stream
  // refetches and reconnects with a backoff: the subscription merges deltas into a
  // tree it builds itself, so the refetch is not a replay but the current state.
  const status = view?.research.status;
  useEffect(() => {
    if (!status || !LIVE.includes(status)) return undefined;
    live.current?.abort();
    const controller = new AbortController();
    live.current = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const follow = async () => {
      let lastStatus = status;
      try {
        await subscribeIdeaResearchEvents(client, sessionId, researchId, (next) => {
          lastStatus = next.research.status;
          setView(next);
        }, controller.signal);
        if (!LIVE.includes(lastStatus)) return;
      } catch (reason: unknown) {
        if (controller.signal.aborted) return;
        if (isUnavailable(reason)) {
          changeUnavailable(true);
          scheduleRetry();
          return;
        }
        setError(refusalMessage(reason));
      }
      if (controller.signal.aborted || ++attempt > MAX_RECONNECTS) return;
      timer = globalThis.setTimeout(() => {
        if (controller.signal.aborted) return;
        void load().then((current) => {
          if (!controller.signal.aborted && (!current || LIVE.includes(current))) void follow();
        });
      }, Math.min(30_000, 1_000 * 2 ** (attempt - 1)));
    };
    void follow();
    return () => {
      controller.abort();
      if (timer !== undefined) globalThis.clearTimeout(timer);
    };
  }, [changeUnavailable, client, researchId, scheduleRetry, sessionId, status, load, resubscribe]);

  const control = async (operation: "pause" | "continue" | "end") => {
    setBusy(true);
    setError(undefined);
    try {
      const next = await controlIdeaResearch(client, sessionId, researchId, operation);
      // The answer is the service's own state after the control, so it is also the
      // truth for every other place that shows this research — the session list
      // included. It is reported even if the reader closed the panel meanwhile:
      // pressing 继续 and then closing is the shortest path to the reported bug,
      // and the list is the thing that has to learn. Whether it still applies is
      // decided by the session it names, not by this component's life.
      changed.current?.(next, sessionId);
      if (!mounted.current) return;
      setView(next);
      retryAttempt.current = 0;
      clearRetryTimer();
      changeUnavailable(false);
    } catch (reason: unknown) {
      if (isUnavailable(reason)) {
        changeUnavailable(true);
        await load(undefined, true);
      } else {
        const message = refusalMessage(reason);
        setError(message);
        // The engine refused; re-read rather than leave the optimistic state behind,
        // but keep the refusal on the error bar: the reload is not its resolution.
        await load(message);
      }
    } finally {
      setBusy(false);
      setConfirmEnd(false);
    }
  };

  if (unavailable) {
    return (
      <div className="idea-panel">
        <p className="idea-panel-unavailable" role="alert">{t.unavailable}</p>
        <div className="idea-panel-actions">
          <button className="secondary-button" onClick={() => void load(undefined, true)} type="button">{t.retry}</button>
        </div>
      </div>
    );
  }
  if (!view) return <p className="idea-panel-loading">{error ?? TEXT.settings.loading}</p>;
  const research = view.research;
  // Re-read the node from the view that is on screen: a frame may have replaced it.
  const selectedNode = selectedId === undefined ? undefined : view.graph.nodes.find((node) => node.id === selectedId);
  const resumable = research.status === "paused" || research.status === "interrupted";
  // A spent budget is terminal: there is no 继续, and the engine's English reason is
  // replaced by a Chinese note that names the used and limit token counts.
  const budgetExhausted = research.status === "budget_exhausted";
  // The engine refuses `continue` once the rounds are spent and nothing is pending
  // (research_service.py), so offering the action here would only send the reader
  // into that refusal. The API refusal stays as the backstop for other clients.
  const roundBudgetSpent = resumable && research.round >= research.settings.maxRounds && research.batch.length === 0;
  const canResume = resumable && !roundBudgetSpent;
  // A recognized stage failure (e.g. `ideate: ...`) keeps its localized summary
  // and raw sentence even at the spent boundary: the round budget explains why
  // there is no 继续, while the stage reason explains why the research stopped.
  const stageReasonDetail = !budgetExhausted && research.reason ? t.reasonDetail(research.reason) : undefined;
  // At the spent boundary the budget paragraph already explains the engine's own
  // round-budget refusal, so repeating that sentence adds nothing. Every other
  // reason still belongs on the card: it is why the research stopped.
  const boundaryReason = research.reason && !/^Research has spent its round budget/u.test(research.reason)
    ? research.reason : undefined;
  return (
    <section className={fullscreen ? "idea-panel is-fullscreen" : "idea-panel"} aria-label={t.heading}>
      <header className="idea-panel-header">
        <div>
          <span className="eyebrow">{t.heading}</span>
          <p
            className={objectiveExpanded ? "idea-panel-objective is-expanded" : "idea-panel-objective"}
            ref={objectiveRef}
            // Expanded, the block is its own scroll container, so it has to be
            // reachable from the keyboard or the text past the ceiling can only
            // be read with a pointer.
            tabIndex={objectiveExpanded ? 0 : -1}
          >
            {research.objective}
          </p>
          {objectiveClipped || objectiveExpanded ? (
            <button
              aria-expanded={objectiveExpanded}
              className="link-button idea-panel-objective-toggle"
              onClick={() => {
                if (objectiveExpanded) keepKeyboard.current = true;
                setObjectiveExpanded((current) => !current);
              }}
              ref={objectiveToggle}
              type="button"
            >
              {objectiveExpanded ? t.objectiveCollapse : t.objectiveExpand}
            </button>
          ) : null}
        </div>
        <div className="idea-panel-head-actions">
          <button
            aria-label={fullscreen ? t.exitFullscreen : t.fullscreen}
            aria-pressed={fullscreen}
            className="idea-task-fullscreen"
            onClick={() => setFullscreen((current) => !current)}
            title={fullscreen ? t.exitFullscreen : t.fullscreen}
            type="button"
          >{fullscreen ? t.exitFullscreen : t.fullscreen}</button>
          {onClose ? <button className="icon-button" aria-label={TEXT.settings.close} onClick={onClose} type="button">×</button> : null}
        </div>
      </header>
      <div className="idea-panel-progress">
        <span>{research.pendingStop === "end" ? t.ending : (t.status[research.status] ?? research.status)}</span>
        <span>{ideaResearchPhaseLabel(research, research.phase)}</span>
        <span>{t.round(research.round)}</span>
        {research.batch.length ? <span>{t.batch(research.batchCompleted, research.batch.length)}</span> : null}
        <span>{research.usageKnown ? t.tokens(research.tokens) : t.tokensUnknown}</span>
      </div>
      {research.pendingStop ? (
        <p className="idea-panel-pending" role="status">
          {t.pending[research.pendingStop](research.stopPollMs ?? IDEA_RESEARCH_STOP_POLL_MS, research.round, research.settings.maxRounds)}
        </p>
      ) : null}
      {budgetExhausted
        ? <p className="idea-panel-reason">{t.budgetExhausted(research.usageKnown ? research.tokens : null, research.settings.maxTokens ?? null)}</p>
        : roundBudgetSpent
          ? <>
            <p className="idea-panel-reason">{t.roundBudgetSpent(research.round, research.settings.maxRounds)}</p>
            {boundaryReason
              ? <>
                <p className="idea-panel-reason">{t.reason(boundaryReason)}</p>
                {stageReasonDetail ? <p className="idea-panel-reason-detail">{stageReasonDetail}</p> : null}
              </>
              : null}
          </>
          : research.reason
            ? <>
              <p className="idea-panel-reason">{t.reason(research.reason)}</p>
              {stageReasonDetail ? <p className="idea-panel-reason-detail">{stageReasonDetail}</p> : null}
            </>
            : null}
      {error ? (
        <div className="idea-panel-error" role="alert">
          <span>{error}</span>
          <button
            className="secondary-button"
            onClick={() => { setError(undefined); setResubscribe((count) => count + 1); void load(undefined, true); }}
            type="button"
          >{t.retry}</button>
        </div>
      ) : null}
      <div className="idea-panel-body">
        <IdeaTreeView
          fitMode={fullscreen ? "contain" : "width"}
          graph={view.graph}
          onSelect={(node) => setSelectedId((current) => (current === node.id ? undefined : node.id))}
          selectedId={selectedId}
        />
        {selectedNode ? <IdeaNodeDetail node={selectedNode} /> : null}
      </div>
      <footer className="idea-panel-actions">
        {research.status === "running" ? <button className="secondary-button" disabled={busy} onClick={() => void control("pause")} type="button">{t.pause}</button> : null}
        {canResume ? <button className="secondary-button" disabled={busy} onClick={() => void control("continue")} type="button">{t.resume}</button> : null}
        {LIVE.includes(research.status) || resumable
          ? (confirmEnd
            ? <>
              <span className="idea-panel-confirm">{t.endConfirm}</span>
              <button className="secondary-button" disabled={busy} onClick={() => setConfirmEnd(false)} type="button">{TEXT.menu.cancel}</button>
              <button className="primary-button" disabled={busy} onClick={() => void control("end")} type="button">{t.end}</button>
            </>
            : <button className="secondary-button" disabled={busy} onClick={() => setConfirmEnd(true)} type="button">{t.end}</button>)
          : null}
      </footer>
    </section>
  );
}
