// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import type { ComposerReference } from "../src/api/types.js";
import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { ArtifactDialog } from "../src/views/ArtifactDialog.js";
import { FileBadge } from "../src/views/FileBadge.js";
import { Rail } from "../src/views/Rail.js";
import { SidebarToggle } from "../src/views/SidebarToggle.js";
import { collapseHint } from "../src/views/collapse-hint.js";
import { EvolveGlyph, EvolveTreeGlyph, CrownGlyph, TrophyGlyph, ChildrenGlyph, ExpandGlyph, SearchGlyph } from "../src/views/evolve/glyphs.js";
import { enterDialog, isTopDialog, leaveDialog, claimsEscape } from "../src/views/dialog-escape.js";
import { formatRunFailure } from "../src/run-failure.js";
import { MemoryCardDialog } from "../src/views/MemoryCardDialog.js";
import { MemoryStatus } from "../src/views/MemoryStatus.js";
import { RunFailureCard } from "../src/views/RunFailureCard.js";
import { SettingsModal } from "../src/views/settings/SettingsModal.js";
import { DirectionInput } from "../src/views/evolve/DirectionInput.js";
import { ToolIoBlock } from "../src/views/ToolIoBlock.js";
import { UploadCards } from "../src/views/UploadCards.js";

const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

const client = { request: () => new Promise(() => {}) } as unknown as ApiClient;
const reference: ComposerReference = { id: "artifact-1", kind: "artifact", label: "artifact1" };
const noop = () => {};

function markup(element: React.ReactElement): string {
  return renderToStaticMarkup(element);
}

/**
 * Runs `body` with `locale` active and always puts the language back.
 *
 * The language is module state shared by the whole file, so a test that ends in
 * another locale decides what the next test sees. Restoring the entry value
 * rather than assuming a default keeps these cases independent of file order and
 * of each other.
 */
function inLanguage(locale: "zh-CN" | "en", body: () => void): void {
  const before = getLanguage();
  setLanguage(locale);
  try {
    body();
  } finally {
    setLanguage(before);
  }
}

