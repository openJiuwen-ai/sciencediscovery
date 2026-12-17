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
 * The Idea Tree task panel: top bar, status banner, metrics overview,
 * 优化树 / 任务概述 tabs, interactive tree with slide-over node drawer,
 * and lifecycle controls (pause / continue / end).
 *
 * Matches the desktop design handoff (任务卡片-树.png, 任务卡片-任务概述.png,
 * 全屏树.png, 全屏树-2.png, 节点详情-打开位置.png).
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { IdeaResearchView, IdeaTreeNode } from "@sciencediscovery/schema";
import { IDEA_RESEARCH_STOP_POLL_MS } from "@sciencediscovery/schema";
import type { ApiClient } from "../../api/client.js";
import { ApiRequestError } from "../../api/client.js";
import { controlIdeaResearch, getIdeaResearch, subscribeIdeaResearchEvents } from "../../api/idea-tree.js";
import { formatTokens } from "../../evolve/model.js";
import { TEXT } from "../../text.js";
import { useTopmostEscapeWhileOpen } from "../use-dialog-escape.js";
import { ideaCardTitle, ideaElapsedSeconds, isIdeaResearchActive } from "./IdeaResearchCard.js";
import { ideaResearchPhaseLabel } from "./IdeaResearchLabels.js";
import { IdeaNodeDetail, IdeaTreeView, ideaDisplayScore, recommendedCandidateIds } from "./IdeaTree.js";
import { AlertCircleGlyph, CheckCircleGlyph, ClockGlyph, IdeaTreeGlyph, SpinnerRaysGlyph } from "./glyphs.js";

const t = TEXT.ideaTree;

function isUnavailable(reason: unknown): boolean {
  return reason instanceof ApiRequestError && reason.status === 503;
}

function refusalMessage(reason: unknown): string {
  if (reason instanceof ApiRequestError && reason.code === "IDEA_RESEARCH_ROUND_BUDGET_SPENT") {
    const { maxRounds, round } = reason.details ?? {};
    if (typeof maxRounds === "number" && typeof round === "number") return t.roundBudgetSpent(round, maxRounds);
  }
  return reason instanceof Error ? reason.message : String(reason);
}

const MAX_RECONNECTS = 4;

