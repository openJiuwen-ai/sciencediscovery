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
 * In-process fake JiuwenSwarm adapter for tests that exercise API-side
 * orchestration (model token rotation, MCP model-view retention, Deep review,
 * etc.) through the production `jiuwenswarm` executor without requiring an
 * external JiuwenSwarm Python runtime.
 *
 * The fake adapter speaks the exact `/agent/runs` NDJSON + loopback tool-bridge
 * + loopback model-gateway contract that `JiuwenSwarmAgent` uses in production:
 * each turn calls the API's own `modelGateway.url` (`/chat/completions`),
 * executes returned tool calls back through `body.bridge.url`, and streams
 * translated events until the model emits a final assistant answer.
 */

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

interface AdapterRunBody {
  sessionId: string;
  runId?: string;
  prompt: string;
  systemPrompt: string;
  systemPromptTail?: string;
  model: { model: string; baseUrl: string; apiKey: string; provider: string };
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; deferred?: boolean }>;
  bridge: { url: string; token: string };
}

interface ToolCallAccum {
  id: string;
  name: string;
  arguments: string;
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

async function callModelTurn(
  model: AdapterRunBody["model"],
  messages: Array<Record<string, unknown>>,
  tools: Array<Record<string, unknown>>,
  signal: AbortSignal,
): Promise<{ text: string; toolCalls: ToolCallAccum[]; finishReason: string | null }> {
  const response = await fetch(`${model.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${model.apiKey}`,
    },
    body: JSON.stringify({
      model: model.model,
      stream: true,
      messages,
      ...(tools.length ? { tools } : {}),
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Model gateway HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const json = await response.json() as {
      choices?: Array<{
        finish_reason?: string | null;
        message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> };
      }>;
    };
    const choice = json.choices?.[0];
    const toolCalls = (choice?.message?.tool_calls ?? []).map((call, index) => ({
      id: call.id ?? `call-${index + 1}`,
      name: call.function?.name ?? "",
      arguments: call.function?.arguments ?? "{}",
    }));
    return {
      text: choice?.message?.content ?? "",
      toolCalls,
      finishReason: choice?.finish_reason ?? null,
    };
  }
  const raw = await response.text();
  let text = "";
  let finishReason: string | null = null;
  const byIndex = new Map<number, ToolCallAccum>();
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    const chunk = JSON.parse(payload) as {
      choices?: Array<{
        finish_reason?: string | null;
        delta?: {
          content?: string;
          tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
    };
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    if (typeof choice.delta?.content === "string") text += choice.delta.content;
    for (const tc of choice.delta?.tool_calls ?? []) {
      const idx = tc.index ?? 0;
      const existing = byIndex.get(idx) ?? { id: "", name: "", arguments: "" };
      if (tc.id) existing.id = tc.id;
      if (tc.function?.name) existing.name += tc.function.name;
      if (tc.function?.arguments) existing.arguments += tc.function.arguments;
      byIndex.set(idx, existing);
    }
  }
  const toolCalls = [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, call], i) => ({
      id: call.id || `call-${i + 1}`,
      name: call.name,
      arguments: call.arguments || "{}",
    }));
  return { text, toolCalls, finishReason };
}

export interface FakeSwarmAdapter {
  url: string;
  close(): Promise<void>;
}

/**
 * Start a lightweight in-process JiuwenSwarm adapter loop on 127.0.0.1:0.
 * Set `SCIENCE_AGENT_EXECUTOR=jiuwenswarm`, `SCIENCE_AGENT_ADAPTER_URL=<url>`,
 * `SCIENCE_AGENT_JIUWENSWARM_TOOLS=ours`, `SCIENCE_AGENT_JIUWENSWARM_SKILLS=ours`,
 * `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS=task` to run API runs against it.
 *
 * `approvals: true` makes the loop ask for a tool the run marks
 * `approval: "ask"` through the same `permission.required` question and
 * `/agent/approvals/<id>` answer contract JiuwenSwarm uses, instead of
 * calling the bridge straight away.
 */
