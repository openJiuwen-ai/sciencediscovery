// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import React from "react";
import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import type {
  ScientificArtifact,
  ScientificArtifactVersion,
  SessionArtifactOutput,
  WorkspaceFile,
} from "../src/api/types.js";
import type { PanelResize } from "../src/app/use-panel-width.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { TEXT } from "../src/text.js";
import { WorkspacePanel, type PanelGroup } from "../src/views/WorkspacePanel.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

const globals = globalThis as {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
  document?: unknown;
  localStorage?: unknown;
  window?: unknown;
};
const STORE = new Map<string, string>();
globals.window = {
  localStorage: {
    getItem: (key: string) => STORE.get(key) ?? null,
    removeItem: (key: string) => { STORE.delete(key); },
    setItem: (key: string, value: string) => { STORE.set(key, value); },
  },
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
};
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.localStorage = (globals.window as { localStorage: unknown }).localStorage;

const CREATED_AT = "2026-12-11T05:00:00.000Z";
const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const REPORT = "# Report\n\n![图 1](fig.png)\n";

function figure(size = 8, modifiedAt = CREATED_AT): WorkspaceFile {
  return { modifiedAt, path: "reports/fig.png", size };
}

function reportArtifact(sessionId: string): ScientificArtifact {
  return {
    createdAt: CREATED_AT,
    createdInSessionId: sessionId,
    createdInSessionTitle: `Session ${sessionId}`,
    currentVersion: 1,
    id: `report-${sessionId}`,
    kind: "report",
    logicalName: "report.md",
    name: "report.md",
    origin: "llm_declared",
    projectId: "p",
    sessionId,
    title: "Report",
    updatedAt: CREATED_AT,
  };
}

function reportVersion(sessionId: string): ScientificArtifactVersion {
  return {
    artifactId: `report-${sessionId}`,
    content: { hash: "b".repeat(64), size: REPORT.length },
    createdAt: CREATED_AT,
    executionRunIds: [],
    id: `report-${sessionId}-v1`,
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "p",
    sessionId,
    sourcePath: "reports/x.md",
    turnId: "run-1",
    version: 1,
  };
}

function reportOutput(sessionId: string): SessionArtifactOutput {
  return { artifact: reportArtifact(sessionId), version: reportVersion(sessionId) };
}

function session(id: string) {
  return {
    archivedAt: undefined,
    createdAt: CREATED_AT,
    id,
    messages: [],
    modelId: "model-1",
    projectId: "p",
    title: `Session ${id}`,
    updatedAt: CREATED_AT,
  };
}

interface Backend {
  client: ApiClient;
  /** Bytes requests, so a test can count a figure's reads. */
  fileReads: string[];
  files: Record<string, WorkspaceFile[]>;
  /** Bytes each workspace path serves; unset paths serve the default PNG. */
  fileBytes: Record<string, Uint8Array>;
  /** Sessions whose listing response carries the truncation header. */
  truncated: Record<string, boolean>;
  /** Every request path, for the cross-Session assertions. */
  calls: string[];
}

