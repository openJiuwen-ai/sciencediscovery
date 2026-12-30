import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { ReviewerAuditTask, ReviewFeedback, ScientificArtifact, ScientificArtifactVersion, SessionRun } from "@sciencediscovery/schema";
import { apiFixture, discoverOwnedModelTool, ownedHttp } from "./http.fixture.js";
import type { ApiServerDependencies, ServerConfig } from "./http/index.js";
import type { SessionStore } from "./store.js";


export async function waitFor<T>(read: () => Promise<T>, matches: (value: T) => boolean, timeoutMs = 15000): Promise<T> {
  const deadline = performance.now() + timeoutMs; let last: T | undefined;
  while (performance.now() < deadline) { last = await read(); if (matches(last)) { return last; } await new Promise(done => setTimeout(done, 75)); }
  throw new Error(`Owned system wait timed out: ${JSON.stringify(last)}`);
}

// JiuwenSwarm wraps the user input in a localized JSON envelope. Observations
// after tool discovery belong to the same turn and must not replace its prompt.
function currentPrompt(body: Record<string, unknown>): string {
  if (!Array.isArray(body.messages)) return "";
  const content = body.messages.findLast(message => message?.role === "user" && typeof message.content === "string"
    && !message.content.startsWith("<runtime_context_data ") && !message.content.startsWith("<system-reminder>"))?.content;
  if (typeof content !== "string") return "";
  const envelope = content.match(/^[^\n{]{0,40}[:：]\s*(\{[\s\S]*\})\s*$/)?.[1];
  if (!envelope) return content;
  try {
    const input = JSON.parse(envelope);
    return typeof input?.content === "string" ? input.content : content;
  } catch { return content; }
}

export async function nativeArtifactFixture(context: { after(fn: () => Promise<unknown>): void }, overrides: Partial<ServerConfig> = {},
  respondToModelRequest?: (body: Record<string, unknown>, response: ServerResponse) => boolean | Promise<boolean>, dependencies?: ApiServerDependencies,
  { discoverDeferredTools = false, isolateBackgroundWakes = false,
    createSessionStore }: {
    discoverDeferredTools?: boolean;
    isolateBackgroundWakes?: boolean;
    createSessionStore?: (root: string, config: ServerConfig) => SessionStore;
  } = {}) {
  type PlannedTool = {
    name: string; arguments: Record<string, unknown>; rawArguments?: string; id?: string; discover?: boolean;
    prompt?: string;
    // Identifies the session that owns a concurrent planned turn so the mock can
    // route plans, discovery attempts and model receipts without sharing a FIFO.
    session?: string;
  };
  const planned: Array<PlannedTool | PlannedTool[]> = [];
  const discoveryAttemptsByScope = new Map<string, WeakSet<object>>();
  const modelRequests: Array<Record<string, unknown>> = [];
  const modelRequestsBySession = new Map<string, Array<Record<string, unknown>>>();
  const backgroundWakes: Array<Record<string, unknown>> = [];
  const modelAuthorizations: Array<string | undefined> = [];
  const wireReplies = new Map<number, { text: string; finishReason?: string; status?: number }>();
  const pending: Array<() => void> = [];
  const control = { fail: false, hold: false, holdAt: 0, holdAfterFirstDeclaration: false };
  const sessionByPrompt = new Map<string, string>();
  const toolsOf = (entry: PlannedTool | PlannedTool[] | undefined) => Array.isArray(entry) ? entry : entry ? [entry] : [];
  const promptMatches = (tools: PlannedTool[], prompt: string) => tools.every(tool => !tool.prompt || prompt === tool.prompt
    || prompt.startsWith(tool.prompt + "\n\n[Execution notifications]"));
  const sessionFor = (prompt: string) => {
    const direct = sessionByPrompt.get(prompt);
    if (direct) return direct;
    for (const [known, session] of sessionByPrompt) {
      if (prompt.startsWith(`${known}\n\n[Execution notifications]`)) return session;
    }
    return undefined;
  };
  const discoveryAttemptsFor = (key: string) => {
    let attempts = discoveryAttemptsByScope.get(key);
    if (!attempts) { attempts = new WeakSet<object>(); discoveryAttemptsByScope.set(key, attempts); }
    return attempts;
  };
  let declarationsSent = 0;
  const model = await ownedHttp(async (request, response) => {
    request.setEncoding("utf8");
    let input = ""; for await (const chunk of request) input += chunk;
    const body = JSON.parse(input) as Record<string, unknown>;
    if (respondToModelRequest && await respondToModelRequest(body, response)) return;
    if (body.stream === false) {
      response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"title":"Owned lifecycle"}' }, finish_reason: "stop" }] })); return;
    }
    const send = (delta: object, finishReason: string) => {
      if (response.destroyed || response.writableEnded) return;
      response.setHeader("content-type", "text/event-stream");
      response.end(`data: ${JSON.stringify({ id: "owned-native", object: "chat.completion.chunk", model: "owned-native", choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`);
    };
    const prompt = currentPrompt(body);
    // Unread notices can also be appended to a real user turn. Only a standalone
    // completion should bypass the scripted replies, controls and discovery.
    if (isolateBackgroundWakes && prompt.startsWith("[Execution notifications]\n")
      && prompt.includes('"kind":"background"') && !prompt.includes("[Interruption notice]")
      && !/"kind":"(?:execution|timer)"/.test(prompt)) {
      backgroundWakes.push(body);
      send({ role: "assistant", content: "Background task finished." }, "stop");
      return;
    }
    // Pick the earliest planned turn that belongs to this prompt/session instead
    // of always taking the global head; unscoped legacy turns match every prompt.
    // An unmatched prompt has no queued batch and must not borrow another
    // session's plan/session just because that plan is still pending.
    const matchingIndex = planned.findIndex(entry => promptMatches(toolsOf(entry), prompt));
    const queuedIndex = matchingIndex >= 0 ? matchingIndex : -1;
    const queued = queuedIndex >= 0 ? planned[queuedIndex] : undefined;
    const batch = toolsOf(queued);
    const declaredSession = batch.find(tool => tool.session)?.session;
    const planPrompt = batch.find(tool => tool.prompt)?.prompt;
    if (declaredSession) sessionByPrompt.set(planPrompt ?? prompt, declaredSession);
    const session = declaredSession ?? sessionFor(prompt);
    if (declaredSession && prompt !== (planPrompt ?? prompt)) sessionByPrompt.set(prompt, declaredSession);
    modelRequests.push(body);
    modelAuthorizations.push(request.headers.authorization);
    if (session) {
      let scoped = modelRequestsBySession.get(session);
      if (!scoped) { scoped = []; modelRequestsBySession.set(session, scoped); }
      scoped.push(body);
    }
    if (control.fail) { response.writeHead(401, { "content-type": "application/json" }); response.end('{"error":{"message":"owned credential refusal"}}'); return; }
    const reply = wireReplies.get(modelRequests.length - 1);
    if (reply?.status) {
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: reply.text } }));
      return;
    }
    const matches = promptMatches(batch, prompt);
    let discovery: ReturnType<typeof discoverOwnedModelTool>;
    if (!reply && matches && queued) {
      const scope = session ? `session:${session}:${planPrompt ?? ""}` : planPrompt ? `prompt:${planPrompt}` : "default";
      const discoveryAttempts = discoveryAttemptsFor(scope);
      for (const tool of batch) {
        if (discoverDeferredTools || tool.discover) discovery = discoverOwnedModelTool(body, tool, discoveryAttempts);
        if (discovery) break;
      }
    }
    const next: PlannedTool | PlannedTool[] | undefined = reply || !matches ? undefined
      : discovery ?? (queuedIndex >= 0 ? planned.splice(queuedIndex, 1)[0] : undefined);
    const tools = Array.isArray(next) ? next : next ? [next] : [];
    const delta = tools.length
      ? { role: "assistant", tool_calls: tools.map((tool, index) => ({
          index, id: tool.id ?? randomUUID(), type: "function",
          function: { name: tool.name, arguments: tool.rawArguments ?? JSON.stringify(tool.arguments) },
        })) }
      : { role: "assistant", content: reply?.text ?? "The owned task is complete." };
    const sendsDeclaration = tools.some(tool => tool.name === "declare_artifact");
    const finish = () => {
      if (sendsDeclaration) declarationsSent += 1;
      send(delta, reply?.finishReason ?? (tools.length ? "tool_calls" : "stop"));
    };
    const shouldHold = control.hold
      || (control.holdAt > 0 && modelRequests.length >= control.holdAt)
      || (control.holdAfterFirstDeclaration && declarationsSent > 0 && sendsDeclaration);
    if (shouldHold) pending.push(finish); else finish();
  }); context.after(model.close);
  const api = await apiFixture(context, overrides, dependencies, { createSessionStore });
  const profile = await api.json("/api/models", { name: "owned native artifact", model: "owned-native", apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: "owned-native-token", baseUrl: `${model.url}/v1` }, "POST");
  assert.equal(profile.status, 201);
  const created = await api.json("/api/projects", { name: "owned native artifact lifecycle" }, "POST");
  assert.equal(created.status, 201);
  const project = await created.json() as { id: string; firstSession: { id: string } }; const sessionId = project.firstSession.id;
  assert.equal((await api.json(`/api/sessions/${sessionId}/reviewer-specialist/settings`, { level: "quick", automaticReviewEnabled: true })).status, 200);
  const start = async (content: string) => {
    const response = await api.json(`/api/sessions/${sessionId}/runs`, { content }, "POST");
    assert.equal(response.status, 201, await response.clone().text()); return await response.json() as SessionRun;
  };
  // Allow cold JiuwenSwarm workers under parallel CI load more than 15s to finish the first turn.
  const settle = (run: SessionRun, timeoutMs = 45_000) => waitFor(
    async () => await (await api.request(`/api/sessions/${sessionId}/runs/${run.id}`)).json() as SessionRun,
    value => !["queued", "running"].includes(value.status), timeoutMs,
  );
  const upload = async (name: string, content: string) => {
    const form = new FormData(); form.append("files", new Blob([content], { type: "text/markdown" }), name);
    const response = await api.request(`/api/sessions/${sessionId}/workspace/upload?conflict=rename`, { method: "POST", body: form });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json() as { uploaded: Array<{ path: string }> }).uploaded[0]!.path;
  };
  const declare = async (sourcePath: string, name: string, forceNewVersion = false) => {
    planned.push({ name: "declare_artifact", arguments: { path: sourcePath, name, ...(forceNewVersion ? { force_new_version: true } : {}) }, discover: true });
    const run = await start(`Publish the prepared owned file as ${name}.`);
    assert.equal((await settle(run)).status, "completed"); assert.equal(planned.length, 0);
    const artifacts = await (await api.request(`/api/sessions/${sessionId}/artifacts`)).json() as ScientificArtifact[];
    const artifact = artifacts.find(row => row.logicalName === name); assert.ok(artifact, JSON.stringify(artifacts));
    const versions = await (await api.request(`/api/sessions/${sessionId}/artifacts/${artifact.id}/versions`)).json() as ScientificArtifactVersion[];
    return { run, artifact, version: versions.at(-1)! };
  };
  const publish = async (name: string, content = "# Owned report\nA preliminary observation for follow-up.\n") => declare(await upload(`input-${randomUUID()}.md`, content), name, true);
  const tasks = async () => await (await api.request(`/api/sessions/${sessionId}/reviewer-audit-tasks`)).json() as ReviewerAuditTask[];
  const feedback = async () => await (await api.request(`/api/sessions/${sessionId}/review-feedback`)).json() as ReviewFeedback[];
  const modelRequestsFor = (session: string) => modelRequestsBySession.get(session) ?? [];
  return { api, project, sessionId, control, planned, wireReplies, modelUrl: `${model.url}/v1`, modelRequests, modelRequestsFor, backgroundWakes, modelAuthorizations, pending, release() { for (const finish of pending.splice(0)) finish(); }, start, settle, upload, declare, publish, tasks, feedback };
}
