// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import React from "react";
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";
import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import type {
  ComposerReference,
  ScientificArtifact,
  ScientificArtifactVersion,
  SessionArtifactOutput,
  WorkbenchSearchResult,
} from "../src/api/types.js";
import { useWorkspace } from "../src/app/use-workspace.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { ArtifactDialog } from "../src/views/ArtifactDialog.js";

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
// `browserStorage()` reads the global, not `window`: the harness has to
// publish the same object there or persistence is never exercised.
globals.localStorage = (globals.window as { localStorage: unknown }).localStorage;

const CREATED_AT = "2026-11-30T10:00:00.000Z";
const CSV = "signal,value\n0.42,1\n";

function uploadArtifact(): ScientificArtifact {
  return {
    createdAt: CREATED_AT,
    createdInSessionId: "a",
    createdInSessionTitle: "Uploads",
    currentVersion: 2,
    id: "upload-1",
    kind: "dataset",
    logicalName: "measurements.csv",
    name: "measurements.csv",
    origin: "user_upload",
    projectId: "p",
    sessionId: "a",
    updatedAt: CREATED_AT,
  };
}

function uploadVersion(version: number): ScientificArtifactVersion {
  return {
    artifactId: "upload-1",
    content: { hash: (version === 1 ? "a" : "c").repeat(64), size: CSV.length },
    createdAt: version === 1 ? CREATED_AT : "2026-11-30T10:05:00.000Z",
    executionRunIds: [],
    id: `upload-v${version}`,
    inputArtifactVersionIds: [],
    mediaType: "text/csv",
    projectId: "p",
    sessionId: "a",
    sourcePath: "measurements.csv",
    version,
  };
}

function runArtifact(): ScientificArtifact {
  return {
    createdAt: CREATED_AT,
    createdInSessionId: "a",
    createdInSessionTitle: "Uploads",
    currentVersion: 1,
    id: "report-1",
    kind: "report",
    logicalName: "report.md",
    name: "report.md",
    origin: "llm_declared",
    projectId: "p",
    sessionId: "a",
    title: "Report",
    updatedAt: CREATED_AT,
  };
}

function runVersion(): ScientificArtifactVersion {
  return {
    artifactId: "report-1",
    content: { hash: "b".repeat(64), size: 12 },
    createdAt: CREATED_AT,
    executionRunIds: [],
    id: "report-v1",
    inputArtifactVersionIds: [],
    mediaType: "text/markdown",
    projectId: "p",
    sessionId: "a",
    sourcePath: "report.md",
    turnId: "run-1",
    version: 1,
  };
}

/** A second, not-open Session with one upload of its own. */
function secondUploadArtifact(): ScientificArtifact {
  return {
    ...uploadArtifact(),
    createdInSessionId: "b",
    createdInSessionTitle: "Second",
    id: "upload-b",
    logicalName: "guess.csv",
    name: "guess.csv",
    sessionId: "b",
  };
}

function secondUploadVersion(): ScientificArtifactVersion {
  return {
    ...uploadVersion(1),
    artifactId: "upload-b",
    id: "upload-b-v1",
    sessionId: "b",
    sourcePath: "guess.csv",
  };
}

interface Backend {
  /** What Session a's `artifact-outputs` answered: only the turn version. */
  artifactOutputs: SessionArtifactOutput[];
  calls: Array<{ method?: string | undefined; path: string }>;
  client: ApiClient;
  /** Faults a test can inject mid-run, the way a transient server failure does. */
  faults: { failArtifacts: boolean; failVersionsFor: Set<string>; emptyVersionsFor: Set<string> };
}

