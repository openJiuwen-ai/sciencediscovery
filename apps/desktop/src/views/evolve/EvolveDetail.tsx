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
 * One search, as the 任务 tab of the right column.
 *
 * The three handoffs set the order and the shape: a row of totals first (what
 * the search reached), then the live score chart, then the search tree beside
 * its node list, and the budget last. Each block answers the question the one
 * above it raises — the totals say how far, the chart says how it got there,
 * the tree says what it tried, and the budget says what the trying cost.
 *
 * It is a panel mode rather than a modal: a search outlives the turn that
 * started it, and the reader has to be able to keep reading the conversation
 * while it runs.
 */

import { useEffect, useRef, useState } from "react";
import { isEvolveRunActive, type EvolveEventRecord, type EvolveRun } from "@sciencediscovery/schema";

import type { ApiClient } from "../../api/client.js";
import { stopEvolveRun, subscribeEvolveEvents } from "../../api/evolve.js";
import {
  adoptRunStatus,
  bestCandidate,
  elapsedSeconds,
  emptyRunView,
  evolveShortTitle,
  formatScore,
  headlineScore,
  isPlaceholderGoal,
  NPU_STAGES,
  populationMembers,
  reduceEvolveRecords,
  type EvolveRunView,
  type NpuStage,
} from "../../evolve/model.js";
import { evolveFailureLabel } from "../../evolve/status.js";
import { getLanguage, TEXT } from "../../text.js";
import { decideResume } from "../../evolve/resume-policy.js";
import { claimsEscape, enterDialog, isTopDialog, leaveDialog } from "../dialog-escape.js";
import { CandidateInspector } from "./CandidateInspector.js";
import { EvolveContinuePanel } from "./EvolveContinuePanel.js";
import { EvolveNodeList } from "./EvolveNodeList.js";
import { EvolveTree } from "./EvolveTree.js";
import { ScoreChart } from "./ScoreChart.js";

/** Between resumes: long enough for a restarting server to listen again. */
const REPLAY_POLL_MS = 2_000;

export interface EvolveDetailProps {
  client: ApiClient;
  /** Panel-level failures — a lost stream, a refused stop. */
  onError: (message: string) => void;
  /** The run record's own status may have moved; the cards read it. */
  onRunChanged: () => void;
  run: EvolveRun;
}

