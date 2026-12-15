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
 * Reading handwriting and sketches: what the composer's sketchpad sends and
 * what comes back. The reading itself is done by a Python worker that imports
 * the `stevin_ink` library and calls the model through a loopback grant, so
 * nothing here knows the library's names.
 */

/** One point of a stroke: page x and y in CSS px of the pad, pen pressure
 *  0..1, tilt in degrees, and ms since the stroke's `t0`. */
export type InkPoint = [x: number, y: number, pressure: number, tiltX: number, tiltY: number, dt: number];

export interface InkStroke {
  id: string;
  /** Wall-clock ms when the stroke began. */
  t0: number;
  pointerId: number;
  pointerType: string;
  points: InkPoint[];
}

/** The limits the pad keeps and the server checks: a request of strokes stays
 *  well inside the API's ordinary JSON body ceiling. */
export const INK_MAX_STROKES = 400;
export const INK_MAX_POINTS_PER_STROKE = 4000;
// About 30 bytes a point in JSON: 40 000 points stay under the 1.5 MB body ceiling.
export const INK_MAX_POINTS = 40_000;
/** An attached image the worker may read: PNG or JPEG, at most this size. */
export const INK_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const INK_IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg"] as const;
export const INK_DEFAULT_PROFILE = "mathematics";

export type InkReadSource =
  | { kind: "strokes"; strokes: InkStroke[] }
  | { kind: "workspace-file"; path: string };

export interface InkReadRequest {
  modelId: string;
  /** A profile id from `GET /api/ink`; the default is `mathematics`. */
  profile?: string;
  /** Also list the typed items (claim, definition, question, ...); they come from the same model call. */
  items?: boolean;
  /**
   * The interface language: the model describes a drawing and writes the
   * items in it. What is written is transcribed as written, never translated.
   * Absent, the reader is told nothing about language.
   */
  language?: InkLanguage;
  source: InkReadSource;
}

/** The interface languages a reading can be asked in. */
export const INK_LANGUAGES = ["zh-CN", "en"] as const;
export type InkLanguage = (typeof INK_LANGUAGES)[number];

export type InkReadingKind = "diagram" | "expression" | "group";

export interface InkItem {
  kind: string;
  text: string;
}

export interface InkReading {
  /** False when the model's answer could not be read; `why` says why in a sentence. */
  ok: boolean;
  why?: string;
  kind?: InkReadingKind;
  /** Text with LaTeX between `$` delimiters, as it would be written in a message. */
  text?: string;
  /** A drawing described in words. */
  description?: string;
  /** The image the model was shown, base64 PNG. */
  png?: string;
  items?: InkItem[];
  modelId: string;
  modelName: string;
  profile: string;
  durationMs: number;
}

export interface InkProfileSummary {
  id: string;
  label: string;
  description: string;
}

export interface InkStatus {
  /** False where the reading library is not installed; `why` says so in a sentence. */
  available: boolean;
  why?: string;
  profiles: InkProfileSummary[];
}

const PROFILE_ID = /^[a-z][a-z0-9-]{0,39}$/;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * What is wrong with a read request, one sentence per problem; empty when it
 * can be passed on. Shared by the server, which refuses, and the pad, which
 * never sends what would be refused.
 */
export function inkReadRequestIssues(body: unknown): string[] {
  if (!body || typeof body !== "object") return ["The request must be a JSON object."];
  const request = body as Partial<InkReadRequest>;
  const issues: string[] = [];
  if (typeof request.modelId !== "string" || !request.modelId) issues.push("modelId names the model that reads the image.");
  if (request.profile !== undefined && (typeof request.profile !== "string" || !PROFILE_ID.test(request.profile))) {
    issues.push("profile is a profile id such as mathematics.");
  }
  if (request.items !== undefined && typeof request.items !== "boolean") issues.push("items is true or false.");
  if (request.language !== undefined && !(INK_LANGUAGES as readonly unknown[]).includes(request.language)) {
    issues.push(`language is one of ${INK_LANGUAGES.join(", ")}.`);
  }
  const source = request.source as InkReadSource | undefined;
  if (!source || typeof source !== "object") {
    issues.push("source is either strokes or a workspace file.");
    return issues;
  }
  if (source.kind === "workspace-file") {
    const path = source.path;
    if (typeof path !== "string" || !path || path.startsWith("/") || path.split(/[\\/]/).includes("..")) {
      issues.push("source.path is a file inside the session's workspace.");
    } else if (!INK_IMAGE_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(extension))) {
      issues.push("Only PNG and JPEG images can be read.");
    }
    return issues;
  }
  if (source.kind !== "strokes") {
    issues.push("source is either strokes or a workspace file.");
    return issues;
  }
  const strokes = source.strokes;
  if (!Array.isArray(strokes) || strokes.length === 0) {
    issues.push("There is nothing drawn to read.");
    return issues;
  }
  if (strokes.length > INK_MAX_STROKES) issues.push(`At most ${INK_MAX_STROKES} strokes can be read at once.`);
  let total = 0;
  for (const stroke of strokes) {
    if (!stroke || typeof stroke !== "object" || typeof stroke.id !== "string" || !finite(stroke.t0)
      || !finite(stroke.pointerId) || typeof stroke.pointerType !== "string" || !Array.isArray(stroke.points)
      || stroke.points.length === 0) {
      issues.push("Every stroke has an id, t0, pointerId, pointerType and at least one point.");
      break;
    }
    if (stroke.points.length > INK_MAX_POINTS_PER_STROKE) {
      issues.push(`A stroke has at most ${INK_MAX_POINTS_PER_STROKE} points.`);
      break;
    }
    total += stroke.points.length;
    if (!stroke.points.every((point) => Array.isArray(point) && point.length === 6 && point.every(finite))) {
      issues.push("Every point is [x, y, pressure, tiltX, tiltY, dt].");
      break;
    }
  }
  if (total > INK_MAX_POINTS) issues.push(`At most ${INK_MAX_POINTS} points can be read at once.`);
  return issues;
}
