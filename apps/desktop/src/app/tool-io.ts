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

import type { ToolTrace } from "../api/types.js";
import { TEXT } from "../text.js";

/**
 * Splits a tool result text into displayable I/O sections. Execution tools
 * (`run_python`, shell) emit a labeled summary (`stdout:` / `stderr:` /
 * `created files:` / `produced artifacts:`), while other tools return plain
 * text or a JSON envelope. Anything the parser cannot attribute to a labeled
 * section lands in a residual Result section so no text is ever dropped.
 */
export type ToolResultSectionId = "blocked-hosts" | "created-files" | "exit-code" | "produced-artifacts" | "result" | "stderr" | "stdout";

export interface ToolResultSection {
  /** Section body — exactly what the section renders, and what a copy would
   *  take. */
  content: string;
  id: ToolResultSectionId;
  label: string;
}

/**
 * One block of a tool call, handed to the right panel when the reader presses
 * it: the call's name for the panel's heading, and the section's own label and
 * full text. `toolId` and `id` together are the block's identity, so the panel
 * can tell a second press on the same block from a press on another one.
 */
export interface ToolDetail {
  content: string;
  id: string;
  label: string;
  name: string;
  status: ToolTrace["status"];
  toolId: string;
}

/**
 * The labels below are the runner's own section markers, matched verbatim and
 * shown verbatim. They are deliberately not in `text.ts`: they are not UI copy
 * but the wire format of a tool result, and translating them would make the
 * label stop describing the text underneath it.
 *
 * The residual section is the exception: it is text the runner never labelled,
 * so its heading is ours to name, and it reads as the counterpart of Input.
 */
const SECTION_MARKERS: Array<{ id: ToolResultSectionId; label: string; pattern: RegExp }> = [
  { id: "stdout", label: "stdout", pattern: /^stdout:[ \t]?(.*)$/ },
  { id: "stderr", label: "stderr", pattern: /^stderr:[ \t]?(.*)$/ },
  { id: "created-files", label: "Created files", pattern: /^created files:[ \t]?(.*)$/ },
  { id: "produced-artifacts", label: "Produced artifacts", pattern: /^produced artifacts:[ \t]?(.*)$/ },
];

/** Placeholder bodies the runner emits for an absent stream — carry no data. */
const EMPTY_BODY = /^\(empty\)$|^none$/;

/** Fields that typically carry a tool's primary human-meaningful input text. */
const PRIMARY_INPUT_FIELDS = ["code", "command", "query", "path", "url", "prompt", "content", "text", "input"];

function compactValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? String(value);
}

/**
 * Raw text for the Input fold — the tool's meaningful argument text without
 * decorative re-serialization. Single-field args show the bare value; a known
 * primary text field (code / command / …) is shown verbatim with any remaining
 * fields listed compactly; otherwise fall back to the original serialized
 * input, or a compact (never pretty-printed) args payload.
 */
export function formatToolInput(trace: ToolTrace): string | undefined {
  const args = trace.args;
  if (!args || Object.keys(args).length === 0) return trace.input;
  const entries = Object.entries(args);
  if (entries.length === 1) {
    const only = entries[0];
    return only ? compactValue(only[1]) : trace.input;
  }
  const primary = PRIMARY_INPUT_FIELDS.find((field) => typeof args[field] === "string");
  if (primary !== undefined) {
    const head = args[primary] as string;
    const rest = entries
      .filter(([key]) => key !== primary)
      .map(([key, value]) => `${key}: ${compactValue(value)}`)
      .join("\n");
    return rest ? `${head}\n${rest}` : head;
  }
  return trace.input ?? JSON.stringify(args);
}

function matchSectionMarker(line: string): { id: ToolResultSectionId; inline: string; label: string } | undefined {
  for (const marker of SECTION_MARKERS) {
    const match = marker.pattern.exec(line);
    if (match) return { id: marker.id, inline: match[1] ?? "", label: marker.label };
  }
  return undefined;
}

