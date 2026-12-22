// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createResearchPackage } from "@sciencediscovery/research-package";
import type { ChatMessage, Project, Session, SessionDetail } from "@sciencediscovery/schema";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { apiFixture } from "./http.fixture.js";
import { agentArtifactFixture } from "../../../test/helpers/agent-artifact-fixture.js";

const { test } = createTest(import.meta.url, { runtimeCaseTags: true,
  tags: ["category:st", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64", "model:mock"],
});

const time = "2026-06-04T12:34:56.000Z";
const title = 'Étude des cellules "A" & B';
const prompts = ["Question sur les cellules", "条件：静置培养", "Follow-up on temperature"];
const replies = ["First reading", "Deuxième lecture", "0 < concentration & concentration > background"];

type Api = Awaited<ReturnType<typeof apiFixture>>;
type TranscriptRow = Pick<ChatMessage, "id" | "role" | "content" | "createdAt" | "kind">;

async function body<T>(response: Response, status = 200): Promise<T> {
  assert.equal(response.status, status, await response.clone().text());
  return await response.json() as T;
}

function transcript(): TranscriptRow[] {
  return [
    { id: "q1", role: "user", content: prompts[0]!, createdAt: time },
    { id: "a1", role: "assistant", content: replies[0]!, createdAt: time, kind: "message" },
    { id: "a1b", role: "assistant", content: "A second comment on the first reading", createdAt: time },
    { id: "q2", role: "user", content: prompts[1]!, createdAt: time },
    { id: "a2", role: "assistant", content: replies[1]!, createdAt: time },
    { id: "q3", role: "user", content: prompts[2]!, createdAt: time },
    { id: "a3", role: "assistant", content: replies[2]!, createdAt: time },
  ];
}

async function project(api: Api, name: string) {
  return body<Project & { firstSession: Session }>(await api.json("/api/projects", { name }, "POST"), 201);
}

async function restore(api: Api, rows = transcript(), sessionTitle = title) {
  const owner = await project(api, sessionTitle);
  const sourceId = "conversation-before-export";
  const payload = createResearchPackage({
    source: { projectId: "source-project", sessionIds: [sourceId], title: sessionTitle },
    records: { sessions: [{ session: { id: sourceId, title: sessionTitle }, messages: rows, workspace: [] }], artifacts: [] },
    objects: [],
  });
  const id = owner.firstSession.id;
  const receipt = await api.request(`/api/projects/${owner.id}/research-package/import?sessionId=${id}`, {
    method: "POST", body: Buffer.from(payload.bytes),
  });
  await body(receipt, 201);
  return body<SessionDetail>(await api.request(`/api/sessions/${id}`));
}

function output(api: Api, id: string, format = "markdown", ids?: string[], init?: RequestInit) {
  const query = new URLSearchParams({ format });
  if (ids) {
    query.set("scope", "custom");
    for (const selected of ids) query.append("messageId", selected);
  }
  return api.request(`/api/sessions/${encodeURIComponent(id)}/conversation-export?${query}`, init);
}

function select(session: SessionDetail, text: string): string {
  const row = session.messages.find(message => message.content === text);
  assert.ok(row, text);
  return row.id;
}

function markdownFor(session: SessionDetail, contents: string[]): string {
  const sections = session.messages
    .filter(message => contents.includes(message.content))
    .map(message => `## ${message.role === "assistant" ? "Assistant" : "User"}\n\n_${message.createdAt}_\n\n${message.content}`);
  return `# ${session.title}\n\n${sections.join("\n\n---\n\n")}\n`;
}

test("the complete Markdown download preserves UTF-8, timestamps, sections and a safely encoded filename", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const response = await output(api, session.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(response.headers.get("content-disposition"), `attachment; filename="${encodeURIComponent(title)}.md"`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), markdownFor(session, transcript().map(row => row.content)));
});

test("custom export includes every assistant message in the selected prompt up to the next prompt", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const response = await output(api, session.id, "markdown", [select(session, prompts[0]!)]);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), markdownFor(session, [prompts[0]!, replies[0]!, "A second comment on the first reading"]));
});

test("nonadjacent prompts supplied in reverse order are exported in persisted conversation order", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const response = await output(api, session.id, "markdown", [select(session, prompts[2]!), select(session, prompts[0]!)]);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), markdownFor(session, [
    prompts[0]!, replies[0]!, "A second comment on the first reading", prompts[2]!, replies[2]!,
  ]));
});

