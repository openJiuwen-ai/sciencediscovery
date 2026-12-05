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
      names.has("read_skill") && "For explicitly invoked ScienceDiscovery skills, use read_skill(skillId) to load the frozen instructions.",
      names.has("read_skill_resource") && "Read the workflow and supporting documents named by the selected skill with read_skill_resource.",
      names.has("task")
        ? "Use the platform task tool for delegated stages. Pass the skill's specialistId and the original question within that specialist's scope. Give dependent stages the preceding result's artifact IDs and versions. Wait for each prerequisite before dispatching its consumer."
        : "Delegation is unavailable in this run. Carry out your assigned stage using the registered tools and return its result to the caller.",
      names.has("read_tool_output") && "When a tool handoff includes a retained output reference, use read_tool_output to recover missing information before acting on the handoff.",
      names.has("environment_list") && "For scientific computation, discover a ready managed environment with environment_list, and pass its environment_id to run_shell. Use environment_install on a named environment for missing dependencies.",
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
