// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

import test from "node:test";
import assert from "node:assert/strict";

import { readDeclaredArtifact, type DeclaredArtifactOutputLike } from "../e2e/declared-artifact.ts";

interface Fixture {
  contentById?: Record<string, { body?: string; status?: number }>;
  files?: string;
  outputs?: DeclaredArtifactOutputLike[];
  outputsStatus?: number;
  outputsBody?: string;
}

function declaredOutput(
  name: string,
  versionId: string,
  versionNumber = 1,
  createdAt = "2026-12-22T14:51:00.000Z",
  artifact: Record<string, unknown> = {},
): DeclaredArtifactOutputLike {
  return {
    artifact: { id: `artifact-${versionId}`, logicalName: name, name, ...artifact },
    version: { createdAt, id: versionId, mediaType: "text/markdown", turnId: "run-1", version: versionNumber },
  };
}

function fixtureFetch(fixture: Fixture) {
  const calls: Array<{ headers: Record<string, string>; path: string; url: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const path = new URL(url).pathname;
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    calls.push({ headers, path, url });
    if (path.endsWith("/files")) {
      return new Response(fixture.files ?? "[]", { status: 200 });
    }
    if (path.endsWith("/artifact-outputs")) {
      return new Response(fixture.outputsBody ?? JSON.stringify(fixture.outputs ?? []), {
        status: fixture.outputsStatus ?? 200,
      });
    }
    const contentMatch = path.match(/\/artifact-versions\/([^/]+)\/content$/u);
    if (contentMatch) {
      const versionId = decodeURIComponent(contentMatch[1]!);
      const entry = fixture.contentById?.[versionId];
      return new Response(entry?.body ?? "", { status: entry?.status ?? 404 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("declared subagent artifact succeeds when /files lists only a script and helper never requests /files", async () => {
  const scriptOnlyFiles = JSON.stringify([{ path: "generate_stat_report.py" }]);
  assert.doesNotMatch(scriptOnlyFiles, /\.md/iu, "the pre-fix /files regex assertion fails on this fixture");
  const fake = fixtureFetch({
    contentById: { "version-1": { body: "# Statistical report\n\nMean: 49.5; standard deviation: 3.4.\n", status: 200 } },
    files: scriptOnlyFiles,
    outputs: [declaredOutput("subagents/a5403942/stat-report.md", "version-1")],
  });

  const result = await readDeclaredArtifact({
    apiOrigin: "http://127.0.0.1:43210/",
    artifactName: "stat-report.md",
    fetchImpl: fake.fetchImpl,
    headers: { authorization: "Bearer local-token" },
    sessionId: "session-1",
  });

  assert.equal(result.artifactName, "subagents/a5403942/stat-report.md");
  assert.equal(result.versionId, "version-1");
  assert.match(result.content, /Statistical report/u);
  assert.deepEqual(fake.calls.map((call) => call.path), [
    "/api/sessions/session-1/artifact-outputs",
    "/api/sessions/session-1/artifact-versions/version-1/content",
  ]);
  assert.ok(fake.calls.every((call) => !call.path.endsWith("/files")), "helper must not query the workspace /files listing");
});

test("newest matching declared version is selected even when outputs arrive out of order", async () => {
  const fake = fixtureFetch({
    contentById: {
      "version-1": { body: "older report", status: 200 },
      "version-2": { body: "latest report", status: 200 },
    },
    outputs: [
      declaredOutput("stat-report.md", "version-2", 2, "2026-12-22T14:52:00.000Z"),
      declaredOutput("notes.md", "notes-1", 1, "2026-12-22T14:53:00.000Z"),
      declaredOutput("stat-report.md", "version-1", 1, "2026-12-22T14:51:00.000Z"),
    ],
  });

  const result = await readDeclaredArtifact({
    apiOrigin: "http://127.0.0.1:43210",
    artifactName: "stat-report.md",
    fetchImpl: fake.fetchImpl,
    headers: { authorization: "Bearer local-token" },
    sessionId: "session-1",
  });

  assert.equal(result.versionId, "version-2");
  assert.equal(result.versionNumber, 2);
  assert.equal(result.content, "latest report");
  assert.ok(!fake.calls.some((call) => call.path.includes("/version-1/content")));
});

test("missing declared artifact fails before requesting content", async () => {
  const fake = fixtureFetch({
    contentById: { "other-1": { body: "# Other", status: 200 } },
    outputs: [declaredOutput("other-report.md", "other-1")],
  });

  await assert.rejects(
    readDeclaredArtifact({
      apiOrigin: "http://127.0.0.1:43210",
      artifactName: "stat-report.md",
      fetchImpl: fake.fetchImpl,
      headers: { authorization: "Bearer local-token" },
      sessionId: "session-1",
    }),
    /Declared artifact stat-report\.md was not found/u,
  );
  assert.ok(!fake.calls.some((call) => call.path.includes("/content")));
});

test("non-OK artifact list and non-OK content responses fail loudly", async () => {
  const listFailure = fixtureFetch({ outputsStatus: 500 });
  await assert.rejects(
    readDeclaredArtifact({
      apiOrigin: "http://127.0.0.1:43210",
      artifactName: "stat-report.md",
      fetchImpl: listFailure.fetchImpl,
      headers: { authorization: "Bearer local-token" },
      sessionId: "session-1",
    }),
    /Failed to list declared artifacts.*HTTP 500/u,
  );

  const contentFailure = fixtureFetch({
    contentById: { "version-1": { body: "missing", status: 404 } },
    outputs: [declaredOutput("stat-report.md", "version-1")],
  });
  await assert.rejects(
    readDeclaredArtifact({
      apiOrigin: "http://127.0.0.1:43210",
      artifactName: "stat-report.md",
      fetchImpl: contentFailure.fetchImpl,
      headers: { authorization: "Bearer local-token" },
      sessionId: "session-1",
    }),
    /content request failed: HTTP 404/u,
  );
});

test("empty or whitespace-only declared content fails", async () => {
  for (const body of ["", " \n\t  "]) {
    const fake = fixtureFetch({
      contentById: { "version-1": { body, status: 200 } },
      outputs: [declaredOutput("stat-report.md", "version-1")],
    });
    await assert.rejects(
      readDeclaredArtifact({
        apiOrigin: "http://127.0.0.1:43210",
        artifactName: "stat-report.md",
        fetchImpl: fake.fetchImpl,
        headers: { authorization: "Bearer local-token" },
        sessionId: "session-1",
      }),
      /content is empty/u,
    );
  }
});

test("unrelated names such as stat-report.md.bak and my-stat-report.md do not match", async () => {
  const fake = fixtureFetch({
    contentById: {
      "bak-1": { body: "# Not the declared report", status: 200 },
      "bak-2": { body: "# Not the declared report either", status: 200 },
      "prefix-1": { body: "# Wrong artifact", status: 200 },
    },
    outputs: [
      declaredOutput("stat-report.md.bak", "bak-1"),
      declaredOutput("reports/stat-report.md.bak", "bak-2"),
      declaredOutput("my-stat-report.md", "prefix-1"),
    ],
  });

  await assert.rejects(
    readDeclaredArtifact({
      apiOrigin: "http://127.0.0.1:43210",
      artifactName: "stat-report.md",
      fetchImpl: fake.fetchImpl,
      headers: { authorization: "Bearer local-token" },
      sessionId: "session-1",
    }),
    /Declared artifact stat-report\.md was not found/u,
  );
  assert.ok(!fake.calls.some((call) => call.path.includes("/content")));
});

test("auth and custom headers are forwarded to both packaged client API requests", async () => {
  const headers = { authorization: "Bearer packaged-token", "x-e2e-case": "j5" };
  const fake = fixtureFetch({
    contentById: { "version-1": { body: "# Report", status: 200 } },
    outputs: [declaredOutput("stat-report.md", "version-1", 1, "2026-12-22T14:51:00.000Z", {
      logicalName: "subagents/a5403942/stat-report.md",
      name: "subagents/a5403942/stat-report.md",
    })],
  });

  await readDeclaredArtifact({
    apiOrigin: "http://127.0.0.1:43210",
    artifactName: "stat-report.md",
    fetchImpl: fake.fetchImpl,
    headers,
    sessionId: "session-1",
  });

  assert.equal(fake.calls.length, 2);
  for (const call of fake.calls) {
    assert.equal(call.headers.authorization, "Bearer packaged-token");
    assert.equal(call.headers["x-e2e-case"], "j5");
  }
});