function backend(
  options: {
    attributed?: boolean;
    directoryEndpoint?: boolean;
    failUploadVersions?: boolean;
    provenance?: Record<string, unknown>;
    secondSession?: boolean;
    uploadVersions?: ScientificArtifactVersion[];
  } = {},
): Backend {
  const calls: Backend["calls"] = [];
  const artifactsBySession: Record<string, ScientificArtifact[]> = {
    a: [uploadArtifact(), runArtifact()],
  };
  const versions = new Map<string, ScientificArtifactVersion[]>([
    ["upload-1", options.uploadVersions ?? [uploadVersion(1), uploadVersion(2)]],
    ["report-1", [runVersion()]],
  ]);
  const outputsBySession: Record<string, SessionArtifactOutput[]> = {
    a: options.attributed === false ? [] : [{ artifact: runArtifact(), version: runVersion() }],
    b: [],
  };
  const faults: Backend["faults"] = {
    emptyVersionsFor: new Set<string>(),
    failArtifacts: false,
    failVersionsFor: new Set<string>(),
  };
  if (options.failUploadVersions === true) faults.failVersionsFor.add("upload-1");
  const session = {
    archivedAt: undefined,
    createdAt: CREATED_AT,
    id: "a",
    messages: [],
    modelId: "model-1",
    projectId: "p",
    title: "Uploads",
    updatedAt: CREATED_AT,
  };
  const second = { ...session, id: "b", title: "Second" };
  const sessions = options.secondSession === true ? [session, second] : [session];
  if (options.secondSession === true) {
    artifactsBySession.b = [secondUploadArtifact()];
    versions.set("upload-b", [secondUploadVersion()]);
  }
  const client = {
    token: "",
    fetchStream: async (path: string) => {
      calls.push({ path });
      const body = path.includes("/report-v1/")
        ? "# Report\n"
        : path.includes("/upload-v3/") ? "signal,value\n0.42,newest-v3\n"
        : path.includes("/upload-v2/") ? `${CSV}# latest upload\n` : CSV;
      return new Response(body, {
        headers: { "content-type": path.includes("/report-v1/") ? "text/markdown" : "text/csv" },
      });
    },
    request: async (path: string, init?: RequestInit) => {
      calls.push({ method: init?.method, path });
      const url = new URL(path, "http://test.invalid");
      const sessionId = url.pathname.split("/")[3] ?? "";
      const provenanceMatch = url.pathname.match(/^\/api\/sessions\/[^/]+\/artifact-versions\/([^/]+)\/provenance$/);
      if (provenanceMatch) {
        return options.provenance?.[decodeURIComponent(provenanceMatch[1]!)] ?? {};
      }
      if (url.pathname.endsWith("/artifact-outputs")) return outputsBySession[sessionId] ?? [];
      if (url.pathname.endsWith("/artifact-directory")) {
        if (options.directoryEndpoint !== true) throw new ApiRequestError("Not found", 404);
        const artifacts = artifactsBySession[sessionId] ?? [];
        return artifacts.flatMap((artifact) =>
          (versions.get(artifact.id) ?? []).map((version) => ({ artifact, version })));
      }
      if (url.pathname.endsWith("/artifact-reviews")) return [];
      if (url.pathname.endsWith("/reviewer-audit-tasks")) return [];
      if (url.pathname.endsWith("/reviewer-specialist/settings")) return { enabled: false };
      const versionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/artifacts\/([^/]+)\/versions$/);
      if (versionMatch) {
        const artifactId = decodeURIComponent(versionMatch[2]!);
        if (faults.failVersionsFor.has(artifactId)) throw new Error("versions unavailable");
        return faults.emptyVersionsFor.has(artifactId) ? [] : versions.get(artifactId) ?? [];
      }
      if (url.pathname.endsWith("/artifacts")) {
        if (faults.failArtifacts) throw new Error("directory unavailable");
        return artifactsBySession[sessionId] ?? [];
      }
      if (/^\/api\/sessions\/[^/]+$/.test(url.pathname)) return sessionId === "b" ? second : session;
      if (url.pathname.endsWith("/runs")) return [];
      if (url.pathname === "/api/models") return [];
      if (url.pathname === "/api/providers") return { presets: [], providers: [] };
      if (url.pathname.endsWith("/settings")) return { effective: {}, overrides: {} };
      if (url.pathname === "/api/inbox") return { id: "inbox", name: "Inbox" };
      if (url.pathname === "/api/projects/p/sessions") return sessions;
      if (url.pathname.startsWith("/api/projects/") && url.pathname.endsWith("/sessions")) return [];
      if (url.pathname === "/api/projects") return [{ id: "p", name: "P" }];
      return [];
    },
  } as unknown as ApiClient;
  return { artifactOutputs: outputsBySession.a!, calls, client, faults };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function flush(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => { await tick(); });
  }
}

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

