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

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import type { WorkbenchSearchResponse, WorkbenchSearchResult } from "../api/types.js";
import { groupsFor, searchDetail, searchSnippet } from "../app/session-search.js";
import { TEXT } from "../text.js";
import { SearchHitIcon } from "./search-hit-icons.js";
import { DIALOG_SURFACE } from "./dialog-escape.js";
import { useTopmostEscape } from "./use-dialog-escape.js";

/** 全部 groups every hit by kind; a kind shows only that kind. */
export type SearchKindFilter = "all" | "project" | "session" | "artifact";

const KINDS: readonly SearchKindFilter[] = ["all", "project", "session", "artifact"];

const kindText = (kind: SearchKindFilter) => kind === "project" ? TEXT.sidebar.searchProjects
  : kind === "session" ? TEXT.sidebar.searchSessions
    : kind === "artifact" ? TEXT.sidebar.searchArtifacts : TEXT.sidebar.searchAll;

interface Props {
  /** The query the results belong to; the dialog is controlled by the workspace. */
  query: string;
  results?: WorkbenchSearchResponse;
  error?: string;
  kind: SearchKindFilter;
  onClose: () => void;
  onKind: (kind: SearchKindFilter) => void;
  /** Ask for the next page; only drawn when the route reported more. */
  onMore: () => void;
  /** The next page is on its way. */
  moreBusy: boolean;
  onPick: (result: WorkbenchSearchResult) => void;
  onQuery: (query: string) => void;
  onRetry: () => void;
}

/**
 * 搜索, as a dialog over the page.
 *
 * The column's title row carries the magnifier and nothing else: a search is a
 * moment, not a row that the list has to live under. Opening it puts the caret
 * in the field, and the footer says what is being looked through — 全部 groups
 * the hits by kind, newest first inside each kind, and 项目 / 会话 / 产物 show
 * only theirs.
 */