function backend(): Backend {
  const files: Record<string, WorkspaceFile[]> = {
    a: [figure()],
    b: [figure()],
  };
  const truncated: Record<string, boolean> = { a: false, b: false };
  const fileBytes: Record<string, Uint8Array> = {};
  const fileReads: string[] = [];
  const calls: string[] = [];
  const outputs: Record<string, SessionArtifactOutput[]> = {
    a: [],
    b: [reportOutput("b")],
  };
  const request = async (path: string, init?: RequestInit) => {
    calls.push(path);
    const url = new URL(path, "http://test.invalid");
    const sessionId = url.pathname.split("/")[3] ?? "";
    if (url.pathname.endsWith("/artifact-outputs")) return outputs[sessionId] ?? [];
    if (url.pathname.endsWith("/artifacts")) return [];
    if (url.pathname.endsWith("/artifact-reviews")) return [];
    if (url.pathname.endsWith("/reviewer-audit-tasks")) return [];
    if (url.pathname.endsWith("/reviewer-specialist/settings")) return { enabled: false };
    // A real listing read returns a new array and new objects every time.
    if (url.pathname.endsWith("/files")) return (files[sessionId] ?? []).map((file) => ({ ...file }));
    if (url.pathname.endsWith("/workspace/artifacts")) return reportOutput(sessionId);
    if (url.pathname.endsWith("/runs") || url.pathname.endsWith("/executions")) return [];
    if (/^\/api\/sessions\/[^/]+$/.test(url.pathname)) return session(sessionId);
    if (url.pathname === "/api/models") return [];
    if (url.pathname === "/api/providers") return { presets: [], providers: [] };
    if (url.pathname.endsWith("/settings")) return { effective: {}, overrides: {} };
    if (url.pathname === "/api/inbox") return { id: "inbox", name: "Inbox" };
    if (url.pathname === "/api/projects/p/sessions") return [session("a"), session("b")];
    if (url.pathname.startsWith("/api/projects/") && url.pathname.endsWith("/sessions")) return [];
    if (url.pathname === "/api/projects") return [{ id: "p", name: "P" }];
    if (url.pathname === "/api/health") return { uploadMaxFileBytes: 24 * 1024 * 1024 };
    void init;
    return [];
  };
  const client = {
    token: "",
    fetchStream: async (path: string) => {
      calls.push(path);
      if (path.includes("/file?path=")) {
        fileReads.push(path);
        const requested = new URL(path, "http://test.invalid").searchParams.get("path") ?? "";
        return new Response(fileBytes[requested] ?? PNG, { headers: { "content-type": "image/png" } });
      }
      if (path.includes("/report-b-v1/content")) {
        return new Response(REPORT, { headers: { "content-type": "text/markdown" } });
      }
      return new Response(new Uint8Array(), { headers: { "content-type": "application/octet-stream" } });
    },
    request,
    requestWithHeaders: async (path: string, init?: RequestInit) => {
      const body = await request(path, init);
      const url = new URL(path, "http://test.invalid");
      const sessionId = url.pathname.split("/")[3] ?? "";
      const headers = new Headers();
      if (url.pathname.endsWith("/files") && truncated[sessionId]) {
        headers.set("x-workspace-files-truncated", "true");
      }
      return { body, headers };
    },
  } as unknown as ApiClient;
  return { calls, client, fileReads, fileBytes, files, truncated };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function flush(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => { await tick(); });
  }
}

const resize: PanelResize = { nudge: () => {}, start: () => {}, width: 720 };

async function mountWorkspace(client: ApiClient) {
  let handle!: ReturnType<typeof useWorkspace>;
  let renderer!: ReactTestRenderer;
  function Harness() {
    handle = useWorkspace(client, () => {});
    return null;
  }
  await act(async () => { renderer = create(<Harness />); });
  return { get handle() { return handle; }, close: () => act(async () => renderer.unmount()) };
}

/** A workspace whose ApiClient can be replaced, the way App rebuilds it when the token changes. */
async function mountSwitchableWorkspace(client: ApiClient) {
  let handle!: ReturnType<typeof useWorkspace>;
  let renderer!: ReactTestRenderer;
  let setActive!: (client: ApiClient) => void;
  function Harness({ initial }: { initial: ApiClient }) {
    const [active, setClient] = React.useState(initial);
    setActive = setClient;
    handle = useWorkspace(active, () => {});
    return null;
  }
  await act(async () => { renderer = create(<Harness initial={client} />); });
  return {
    get handle() { return handle; },
    setClient: (next: ApiClient) => act(async () => { setActive(next); }),
    close: () => act(async () => renderer.unmount()),
  };
}

async function mountPanel(client: ApiClient) {
  let handle!: ReturnType<typeof useWorkspace>;
  let group: PanelGroup = "artifacts";
  let setGroupState!: React.Dispatch<React.SetStateAction<PanelGroup>>;
  let renderer!: ReactTestRenderer;
  function Harness() {
    handle = useWorkspace(client, () => {});
    const [activeGroup, setActiveGroup] = React.useState<PanelGroup>("artifacts");
    group = activeGroup;
    setGroupState = setActiveGroup;
    return (
      <WorkspacePanel
        actions={handle.actions}
        activeGroup={activeGroup}
        files={handle.state.panelFiles}
        filesTruncated={handle.state.panelFilesTruncated}
        onCloseDetail={() => {}}
        onCollapse={() => {}}
        onSelectGroup={setActiveGroup}
        outputs={handle.state.outputs}
        resize={resize}
        sessionId={handle.state.sessionId}
        sessions={handle.state.recent}
        tabs={handle.state.tabs}
      />
    );
  }
  await act(async () => { renderer = create(<Harness />); });
  return {
    get group() { return group; },
    get handle() { return handle; },
    get renderer() { return renderer; },
    setGroup: (next: PanelGroup) => act(async () => { setGroupState(next); }),
    close: () => act(async () => renderer.unmount()),
  };
}