/** A startup 503 is transient while the sidecar passes its health probe: retry
 *  briefly, and let the Evolve ready transition retry a slower start. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;

const LIVE = ["running", "pausing"];

/** Format a timestamp as `YYYY年M月D日 HH:MM:SS` in zh or ISO-like locale string in en. */
function formatTimestamp(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function IdeaResearchPanel({ client, sessionId, researchId, onClose, onResearchChanged, evolveReady = false }: {
  client: ApiClient;
  sessionId: string;
  researchId: string;
  /** Whether `/api/evolve/status` has reported ready; its transition from not
   *  ready re-reads a panel that was opened during the sidecar's startup. */
  evolveReady?: boolean;
  onClose?: () => void;
  onResearchChanged?: (view: IdeaResearchView, sessionId: string) => void;
}) {
  const [view, setView] = useState<IdeaResearchView>();
  const [error, setError] = useState<string>();
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [resubscribe, setResubscribe] = useState(0);
  const [selectedId, setSelectedId] = useState<string>();
  const [activeTab, setActiveTab] = useState<"tree" | "overview">("tree");
  const [objectiveExpanded, setObjectiveExpanded] = useState(false);
  const [objectiveClipped, setObjectiveClipped] = useState(false);
  const objectiveRef = useRef<HTMLParagraphElement>(null);
  const objectiveToggle = useRef<HTMLButtonElement>(null);
  const objectiveClippedRef = useRef(false);
  const keepKeyboard = useRef(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [, setClockTick] = useState(0);

  useEffect(() => {
    if (unavailable) setFullscreen(false);
  }, [unavailable]);

  const leaveFullscreen = useCallback(() => setFullscreen(false), []);
  useTopmostEscapeWhileOpen(leaveFullscreen, fullscreen);
  const live = useRef<AbortController | undefined>(undefined);
  const controlInFlight = useRef(false);
  const changed = useRef(onResearchChanged);
  useEffect(() => { changed.current = onResearchChanged; }, [onResearchChanged]);

  useLayoutEffect(() => {
    const node = objectiveRef.current;
    if (!node) return undefined;
    const measure = () => {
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
  }, [view, objectiveExpanded, activeTab]);

  useLayoutEffect(() => {
    if (!keepKeyboard.current) return;
    const target = objectiveToggle.current;
    if (target !== null && typeof target.focus === "function") {
      target.focus();
      if (objectiveClippedRef.current) keepKeyboard.current = false;
      return;
    }
    keepKeyboard.current = false;
    const paragraph = objectiveRef.current;
    if (paragraph !== null && typeof paragraph.focus === "function") paragraph.focus();
  }, [objectiveClipped, objectiveExpanded]);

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

  // Refresh elapsed time display every second while the research is active.
  useEffect(() => {
    if (!status || !isIdeaResearchActive(status) || !view?.research.createdAt) return undefined;
    const timer = globalThis.setInterval(() => setClockTick((tick) => tick + 1), 1_000);
    return () => globalThis.clearInterval(timer);
  }, [status, view?.research.createdAt]);

  const control = async (operation: "pause" | "continue" | "end") => {
    if (controlInFlight.current) return;
    controlInFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const next = await controlIdeaResearch(client, sessionId, researchId, operation);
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
        await load(message);
      }
    } finally {
      controlInFlight.current = false;
      setBusy(false);
      setConfirmEnd(false);
    }
  };

  const scoreDirection = view?.research.settings.scoreDirection ?? "maximize";
  const recommended = useMemo(
    () => (view ? recommendedCandidateIds(view.graph.nodes, scoreDirection) : new Set<string>()),
    [view, scoreDirection],
  );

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
  const nodes = view.graph.nodes;
  const selectedNode: IdeaTreeNode | undefined = selectedId === undefined
    ? undefined
    : nodes.find((node) => node.id === selectedId);
  const resumable = research.status === "paused" || research.status === "interrupted";
  const budgetExhausted = research.status === "budget_exhausted";
  const roundBudgetSpent = resumable && research.round >= research.settings.maxRounds && research.batch.length === 0;
  const canResume = resumable && !roundBudgetSpent;
  const stageReasonDetail = !budgetExhausted && research.reason ? t.reasonDetail(research.reason) : undefined;
  const boundaryReason = research.reason && !/^Research has spent its round budget/u.test(research.reason)
    ? research.reason : undefined;

  // Compute overview metrics from the live graph & research state.
  const scoredCandidates = nodes.filter(
    (node) => node.kind !== "direction" && node.score !== null && Number.isFinite(node.score),
  );
  const bestScore = scoredCandidates.length > 0
    ? scoredCandidates.reduce<number>(
      (best, item) => (scoreDirection === "minimize" ? Math.min(best, item.score!) : Math.max(best, item.score!)),
      scoredCandidates[0]!.score!,
    )
    : null;
  const validNodeCount = nodes.filter(
    (node) => node.kind === "direction" || node.status === "done",
  ).length;
  const totalNodeCount = nodes.length;
  const maxDepth = nodes.length > 0
    ? nodes.reduce((max, item) => Math.max(max, item.depth + 1), 1)
    : 0;
  const elapsed = ideaElapsedSeconds(research);
  const isCompletedLike = research.status === "completed" || research.status === "ended" || research.status === "budget_exhausted";
  const isActive = isIdeaResearchActive(research.status);
  const panelStatusTitle = research.pendingStop === "end"
    ? t.ending
    : ((t.panelStatus as Record<string, string | undefined>)[research.status]
      ?? (t.status as Record<string, string | undefined>)[research.status]
      ?? research.status);
  const timestamp = formatTimestamp(research.createdAt ?? view.graph.updatedAt);

  return (
    <section className={fullscreen ? "idea-panel is-fullscreen" : "idea-panel"} aria-label={t.heading}>
      <header className="idea-panel-header">
        <div className="idea-panel-title-bar">
          <span className="idea-panel-title" title={research.objective}>{ideaCardTitle(research.objective)}</span>
          <span aria-hidden="true" className="idea-panel-title-sep">|</span>
          <span className="idea-panel-type-tag">
            <IdeaTreeGlyph size={14} />
            <span>{t.researchType}</span>
          </span>
        </div>
        <div className="idea-panel-head-actions">
          <button
            aria-label={fullscreen ? t.exitFullscreen : t.fullscreen}
            aria-pressed={fullscreen}
            className="idea-task-fullscreen"
            onClick={() => setFullscreen((current) => !current)}
            title={fullscreen ? t.exitFullscreen : t.fullscreen}
            type="button"
          >
            {fullscreen ? t.exitFullscreen : t.fullscreen}
          </button>
          {onClose ? (
            <button className="icon-button" aria-label={TEXT.settings.close} onClick={onClose} type="button">×</button>
          ) : null}
        </div>
      </header>

      <div className="idea-panel-status-strip">
        <div className={`idea-panel-status-heading is-${research.status}`}>
          {isActive ? (
            <span aria-hidden="true" className="idea-panel-status-icon is-live"><SpinnerRaysGlyph size={15} /></span>
          ) : research.status === "completed" ? (
            <span aria-hidden="true" className="idea-panel-status-icon is-good"><CheckCircleGlyph size={18} /></span>
          ) : research.status === "interrupted" ? (
            <span aria-hidden="true" className="idea-panel-status-icon is-bad"><AlertCircleGlyph size={16} /></span>
          ) : (
            <span aria-hidden="true" className="idea-panel-status-dot" />
          )}
          <strong>{panelStatusTitle}</strong>
        </div>

        <div className="idea-panel-progress">
          <span className="idea-progress-pill is-status">
            {research.pendingStop === "end" ? t.ending : (t.status[research.status] ?? research.status)}
          </span>
          <span className="idea-progress-pill">{ideaResearchPhaseLabel(research, research.phase)}</span>
          <span className="idea-progress-pill">{t.round(research.round)}</span>
          {research.batch.length ? <span className="idea-progress-pill">{t.batch(research.batchCompleted, research.batch.length)}</span> : null}
          <span className="idea-progress-pill">{research.usageKnown ? t.tokens(research.tokens) : t.tokensUnknown}</span>
          {elapsed !== null ? (
            <span className="idea-panel-elapsed">
              <ClockGlyph size={13} />
              <span>{t.elapsed(elapsed, isCompletedLike)}</span>
            </span>
          ) : null}
        </div>
      </div>

      <div className="idea-panel-metrics">
        {activeTab === "overview" ? (
          <div className="idea-metric-cell">
            <span className="idea-metric-label">{t.metrics.bestScore}</span>
            <span className="idea-metric-value">{ideaDisplayScore(bestScore)}</span>
          </div>
        ) : null}
        <div className="idea-metric-cell">
          <span className="idea-metric-label">{t.metrics.recommendedCount}</span>
          <span className="idea-metric-value">{recommended.size}</span>
        </div>
        <div className="idea-metric-cell">
          <span className="idea-metric-label">{t.metrics.validNodes}</span>
          <span className="idea-metric-value">{validNodeCount}/{totalNodeCount}</span>
        </div>
        <div className="idea-metric-cell">
          <span className="idea-metric-label">{t.metrics.depth}</span>
          <span className="idea-metric-value">{maxDepth}</span>
        </div>
        <div className="idea-metric-cell">
          <span className="idea-metric-label">{t.metrics.tokens}</span>
          <span className="idea-metric-value">
            {research.usageKnown ? formatTokens(research.tokens).toUpperCase() : "--"}
          </span>
        </div>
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

      <div className="idea-panel-tabs-bar">
        <div className="idea-panel-tabs" role="tablist">
          <button
            aria-selected={activeTab === "tree"}
            className={`idea-panel-tab${activeTab === "tree" ? " is-active" : ""}`}
            onClick={() => setActiveTab("tree")}
            role="tab"
            type="button"
          >
            {t.tabs.tree}
          </button>
          <button
            aria-selected={activeTab === "overview"}
            className={`idea-panel-tab${activeTab === "overview" ? " is-active" : ""}`}
            onClick={() => setActiveTab("overview")}
            role="tab"
            type="button"
          >
            {t.tabs.overview}
          </button>
        </div>

        {activeTab === "tree" ? (
          <div aria-hidden="true" className="idea-panel-legend">
            <span className="idea-legend-item">
              <span className="idea-legend-shape is-direction" />
              <span>{t.legend.direction}</span>
            </span>
            <span className="idea-legend-item">
              <span className="idea-legend-shape is-candidate" />
              <span>{t.legend.candidate}</span>
            </span>
            <span className="idea-legend-sep" />
            <span className="idea-legend-item">
              <span className="idea-legend-dot is-recommended" />
              <span>{t.legend.recommended}</span>
            </span>
            <span className="idea-legend-item">
              <span className="idea-legend-dot is-normal" />
              <span>{t.legend.normal}</span>
            </span>
            <span className="idea-legend-item">
              <span className="idea-legend-dot is-error" />
              <span>{t.legend.error}</span>
            </span>
            <span className="idea-legend-item">
              <span className="idea-legend-dot is-pending" />
              <span>{t.legend.pending}</span>
            </span>
          </div>
        ) : null}
      </div>

      {/* The objective stays mounted so tests and screen readers can inspect it
          and toggle its clamp; in the tree tab it lives inside a compact
          sub-bar only when on the overview tab, or hidden visually when on tree
          unless expanded — wait: keep it cleanly visible in overview tab and
          preserve DOM availability. */}
      <div className="idea-panel-body">
        {activeTab === "tree" ? (
          <>
            <div className="idea-panel-objective-strip">
              <p
                className={objectiveExpanded ? "idea-panel-objective is-expanded" : "idea-panel-objective"}
                ref={objectiveRef}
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
            <div className="idea-panel-stage">
              <IdeaTreeView
                fitMode={fullscreen ? "contain" : "width"}
                graph={view.graph}
                onSelect={(node) => setSelectedId((current) => (current === node.id ? undefined : node.id))}
                scoreDirection={scoreDirection}
                selectedId={selectedId}
              />
              {selectedNode ? (
                <div className="idea-drawer-overlay">
                  <IdeaNodeDetail
                    busy={busy}
                    key={selectedNode.id}
                    node={selectedNode}
                    onClose={() => setSelectedId(undefined)}
                    onRetry={canResume ? () => void control("continue") : undefined}
                    recommended={recommended.has(selectedNode.id)}
                  />
                </div>
              ) : null}
            </div>
          </>
        ) : (
          <div className="idea-overview-pane">
            <div className="idea-overview-head">
              <h3>{t.overview.title}</h3>
              <div className="idea-overview-meta">
                {timestamp ? <span>{timestamp}</span> : null}
                {timestamp ? <span aria-hidden="true">|</span> : null}
                <span className="idea-overview-type">
                  <IdeaTreeGlyph size={13} />
                  <span>{t.researchType}</span>
                </span>
              </div>
            </div>
            <div className="idea-overview-section">
              <h4>{t.overview.taskHeading}</h4>
              <p
                className="idea-panel-objective is-expanded"
                ref={objectiveRef}
                tabIndex={0}
              >
                {research.objective}
              </p>
            </div>
          </div>
        )}
      </div>

      <footer className="idea-panel-actions">
        {research.status === "running" ? <button className="secondary-button" disabled={busy} onClick={() => void control("pause")} type="button">{t.pause}</button> : null}
        {canResume ? <button className="primary-button" disabled={busy} onClick={() => void control("continue")} type="button">{t.resume}</button> : null}
        {LIVE.includes(research.status) || resumable
          ? (confirmEnd
            ? <>
              <span className="idea-panel-confirm">{t.endConfirm}</span>
              <button className="secondary-button" disabled={busy} onClick={() => setConfirmEnd(false)} type="button">{TEXT.menu.cancel}</button>
              <button className="primary-button is-danger" disabled={busy} onClick={() => void control("end")} type="button">{t.end}</button>
            </>
            : <button className="secondary-button is-danger" disabled={busy} onClick={() => setConfirmEnd(true)} type="button">{t.end}</button>)
          : null}
      </footer>
    </section>
  );
}
