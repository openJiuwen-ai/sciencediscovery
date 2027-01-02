// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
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
 * A deterministic model provider for the Idea Tree fault journeys. Only the
 * provider is simulated: the lead tool hand-off, the research engine, the
 * activities it records and the Desktop UI are the real product.
 *
 * One role at a time can be pointed at a provider failure: an authentication
 * refusal, rate limiting, a server error, an empty answer or a malformed one.
 * Design calls can also be held so a restart, pause or end can be observed
 * while a stage is genuinely in flight.
 */
import { createServer, type ServerResponse } from "node:http";

export type ResearchRole =
  | "ideate"
  | "design"
  | "scientificValidity"
  | "evidenceReadiness"
  | "feasibility"
  | "aggregate"
  | "propagate";

export type FaultMode = "http-401" | "http-429" | "http-500" | "empty" | "malformed";

const ASSESSOR_ROLES = new Set<string>(["scientificValidity", "evidenceReadiness", "feasibility"]);

const FAILURE_RESPONSES: Record<"http-401" | "http-429" | "http-500", { status: number; message: string }> = {
  "http-401": { status: 401, message: "invalid api key" },
  "http-429": { status: 429, message: "rate limit exceeded" },
  "http-500": { status: 500, message: "internal provider failure" },
};

export interface FaultRequestRecord {
  role: ResearchRole;
  mode: FaultMode | null;
  payload: Record<string, any>;
}

export interface IdeaResearchFaultModel {
  apiToken: string;
  baseUrl: string;
  model: string;
  requests: FaultRequestRecord[];
  setFault(role: ResearchRole, mode: FaultMode): void;
  clearFault(role?: ResearchRole): void;
  faults(): Partial<Record<ResearchRole, FaultMode>>;
  requestCount(role: ResearchRole): number;
  leadObjectives(): string[];
  notificationCount(): number;
  holdDesign(): void;
  resume(): void;
  stop(): Promise<void>;
}

function researchRole(payload: Record<string, any>): ResearchRole | undefined {
  if (payload.maximumCandidates) return "ideate";
  if (typeof payload.perspective === "string" && ASSESSOR_ROLES.has(payload.perspective)) {
    return payload.perspective as ResearchRole;
  }
  if (Array.isArray(payload.children)) return "propagate";
  if (payload.assessments) return "aggregate";
  if (typeof payload.hypothesis === "string") return "design";
  return undefined;
}

