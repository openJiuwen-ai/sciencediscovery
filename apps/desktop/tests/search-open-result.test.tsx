// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import React from "react";
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import type { ApiClient } from "../src/api/client.js";
import type {
  ScientificArtifact,
  ScientificArtifactVersion,
  SessionArtifactOutput,
  WorkbenchSearchResult,
} from "../src/api/types.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { workspaceCatalog } from "./support/workspace-catalog.js";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const globals = globalThis as { window?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
const STORE = new Map<string, string>();
globals.window = {
  localStorage: {
    getItem: (key: string) => STORE.get(key) ?? null,
    removeItem: (key: string) => { STORE.delete(key); },
    setItem: (key: string, value: string) => { STORE.set(key, value); },
  },
  setTimeout: (callback: () => void, ms: number) => { const timer = setTimeout(callback, ms); timer.unref(); return timer; },
};
globals.IS_REACT_ACT_ENVIRONMENT = true;
// `browserStorage()` reads the global, not `window`: the harness has to
// publish the same object there or persistence is never exercised.
(globalThis as { localStorage?: unknown }).localStorage =
  (globals.window as { localStorage: unknown }).localStorage;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

const NOW = "2026-01-01T00:00:00.000Z";

/** One Artifact as the catalog lists it, with the fields the panel reads. */
function artifact(id: string, sessionId: string): ScientificArtifact {
  return {
    createdAt: NOW,
    createdInSessionId: sessionId,
    createdInSessionTitle: `Session ${sessionId}`,
    currentVersion: 2,
    id,
    kind: "markdown",
    logicalName: `${id}.md`,
    name: `${id}.md`,
    origin: "llm_declared",
    projectId: "p",
    sessionId,
    updatedAt: NOW,
  };
}

/** One listed version of `artifactId`; the id and number are what "newest"
 *  means, so a test can tell v1 from the version a hit must open. */
function version(artifactId: string, sessionId: string, id: string, number: number): ScientificArtifactVersion {
  return {
    artifactId,
    content: { hash: `sha256:${id}`, size: 10 + number },
    createdAt: NOW,
    executionRunIds: [],
    id,
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "p",
    sessionId,
    sourcePath: `${artifactId}.md`,
    version: number,
  };
}

function output(artifactId: string, sessionId: string, id: string, number: number): SessionArtifactOutput {
  return { artifact: artifact(artifactId, sessionId), version: version(artifactId, sessionId, id, number) };
}

function backend(artifacts: Record<string, SessionArtifactOutput[]> = {}) {
  const catalog = workspaceCatalog();
  const calls: { path: string; method?: string }[] = [];
  const reads: string[] = [];
  const client = {
    token: "",
    request: async (path: string, init?: RequestInit) => {
      calls.push({ path, method: init?.method });
      const listing = catalog.reply(path, init?.method);
      if (listing !== undefined) return listing;
      const listed = /^\/api\/sessions\/([^/]+)\/(artifact-outputs|artifact-directory)$/.exec(path);
      if (listed) return artifacts[listed[1]!] ?? [];
      const directory = /^\/api\/sessions\/([^/]+)\/artifacts$/.exec(path);
      if (directory) {
        const seen = new Map<string, ScientificArtifact>();
        for (const entry of artifacts[directory[1]!] ?? []) seen.set(entry.artifact.id, entry.artifact);
        return [...seen.values()];
      }
      const versions = /^\/api\/sessions\/([^/]+)\/artifacts\/([^/]+)\/versions$/.exec(path);
      if (versions) {
        return (artifacts[versions[1]!] ?? [])
          .filter(entry => entry.artifact.id === versions[2])
          .map(entry => entry.version);
      }
      if (/^\/api\/sessions\/[^/]+$/.test(path)) {
        const id = path.split("/").pop()!;
        return { ...catalog.remember(id), messages: [] };
      }
      if (path.endsWith("/runs")) return [];
      if (path === "/api/models") return [];
      if (path === "/api/providers") return { presets: [], providers: [] };
      if (path.endsWith("/settings")) return { overrides: {}, effective: {} };
      return [];
    },
    fetchStream: async (path: string) => {
      reads.push(path);
      const body = new TextEncoder().encode(`content of ${path}`);
      return new Response(body, { headers: { "content-type": "text/markdown" } });
    },
  } as unknown as ApiClient;
  return { artifacts, calls, client, reads };
}

async function mount(client: ApiClient) {
  let handle!: ReturnType<typeof useWorkspace>;
  let renderer!: ReactTestRenderer;
  function Harness() { handle = useWorkspace(client, () => {}); return null; }
  await act(async () => { renderer = create(<Harness />); });
  return { get handle() { return handle; }, close: () => act(async () => renderer.unmount()) };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await act(async () => { await tick(); });
  }
}

function hit(over: Partial<WorkbenchSearchResult> = {}): WorkbenchSearchResult {
  return { detail: "", id: "artifact:doc", kind: "artifact", label: "doc.md", projectId: "p", sessionId: "b", ...over };
}

