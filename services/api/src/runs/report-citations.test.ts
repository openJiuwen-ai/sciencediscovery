// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import { createTest } from "../../../../test/support/tagged/compat.mjs";
import { reportCitationOmissionInstruction } from "./report-citations.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

for (const [kind, body] of [
  ["markdown", "A sourced finding. [Paper](https://example.org/paper)"],
  ["report", "A finding [1].\n\n[1]: https://example.org/paper"],
  ["latex", "A finding \\cite{paper}."],
  ["markdown", "Source: https://doi.org/10.1234/example"],
] as const) {
  test(`sourced ${kind} report with no platform labels receives a repair reminder: ${body}`, () => {
    const instruction = reportCitationOmissionInstruction(kind, body, 0);
    assert.match(instruction ?? "", /declare_evidence.*declare_claim/);
    assert.match(instruction ?? "", /WebPage with full text already stored in the graph/);
    assert.match(instruction ?? "", /cites_dbrecord_aliases/);
    assert.match(instruction ?? "", /Do not fabricate/);
    assert.match(instruction ?? "", /rather than repeatedly republishing/);
  });
}

test("ordinary outputs and reports with existing citation state do not receive the omission reminder", () => {
  assert.equal(reportCitationOmissionInstruction("markdown", "# Analysis\nThe mean is 4.", 0), undefined);
  assert.equal(reportCitationOmissionInstruction("markdown", "Read [local instructions](notes.md).", 0), undefined);
  assert.equal(reportCitationOmissionInstruction("json", '{"url":"https://example.org"}', 0), undefined);
  const body = "Supported finding [Paper](https://example.org/paper).";
  assert.equal(reportCitationOmissionInstruction("markdown", body, 0, false), undefined,
    "Do not request graph declarations when the service or this agent's citation capability is disabled");
  assert.equal(reportCitationOmissionInstruction("markdown", body, 1), undefined);
  assert.equal(reportCitationOmissionInstruction("markdown", body + " [evidence1]", 0), undefined,
    "Existing orphan-label reconciliation handles this case");
});