export function SearchDialog({
  query,
  results,
  error,
  kind,
  onClose,
  onKind,
  onMore,
  moreBusy,
  onPick,
  onQuery,
  onRetry,
}: Props) {
  const field = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(-1);
  /** Picking a hit is not closing: the app is about to move the reader there, so
   *  the focus follows the reader instead of coming back to the magnifier. */
  const moving = useRef(false);

  /**
   * This dialog is modal, so the rest of the window is not part of what the
   * reader is looking at while it is open.
   *
   * Everything outside the dialog's own ancestor chain is marked `inert`
   * (unfocusable, unclickable) rather than hidden: the surface behind is still
   * painted, it just cannot take the focus or a click. The element that opened
   * the search is captured here and given the focus back on close — the sidebar
   * magnifier, in practice — so no opener has to wire its own reference.
   */
  useEffect(() => {
    const current = panel.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    const inerted: Element[] = [];
    let node: Element | null = current;
    while (node?.parentElement) {
      for (const sibling of Array.from(node.parentElement.children)) {
        if (sibling === node || sibling.hasAttribute("inert")) continue;
        // A layer that is itself a dialog is not background: inerting the
        // settings page because a search opened over it would leave the reader
        // with a surface they can see and cannot use.
        if (sibling.matches(DIALOG_SURFACE)) continue;
        sibling.setAttribute("inert", "");
        inerted.push(sibling);
      }
      node = node.parentElement;
    }
    field.current?.focus();
    return () => {
      for (const element of inerted) element.removeAttribute("inert");
      // One owner of the focus return: this effect captured the opener, and it
      // is the only place that gives the focus back (the sidebar used to do it
      // again, which pulled the focus back even when a hit had been picked).
      // The opener may have been unmounted while the dialog was open (a session
      // switch or a list refresh); focusing a detached node is a no-op that
      // drops the focus on `body`, so it is checked first.
      if (!moving.current && opener?.isConnected) opener.focus();
    };
  }, []);

  /**
   * Tab stays inside the dialog. The footer's kinds are buttons, so a reader who
   * picked one has the focus there; without this, the next Tab walked into the
   * page behind the modal.
   */
  const trapTab = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const root = panel.current;
    if (!root) return;
    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), [tabindex='0']"),
    ).filter((element) => element.getClientRects().length > 0);
    const first = focusable[0];
    const last = focusable.at(-1);
    if (first === undefined || last === undefined) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
      return;
    }
    if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  // Escape closes the dialog wherever the focus sits (the field or a kind button).
  useTopmostEscape(onClose);

  const groups = groupsFor(results?.results ?? [], kind);
  const hits = groups.flatMap((group) => group.results);
  /** The list exists only when there is something in it: an empty answer, a
   *  failure or an untouched field draws a note, not a listbox. */
  const list = error === undefined && query.trim() !== "" && results !== undefined && hits.length > 0;
  /** One id per hit, stable across ArrowDown/ArrowUp, so the field can point at
   *  the highlighted row with `aria-activedescendant` (the focus itself never
   *  leaves the field while the reader walks the list). */
  const optionId = (hit: WorkbenchSearchResult) => `search-option-${hit.kind}-${hit.id}`;
  const activeHit = hits[active];

  return (
    <div
      className="search-overlay"
      onMouseDown={(event) => {
        // A click outside the panel closes it; a click inside does not. The
        // default is prevented because mousedown would move the focus to this
        // overlay — which cannot hold it — and take it away again from the
        // magnifier that closing hands it back to.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      <div aria-label={TEXT.sidebar.searchLabel} aria-modal="true" className="search-panel" onKeyDown={trapTab} ref={panel} role="dialog">
        <div className="search-panel-head">
          <svg aria-hidden="true" className="search-panel-glyph" fill="none" height="16" stroke="currentColor"
            strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="16">
            <circle cx="11" cy="11" r="7" />
            <path d="m16.5 16.5 4 4" />
          </svg>
          <input
            aria-activedescendant={list && activeHit !== undefined ? optionId(activeHit) : undefined}
            aria-autocomplete="list"
            aria-controls={list ? "search-results" : undefined}
            aria-expanded={list}
            aria-label={TEXT.sidebar.searchLabel}
            className="search-panel-input"
            ref={field}
            role="combobox"
            onChange={(event) => {
              setActive(-1);
              onQuery(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                const delta = event.key === "ArrowDown" ? 1 : -1;
                const count = hits.length;
                if (count === 0) return;
                event.preventDefault();
                setActive((current) => (current + delta + count) % count);
                return;
              }
              if (event.key === "Enter") {
                const hit = hits[active];
                if (hit !== undefined) {
                  event.preventDefault();
                  moving.current = true;
                  onPick(hit);
                }
              }
            }}
            placeholder={TEXT.sidebar.searchPlaceholder}
            type="text"
            value={query}
          />
          <button
            aria-label={TEXT.sidebar.searchClose}
            className="search-panel-close"
            onClick={onClose}
            title={TEXT.sidebar.searchClose}
            type="button"
          >
            ×
          </button>
        </div>

        <div className="search-panel-body">
          {error !== undefined ? (
            <p className="search-panel-note is-error" role="alert">
              {error}
              <button className="search-panel-retry" onClick={onRetry} type="button">
                {TEXT.sidebar.searchRetry}
              </button>
            </p>
          ) : query.trim() === "" ? (
            <p className="search-panel-note">{TEXT.sidebar.searchHint}</p>
          ) : results === undefined ? null : hits.length === 0 ? (
            <p className="search-panel-note">
              {/* With pages left, "nothing matches" is a claim about the whole
                  query: this kind simply has no hit inside what was loaded. */}
              {results.hasMore ? TEXT.sidebar.searchMoreAny : TEXT.sidebar.searchEmpty(query.trim())}
            </p>
          ) : (
            <div aria-label={TEXT.sidebar.searchLabel} id="search-results" role="listbox">
            {groups.map((group) => (
              <div aria-label={kindText(group.kind)} className="search-panel-group" key={group.kind} role="group">
                {kind === "all" ? (
                  <span className="search-panel-heading">{kindText(group.kind)}</span>
                ) : null}
                {group.results.map((result) => (
                  <button
                    aria-selected={list && activeHit === result}
                    className={`search-hit${list && activeHit === result ? " is-active" : ""}`}
                    id={optionId(result)}
                    key={`${result.kind}:${result.id}`}
                    role="option"
                    onClick={() => {
                      moving.current = true;
                      onPick(result);
                    }}
                    type="button"
                  >
                    <SearchHitIcon kind={result.kind} path={result.path} />
                    <span className="search-hit-text">
                      <span className="search-hit-label">{result.label}</span>
                      {searchDetail(result) === result.label ? null : (
                        <span className="search-hit-detail">{searchDetail(result)}</span>
                      )}
                      {searchSnippet(result) === undefined ? null : (
                        <span className="search-hit-snippet">{searchSnippet(result)}</span>
                      )}
                      {result.contentUnsearchable === undefined ? null : (
                        <span className="search-hit-note">{TEXT.sidebar.searchUnsearchable(result.contentUnsearchable)}</span>
                      )}
                    </span>
                  </button>
                ))}
              </div>
            ))}
            </div>
          )}
          {results !== undefined && results.hasMore ? (
            <div className="search-panel-more">
              {/* The route counts past the page it sent; say so rather than
                  letting the list look complete at the first 20 hits. Under a
                  kind filter the totals describe every kind, so the row stops
                  at saying that more exist. */}
              <span className="search-panel-more-count">
                {kind === "all" ? TEXT.sidebar.searchShown(results.results.length, results.total) : TEXT.sidebar.searchMoreAny}
              </span>
              <button
                className="search-panel-more-button"
                disabled={moreBusy}
                onClick={onMore}
                type="button"
              >
                {TEXT.sidebar.searchMore}
              </button>
            </div>
          ) : null}
        </div>

        <div className="search-panel-foot" role="group" aria-label={TEXT.sidebar.searchKinds}>
          {KINDS.map((option) => (
            <button
              aria-pressed={kind === option}
              className={`search-kind${kind === option ? " is-on" : ""}`}
              key={option}
              onClick={() => onKind(option)}
              type="button"
            >
              {option === "all" ? TEXT.sidebar.searchAll
                : option === "project" ? TEXT.sidebar.searchProjects
                  : option === "session" ? TEXT.sidebar.searchSessions : TEXT.sidebar.searchArtifacts}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
