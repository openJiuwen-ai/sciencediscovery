import { createServer } from "node:http";

/** The task a real lead passes to create_idea_research, without the runtime
 * contract envelope or the Idea Tree command token. */
function researchObjective(content: string): string {
  const contract = content.match(/<run_contract>([\s\S]*?)<\/run_contract>/)?.[1];
  let task = content.trim();
  if (contract !== undefined) {
    const marker = contract.indexOf("Contract:");
    task = (marker >= 0 ? contract.slice(marker + "Contract:".length) : contract).trim();
  }
  task = task.replace(/^\/(?:idea-tree-team|idea-tree)\b\s*/, "").trim();
  return task || content.trim();
}

/** Only the provider is simulated. The API, Python engine and persistence are real. */
export async function ideaResearchModel() {
  const requests: Array<{ system: string; payload: any }> = [];
  let hold = true;
  let holdAssessments = false;
  const assessmentReleases: Array<() => void> = [];
  let release: (() => void) | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const system = body.messages[0].content as string;
    const reply = (message: object, finishReason = "stop") => {
      const usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 };
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ id: "idea-stub", object: "chat.completion.chunk", choices: [{ index: 0, delta: message, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "idea-stub", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage })}\n\n`);
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message, finish_reason: finishReason }], usage }));
      }
    };
    const rawMessages: any[] = body.messages ?? [];
    // Runtime metadata and observations are data-only user messages. A
    // background-task completion arrives as a JSON execution notification;
    // it must not be mistaken for a new research request.
    const userTexts = rawMessages
      .map((message: any, index: number) => ({ message, index }))
      .filter(({ message }) => message.role === "user")
      .map(({ message, index }) => ({
        content: typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""),
        index,
      }))
      .filter(({ content }) => !content.startsWith("【本次执行】")
        && !content.startsWith("<runtime_context_data ")
        && !content.startsWith("<system-reminder>"));
    const lastUser = userTexts[userTexts.length - 1];
    const notification = (() => {
      const content = lastUser?.content ?? "";
      if (content.startsWith("[Execution notifications]")) return true;
      try {
        const parsed = JSON.parse(content);
        return typeof parsed?.current_request === "string"
          && parsed.current_request.includes("[Execution notifications]");
      } catch { return false; }
    })();
    if (notification) {
      reply({ role: "assistant", content: "研究思路树已完成，请查看研究思路树卡片。" });
      return;
    }
    // The lead discovers the schema before handing off to the research engine.
    const hasTool = body.tools?.some((t: any) => t.function?.name === 'create_idea_research');
    if (!hasTool && system.includes('create_idea_research')
      && body.tools?.some((t: any) => t.function?.name === 'tool_search')) {
      reply({ role: 'assistant', tool_calls: [{ index: 0, id: 'discover-research', type: 'function',
        function: { name: 'tool_search', arguments: JSON.stringify({ query: 'select:create_idea_research' }) } }] }, 'tool_calls');
      return;
    }
    // Streaming is a transport choice for both the lead and research roles.
    // Research calls carry a JSON payload and no lead tool schema.
    if (hasTool) {
      const latestUserIndex = lastUser?.index ?? rawMessages.length;
      const handedOff = rawMessages.slice(latestUserIndex + 1).some((m: any) => m.role === 'tool' && m.tool_call_id === 'create-research');
      const objective = researchObjective(lastUser?.content ?? "");
      const action = !handedOff;
      const message = action ? {role: 'assistant', tool_calls: [{index: 0, id: 'create-research', type: 'function', function: {name: 'create_idea_research', arguments: JSON.stringify({objective, materials: 'User supplied: near-neutral water, recovery and leaching matter. Retrieval explicitly skipped for this demo.'})}}]} : {role: 'assistant', content: '已启动研究思路树，请查看研究思路树卡片。'};
      reply(message, action ? "tool_calls" : "stop");
      return;
    }
    // Session title generation has no structured research payload.
    let payload: any;
    try { payload = JSON.parse(body.messages[1].content); }
    catch { reply({ role: "assistant", content: "Catalyst research" }); return; }
    requests.push({ system, payload });
    if (hold && payload.hypothesis && !payload.candidate && !payload.children) {
      await new Promise<void>(resolve => { release = resolve; });
    }
    if (holdAssessments && payload.perspective) {
      await new Promise<void>(resolve => assessmentReleases.push(resolve));
    }
    let answer: object;
    if (payload.maximumCandidates) {
      // Propose under a branch the engine actually selected this round. Only
      // the first round selects ROOT; later rounds hand over existing
      // directions, and a proposal that ignores `selectedParentIds` is
      // rejected with "Proposed parent was not selected for expansion".
      const parentId = payload.selectedParentIds?.[0] ?? "ROOT";
      const parentDepth = (payload.nodes ?? []).find((node: any) => node.id === parentId)?.depth ?? 0;
      // Naming the parent explicitly means the engine attaches the path to it
      // and the `direction` label costs no level of its own (it is still
      // required for a ROOT proposal). Size the refinements from the parent's
      // depth so the candidate leaf always lands exactly on maxDepth.
      const refinements = Math.max(0, payload.maxDepth - parentDepth - 1);
      answer = { candidates: [{ parentId, direction: `Direction ${payload.round % 2}`, refinements: Array.from({length: refinements}, (_, i) => `Refinement ${i + 1}`), hypothesis: `Candidate ${payload.round}: reduce metal leaching` }], reason: "Compare alternatives and improve prior weaknesses" };
    } else if (payload.perspective) {
      answer = { text: `${payload.perspective}: assess uncertainty`, score: 7 };
    } else if (payload.children) {
      answer = { text: "Shared insight: improve recovery and verify metal leaching." };
    } else if (payload.assessments) {
      // The aggregate role is validated structurally, not just as prose: six
      // arrays of non-empty strings plus a confidence in [0, 1]. A bare `text`
      // is rejected twice and interrupts the run with
      // "strengths must be an array of non-empty strings".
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
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    apiToken: "local-stub", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "idea-research-stub", requests,
    holdAssessments() { holdAssessments = true; },
    releaseAssessments() { holdAssessments = false; assessmentReleases.splice(0).forEach(release => release()); },
    holdDesign() { hold = true; release = undefined; },
    resume() { hold = false; release?.(); },
    async stop() { holdAssessments = false; assessmentReleases.splice(0).forEach(release => release()); hold = false; release?.(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}
