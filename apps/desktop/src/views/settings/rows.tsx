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

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { Loaded } from "../../app/use-loaded.js";
import { TEXT } from "../../text.js";

/** A titled block inside one settings page. Every page is a stack of these.
 *  The heading is the whole introduction: a sentence under it described the
 *  section to someone already looking at it, and every page opened with one. */
export function Group({ children, heading, actions, className }: {
  children: ReactNode; heading?: string; actions?: ReactNode;
  /** Extra classes for the section; `is-row-panel` opts it into the shared
   *  one-panel-per-group style (issue #2401). */
  className?: string;
}) {
  return (
    <section className={`settings-section${className ? ` ${className}` : ""}`}>
      {actions ? <div className="settings-list-heading">
        {heading ? <h3>{heading}</h3> : null}
        <div className="row-inline-control">{actions}</div>
      </div> : heading ? <h3>{heading}</h3> : null}
      {children}
    </section>
  );
}

/**
 * One label-and-control line.
 *
 * The hint is not drawn by default: it opens from the "!" affordance beside
 * the label, on hover and on keyboard focus, because a page of always-visible
 * grey explanations reads as a page of warnings. A row whose hint *is* the
 * answer (a status sentence, the clause that explains when a flip takes
 * effect) passes `hintVisible`, and a `status` row keeps it: a tooltip-only
 * state is a state nobody reads. A note is a separate, always-visible line
 * under both: a sentence about the row is read across the row, and its length
 * must never decide how wide the control is.
 */
export function Row({
  after,
  children,
  hint,
  hintVisible,
  note,
  title,
  tone,
}: {
  /** Something that belongs to the label itself and reads on from it — a value
   *  the row is about, printed right after the title in the same muted colour
   *  as a hint. Only the row whose label *is* a named value has one (设置 › 关于
   *  › 当前版本 v0.4.1); every other row has no reason to. */
  after?: ReactNode;
  children: ReactNode;
  hint?: string;
  /** Keeps the explanation visible instead of behind the "!" affordance.
   *  For the few hints that are themselves the answer: a status sentence the
   *  user cannot get by hovering (nothing tells them there is something to
   *  hover), or the clause that explains when a flip takes effect. */
  hintVisible?: boolean;
  note?: ReactNode;
  title: string;
  /** `stack` puts the control on its own line, for inputs too wide to sit beside their label.
   *  `status` lays the row out as label-left + indicator-right, vertically
   *  centred — for a status dot that belongs beside its text, never under it
   *  (a 10px dot on a full-width control line reads as a stray mark). */
  tone?: "stack" | "status";
}) {
  return (
    <div className={`settings-row${tone === "stack" ? " is-stack" : tone === "status" ? " is-status" : ""}${note ? " has-note" : ""}`}>
      <div className="row-title">
        <div>
          <strong>{title}</strong>
          {after === undefined ? null : <span className="row-after">{after}</span>}
          {hint === undefined ? null : hintVisible === true || tone === "status"
            ? <small>{hint}</small>
            : <HintAffordance hint={hint} title={title} />}
        </div>
      </div>
      <div className="row-control">{children}</div>
      {note ? <div className="row-note-line">{note}</div> : null}
    </div>
  );
}

/**
 * The "!" that carries a row's explanation.
 *
 * Hover and focus both open it — a reader who tabs to the mark gets the same
 * sentence as a reader who points at it — and Escape closes it without moving
 * focus, so the tab order does not jump. `aria-describedby` is what makes the
 * text part of the button's accessible description: a `role="tooltip"` alone
 * announces nothing. `aria-expanded` says whether it is showing, because the
 * text is rendered only while open, and a screen reader that reads the button
 * before the text exists would otherwise learn nothing from it.
 */