function searchHit(): WorkbenchSearchResult {
  return {
    detail: "P / Uploads · user_upload",
    id: "artifact:upload-1",
    kind: "artifact",
    label: "measurements.csv",
    projectId: "p",
    sessionId: "a",
  };
}

test("an uploaded Artifact enters 产物 and opens from its id while artifact-outputs stays turn-only", async () => {
  const api = backend();
  const view = await mountWorkspace(api.client);
  try {
    await act(async () => { await view.handle.actions.openSession("a"); });
    await flush();

    // The turn list is still read and still answers one turn-attributed output;
    // the upload is not in it. The regression was treating that list as 产物.
    assert.equal(api.artifactOutputs.length, 1);
    assert.equal(api.artifactOutputs[0]?.version.turnId, "run-1");
    assert.ok(api.calls.some((call) => call.path.endsWith("/artifact-outputs")),
      "the turn-attributed read still runs");

    const listed = view.handle.state.outputs;
    assert.deepEqual([...new Set(listed.map((output) => output.artifact.id))].sort(), ["report-1", "upload-1"],
      "产物 merges the Session artifact directory with the turn-attributed output");
    const uploads = listed.filter((output) => output.artifact.id === "upload-1");
    assert.deepEqual(uploads.map((output) => output.version.id).sort(), ["upload-v1", "upload-v2"],
      "every uploaded version reaches the 产物 list");
    assert.equal(uploads[0]?.version.turnId, undefined, "the upload has no turn to attach it to");

    await act(async () => { view.handle.actions.openSearchResult(searchHit()); });
    await flush();

    const opened = view.handle.state.tabs.tabs.find((tab) => tab.artifactId === "upload-1");
    assert.ok(opened, "the search hit opens the uploaded artifact by its bare id");
    assert.equal(opened?.versionId, "upload-v2", "the hit opens the newest version, as the panel row does");
    assert.match(opened?.content ?? "", /latest upload/u, "the actual latest upload bytes are read");
  } finally {
    await view.close();
  }
});

test("a failed upload versions read does not drop the turn-attributed outputs", async () => {
  const api = backend({ failUploadVersions: true });
  const view = await mountWorkspace(api.client);
  try {
    await act(async () => { await view.handle.actions.refreshSessions(); });
    await flush();

    assert.ok(api.calls.some((call) => call.path.endsWith("/artifacts/upload-1/versions")),
      "the failing per-artifact read was attempted");
    assert.ok(api.calls.some((call) => call.path.endsWith("/artifact-outputs")),
      "the turn-attributed read answered");
    assert.deepEqual(view.handle.state.outputs.map((output) => output.artifact.id), ["report-1"],
      "the successful turn-attributed output survives the directory failure");
  } finally {
    await view.close();
  }
});

test("the citation dialog resolves an uploaded id from the artifact directory", async () => {
  const api = backend({ attributed: false });
  const previousDocument = globals.document;
  globals.document = { addEventListener() {}, removeEventListener() {} };
  let view: ReactTestRenderer | undefined;
  try {
    const reference: ComposerReference = { id: "upload-1", kind: "artifact", label: "measurements.csv" };
    await act(async () => {
      view = create(
        <ArtifactDialog
          client={api.client}
          onClose={() => {}}
          reference={reference}
          sessionId="a"
        />,
      );
    });
    await flush();
    assert.ok(view, "the dialog mounted");

    assert.ok(api.calls.some((call) => call.path.endsWith("/artifacts")),
      "the dialog reads the directory that holds the upload");
    const markup = JSON.stringify(view.toJSON());
    assert.ok(markup.includes("measurements.csv"), "the uploaded document is named");
    assert.ok(!markup.includes(TEXT.memory.artifactMissing), "an upload is not reported as missing");
    assert.ok(markup.includes("upload-v2"), "the version picker includes the newest upload version");
  } finally {
    if (view !== undefined) await act(async () => { view!.unmount(); });
    if (previousDocument === undefined) delete globals.document;
    else globals.document = previousDocument;
  }
});

