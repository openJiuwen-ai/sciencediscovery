import { useMemo, useState } from "react";
import { useLanguage } from "../app/use-language.js";
import type { SessionRun } from "../api/types.js";
import { TEXT } from "../text.js";

/** The queue card between the transcript and the composer (the design's
 *  shape): the rows the composer queued behind the running answer, laid out
 *  in a white card of their own that the composer sits against from below —
 *  the input's top edge covers the card's bottom border and corners, so the
 *  two read as one stack rather than two boxes. Each row carries its own grip
 *  to drag it into a new running order, its pencil to rewrite the queued
 *  prompt, and its bin to leave the queue before the turn comes.
 *
 *  The drag is HTML5-native and starts on the grip alone (F18) — the row's
 *  sentence stays selectable, and the keyboard gets the same reordering the
 *  pointer does through the grip's arrow keys. The rows follow the handle
 *  live (the preview order is what the reader sees), and the write happens
 *  once, on the drop that landed (`dragover` accepted it, so the browser
 *  fired `drop`): a drag ended by Escape or released outside the rows never
 *  reaches `drop` at all, and `dragend` drops the preview with it — nothing
 *  is written for a drag the reader took back. A drop the scheduler raced —
 *  the server refuses the list — snaps the card back to the queue's truth;
 *  `onReorder` reports the refusal and re-reads, so this component only ever
 *  draws what it is handed.
 *
 *  The keys carry their own hint bubble (`data-tip`, drawn by CSS above the
 *  key) rather than a native `title`: the design puts the hint immediately
 *  above the key with its point touching the key's top edge, where the
 *  system's own tooltip — delayed, yellow, and placed by the OS — cannot go.
 *  `aria-label` still names each key for assistive technology. */