export function EvolveDetail({ client, onError, onRunChanged, run }: EvolveDetailProps) {
  const [eventView, setView] = useState<EvolveRunView>(() => ({
    ...emptyRunView(),
    algorithm: run.algorithm,
    status: run.status,
  }));
  const cursor = useRef(0);
  const lastStreamEventAt = useRef(0);
  const [selectedIndex, setSelectedIndex] = useState<number>();
  const [stopping, setStopping] = useState(false);
  /** The task column at the whole window, so a long search tree and its goal
   *  have the room the web panel's full screen gives them. It is a state of
   *  the same panel, not a second surface: Esc returns to the column and every
   *  reading keeps its place. */
  const [fullscreen, setFullscreen] = useState(false);
  /** Re-render once a second while the run is live, for the elapsed clock. */
  const [, setClock] = useState(0);
  // The subscription must not resubscribe because a parent re-rendered with a
  // new callback identity: it owns the replay cursor, and restarting it would
  // replay the whole log on every keystroke elsewhere.
  const callbacks = useRef({ onError, onRunChanged });
  useEffect(() => {
    callbacks.current = { onError, onRunChanged };
  }, [onError, onRunChanged]);

  useEffect(() => {
    const controller = new AbortController();
    cursor.current = 0;
    lastStreamEventAt.current = 0;
    setView({ ...emptyRunView(), algorithm: run.algorithm, status: run.status });
    setSelectedIndex(undefined);
    // Open from 0: the log is the source of truth, and replaying it is how a
    // panel opened after the fact renders exactly what a panel that watched the
    // whole search shows. A reconnect resumes from the last sequence folded.
    let resumes = 0;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      let received = 0;
      let folded = cursor.current;
      const pending = new Map<number, EvolveEventRecord>();
      const flush = (records: EvolveEventRecord[]) => {
        if (records.length) setView(current => reduceEvolveRecords(current, records));
      };
      void subscribeEvolveEvents(client, run.id, cursor.current, (record) => {
        if (disposed) return;
        received += 1;
        lastStreamEventAt.current = Date.now();
        if (record.sequence > cursor.current) cursor.current = record.sequence;
        if (record.sequence <= folded) return;
        // Keep a later event pending while an earlier frame can still arrive on this stream.
        pending.set(record.sequence, record);
        const ready: EvolveEventRecord[] = [];
        for (let next = pending.get(folded + 1); next; next = pending.get(folded + 1)) {
          ready.push(next);
          pending.delete(next.sequence);
          folded = next.sequence;
        }
        flush(ready);
      }, controller.signal)
        .then(() => {
          if (disposed) return;
          flush([...pending.values()]);
          // Re-read the record however the stream ended: a run whose sidecar
          // died settles without an event, and only the record's status says so.
          callbacks.current.onRunChanged();
          if (disposed) return;
          const decision = decideResume({ kind: "closed", received }, resumes);
          if (decision.kind === "resume") {
            resumes = decision.resumes;
            connect();
          } else if (decision.kind === "error") {
            callbacks.current.onError(decision.message);
          }
        })
        .catch((reason: unknown) => {
          if (controller.signal.aborted || disposed) return;
          flush([...pending.values()]);
          const decision = decideResume(
            { kind: "failed", reason: reason instanceof Error ? reason.message : String(reason) },
            resumes,
          );
          if (decision.kind === "resume") {
            resumes = decision.resumes;
            timer = setTimeout(connect, decision.delayMs);
          } else if (decision.kind === "error") {
            callbacks.current.onError(decision.message);
          }
        });
    };
    connect();
    return () => {
      disposed = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [client, run.id]);

  // The record is the authority on whether the search is over. A run that fails
  // before the sidecar sends `search_finished` settles without an event, so the
  // stop button has to follow `run.status` rather than the last event.
  useEffect(() => {
    setView((current) => adoptRunStatus(current, run.status));
  }, [run.status]);

  // Load the opening snapshot, then poll during SSE silence.
  // Read once more on a terminal status to pick up the last persisted events.
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const active = isEvolveRunActive(run.status);
    const pull = async () => {
      try {
        if (active && Date.now() - lastStreamEventAt.current < REPLAY_POLL_MS) return;
        const rows = await client.request<EvolveEventRecord[]>(
          `/api/evolve/runs/${encodeURIComponent(run.id)}/events?after=${cursor.current}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted || !Array.isArray(rows)) return;
        const fresh = rows.filter((record) => record.sequence > cursor.current);
        for (const record of fresh) cursor.current = Math.max(cursor.current, record.sequence);
        if (fresh.length > 0) setView((current) => reduceEvolveRecords(current, fresh));
      } catch {
        // A transient read failure leaves the cursor in place for the next pull.
      } finally {
        if (!controller.signal.aborted && active) {
          timer = setTimeout(() => void pull(), REPLAY_POLL_MS);
        }
      }
    };
    void pull();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [client, run.id, run.status]);

  const view = adoptRunStatus(eventView, run.status);
  const active = isEvolveRunActive(view.status);

  // A stop request is not a status: it is a wait for the record to settle. The
  // server takes seconds to cancel the candidates that are already running, and
  // clearing this when the HTTP call returns is what made those seconds look
  // like a click that did nothing. It ends when the run is no longer active —
  // whether that came from `search_finished` or from the record's own status.
  useEffect(() => {
    if (active || !stopping) return;
    setStopping(false);
  }, [active, stopping]);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setClock((tick) => tick + 1), 1_000);
    return () => clearInterval(timer);
  }, [active]);

  // Esc is the second way out of full screen, next to the toggle. The token is
  // taken only while the view is open so a candidate's source modal — which
  // enters the stack when it opens — keeps the key to itself.
  useEffect(() => {
    if (!fullscreen) return;
    const token = enterDialog();
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isTopDialog(token) || !claimsEscape(event)) return;
      event.preventDefault();
      setFullscreen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      leaveDialog(token);
    };
  }, [fullscreen]);

  const budget = run.goal.budget;
  const headline = headlineScore(view);
  const best = bestCandidate(view);
  const population = populationMembers(view);
  // The handoff states the gain as a percentage: the last step of the best
  // staircase, not the distance from the starting point — a search that went
  // from 0.14 to 0.73 in six steps did not improve by 439% on the last one.
  const gain = lastGain(view);
  const delta = gain === undefined || Math.abs(gain) < 0.0005
    ? undefined
    : `${gain > 0 ? "+" : ""}${gain.toFixed(3)}%`;
  const rising = gain !== undefined && gain > 0;
  const falling = gain !== undefined && gain < 0;
  const elapsed = elapsedSeconds(run);
  const title = evolveShortTitle(run.goal.statement);
  // Every failed run gets the translated category here, including records
  // written before the structured field existed. The producer's own sentence is
  // shown beside it in both locales now: it is the diagnostic detail, and the
  // panel no longer treats it as an English-only line.
  const failure = evolveFailureLabel(run);
  const failureDetail = run.status === "failed" ? run.failure?.message ?? run.error : undefined;
  const truncated = title !== run.goal.statement.trim();
  const algorithm = view.algorithm ?? run.algorithm;
  const scored = view.candidates.filter((candidate) => !candidate.running);
  const valid = scored.filter((candidate) => candidate.valid).length;
  const total = scored.length;
  const stage = algorithm === "puct"
    && run.goal.scorecard.criteria?.some((criterion) => criterion.measure.kind === "npu_job")
    ? view.stage
    : undefined;
  const selected = selectedIndex === undefined
    ? undefined
    : view.candidates.find((candidate) => candidate.nodeIndex === selectedIndex);
  const parent = selected?.parentIndex === null || selected?.parentIndex === undefined
    ? undefined
    : view.candidates.find((candidate) => candidate.nodeIndex === selected.parentIndex);
  const children = selected === undefined
    ? 0
    : scored.filter((candidate) => candidate.parentIndex === selected.nodeIndex).length;

  const stop = () => {
    if (stopping) return;
    setStopping(true);
    void stopEvolveRun(client, run.id)
      .then(() => callbacks.current.onRunChanged())
      .catch((reason: unknown) => {
        // The request itself failed, so nothing is winding down: put the
        // button back and say why rather than leaving it busy forever.
        setStopping(false);
        callbacks.current.onError(
          reason instanceof Error ? reason.message : String(reason),
        );
      });
  };

  return <div className={`evolve-detail${fullscreen ? " is-fullscreen" : ""}`}>
    <header className="evolve-task-head">
      <div className="evolve-task-heading">
        <span className="evolve-task-eyebrow">{TEXT.evolve.panel.eyebrow}</span>
        <h2 id="evolve-panel-title" title={run.goal.statement}>{title}</h2>
        {/* The one-line title is what the column can show; the task itself is
            still the user's, so it opens here rather than living only in the
            composer they started it from. */}
        {truncated ? <details className="evolve-task-goal">
          <summary>{TEXT.evolve.panel.fullTask}</summary>
          <p>{run.goal.statement}</p>
        </details> : null}
      </div>
      <div className="evolve-task-actions">
        {active ? <button
          aria-busy={stopping || undefined}
          className="evolve-task-stop"
          disabled={stopping}
          onClick={stop}
          title={TEXT.evolve.panel.stopHint}
          type="button"
        >
          {stopping ? TEXT.evolve.panel.stopping : TEXT.evolve.panel.stop}
        </button> : null}
        <button
          aria-pressed={fullscreen}
          className="evolve-task-fullscreen"
          onClick={() => setFullscreen((open) => !open)}
          title={fullscreen ? TEXT.evolve.panel.exitFullscreen : TEXT.evolve.panel.fullscreen}
          type="button"
        >
          {fullscreen ? TEXT.evolve.panel.exitFullscreen : TEXT.evolve.panel.fullscreen}
        </button>
      </div>
    </header>

    {/* The line lives between the fixed header and the scrolling body, so it
        stays visible wherever the reader had scrolled when they pressed
        stop — the button and the thing being wound down are one glance. */}
    {stopping && active ? <div className="evolve-stop-bar" role="status">
      <span aria-hidden="true" className="evolve-dot is-live" />
      {TEXT.evolve.panel.stoppingDetail}
    </div> : null}

    <div className="evolve-detail-scroll">
      <div className="evolve-notices">
        {isPlaceholderGoal(run.goal) ? <p className="evolve-notice is-warn">
          {TEXT.evolve.notice.placeholder}
        </p> : null}
        {failure ? <p className="evolve-notice is-error">
          {failure}
          {failureDetail
            ? <span className="evolve-notice-detail"> — {failureDetail}</span>
            : null}
        </p>
          : run.error ? <p className="evolve-notice is-error">{run.error}</p> : null}
        {run.droppedReasons?.length ? <div className="evolve-notice-detail">
          <ul className="evolve-dropped-reasons">
            {run.droppedReasons.map((reason, index) => <li key={`${index}-${reason}`}>{reason}</li>)}
          </ul>
        </div> : null}
      </div>

      <section className="evolve-overview">
        <div className="evolve-overview-cell is-best">
          <span className="evolve-overview-label">{TEXT.evolve.detail.best}</span>
          <span className="evolve-overview-value">
            {formatScore(headline)}
            {delta === undefined ? null : <span
              className={`evolve-overview-delta${rising ? " is-up" : falling ? " is-down" : " is-flat"}`}
            >
              {delta}
            </span>}
          </span>
        </div>
        <div className="evolve-overview-cell">
          <span className="evolve-overview-label">{TEXT.evolve.detail.valid}</span>
          <span className="evolve-overview-value">{valid}/{total}</span>
        </div>
        <div className="evolve-overview-cell">
          <span className="evolve-overview-label">{TEXT.evolve.detail.generations}</span>
          <span className="evolve-overview-value">{view.maxDepth}</span>
        </div>
        <div className="evolve-overview-cell">
          <span className="evolve-overview-label">{TEXT.evolve.detail.algorithm}</span>
          <span className="evolve-overview-value">{algorithm ?? "—"}</span>
        </div>
        <div className="evolve-overview-cell">
          <span className="evolve-overview-label">{TEXT.evolve.detail.tokens}</span>
          <span className="evolve-overview-value">{view.tokens}</span>
        </div>
      </section>

      {stage || view.roundStartedAt ? <RoundProgress since={view.roundStartedAt} stage={stage} /> : null}

      <section className="evolve-section">
        <h3 className="evolve-section-title">{TEXT.evolve.detail.chartTitle}</h3>
        <ScoreChart onSelect={setSelectedIndex} view={view} />
      </section>

      <section className="evolve-section">
        <h3 className="evolve-section-title">{TEXT.evolve.detail.treeTitle}</h3>
        <div className="evolve-tree-layout">
          <EvolveNodeList
            bestIndex={best?.nodeIndex}
            candidates={view.candidates}
            cdr={algorithm === "cdr"}
            onSelect={setSelectedIndex}
            population={population}
            selectedIndex={selectedIndex}
          />
          <EvolveTree
            bestIndex={best?.nodeIndex}
            candidates={view.candidates}
            cdr={algorithm === "cdr"}
            onSelect={setSelectedIndex}
            population={population}
            selectedIndex={selectedIndex}
          />
        </div>
      </section>

      <EvolveContinuePanel client={client} onError={onError} onRunChanged={onRunChanged} run={run} />

      <section className="evolve-section">
        <h3 className="evolve-section-title">{TEXT.evolve.detail.budgetTitle}</h3>
        <div className="evolve-budget">
          <BudgetRow
            label={TEXT.evolve.budget.tokens}
            text={`${group(view.tokens)} / ${group(budget.maxTokens)}`}
            value={view.tokens}
            limit={budget.maxTokens}
          />
          <BudgetRow
            label={TEXT.evolve.budget.elapsed}
            text={elapsed === null
              ? "—"
              : `${span(elapsed)} / ${span(budget.maxSeconds)}`}
            value={elapsed ?? 0}
            limit={budget.maxSeconds}
          />
          <BudgetRow
            label={TEXT.evolve.budget.nodes}
            text={`${view.expansions} / ${budget.expansions}`}
            value={view.expansions}
            limit={budget.expansions}
          />
        </div>
      </section>
    </div>

    {selected === undefined ? null : (
      <div className="evolve-node-drawer">
        <CandidateInspector
          best={best?.nodeIndex === selected.nodeIndex}
          candidate={selected}
          cdr={run.algorithm === "cdr"}
          childCount={children}
          client={client}
          onClose={() => setSelectedIndex(undefined)}
          parent={parent}
          runId={run.id}
        />
      </div>
    )}
  </div>;
}

/** One cell of the round bar. Drafting and submission share the first cell,
 *  so the bar is five parts on a single row. */
const ROUND_PARTS: ReadonlyArray<{ id: string; stages: readonly NpuStage[] }> = [
  { id: "prepare", stages: ["draft", "starting"] },
  { id: "rfdiffusion", stages: ["rfdiffusion"] },
  { id: "proteinmpnn", stages: ["proteinmpnn"] },
  { id: "protenix", stages: ["protenix"] },
  { id: "screen", stages: ["screen"] },
];

function roundPartState(stage: NpuStage, stages: readonly NpuStage[]): "done" | "current" | "" {
  const at = NPU_STAGES.indexOf(stage);
  const last = NPU_STAGES.indexOf(stages[stages.length - 1]!);
  if (at > last) return "done";
  if (at >= NPU_STAGES.indexOf(stages[0]!)) return "current";
  return "";
}

/** The current round, as the stages the job has actually reached.
 *  Named steps, not a percentage: a stage arrives when that step starts, and
 *  the bar does not guess how far through it the card is. */
export function RoundProgress({ since, stage }: { since?: string; stage?: NpuStage }) {
  const label = stage === undefined ? TEXT.evolve.detail.pendingNode : TEXT.evolve.detail.stages[stage];
  const partIndex = stage === undefined ? -1 : ROUND_PARTS.findIndex((part) => roundPartState(stage, part.stages) === "current");
  const started = since === undefined ? Number.NaN : Date.parse(since);
  const seconds = Number.isFinite(started) ? Math.max(0, (Date.now() - started) / 1000) : null;
  const elapsed = seconds === null ? "" : span(seconds);
  return <section className="evolve-round">
    <div className="evolve-round-head">
      <div className="evolve-round-heading">
        <span className="evolve-round-title">{TEXT.evolve.detail.progressTitle}</span>
        <strong className="evolve-round-stage">{label}</strong>
      </div>
      {elapsed ? <span className="evolve-round-elapsed">{elapsed}</span> : null}
    </div>
    {stage === undefined ? null : <div
      aria-label={TEXT.evolve.detail.progressTitle}
      aria-valuemax={ROUND_PARTS.length}
      aria-valuemin={1}
      aria-valuenow={partIndex + 1}
      aria-valuetext={elapsed ? `${label}, ${elapsed}` : label}
      className="evolve-round-track"
      role="progressbar"
    >
      {ROUND_PARTS.map((part, index) => {
        const state = roundPartState(stage, part.stages);
        const names = part.stages.map((name) => TEXT.evolve.detail.stages[name]);
        return <span
          className={`evolve-round-step${state === "done" ? " is-done" : state === "current" ? " is-current" : ""}${index % 2 === 0 ? " is-above" : " is-below"}`}
          key={part.id}
        >
          <span className="evolve-round-step-body">
            <span className="evolve-round-bar" />
            <span className="evolve-round-names">
              {names.map((name) => <span className="evolve-round-name" key={name}>{name}</span>)}
            </span>
          </span>
        </span>;
      })}
    </div>}
  </section>;
}

function BudgetRow({ label, limit, text, value }: {
  label: string;
  limit: number;
  text: string;
  value: number;
}) {
  const ratio = limit > 0 ? Math.min(1, Math.max(0, value / limit)) : 0;
  const over = limit > 0 && value > limit;
  return <div className="evolve-budget-row">
    <div className="evolve-budget-head">
      <span>{label}</span>
      <span className={over ? "is-over" : undefined}>{text}</span>
    </div>
    <div
      aria-label={label}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={Math.round(ratio * 100)}
      aria-valuetext={text}
      className={`evolve-budget-track${over ? " is-over" : ""}`}
      role="progressbar"
    >
      <div className="evolve-budget-fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
    </div>
  </div>;
}

/** The last improvement of the best-so-far staircase, as a percentage of the
 *  score it beat. Undefined while nothing has beaten the baseline. Exported
 *  because it is the reading behind the delta and is testable without a DOM. */
export function lastGain(view: EvolveRunView): number | undefined {
  if (view.algorithm === "cdr") return undefined;
  let best = view.baselineScore ?? -Infinity;
  let previous = -Infinity;
  for (const candidate of view.candidates) {
    if (!candidate.valid) continue;
    const score = candidate.gateScore ?? candidate.score;
    if (score === null || score === undefined || !Number.isFinite(score)) continue;
    if (score <= best) continue;
    previous = best;
    best = score;
  }
  if (!Number.isFinite(previous) || previous === 0) return undefined;
  return ((best - previous) / Math.abs(previous)) * 100;
}

/** Thousands separators, as the handoff prints token counts. */
function group(value: number): string {
  return value.toLocaleString("en-US");
}

/** A budget span as the handoff writes it: `46m53s`, `2h00m`. */
function span(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m${String(rest).padStart(2, "0")}s`;
  return `${rest}s`;
}