test("a partial directory read keeps an already-listed upload through a refresh", async () => {
  // F1 on the c38b203ac round: `refreshPanel` treated a fulfilled directory read
  // as complete even when one Artifact's versions request failed, so a
  // transient 500 removed the upload from 产物 — the exact #1659 symptom. The
  // cache has to keep the rows for the Artifacts whose read failed.
  const api = backend();
  const view = await mountWorkspace(api.client);
  try {
    await act(async () => { await view.handle.actions.openSession("a"); });
    await flush();
    assert.deepEqual([...new Set(view.handle.state.outputs.map((output) => output.artifact.id))].sort(),
      ["report-1", "upload-1"], "the upload is listed after the successful first read");

    // Only the upload's versions route starts failing; /artifact-outputs still
    // answers. A refresh — here the one a published file triggers — must not
    // drop the upload just because its re-read failed.
    api.faults.failVersionsFor.add("upload-1");
    api.calls.length = 0;
    await act(async () => { await view.handle.actions.publishWorkspaceArtifact("report.md", "run-1"); });
    await flush();

    assert.ok(api.calls.some((call) => call.path.endsWith("/artifacts/upload-1/versions")),
      "the refresh re-read the failing Artifact's versions");
    assert.ok(api.calls.some((call) => call.path.endsWith("/artifact-outputs")),
      "the refresh also re-read the turn-attributed list");
    const listed = view.handle.state.outputs;
    assert.deepEqual([...new Set(listed.map((output) => output.artifact.id))].sort(),
      ["report-1", "upload-1"], "the failed re-read keeps the upload in 产物");
    assert.deepEqual(
      listed.filter((output) => output.artifact.id === "upload-1").map((output) => output.version.id).sort(),
      ["upload-v1", "upload-v2"],
      "its cached versions are kept, not treated as deleted",
    );
  } finally {
    await view.close();
  }
});

function rendererText(node: ReactTestRenderer["root"] | ReturnType<ReactTestRenderer["root"]["findAllByType"]>[number]): string {
  return node.children
    .map((child) => (typeof child === "string" ? child : rendererText(child as never)))
    .join("");
}

async function mountDialog(
  api: Backend,
  reference: ComposerReference,
  options: { onOpenArtifact?: (output: SessionArtifactOutput) => void } = {},
): Promise<{
  close: () => Promise<void>;
  hasButtonContaining: (text: string) => boolean;
  markup: () => string;
  pressButton: (label: string) => Promise<void>;
  pressButtonContaining: (text: string) => Promise<void>;
}> {
  const previousDocument = globals.document;
  globals.document = { addEventListener() {}, removeEventListener() {} };
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(
      <ArtifactDialog
        client={api.client}
        onClose={() => {}}
        onOpenArtifact={options.onOpenArtifact}
        reference={reference}
        sessionId="a"
      />,
    );
  });
  await flush();
  assert.ok(view, "the dialog mounted");
  const buttonContaining = (text: string) => view!.root.findAllByType("button")
    .find((node) => rendererText(node).includes(text));
  return {
    close: async () => {
      if (view !== undefined) await act(async () => { view!.unmount(); });
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
    },
    hasButtonContaining: (text: string) => buttonContaining(text) !== undefined,
    markup: () => JSON.stringify(view!.toJSON()),
    pressButton: async (label: string) => {
      const button = view!.root.findAllByType("button")
        .find((node) => node.children.includes(label));
      assert.ok(button, `expected a ${label} button`);
      await act(async () => { (button.props.onClick as () => void)(); });
      await flush();
    },
    pressButtonContaining: async (text: string) => {
      const button = buttonContaining(text);
      assert.ok(button, `expected a button containing ${text}`);
      const onClick = button.props.onClick as (() => void) | undefined;
      if (onClick !== undefined) await act(async () => { onClick(); });
      await flush();
    },
  };
}

test("the dialog falls back to artifact-outputs when the version list is empty", async () => {
  const api = backend();
  api.faults.emptyVersionsFor.add("report-1");
  const dialog = await mountDialog(api, { id: "report-1", kind: "artifact", label: "report.md" });
  try {
    const markup = dialog.markup();
    assert.ok(markup.includes("Report"), "the turn output is named");
    assert.ok(markup.includes("report-v1"), "the version the output names is listed");
    assert.ok(!markup.includes(TEXT.memory.artifactMissing), "the output is not reported as missing");
  } finally {
    await dialog.close();
  }
});

