// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { DurableContextStore } from "@sciencediscovery/context";
import type { AgentEvent, AgentHistoryMessage } from "@sciencediscovery/orchestration";

import { composeSystemPrompt, formatRunContract, createToolRegistry, startPluginScope, type NativeAgentOptions } from "../native-agent/index.js";
import { stateProvider, type ExternalAgentTrajectory } from "./external-agent-trajectory.js";
import { waitForRecording } from "./recording-wait.js";

export async function prepareHyperbotTools(
  options: NativeAgentOptions, prompt: string, signal: AbortSignal, emit: (event: AgentEvent) => void,
  trajectory?: ExternalAgentTrajectory,
  nativeWebTools?: ReadonlySet<string>,
) {
  const durable = new DurableContextStore({ history: options.gatewayHistory,
    ...(options.runContract ? { runContract: options.runContract } : {}) });
  const plugins = await startPluginScope(options, durable, signal);
  try {
    const nativePageReader = Boolean(options.webFetch && nativeWebTools?.has("fetch_webpage"));
    const nativeSearch = nativeWebTools?.has("web_search");
    const registry = createToolRegistry({
      ...options, webSearch: undefined, ...(nativePageReader && { webFetch: undefined }),
    }, plugins, durable, {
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
      nativePageReader ? workspacePrompt.replace(/\bweb_fetch\b/g, "fetch_webpage") : workspacePrompt,
      nativeSearch && "Use Hyperbot's web_search for public web searches. A routine lookup belongs in the main conversation. Delegate only when the request actually needs independent research or parallel work. If results could refer to different people or entities, summarize the ambiguity or ask for a distinguishing detail.",
      nativePageReader && "Use fetch_webpage for public page text. When a page is unavailable, try another public source or report the gap.",
      names.has("read_skill") && "Use read_skill(skillId) to load a selected ScienceDiscovery skill's frozen instructions.",
      names.has("read_skill_resource") && "Use read_skill_resource for files referenced by the skill. For a partial Hyperbot result, use read_tool_result with its result_id and next_offset to continue reading.",
      names.has("task")
        ? "Use the platform task tool to delegate and collect results."
        : "Delegation is unavailable in this run.",
      names.has("read_tool_output") && "For a ScienceDiscovery tool-output ref, use read_tool_output.",
      options.runContract && formatRunContract(options.runContract),
    ].filter(Boolean).join("\n\n");
    const transcript: AgentHistoryMessage[] = [];
    return {
      catalog, transcript, systemPrompt,
      async execute(call: { callId: string; modelToolCallId: string; name: string; parameters: Record<string, unknown> }) {
        signal.throwIfAborted();
        if (!names.has(call.name)) throw new Error("Hyperbot requested a tool outside the execution catalog");
        registry.promoteDiscovered(call.name);
        emit({ type: "tool_execution_start", toolCallId: call.callId, toolName: call.name, args: call.parameters });
        const result = await registry.execute({ id: call.callId, name: call.name, args: call.parameters }, signal);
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