export async function startFakeSwarmAdapter(maxTurns = 24, options: { approvals?: boolean } = {}): Promise<FakeSwarmAdapter> {
  const approvalQuestions = new Map<string, (decision: string) => void>();
  const server: Server = createServer((request, response) => {
    void (async () => {
      if (request.url === "/agent/jiuwenswarm-config" || request.url === "/agent/language") {
        request.resume();
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      if (request.url === "/agent/skills" && request.method === "GET") {
        request.resume();
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ skills: [] }));
        return;
      }
      const approvalMatch = request.url?.match(/^\/agent\/approvals\/([^/]+)$/u);
      if (approvalMatch && request.method === "POST") {
        const answer = await readJsonBody(request) as { decision?: unknown };
        const questionId = decodeURIComponent(approvalMatch[1]!);
        const resolveDecision = approvalQuestions.get(questionId);
        approvalQuestions.delete(questionId);
        resolveDecision?.(typeof answer.decision === "string" ? answer.decision : "deny");
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{}");
        return;
      }
      if (request.url !== "/agent/runs" || request.method !== "POST") {
        request.resume();
        response.writeHead(404).end();
        return;
      }
      const body = await readJsonBody(request) as AdapterRunBody;
      const controller = new AbortController();
      response.on("close", () => { if (!response.writableEnded) controller.abort(); });
      response.writeHead(200, { "content-type": "application/x-ndjson" });
      const writeLine = (payload: unknown) => {
        if (!response.destroyed && !response.writableEnded) {
          response.write(`${JSON.stringify(payload)}\n`);
        }
      };

      const systemContent = [body.systemPrompt, body.systemPromptTail].filter(Boolean).join("\n\n");
      const messages: Array<Record<string, unknown>> = [
        ...(systemContent ? [{ role: "system", content: systemContent }] : []),
        { role: "user", content: body.prompt },
      ];
      const allToolsByName = new Map(body.tools.map((tool) => [tool.name, tool]));
      const unlocked = new Set<string>(body.tools.filter((tool) => !tool.deferred).map((tool) => tool.name));
      const toolSpecs = () => [...unlocked].map((name) => {
        const tool = allToolsByName.get(name)!;
        return {
          type: "function",
          function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
        };
      });

      let finalText = "";
      try {
        for (let turn = 1; turn <= maxTurns; turn += 1) {
          controller.signal.throwIfAborted();
          const responseId = `fake-swarm-resp-${turn}`;
          writeLine({ event: { type: "agent.phase", phase: "thinking", turn } });
          writeLine({ event: { type: "assistant.response.started", responseId, turn } });
          const turnResult = await callModelTurn(body.model, messages, toolSpecs(), controller.signal);
          if (turnResult.text) {
            writeLine({ event: { type: "assistant.delta", delta: turnResult.text, responseId } });
          }
          writeLine({ event: { type: "assistant.response.settled", responseId, turn } });

          if (!turnResult.toolCalls.length) {
            finalText = turnResult.text;
            break;
          }

          messages.push({
            role: "assistant",
            content: turnResult.text,
            tool_calls: turnResult.toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: call.arguments },
            })),
          });

          for (const call of turnResult.toolCalls) {
            let parsedArgs: Record<string, unknown> = {};
            try { parsedArgs = JSON.parse(call.arguments || "{}") as Record<string, unknown>; } catch { parsedArgs = {}; }
            writeLine({
              event: {
                type: "tool.started",
                trace: { id: call.id, name: call.name, args: parsedArgs, status: "running" },
              },
            });
            const toolApproval = (allToolsByName.get(call.name) as { approval?: string } | undefined)?.approval;
            if (options.approvals === true && toolApproval === "ask") {
              const questionId = `approval-${randomUUID()}`;
              const decision = await new Promise<string>((resolveDecision) => {
                approvalQuestions.set(questionId, resolveDecision);
                writeLine({
                  event: {
                    type: "permission.required",
                    request: { id: questionId, toolName: call.name, toolCallId: call.id, resource: call.name,
                      summary: `${call.name} ${call.arguments}` },
                  },
                });
              });
              if (decision !== "allow_once" && decision !== "allow") {
                const deniedText = "The user denied this tool call.";
                writeLine({
                  event: { type: "tool.completed", trace: { id: call.id, name: call.name, status: "failed", output: deniedText } },
                });
                messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: deniedText });
                continue;
              }
            }
            const bridgeResp = await fetch(body.bridge.url, {
              method: "POST",
              signal: controller.signal,
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${body.bridge.token}`,
              },
              body: JSON.stringify({ name: call.name, arguments: parsedArgs }),
            });
            const bridgeData = await bridgeResp.json() as { text?: string; isError?: boolean };
            const outputText = typeof bridgeData.text === "string" ? bridgeData.text : JSON.stringify(bridgeData);
            // If tool_search selected a deferred tool, unlock it for subsequent turns.
            if (call.name === "tool_search" && typeof parsedArgs.query === "string") {
              const selectMatch = parsedArgs.query.match(/^select:(.+)$/u);
              if (selectMatch) {
                for (const selected of selectMatch[1]!.split(",").map((item) => item.trim())) {
                  if (allToolsByName.has(selected)) unlocked.add(selected);
                }
              }
            }
            writeLine({
              event: {
                type: "tool.completed",
                trace: {
                  id: call.id,
                  name: call.name,
                  status: bridgeData.isError ? "failed" : "completed",
                  output: outputText,
                },
              },
            });
            messages.push({
              role: "tool",
              tool_call_id: call.id,
              name: call.name,
              content: outputText,
            });
          }
        }
        writeLine({ done: { finalText, status: "completed" } });
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          writeLine({ event: { type: "run.failed", error: message } });
          writeLine({ done: { finalText: "", status: "failed" } });
        }
      } finally {
        if (!response.writableEnded) response.end();
      }
    })().catch(() => { if (!response.writableEnded) response.end(); });
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolveListen();
    });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