test("artifact provenance opens resolved source_file dependencies and explains unresolved ones", async () => {
  const provenance = {
    code: [],
    dependencies: [
      {
        artifact: uploadArtifact(),
        kind: "source_file",
        version: uploadVersion(2),
      },
      {
        fileId: "source_file:session:a:missing.csv",
        kind: "source_file",
        name: "missing.csv",
        path: "data/missing.csv",
        unavailableReason: "source_file_not_in_catalog",
      },
    ],
    environments: [],
    executionLog: [],
    messages: [],
    review: [],
    version: runVersion(),
  };
  const api = backend({ provenance: { "report-v1": provenance } });
  const opened: SessionArtifactOutput[] = [];
  const dialog = await mountDialog(api, { id: "report-1", kind: "artifact", label: "report.md" }, {
    onOpenArtifact: (output) => { opened.push(output); },
  });
  try {
    await dialog.pressButton(TEXT.memory.provenanceTab);
    const markup = dialog.markup();
    assert.ok(markup.includes("measurements.csv"), "the resolved source file is named");
    assert.ok(markup.includes(TEXT.memory.version(2)), "the resolved source file names its catalog version");
    assert.ok(markup.includes("missing.csv"), "the unresolved source file stays visible");
    assert.ok(
      markup.includes(TEXT.memory.artifactProvenance.sourceFileUnavailable),
      "the unresolved source file shows its explicit unavailable reason",
    );
    assert.ok(dialog.hasButtonContaining("measurements.csv"), "the resolved source file is an openable button");
    assert.ok(dialog.hasButtonContaining("missing.csv"), "the unresolved source file is still a button");

    await dialog.pressButtonContaining("measurements.csv");
    assert.equal(opened.length, 1, "pressing the resolved source file opens it");
    assert.equal(opened[0]?.artifact.id, "upload-1");
    assert.equal(opened[0]?.version.id, "upload-v2");

    await dialog.pressButtonContaining("missing.csv");
    assert.equal(opened.length, 1, "the unavailable row does not navigate");
  } finally {
    await dialog.close();
  }
});

test("a failed preview offers a retry that re-reads the version content", async () => {
  const api = backend();
  const contentReads: Array<{
    reject: (reason: unknown) => void;
    resolve: (response: Response) => void;
  }> = [];
  const fetchStream = api.client.fetchStream.bind(api.client);
  api.client.fetchStream = (path, init) => {
    if (path.endsWith("/artifact-versions/report-v1/content")) {
      return new Promise<Response>((resolve, reject) => {
        contentReads.push({ reject, resolve });
      });
    }
    return fetchStream(path, init);
  };
  const provenanceReads = () => api.calls
    .filter((call) => call.path.endsWith("/artifact-versions/report-v1/provenance"))
    .length;
  const dialog = await mountDialog(api, { id: "report-1", kind: "artifact", label: "report.md" });
  try {
    assert.equal(contentReads.length, 1, "opening the version starts one content read");
    await act(async () => {
      contentReads[0]!.reject(new Error("content unavailable"));
      await tick();
    });
    await flush();

    let markup = dialog.markup();
    assert.ok(markup.includes("content unavailable"), "the failed read is reported in the preview");
    assert.ok(markup.includes(TEXT.memory.provenance.retry), "the failed preview offers a retry button");
    assert.equal(contentReads.length, 1, "showing the failure does not issue another request on its own");
    const provenanceBefore = provenanceReads();

    await dialog.pressButton(TEXT.memory.provenance.retry);
    assert.equal(contentReads.length, 2, "pressing retry issues a second content request");
    assert.equal(provenanceReads(), provenanceBefore, "retrying the preview does not re-read provenance");

    await act(async () => {
      contentReads[1]!.resolve(new Response("# Report\n", { headers: { "content-type": "text/markdown" } }));
      await tick();
    });
    await flush();
    markup = dialog.markup();
    assert.ok(markup.includes("artifact-canvas"), "the retried read renders the document");
    assert.ok(!markup.includes("content unavailable"), "the failure state clears after the retry succeeds");
  } finally {
    await dialog.close();
  }
});

