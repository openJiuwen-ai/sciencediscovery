// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { discoveryCall, scenarioMessages } from "./tool-discovery.mjs";
import { isCompactionRequest, summarizeFixtureHistory } from "./model-compaction.ts";

export interface ScriptedToolStep {
  text?: string;
  reasoning?: string;
  arguments: Record<string, unknown>;
  delayMs?: number;
  waitFor?: Promise<void>;
  /** Emit the call even though this turn did not offer the tool, so the
   *  product's own rejection is what the journey observes. */
  allowUnavailable?: boolean;
  tool: string;
}

export interface ScriptedTextStep {
  waitFor?: Promise<void>;
  reasoning?: string;
  delayMs?: number;
  text: string;
}

export type ScriptedModelStep = ScriptedTextStep | ScriptedToolStep;

export interface ScriptedModelCall {
  systemPrompt?: string;
  toolResults?: string[];
  offeredTools?: string[];
  arguments?: Record<string, unknown>;
  route: "main" | "subagent";
  /** Scenario index; -1 records an intervening schema-discovery request. */
  step: number;
  tool?: string;
  turn: number;
}

export interface ScriptedModel {
  apiToken: string;
  baseUrl: string;
  calls: ScriptedModelCall[];
  model: string;
  stop: () => Promise<void>;
}

type ScriptedTurns = ScriptedModelStep[] | ScriptedModelStep[][];
type ChatMessage = {
  content?: unknown;
  role?: string;
};

const SUBAGENT_PRESET_MARKER = "Applied subagent preset general-purpose";

function scriptedTurn(steps: ScriptedTurns, turn: number): ScriptedModelStep[] {
  if (!Array.isArray(steps[0])) return steps as ScriptedModelStep[];
  const turns = steps as ScriptedModelStep[][];
  const selected = turns[turn];
  if (!selected) throw new Error(`No scripted model turn ${turn + 1}; received more user turns than expected`);
  return selected;
}

function completionChunk(id: string, model: string, delta: Record<string, unknown>, finishReason: string | null) {
  return {
    choices: [{ delta, finish_reason: finishReason, index: 0 }],
    created: 1,
    id,
    model,
    object: "chat.completion.chunk",
  };
}

/**
 * What the user said in a model request's user message. JiuwenSwarm, the agent backend, hands the model a user
 * message inside its own envelope (`你收到一条消息：{"source": ..., "content": "..."}`, or its English form); the
 * text is its `content`. Anything else is the message itself.
 */