function resultLabel(status: ToolTrace["status"]): string {
  return status === "failed" ? TEXT.conversation.toolError : TEXT.conversation.toolOutput;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : undefined;
}

/** The object a complete JSON line holds, when the line is one. */
function jsonObjectLine(line: string): JsonRecord | undefined {
  const text = line.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return undefined;
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** The shell tool, and only the shell tool, writes this envelope as a header
 *  above its streams. Other tools return the same identifiers as their own
 *  result — `timer_create` a timer carrying `executionId` and `state: "pending"`,
 *  `execution_status` the status view — and folding those would hide a
 *  legitimate JSON result from the ordinary output. They keep rendering as
 *  their result. */
export const EXECUTION_ENVELOPE_TOOL = "run_shell";

/** The states an execution envelope reports; a JSON result using another
 *  `state` is some tool's own payload, not this header. */
const EXECUTION_STATES: ReadonlySet<string> = new Set([
  "queued", "running", "completed", "failed", "cancelled", "unknown",
]);

/**
 * Whether a parsed object is the shell execution envelope.
 *
 * `run_shell` writes one JSON line describing the run ahead of
 * `stdout:`/`stderr:` (`shellExecutionModelText`). The minimal envelope the
 * issue reproduces, `{"state":"completed","exitCode":0}`, names no execution
 * id and is accepted too: it still describes the run rather than its output.
 */
function isExecutionEnvelope(record: JsonRecord): boolean {
  if (typeof record.state !== "string" || !EXECUTION_STATES.has(record.state)) return false;
  return typeof record.executionId === "string" || typeof record.exitCode === "number";
}

/**
 * When the output bound cuts the metadata line open, what is left no longer
 * parses: it opens with a `{` and still carries an `executionId` (or, in a
 * minimal envelope, a `state`). The cut is decided by the failed parse, never
 * by the last character: the head size is a **byte** slice, so it can land
 * exactly on a nested `}` (`..."recovery":{...}}` losing only the outer
 * brace), leaving text that ends in a brace yet is not a JSON object.
 */
const ENVELOPE_FRAGMENT = /"(?:executionId|state)"\s*:/u;

function looksLikeEnvelopeFragment(line: string): boolean {
  const text = line.trim();
  return text.startsWith("{") && ENVELOPE_FRAGMENT.test(text);
}

export interface EnvelopeSplit {
  envelope?: JsonRecord;
  sections: ToolResultSection[];
  /** The metadata line the output bound cut before it could be read. */
  truncated?: string;
}

function withoutEnvelopeLine(first: ToolResultSection, lines: string[], sections: ToolResultSection[]): ToolResultSection[] {
  const residual = lines.join("\n").trim();
  return residual === "" ? sections.slice(1) : [{ ...first, content: residual }, ...sections.slice(1)];
}

/**
 * Move the envelope out of the residual text, keeping every other line.
 *
 * Only the **first** line that opens an object is examined. A run_shell result
 * always puts the envelope there, and stopping at that position is what keeps
 * a JSON line the command printed later - `{"state":"completed","exitCode":7}`
 * on stdout, say - from being mistaken for the header and silently removed.
 * The output guard can cut that metadata line open at its byte budget, so an
 * unparseable line that looks like the envelope's own beginning is treated as
 * a truncated record instead of being left in the output.
 */
export function splitExecutionEnvelope(toolName: string | undefined, sections: ToolResultSection[]): EnvelopeSplit {
  const first = sections[0];
  if (toolName !== EXECUTION_ENVELOPE_TOOL || first === undefined || first.id !== "result") return { sections };
  const lines = first.content.split("\n");
  const index = lines.findIndex((line) => line.trim().startsWith("{"));
  if (index < 0) return { sections };
  const line = lines[index]!;
  const record = jsonObjectLine(line);
  if (record !== undefined) {
    // A complete JSON object that is not the header is the tool's own result.
    if (!isExecutionEnvelope(record)) return { sections };
    lines.splice(index, 1);
    return { envelope: record, sections: withoutEnvelopeLine(first, lines, sections) };
  }
  if (!looksLikeEnvelopeFragment(line)) return { sections };
  const truncated = line.trim();
  lines.splice(index, 1);
  return { truncated, sections: withoutEnvelopeLine(first, lines, sections) };
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item !== "");
}