test("the dialog still opens a turn output when the directory read fails", async () => {
  // The dialog rendered normal turn outputs before the directory existed, so a
  // failed /artifacts must not turn that into an error; artifact-outputs stays
  // the fallback and the pinned-version rule is unchanged.
  const api = backend();
  api.faults.failArtifacts = true;
  const dialog = await mountDialog(api, { id: "report-1", kind: "artifact", label: "report.md" });
  try {
    const markup = dialog.markup();
    assert.ok(markup.includes("Report"), "the turn output is still named");
    assert.ok(!markup.includes(TEXT.memory.artifactMissing), "a directory failure is not 'missing'");
    assert.ok(!markup.includes(TEXT.memory.openArtifactFailed), "the directory failure is tolerated, not shown");
  } finally {
    await dialog.close();
  }
});

test("a pinned version missing from the catalog shows a missing-version state without loading another version", async () => {
  const api = backend({ uploadVersions: [uploadVersion(2), uploadVersion(3)] });
  const pinned = await mountDialog(api, {
    id: "upload-1",
    kind: "artifact",
    label: "measurements.csv",
    version: 1,
  });
  try {
    const markup = pinned.markup();
    assert.ok(markup.includes("引用的版本 v1 不存在。"), "the missing state names the cited version");
    assert.ok(markup.includes('"artifact-dialog-version"'), "the header keeps the cited version identity");
    assert.ok(!markup.includes(TEXT.memory.artifactDialog.loading), "the preview loading state ends");
    assert.ok(markup.includes('"aria-busy":false'), "the body is no longer busy");
    assert.equal(
      api.calls.some((call) => /\/artifact-versions\/upload-v[23]\/content$/.test(call.path)),
      false,
      "no other version's bytes are requested",
    );
    assert.equal(
      api.calls.some((call) => /\/artifact-versions\/upload-v[23]\/provenance$/.test(call.path)),
      false,
      "no other version's provenance is requested",
    );
    assert.ok(!markup.includes("newest-v3"), "the newest version's bytes are not displayed");
  } finally {
    await pinned.close();
  }

  // An unpinned citation is not a missing one: it still opens the newest version.
  const unpinned = await mountDialog(api, { id: "upload-1", kind: "artifact", label: "measurements.csv" });
  try {
    const markup = unpinned.markup();
    assert.ok(!markup.includes("引用的版本"), "an unpinned citation is not reported as missing");
    assert.ok(markup.includes("newest-v3"), "the newest version's bytes are displayed");
  } finally {
    await unpinned.close();
  }
});

test("artifact dialog missing-version copy names the cited version in both languages", () => {
  const previous = getLanguage();
  try {
    setLanguage("zh-CN");
    assert.equal(TEXT.memory.artifactDialog.missingVersion(1), "引用的版本 v1 不存在。");
    setLanguage("en");
    assert.equal(TEXT.memory.artifactDialog.missingVersion(1), "The cited version v1 does not exist.");
  } finally {
    setLanguage(previous);
  }
});

test("a partial first read of a not-open Session is retried by the next listing", async () => {
  // F2 on dceb0b5c5: a background Session is read once, and a fulfilled-but-
  // partial first read was cached as its complete list, so the cache guard
  // never retried it — that Session's upload stayed out of the global 产物
  // list until the user opened it. Only a complete read may settle the cache.
  const api = backend({ secondSession: true });
  api.faults.failVersionsFor.add("upload-b");
  const view = await mountWorkspace(api.client);
  try {
    await act(async () => { await view.handle.actions.refreshSessions(); });
    await flush();

    assert.ok(api.calls.some((call) => call.path === "/api/sessions/b/artifacts"),
      "the sidebar listing read Session b, which is not open");
    assert.deepEqual(view.handle.state.outputs.filter((output) => output.artifact.id === "upload-b"), [],
      "the failed versions read has nothing to show for b on this pass");

    // The transient failure clears; the next listing has to read b again
    // instead of trusting the partial cache.
    api.faults.failVersionsFor.delete("upload-b");
    api.calls.length = 0;
    await act(async () => { await view.handle.actions.refreshSessions(); });
    await flush();

    assert.ok(api.calls.some((call) => call.path === "/api/sessions/b/artifacts"),
      "the next listing retried the incomplete Session");
    assert.deepEqual(
      view.handle.state.outputs
        .filter((output) => output.artifact.id === "upload-b")
        .map((output) => output.version.id),
      ["upload-b-v1"],
      "the retried read publishes b's upload into the global 产物 list",
    );

    // A complete read settles it: further listings do not read b again.
    api.calls.length = 0;
    await act(async () => { await view.handle.actions.refreshSessions(); });
    await flush();
    assert.equal(api.calls.some((call) => call.path === "/api/sessions/b/artifacts"), false,
      "a complete list is not re-read by every listing");
  } finally {
    await view.close();
  }
});

