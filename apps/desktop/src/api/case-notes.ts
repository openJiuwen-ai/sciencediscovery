// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0
import type { ApiClient } from "./client.js";

interface NoteText {
  goal: string;
  action: string;
  outcome: string;
  conditions: string;
  limitations: string;
}

export interface CaseNoteInput extends NoteText {
  evidenceVersionIds: string[];
}

export interface SavedCaseNote {
  caseId: string;
  artifactId: string;
  versionId: string;
}

export interface CaseNoteHit extends NoteText {
  caseId: string;
}

export interface CaseNoteSearch {
  hits: CaseNoteHit[];
  total: number;
  unavailable: number;
  degraded?: string;
}

export interface CaseNoteCitation extends SavedCaseNote {
  name: string;
  version: number;
  sha256: string;
}

export type CaseNoteVerification =
  | (CaseNoteHit & { status: "usable"; citations: CaseNoteCitation[] })
  | { status: "unavailable" | "out-of-scope" | "unreadable"; caseId: string; reason: string };

const notesPath = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/research-cases`;
const digest = /^[a-f0-9]{64}$/;

function noteText({ goal, action, outcome, conditions, limitations }: NoteText): NoteText {
  return { goal, action, outcome, conditions, limitations };
}

export async function saveCaseNote(client: ApiClient, sessionId: string, input: CaseNoteInput, signal?: AbortSignal) {
  const saved = await client.request<SavedCaseNote>(notesPath(sessionId), {
    method: "POST",
    body: JSON.stringify({ ...noteText(input), evidenceVersionIds: input.evidenceVersionIds }),
    ...(signal ? { signal } : {}),
  });
  if (!digest.test(saved.caseId) || !saved.artifactId || !saved.versionId) throw new Error("Missing case receipt");
  return saved;
}

/** Search results are previews. Resolve their sources again in the session displaying the note. */
export async function findCaseNotes(
  client: ApiClient, sessionId: string, query: string, signal?: AbortSignal,
): Promise<CaseNoteSearch> {
  const params = new URLSearchParams({ query });
  const result = await client.request<CaseNoteSearch>(`${notesPath(sessionId)}?${params}`, signal ? { signal } : undefined);
  return {
    hits: result.hits.map(hit => ({ caseId: hit.caseId, ...noteText(hit) })),
    total: result.total,
    unavailable: result.unavailable,
    ...(result.degraded ? { degraded: result.degraded } : {}),
  };
}

export async function verifyCaseNote(
  client: ApiClient, sessionId: string, caseId: string, signal?: AbortSignal,
): Promise<CaseNoteVerification> {
  if (!digest.test(caseId)) throw new Error("Invalid case ID");
  const result = await client.request<CaseNoteVerification>(
    `${notesPath(sessionId)}/${caseId}/verify`, signal ? { signal } : undefined,
  );
  if (result.caseId !== caseId) throw new Error("Case verification returned a different case");
  if (result.status !== "usable") return { status: result.status, caseId, reason: result.reason };
  // Imported snapshots and their copies can map the same note to different local versions.
  if (!Array.isArray(result.citations) || !result.citations.length || result.citations.some(source =>
    source.caseId !== caseId || !source.artifactId || !source.versionId || !source.name ||
    !Number.isSafeInteger(source.version) || source.version < 1 || !digest.test(source.sha256))) {
    throw new Error("Invalid case citation");
  }
  return { status: "usable", caseId, ...noteText(result), citations: result.citations };
}