function HintAffordance({ hint, title }: { hint: string; title: string }) {
  const [open, setOpen] = useState(false);
  /** No room below the mark: the pane would clip the text, so open upwards. */
  const [above, setAbove] = useState(false);
  const id = useId();
  const mark = useRef<HTMLButtonElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const wrapper = useRef<HTMLSpanElement>(null);

  // The explanation has to be readable wherever the mark sits. It opens below
  // unless the nearest scroll container (or the window) has no room there — a
  // mark on the last visible row of a long settings page used to open its text
  // entirely outside the pane's clipped area, so pressing it showed nothing.
  const measure = useCallback(() => {
    if (typeof window === "undefined") return;
    const button = mark.current;
    const tip = text.current;
    if (!button || !tip) return;
    const buttonBox = button.getBoundingClientRect();
    const tipBox = tip.getBoundingClientRect();
    let bottom = window.innerHeight;
    for (let node = button.parentElement; node; node = node.parentElement) {
      const overflow = getComputedStyle(node).overflowY;
      if (overflow === "auto" || overflow === "scroll") {
        bottom = node.getBoundingClientRect().bottom;
        break;
      }
    }
    setAbove(buttonBox.bottom + 6 + tipBox.height > bottom);
  }, []);

  useLayoutEffect(() => {
    if (!open || typeof window === "undefined") return;
    measure();
    // A pane scroll or a window resize while the text is open can leave the
    // chosen side wrong, and then it is clipped again. Re-measure instead of
    // opening once and trusting the first frame.
    const onScrollOrResize = () => measure();
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, measure]);

  // Escape closes the text wherever the focus is. Bound to the mark it only
  // worked after a keyboard open: with the text opened by hover, Escape reached
  // the settings dialog and closed the whole page instead. Capture phase, so
  // the nearer thing takes the key before the dialog sees it.
  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  return (
    // The hover target is the wrapper, not the button: the pointer has to be
    // able to travel from the mark onto the text (to read it, select it, copy
    // it), and `onMouseLeave` on the button closed it the moment it set off.
    <span
      className={`row-hint${open ? " is-open" : ""}`}
      onMouseLeave={() => setOpen(false)}
      ref={wrapper}
    >
      <button
        aria-describedby={open ? id : undefined}
        aria-expanded={open}
        aria-label={TEXT.settings.hintAffordance(title)}
        className="row-hint-affordance"
        // A press inside the open text takes focus off the mark before the drag
        // can start a selection; closing on that blur is what made the sentence
        // unselectable after a click or a keyboard open. While the pointer is
        // over the hint it stays open, and leaving it is what closes it.
        onBlur={() => {
          if (wrapper.current?.matches?.(":hover") !== true) setOpen(false);
        }}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          // Kept for the keyboard path even though the document listener above
          // would also catch it; a focused button is the closest target.
          event.stopPropagation();
          setOpen(false);
        }}
        onMouseEnter={() => setOpen(true)}
        ref={mark}
        type="button"
      >
        !
      </button>
      {open ? (
        <span className={`row-hint-text${above ? " is-above" : ""}`} id={id} ref={text} role="tooltip">
          {hint}
        </span>
      ) : null}
    </span>
  );
}

/** An on/off control. `role="switch"` because it is one, and it carries the
 *  target's name so the button is not announced as a bare "开". */
export function Switch({
  disabled,
  label,
  onChange,
  small,
  value,
}: {
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
  /** The detail header's 32×16 variant, as the handoff draws it. */
  small?: boolean;
  value: boolean;
}) {
  return (
    <button
      aria-checked={value}
      aria-label={label}
      className={`switch${value ? " is-on" : ""}${small ? " is-small" : ""}`}
      disabled={disabled}
      onClick={() => onChange(!value)}
      role="switch"
      type="button"
    >
      <span className="switch-knob" />
    </button>
  );
}

const BULK_GLYPH = {
  "aria-hidden": true as const,
  fill: "none",
  height: 14,
  stroke: "currentColor",
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  strokeWidth: 2.4,
  viewBox: "0 0 24 24",
  width: 14,
};

/** A play mark inside a ring: the rows go on. */
const PlayGlyph = () => (
  <svg {...BULK_GLYPH}>
    <circle cx="12" cy="12" r="9.2" />
    <path d="M9 8 15.9 12 9 16Z" fill="currentColor" stroke="none" />
  </svg>
);

/** The power mark: the rows go off. */
const PowerGlyph = () => (
  <svg {...BULK_GLYPH}>
    <path d="M6.5 4.6a9.2 9.2 0 1 0 11 0" />
    <path d="M12 4v6.8" />
  </svg>
);

/**
 * The two writes that act on a whole list: every row on, every row off.
 *
 * 技能, MCP 服务器 and 专家 all present a list of switches, and a user who
 * wants none of them should not have to press each one. The buttons sit above
 * the list and say what they will do to it; the page decides what "all" means,
 * because only the page knows which of its rows have a switch of their own.
 *
 * They are drawn as one segmented control rather than two loose links: the
 * pair is a single choice about the list below — on or off — and a border
 * around them says so before either is read. `toolbar` is the handoff's other
 * drawing of the same pair: bare labels with a leading glyph, sized to stand
 * in a page's toolbar beside its filters instead of on a line of their own.
 */
export function BulkToggles({
  busy,
  enableDisabled,
  disableDisabled,
  onAll,
  variant = "segmented",
}: {
  busy?: boolean;
  enableDisabled?: boolean;
  disableDisabled?: boolean;
  onAll: (enabled: boolean) => void;
  variant?: "segmented" | "toolbar";
}) {
  const inline = variant === "toolbar";
  return (
    <div className={`settings-bulk${inline ? " is-toolbar" : ""}`}>
      <button className="bulk-button" disabled={busy || enableDisabled} onClick={() => onAll(true)} type="button">
        {inline ? <PlayGlyph /> : null}
        {TEXT.settings.enableAll}
      </button>
      <button className="bulk-button" disabled={busy || disableDisabled} onClick={() => onAll(false)} type="button">
        {inline ? <PowerGlyph /> : null}
        {TEXT.settings.disableAll}
      </button>
    </div>
  );
}