function userText(content: unknown): unknown {
  if (typeof content !== "string") return content;
  const envelope = content.match(/^[^\n{]{0,40}[:：]\s*(\{[\s\S]*\})\s*$/);
  if (!envelope) return content;
  try {
    const parsed = JSON.parse(envelope[1]!) as { content?: unknown };
    return typeof parsed.content === "string" ? parsed.content : content;
  } catch {
    return content;
  }
}

/**
 * Start a deterministic OpenAI-compatible model for a complete user journey.
 * Each nested mainSteps array is one user turn. Within a turn, every tool
 * scenario result advances to the next step. Schema discovery is an extra
 * model round and does not consume a scenario step. Subagent requests are routed only by the
 * product's general-purpose preset marker, keeping orchestration under test.
 * waitForShellCompletion opts dependent workflows into execution_status
 * polling and requires exit code zero before advancing past run_shell.
 * Leave it off for scripts that deliberately inspect errors or overlap work.
 */
export function scriptedModel(
  mainSteps: ScriptedTurns,
  subagentSteps?: ScriptedTurns,
  options: { summary?: (messages: ChatMessage[]) => string; captureContext?: boolean; waitForShellCompletion?: boolean; namingTitles?: string[]; identity?: { model: string; apiToken: string } } = {},
): Promise<ScriptedModel> {
  const calls: ScriptedModelCall[] = [];
  const model = options.identity?.model ?? "journey-scripted-model";
  const apiToken = options.identity?.apiToken ?? `journey-local-${randomUUID()}`;
  let sequence = 0;
  let namingIndex = 0;
  let mainStepIndex = 0;
  let mainTurn = 0;
  let subagentStepIndex = 0;
  const lastAnswer: Partial<Record<"main" | "subagent", string>> = {};
  const waitingForShell: Partial<Record<"main" | "subagent", boolean>> = {};
  const server: Server = createServer((request, response) => {
    const bodyChunks: Buffer[] = [];
    request.on("data", (chunk) => bodyChunks.push(Buffer.from(chunk)));
    request.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as {
          messages?: ChatMessage[];
          model?: string;
          tools?: Array<{ function?: { name?: string } }>;
        };
        if (options.identity && (request.headers.authorization !== `Bearer ${apiToken}` || body.model !== model)) {
          response.writeHead(401).end();
          return;
        }
        const messages: ChatMessage[] = scenarioMessages(body.messages ?? []);
        if (options.namingTitles && String(messages[0]?.content).includes("Create a concise title for the research session")) {
          const titles = options.namingTitles;
          const title = titles[Math.min(namingIndex++, titles.length - 1)] ?? "";
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: title } }],
            usage: { completion_tokens: 5, prompt_tokens: 10, total_tokens: 15 },
          }));
          return;
        }
        if (isCompactionRequest(messages)) {
          const id = `chatcmpl-journey-summary-${++sequence}`;
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {
            role: "assistant", content: (options.summary ?? summarizeFixtureHistory)(messages),
          }, null))}\n\n`);
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {}, "stop"))}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        if (!body.tools?.length) {
          sequence += 1;
          const id = `chatcmpl-journey-${sequence}`;
          response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {
            content: "Journey session",
            role: "assistant",
          }, null))}\n\n`);
          response.write(`data: ${JSON.stringify({
            ...completionChunk(id, model, {}, "stop"),
            usage: { completion_tokens: 3, prompt_tokens: 10, total_tokens: 13 },
          })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        const systemPrompt = String(messages.find((message) => message.role === "system")?.content ?? "");
        const isSubagent = systemPrompt.includes(SUBAGENT_PRESET_MARKER);
        const route = isSubagent ? "subagent" : "main";
        // Runtime observations are appended as data-only user messages. They
        // must not hide the actual user request or completion notification.
        const latestUser = userText([...messages].reverse().find((message) => message.role === "user"
          && !(typeof message.content === "string" && (message.content.startsWith("<runtime_context_data ")
            || message.content.startsWith("<system-reminder>"))))?.content);
        if (typeof latestUser === "string" && latestUser.startsWith("[Execution notifications]")) {
          // Completion is a notification turn, not the next scripted user task.
          // Acknowledge the prior answer without replaying commands or consuming
          // the next user turn's fixture (including a child's reset sequence).
          const answer = lastAnswer[route];
          if (!answer) throw new Error("Completion notification arrived before a scripted answer");
          const id = `chatcmpl-journey-notice-${++sequence}`;
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify(completionChunk(id, model, { content: answer, role: "assistant" }, null))}\n\n`);
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {}, "stop"))}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        const turn = isSubagent ? 0 : mainTurn;
        const scripts = isSubagent ? subagentSteps : mainSteps;
        if (!scripts) throw new Error("The product made an unexpected subagent model request");
        const steps = scriptedTurn(scripts, turn);
        const stepIndex = isSubagent ? subagentStepIndex : mainStepIndex;
        let step: ScriptedModelStep = steps[stepIndex]!;
        if (!step) throw new Error(`No ${route} scripted step ${stepIndex + 1} for turn ${turn + 1}`);
        let pollingShell = false;
        let shellCompleted = false;
        if (waitingForShell[route]) {
          // Swarm wraps tool JSON in a Python repr ({'result': '...'}).
          // Read only the execution's scalar fields, without evaluating that
          // wrapper or treating a foreground wait deadline as completion.
          const result = String([...messages].reverse().find(message => message.role === "tool")?.content ?? "");
          // Projected execution results expose `executionId`; retain `id` as
          // a fallback for older execution_status fixtures during upgrades.
          const executionId = result.match(/"(?:executionId|id)"\s*:\s*"([^"]+)"/)?.[1];
          const state = result.match(/"state"\s*:\s*"([^"]+)"/)?.[1];
          if (!executionId || !state) throw new Error("Scripted shell returned no execution id/state");
          if (state === "queued" || state === "running") {
            step = { tool: "execution_status", arguments: { execution_id: executionId, wait_ms: 30_000 } };
            pollingShell = true;
          } else {
            const exitCode = result.match(/"exitCode"\s*:\s*(-?\d+)/)?.[1];
            if (state !== "completed" || exitCode !== "0") {
              throw new Error(`Scripted shell did not succeed: state=${state}, exitCode=${exitCode ?? "missing"}`);
            }
            shellCompleted = true;
            // execution_status intentionally projects only lifecycle facts.
            // Fetch retained output before the fixture advances so dependent
            // scripted steps observe the command's actual stdout/stderr. A
            // foreground run_shell result already carries those sections.
            if (!result.includes("stdout:")) {
              step = { tool: "execution_logs", arguments: { execution_id: executionId } };
              pollingShell = true;
            }
          }
        }

        const discovery = "tool" in step && !step.allowUnavailable ? discoveryCall(body, [step.tool]) : undefined;
        if (discovery) {
          sequence += 1;
          const id = `chatcmpl-journey-discovery-${sequence}`;
          calls.push({ route, step: -1, turn, tool: "tool_search", arguments: JSON.parse(discovery.function.arguments),
            offeredTools: body.tools?.map(tool => tool.function?.name ?? "") });
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write(`data: ${JSON.stringify(completionChunk(id, model, { role: "assistant", tool_calls: [{ index: 0, ...discovery }] }, null))}\n\n`);
          response.write(`data: ${JSON.stringify({
            ...completionChunk(id, model, {}, "tool_calls"),
            usage: { completion_tokens: 8, prompt_tokens: 20, total_tokens: 28 },
          })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        if (shellCompleted) waitingForShell[route] = false;
        sequence += 1;
        const id = `chatcmpl-journey-${sequence}`;
        calls.push({
          ...(options.captureContext ? {
            systemPrompt,
            toolResults: messages.filter((message) => message.role === "tool").map((message) =>
              typeof message.content === "string" ? message.content : JSON.stringify(message.content)),
          } : {}),
          offeredTools: body.tools?.map((tool) => tool.function?.name ?? ""),
          ...("tool" in step ? { arguments: step.arguments, tool: step.tool } : {}),
          route,
          step: stepIndex,
          turn,
        });
        response.writeHead(200, { "cache-control": "no-cache", "content-type": "text/event-stream" });
        if (step.reasoning) response.write(`data: ${JSON.stringify(completionChunk(id, model, {
          role: "assistant", reasoning_content: step.reasoning,
        }, null))}\n\n`);
        if (step.delayMs) await new Promise((resolveDelay) => setTimeout(resolveDelay, step.delayMs));
        if (step.waitFor) await step.waitFor;
        if ("tool" in step) {
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {
            ...(step.text ? { content: step.text } : {}),
            role: "assistant",
            tool_calls: [{
              function: { arguments: JSON.stringify(step.arguments), name: step.tool },
              id: `call-journey-${sequence}`,
              index: 0,
              type: "function",
            }],
          }, null))}\n\n`);
          response.write(`data: ${JSON.stringify({
            ...completionChunk(id, model, {}, "tool_calls"),
            usage: { completion_tokens: 8, prompt_tokens: 20, total_tokens: 28 },
          })}\n\n`);
        } else {
          response.write(`data: ${JSON.stringify(completionChunk(id, model, {
            content: step.text,
            role: "assistant",
          }, null))}\n\n`);
          response.write(`data: ${JSON.stringify({
            ...completionChunk(id, model, {}, "stop"),
            usage: { completion_tokens: 8, prompt_tokens: 20, total_tokens: 28 },
          })}\n\n`);
        }
        response.end("data: [DONE]\n\n");
        if (pollingShell) return;
        if (options.waitForShellCompletion && "tool" in step && step.tool === "run_shell") {
          waitingForShell[route] = true;
        }
        if (!("tool" in step)) lastAnswer[route] = step.text;
        if (isSubagent) {
          if ("tool" in step) subagentStepIndex += 1;
          else subagentStepIndex = 0;
        } else if ("tool" in step) {
          mainStepIndex += 1;
        } else {
          mainStepIndex = 0;
          mainTurn += 1;
        }
      } catch (error) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        apiToken,
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        calls,
        model,
        stop: () => new Promise<void>((resolveStop) => {
          server.closeAllConnections?.();
          server.close(() => resolveStop());
        }),
      });
    });
    server.on("error", reject);
  });
}
