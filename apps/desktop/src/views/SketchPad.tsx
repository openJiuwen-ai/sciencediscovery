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

import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import type { InkReading, InkStatus, InkStroke, ModelProfile } from "@sciencediscovery/schema";

import type { ApiClient } from "../api/client.js";
import { defaultVisionModelId, inkStatus, readInk, visionModels } from "../api/ink.js";
import {
  beginStroke,
  extendStroke,
  hasRoom,
  readingText,
  segments,
  strokesAt,
  undo,
  type LiveStroke,
  type PointerSample,
} from "../app/ink-strokes.js";
import { getLanguageSnapshot, TEXT } from "../text.js";
import { useTopmostEscape } from "./use-dialog-escape.js";
import { useDialogFocusTrap } from "./use-dialog-focus-trap.js";

const ITEMS_KEY = "sciencediscovery-desktop:sketch-items";
const PROFILE_KEY = "sciencediscovery-desktop:sketch-profile";
const ERASER_RADIUS = 8;

/** A per-viewer convenience: a refused or absent storage only means it is not remembered. */
function remembered(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function remember(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Not remembered; nothing else depends on it.
  }
}

let strokeCounter = 0;
const newStrokeId = () => `s${Date.now().toString(36)}-${(strokeCounter += 1).toString(36)}`;

/** The pointer's coalesced samples, or the event itself where the browser keeps none. */
function samplesOf(event: PointerEvent, origin: DOMRect): PointerSample[] {
  const coalesced = typeof event.getCoalescedEvents === "function" ? event.getCoalescedEvents() : [];
  return (coalesced.length ? coalesced : [event]).map((sample) => ({
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    pressure: sample.pressure,
    tiltX: sample.tiltX,
    tiltY: sample.tiltY,
    timeStamp: sample.timeStamp,
    x: sample.clientX - origin.left,
    y: sample.clientY - origin.top,
  }));
}

/** A pen's eraser end: button 5, or bit 32 of the buttons held. */
function isEraser(event: PointerEvent): boolean {
  return event.pointerType === "pen" && (event.button === 5 || (event.buttons & 32) !== 0);
}

function stamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export interface SketchPadProps {
  client: ApiClient;
  models: readonly ModelProfile[];
  onClose: () => void;
  /** The reading goes into the draft; a drawing's image comes along as an attachment. */
  onInsert: (text: string, drawing?: File) => void;
  /** Kept by the composer so that closing the pad does not lose the drawing. */
  onStrokes: (strokes: InkStroke[]) => void;
  selectedModelId?: string;
  sessionId: string;
  /** Read this image from the session's files at once, instead of drawing. */
  image?: { name: string; path: string };
  strokes: readonly InkStroke[];
}

type Phase = "draw" | "reading" | "result";