/** Denied, requested, and hard-blocked hosts with any recorded reason, each
 *  host once. The one-use `authorizationId` is deliberately never read. */
function networkHostFacts(envelope: JsonRecord): string[] {
  const hosts = new Map<string, string | undefined>();
  const add = (hostValue: unknown, reasonValue?: unknown): void => {
    const host = typeof hostValue === "string" ? hostValue.trim() : "";
    if (host === "") return;
    const reason = typeof reasonValue === "string" ? reasonValue.trim() : "";
    if (hosts.get(host) === undefined || reason !== "") hosts.set(host, reason === "" ? undefined : reason);
  };
  for (const host of stringList(envelope.networkDeniedHosts)) add(host);
  const permission = asRecord(envelope.networkPermission);
  if (permission !== undefined) {
    for (const host of stringList(permission.hosts)) add(host);
    if (Array.isArray(permission.blockedHosts)) {
      for (const entry of permission.blockedHosts) {
        const record = asRecord(entry);
        if (record !== undefined) add(record.host, record.reason);
      }
    }
  }
  return [...hosts.entries()].map(([host, reason]) => reason === undefined ? host : `${host} (${reason})`);
}

/**
 * Plain-text user-facing facts carried by the shell envelope. Internal
 * identifiers, host paths (`writable_roots`), recovery bookkeeping and the
 * top-level model `instruction` are deliberately left out; the diagnostic and
 * network-permission instructions are policy explanations already shown to
 * readers and localized by the tool-card surface.
 */
function shellEnvelopeFacts(envelope: JsonRecord): string[] {
  const facts: string[] = [];
  const add = (value: unknown): void => {
    const text = typeof value === "string" ? value.trim() : "";
    if (text !== "" && !facts.includes(text)) facts.push(text);
  };
  const diagnostic = asRecord(envelope.diagnostic);
  const diagnosticInstruction = typeof diagnostic?.instruction === "string" ? diagnostic.instruction.trim() : "";
  if (diagnosticInstruction !== "") add(diagnosticInstruction);
  else add(diagnostic?.code);
  const permission = asRecord(envelope.networkPermission);
  const permissionInstruction = typeof permission?.instruction === "string" ? permission.instruction.trim() : "";
  add(permissionInstruction);
  add(envelope.error);
  const denied = envelope.outcome === "network-denied"
    || stringList(envelope.networkDeniedHosts).length > 0
    || (permission !== undefined && (permission.state === "blocked" || networkHostFacts(envelope).length > 0));
  if (denied && diagnosticInstruction === "" && permissionInstruction === "") {
    add(TEXT.conversation.toolNetworkDenied);
  }
  return facts;
}

function projectShellEnvelope(
  envelope: JsonRecord | undefined,
  sections: ToolResultSection[],
  status: ToolTrace["status"],
): ToolResultSection[] {
  if (envelope === undefined) return sections;
  const result = [...sections];
  const facts = shellEnvelopeFacts(envelope);
  if (facts.length > 0) {
    const residual = facts.join("\n");
    const first = result[0];
    if (first !== undefined && first.id === "result") {
      result[0] = { ...first, content: `${first.content}\n${residual}` };
    } else {
      result.unshift({ content: residual, id: "result", label: resultLabel(status) });
    }
  }
  const leading: ToolResultSection[] = [];
  if (typeof envelope.exitCode === "number" && (envelope.exitCode !== 0 || result.length === 0)) {
    leading.push({ content: String(envelope.exitCode), id: "exit-code", label: TEXT.conversation.toolExitCode });
  }
  const blockedHosts = networkHostFacts(envelope);
  if (blockedHosts.length > 0) {
    leading.push({ content: blockedHosts.join("\n"), id: "blocked-hosts", label: TEXT.conversation.toolBlockedHosts });
  }
  if (leading.length > 0) {
    const insertAt = result[0]?.id === "result" ? 1 : 0;
    result.splice(insertAt, 0, ...leading);
  }
  const createdFiles = Array.isArray(envelope.createdFiles)
    ? envelope.createdFiles.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  if (createdFiles.length > 0 && !result.some((section) => section.id === "created-files")) {
    result.push({ content: createdFiles.join("\n"), id: "created-files", label: "Created files" });
  }
  return result;
}

