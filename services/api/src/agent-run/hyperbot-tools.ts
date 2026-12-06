// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { DEFAULT_TOOL_OUTPUT_MAX_BYTES } from "@sciencediscovery/tools";
import { DurableContextStore, hiddenDataMessage } from "@sciencediscovery/context";
import type { AgentEvent, AgentHistoryMessage } from "@sciencediscovery/orchestration";

import { composeSystemPrompt, formatRunContract, createToolRegistry, startPluginScope, type NativeAgentOptions } from "../native-agent/index.js";
import { stateProvider, type ExternalAgentTrajectory } from "./external-agent-trajectory.js";
import { ToolScheduler, type ScheduledToolCall } from "./external-tool-scheduler.js";
import { waitForRecording } from "./recording-wait.js";

export async function prepareHyperbotTools(
  options: NativeAgentOptions, prompt: string, signal: AbortSignal, emit: (event: AgentEvent) => void,
  trajectory?: ExternalAgentTrajectory, expandToolResults = false,
) {
  const durable = new DurableContextStore({ history: options.gatewayHistory,
    ...(options.runContract ? { runContract: options.runContract } : {}) });
  const plugins = await startPluginScope(options, durable, signal);
  try {
    const registry = createToolRegistry({ ...options, webSearch: undefined }, plugins, durable, {
      onProgress: (call, chunk) => emit({ type: "tool_execution_progress", toolCallId: call.id, toolName: call.name, chunk }),
    });
    registry.promoteForRequest(prompt);
    trajectory?.useStateProviders({
      providers: [
        stateProvider("context.durable", () => durable.snapshot()),
        stateProvider("tools", () => ({ snapshot: registry.snapshot(), promptSections: registry.promptSections(), specs: registry.visibleSpecs() })),
        ...plugins.contributions.flatMap((item) => item.stateProviders),
      ], scope: options.sessionId, signal,
    });
    const catalog = registry.catalogSpecs();
    const names = new Set(catalog.map(({ name }) => name));
    const { systemPrompt: workspacePrompt } = composeSystemPrompt({ ...options, runContract: undefined }, names, names.has("read_skill") ? options.skills ?? [] : [],
      registry.promptSections());
    const systemPrompt = [
      workspacePrompt,
      names.has("read_skill") && "Use read_skill(skillId) to load a selected ScienceDiscovery skill's frozen instructions.",
      names.has("read_skill_resource") && "Use read_skill_resource for files referenced by the skill. For a partial Hyperbot result, use read_tool_result with its result_id and next_offset to continue reading.",
      names.has("task")
        ? "Use the platform task tool to delegate and collect results."
        : "Delegation is unavailable in this run.",
      names.has("read_tool_output") && "For a ScienceDiscovery tool-output ref, use read_tool_output.",
      options.runContract && formatRunContract(options.runContract),
    ].filter(Boolean).join("\n\n");
    const transcript: AgentHistoryMessage[] = [];
    const pages = new Map<string, { modelId: string; content: string }>();
    const pending = new Map<string, { modelId: string; executionRef?: string }>();
    const modelIds = new Map<string, string>();
    // Match host IDs to model order while retaining the host identities for permissions and replay.
    const announced = new Map<string, ScheduledToolCall>();
    let batch = { all: [] as ScheduledToolCall[], failedBeforeBridge: new Set<string>() };
    let scheduler = new ToolScheduler(registry, batch);
    return {
      catalog, transcript, systemPrompt,
      taskHistory(history: AgentHistoryMessage[]) {
        if (!pages.size && !modelIds.size && !pending.size) return history;
        // The host has already applied SD's retention, redaction and output bounds.
        // Resolve only authentic first-page envelopes from this execution.
        const visible = new Set<string>();
        let remaining = DEFAULT_TOOL_OUTPUT_MAX_BYTES;
        const restored = history.slice();
        for (let i = history.length - 1; i >= 0; i--) {
          const message = history[i]!;
          if (message.role !== "tool" || typeof message.tool_call_id !== "string") continue;
          visible.add(message.tool_call_id);
          if (!remaining || typeof message.content !== "string" || !message.content.includes('"result_id"')) continue;
          let page;
          try { page = JSON.parse(message.content); } catch { continue; }
          if (page?.status !== "partial" || typeof page.text !== "string" || page.next_offset !== page.text.length) continue;
          const source = pages.get(page.result_id);
          if (!source || source.modelId !== message.tool_call_id || !source.content.startsWith(page.text)) continue;
          const size = Buffer.byteLength(source.content);
          if (size > remaining) continue;
          remaining -= size;
          restored[i] = { ...message, content: source.content };
        }
        // After compaction retain stable handles, without replaying file bodies or tool arguments.
        if (pending.size && options.shellExecutions && [...pending.values()].some(item => !visible.has(item.modelId))) {
          const handles = options.shellExecutions.list({ markRead: false }).flatMap(({ id, state }) => {
            const item = pending.get(id);
            if (!item || visible.has(item.modelId) || (state !== "running" && state !== "queued")) return [];
            return [{ executionId: id, executionRef: item.executionRef, state }];
          });
          if (handles.length) restored.unshift(hiddenDataMessage<AgentHistoryMessage>("pending-executions", handles));
        }
        if (!modelIds.size) return restored;
        const { artifacts, memory } = durable.snapshot();
        const receipts = [...artifacts, ...memory].flatMap(record => {
          const id = modelIds.get(record.callId);
          if (!id || visible.has(id) || !record.result || typeof record.result !== "object") return [];
          const result = record.result as Record<string, unknown>;
          const fields = Object.fromEntries(["artifact_id", "version_id", "version", "chipMap", "claimId"]
            .filter(key => result[key] !== undefined).map(key => [key, result[key]]));
          return Object.keys(fields).length ? [{ tool: record.toolName, ...fields }] : [];
        });
        if (receipts.length) restored.unshift(hiddenDataMessage<AgentHistoryMessage>("artifact-receipts", receipts));
        return restored;
      },
      beginBatch(calls: readonly { id: string; name: string; args: Record<string, unknown> }[]) {
        announced.clear();
        batch = { all: [], failedBeforeBridge: new Set<string>() };
        scheduler = new ToolScheduler(registry, batch);
        for (const [seq, call] of calls.entries()) {
          if (names.has(call.name)) announced.set(call.id, { ...call, batch: 0, seq });
        }
      },
      observeTool(id: string, modelId: string, name: string, status: string) {
        const call = announced.get(modelId);
        if (!call || call.name !== name) return;
        if (!batch.all.some(item => item.id === id)) batch.all.push({ ...call, id });
        if (status === "failed" || status === "denied" || status === "unknown") batch.failedBeforeBridge.add(id);
      },
      async execute(call: { callId: string; modelToolCallId: string; name: string; parameters: Record<string, unknown> }) {
        signal.throwIfAborted();
        if (!names.has(call.name)) throw new Error("Hyperbot requested a tool outside the execution catalog");
        registry.promoteDiscovered(call.name);
        const result = await scheduler.run({ id: call.callId, name: call.name, args: call.parameters }, signal, () => {
          emit({ type: "tool_execution_start", toolCallId: call.callId, toolName: call.name, args: call.parameters });
        });
        if (["run_shell", "execution_status", "execution_cancel"].includes(call.name) && result.details && typeof result.details === "object") {
          const { executionId, executionRef, state } = result.details as Record<string, unknown>;
          if (typeof executionId === "string") {
            if (state === "running" || state === "queued") {
              pending.set(executionId, { modelId: call.modelToolCallId, ...(typeof executionRef === "string" && { executionRef }) });
            } else if (typeof state === "string") pending.delete(executionId);
          }
        }
        if (!result.isError) {
          if (call.name === "declare_artifact" || call.name === "declare_claim" || call.name === "materialize_artifact") {
            modelIds.set(call.callId, call.modelToolCallId);
          }
          if (expandToolResults && result.content.length > 8_192 && Buffer.byteLength(result.content) <= DEFAULT_TOOL_OUTPUT_MAX_BYTES) pages.set(call.callId, { modelId: call.modelToolCallId, content: result.content });
        }
        if (trajectory) {
          const recorded = trajectory.observe({ call: { id: call.modelToolCallId, name: call.name, args: call.parameters },
            content: result.content, details: result.details, isError: result.isError })
            .catch(() => console.warn("[hyperbot-agent] could not record the tool observation"));
          await waitForRecording(recorded, signal).catch(() => undefined);
        }
        transcript.push({ role: "assistant", content: "", tool_calls: [{
          id: call.callId, type: "function", function: { name: call.name, arguments: JSON.stringify(call.parameters) },
        }] }, result.message);
        emit({ type: "tool_execution_end", toolCallId: call.callId, toolName: call.name, isError: result.isError,
          result: { content: [{ type: "text", text: result.content }], details: result.details } });
        return { ok: !result.isError, content: result.content };
      },
      dispose: () => plugins.dispose(),
    };
  } catch (error) {
    await plugins.dispose();
    throw error;
  }
}
