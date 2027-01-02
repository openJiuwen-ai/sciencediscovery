import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { ReviewerAuditTask, ReviewFeedback, ScientificArtifact, ScientificArtifactVersion, SessionRun } from "@sciencediscovery/schema";
import { apiFixture, discoverOwnedModelTool, ownedHttp } from "./http.fixture.js";
import type { ApiServerDependencies, ServerConfig } from "./http/index.js";
import type { SessionStore } from "./store.js";
type ArtifactModel = { url: string; token: string; model: string };

export async function waitFor<T>(read: () => Promise<T>, matches: (value: T) => boolean, timeoutMs = 15000): Promise<T> {
  const deadline = performance.now() + timeoutMs; let last: T | undefined;
  while (performance.now() < deadline) { last = await read(); if (matches(last)) { return last; } await new Promise(done => setTimeout(done, 75)); }
  throw new Error(`Owned system wait timed out: ${JSON.stringify(last)}`);
}

// JiuwenSwarm wraps the user input in a localized JSON envelope. Observations
// after tool discovery belong to the same turn and must not replace its prompt.
function userMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function currentPrompt(body: Record<string, unknown>): string {
  if (!Array.isArray(body.messages)) return "";
  const content = body.messages
    .map(message => (message?.role === "user" ? userMessageText(message.content) : ""))
    .findLast(text => text.length > 0 && !text.startsWith("<runtime_context_data ") && !text.startsWith("<system-reminder>"));
  if (!content) return "";
  const envelope = content.match(/^[^\n{]{0,40}[:：]\s*(\{[\s\S]*\})\s*$/)?.[1];
  if (!envelope) return content;
  try {
    const input = JSON.parse(envelope);
    return typeof input?.content === "string" ? input.content : content;
  } catch { return content; }
}

export async function nativeArtifactFixture(context: { after(fn: () => Promise<unknown>): void }, overrides: Partial<ServerConfig> = {},
  respondToModelRequest?: (body: Record<string, unknown>, response: ServerResponse) => boolean | Promise<boolean>, dependencies?: ApiServerDependencies,
  {
    discoverDeferredTools = false,
    isolateBackgroundWakes = false,
    createSessionStore,
    makeApi = (test, config, deps) => apiFixture(test, config, deps, { createSessionStore }),
  }: {
    discoverDeferredTools?: boolean;
    isolateBackgroundWakes?: boolean;
    createSessionStore?: (root: string, config: ServerConfig) => SessionStore;
    makeApi?: (
      context: Parameters<typeof apiFixture>[0],
      overrides: Partial<ServerConfig>,
      dependencies: ApiServerDependencies | undefined,
      model: ArtifactModel,
      options?: { createSessionStore?: (root: string, config: ServerConfig) => SessionStore },
    ) => ReturnType<typeof apiFixture>;
  } = {}) {
  type PlannedTool = { name: string; arguments: Record<string, unknown>; rawArguments?: string; id?: string; discover?: boolean; prompt?: string };
  const planned: Array<PlannedTool | PlannedTool[]> = [];
  const discoveryAttempts = new WeakSet<object>();
  const modelRequests: Array<Record<string, unknown>> = [];
  const backgroundWakes: Array<Record<string, unknown>> = [];
  const modelAuthorizations: Array<string | undefined> = [];
  const wireReplies = new Map<number, { text: string; finishReason?: string; status?: number }>();
  const pending: Array<() => void> = [];
  const control = { fail: false, hold: false, holdAt: 0, holdAfterFirstDeclaration: false };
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
    const queued = planned[0];
    const batch = Array.isArray(queued) ? queued : queued ? [queued] : [];
    const prompt = isolateBackgroundWakes || batch.some(tool => tool.prompt) ? currentPrompt(body) : "";
    // Unread notices can also be appended to a real user turn. Only a standalone
    // completion should bypass the scripted replies, controls and discovery.
    if (isolateBackgroundWakes && prompt.startsWith("[Execution notifications]\n")
      && prompt.includes('"kind":"background"') && !prompt.includes("[Interruption notice]")
      && !/"kind":"(?:execution|timer)"/.test(prompt)) {
      backgroundWakes.push(body);
      send({ role: "assistant", content: "Background task finished." }, "stop");
      return;
    }
    modelRequests.push(body);
    modelAuthorizations.push(request.headers.authorization);
    if (control.fail) { response.writeHead(401, { "content-type": "application/json" }); response.end('{"error":{"message":"owned credential refusal"}}'); return; }
    const reply = wireReplies.get(modelRequests.length - 1);
    if (reply?.status) {
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: reply.text } }));
      return;
    }
    const matches = batch.every(tool => !tool.prompt || prompt === tool.prompt
      || prompt.startsWith(tool.prompt + "\n\n[Execution notifications]")
      || (prompt.includes(tool.prompt) && !prompt.startsWith("[Execution notifications]\n")));
    let discovery: ReturnType<typeof discoverOwnedModelTool>;
    if (!reply && matches && queued) {
      for (const tool of batch) {
        if (discoverDeferredTools || tool.discover) discovery = discoverOwnedModelTool(body, tool, discoveryAttempts);
        if (discovery) break;
      }
    }
    const next: PlannedTool | PlannedTool[] | undefined = reply || !matches ? undefined : discovery ?? planned.shift();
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
  const agentModel = { url: `${model.url}/v1`, token: "owned-native-token", model: "owned-native" };
  const api = await makeApi(context, overrides, dependencies, agentModel, createSessionStore ? { createSessionStore } : undefined);
  const profile = await api.json("/api/models", { name: "owned native artifact", model: agentModel.model, apiProtocol: "openai-chat-completions", apiVariant: "openai", apiToken: agentModel.token, baseUrl: agentModel.url }, "POST");
  assert.equal(profile.status, 201);
  const created = await api.json("/api/projects", { name: "owned native artifact lifecycle" }, "POST");
  assert.equal(created.status, 201);
  const project = await created.json() as { id: string; firstSession: { id: string } }; const sessionId = project.firstSession.id;
  assert.equal((await api.json(`/api/sessions/${sessionId}/reviewer-specialist/settings`, { level: "quick", automaticReviewEnabled: true })).status, 200);
  const start = async (content: string) => {
    const response = await api.json(`/api/sessions/${sessionId}/runs`, { content }, "POST");
    assert.equal(response.status, 201, await response.clone().text()); return await response.json() as SessionRun;
  };
  const settle = (run: SessionRun, timeoutMs = 15_000) => waitFor(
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
  return { api, project, sessionId, control, planned, wireReplies, modelUrl: `${model.url}/v1`, modelRequests, backgroundWakes, modelAuthorizations, pending, release() { for (const finish of pending.splice(0)) finish(); }, start, settle, upload, declare, publish, tasks, feedback };
}
