// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file or in this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses from this software is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.

/**
 * The search, as a table.
 *
 * PUCT: tree-oriented — parent, depth, rank, visits, outcome.
 * OpenEvolve: evolution timeline — iteration, island, parent, score, cell, via, outcome.
 *
 * Three views do not repeat:
 * - Graph = spatial layout
 * - Grid = archive snapshot
 * - Table = chronological timeline
 */

import type { EvolveCandidateView, EvolveRunView } from "./model.js";

import { useLocale } from "../i18n/LocaleProvider.js";
import type { MessageKey } from "../i18n/messages.js";

import { verdictOf } from "./model.js";
import { rankScores } from "./search-graph-layout.js";

export interface SearchGraphTableProps {
  onSelect?: (nodeIndex: number) => void;
  selectedIndex?: number;
  view: EvolveRunView;
}

/**
 * What the cells say about a candidate nobody scored.
 *
 * The engine's `error` is prose — an English sentence addressed to a developer,
 * truncated at forty characters here — so it is never the answer; every answer
 * comes from `verdictOf` and an existing message key. The same text goes in the
 * score cell (there is no number to put there) and in the outcome cell.
 *
 * `undefined` means there is nothing truthful to say yet, and the cells print a
 * neutral `—`: a live row still being evaluated, the seed's baseline, or a
 * placeholder whose `expanded` record has not been folded. Calling those a
 * failure or "not significant" claims a measurement that never happened.
 */
function verdictText(
  candidate: EvolveCandidateView,
  t: (key: MessageKey) => string,
): string | undefined {
  switch (verdictOf(candidate)) {
    case "accepted":
      return undefined;
    case "cancelled":
      return t("evolve.refusal.cancelled");
    case "violated":
      // The constraint's own id, when there is one: "too slow" and "too big"
      // send the user to different edits, and "constraint" tells them neither.
      return candidate.rejectedBy ?? t("evolve.refusal.constraint-violated");
    case "failed":
      return t("evolve.refusal.candidate-failed");
    default:
      // `rejected` is two different rows: one the gate measured and turned
      // down, and one that has not been classified at all — the fold has no
      // `merged` record for it, so "did not beat the best" is a guess.
      return candidate.accepted === false ? t("evolve.refusal.below-threshold") : undefined;
  }
}

export function SearchGraphTable({ onSelect, selectedIndex, view }: SearchGraphTableProps) {
  const { t } = useLocale();
  const ranks = rankScores(view.candidates);
  const isOpenEvolve = view.algorithm === "openevolve";

  return <table className="evolve-table">
    <caption className="visually-hidden">{t("evolve.table.caption")}</caption>
    <thead>
      <tr>
        <th scope="col">#</th>
        <th scope="col">{t("evolve.table.parent")}</th>
        {isOpenEvolve ? (
          <>
            <th scope="col">{t("evolve.table.island")}</th>
            <th scope="col">{t("evolve.table.score")}</th>
            <th scope="col">{t("evolve.table.cell")}</th>
            <th scope="col">{t("evolve.table.via")}</th>
            <th scope="col">{t("evolve.table.outcome")}</th>
          </>
        ) : (
          <>
            <th scope="col">{t("evolve.table.depth")}</th>
            <th scope="col">{t("evolve.table.score")}</th>
            <th scope="col">{t("evolve.table.rank")}</th>
            <th scope="col">{t("evolve.table.visits")}</th>
            <th scope="col">{t("evolve.table.outcome")}</th>
          </>
        )}
      </tr>
    </thead>
    <tbody>
      {view.candidates.map((candidate) => {
        const rank = ranks.get(candidate.nodeIndex);
        const best = view.bestNodeIndex === candidate.nodeIndex;
        const parentLabel = candidate.parentIndex === null ? "—" : `#${candidate.parentIndex}`;
        const verdict = verdictText(candidate, t);
        // The score cell holds a measurement or the verdict that replaced it;
        // never the engine's own sentence about the candidate.
        const scoreLabel = candidate.score === null ? (verdict ?? "—") : candidate.score.toFixed(4);
        const outcomeLabel = best
          ? `★ ${t("evolve.table.accepted")}`
          : verdict ?? (candidate.accepted ? t("evolve.table.accepted") : "—");
        return <tr
          aria-selected={selectedIndex === candidate.nodeIndex}
          className={[
            candidate.valid ? undefined : "evolve-table-invalid",
            best ? "evolve-table-best" : undefined,
            candidate.cellVia === "migration" ? "evolve-table-migrated" : undefined,
          ].filter(Boolean).join(" ")}
          key={candidate.nodeIndex}
        >
          <th scope="row">
            <button
              className="evolve-table-index"
              onClick={() => onSelect?.(candidate.nodeIndex)}
              type="button"
            >
              {best ? "★ " : ""}#{candidate.nodeIndex}
            </button>
          </th>
          <td>{parentLabel}</td>
          {isOpenEvolve ? (
            <>
              <td className="evolve-table-island">
                <span className="evolve-table-island-dot" data-island={candidate.island ?? 0} />
                {candidate.island ?? 0}
              </td>
              <td>{scoreLabel}</td>
              <td className="evolve-table-cell">
                {candidate.complexityBin !== undefined && candidate.diversityBin !== undefined
                  ? `(${candidate.complexityBin},${candidate.diversityBin})`
                  : "—"}
              </td>
              <td>{candidate.cellVia ?? "—"}</td>
              <td>{outcomeLabel}</td>
            </>
          ) : (
            <>
              <td>{candidate.depth}</td>
              <td>{scoreLabel}</td>
              <td>{rank === undefined ? "—" : `${Math.round(rank * 100)}%`}</td>
              <td>{candidate.visits}</td>
              <td>{outcomeLabel}</td>
            </>
          )}
        </tr>;
      })}
    </tbody>
  </table>;
}