const imageButtons = (tree: ReactTestRenderer) =>
  tree.root.findAll((node) => node.type === "button" && node.props.className === "md-image-button");

const dataImages = (tree: ReactTestRenderer) =>
  tree.root.findAll((node) => node.type === "img" && String(node.props.src).startsWith("data:image/png"));

test("a cross-Session artifact reads its figure from that Session and the click reveals 文件", async () => {
  const api = backend();
  const view = await mountPanel(api.client);
  try {
    await act(async () => { await view.handle.actions.openSession("a"); });
    await flush();
    assert.equal(view.group, "artifacts");

    // The panel lists every Session's output; this tab is opened while a is
    // the conversation beside it.
    await act(async () => { await view.handle.actions.openArtifact(reportOutput("b")); });
    await flush(10);

    const [button] = imageButtons(view.renderer);
    assert.ok(button, "the artifact's figure is drawn");
    assert.ok(api.calls.some((path) => path.includes("/sessions/b/files")),
      "the document's own Session listing is read");
    assert.ok(api.fileReads.some((path) => path.includes("/sessions/b/file?path=reports%2Ffig.png")),
      "the figure is read with Session b, not the open Session a");
    assert.equal(view.group, "artifacts", "the artifact group is still showing before the click");

    // A run's settle repaints the panel; the listing's fingerprints did not
    // move, so the figure must stay drawn instead of flashing and being read
    // again through the panel's media wrapper.
    const readsBeforeRefresh = api.fileReads.length;
    await act(async () => { await view.handle.actions.publishWorkspaceArtifact("reports/fig.png", "run-1"); });
    await flush();
    assert.equal(imageButtons(view.renderer).length, 1, "the figure is still drawn after a panel refresh");
    assert.equal(api.fileReads.length, readsBeforeRefresh, "an unchanged fingerprint is not read again");
    assert.equal(JSON.stringify(view.renderer.toJSON()).includes(TEXT.markdown.imageLoading("reports/fig.png")), false);

    await act(async () => { button.props.onClick(); });
    await flush(10);

    assert.equal(view.group, "files", "opening the figure reveals the group the tab belongs to");
    const fileTab = view.handle.state.tabs.tabs.find((tab) => tab.source === "file" && tab.path === "reports/fig.png");
    assert.ok(fileTab, "the figure opened as a 文件 tab");
    assert.equal(fileTab?.sessionId, "b", "the tab keeps the document's Session");
    assert.ok(dataImages(view.renderer).length > 0, "the enlarged picture is on screen, not the empty-state text");
    assert.equal(String(JSON.stringify(view.renderer.toJSON())).includes(TEXT.workspace.open), false);
  } finally {
    await view.close();
  }
});

test("a panel refresh that leaves the figure alone reuses the media and its read", async () => {
  const api = backend();
  const view = await mountWorkspace(api.client);
  try {
    await act(async () => { await view.handle.actions.openSession("a"); });
    await flush();

    const first = view.handle.actions.workspaceMediaFor("a");
    assert.ok(first, "the open Session's listing produced media");
    await first.read("reports/fig.png");
    const reads = api.fileReads.length;

    // A run's settle repaints the panel but leaves this file's bytes alone.
    await act(async () => { await view.handle.actions.publishWorkspaceArtifact("reports/fig.png", "run-1"); });
    await flush();
    const second = view.handle.actions.workspaceMediaFor("a");
    assert.equal(second, first, "an unchanged listing keeps the media object");
    await second!.read("reports/fig.png");
    assert.equal(api.fileReads.length, reads, "the same fingerprint is served from the read cache");

    // Switching tabs used to rebuild the opener; the media must survive it.
    await act(async () => { await view.handle.actions.openFile({ path: "reports/fig.png" }); });
    await flush();
    assert.equal(view.handle.actions.workspaceMediaFor("a"), first, "a tab change keeps the media object");

    // A rewritten file changes its fingerprint, so the next render reads it.
    api.files.a = [figure(9, "2026-12-11T05:30:00.000Z")];
    await act(async () => { await view.handle.actions.publishWorkspaceArtifact("reports/fig.png", "run-1"); });
    await flush();
    const third = view.handle.actions.workspaceMediaFor("a");
    assert.notEqual(third, first, "a changed fingerprint makes a new media object");
    const beforeRewrite = api.fileReads.length;
    await third!.read("reports/fig.png");
    assert.ok(api.fileReads.length > beforeRewrite, "the rewritten file is read again");
  } finally {
    await view.close();
  }
});

