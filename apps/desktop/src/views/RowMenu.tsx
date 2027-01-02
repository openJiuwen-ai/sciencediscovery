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

import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTopmostEscapeWhileOpen } from "./use-dialog-escape.js";

export interface MenuItem {
  /** A single glyph, or a small element where a glyph would be the wrong
   *  picture — the design has no icon font, and a Project is drawn with the
   *  same folder mark everywhere else in the app. Absent where the entries are
   *  two words that say all there is to say, as on an attachment card. */
  icon?: ReactNode;
  label: string;
  /** Marks the entry the screen is already on, with a ✓. For menus that are a
   *  choice among several — the landing page's project picker — rather than a
   *  list of commands. */
  checked?: boolean;
  /** A hairline above this entry, to separate a list from what acts on it. */
  separatorBefore?: boolean;
  /** Shown greyed out and inert. A command the service would refuse is better
   *  named here than answered with a 409 the reader has to interpret. */
  disabled?: boolean;
  /** A sentence about this entry alone, drawn beside it while the pointer is on
   *  it (or the keyboard is). Not the `note` below: that one is always on screen
   *  because it explains why the whole menu is inert, while this is a
   *  consequence worth one look, not a permanent line in the menu. */
  hint?: string;
  /** Absent on an entry that only opens a submenu. */
  onSelect?: () => void;
  /** Entries of the panel this entry opens. One level deep: a submenu entry
   *  itself does not open another. The trigger is hovered or focused rather
   *  than clicked, so the panel is reachable without a second press. */
  submenu?: readonly MenuItem[];
}

/** Where a submenu's panel goes, measured against the row that opened it.
 *  `shiftY` is negative when the panel would leave the window's bottom edge,
 *  and never lifts it above the top margin. */
export interface SubmenuPlacement {
  leftward: boolean;
  shiftY: number;
}

export function submenuPlacement(
  row: { left: number; right: number; top: number; bottom: number },
  panel: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
  gap = 5,
): SubmenuPlacement {
  const top = row.top - gap;
  const lowest = viewport.height - margin - (top + panel.height);
  return {
    leftward: row.right + panel.width + margin > viewport.width,
    shiftY: Math.min(0, Math.max(margin - top, lowest)),
  };
}

/**
 * Where a menu is open, and what it offers. The anchor is the pointer position
 * rather than the trigger's box: it works for a click and a keyboard-activated
 * button alike, and it needs no measurement of the trigger.
 */
export interface MenuState {
  /** The button the menu hangs from, when there is one. A press on it is the
   *  trigger's own business — see `leavesMenu`. */
  anchor?: HTMLElement | null;
  items: MenuItem[];
  /** Sentence shown under the items, for a consequence the label cannot hold. */
  note?: string;
  /** Hang the panel above `y` rather than below it, for a trigger near the
   *  bottom edge whose menu has to open upward. */
  above?: boolean;
  /** Extra class on the panel, for a menu that has its own surface treatment. */
  className?: string;
  /** Exact panel width in pixels, for a menu that has to share its trigger's
   *  outline edge for edge instead of growing past a longer label. */
  width?: number;
  /** Open as a keyboard-navigable button popup: an entry takes focus on open,
   *  arrows/Home/End cycle the entries, and Escape closes back to `anchor`. */
  keyboard?: boolean;
  /** Which entry takes focus when `keyboard` opens the panel; first by default. */
  initialFocus?: "first" | "last";
  x: number;
  y: number;
}

/**
 * Whether a pointerdown ends the menu's life.
 *
 * A press anywhere else closes it, but a press on the menu itself must not:
 * React attaches its handlers at the root, so a capture-phase listener on
 * `document` runs *before* the item's own `onClick` can be delivered, and
 * `stopPropagation` on the item cannot stop a listener that already ran. The
 * menu would unmount on the way down and every entry would be dead — delete
 * included. So the test is containment, with the same containment rule used by this menu.
 *
 * A submenu panel is a descendant of the menu, so a press inside it is kept
 * alive by the same rule.
 *
 * Callers pass a DOM node or null to this containment check.
 */
export function leavesMenu(
  target: EventTarget | null,
  menu: Element | null,
  anchor?: Element | null,
): boolean {
  if (target === null) return true;
  // The trigger is not "somewhere else": pressing it again is how the same
  // menu is put away, and its click runs *after* this listener. Dismissing
  // here would only make the trigger reopen what it has just closed.
  if (anchor != null && anchor.contains(target as Node)) return false;
  if (menu === null) return true;
  return !menu.contains(target as Node);
}

