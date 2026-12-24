import { createTest } from "../../../../test/support/tagged/compat.mjs";
import assert from "node:assert/strict";
import type { SessionDetail } from "@sciencediscovery/schema";
import { createCopyRetryScope } from "./copy-retry-scope.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
const source: Pick<SessionDetail, "id" | "projectId" | "researchSnapshot"> = {
  id: "member-a", projectId: "project-a",
  researchSnapshot: {
    operationId: "import-a", packageChecksum: "a".repeat(64), state: "ready",
    role: "imported_snapshot", sessionIds: ["member-a", "member-b"], continuationAvailable: true,
    createdAt: "2026-12-23T00:00:00Z",
  },
};

test("a copy retry namespace survives a detail reload but never crosses imports, members, projects or server instances", () => {
  const key = createCopyRetryScope();
  const value = key(source);
  assert.match(value!, /^[a-f0-9]{64}$/);
  assert.equal(key(structuredClone(source)), value);
  for (const other of [key({ ...source, id: "member-b" }), key({ ...source, projectId: "project-b" }),
    key({ ...source, researchSnapshot: { ...source.researchSnapshot!, operationId: "import-b" } }),
    createCopyRetryScope()(source)]) {
    assert.ok(other);
    assert.notEqual(other, value);
  }
  assert.ok(!("copyRetryScope" in source));
});

test("an ordinary session, a copy and an unavailable or incomplete import do not advertise retry scope", () => {
  const key = createCopyRetryScope();
  assert.equal(key({ ...source, researchSnapshot: undefined }), undefined);
  for (const change of [{ role: "research_copy" }, { state: "failed" }, { state: "importing" },
    { continuationAvailable: false }, { operationId: "" }] as const) {
    assert.equal(key({ ...source, researchSnapshot: { ...source.researchSnapshot!, ...change } }), undefined);
  }
});