describe("desktop component coverage for failure and attachment surfaces", () => {
  it("renders a run failure with user guidance and expandable diagnostics", () => {
    const html = markup(<RunFailureCard code="timeout" message="gateway stalled" />);
    assert.match(html, /run-failure/);
    assert.ok(html.includes(TEXT.runFailure.technicalDetails));
    assert.ok(html.includes("timeout"));
    assert.ok(html.includes("gateway stalled"));
  });

  it("shows the cause the gateway recorded, in the active language, above the raw text", () => {
    // The producer writes a stable English token; the card must render a sentence
    // in whatever language is active and keep the raw text below it. Asserting the
    // helper alone would stay green if the card stopped drawing the line at all.
    const message = "interaction round execution failed: model stream network; gateway request chatcmpl-4d5e6f7a";
    for (const [locale, cause, raw] of [
      ["zh-CN", "网关记录到最近一次模型流中途停止。", /model stream network/],
      ["en", "The gateway recorded the most recent model stream stopping partway through.", /model stream network/],
    ] as const) {
      inLanguage(locale, () => {
        const html = markup(<RunFailureCard code="stream-dropped" message={message} />);
        assert.match(html, /class="run-failure-stream-cause"/, locale);
        assert.ok(html.includes(cause), `${locale} must render its own sentence`);
        assert.match(html, raw, `${locale} must keep the evidence verbatim`);
        // The token itself never appears as prose: it is only inside the raw <pre>.
        assert.ok(!html.includes(`<p class="run-failure-stream-cause">${cause}model stream`), locale);
      });
    }
  });

  it("draws no cause line when the reported text carries no readable class", () => {
    // A future class, or a message with no appended token, must leave the card as
    // it was rather than inventing a cause this build cannot name.
    inLanguage("en", () => {
      for (const message of ["interaction round execution failed",
        "interaction round execution failed: model stream quantum_flux; gateway request chatcmpl-1"]) {
        const html = markup(<RunFailureCard code="semantic-error" message={message} />);
        assert.doesNotMatch(html, /run-failure-stream-cause/, message);
        assert.ok(html.includes("interaction round execution failed"), "the raw text is still shown");
      }
    });
  });

  it("keeps the account gateway's retirement hint whole on the card, inside the technical details", () => {
    // A client whose credits model the gateway retired gets a 400 whose body
    // carries the reader's next step in `error.message`. Nothing in the client
    // parses that body: the model client wraps it as text and the card prints
    // that text in full, so the hint reaches the reader only if nothing on the
    // way cuts it. This is the card an older client shows for a retired model.
    const hint = "所选模型已下线。请在模型列表中改选 other-model 后重试；如果列表里没有它，请重新登录";
    const message = `Model request failed with status 400: ${JSON.stringify({ error: { code: "unknown_model", message: hint } })}`;
    inLanguage("zh-CN", () => {
      const html = markup(<RunFailureCard code="semantic-error" message={message} />);
      // The whole sentence, from its first character to its last, is in the card.
      assert.ok(html.includes(hint), "the hint must not be truncated");
      // It sits in the collapsed raw text, not on the card's face: the face keeps
      // the generic wording for an unexpected problem.
      assert.doesNotMatch(html, /<details class="run-failure-details" open/u);
      const face = /<p class="run-failure-summary">(.*?)<\/p>/u.exec(html)?.[1];
      assert.equal(face, formatRunFailure("semantic-error"));
      assert.doesNotMatch(html, /<p class="run-failure-(?:summary|stream-cause)">[^<]*所选模型已下线/u,
        "nothing above the raw text repeats the hint");
    });
  });

  it("keeps upload cards compact while exposing the remaining files", () => {
    // The expected label is the Chinese one, so this case states the locale it
    // needs instead of relying on whatever the previous test left behind.
    inLanguage("zh-CN", () => {
      const html = markup(<UploadCards files={[
        { kind: "pdf", name: "paper.pdf", path: "paper.pdf" },
        { kind: "sheet", name: "table.csv", path: "table.csv" },
        { kind: "code", name: "analysis.py", path: "analysis.py" },
      ]} />);
      assert.ok(html.includes('class="upload-cards is-two has-more"'));
      assert.ok(html.includes("paper"));
      assert.ok(html.includes("csv"));
      assert.ok(html.includes(TEXT.conversation.uploads.more(1)));
      assert.ok(html.includes('aria-label="另外 1 个文件"'));
    });
  });

  it("renders tool IO as a keyboard reachable panel link when a handler exists", () => {
    const html = markup(<ToolIoBlock content='{"ok":true}' label="Input" onOpen={noop} />);
    assert.match(html, /role="button"/);
    assert.match(html, /tabindex="0"/);
    assert.ok(html.includes("Input"));
    assert.ok(html.includes("{&quot;ok&quot;:true}"));
  });

  it("renders the memory status line only when memory is enabled", () => {
    assert.equal(markup(<MemoryStatus client={client} enabled={false} />), "");
    const html = markup(<MemoryStatus client={client} enabled />);
    assert.match(html, /class="memory-status is-checking"/);
    assert.match(html, /role="status"/);
  });

  it("keeps attachment badges tied to their file family", () => {
    const html = markup(<FileBadge kind="pdf" />);
    assert.match(html, /class="file-badge"/);
    assert.ok(html.includes("#e02128"));
    assert.ok(html.includes(">A</text>"));
  });

  it("renders the task and settings rail with one active surface", () => {
    const html = markup(<Rail onOpenSettings={noop} onSelectTask={noop} settingsOpen />);
    assert.match(html, /aria-label=/);
    assert.match(html, /data-guide="settings"/);
    assert.ok(html.includes("is-active"));
  });

  it("changes sidebar toggle label with its open state", () => {
    const open = markup(<SidebarToggle onClick={noop} open />);
    const closed = markup(<SidebarToggle onClick={noop} open={false} />);
    assert.match(open, /aria-expanded="true"/);
    assert.match(closed, /aria-expanded="false"/);
    assert.notEqual(open, closed);
  });

  it("exposes localized collapse hints and all evolve glyphs", () => {
    const hint = collapseHint();
    assert.ok(hint["data-collapse"]);
    assert.ok(hint["data-expand"]);
    for (const icon of [<EvolveGlyph />, <EvolveTreeGlyph />, <CrownGlyph />, <TrophyGlyph />, <ChildrenGlyph />, <ExpandGlyph />, <SearchGlyph />]) {
      assert.match(markup(icon), /aria-hidden="true"/);
      assert.match(markup(icon), /<svg/);
    }
  });

  it("orders dialog escape ownership by the most recently opened dialog", () => {
    const first = enterDialog();
    const second = enterDialog();
    assert.equal(isTopDialog(first), false);
    assert.equal(isTopDialog(second), true);
    assert.equal(claimsEscape({ key: "Escape", defaultPrevented: false }), true);
    assert.equal(claimsEscape({ key: "Escape", defaultPrevented: true }), false);
    leaveDialog(second);
    assert.equal(isTopDialog(first), true);
    leaveDialog(first);
  });
});

describe("desktop dialog and editor entry states", () => {
  it("shows the artifact dialog loading contract before API data arrives", () => {
    const html = markup(<ArtifactDialog client={client} onClose={noop} reference={reference} />);
    assert.match(html, /role="dialog"/);
    assert.match(html, /artifact-dialog/);
    assert.ok(html.includes(TEXT.memory.artifactDialog.loading));
    assert.ok(html.includes("溯源"));
  });

  it("shows the memory card loading contract and settings escape hatch", () => {
    const html = markup(<MemoryCardDialog client={client} onClose={noop} onOpenSettings={noop}
      reference={{ id: "evidence-1", kind: "evidence", label: "evidence1" }} />);
    assert.match(html, /role="dialog"/);
    assert.match(html, /memory-dialog/);
    assert.ok(html.includes(TEXT.memory.loading));
    assert.ok(html.includes("正在读取科学记忆"));
  });

  it("keeps settings modal semantics and wide layout observable in markup", () => {
    const html = markup(<SettingsModal label="新增专家" onClose={noop} wide><p>form</p></SettingsModal>);
    assert.match(html, /role="dialog"/);
    assert.match(html, /aria-modal="true"/);
    assert.match(html, /settings-modal is-wide/);
    assert.ok(html.includes("新增专家"));
  });

  it("renders the evolve direction empty state and disabled draft action", () => {
    const html = markup(<DirectionInput chinese onChange={noop} />);
    assert.ok(html.includes("参数"));
    assert.ok(html.includes("无法自动生成"));
    assert.match(html, /disabled=""/);
    assert.ok(html.includes("添加参数"));
  });

});
