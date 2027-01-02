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

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";

import type { ApiClient } from "../api/client.js";
import { readToolOutput } from "../api/stream.js";
import type { SessionRunBlockedReason, ToolTrace } from "../api/types.js";
import { formatToolInput, parseToolResultSections, shellCommandExitCode, type ToolDetail } from "../app/tool-io.js";
import { ToolCardStore, toolCardStateKey } from "../app/tool-card-state.js";
import { TEXT } from "../text.js";
import { localizeToolDiagnostics } from "../tool-diagnostics.js";
import { collapseHint } from "./collapse-hint.js";
import { ToolIoBlock } from "./ToolIoBlock.js";
import { useToolCardStore } from "./ToolCardState.js";

/** The non-zero exit wording for a command-failed shell trace, or nothing
 *  when the failure is a tool/infrastructure failure (#2945). */
function commandExitLabel(trace: ToolTrace, outputText: string | undefined): string | undefined {
  if (trace.status !== "failed") return undefined;
  const exitCode = shellCommandExitCode(trace.name, trace.details, outputText);
  return exitCode === undefined ? undefined : TEXT.conversation.toolExited(trace.name, exitCode);
}

function statusLabel(trace: ToolTrace, outputText: string | undefined): string {
  let args = trace.args;
  if ((args === undefined || Object.keys(args).length === 0) && trace.input) {
    try {
      const parsed: unknown = JSON.parse(trace.input);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch { /* Input can also be an unstructured command, not JSON. */ }
  }
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  const path = typeof args?.path === "string" ? args.path.trim() : "";
  const name = trace.name.toLowerCase();
  const action = name === "web_search"
    ? TEXT.conversation.searchAction(query)
    : name === "list_files"
      ? TEXT.conversation.listFilesAction(path)
      : undefined;
  if (action !== undefined) return trace.status === "failed" ? TEXT.conversation.toolFailed(action) : action;
  if (trace.status === "running") return trace.name;
  const exited = commandExitLabel(trace, outputText);
  if (exited !== undefined) return exited;
  return trace.status === "failed" ? TEXT.conversation.toolFailed(trace.name) : TEXT.conversation.toolCompleted(trace.name);
}

/**
 * One tool call, rendered in the place the model made it.
 *
 * The result is *not* in the run state: it lives in a substream of its own and
 * is read here, once, when the card is first opened. Three sources are tried in
 * order — the trace's own inline copy (pre-stream records carry one), the
 * substream, then the trace's `summary` — because a run read back from
 * `?after=0` has the trace but never the body.
 *
 * What has already been read is remembered per `stream:status`, so folding the
 * card shut and open again costs nothing, while a call that was still running
 * when it was opened is read a second time once it completes. A failed read is
 * remembered too, deliberately: the placeholder then says the result is
 * unavailable rather than retrying against a server that is already
 * misbehaving on every toggle, and reopening the session starts clean. That
 * memory is shared with the replay a finished run hands its cards to, so a run
 * settling right after a tool call neither collapses the card nor loses the
 * final read it already started.
 */
export function ToolCard({
  authorized,
  blockedReason,
  client,
  onOpenTool,
  runId,
  sessionId,
  trace,
}: {
  /** An `allow` decision covered this call, which is worth saying: it is the
   *  difference between "the tool ran" and "the tool ran because you said so". */
  authorized: boolean;
  /** Why the run this card belongs to is parked, when the server persisted it.
   *  A running tool in a blocked run is waiting on the user, not on compute. */
  blockedReason?: SessionRunBlockedReason;
  client: ApiClient;
  /** Hand one input or result block to the right panel. Absent where there is
   *  no panel — the block then shows its clipped text and is not a door. */
  onOpenTool?: (detail: ToolDetail) => void;
  runId?: string;
  sessionId?: string;
  trace: ToolTrace;
}) {
  const sharedStore = useToolCardStore();
  const fallbackStore = useRef<ToolCardStore | undefined>(undefined);
  if (fallbackStore.current === undefined) fallbackStore.current = new ToolCardStore();
  const streamId = trace.outputStream;
  const scopedKey = sharedStore === undefined
    ? undefined
    : toolCardStateKey(sessionId, runId, trace.id);
  const store = scopedKey === undefined ? fallbackStore.current : sharedStore!;
  const stateKey = scopedKey ?? "local";
  const state = useSyncExternalStore(
    useCallback((listener) => store.subscribe(stateKey, listener), [stateKey, store]),
    () => store.getState(stateKey),
    () => store.getState(stateKey),
  );
  const { fetched, loaded, open, unreadable } = state;

  useEffect(() => {
    if (!open) {
      store.deactivate(stateKey);
      return;
    }
    if (trace.output !== undefined || streamId === undefined) return;
    if (runId === undefined || sessionId === undefined) return;
    const key = `${streamId}:${trace.status}`;
    if (loaded === key) return;
    store.beginRead(stateKey, key, () => readToolOutput(client, sessionId, runId, streamId));
  }, [client, loaded, open, runId, sessionId, stateKey, store, streamId, trace.output, trace.status]);

  const inputText = formatToolInput(trace);
  const outputText = trace.output ?? fetched ?? trace.summary;
  const label = statusLabel(trace, outputText);
  // Only a call that is still running is the thing the run is parked on; a
  // finished call keeps its own result wording.
  const blockedNote = trace.status !== "running" || blockedReason === undefined
    ? undefined
    : blockedReason.kind === "permission"
      ? TEXT.conversation.blockedPermission
      : TEXT.conversation.blockedConfiguration;
  // A parked run waits on this call, so the announced state is the wait the
  // body shows rather than a claim that the call is still running.
  const stateLabel = trace.status === "running"
    ? blockedNote ?? TEXT.conversation.toolRunning
    : trace.status === "failed"
      ? commandExitLabel(trace, outputText) ?? TEXT.conversation.toolFailed(trace.name)
      : TEXT.conversation.toolCompleted(trace.name);
  // Section markers are wire format, so strip them first: an egress reason that
  // happens to be the first `stderr:` line is then a line of its own for the
  // line-anchored diagnostic matcher.
  const sections = outputText === undefined || outputText === ""
    ? []
    : parseToolResultSections(outputText, trace.status, trace.name)
      .map((section) => ({ ...section, content: localizeToolDiagnostics(section.content) }));

  const renderBlock = (id: string, label: string, content: string) => (
    <ToolIoBlock
      content={content}
      key={id}
      label={label}
      sectionId={id}
      onOpen={onOpenTool === undefined
        ? undefined
        : () => onOpenTool({ content, id, label, name: trace.name, status: trace.status, toolId: trace.id })}
    />
  );

  return (
    <details
      className={`msg-collapse tool-card is-${trace.status}`}
      onToggle={(event) => store.setOpen(stateKey, event.currentTarget.open)}
      open={open}
    >
      <summary>
        <span className="collapse-icon">{trace.status === "running" ? "◇" : trace.status === "failed" ? "!" : "✓"}</span>
        <span aria-label={`${label} · ${trace.name} · ${stateLabel}`} className="collapse-title" title={trace.name}>{label}</span>
        <span className="collapse-meta" {...collapseHint()}>{TEXT.conversation.toolCall}</span>
        {authorized ? <span className="tool-authorized">{TEXT.conversation.authorized}</span> : null}
        <span aria-hidden="true" className="collapse-chev">›</span>
      </summary>
      <div className="collapse-body tool-io-sections">
        {inputText !== undefined && inputText !== "" ? renderBlock("input", TEXT.conversation.toolInput, inputText) : null}
        {trace.inputTruncated ? <p className="tool-io-note">{TEXT.conversation.inputTruncated}</p> : null}
        {sections.length > 0
          ? sections.map((section) => renderBlock(section.id, section.label, section.content))
          : (
            <p className="tool-io-note">{trace.status === "running"
              ? blockedNote ?? TEXT.conversation.toolRunning
              : unreadable
                ? TEXT.conversation.resultUnavailable
                : outputText === undefined && streamId !== undefined
                  ? TEXT.conversation.loadingResult
                  : TEXT.conversation.noOutput}</p>
          )}
        {trace.outputTruncated ? <p className="tool-io-note">{TEXT.conversation.outputTruncated}</p> : null}
      </div>
    </details>
  );
}
