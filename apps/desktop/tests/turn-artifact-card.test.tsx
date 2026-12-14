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
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself is built with the automatic one.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { SessionArtifactOutput } from "../src/api/types.js";
import { turnArtifactsByRun, turnLineage } from "../src/app/turn-artifacts.js";
import { TEXT } from "../src/text.js";
import { TurnArtifactStrip } from "../src/views/TurnArtifactStrip.js";

const LINEAGE = turnLineage(["run-1", "run-2"], []);

function output(over: { artifactId: string; declaredAt: string; kind: SessionArtifactOutput["artifact"]["kind"]; name: string; description?: string }): SessionArtifactOutput {
  const { artifactId } = over;
  return {
    artifact: {
      createdAt: over.declaredAt,
      createdInSessionId: "s1",
      createdInSessionTitle: "Session",
      currentVersion: 1,
      description: over.description,
      id: artifactId,
      kind: over.kind,
      logicalName: artifactId,
      name: over.name,
      origin: "llm_declared",
      projectId: "p1",
      sessionId: "s1",
    },
    version: {
      artifactId,
      content: { hash: `hash-${artifactId}`, size: 472 },
      createdAt: over.declaredAt,
      executionRunIds: [`exec-${artifactId}`],
      id: `${artifactId}-v1`,
      inputArtifactVersionIds: [],
      mediaType: "text/markdown",
      projectId: "p1",
      sessionId: "s1",
      turnId: "run-1",
      version: 1,
    },
  } as SessionArtifactOutput;
}

function strip(outputs: SessionArtifactOutput[]): string {
  return renderToStaticMarkup(
    <TurnArtifactStrip artifacts={turnArtifactsByRun(outputs, LINEAGE).get("run-1")} onPreviewArtifact={() => undefined} />,
  );
}

const RECORD = output({ artifactId: "record", declaredAt: "2026-11-19T10:00:01.000Z", kind: "markdown", name: "分析过程记录.md" });
const SUMMARY = output({ artifactId: "summary", declaredAt: "2026-11-19T10:00:02.000Z", kind: "report", name: "分析结果摘要.txt" });

test("a card shows the file's name, kind, version and size, and its label repeats them (#2392)", () => {
  const html = strip([RECORD]);

  assert.match(html, /class="turn-artifact-name">分析过程记录\.md</);
  const facts = `${TEXT.turnArtifacts.kinds.markdown} · ${TEXT.turnArtifacts.version(1)} · 472 B`;
  // The card is what names the revision it opens, so the second line carries
  // the kind, the version and the size.
  assert.ok(html.includes(`class="turn-artifact-facts">${facts}<`), html.slice(0, 700));
  // The label a screen reader or a tooltip gets names the same facts.
  assert.ok(html.includes(`aria-label="分析过程记录.md · ${facts}"`), html.slice(0, 400));
});

test("a card carries the mark of its file's type (#2392)", () => {
  const cards = strip([RECORD, SUMMARY]).match(/<li>[\s\S]*?<\/li>/gu) ?? [];
  assert.equal(cards.length, 2);
  // The supplied Markdown artwork and the existing blue text-file badge.
  assert.match(cards.find(card => card.includes("分析过程记录.md"))!, /class="file-badge" src="[^"]*markdown-artifact\.svg"/u);
  assert.match(cards.find(card => card.includes("分析结果摘要.txt"))!, /class="file-badge"[^>]*><path d="[^"]+" fill="#08aaea"/u);
});

test("a sentence the model wrote when it declared the file still stands in for the size", () => {
  const html = strip([{ ...RECORD, artifact: { ...RECORD.artifact, description: "The analysis record, step by step." } }]);

  assert.match(html, /class="turn-artifact-facts">The analysis record, step by step\.</);
});

test("every card ends with a chevron, and the overflow card does not", () => {
  const html = strip([RECORD, SUMMARY]);

  assert.equal((html.match(/class="turn-artifact"/gu) ?? []).length, 2);
  assert.equal((html.match(/class="turn-artifact-chev"/gu) ?? []).length, 2);
  const overflow = renderToStaticMarkup(
    <TurnArtifactStrip
      artifacts={{ visible: [RECORD], hidden: 3 }}
      onOpenArtifactPanel={() => undefined}
    />,
  );
  const door = overflow.slice(overflow.indexOf("turn-artifact-rest"));
  assert.ok(door.includes("turn-artifact-rest"), "the door to the rest is drawn");
  assert.doesNotMatch(door, /turn-artifact-chev/u, "the door reads as a door, not as a file");
});

test("the strip preserves the existing kind order regardless of declaration order (#2392)", () => {
  const html = strip([SUMMARY, RECORD]);

  assert.ok(html.indexOf("分析结果摘要.txt") < html.indexOf("分析过程记录.md"), "the existing report-before-Markdown order is retained");
});