function answerFor(role: ResearchRole, payload: Record<string, any>): object {
  if (role === "ideate") {
    // Propose under a branch the engine actually selected this round. Only the
    // first round selects ROOT; later rounds hand over an existing direction.
    const parentId = payload.selectedParentIds?.[0] ?? "ROOT";
    const parentDepth = (payload.nodes ?? []).find((node: any) => node.id === parentId)?.depth ?? 0;
    const refinements = Math.max(0, payload.maxDepth - parentDepth - 1);
    return {
      candidates: [{
        parentId,
        ...(parentId === "ROOT" ? { direction: `Direction ${payload.round % 2}` } : {}),
        refinements: Array.from({ length: refinements }, (_, index) => `Refinement ${index + 1}`),
        hypothesis: `Candidate ${payload.round}: reduce metal leaching`,
      }],
      reason: "Compare alternatives and improve prior weaknesses",
    };
  }
  if (ASSESSOR_ROLES.has(role)) {
    return { text: `${role}: assess uncertainty`, score: 7 };
  }
  if (role === "propagate") {
    return { text: "Shared insight: improve recovery and verify metal leaching." };
  }
  if (role === "aggregate") {
    return {
      text: "Candidate is promising; test leaching and recycling before experiments.",
      strengths: ["Low-cost Fe/Mn pair on a recyclable support"],
      failureModes: ["Metal leaching near neutral pH"],
      uncertainties: ["Long-run stability is unmeasured"],
      evidenceGaps: ["No recovery rate in the supplied materials"],
      recommendedNextMoves: ["Measure leaching before any scale-up"],
      constraintFlags: ["No cobalt"],
      confidence: 0.6,
    };
  }
  return { text: "Fe/Mn catalyst on recyclable support; supplied evidence only." };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export async function ideaResearchFaultModel(): Promise<IdeaResearchFaultModel> {
  const requests: FaultRequestRecord[] = [];
  const faultMap = new Map<ResearchRole, FaultMode>();
  const pendingHolds: Array<() => void> = [];
  let hold = false;
  const leadObjectives: string[] = [];
  let notificationCount = 0;

  const server = createServer(async (req, res) => {
    // A held stage may be released after the client has gone away (for example
    // when a research is paused, the page reloads, or the API restarts). Writing
    // to that dead socket would raise an unhandled stream error and crash the
    // stub from inside the test's cleanup path.
    let closed = false;
    req.on("error", () => {});
    res.on("error", () => {});
    res.on("close", () => { closed = true; });
    req.on("aborted", () => { closed = true; });
    const writable = () => !closed && !res.destroyed && !res.writableEnded;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const messages: Array<{ role?: string; content?: unknown }> = Array.isArray(body.messages) ? body.messages : [];
      const system = typeof messages[0]?.content === "string" ? messages[0].content : "";
      const reply = (message: object, finishReason = "stop") => {
        if (!writable()) return;
        const usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 };
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "idea-fault-stub", object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "idea-fault-stub", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
          res.end("data: [DONE]\n\n");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message, finish_reason: finishReason }], usage }));
        }
      };

      // Runtime observations and the run contract are appended as data-only user
      // messages after the actual prompt; they must not hide the user request or
      // notification. The contract carries the original user request verbatim
      // when execution envelopes replace the visible turn.
      const textOf = (message: any): string => typeof message?.content === "string"
        ? message.content
        : Array.isArray(message?.content)
          ? message.content.map((part: any) => typeof part?.text === "string" ? part.text : "").join("")
          : "";
      const userTurn = (message: any): string => {
        if (message.role !== "user") return "";
        const text = textOf(message);
        if (text.startsWith("<runtime_context_data ") || text.startsWith("<system-reminder>")) return "";
        const contract = /^<run_contract>[\s\S]*?\nContract:\n([\s\S]*?)\n<\/run_contract>$/.exec(text);
        if (contract) return contract[1]!;
        if (text.startsWith("<run_contract>")) return "";
        return text;
      };
      const userTexts = messages.map(userTurn).filter((value: string) => value.length > 0);
      const contractTexts = messages.map((message: any) => {
        if (message.role !== "user") return "";
        const text = textOf(message);
        return /^<run_contract>[\s\S]*?\nContract:\n([\s\S]*?)\n<\/run_contract>$/.exec(text)?.[1] ?? "";
      }).filter((value: string) => value.length > 0);
      const lastUserText = contractTexts.at(-1) ?? userTexts.at(-1) ?? "";
      // A settled research emits an execution notification that the product
      // delivers as an automatic-wake agent run. That turn reports status; it
      // is not a new objective, so the deterministic model must not discover
      // or call create_idea_research from it (a second research would be an
      // unauthorized run created by the test fixture itself). Wrappers may
      // prefix an envelope to the notification text, so match the marker
      // anywhere in the actual user turn rather than only at position zero.
      if (lastUserText.includes("[Execution notifications]")
        || lastUserText.includes("These are retained status/reminder records")) {
        notificationCount += 1;
        reply({ role: "assistant", content: "Idea Tree research status noted; no new research started." });
        return;
      }
      // The lead discovers the schema before handing off to the research engine.
      const tools: Array<{ function?: { name?: string } }> = Array.isArray(body.tools) ? body.tools : [];
      const hasTool = tools.some((tool) => tool.function?.name === "create_idea_research");
      if (!hasTool && system.includes("create_idea_research")
        && tools.some((tool) => tool.function?.name === "tool_search")) {
        reply({
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "discover-research",
            type: "function",
            function: { name: "tool_search", arguments: JSON.stringify({ query: "select:create_idea_research" }) },
          }],
        }, "tool_calls");
        return;
      }
      if (hasTool) {
        const handedOff = messages.some((message: any) =>
          message.role === "tool" && message.tool_call_id === "create-research");
        const objective = lastUserText.replace(/^\/idea-tree(?:-team)?(?:\s+|$)/u, "").trim();
        const action = !handedOff;
        if (action) leadObjectives.push(objective);
        const message = action
          ? {
            role: "assistant",
            tool_calls: [{
              index: 0,
              id: "create-research",
              type: "function",
              function: {
                name: "create_idea_research",
                arguments: JSON.stringify({
                  objective,
                  materials: "User supplied: near-neutral water, recovery and leaching matter.",
                }),
              },
            }],
          }
          : { role: "assistant", content: "已启动研究思路树，请查看研究思路树卡片。" };
        reply(message, action ? "tool_calls" : "stop");
        return;
      }

      // Session title generation has no structured research payload.
      let payload: Record<string, any>;
      try {
        payload = JSON.parse(String(messages[1]?.content));
      } catch {
        reply({ role: "assistant", content: "Catalyst research" });
        return;
      }
      const role = researchRole(payload);
      if (role === undefined) {
        reply({ role: "assistant", content: "{}" });
        return;
      }
      const mode = faultMap.get(role) ?? null;
      requests.push({ role, mode, payload });
      if (mode !== null && mode in FAILURE_RESPONSES) {
        const failure = FAILURE_RESPONSES[mode as keyof typeof FAILURE_RESPONSES];
        sendJson(res, failure.status, { error: { message: failure.message } });
        return;
      }
      if (role === "design" && hold) {
        await new Promise<void>((resolve) => { pendingHolds.push(resolve); });
      }
      if (!writable()) return;
      if (mode === "empty") {
        reply({ role: "assistant", content: "" });
        return;
      }
      if (mode === "malformed") {
        reply({ role: "assistant", content: "this is not json {{{" });
        return;
      }
      reply({ role: "assistant", content: JSON.stringify(answerFor(role, payload)) });
    } catch (error) {
      if (!writable()) return;
      if (!res.headersSent) sendJson(res, 400, { error: { message: String(error) } });
      else res.end();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    apiToken: "local-stub",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: "idea-research-fault-stub",
    requests,
    setFault(role, mode) { faultMap.set(role, mode); },
    clearFault(role) {
      if (role === undefined) faultMap.clear();
      else faultMap.delete(role);
    },
    faults() {
      return Object.fromEntries(faultMap.entries()) as Partial<Record<ResearchRole, FaultMode>>;
    },
    requestCount(role) {
      return requests.filter((request) => request.role === role).length;
    },
    leadObjectives() { return [...leadObjectives]; },
    notificationCount() { return notificationCount; },
    holdDesign() { hold = true; },
    resume() {
      hold = false;
      pendingHolds.splice(0).forEach((release) => release());
    },
    async stop() {
      hold = false;
      pendingHolds.splice(0).forEach((release) => release());
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