export function SketchPad({ client, image, models, onClose, onInsert, onStrokes, selectedModelId, sessionId, strokes }: SketchPadProps) {
  const t = TEXT.sketch;
  const usable = visionModels(models);
  const [status, setStatus] = useState<InkStatus>();
  const [phase, setPhase] = useState<Phase>(image ? "reading" : "draw");
  const [error, setError] = useState<string>();
  const [reading, setReading] = useState<InkReading>();
  const [body, setBody] = useState("");
  const [modelId, setModelId] = useState(() => defaultVisionModelId(models, selectedModelId));
  const [profile, setProfile] = useState(() => remembered(PROFILE_KEY) ?? "mathematics");
  const [withItems, setWithItems] = useState(() => remembered(ITEMS_KEY) === "1");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // One pointer writes or erases at a time: the one that went down first, until it is lifted.
  const live = useRef<{ eraser: boolean; pointerId: number; stroke?: LiveStroke; done: InkStroke[] } | null>(null);
  const strokesRef = useRef(strokes);
  strokesRef.current = strokes;
  const request = useRef<AbortController | null>(null);

  useTopmostEscape(() => {
    request.current?.abort();
    onClose();
  });
  // Tab stays inside the pad while it is open, and the focus returns to the pen or the card that opened it.
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(panel);
  // A step's buttons go away with the step; the focus they held stays in the pad.
  useEffect(() => {
    const node = panel.current;
    if (node && typeof document !== "undefined" && !node.contains(document.activeElement)) node.focus();
  }, [phase]);

  useEffect(() => {
    const controller = new AbortController();
    inkStatus(client, controller.signal).then(setStatus, (reason: unknown) => {
      if (!controller.signal.aborted) setStatus({ available: false, profiles: [], why: reason instanceof Error ? reason.message : String(reason) });
    });
    return () => controller.abort();
  }, [client]);

  useEffect(() => () => request.current?.abort(), []);

  // Ctrl+Z (Cmd+Z) undoes a stroke while drawing, unless a field has the key.
  useEffect(() => {
    if (phase !== "draw") return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const field = event.target instanceof Element && event.target.closest("input, textarea, select");
      if (field || event.key.toLowerCase() !== "z" || !(event.ctrlKey || event.metaKey) || event.shiftKey) return;
      event.preventDefault();
      if (strokesRef.current.length) onStrokes(undo(strokesRef.current));
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [phase, onStrokes]);

  // The canvas backing store follows the screen's pixel ratio; strokes stay in CSS px.
  const redraw = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(rect.width * ratio)), height = Math.max(1, Math.round(rect.height * ratio));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    const context = canvas.getContext("2d");
    if (!context) return;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, rect.width, rect.height);
    const colour = inkColour(canvas);
    for (const stroke of [...strokesRef.current, ...(live.current?.done ?? []), ...(live.current?.stroke ? [live.current.stroke.stroke] : [])]) {
      drawStroke(context, colour, stroke);
    }
  };

  /** While a stroke is drawn only its new segments are painted, not the whole pad. */
  const paintFrom = (stroke: InkStroke, from: number) => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    drawStroke(context, inkColour(canvas), { ...stroke, points: stroke.points.slice(Math.max(0, from - 1)) });
  };

  useLayoutEffect(() => {
    if (phase !== "draw") return undefined;
    redraw();
    const canvas = canvasRef.current;
    if (!canvas || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(() => redraw());
    observer.observe(canvas);
    return () => observer.disconnect();
    // `redraw` reads the strokes through a ref; it is the phase and the strokes that change the picture.
  }, [phase, strokes]);

  const start = async (source: Parameters<typeof readInk>[2]["source"]) => {
    if (!modelId) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPhase("reading");
    setError(undefined);
    // What an earlier reading said is not offered beside the outcome of this one.
    setReading(undefined);
    setBody("");
    try {
      const answer = await readInk(client, sessionId, { items: withItems, language: getLanguageSnapshot(), modelId, profile, source }, controller.signal);
      if (controller.signal.aborted) return;
      setReading(answer);
      setBody(readingText(answer));
      setPhase("result");
    } catch (reason) {
      if (controller.signal.aborted) return;
      setError(reason instanceof Error ? reason.message : String(reason));
      setPhase(image ? "result" : "draw");
    }
  };

  // An attached image is read as soon as the pad knows it can.
  useEffect(() => {
    if (!image || !status) return;
    if (status.available && modelId) void start({ kind: "workspace-file", path: image.path });
    else setPhase("result");
    // Once per image and per answer about availability.
  }, [image?.path, status]);

  const onPointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (phase !== "draw" || (event.pointerType === "mouse" && event.button !== 0)) return;
    // A second finger, or a palm beside the pen, neither replaces the stroke being drawn nor erases.
    // The same pointer down again means its lift was never seen: what it drew is kept first.
    if (live.current) {
      if (live.current.pointerId !== event.pointerId) return;
      finish(event);
    }
    const canvas = event.currentTarget;
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // A pointer the browser no longer counts as active cannot be captured; the stroke is still drawn.
    }
    event.preventDefault();
    const native = event.nativeEvent;
    if (isEraser(native)) {
      live.current = { done: [], eraser: true, pointerId: event.pointerId };
      erase(native, canvas);
      return;
    }
    if (!hasRoom(strokes)) {
      setError(t.full);
      return;
    }
    setError(undefined);
    const [first] = samplesOf(native, canvas.getBoundingClientRect());
    live.current = { done: [], eraser: false, pointerId: event.pointerId, stroke: beginStroke(first!, newStrokeId(), Date.now()) };
    paintFrom(live.current.stroke!.stroke, 0);
  };

  const erase = (event: PointerEvent, canvas: HTMLCanvasElement) => {
    const rect = canvas.getBoundingClientRect();
    const hit = new Set(strokesAt(strokesRef.current, event.clientX - rect.left, event.clientY - rect.top, ERASER_RADIUS));
    if (hit.size) onStrokes(strokesRef.current.filter((stroke) => !hit.has(stroke.id)));
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const current = live.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const canvas = event.currentTarget;
    if (current.eraser) {
      erase(event.nativeEvent, canvas);
      return;
    }
    if (!current.stroke) return;
    const before = current.stroke.stroke.points.length;
    const next = extendStroke(current.stroke, samplesOf(event.nativeEvent, canvas.getBoundingClientRect()), newStrokeId);
    current.done.push(...next.done);
    const continued = next.live !== current.stroke;
    current.stroke = next.live;
    if (continued) redraw();
    else paintFrom(next.live.stroke, before);
  };

  const finish = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const current = live.current;
    if (!current || event.pointerId !== current.pointerId) return;
    live.current = null;
    if (current.eraser) return;
    const drawn = [...current.done, ...(current.stroke ? [current.stroke.stroke] : [])];
    if (drawn.length) onStrokes([...strokesRef.current, ...drawn]);
  };

  const insert = async () => {
    if (!reading) return;
    let drawing: File | undefined;
    if (!image && reading.png) {
      const bytes = Uint8Array.from(atob(reading.png), (char) => char.charCodeAt(0));
      drawing = new File([bytes], t.fileName(stamp(new Date())), { type: "image/png" });
    }
    onInsert(readingText(reading, { body, kindLabel: (kind) => t.itemKinds[kind] ?? kind, withItems }), drawing);
  };

  const unavailable = status && !status.available ? status.why ?? t.noVisionModel : undefined;
  const noModel = status?.available && !usable.length;
  const blocked = unavailable ?? (noModel ? t.noVisionModel : undefined);
  const close = () => { request.current?.abort(); onClose(); };
  const source: Parameters<typeof readInk>[2]["source"] = image ? { kind: "workspace-file", path: image.path } : { kind: "strokes", strokes: [...strokes] };

  return (
    <div className="modal-backdrop" onPointerDown={close}>
      <div
        aria-labelledby="sketch-title"
        aria-modal="true"
        className="modal-panel sketch-panel"
        onPointerDown={(event) => event.stopPropagation()}
        ref={panel}
        role="dialog"
        tabIndex={-1}
      >
        <header className="modal-header">
          <h2 id="sketch-title">{t.title}</h2>
          <p>{t.hint}</p>
          <button aria-label={TEXT.dialog.close} className="modal-close" onClick={close} type="button">×</button>
        </header>
        <div className="modal-body sketch-body">
          {!status ? <p className="sketch-note" role="status">{t.checking}</p> : null}
          {blocked ? <p className="sketch-note sketch-note-warning" role="alert">{blocked}</p> : null}
          {phase === "draw" ? (
            <>
              <canvas
                aria-label={t.canvas}
                className="sketch-canvas"
                onLostPointerCapture={finish}
                onPointerCancel={finish}
                onPointerDown={onPointerDown}
                onPointerLeave={(event) => {
                  // A pointer that could not be captured ends its stroke where it leaves the pad.
                  if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) finish(event);
                }}
                onPointerMove={onPointerMove}
                onPointerUp={finish}
                ref={canvasRef}
                role="img"
              />
              <div className="sketch-tools">
                <button className="secondary-button" disabled={!strokes.length} onClick={() => onStrokes(undo(strokes))} type="button">{t.undo}</button>
                <button className="secondary-button" disabled={!strokes.length} onClick={() => onStrokes([])} type="button">{t.clear}</button>
              </div>
            </>
          ) : null}
          {phase === "reading" ? <p className="sketch-note" role="status"><span className="spinner" /> {t.reading}</p> : null}
          {phase === "result" && reading ? (
            <div className="sketch-result">
              <div className="sketch-result-head">
                <strong>{t.result}</strong>
                {reading.kind ? <span className="sketch-kind">{t.kinds[reading.kind] ?? reading.kind}</span> : null}
                <span className="sketch-by">{t.readBy(reading.modelName)}</span>
              </div>
              {reading.png ? <img alt={t.shown} className="sketch-shown" src={`data:image/png;base64,${reading.png}`} /> : null}
              {reading.ok ? (
                <label className="form-field">
                  <span>{reading.kind === "diagram" ? t.descriptionLabel : t.textLabel}</span>
                  <textarea className="sketch-text" onChange={(event) => setBody(event.target.value)} rows={4} spellCheck={false} value={body} />
                </label>
              ) : <p className="sketch-note sketch-note-warning" role="alert">{t.notRead(reading.why ?? "")}</p>}
              {reading.ok && reading.items?.length ? (
                <div className="sketch-items">
                  <span>{t.itemsLabel}</span>
                  <ul>
                    {reading.items.map((item, index) => (
                      <li key={`${item.kind}-${index}`}><span className="sketch-item-kind">{t.itemKinds[item.kind] ?? item.kind}</span> {item.text}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
          {error ? <p className="sketch-note sketch-note-warning" role="alert">{error}</p> : null}
          {phase !== "reading" && status?.available && usable.length ? (
            <div className="sketch-options">
              <label className="form-field">
                <span>{t.model}</span>
                <select onChange={(event) => setModelId(event.target.value)} value={modelId}>
                  {usable.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                </select>
              </label>
              {status.profiles.length > 1 ? (
                <label className="form-field">
                  <span>{t.profile}</span>
                  <select onChange={(event) => { setProfile(event.target.value); remember(PROFILE_KEY, event.target.value); }} value={profile}>
                    {status.profiles.map((entry) => <option key={entry.id} title={entry.description} value={entry.id}>{entry.label}</option>)}
                  </select>
                </label>
              ) : null}
              <label className="sketch-check">
                <input checked={withItems} onChange={(event) => { setWithItems(event.target.checked); remember(ITEMS_KEY, event.target.checked ? "1" : "0"); }} type="checkbox" />
                <span>{t.items}</span>
              </label>
            </div>
          ) : null}
        </div>
        <footer className="modal-footer">
          {phase === "result" && !image ? <button className="secondary-button" onClick={() => { setPhase("draw"); setReading(undefined); }} type="button">{t.back}</button> : null}
          <button className="secondary-button" onClick={close} type="button">{t.cancel}</button>
          {/* A reading that failed or was refused can be asked for again, with another model if the person chooses one. */}
          {phase === "result" && status?.available && modelId ? (
            <button className={reading?.ok ? "secondary-button" : "primary-button"} onClick={() => void start(source)} type="button">{t.again}</button>
          ) : null}
          {phase === "result" && reading?.ok ? (
            <button className="primary-button" disabled={!body.trim()} onClick={() => void insert()} type="button">{t.insert}</button>
          ) : null}
          {phase === "draw" ? (
            <button
              className="primary-button"
              disabled={Boolean(blocked) || !status || !strokes.length || !modelId}
              onClick={() => void start({ kind: "strokes", strokes: [...strokes] })}
              title={strokes.length ? undefined : t.empty}
              type="button"
            >{t.read}</button>
          ) : null}
        </footer>
      </div>
    </div>
  );
}

/** The page's text colour, so the ink follows the theme the pad is shown in. */
function inkColour(canvas: HTMLCanvasElement): string {
  return getComputedStyle(canvas).getPropertyValue("--text").trim() || "#191919";
}

/** One stroke, round-capped, its width following the pressure. */
function drawStroke(context: CanvasRenderingContext2D, colour: string, stroke: InkStroke): void {
  context.strokeStyle = colour;
  context.fillStyle = colour;
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const segment of segments(stroke)) {
    context.lineWidth = segment.width;
    context.beginPath();
    context.moveTo(segment.from[0], segment.from[1]);
    context.lineTo(segment.to[0], segment.to[1]);
    context.stroke();
  }
}