function commandExitFromRecord(record: JsonRecord | undefined): number | undefined {
  if (record === undefined || typeof record.exitCode !== "number") return undefined;
  if (record.outcome === "command-failed") return record.exitCode;
  if (record.outcome === undefined && record.exitCode !== 0) return record.exitCode;
  return undefined;
}

/**
 * The exit code of a shell command that ran and exited non-zero, or nothing
 * for a tool/infrastructure failure. The transcript details are preferred;
 * older or partial trace records can still carry the envelope in their text.
 */
export function shellCommandExitCode(
  toolName: string,
  details: unknown,
  output: string | undefined,
): number | undefined {
  if (toolName !== EXECUTION_ENVELOPE_TOOL) return undefined;
  const fromDetails = commandExitFromRecord(asRecord(details));
  if (fromDetails !== undefined) return fromDetails;
  if (output === undefined || output === "") return undefined;
  const line = output.split("\n").find((candidate) => candidate.trim().startsWith("{"));
  if (line === undefined) return undefined;
  const record = jsonObjectLine(line);
  return record !== undefined && isExecutionEnvelope(record) ? commandExitFromRecord(record) : undefined;
}

function parseRawToolResultSections(text: string, status: ToolTrace["status"]): ToolResultSection[] {
  const labeled: ToolResultSection[] = [];
  const preamble: string[] = [];
  let current: { id: ToolResultSectionId; label: string; lines: string[] } | undefined;

  const flush = (): void => {
    if (!current) return;
    labeled.push({ content: current.lines.join("\n").replace(/\n+$/, ""), id: current.id, label: current.label });
    current = undefined;
  };

  for (const line of text.split("\n")) {
    const marker = matchSectionMarker(line);
    if (marker) {
      flush();
      current = { id: marker.id, label: marker.label, lines: marker.inline ? [marker.inline] : [] };
      continue;
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  flush();

  const kept = labeled.filter((section) => {
    const body = section.content.trim();
    if (body === "") return false;
    // "stdout: (empty)" / "created files: none" are runner placeholders, not data.
    if (EMPTY_BODY.test(body)) return false;
    return true;
  });

  const residual = preamble.join("\n").trim();
  if (kept.length > 0) {
    return residual
      ? [{ content: residual, id: "result" as const, label: resultLabel(status) }, ...kept]
      : kept;
  }

  // Nothing segmentable: one residual section holds the whole raw text (no loss,
  // and no decorative pretty-print rewrite of e.g. JSON error envelopes).
  if (residual) return [{ content: residual, id: "result", label: resultLabel(status) }];
  // Every labeled section was an empty placeholder (e.g. "stdout: (empty)"):
  // fall back to the raw text so the card never renders a silent void.
  if (text.trim()) return [{ content: text, id: "result", label: resultLabel(status) }];
  return [];
}

/**
 * Split a tool result into displayable sections. Passing the tool name lets
 * `run_shell` hide its internal execution envelope and surface only its
 * user-facing facts; every other tool's result (including JSON carrying
 * `executionId` or `state`) is left exactly as it arrived.
 */
export function parseToolResultSections(
  text: string,
  status: ToolTrace["status"],
  toolName?: string,
): ToolResultSection[] {
  const sections = parseRawToolResultSections(text, status);
  if (toolName !== EXECUTION_ENVELOPE_TOOL) return sections;
  const split = splitExecutionEnvelope(toolName, sections);
  if (split.envelope === undefined && split.truncated === undefined) return sections;
  return projectShellEnvelope(split.envelope, split.sections, status);
}