test("repeated prompt selections yield one section and one associated reply", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const id = select(session, prompts[1]!);
  const response = await output(api, session.id, "markdown", [id, id, id]);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), markdownFor(session, [prompts[1]!, replies[1]!]));
});

test("an unanswered final prompt can be downloaded as a standalone conversation section", async t => {
  const api = await apiFixture(t);
  const session = await restore(api, transcript().slice(0, -1));
  const response = await output(api, session.id, "markdown", [select(session, prompts[2]!)]);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), markdownFor(session, [prompts[2]!]));
});

test("a custom request with no selections reports how to correct the request", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const result = await body<{ error: string }>(await output(api, session.id, "markdown", []), 400);
  assert.match(result.error, /select at least one prompt/i);
  assert.equal((await output(api, session.id)).status, 200);
});

test("a custom request containing only a reply ID cannot export an unrelated conversation fragment", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const result = await body<{ error: string }>(await output(api, session.id, "markdown", [select(session, replies[1]!)]), 400);
  assert.match(result.error, /no selected prompt exists/i);
  assert.ok(!result.error.includes(replies[1]!));
});

test("a prompt ID from a different persisted session cannot select any content from the target session", async t => {
  const api = await apiFixture(t);
  const target = await restore(api);
  const other = await restore(api, [{ id: "other", role: "user", content: "Independent sample notes", createdAt: time }], "Independent research project");
  const result = await body<{ error: string }>(await output(api, target.id, "markdown", [select(other, "Independent sample notes")]), 400);
  assert.match(result.error, /no selected prompt exists/i);
  assert.ok(!result.error.includes("Independent sample notes"));
});

test("an unsupported output format returns a client error and does not claim a downloadable attachment", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const response = await output(api, session.id, "docx");
  assert.equal(response.headers.get("content-disposition"), null);
  assert.match((await body<{ error: string }>(response, 400)).error, /unsupported conversation export format/i);
});

test("a PDF print response preserves selected Unicode and transfers mathematical operators as literal text", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const response = await output(api, session.id, "pdf", [select(session, prompts[2]!)]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const html = await response.text();
  assert.ok(html.includes("Étude des cellules &quot;A&quot; &amp; B"));
  assert.ok(html.includes("0 &lt; concentration &amp; concentration &gt; background"));
  assert.ok(html.includes(prompts[2]!));
  assert.ok(!html.includes(prompts[0]!));
});

test("concurrent Markdown and print downloads keep their selections independent and leave the transcript intact", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const [markdown, html] = await Promise.all([
    output(api, session.id, "markdown", [select(session, prompts[1]!)]),
    output(api, session.id, "pdf", [select(session, prompts[0]!)]),
  ]);
  assert.deepEqual([markdown.status, html.status], [200, 200]);
  assert.equal(await markdown.text(), markdownFor(session, [prompts[1]!, replies[1]!]));
  const page = await html.text();
  assert.ok(page.includes(prompts[0]!));
  assert.ok(!page.includes(prompts[1]!));
  assert.deepEqual((await body<SessionDetail>(await api.request(`/api/sessions/${session.id}`))).messages, session.messages);
});

test("archived conversations retain the same downloadable transcript across API restart", async t => {
  const api = await apiFixture(t);
  const session = await restore(api);
  const before = await output(api, session.id);
  assert.equal(before.status, 200);
  const expected = await before.text();
  await body(await api.request(`/api/sessions/${session.id}/archive`, { method: "POST" }));
  await api.stop();
  await api.start();
  const after = await output(api, session.id);
  assert.equal(after.status, 200);
  assert.equal(await after.text(), expected);
});

test("a new session with no transcript has a valid complete download with its own title", async t => {
  const api = await apiFixture(t);
  const { firstSession } = await project(api, "New empty field notebook");
  const response = await output(api, firstSession.id);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), `# ${firstSession.title}\n\n\n`);
});

test("a completed Native run exports its submitted prompt and actual provider reply after restart", {
  tags: ["agent:required"],
}, async t => {
  const fixture = await agentArtifactFixture(t);
  const prompt = "Synthesize the changes in light transmission. 汇总实验结果。";
  const run = await fixture.start(prompt);
  assert.equal((await fixture.settle(run)).status, "completed");
  await fixture.api.stop();
  await fixture.api.start();
  const session = await body<SessionDetail>(await fixture.api.request(`/api/sessions/${fixture.sessionId}`));
  const response = await output(fixture.api, session.id, "markdown", [select(session, prompt)]);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), markdownFor(session, [prompt, "The owned task is complete."]));
});