/** A scroll outside the menu matters only if it can move the trigger, when
 *  the menu has one. Context menus without a trigger close on outside scroll. */
export function scrollDismissesMenu(target: Node, menu: Element | null, anchor?: Element | null): boolean {
  return leavesMenu(target, menu, anchor) && (anchor == null || target.contains(anchor));
}

/** How long the pointer rests on a row before its submenu opens. Resting is
 *  the intent; passing over the row on the way to another entry is not. */
const SUBMENU_OPEN_DELAY_MS = 120;
/** And how long after leaving a row its panel stays up, so the pointer can
 *  cross the seam into the panel without the panel vanishing underneath it. */
const SUBMENU_CLOSE_DELAY_MS = 180;

/**
 * The one menu behind every ⋯ in the app.
 *
 * It flips and clamps to the viewport instead of scrolling the page: a menu
 * that opens off-screen is indistinguishable from a button that did nothing.
 */
export function RowMenu({ menu, onClose }: { menu?: MenuState; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const hintRef = useRef<HTMLDivElement>(null);
  const hintIdBase = useId();
  /** The entry whose `hint` is on screen. Only while the pointer is on it (or
   *  the keyboard is): the menu must open bare, or the consequence becomes the
   *  standing line this was meant to replace. */
  const [hinted, setHinted] = useState<number | undefined>(undefined);
  /** Where the hint goes when it would otherwise leave the window. Measured
   *  rather than assumed: it is drawn over the page, not in the menu's flow. */
  const [hintPlacement, setHintPlacement] = useState<{ above: boolean; leftward: boolean }>({
    above: false,
    leftward: false,
  });
  /** Which entry's submenu is open, by position in `menu.items`. */
  const [submenu, setSubmenu] = useState<number | undefined>(undefined);
  // The menu is mounted with its row, so its Escape token lives only while it
  // is open: one key closes the menu and leaves the surface it was opened over
  // — the workspace panel's full screen — as it was.
  useTopmostEscapeWhileOpen(onClose, menu !== undefined);
  const [submenuPlace, setSubmenuPlace] = useState<SubmenuPlacement>({ leftward: false, shiftY: 0 });
  const submenuRef = useRef<HTMLDivElement>(null);
  /** The trigger rows, so a panel that closes can hand focus back to the row
   *  that opened it. */
  const triggers = useRef(new Map<number, HTMLButtonElement | null>());
  /** Set while focus is being handed back from a panel to its trigger. The
   *  trigger opens its panel on focus, so without this the hand-back would
   *  reopen the panel the handler just closed. */
  const suppressFocusOpen = useRef(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const clearHover = () => {
    if (hoverTimer.current !== undefined) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = undefined;
    }
  };

  useEffect(() => clearHover, []);

  // A closed menu leaves no mouseleave behind — pressing an item unmounts it —
  // so the state would survive into the next menu and draw that session's hint
  // before the pointer ever arrived.
  useEffect(() => {
    setHinted(undefined);
    setHintPlacement({ above: false, leftward: false });
    setSubmenu(undefined);
    setSubmenuPlace({ leftward: false, shiftY: 0 });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    // Nothing to listen to where there is no document — the same case the portal
    // below already branches on.
    if (typeof document === "undefined") return;
    const dismissOnPointerDown = (event: PointerEvent) => {
      if (leavesMenu(event.target, ref.current, menu.anchor)) onClose();
    };
    const dismissOnScroll = ({ target }: Event) => {
      if (target === window || target === document ||
          (target instanceof Node && scrollDismissesMenu(target, ref.current, menu.anchor))) {
        onClose();
      }
    };
    // Capture phase: a pointerdown that also activates something underneath
    // would otherwise leave the menu open on top of the new screen. `leavesMenu`
    // is what keeps this from eating the menu's own items.
    document.addEventListener("pointerdown", dismissOnPointerDown, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", dismissOnScroll, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOnPointerDown, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", dismissOnScroll, true);
    };
  }, [menu, onClose]);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!menu || !node) return;
    const box = node.getBoundingClientRect();
    const top = menu.above ? menu.y - box.height : menu.y;
    node.style.left = `${menu.x}px`;
    node.style.top = `${top}px`;
    const overflowX = menu.x + box.width - (window.innerWidth - 8);
    const overflowY = top + box.height - (window.innerHeight - 8);
    if (overflowX > 0) node.style.left = `${Math.max(8, menu.x - box.width)}px`;
    if (overflowY > 0) node.style.top = `${Math.max(8, top - box.height)}px`;
    // `hinted` is in the dependencies so the reset above runs again when the
    // menu's own box has not moved: the hint is drawn over the page, and this
    // keeps a re-clamp from stacking on a previous one.
  }, [menu, hinted]);

  // The hint is absolutely positioned, so showing it cannot resize the menu —
  // and cannot slide 导出会话 or 删除 under a pointer already travelling toward
  // them. What it can do is hang off the window, which is measured here.
  useLayoutEffect(() => {
    const menuNode = ref.current;
    const hintNode = hintRef.current;
    if (!menuNode || !hintNode) return;
    const menuBox = menuNode.getBoundingClientRect();
    const hintBox = hintNode.getBoundingClientRect();
    setHintPlacement({
      above: menuBox.bottom + hintBox.height + 8 > window.innerHeight,
      leftward: menuBox.left + hintBox.width + 8 > window.innerWidth,
    });
  }, [hinted]);

  // A submenu panel is measured once, when it opens: its size decides whether
  // it fits to the right of the row and how far up it has to move.
  useLayoutEffect(() => {
    const node = submenuRef.current;
    if (submenu === undefined || !node) return;
    const row = triggers.current.get(submenu)?.getBoundingClientRect();
    if (!row) return;
    const box = node.getBoundingClientRect();
    setSubmenuPlace(submenuPlacement(row, box, { width: window.innerWidth, height: window.innerHeight }));
  }, [submenu]);

  // A keyboard menu hands the focus to its first (or last) entry on open, so
  // Enter/Space/Arrow on the trigger does not leave the user tabbing through the
  // page while the portal sits at the end of body.
  useEffect(() => {
    if (!menu?.keyboard) return;
    const node = ref.current;
    if (!node) return;
    const entries = [...node.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not([disabled])')];
    if (entries.length === 0) return;
    entries[menu.initialFocus === "last" ? entries.length - 1 : 0]?.focus();
  }, [menu]);

  const handleMenuKeyDown = (event: { key: string; preventDefault: () => void; stopPropagation: () => void }) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      menu?.anchor?.focus();
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const entries = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not([disabled])') ?? [])];
    if (entries.length === 0) return;
    const at = entries.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0
      : event.key === "End" ? entries.length - 1
        : at < 0 ? (event.key === "ArrowUp" ? entries.length - 1 : 0)
          : (at + (event.key === "ArrowDown" ? 1 : -1) + entries.length) % entries.length;
    entries[next]?.focus();
  };

  if (!menu) return null;

  const focusFirstChild = () => {
    requestAnimationFrame(() => {
      submenuRef.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
    });
  };

  /** Close the panel and put focus back on its trigger without letting the
   *  trigger's focus handler open the panel again. */
  const returnFocusToTrigger = (index: number) => {
    suppressFocusOpen.current = true;
    triggers.current.get(index)?.focus();
    requestAnimationFrame(() => {
      suppressFocusOpen.current = false;
    });
  };

  const renderEntry = (item: MenuItem, index: number, inPanel = false): ReactNode => {
    const open = !inPanel && submenu === index && item.submenu !== undefined;
    const button = (
      <button
        aria-current={item.checked ? "true" : undefined}
        aria-describedby={!inPanel && hinted === index && item.hint !== undefined ? `${hintIdBase}-${index}` : undefined}
        aria-disabled={item.disabled ? "true" : undefined}
        aria-expanded={item.submenu === undefined ? undefined : open}
        aria-haspopup={item.submenu === undefined ? undefined : "menu"}
        className="ctx-item"
        disabled={item.disabled}
        onBlur={() => {
          if (!item.submenu) setHinted(undefined);
        }}
        onClick={() => {
          if (item.submenu !== undefined) {
            setSubmenu(open ? undefined : index);
            return;
          }
          onClose();
          item.onSelect?.();
        }}
        onFocus={() => {
          if (item.submenu !== undefined) {
            if (!suppressFocusOpen.current) setSubmenu(index);
          } else setHinted(item.hint === undefined ? undefined : index);
        }}
        onKeyDown={(event) => {
          if (item.submenu === undefined) return;
          if (event.key !== "ArrowRight" && event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          setSubmenu(index);
          focusFirstChild();
        }}
        onMouseEnter={() => setHinted(item.hint === undefined ? undefined : index)}
        onMouseLeave={() => setHinted(undefined)}
        ref={item.submenu === undefined ? undefined : (node) => {
          triggers.current.set(index, node);
        }}
        role="menuitem"
        type="button"
      >
        {item.icon ? <span aria-hidden="true" className="ctx-item-icon">{item.icon}</span> : null}
        <span className="ctx-item-label">{item.label}</span>
        {item.checked ? <span aria-hidden="true" className="ctx-item-check">✓</span> : null}
        {item.submenu !== undefined ? <span aria-hidden="true" className="ctx-item-chev">›</span> : null}
      </button>
    );
    // The hint rides with the entry it explains. It is drawn over the page, not
    // in the menu's flow, so showing it cannot move the entries below it.
    const hint = !inPanel && hinted === index && item.hint !== undefined ? (
      <div
        className={`ctx-hint${hintPlacement.above ? " is-above" : ""}${hintPlacement.leftward ? " is-leftward" : ""}`}
        id={`${hintIdBase}-${index}`}
        ref={hintRef}
        role="tooltip"
      >
        {item.hint}
      </div>
    ) : null;
    if (item.submenu === undefined) {
      return <Fragment key={index}>{button}{hint}</Fragment>;
    }
    return (
      <div
        className="ctx-sub"
        key={index}
        onMouseEnter={() => {
          clearHover();
          hoverTimer.current = setTimeout(() => setSubmenu(index), SUBMENU_OPEN_DELAY_MS);
        }}
        onMouseLeave={() => {
          clearHover();
          hoverTimer.current = setTimeout(() => {
            setSubmenu((current) => current === index ? undefined : current);
          }, SUBMENU_CLOSE_DELAY_MS);
        }}
      >
        {button}
        {open ? (
          <div
            aria-label={item.label}
            className={`ctx-menu ctx-submenu${submenuPlace.leftward ? " is-leftward" : ""}`}
            onKeyDown={(event) => {
              if (event.key === "Escape" || event.key === "ArrowLeft") {
                // Closing the panel is not closing the menu: the document-level
                // listener must not see this Escape and take the parent too.
                event.preventDefault();
                event.stopPropagation();
                setSubmenu(undefined);
                returnFocusToTrigger(index);
                return;
              }
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              const items = [...(submenuRef.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? [])];
              if (items.length === 0) return;
              const at = items.indexOf(document.activeElement as HTMLButtonElement);
              const step = event.key === "ArrowDown" ? 1 : -1;
              items[(at + step + items.length) % items.length]?.focus();
            }}
            onMouseEnter={clearHover}
            ref={submenuRef}
            role="menu"
            style={submenuPlace.shiftY === 0 ? undefined : { transform: `translateY(${submenuPlace.shiftY}px)` }}
          >
            {(item.submenu ?? []).map((child, childIndex) => (
              <Fragment key={childIndex}>
                {child.separatorBefore ? <div className="ctx-divider" /> : null}
                {renderEntry(child, childIndex, true)}
              </Fragment>
            ))}
          </div>
        ) : null}
      </div>
    );
  };

  const list = (
    <div
      className={menu.className === undefined ? "ctx-menu" : `ctx-menu ${menu.className}`}
      onKeyDown={menu.keyboard ? handleMenuKeyDown : undefined}
      ref={ref}
      role="menu"
      style={{
        left: menu.x,
        top: menu.y,
        ...(menu.width === undefined ? {} : { width: menu.width, minWidth: 0 }),
      }}
    >
      {menu.items.map((item, index) => renderEntry(item, index))}
      {menu.note ? <div className="ctx-note">{menu.note}</div> : null}
    </div>
  );
  // Into the body, not beside the trigger: `position: fixed` only measures from
  // the window while no ancestor is transformed — and the welcome page's column
  // keeps a `translateY(0)` from its entrance animation. Under it the menu was
  // drawn at its coordinates *inside that column*, half a screen from the chip.
  // The tests render on the server, where there is no body to portal into.
  return typeof document === "undefined" ? list : createPortal(list, document.body);
}
