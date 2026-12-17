// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { CasStore } from "@sciencediscovery/cas";
import type { PaperAcquisition } from "@sciencediscovery/schema";

import { ReviewerPaperEvidenceGateway } from "./paper-evidence-gateway.js";

test("Reviewer Paper evidence gateway reads only matching Session CAS-pinned full text and tables", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviewer-paper-evidence-"));
  try {
    const cas = new CasStore(root, "data");
    const fulltext = await cas.put("Methods: patients were enrolled prospectively.");
    const table = await cas.put("group,n,response\nA,10,42%\n");
    const acquisition: PaperAcquisition = {
      connectorId: "pubmed",
      createdAt: "2026-09-09T00:00:00.000Z",
      extraction: {
        generatedAt: "2026-09-09T00:00:00.000Z", images: [], inputSha256: "a".repeat(64), limits: {}, pageCount: 1,
        pages: [], parser: "test", pdfBytes: 1, schemaVersion: 1,
        tables: [{ bbox: [], columns: 3, csvPath: "table-1.csv", page: 4, rows: 2 }],
        textCharacters: 48, textPath: "fulltext.md", warnings: [],
      },
      id: "paper-1", identifier: "pmid:12345678", license: "test", manifest: { hash: "b".repeat(64), size: 1 },
      manifestPath: "papers/paper-1/analysis/manifest.json", pdf: { hash: "c".repeat(64), size: 1 }, pdfPath: "papers/paper-1/source.pdf",
      sessionId: "session-1", sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/12345678/", status: "succeeded", title: "Example",
    };
    const revisions = new Map([
      ["papers/paper-1/analysis/fulltext.md", { contentHash: fulltext.hash, originMeta: { paperId: "paper-1" } }],
      ["papers/paper-1/analysis/table-1.csv", { contentHash: table.hash, originMeta: { paperId: "paper-1" } }],
    ]);
    const gateway = new ReviewerPaperEvidenceGateway({
      dataDir: root,
      getWorkspaceFileProvenance: (_sessionId: string, path: string) => {
        const currentRevision = revisions.get(path);
        return currentRevision ? { currentRevision } : undefined;
      },
      listPaperAcquisitions: async (sessionId: string) => sessionId === "session-1" ? [acquisition] : [],
    } as never);

    const materials = await gateway.resolveCitation("session-1", {
      key: "pmid:12345678", label: "PMID: 12345678", reference: "PMID: 12345678",
    });
    assert.deepEqual(materials.map((item) => item.evidenceLevel), ["E2", "E3", "E3", "E3"]);
    assert.equal(materials[0]?.content, "Methods: patients were enrolled prospectively.");
    assert.deepEqual(materials[3]?.locator, { column: "response", page: 4, row: "2", table: "table-1" });
    assert.deepEqual(await gateway.resolveCitation("other-session", { key: "pmid:12345678", label: "PMID", reference: "PMID" }), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Reviewer Paper evidence gateway rejects a replaced mutable workspace revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviewer-paper-evidence-"));
  try {
    const acquisition = {
      id: "paper-1", identifier: "pmid:12345678", manifestPath: "papers/paper-1/analysis/manifest.json",
      extraction: { textPath: "fulltext.md", tables: [] }, sessionId: "session-1",
    } as unknown as PaperAcquisition;
    const gateway = new ReviewerPaperEvidenceGateway({
      dataDir: root,
      getWorkspaceFileProvenance: () => ({ currentRevision: { contentHash: "a".repeat(64), originMeta: { paperId: "different-paper" } } }),
      listPaperAcquisitions: async () => [acquisition],
    } as never);
    assert.deepEqual(await gateway.resolveCitation("session-1", { key: "pmid:12345678", label: "PMID", reference: "PMID" }), []);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

function paperAcquisition(tables: Array<{ csvPath: string; page: number }>): PaperAcquisition {
  return {
    connectorId: "pubmed",
    createdAt: "2026-09-09T00:00:00.000Z",
    extraction: {
      generatedAt: "2026-09-09T00:00:00.000Z", images: [], inputSha256: "a".repeat(64), limits: {}, pageCount: 1,
      pages: [], parser: "test", pdfBytes: 1, schemaVersion: 1,
      tables: tables.map((table) => ({ ...table, bbox: [0, 0, 1, 1], columns: 1, rows: 1 })), textCharacters: 0, textPath: "fulltext.md", warnings: [],
    },
    id: "paper-1", identifier: "pmid:12345678", license: "test", manifest: { hash: "b".repeat(64), size: 1 },
    manifestPath: "papers/paper-1/analysis/manifest.json", pdf: { hash: "c".repeat(64), size: 1 },
    pdfPath: "papers/paper-1/source.pdf", sessionId: "session-1",
    sourceUrl: "https://pubmed.ncbi.nlm.nih.gov/12345678/", status: "succeeded", title: "Example",
  };
}

async function paperGatewayFor(
  root: string,
  acquisition: PaperAcquisition,
  files: Map<string, string>,
) {
  const cas = new CasStore(root, "data");
  const revisions = new Map<string, { contentHash: string; originMeta: { paperId: string } }>();
  for (const [path, content] of files) {
    const stored = await cas.put(content);
    revisions.set(path, { contentHash: stored.hash, originMeta: { paperId: acquisition.id } });
  }
  return new ReviewerPaperEvidenceGateway({
    dataDir: root,
    getWorkspaceFileProvenance: (_sessionId: string, path: string) => {
      const currentRevision = revisions.get(path);
      return currentRevision ? { currentRevision } : undefined;
    },
    listPaperAcquisitions: async (sessionId: string) => sessionId === "session-1" ? [acquisition] : [],
  } as never);
}

test("Reviewer Paper evidence gateway reads at most three tables per paper", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviewer-paper-evidence-"));
  try {
    const tables = [1, 2, 3, 4].map((index) => ({ csvPath: `table-${index}.csv`, page: index }));
    const acquisition = paperAcquisition(tables);
    const gateway = await paperGatewayFor(root, acquisition, new Map(
      tables.map((table) => [`papers/paper-1/analysis/${table.csvPath}`, "value\n1\n"]),
    ));
    const materials = await gateway.resolveCitation("session-1", { key: "pmid:12345678", label: "PMID", reference: "PMID" });
    const tablesRead = materials.filter((item) => item.sourceType === "table");
    assert.equal(tablesRead.length, 3);
    assert.deepEqual(tablesRead.map((item) => item.locator.table), ["table-1", "table-2", "table-3"]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Reviewer Paper evidence gateway caps issued table cells per paper", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviewer-paper-evidence-"));
  try {
    const header = "a,b,c,d,e";
    const rows = Array.from({ length: 10 }, (_value, index) => `${index}${index},${index}${index},${index}${index},${index}${index},${index}${index}`);
    const acquisition = paperAcquisition([{ csvPath: "table-1.csv", page: 1 }]);
    const gateway = await paperGatewayFor(root, acquisition, new Map([
      ["papers/paper-1/analysis/table-1.csv", `${header}\n${rows.join("\n")}\n`],
    ]));
    const materials = await gateway.resolveCitation("session-1", { key: "pmid:12345678", label: "PMID", reference: "PMID" });
    const cells = materials.filter((item) => item.sourceType === "table");
    assert.equal(cells.length, 32, "the issued-cell cap is 32");
    // Six full data rows (5 cells each) plus two cells of the next row.
    assert.deepEqual(cells.at(-1)?.locator, { column: "b", page: 1, row: "8", table: "table-1" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Reviewer Paper evidence gateway keeps quoted commas inside one table cell", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviewer-paper-evidence-"));
  try {
    const acquisition = paperAcquisition([{ csvPath: "table-1.csv", page: 2 }]);
    const gateway = await paperGatewayFor(root, acquisition, new Map([
      ["papers/paper-1/analysis/table-1.csv", "group,note\nA,\"response, 42%\"\n"],
    ]));
    const materials = await gateway.resolveCitation("session-1", { key: "pmid:12345678", label: "PMID", reference: "PMID" });
    const cells = materials.filter((item) => item.sourceType === "table");
    assert.equal(cells.length, 2);
    assert.equal(cells[1]?.content, "Table 1; row 2; note: response, 42%");
    assert.deepEqual(cells[1]?.locator, { column: "note", page: 2, row: "2", table: "table-1" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Reviewer Paper evidence gateway reads nothing when a recorded file is gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "reviewer-paper-evidence-"));
  try {
    const acquisition = paperAcquisition([{ csvPath: "table-1.csv", page: 1 }]);
    const gateway = new ReviewerPaperEvidenceGateway({
      dataDir: root,
      // The provenance row survives but the CAS blob it names no longer does.
      getWorkspaceFileProvenance: (_sessionId: string, path: string) => ({
        currentRevision: { contentHash: `${path.includes("fulltext") ? "d" : "e"}`.repeat(64), originMeta: { paperId: acquisition.id } },
      }),
      listPaperAcquisitions: async () => [acquisition],
    } as never);
    const materials = await gateway.resolveCitation("session-1", { key: "pmid:12345678", label: "PMID", reference: "PMID" });
    assert.deepEqual(materials, [], "an unreadable recording is unavailable, not a crash");
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
