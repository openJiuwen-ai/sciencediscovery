// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { ReportReferenceBuffer } from "./report-references.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

test("publication snapshots are non-destructive and replay only for the published artifact", () => {
  const buffer = new ReportReferenceBuffer();
  const reference = { id: "ev-1", kind: "evidence" as const, label: "evidence1" };
  buffer.addReference("main", reference);
  buffer.addReference("main", reference);
  buffer.addClaim("main", "claim-1");
  buffer.addClaim("main", "claim-1");
  const childReference = { id: "child-ev-1", kind: "evidence" as const, label: "evidence1" };
  buffer.addReference("child", childReference);
  buffer.addClaim("child", "child-claim");
  const failed = buffer.snapshot("main");
  assert.ok(failed.references[0]);
  failed.references[0].id = "tampered";
  assert.deepEqual(buffer.snapshot("main").references, [reference], "a failed/modified snapshot cannot consume or mutate pending state");
  const firstPublication = buffer.snapshot("main");
  firstPublication.commit("artifact-1"); firstPublication.commit("artifact-1");
  // The pending view is empty, but a revision of the same artifact can replay
  // the reservations bound by its first successful publication.
  assert.deepEqual(buffer.snapshot("main").references, []);
  assert.deepEqual(buffer.snapshot("main").claimIds, []);
  const revision = buffer.snapshot("main", "artifact-1");
  assert.deepEqual(revision.references, [reference]);
  assert.deepEqual(revision.claimIds, ["claim-1"]);
  // Another report or a new artifact must not inherit artifact-1's citations.
  assert.deepEqual(buffer.snapshot("main", "artifact-2").references, []);
  assert.deepEqual(buffer.snapshot("main", "artifact-2").claimIds, []);
  // Entries appended after the first snapshot are visible to a new artifact,
  // while artifact-1's bound entries remain scoped to artifact-1.
  buffer.addReference("main", { id: "ev-2", kind: "evidence", label: "evidence2" });
  buffer.addClaim("main", "claim-2");
  const secondPublication = buffer.snapshot("main", "artifact-2");
  assert.deepEqual(secondPublication.references.map(ref => ref.label), ["evidence2"]);
  assert.deepEqual(secondPublication.claimIds, ["claim-2"]);
  secondPublication.commit("artifact-2");
  assert.deepEqual(buffer.snapshot("main", "artifact-1").references, [reference]);
  assert.deepEqual(buffer.snapshot("main", "artifact-1").claimIds, ["claim-1"]);
  assert.deepEqual(buffer.snapshot("main", "artifact-2").references.map(ref => ref.label), ["evidence2"]);
  assert.deepEqual(buffer.snapshot("main", "artifact-2").claimIds, ["claim-2"]);
  // Execution contexts stay isolated.
  assert.deepEqual(buffer.snapshot("child").references, [childReference]);
  assert.deepEqual(buffer.snapshot("child").claimIds, ["child-claim"]);
  assert.deepEqual(buffer.snapshot().references, [childReference]);
});

test("the same reference and claim can be reserved again for a later artifact", () => {
  const buffer = new ReportReferenceBuffer();
  const reference = { id: "ev-1", kind: "evidence" as const, label: "evidence1" };
  const first = buffer.snapshot("main");
  assert.deepEqual(first.references, []);
  buffer.addReference("main", reference);
  buffer.addClaim("main", "claim-1");
  buffer.addReference("main", reference);
  buffer.addClaim("main", "claim-1");
  const firstPublication = buffer.snapshot("main");
  assert.equal(firstPublication.references.length, 1);
  assert.deepEqual(firstPublication.claimIds, ["claim-1"]);
  firstPublication.commit("artifact-1");
  assert.deepEqual(buffer.snapshot("main").references, [], "binding consumes pending reservations");
  // Re-declaring the same evidence and claim for another report artifact must
  // create fresh pending reservations for that artifact.
  buffer.addReference("main", reference);
  buffer.addClaim("main", "claim-1");
  const secondPublication = buffer.snapshot("main", "artifact-2");
  assert.deepEqual(secondPublication.references, [reference]);
  assert.deepEqual(secondPublication.claimIds, ["claim-1"]);
  secondPublication.commit("artifact-2");
  assert.deepEqual(buffer.snapshot("main", "artifact-1").references, [reference]);
  assert.deepEqual(buffer.snapshot("main", "artifact-1").claimIds, ["claim-1"]);
  assert.deepEqual(buffer.snapshot("main", "artifact-2").references, [reference]);
  assert.deepEqual(buffer.snapshot("main", "artifact-2").claimIds, ["claim-1"]);
  assert.deepEqual(buffer.snapshot("main").references, []);
});

test("revision snapshots filter replayed reservations by the aliases still in the body", () => {
  const buffer = new ReportReferenceBuffer();
  const first = { id: "ev-1", kind: "evidence" as const, label: "evidence1" };
  const second = { id: "ev-2", kind: "evidence" as const, label: "evidence2" };
  buffer.addReference("main", first);
  buffer.addReference("main", second);
  buffer.addClaim("main", "claim-1", ["evidence1"]);
  buffer.addClaim("main", "claim-2", ["evidence2"]);
  const publication = buffer.snapshot("main");
  publication.commit("artifact-1");
  const revised = buffer.snapshot("main", "artifact-1", new Set(["Evidence1"]));
  assert.deepEqual(revised.references, [first]);
  assert.deepEqual(revised.claimIds, ["claim-1"]);
  // Pending reservations for the revision are still published even though the
  // body filter only trims entries replayed from the artifact's prior version.
  const third = { id: "ev-3", kind: "evidence" as const, label: "evidence3" };
  buffer.addReference("main", third);
  buffer.addClaim("main", "claim-3", ["evidence3"]);
  const withPending = buffer.snapshot("main", "artifact-1", new Set(["evidence1"]));
  assert.deepEqual(withPending.references.map(ref => ref.label), ["evidence1", "evidence3"]);
  assert.deepEqual(withPending.claimIds, ["claim-1", "claim-3"]);
});