test("a new ApiClient makes new media and reads with its own token", async () => {
  const first = backend();
  const second = backend();
  // The same listing content; only the client (and its bearer token) changed.
  second.files = first.files;
  const view = await mountSwitchableWorkspace(first.client);
  try {
    await act(async () => { await view.handle.actions.openSession("a"); });
    await flush();

    const before = view.handle.actions.workspaceMediaFor("a");
    assert.ok(before);
    await before.read("reports/fig.png");
    assert.equal(first.fileReads.length, 1);

    // Same client and fingerprint: the refresh reuses the media and its read.
    await act(async () => { await view.handle.actions.publishWorkspaceArtifact("reports/fig.png", "run-1"); });
    await flush();
    assert.equal(view.handle.actions.workspaceMediaFor("a"), before);

    // A token change rebuilds the client. The old media must not be handed back,
    // and its cached read must not be served under the new token.
    await view.setClient(second.client);
    await flush();
    const after = view.handle.actions.workspaceMediaFor("a");
    assert.ok(after);
    assert.notEqual(after, before, "a new client makes a new media object");
    await after.read("reports/fig.png");
    assert.equal(second.fileReads.length, 1, "the new client reads the figure");
    assert.equal(first.fileReads.length, 1, "the old client is not used after the token change");
  } finally {
    await view.close();
  }
});

test("a truncated /files header reaches the panel and shows the truncation notice", async () => {
  const api = backend();
  api.truncated.a = true;
  const view = await mountPanel(api.client);
  try {
    await act(async () => { await view.handle.actions.openSession("a"); });
    await flush();
    assert.equal(view.handle.state.panelFilesTruncated, true);
    await view.setGroup("files");
    assert.ok(JSON.stringify(view.renderer.toJSON()).includes(TEXT.workspace.filesTruncated));
  } finally {
    await view.close();
  }
});

test("an unlisted image bypasses the fingerprint read cache so a rewrite is read again", async () => {
  const api = backend();
  const view = await mountWorkspace(api.client);
  try {
    await act(async () => { await view.handle.actions.openSession("a"); });
    await flush();
    const media = view.handle.actions.workspaceMediaFor("a");
    assert.ok(media);

    // report.png is not in the capped listing, so it has no fingerprint.
    api.fileBytes["report.png"] = Uint8Array.from([1, 2, 3, 4]);
    const first = await media.read("report.png");
    assert.deepEqual([...first.bytes], [1, 2, 3, 4]);
    assert.equal(api.fileReads.filter((path) => path.includes("report.png")).length, 1);

    api.fileBytes["report.png"] = Uint8Array.from([9, 8, 7, 6]);
    await act(async () => { await view.handle.actions.publishWorkspaceArtifact("reports/fig.png", "run-1"); });
    await flush();
    const afterRefresh = view.handle.actions.workspaceMediaFor("a");
    assert.ok(afterRefresh);
    const second = await afterRefresh.read("report.png");
    assert.deepEqual([...second.bytes], [9, 8, 7, 6],
      "the rewritten unlisted image is read again instead of reusing an empty-fingerprint entry");
    assert.equal(api.fileReads.filter((path) => path.includes("report.png")).length, 2);

    // A listed file still uses the fingerprint cache for repeated reads.
    const listedReads = api.fileReads.length;
    await afterRefresh.read("reports/fig.png");
    await afterRefresh.read("reports/fig.png");
    assert.equal(api.fileReads.length, listedReads + 1, "a listed file is still served from its fingerprint cache");
  } finally {
    await view.close();
  }
});