export function CatalogSearch({ label, placeholder = label, value, onChange }: {
  label: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="settings-catalog-search">
      <input
        aria-label={label}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        ref={input}
        type="search"
        value={value}
      />
      {value !== "" ? (
        <button
          aria-label={TEXT.settings.skills.clearSearch}
          onClick={() => { onChange(""); input.current?.focus(); }}
          type="button"
        >
          <svg aria-hidden="true" fill="none" height="14" stroke="currentColor" strokeLinecap="round" strokeWidth="1.8" viewBox="0 0 24 24" width="14">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}

/** A select whose options are plain strings; used where the value is already
 *  the wire format and translating it would only add a mapping to maintain. */
export function Select({
  disabled,
  label,
  onChange,
  options,
  value,
}: {
  disabled?: boolean;
  label: string;
  onChange: (next: string) => void;
  options: { disabled?: boolean; label: string; value: string }[];
  value: string;
}) {
  return (
    <select
      aria-label={label}
      className="field-select scale-select"
      disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      value={value}
    >
      {options.map((option) => (
        <option disabled={option.disabled} key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

/** Mutually exclusive choices, for the two- or three-way switches.
 *
 * `disabledReason` is both the accessible description and a visible line under
 * the control: a pill that cannot be pressed must say why, or it reads as a
 * press that was ignored. */
export function Pills({
  disabled,
  disabledReason,
  label,
  onChange,
  options,
  value,
}: {
  disabled?: boolean;
  disabledReason?: string;
  label: string;
  onChange: (next: string) => void;
  options: { label: string; title?: string; value: string }[];
  value: string;
}) {
  const noteId = useId();
  const describedBy = disabled && disabledReason ? noteId : undefined;
  return (
    <div className="seg-pills-field">
      <div
        aria-describedby={describedBy}
        aria-label={label}
        className="seg-pills"
        role="group"
      >
        {options.map((option) => (
          <button
            aria-describedby={describedBy}
            aria-pressed={option.value === value}
            className={option.value === value ? "active" : ""}
            disabled={disabled}
            key={option.value}
            onClick={() => onChange(option.value)}
            title={disabled ? disabledReason : option.title}
            type="button"
          >
            {option.label}
          </button>
        ))}
      </div>
      {describedBy ? <small className="row-note is-warn seg-pills-note" id={noteId}>{disabledReason}</small> : null}
    </div>
  );
}

export function Tag({ children, tone }: { children: ReactNode; tone?: string }) {
  return <span className={`settings-tag${tone ? ` is-${tone}` : ""}`}>{children}</span>;
}

/**
 * A page's layout while its first read is in flight.
 *
 * This is the cache-miss frame only: a revisit paints the remembered answer
 * instead. It draws the blocks the loaded page will draw, at the same sizes,
 * so the answer lands without moving what is already on screen. The label is
 * the one thing a screen reader announces; the blocks themselves carry no
 * information and are hidden from it.
 */
export function SkeletonRegion({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div aria-busy="true" aria-label={label} className="settings-skeleton" role="status">
      {children}
    </div>
  );
}

/** One stand-in block inside a `SkeletonRegion`. Shape classes decide its size. */
export function SkeletonBlock({ className }: { className?: string }) {
  return <span aria-hidden="true" className={`settings-skeleton-block${className ? ` ${className}` : ""}`} />;
}

/**
 * The one loading/error frame every page shares.
 *
 * A failed read renders the reason and a retry rather than an empty page: on a
 * settings screen an empty list is a claim about the server's state, and it is
 * the wrong claim when the request is what failed.
 *
 * Both stand-in states come back inside a section so that a page is never an
 * unlabelled blank while it fetches — the heading the user just clicked is
 * still on screen when the answer arrives underneath it. A page with a shape
 * of its own passes `skeleton`, which replaces the single loading line only on
 * the cache-miss path; a remembered answer is drawn by `children` as before.
 */
export function LoadGate<T>({
  children,
  loaded,
  skeleton,
}: {
  children: (value: T) => ReactNode;
  loaded: Loaded<T>;
  /** First-paint stand-in for a page whose loading state has a layout shape. */
  skeleton?: ReactNode;
}) {
  if (loaded.error) {
    const failure = (
      <section className="settings-section">
        <div className="settings-empty is-error">
          <p>{loaded.error}</p>
          <button className="secondary-button" onClick={loaded.reload} type="button">
            {TEXT.settings.retry}
          </button>
        </div>
      </section>
    );
    // A pane opened from its last answer keeps that answer when the refresh
    // fails: a stale list under a visible failure is more useful than an empty
    // page, and the retry sits right there. Without a value there is nothing
    // to keep, so the failure is the whole page, exactly as before.
    if (loaded.value === undefined) return failure;
    return (
      <>
        {failure}
        {children(loaded.value)}
      </>
    );
  }
  if (loaded.value === undefined) {
    if (skeleton !== undefined) return <>{skeleton}</>;
    return (
      <section className="settings-section">
        <p className="settings-empty">{TEXT.settings.loading}</p>
      </section>
    );
  }
  return <>{children(loaded.value)}</>;
}
