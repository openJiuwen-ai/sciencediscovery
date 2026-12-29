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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
// The runner compiles JSX with the classic runtime.
import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import type {
  ComposerReference,
  MemoryGraphNode,
  ScientificArtifact,
  ScientificArtifactVersion,
} from "../src/api/types.js";
import { TEXT } from "../src/text.js";
import { MemoryCardContent } from "../src/views/MemoryCardDialog.js";

// The card's dialog helpers touch document; the unit layer has no DOM.
const documentStub = {
  activeElement: null as unknown,
  addEventListener() {},
  removeEventListener() {},
};
Object.defineProperty(globalThis, "document", { configurable: true, value: documentStub });

const SESSION = "source-session";
const CREATED_AT = "2026-12-29T01:00:00.000Z";

const EVIDENCE = {
  createdAt: CREATED_AT,
  excerpt: "Cited source file claim",
  extra: {
    confidence: "high",
    content: "The cited source file supports this claim.",
    evidence_type: "measurement",
    locator: "Table 1",
  },
  id: "evidence-1",
  label: "Evidence" as const,
  sessionId: SESSION,
};

const REFERENCE: ComposerReference = {
  id: EVIDENCE.id,
  kind: "evidence",
  label: "evidence1",
  sessionId: SESSION,
};

interface ContentEntry {
  body: string;
  contentType: string;
}

interface PreviewFixture {
  artifacts?: ScientificArtifact[];
  artifactContents?: Record<string, ContentEntry>;
  sourceFile: MemoryGraphNode;
  versions?: Record<string, ScientificArtifactVersion[]>;
  workspaceFiles?: Record<string, ContentEntry>;
}