test("an artifact hit for another Session reads that Session's artifacts and stays put", async () => {
  // The regression this guards: the artifact branch called `openSession`, so
  // the reader was moved to the hit's conversation. A hit in another Session
  // must read that Session's artifact list beside the open one, and the pending
  // wait must open the newest version once it arrives.
  const api = backend({ b: [output("doc", "b", "v1", 1), output("doc", "b", "v2", 2)] });
  const view = await mount(api.client);
  await act(async () => { await view.handle.actions.openSession("a"); });
  await waitFor(() => view.handle.state.sessionsByProject.p?.some(session => session.id === "a") === true,
    "Session a's sidebar refresh to finish");
  api.calls.length = 0;
  api.reads.length = 0;

  await act(async () => { view.handle.actions.openSearchResult(hit()); await tick(); });
  await waitFor(() => view.handle.state.tabs.tabs.some(tab => tab.artifactId === "doc" && tab.versionId === "v2"),
    "the hit's newest listed version to open");

  assert.equal(view.handle.state.sessionId, "a", "the open conversation must not switch to the hit's Session");
  assert.ok(api.calls.some(call => call.path === "/api/sessions/b/artifact-outputs"),
    "the hit Session's artifact outputs have to be read: " + api.calls.map(call => call.path).join(", "));
  assert.ok(api.calls.some(call => call.path === "/api/sessions/b/artifact-directory"),
    "the hit Session's artifact directory has to be read too");
  assert.ok(!api.calls.some(call => call.path === "/api/sessions/b"),
    "opening the hit must not read the Session's detail, which would be the Session switch");
  const tab = view.handle.state.tabs.tabs.find(candidate => candidate.artifactId === "doc");
  assert.equal(tab?.versionId, "v2", "the newest version, not v1, is what the hit opens");
  assert.equal(view.handle.state.tabs.tabs.filter(candidate => candidate.artifactId === "doc").length, 1,
    "the hit lands in one tab rather than adding a second copy");
  assert.ok(api.reads.some(path => path === "/api/sessions/b/artifact-versions/v2/content"),
    "the newest version's content is what gets read: " + api.reads.join(", "));
  await view.close();
});

test("an artifact listed after the hit Session's cache was read still opens", async () => {
  // The regression this guards: a background run can add an artifact after the
  // panel cached that Session's complete list. A search hit names a document,
  // so trusting the cache here would drop the click; the pending read has to be
  // fresh enough to see the new row while the reader stays in another Session.
  const api = backend({ a: [] });
  const view = await mount(api.client);
  await act(async () => { await view.handle.actions.openSession("a"); });
  await waitFor(() => api.calls.some(call => call.path === "/api/sessions/a/artifact-outputs"),
    "Session a's first artifact list");
  await waitFor(() => view.handle.state.sessionsByProject.p?.some(session => session.id === "a") === true,
    "Session a's sidebar refresh to finish");
  await act(async () => { await view.handle.actions.openSession("b"); });
  await waitFor(() => view.handle.state.sessionsByProject.p?.some(session => session.id === "b") === true,
    "Session b's sidebar refresh to finish");
  api.calls.length = 0;
  api.reads.length = 0;
  // The background run wrote the figure after that cached read.
  api.artifacts.a = [output("doc", "a", "v1", 1), output("doc", "a", "v2", 2)];

  await act(async () => { view.handle.actions.openSearchResult(hit({ sessionId: "a" })); await tick(); });
  await waitFor(() => view.handle.state.tabs.tabs.some(tab => tab.artifactId === "doc" && tab.versionId === "v2"),
    "the artifact added since the cached read to open");

  assert.equal(view.handle.state.sessionId, "b", "the reader stays in the Session they clicked from");
  assert.ok(api.calls.some(call => call.path === "/api/sessions/a/artifact-outputs"),
    "the cached list must be read again for the hit: " + api.calls.map(call => call.path).join(", "));
  assert.ok(!api.calls.some(call => call.path === "/api/sessions/a"),
    "opening the hit must not read the hit Session's detail");
  assert.ok(api.reads.some(path => path === "/api/sessions/a/artifact-versions/v2/content"),
    "the newest version's content is what gets read: " + api.reads.join(", "));
  await view.close();
});

test("a Session hit still opens that Session", async () => {
  const api = backend();
  const view = await mount(api.client);
  api.calls.length = 0;

  await act(async () => {
    view.handle.actions.openSearchResult(hit({ id: "session:c", kind: "session", label: "C", sessionId: "c" }));
    await tick();
  });
  await waitFor(() => view.handle.state.sessionsByProject.p?.some(session => session.id === "c") === true,
    "the newly discovered Session to reach the sidebar");
  assert.equal(view.handle.state.sessionId, "c");
  assert.deepEqual(view.handle.state.toasts, [], "the normal catalog refresh must not report an error");

  assert.ok(api.calls.some(call => call.path === "/api/sessions/c"),
    "a Session hit keeps the old openSession behaviour: " + api.calls.map(call => call.path).join(", "));
  await view.close();
});

test("a Project hit switches to that Project's bare id, not the prefixed one", async () => {
  const api = backend();
  const view = await mount(api.client);
  api.calls.length = 0;

  await act(async () => {
    view.handle.actions.openSearchResult(hit({ id: "project:p", kind: "project", projectId: "p", sessionId: undefined }));
    await tick();
  });

  const settings = api.calls.filter(call => call.path.startsWith("/api/projects/") && call.path.endsWith("/settings"));
  assert.ok(settings.length > 0, "switching Projects reads its settings");
  assert.ok(settings.every(call => !call.path.includes("project:")),
    "the kind prefix must not reach the route: " + settings.map(call => call.path).join(", "));
  await view.close();
});
