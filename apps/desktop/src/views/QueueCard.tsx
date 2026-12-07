import { useMemo, useState } from "react";
import { useLanguage } from "../app/use-language.js";
import type { SessionRun } from "../api/types.js";
import { TEXT } from "../text.js";

/** The queue card between the transcript and the composer (the WorkBuddy
 *  shape): the rows the composer queued behind the running answer, laid out
 *  inside one soft gray card that also seats the composer below them. Each row
 *  carries its own grip to drag it into a new running order, its pencil to
 *  rewrite the queued prompt, and its bin to leave the queue before the turn
 *  comes.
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
 *  draws what it is handed. */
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
                  title={TEXT.conversation.queuedReorderHint}
                  type="button"
                >
                  <GripGlyph />
                </button>
              ) : null}
              <p className="queued-run-prompt" title={run.prompt}>{run.prompt}</p>
              <span className="queued-run-actions">
                {onSendNow ? (
                  <button
                    aria-label={TEXT.conversation.queuedSendNow}
                    onClick={() => onSendNow(run.id)}
                    title={TEXT.conversation.queuedSendNow}
                    type="button"
                  >
                    <SendNowGlyph />
                  </button>
                ) : null}
                {onEdit ? (
                  <button
                    aria-label={TEXT.conversation.queuedEdit}
                    onClick={() => onEdit(run.id)}
                    title={TEXT.conversation.queuedEdit}
                    type="button"
                  >
                    <PencilGlyph />
                  </button>
                ) : null}
                {onCancel ? (
                  <button
                    aria-label={TEXT.conversation.queuedCancel}
                    onClick={() => onCancel(run.id)}
                    title={TEXT.conversation.queuedCancel}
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

/** The six-dot grip a queued row is reordered by: pure SVG dots, the shape the
 *  WorkBuddy queue card uses, at the stroke-free size a 20px handle needs.
 *  The dots take `currentColor` from the grip button (F19): the seat is the
 *  token's own contrast-grade ink, and the CSS and the glyph cannot drift
 *  apart when there is only one place the color lives. */
function GripGlyph() {
  return (
    <svg aria-hidden="true" fill="currentColor" height="14" viewBox="0 0 10 14" width="10">
      <circle cx="2" cy="2" r="1.4" />
      <circle cx="8" cy="2" r="1.4" />
      <circle cx="2" cy="7" r="1.4" />
      <circle cx="8" cy="7" r="1.4" />
      <circle cx="2" cy="12" r="1.4" />
      <circle cx="8" cy="12" r="1.4" />
    </svg>
  );
}

/** The send-now key on a queued row — an upward arrow, the "put this into the
 *  conversation right now" shape. Drawn at the same 20px seat and stroke as
 *  the pencil and the bin beside it, so the three keys read as one set. */
function SendNowGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="20" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="20">
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </svg>
  );
}

/** The edit key on a queued row — the same pencil the WorkBuddy card carries
 *  (paths verbatim from the reference markup), drawn at the 20px touch target
 *  the row's actions share. */
function PencilGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="20" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="20">
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </svg>
  );
}

/** The remove key on a queued row — the reference trash can, verbatim paths,
 *  sized and stroked to match the pencil beside it. */
function TrashGlyph() {
  return (
    <svg aria-hidden="true" fill="none" height="20" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" viewBox="0 0 24 24" width="20">
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </svg>
  );
}
