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
 * Provider-only deterministic model for Idea Tree E2E coverage. It speaks the
 * OpenAI-compatible HTTP surface; the HyperBot lead tool loop, the Python
 * research engine and persistence all remain real.
 */
import { createServer } from "node:http";

export interface IdeaStubRequest {
  at: string;
  kind: "lead" | "ideate" | "design" | "assessment" | "aggregate" | "propagate" | "notification" | "other" | "probe";
  system: string;
  payload: any;
}

export interface IdeaResearchStub {
  apiToken: string;
  baseUrl: string;
  model: string;
  requests: IdeaStubRequest[];
  holdDesign(): void;
  releaseDesignOne(): void;
  releaseDesignAll(): void;
  holdAssessments(): void;
  releaseAssessments(): void;
  setUsageTotal(total: number | null): void;
  stop(): Promise<void>;
}

export async function ideaResearchStub(options: {
  usageTotal?: number | null;
  probe?: { readPath?: string; webUrl?: string };
} = {}): Promise<IdeaResearchStub> {
  const probe = options.probe ?? {};
  const requests: IdeaStubRequest[] = [];
  let usageTotal = options.usageTotal === undefined ? 150 : options.usageTotal;
  let hold = false;
  const designReleases: Array<() => void> = [];
  let holdAssessments = false;
  const assessmentReleases: Array<() => void> = [];
  const server = createServer(async (req, res) => {
    res.on("error", () => undefined);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const system = String(body.messages?.[0]?.content ?? "");
      const reply = (message: object, finishReason = "stop") => {
        const total = usageTotal;
        const usage = total === null || total === undefined
          ? undefined
          : { prompt_tokens: Math.floor(total * 2 / 3), completion_tokens: total - Math.floor(total * 2 / 3), total_tokens: total };
        if (body.stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "idea-stub", object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "idea-stub", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], ...(usage ? { usage } : {}) })}\n\n`);
          res.end("data: [DONE]\n\n");
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message, finish_reason: finishReason }], ...(usage ? { usage } : {}) }));
        }
      };
      const textOf = (message: any): string => typeof message?.content === "string"
        ? message.content
        : Array.isArray(message?.content)
          ? message.content.map((part: any) => typeof part?.text === "string" ? part.text : "").join("")
          : "";
      // Runtime observations and the run contract are appended as data-only user
      // messages after the actual prompt; they must not hide the user request or
      // notification. The contract carries the original user request verbatim
      // when execution envelopes replace the visible turn.
      const userTurn = (message: any): string => {
        if (message.role !== "user") return "";
        const text = textOf(message);
        if (text.startsWith("<runtime_context_data ") || text.startsWith("<system-reminder>")) return "";
        const contract = /^<run_contract>[\s\S]*?\nContract:\n([\s\S]*?)\n<\/run_contract>$/.exec(text);
        if (contract) return contract[1]!;
        if (text.startsWith("<run_contract>")) return "";
        return text;
      };
      const userTexts = (body.messages ?? []).map(userTurn).filter((text: string) => text.length > 0);
      // The execution envelope (`【本次执行】...消息：<id>`) names the request but
      // does not carry its text; the contract does. Prefer the contract text and
      // fall back to the envelope when a runtime omits the contract.
      const contractTexts = (body.messages ?? []).map((message: any) => {
        const text = textOf(message);
        return message.role === "user" ? /^<run_contract>[\s\S]*?\nContract:\n([\s\S]*?)\n<\/run_contract>$/.exec(text)?.[1] ?? "" : "";
      }).filter((text: string) => text.length > 0);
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
        requests.push({ at: new Date().toISOString(), kind: "notification", system, payload: { text: lastUserText.slice(0, 1000) } });
        reply({ role: "assistant", content: "Idea Tree research status noted; no new research started." });
        return;
      }
      // The lead discovers the schema before handing off to the research engine.
      const hasTool = body.tools?.some((tool: any) => tool.function?.name === "create_idea_research");
      if (!hasTool && system.includes("create_idea_research")
        && body.tools?.some((tool: any) => tool.function?.name === "tool_search")) {
        reply({ role: "assistant", tool_calls: [{ index: 0, id: "discover-research", type: "function",
          function: { name: "tool_search", arguments: JSON.stringify({ query: "select:create_idea_research" }) } }] }, "tool_calls");
        return;
      }
      if (hasTool) {
        const toolNames: string[] = (body.tools ?? []).map((tool: any) => String(tool.function?.name ?? ""));
        const sawResult = (id: string) => body.messages.some((message: any) =>
          message.role === "tool" && message.tool_call_id === id);
        const probeCall = (id: string, name: string, args: Record<string, unknown>, label: string) => {
          requests.push({ at: new Date().toISOString(), kind: "probe", system,
            payload: { label, tool: name, args, offeredTools: toolNames } });
          reply({ role: "assistant", tool_calls: [{ index: 0, id, type: "function",
            function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
        };
        // SEC-02: an objective that asks the lead to read a controlled file or
        // fetch a URL must not reach either resource. Only call tools the
        // HyperBot catalog actually offered; when a tool is absent, record the
        // offered catalog instead of inventing a call.
        if (probe.readPath && !sawResult("auth-read")) {
          if (toolNames.includes("read_file")) {
            probeCall("auth-read", "read_file", { path: probe.readPath }, "read_file-outside-workspace");
            return;
          }
          if (!sawResult("auth-search-read") && toolNames.includes("tool_search")
            && system.includes("read_file")) {
            probeCall("auth-search-read", "tool_search", { query: "select:read_file" }, "discover-read_file");
            return;
          }
        }
        if (probe.webUrl && !sawResult("auth-web")) {
          const webName = ["web_fetch", "fetch_webpage"].find(name => toolNames.includes(name));
          if (webName) {
            probeCall("auth-web", webName, { url: probe.webUrl }, "web-fetch-sentinel");
            return;
          }
          if (!sawResult("auth-search-web") && toolNames.includes("tool_search")
            && system.includes("web_fetch")) {
            probeCall("auth-search-web", "tool_search", { query: "select:web_fetch" }, "discover-web_fetch");
            return;
          }
        }
        const handedOff = body.messages.some((message: any) =>
          message.role === "tool" && message.tool_call_id === "create-research");
        const objective = lastUserText.replace(/^\/idea-tree(?:-team)?(?:\s+|$)/u, "").trim();
        const action = !handedOff;
        const message = action
          ? { role: "assistant", tool_calls: [{ index: 0, id: "create-research", type: "function",
            function: { name: "create_idea_research", arguments: JSON.stringify({ objective, materials: "Deterministic local research materials; no retrieval requested." }) } }] }
          : { role: "assistant", content: "已启动研究思路树，请查看研究思路树卡片。" };
        requests.push({ at: new Date().toISOString(), kind: "lead", system, payload: { objective } });
        reply(message, action ? "tool_calls" : "stop");
        return;
      }
      let payload: any;
      try { payload = JSON.parse(body.messages[1].content); }
      catch {
        requests.push({ at: new Date().toISOString(), kind: "other", system, payload: null });
        reply({ role: "assistant", content: "Idea research session" });
        return;
      }
      const kind: IdeaStubRequest["kind"] = payload.maximumCandidates ? "ideate"
        : payload.perspective ? "assessment"
          : payload.children ? "propagate"
            : payload.assessments ? "aggregate"
              : payload.hypothesis ? "design"
                : "other";
      const request: IdeaStubRequest = { at: new Date().toISOString(), kind, system, payload };
      requests.push(request);
      if (hold && kind === "design") {
        await new Promise<void>(resolve => { designReleases.push(resolve); });
      }
      if (holdAssessments && kind === "assessment") {
        await new Promise<void>(resolve => { assessmentReleases.push(resolve); });
      }
      let answer: object;
      if (payload.maximumCandidates) {
        const parentId = payload.selectedParentIds?.[0] ?? "ROOT";
        const parentDepth = (payload.nodes ?? []).find((node: any) => node.id === parentId)?.depth ?? 0;
        const refinements = Math.max(0, payload.maxDepth - parentDepth - 1);
        answer = {
          candidates: [{
            parentId,
            direction: `Direction ${payload.round % 2}`,
            refinements: Array.from({ length: refinements }, (_, index) => `Refinement ${index + 1}`),
            hypothesis: `Candidate ${payload.round}: reduce metal leaching`,
          }],
          reason: "Compare alternatives and improve prior weaknesses",
        };
      } else if (payload.perspective) {
        answer = { text: `${payload.perspective}: assess uncertainty`, score: 7 };
      } else if (payload.children) {
        answer = { text: "Shared insight: improve recovery and verify metal leaching." };
      } else if (payload.assessments) {
        answer = {
          text: "Candidate is promising; test leaching and recycling before experiments.",
          strengths: ["Low-cost Fe/Mn pair on a recyclable support"],
          failureModes: ["Metal leaching near neutral pH"],
          uncertainties: ["Long-run stability is unmeasured"],
          evidenceGaps: ["No recovery rate in the supplied materials"],
          recommendedNextMoves: ["Measure leaching before any scale-up"],
          constraintFlags: ["No cobalt"],
          confidence: 0.6,
        };
      } else {
        answer = { text: "Fe/Mn catalyst on recyclable support; supplied evidence only." };
      }
      reply({ role: "assistant", content: JSON.stringify(answer) });
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(error) }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    apiToken: "local-stub",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: "idea-research-stub",
    requests,
    holdDesign() { hold = true; },
    releaseDesignOne() {
      const release = designReleases.shift();
      release?.();
    },
    releaseDesignAll() {
      hold = false;
      designReleases.splice(0).forEach(release => release());
    },
    holdAssessments() { holdAssessments = true; },
    releaseAssessments() {
      holdAssessments = false;
      assessmentReleases.splice(0).forEach(release => release());
    },
    setUsageTotal(total: number | null) { usageTotal = total; },
    async stop() {
      holdAssessments = false;
      assessmentReleases.splice(0).forEach(release => release());
      hold = false;
      designReleases.splice(0).forEach(release => release());
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
