// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { ArtifactPublicationError } from "@sciencediscovery/workspace";
import { assertReportCitationContract } from "./report-citations.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

for (const [kind, body] of [
  ["markdown", "A finding. [Paper](https://example.org/paper)"],
  ["report", "A finding [1].\n\n[1]: https://example.org/paper"],
  ["latex", "A finding \\cite{paper}."],
  ["markdown", "Source: https://doi.org/10.1234/example"],
] as const) {
  test(`sourced ${kind} report requires platform aliases before publication: ${body}`, () => {
    assert.throws(() => assertReportCitationContract(kind, body, [], true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_REQUIRED");
      assert.equal(error.failure.retryable, true);
      assert.match(error.failure.guidance, /Do not fabricate/);
      return true;
    });
    // Unused references cannot satisfy a sourced report's inline citation contract.
    assert.throws(() => assertReportCitationContract(kind, body, [{ id: "ev-1", kind: "evidence", label: "evidence1" }], true));
  });
}

test("every platform alias must resolve with its expected kind and a nonempty id", () => {
  for (const references of [[], [{ id: "", kind: "evidence" as const, label: "evidence2" }],
    [{ id: "wrong", kind: "artifact" as const, label: "evidence2" }]]) {
    assert.throws(() => assertReportCitationContract("markdown", "Claim [evidence2].", references, true), error => {
      assert.ok(error instanceof ArtifactPublicationError);
      assert.equal(error.failure.code, "ARTIFACT_CITATION_UNRESOLVED");
      assert.deepEqual(error.failure.missingAliases, ["evidence2"]);
      return true;
    });
  }
  assert.throws(() => assertReportCitationContract("markdown", "[evidence1] and [evidence2]", [
    { id: "ev-1", kind: "evidence", label: "evidence1" },
  ], true), /no matching registered reference/);
  assert.doesNotThrow(() => assertReportCitationContract("markdown", "Claim [evidence1] [dbrecord1]. [Paper](https://example.org)", [
    { id: "ev-1", kind: "evidence", label: "evidence1" }, { id: "uniprot:P12345", kind: "dbrecord", label: "dbrecord1" },
  ], true));
});

test("plain outputs, fenced examples and disabled citation capabilities remain publishable", () => {
  for (const body of ["# Results\nThe mean is 4.", "Read [local instructions](notes.md).",
    "Example:\n```md\n[Paper](https://example.org) [evidence1]\n```\n",
    "Use `[evidence1]` or ``[dbrecord1]`` as syntax examples."]) {
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true));
  }
  assert.doesNotThrow(() => assertReportCitationContract("json", '{"url":"https://example.org"}', [], true));
  assert.doesNotThrow(() => assertReportCitationContract("markdown", "[Paper](https://example.org)", [], false));
});

test("one registered alias does not cover another source-cited paragraph", () => {
  assert.throws(() => assertReportCitationContract("markdown",
    "Supported finding [evidence1]. [Paper](https://example.org/one)\n\nUnregistered finding [2].",
    [{ id: "ev-1", kind: "evidence", label: "evidence1" }], true), /each source-cited paragraph/u);
  assert.doesNotThrow(() => assertReportCitationContract("markdown",
    "Finding [1] [evidence1].\n\n## References\n\n[1] Paper. https://doi.org/10.1234/example",
    [{ id: "ev-1", kind: "evidence", label: "evidence1" }], true));
});

test("indented and longer closing fences remain code examples", () => {
  for (const body of ["   ```md\n[Paper](https://example.org) [evidence1]\n   ````\n", "~~~md\nClaim [1]\n~~~~\n"]) {
    assert.doesNotThrow(() => assertReportCitationContract("markdown", body, [], true));
  }
});

test("a numeric index without a bibliography is not by itself a literature citation", () => {
  assert.doesNotThrow(() => assertReportCitationContract("markdown", "The nonzero component is x[1].", [], true));
});