interface Call {
  path: string;
  body?: string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sourceFile(extra: Record<string, unknown>): MemoryGraphNode {
  return {
    extra: { name: "data.csv", path: "data.csv", ...extra },
    id: `source_file:session:${SESSION}:data.csv`,
    label: "SourceFile",
  };
}

function artifact(id: string, name: string): ScientificArtifact {
  return {
    createdAt: CREATED_AT,
    createdInSessionId: SESSION,
    createdInSessionTitle: "Source session",
    currentVersion: 2,
    id,
    kind: "dataset",
    logicalName: name,
    name,
    origin: "user_upload",
    projectId: "project-1",
    sessionId: SESSION,
    updatedAt: CREATED_AT,
  };
}

function version(
  artifactId: string,
  number: number,
  id: string,
  contentHash: string,
  mediaType = "text/csv",
): ScientificArtifactVersion {
  return {
    artifactId,
    content: { hash: contentHash, size: 20 },
    createdAt: CREATED_AT,
    executionRunIds: [],
    id,
    inputArtifactVersionIds: [],
    mediaType,
    projectId: "project-1",
    sessionId: SESSION,
    version: number,
  };
}

function previewClient(fixture: PreviewFixture): { calls: Call[]; client: ApiClient } {
  const calls: Call[] = [];
  const client = {
    request: async (path: string, init?: RequestInit) => {
      const body = init?.body === undefined ? undefined : String(init.body);
      calls.push({ body, path });
      if (path === "/api/memory/query/by-node-type") {
        return { hits: [EVIDENCE], total: 1, truncated: false };
      }
      if (path === "/api/memory/query/chain") {
        return {
          edges: [{ source: fixture.sourceFile.id, target: EVIDENCE.id, type: "extracts" }],
          nodes: [EVIDENCE, fixture.sourceFile],
          total: 2,
          truncated: false,
        };
      }
      if (path === `/api/sessions/${SESSION}/artifacts`) {
        return fixture.artifacts ?? [];
      }
      const versions = /^\/api\/sessions\/[^/]+\/artifacts\/([^/]+)\/versions$/.exec(path);
      if (versions !== null) {
        return fixture.versions?.[versions[1]!] ?? [];
      }
      throw new Error(`unmocked ${path}`);
    },
    fetchStream: async (path: string) => {
      calls.push({ path });
      const versionContent = /^\/api\/sessions\/[^/]+\/artifact-versions\/([^/]+)\/content$/.exec(path);
      if (versionContent !== null) {
        const entry = fixture.artifactContents?.[versionContent[1]!];
        if (entry === undefined) throw new ApiRequestError("Artifact version not found", 404);
        return new Response(entry.body, {
          headers: { "content-type": entry.contentType },
          status: 200,
        });
      }
      const workspaceFile = /^\/api\/sessions\/[^/]+\/file\?path=([^&]+)$/.exec(path);
      if (workspaceFile !== null) {
        const wanted = decodeURIComponent(workspaceFile[1]!);
        const entry = fixture.workspaceFiles?.[wanted];
        if (entry === undefined) throw new ApiRequestError("Workspace file not found", 404);
        return new Response(entry.body, {
          headers: { "content-type": entry.contentType },
          status: 200,
        });
      }
      throw new Error(`unmocked ${path}`);
    },
  };
  return { calls, client: client as unknown as ApiClient };
}

function markup(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON());
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 8; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

interface CapturedObjectUrls {
  blobs: Map<string, Blob>;
  restore: () => void;
}

function captureObjectUrls(): CapturedObjectUrls {
  const blobs = new Map<string, Blob>();
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  let sequence = 0;
  URL.createObjectURL = (blob: Blob | MediaSource): string => {
    const url = `blob:evidence-preview-${sequence}`;
    sequence += 1;
    blobs.set(url, blob as Blob);
    return url;
  };
  URL.revokeObjectURL = () => {};
  return {
    blobs,
    restore: () => {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    },
  };
}

async function mountProvenance(fixture: PreviewFixture): Promise<{
  calls: Call[];
  renderer: ReactTestRenderer;
}> {
  const { calls, client } = previewClient(fixture);
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(
      <MemoryCardContent
        client={client}
        onClose={() => {}}
        onOpenSettings={() => {}}
        reference={REFERENCE}
        sessionId={SESSION}
      />,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const provenance = renderer!.root.findAllByType("button")
    .find((candidate) => candidate.children.join("") === TEXT.memory.provenanceTab);
  assert.ok(provenance, "the card offers the provenance tab");
  await act(async () => {
    provenance!.props.onClick();
  });
  await settle();
  return { calls, renderer: renderer! };
}

async function previewText(renderer: ReactTestRenderer, blobs: Map<string, Blob>): Promise<string> {
  const url = markup(renderer).match(/blob:evidence-preview-\d+/u)?.[0];
  assert.ok(url, "the preview rendered a blob URL");
  const blob = blobs.get(url);
  assert.ok(blob, "the blob URL names a captured preview blob");
  return blob.text();
}

describe("Evidence source-file preview snapshot semantics", () => {
  const V1 = "id,value\n1,cited\n";
  const V2 = "id,value\n2,latest\n";
  const HASH_V1 = sha256(V1);
  const HASH_V2 = sha256(V2);

  it("shows the cited artifact version and a snapshot label when a newer version exists", async () => {
    const urls = captureObjectUrls();
    const { calls, renderer } = await mountProvenance({
      artifacts: [artifact("artifact-data", "data.csv")],
      artifactContents: {
        "data-v1": { body: V1, contentType: "text/csv" },
        "data-v2": { body: V2, contentType: "text/csv" },
      },
      sourceFile: sourceFile({ content_hash: HASH_V1 }),
      versions: {
        "artifact-data": [
          version("artifact-data", 1, "data-v1", HASH_V1),
          version("artifact-data", 2, "data-v2", HASH_V2),
        ],
      },
      workspaceFiles: { "data.csv": { body: V2, contentType: "text/csv" } },
    });
    try {
      const text = markup(renderer);
      assert.ok(text.includes(TEXT.memory.evidenceSource.snapshotNotice), "the snapshot indicator is shown");
      assert.ok(!text.includes(TEXT.memory.evidenceSource.latestNotice), "the latest indicator is not shown");
      assert.equal(await previewText(renderer, urls.blobs), V1, "the cited v1 bytes are previewed, not v2");
      assert.ok(calls.some((call) => call.path.endsWith("/artifact-versions/data-v1/content")));
      assert.ok(!calls.some((call) => call.path.endsWith("/artifact-versions/data-v2/content")));
    } finally {
      await act(async () => { renderer.unmount(); });
      urls.restore();
    }
  });

  it("shows unchanged workspace bytes as the cited snapshot when their SHA-256 matches", async () => {
    const urls = captureObjectUrls();
    const { calls, renderer } = await mountProvenance({
      sourceFile: sourceFile({ content_hash: HASH_V1 }),
      workspaceFiles: { "data.csv": { body: V1, contentType: "text/csv" } },
    });
    try {
      const text = markup(renderer);
      assert.ok(text.includes(TEXT.memory.evidenceSource.snapshotNotice), "the snapshot indicator is shown");
      assert.ok(!text.includes(TEXT.memory.evidenceSource.latestNotice), "the latest indicator is not shown");
      assert.equal(await previewText(renderer, urls.blobs), V1, "the matching workspace snapshot bytes are previewed");
      assert.ok(calls.some((call) => call.path.includes("/file?path=data.csv")));
    } finally {
      await act(async () => { renderer.unmount(); });
      urls.restore();
    }
  });

  it("normalizes sha256: prefix and uppercase hex when matching the cited artifact version", async () => {
    const urls = captureObjectUrls();
    const { calls, renderer } = await mountProvenance({
      artifacts: [artifact("artifact-data", "data.csv")],
      artifactContents: {
        "data-v1": { body: V1, contentType: "text/csv" },
        "data-v2": { body: V2, contentType: "text/csv" },
      },
      sourceFile: sourceFile({ content_hash: `sha256:${HASH_V1.toUpperCase()}` }),
      versions: {
        "artifact-data": [
          version("artifact-data", 1, "data-v1", HASH_V1),
          version("artifact-data", 2, "data-v2", HASH_V2),
        ],
      },
      workspaceFiles: { "data.csv": { body: V2, contentType: "text/csv" } },
    });
    try {
      const text = markup(renderer);
      assert.ok(text.includes(TEXT.memory.evidenceSource.snapshotNotice), "the snapshot indicator is shown");
      assert.ok(!text.includes(TEXT.memory.evidenceSource.latestNotice), "the latest indicator is not shown");
      assert.equal(await previewText(renderer, urls.blobs), V1, "the cited v1 artifact bytes are previewed");
      assert.ok(calls.some((call) => call.path.endsWith("/artifact-versions/data-v1/content")));
      assert.ok(!calls.some((call) => call.path.endsWith("/artifact-versions/data-v2/content")));
    } finally {
      await act(async () => { renderer.unmount(); });
      urls.restore();
    }
  });

  it("labels the latest view when the workspace file changed and no cited snapshot resolves", async () => {
    const urls = captureObjectUrls();
    const { renderer } = await mountProvenance({
      sourceFile: sourceFile({ content_hash: HASH_V1 }),
      workspaceFiles: { "data.csv": { body: V2, contentType: "text/csv" } },
    });
    try {
      const text = markup(renderer);
      assert.ok(text.includes(TEXT.memory.evidenceSource.latestNotice), "the latest/drift indicator is shown");
      assert.ok(!text.includes(TEXT.memory.evidenceSource.snapshotNotice), "the snapshot indicator is not shown");
      assert.equal(await previewText(renderer, urls.blobs), V2, "the current workspace bytes are shown explicitly as latest");
    } finally {
      await act(async () => { renderer.unmount(); });
      urls.restore();
    }
  });

  it("labels the latest artifact version when the cited hash matches no version", async () => {
    const urls = captureObjectUrls();
    const { calls, renderer } = await mountProvenance({
      artifacts: [artifact("artifact-data", "data.csv")],
      artifactContents: { "data-v2": { body: V2, contentType: "text/csv" } },
      sourceFile: sourceFile({ content_hash: HASH_V1 }),
      versions: { "artifact-data": [version("artifact-data", 2, "data-v2", HASH_V2)] },
      workspaceFiles: { "data.csv": { body: V2, contentType: "text/csv" } },
    });
    try {
      const text = markup(renderer);
      assert.ok(text.includes(TEXT.memory.evidenceSource.latestNotice), "the latest/drift indicator is shown");
      assert.ok(!text.includes(TEXT.memory.evidenceSource.snapshotNotice), "the snapshot indicator is not shown");
      assert.equal(await previewText(renderer, urls.blobs), V2);
      assert.ok(calls.some((call) => call.path.endsWith("/artifact-versions/data-v2/content")));
    } finally {
      await act(async () => { renderer.unmount(); });
      urls.restore();
    }
  });

  it("labels latest content when a legacy SourceFile has no recorded content_hash", async () => {
    const urls = captureObjectUrls();
    const { renderer } = await mountProvenance({
      sourceFile: sourceFile({}),
      workspaceFiles: { "data.csv": { body: V2, contentType: "text/csv" } },
    });
    try {
      const text = markup(renderer);
      assert.ok(text.includes(TEXT.memory.evidenceSource.latestNotice), "an unverifiable snapshot is labeled latest");
      assert.ok(!text.includes(TEXT.memory.evidenceSource.snapshotNotice));
      assert.equal(await previewText(renderer, urls.blobs), V2);
    } finally {
      await act(async () => { renderer.unmount(); });
      urls.restore();
    }
  });

  it("reports a missing source when neither cited snapshot nor current bytes exist", async () => {
    const urls = captureObjectUrls();
    const { renderer } = await mountProvenance({
      sourceFile: sourceFile({ content_hash: HASH_V1 }),
    });
    try {
      const text = markup(renderer);
      assert.ok(text.includes(TEXT.memory.evidenceSource.fileMissing("data.csv")), "the missing-source copy is shown");
      assert.ok(!text.includes("blob:evidence-preview-"), "no stale or empty bytes are previewed");
      assert.ok(!text.includes(TEXT.memory.evidenceSource.snapshotNotice));
    } finally {
      await act(async () => { renderer.unmount(); });
      urls.restore();
    }
  });
});
