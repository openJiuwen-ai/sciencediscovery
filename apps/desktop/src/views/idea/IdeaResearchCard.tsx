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
 * The session's Idea Tree research, as a card at the foot of the transcript.
 *
 * Matches the desktop design handoff (会话中任务交互条目.png):
 * - Left: 32x32 soft-rounded square with Idea Tree glyph.
 * - Middle: 1-line truncated research title, and a muted metadata subtitle
 *   showing elapsed duration when timestamps exist, or phase/round/tokens;
 *   on interrupted/failed states, an alert line with reason + inline 重试 action.
 * - Right: status pill — green 已完成, cyan 处理中 with spinner, pink 生成失败.
 */

import { useEffect, useState } from "react";
import type { IdeaResearchState, IdeaResearchSummary } from "@sciencediscovery/schema";
import { TITLE_COLUMNS, truncateColumns } from "../../text/columns.js";
import { TEXT } from "../../text.js";
import { ideaResearchPhaseLabel } from "./IdeaResearchLabels.js";
import { IdeaTreeGlyph, InfoAlertGlyph, SpinnerRaysGlyph } from "./glyphs.js";

const t = TEXT.ideaTree;

/** Title of the card: the objective's first line, folded to one short sentence.
 *  The cut follows the search card's rule, so a mixed list cuts and marks at the
 *  same width; the whole objective stays in the button's tooltip. */
export function ideaCardTitle(objective: string): string {
  const line = objective.replace(/\s+/g, " ").trim();
  if (!line) return t.heading;
  return truncateColumns(line, TITLE_COLUMNS);
}

/** The research's lifecycle status, in the active language; an unknown value
 *  renders as itself. */
export function ideaStatusLabel(status: IdeaResearchState["status"]): string {
  return (t.status as Record<string, string | undefined>)[status] ?? status;
}

/** Elapsed seconds derived from the research's persisted timestamps, or null
 *  when older records carry no `createdAt`. */
export function ideaElapsedSeconds(research: IdeaResearchState): number | null {
  if (!research.createdAt) return null;
  const started = Date.parse(research.createdAt);
  if (Number.isNaN(started)) return null;
  const live = isIdeaResearchActive(research.status);
  const ended = !live && research.updatedAt ? Date.parse(research.updatedAt) : Date.now();
  return Math.max(0, (Number.isNaN(ended) ? Date.now() : ended) - started) / 1000;
}

/** The tone suffix the stylesheet colours the state chip by. */
export function ideaStatusTone(status: IdeaResearchState["status"]): string {
  switch (status) {
    case "running":
    case "pausing":
      return "live";
    case "completed":
      return "good";
    case "interrupted":
      return "bad";
    case "budget_exhausted":
      return "warn";
    case "ended":
      return "quiet";
    default:
      return "quiet";
  }
}

export function isIdeaResearchActive(status: IdeaResearchState["status"]): boolean {
  return status === "running" || status === "pausing";
}

/** The state chip's text.
 *
 * A queued stop names the action the engine is completing: a generic "处理中"
 * while an end was queued is what used to hide `pausing` on the card for the
 * whole in-flight model call (#1625). */
export function ideaStateLabel(research: IdeaResearchState): string {
  if (research.pendingStop === "end") return t.ending;
  if (research.pendingStop === "pause" || research.status === "pausing") return ideaStatusLabel("pausing");
  if (isIdeaResearchActive(research.status)) return t.cardStatus.running;
  if (research.status === "completed") return t.cardStatus.completed;
  if (research.status === "interrupted") return t.cardStatus.failed;
  return ideaStatusLabel(research.status);
}

/** The session's researches as the Idea Tree block of the transcript: one card
 *  per research, in the order the list reports them. */
export function IdeaResearchCards({ onOpen, onRetry, views }: {
  onOpen: (researchId: string) => void;
  onRetry?: (researchId: string) => Promise<void> | void;
  views: readonly IdeaResearchSummary[];
}) {
  if (!views.length) return null;
  return (
    <div className="idea-cards">
      {views.map((view) => (
        <IdeaResearchCard
          key={view.research.id}
          onOpen={onOpen}
          onRetry={onRetry}
          view={view}
        />
      ))}
    </div>
  );
}

export function IdeaResearchCard({ onOpen, onRetry, view }: {
  onOpen: (researchId: string) => void;
  onRetry?: (researchId: string) => Promise<void> | void;
  view: IdeaResearchSummary;
}) {
  const research = view.research;
  const active = isIdeaResearchActive(research.status);
  const failed = research.status === "interrupted";
  const completed = research.status === "completed" || research.status === "ended" || research.status === "budget_exhausted";
  const [, setTick] = useState(0);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    if (!active || !research.createdAt) return;
    const timer = globalThis.setInterval(() => setTick((n) => n + 1), 1_000);
    return () => globalThis.clearInterval(timer);
  }, [active, research.createdAt]);

  const elapsed = ideaElapsedSeconds(research);
  const batchTotal = research.batch.length;
  const failureReason = failed
    ? (research.reason ? t.reason(research.reason) : t.cardStatus.failed)
    : undefined;
  const canRetry = failed && onRetry !== undefined
    && !(research.round >= research.settings.maxRounds && research.batch.length === 0);

  const handleRetry = async () => {
    if (!onRetry || retrying) return;
    setRetrying(true);
    try {
      await onRetry(research.id);
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div
      className={`evolve-run-card idea-run-card is-${research.status}${failed ? " is-idea-failed" : ""}`}
      title={[research.objective, ideaStateLabel(research)].join(" · ")}
    >
      <button
        className="idea-run-open"
        onClick={() => onOpen(research.id)}
        title={[research.objective, ideaStateLabel(research)].join(" · ")}
        type="button"
      >
        <span aria-hidden="true" className="evolve-run-mark idea-run-mark">
          <IdeaTreeGlyph size={16} />
        </span>
        <span className="evolve-run-text">
          <span className="evolve-run-title">{ideaCardTitle(research.objective)}</span>
          {failed && failureReason ? (
            <span className="idea-run-failure-line">
              <InfoAlertGlyph size={13} />
              <span className="idea-run-failure-text">{failureReason}</span>
            </span>
          ) : (
            <span className="evolve-run-meta idea-run-meta">
              {elapsed !== null ? <span className="idea-run-elapsed">{t.elapsed(elapsed, completed)}</span> : null}
              <span className="idea-run-phase">{ideaResearchPhaseLabel(research, research.phase)}</span>
              <span>{t.round(research.round)}</span>
              {batchTotal > 0 ? <span>{t.batch(research.batchCompleted, batchTotal)}</span> : null}
              <span>{research.usageKnown ? t.tokens(research.tokens) : t.tokensUnknown}</span>
            </span>
          )}
        </span>
        <span className={`evolve-run-state idea-run-state is-${ideaStatusTone(research.status)}`}>
          {active ? <span aria-hidden="true" className="evolve-run-spin"><SpinnerRaysGlyph size={11} /></span> : null}
          {ideaStateLabel(research)}
        </span>
      </button>
      {canRetry ? (
        <button
          className="idea-run-retry-link"
          disabled={retrying}
          onClick={() => void handleRetry()}
          type="button"
        >
          {t.retry}
        </button>
      ) : null}
    </div>
  );
}