export function QueueCard({ queuedRuns, onCancel, onEdit, onReorder, onSendNow }: {
  queuedRuns: readonly SessionRun[];
  onCancel?: (runId: string) => void;
  onEdit?: (runId: string) => void;
  onReorder?: (orderedRunIds: string[]) => void;
  onSendNow?: (runId: string) => void;
}) {
  // The store subscription that redraws the card on a language change; the
  // strings themselves are the global proxy every other surface reads.
  useLanguage();
  const [draggedRunId, setDraggedRunId] = useState<string | null>(null);
  /** The order the card is showing mid-drag: the queue's order with the
   *  dragged row already moved, so what the reader sees while dragging is
   *  exactly what the drop writes. */
  const [dragPreviewOrder, setDragPreviewOrder] = useState<string[] | null>(null);
  const queueOrderIds = useMemo(
    () => dragPreviewOrder ?? queuedRuns.map((run) => run.id),
    [dragPreviewOrder, queuedRuns],
  );

  const reorderPreview = (fromId: string, overId: string) => {
    if (fromId === overId) return;
    const ids = [...queueOrderIds];
    const from = ids.indexOf(fromId);
    const over = ids.indexOf(overId);
    if (from < 0 || over < 0) return;
    ids.splice(over, 0, ids.splice(from, 1)[0]!);
    setDragPreviewOrder(ids);
  };

  /** Commit the preview order: the write only ever happens through a drop
   *  that landed on a row. Cancelled drags — Escape, or a release outside the
   *  rows — never fire `drop` at all; `dragend` drops their preview with them
   *  (F17): nothing is written for a drag the reader took back. */
  const commitDrop = () => {
    if (dragPreviewOrder) {
      const currentIds = queuedRuns.map((entry) => entry.id);
      if (dragPreviewOrder.join("\n") !== currentIds.join("\n")) {
        onReorder?.(dragPreviewOrder);
      }
    }
    setDragPreviewOrder(null);
  };

  /** One row up or down by keyboard: the grip's arrows are the keyboard's
   *  path to the same reorder the drag writes (F18), so a reader without a
   *  pointer can still decide the queue's running order. */
  const nudgeRow = (runId: string, delta: -1 | 1) => {
    if (onReorder === undefined) return;
    const ids = queuedRuns.map((entry) => entry.id);
    const from = ids.indexOf(runId);
    const over = from + delta;
    if (from < 0 || over < 0 || over >= ids.length) return;
    ids.splice(over, 0, ids.splice(from, 1)[0]!);
    onReorder(ids);
  };

  if (queuedRuns.length === 0) return null;

  return (
    <section aria-label={TEXT.conversation.queuedPanelTitle} className="queue-card">
      <ul>
        {queueOrderIds.map((runId) => {
          const run = queuedRuns.find((entry) => entry.id === runId);
          if (!run) return null;
          const dragging = draggedRunId === runId;
          return (
            <li
              className={dragging ? "queued-run-dragging" : undefined}
              key={run.id}
              onDragEnd={() => {
                // The drag is over either way; a committed drop has already
                // written (and cleared the preview) in its own `onDrop` — an
                // end without a drop is the cancelled shape, which leaves
                // nothing to write (F17).
                setDraggedRunId(null);
                setDragPreviewOrder(null);
              }}
              onDragOver={(event) => {
                if (draggedRunId === null) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                reorderPreview(draggedRunId, runId);
              }}
              onDrop={(event) => {
                if (draggedRunId === null) return;
                // A drop only ever fires on a row that accepted the drag —
                // `dragover` already called `preventDefault()` for it — so the
                // drop is the committed shape by definition. Reading
                // `dropEffect` here was meant to catch the cancelled drag, but
                // the browser never fires `drop` for one (Escape or a release
                // outside the accepted rows ends with `dragend` alone), and in
                // Electron the negotiated value arrives as "none" for drops
                // the rows did accept, which silently dropped every real
                // reorder: the preview snapped back and nothing was written.
                // `dragend`'s own clear (below) is the whole cancelled shape.
                event.preventDefault();
                commitDrop();
                setDraggedRunId(null);
              }}
            >
              {onReorder ? (
                <button
                  aria-label={TEXT.conversation.queuedReorderHint}
                  className="queued-run-grip"
                  data-tip={TEXT.conversation.queuedReorderHint}
                  draggable
                  onKeyDown={(event) => {
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      nudgeRow(run.id, -1);
                    } else if (event.key === "ArrowDown") {
                      event.preventDefault();
                      nudgeRow(run.id, 1);
                    }
                  }}
                  onDragStart={(event) => {
                    setDraggedRunId(run.id);
                    setDragPreviewOrder(queuedRuns.map((entry) => entry.id));
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", run.id);
                  }}
                  type="button"
                >
                  <GripGlyph />
                </button>
              ) : null}
              <p className="queued-run-prompt">{run.prompt}</p>
              <span className="queued-run-actions">
                {onSendNow ? (
                  <button
                    aria-label={TEXT.conversation.queuedSendNow}
                    data-tip={TEXT.conversation.queuedSendNow}
                    onClick={() => onSendNow(run.id)}
                    type="button"
                  >
                    <SendNowGlyph />
                  </button>
                ) : null}
                {onEdit ? (
                  <button
                    aria-label={TEXT.conversation.queuedEdit}
                    data-tip={TEXT.conversation.queuedEdit}
                    onClick={() => onEdit(run.id)}
                    type="button"
                  >
                    <PencilGlyph />
                  </button>
                ) : null}
                {onCancel ? (
                  <button
                    aria-label={TEXT.conversation.queuedCancel}
                    data-tip={TEXT.conversation.queuedCancel}
                    onClick={() => onCancel(run.id)}
                    type="button"
                  >
                    <TrashGlyph />
                  </button>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** The six-dot grip a queued row is reordered by: pure SVG dots, at the
 *  design's own 6×10 ink — 2px dots on a 4px pitch — so the handle reads as
 *  the same furniture as the row's text rather than a control bolted on. The
 *  dots take `currentColor` from the grip button (F19): the seat is the
 *  token's own contrast-grade ink, and the CSS and the glyph cannot drift
 *  apart when there is only one place the color lives. */
function GripGlyph() {
  return (
    <svg aria-hidden="true" fill="currentColor" height="10" viewBox="0 0 6 10" width="6">
      <circle cx="1" cy="1" r="1" />
      <circle cx="5" cy="1" r="1" />
      <circle cx="1" cy="5" r="1" />
      <circle cx="5" cy="5" r="1" />
      <circle cx="1" cy="9" r="1" />
      <circle cx="5" cy="9" r="1" />
    </svg>
  );
}

/** The send-now key on a queued row — the paper plane the design draws: the
 *  nose up-right with a near-vertical trailing edge, the fold line running
 *  from the nose down to the wing's root, and the short stem under that fold.
 *  Drawn at the 15px seat and the design's ~1.1px ink, the same seat the
 *  pencil and the bin beside it use, so the three keys read as one set. */
function SendNowGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.76" viewBox="0 0 24 24" width="15">
      <path d="M2 14.4 22 1.6 21 19.2 9.6 17.6Z" />
      <path d="M22 1.6 10.2 17.8" />
      <path d="M10.2 17.8V22.4" />
    </svg>
  );
}

/** The edit key on a queued row — the slanted pencil the design draws: a 45°
 *  body that ends in a square cut rather than a point, capped by a round head,
 *  with the ferrule across its neck and the short rule under its tail that
 *  turns it into "write a line". Drawn at the 15px seat the row's actions
 *  share. */
function PencilGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.76" viewBox="0 0 24 24" width="15">
      <path d="M1 22.6V17L17.3 0.7a5.8 5.8 0 0 1 5.8 5.8L9.2 22.6Z" />
      <path d="M15.4 5.8 20.6 11" />
      <path d="M14.4 22.6h10.6" />
    </svg>
  );
}

/** The remove key on a queued row — the design's trash can, with the two
 *  inner ribs that make it read as a bin at 15px rather than an empty box.
 *  Sized and stroked to match the pencil beside it. */
function TrashGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="15" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.76" viewBox="0 0 24 24" width="15">
      <path d="M2.4 5.2h19.2" />
      <path d="M4.3 5.2v14.9a1.7 1.7 0 0 0 1.7 1.7h11.2a1.7 1.7 0 0 0 1.7-1.7V5.2" />
      <path d="M7.6 5.2V3.7a2.4 2.4 0 0 1 2.4-2.4h4.2a2.4 2.4 0 0 1 2.4 2.4v1.5" />
      <path d="M9.4 10.8v7.4" />
      <path d="M14.3 10.8v7.4" />
    </svg>
  );
}