test("artifact-directory loads all versions in one request without per-artifact /versions calls", async () => {
  const api = backend({ directoryEndpoint: true, secondSession: true });
  const view = await mountWorkspace(api.client);
  try {
    await act(async () => { await view.handle.actions.refreshSessions(); });
    await flush();

    assert.equal(api.calls.filter((call) => call.path.endsWith("/artifact-directory")).length, 2,
      "each Session uses the single-request directory endpoint");
    assert.equal(api.calls.some((call) => call.path.endsWith("/artifacts")), false,
      "the legacy /artifacts route is not needed");
    assert.equal(api.calls.some((call) => /\/artifacts\/[^/]+\/versions$/.test(call.path)), false,
      "no per-artifact /versions fan-out occurs");
    assert.deepEqual(
      [...new Set(view.handle.state.outputs.map((output) => output.artifact.id))].sort(),
      ["report-1", "upload-1", "upload-b"],
      "all turn and uploaded artifacts across Sessions are listed",
    );
    assert.equal(view.handle.state.artifactsLoading, false, "loading clears once reads settle");
  } finally {
    await view.close();
  }
});

test("missing artifact-directory route falls back once per ApiClient and handles loading state", async () => {
  const api = backend({ secondSession: true });
  const origRequest = api.client.request.bind(api.client);
  let pendingResolve: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { pendingResolve = resolve; });
  api.client.request = (async <T,>(path: string, init?: RequestInit): Promise<T> => {
    if (path.endsWith("/artifact-outputs")) await gate;
    return origRequest(path, init);
  }) as ApiClient["request"];

  const view = await mountWorkspace(api.client);
  try {
    await act(async () => { await view.handle.actions.refreshSessions(); });
    assert.equal(view.handle.state.artifactsLoading, true,
      "artifactsLoading stays true while Session artifact reads are in flight");

    await act(async () => {
      pendingResolve?.();
      await gate;
    });
    await flush();

    assert.equal(view.handle.state.artifactsLoading, false,
      "artifactsLoading clears after all Session artifact reads finish");
    assert.equal(api.calls.filter((call) => call.path.endsWith("/artifact-directory")).length, 1,
      "a 404 Not found disables the directory route for subsequent Sessions on the same client");
    assert.ok(api.calls.some((call) => call.path === "/api/sessions/a/artifacts"),
      "Session a falls back to /artifacts");
    assert.ok(api.calls.some((call) => call.path === "/api/sessions/b/artifacts"),
      "Session b goes directly to /artifacts without re-probing /artifact-directory");
  } finally {
    pendingResolve?.();
    await view.close();
  }
});

test("artifact-directory 404 Session not found and 500 do not trigger fallback or disable the route", async () => {
  const { listSessionArtifactDirectory } = await import("../src/api/sessions.js");
  for (const [status, message] of [[404, "Session not found"], [500, "boom"]] as const) {
    const calls: string[] = [];
    const client = {
      request: async (path: string) => {
        calls.push(path);
        throw new ApiRequestError(message, status);
      },
    } as unknown as ApiClient;
    await assert.rejects(() => listSessionArtifactDirectory(client, "missing"), { message });
    assert.deepEqual(calls, ["/api/sessions/missing/artifact-directory"]);
  }
});
