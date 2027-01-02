// perf-submetrics.mjs — WHICH small metrics belong under which big one, and
// the ONE list every renderer reads.
//
// [SD-PERF-小指标] (owner's rule, 2026-12-19: 「只选在大指标范围的小指标」)
//
// A small metric exists for a single reason: when a big metric moves, it
// answers "which part of it moved". So a row is listed only when BOTH of its
// events fall inside the big metric's own window — a row whose end lies past
// the window cannot explain a number it is not part of. Until this rule the
// ③ card listed thirteen rows, several of them unrelated to the headline
// number, and the owner could not tell which ones were its parts.
//
// Membership is decided by the pair table (parse-perf-timeline.mjs PAIRS),
// i.e. by the two events each component is taken between, not by a duration
// that happens to be small. The windows:
//
//   ③ wizard-ui-ready  startupFlow-enter → UI-PAINTED(screen=setup)
//   ④ ui-ready         startupFlow-enter → UI-PAINTED(screen=ready)
//   ⑤ first-chat-e2e   run-enqueue-enter → first-chat-run-end-mark
//   ⑤b later-chat-e2e  run-enqueue-enter → first-chat-run-end-mark (2nd message on)
//
// Three kinds of row are left out on purpose:
//   - OUTSIDE the window: warmup-done ends at warmup-first-chat, which fires
//     after the screen is painted, so none of it is time the user waited.
//   - NESTED inside a listed row: skills-list / skills-import sit inside
//     agent-build, model-dispatch inside first-byte, recording-done inside the
//     tail. Listing both doubles the explanation without adding a part.
//   - COMPUTED, not stamped: first-chat-app / later-chat-app are a window minus
//     the model segment — an arithmetic result, not a span between two events.
//     With a mock model the subtraction removes almost nothing, so the row
//     restates the big number under another name. The owner ruled on
//     2026-12-19: 「你的模型是mock的，软件自身耗时就不保留」.
//
// The size and uninstall cards are not time windows, so their lists are the
// rows the big number is read from / judged by, not a containment:
//   - ① installer size is the setup.exe byte count; the pieces below it are
//     the version.json breakdown that says WHERE the bytes are. hyperbot is
//     inside backend (its runtime ships in the backend payload), so it is a
//     view of one piece, not a further split.
//   - ② install-wizard is one span read from the installer's own two ticks;
//     the installer stamps nothing between them, so there is no part to break
//     out — the list is empty on purpose.
//   - ⑥ is three pass/fail sweeps (processes / ports / data footprint), each a
//     residue class; together they ARE the metric.
//   - ⑦ prompt-size is a character count, not a time window: its big number is
//     the total chars and the three rows below it are the system / history /
//     tools breakdown that SUMS to it (chars = systemChars + historyChars +
//     toolsChars). They are emitted by the same prompt-size mark, not event
//     pairs, so no containment applies.
//
// This table is deliberately NOT used for judging. The gate still judges every
// component in perf-budget.json and the banner still counts every failure; the
// table only decides what the report SHOWS as a breakdown.
//
// THE CONTRACT
// ------------
//   - Every key is a card id (the `id` the report's card groups carry).
//   - Every value lists components that exist in PAIRS, and for the time
//     windows each listed component's events lie inside the window's events.
//     perf-metric-glossary.test.mjs checks both against the pair table, so a
//     renamed component or a moved event cannot leave this file naming a row
//     the report can no longer place inside its big metric.
//   - A component absent from the table is NOT a small metric of that card;
//     it is still judged, just not shown as a breakdown.

/** The small metrics a card lists beneath its big number, in display order. */
export const SUBMETRIC_OF = {
  // Pieces of the installer (see the header: WHERE the bytes are, not a split
  // of the setup.exe count — compressed vs unpacked are different yardsticks).
  size: ["backend", "envs-template", "python", "micromamba", "hyperbot"],
  // ② has no parts (see the header).
  install: [],
  // The launch window splits in two where AGENT-READY lands: waiting for the
  // stack (agent-ready, startupFlow-enter → AGENT-READY) and then painting the
  // screen (shell-ui, loadUi-loadURL → UI-PAINTED). The service readiness rows
  // sit inside the agent-ready half and say which service held it up. Order is
  // the order they are read, not a sum: they overlap.
  "session-first": ["agent-ready", "hyperbot-ready", "api-ready", "runner-ready", "memory-graph-ready", "evolve-ready", "shell-ui"],
  "session-warm": ["agent-ready", "hyperbot-ready", "api-ready", "runner-ready", "memory-graph-ready", "evolve-ready", "shell-ui"],
  // Segments of the chat window, outermost only (see NESTED in the header).
  // hyperbot-submit is not listed: it is the host round trip that precedes
  // hyperbot-dispatch (agent-build-done → hyperbot-submit-done → model-
  // dispatch-enter), and listing both names one wait twice.
  "first-chat": ["run-enqueue", "run-schedule", "agent-build", "hyperbot-dispatch", "first-byte"],
  // ⑤b: no segment of a later chat is listed. The parser emits only the window
  // row for later chats (later-chat-e2e) plus the computed app row, so there
  // is no stamped segment to break the window into.
  "later-chat": [],
  uninstall: ["processes", "ports", "data-footprint"],
  // [SD-PERF] 7th metric: the headline is chars = system + history + tools, so
  // its three listed breakdown rows ARE the parts that sum to the big number.
  // They are not event pairs (no PAIRS entry), so the pair-table test has a
  // dedicated branch for this card (like size / uninstall).
  "prompt-size": ["prompt-size-system", "prompt-size-history", "prompt-size-tools"],
};

/** The small metrics a card lists beneath its big number, in display order.
 *  A component absent from the table is not a small metric of that card. */
export function submetricsOf(cardId) {
  return SUBMETRIC_OF[cardId] ?? [];
}

/** True when `component` is a listed small metric of `cardId`. */
export function isSubmetricOf(cardId, component) {
  return submetricsOf(cardId).includes(component);
}

/** The big metric each time-window card is a breakdown OF: the component whose
 *  own pair is the window. Cards not listed here (①②⑤b⑥) are not a time
 *  window whose inside can be tested — see the header. */
export const SUBMETRIC_WINDOW = {
  "session-first": "wizard-ui-ready",
  "session-warm": "ui-ready",
  "first-chat": "first-chat-e2e",
};
