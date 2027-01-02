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

// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError } from "../src/api/client.js";
import type { WorkspaceMedia } from "../src/app/workspace-media.js";
import { MarkdownProse } from "../src/MarkdownProse.js";
import { TEXT } from "../src/text.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

// React 19 only suppresses the act warning when the environment says it is a test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');

function media(over: Partial<WorkspaceMedia> = {}): WorkspaceMedia {
  return {
    open: () => undefined,
    read: () => Promise.resolve({ bytes: SVG, mediaType: "image/svg+xml" }),
    ...over,
  };
}

async function mount(content: string, over: Partial<WorkspaceMedia> = {}): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<MarkdownProse workspaceMedia={media(over)}>{content}</MarkdownProse>);
  });
  return renderer;
}

const images = (tree: ReactTestRenderer) =>
  tree.root.findAll((node) => node.type === "img" && node.props.className === "md-image");

describe("a workspace image in an answer (#1797)", () => {
  it("draws the file's bytes, read through the caller's authenticated media", async () => {
    const tree = await mount("![架构图](figures/pillars.svg)");
    const [image] = images(tree);
    assert.ok(image, "an image element is drawn");
    assert.match(String(image.props.src), /^data:image\/svg\+xml;base64,/u);
    assert.equal(image.props.alt, "架构图");
    tree.unmount();
  });

  it("draws an image that the capped workspace listing does not contain", async () => {
    const opened: string[] = [];
    const tree = await mount("![preview](report.png)", { open: (path) => opened.push(path) });
    const [image] = images(tree);
    assert.ok(image, "the image is read and drawn without consulting a listing");
    const [button] = tree.root.findAll((node) =>
      node.type === "button" && node.props.className === "md-image-button");
    await act(async () => { button.props.onClick(); });
    assert.deepEqual(opened, ["report.png"]);
    tree.unmount();
  });

  it("falls back from a missing document-relative image to the workspace root", async () => {
    const reads: string[] = [];
    const opened: string[] = [];
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <MarkdownProse
          documentPath="reports/x.md"
          workspaceMedia={media({
            open: (path) => opened.push(path),
            read: (path) => {
              reads.push(path);
              return path === "fig.png"
                ? Promise.resolve({ bytes: SVG, mediaType: "image/svg+xml" })
                : Promise.reject(new ApiRequestError("not found", 404));
            },
          })}
        >
          {"![图 1](fig.png)"}
        </MarkdownProse>,
      );
    });
    const [image] = images(tree);
    assert.ok(image, "the workspace-root candidate fills in for the missing sibling path");
    assert.deepEqual(reads, ["reports/fig.png", "fig.png"]);
    const [button] = tree.root.findAll((node) =>
      node.type === "button" && node.props.className === "md-image-button");
    await act(async () => { button.props.onClick(); });
    assert.deepEqual(opened, ["fig.png"], "opening uses the candidate that actually resolved");
    tree.unmount();
  });

  it("does not fall back past an unreadable document-relative candidate", async () => {
    const reads: string[] = [];
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(
        <MarkdownProse
          documentPath="reports/x.md"
          workspaceMedia={media({
            read: (path) => {
              reads.push(path);
              return Promise.reject(new ApiRequestError("unauthorized", 401));
            },
          })}
        >
          {"![图 2](fig.png)"}
        </MarkdownProse>,
      );
    });
    assert.deepEqual(reads, ["reports/fig.png"]);
    assert.ok(JSON.stringify(tree.toJSON()).includes(TEXT.markdown.imageUnreadable("reports/fig.png")));
    tree.unmount();
  });

  it("names the fallback candidate that failed after a document-relative 404", async () => {
    const cases = [
      { reason: () => new ApiRequestError("too large", 413, "FILE_TOO_LARGE"), text: TEXT.markdown.imageFailed },
      { reason: () => new ApiRequestError("unauthorized", 401), text: TEXT.markdown.imageUnreadable },
    ];
    for (const item of cases) {
      const reads: string[] = [];
      let tree!: ReactTestRenderer;
      await act(async () => {
        tree = create(
          <MarkdownProse
            documentPath="reports/x.md"
            workspaceMedia={media({
              read: (path) => {
                reads.push(path);
                return path === "reports/fig.png"
                  ? Promise.reject(new ApiRequestError("not found", 404))
                  : Promise.reject(item.reason());
              },
            })}
          >
            {"![图 3](fig.png)"}
          </MarkdownProse>,
        );
      });
      assert.deepEqual(reads, ["reports/fig.png", "fig.png"]);
      const html = JSON.stringify(tree.toJSON());
      assert.ok(html.includes(item.text("fig.png")), "the message names the candidate that actually failed");
      assert.equal(html.includes(item.text("reports/fig.png")), false);
      await act(async () => { tree.unmount(); });
    }
  });

  it("says a 404 was not found, instead of leaving a broken image", async () => {
    const tree = await mount("![架构图](figures/pillars.svg)", {
      read: () => Promise.reject(new ApiRequestError("not found", 404)),
    });
    assert.equal(images(tree).length, 0);
    assert.ok(JSON.stringify(tree.toJSON()).includes(TEXT.markdown.imageMissing("figures/pillars.svg")));
    tree.unmount();
  });

  it("says a read that could not be completed is not the same as a missing file", async () => {
    for (const reason of [new ApiRequestError("unauthorized", 401), new Error("connection reset")]) {
      const tree = await mount("![架构图](figures/pillars.svg)", {
        read: () => Promise.reject(reason),
      });
      assert.equal(images(tree).length, 0);
      const html = JSON.stringify(tree.toJSON());
      assert.ok(html.includes(TEXT.markdown.imageUnreadable("figures/pillars.svg")));
      assert.equal(html.includes(TEXT.markdown.imageMissing("figures/pillars.svg")), false);
      tree.unmount();
    }
  });

  it("says a file too large to hold cannot be shown", async () => {
    const tree = await mount("![大图](figures/huge.png)", {
      read: () => Promise.reject(new ApiRequestError("too large", 413, "FILE_TOO_LARGE")),
    });
    assert.ok(JSON.stringify(tree.toJSON()).includes(TEXT.markdown.imageFailed("figures/huge.png")));
    tree.unmount();
  });

  it("keeps a relative image's alt text where there is no workspace", () => {
    const html = renderToStaticMarkup(
      <MarkdownProse>{"![架构图](figures/pillars.svg)"}</MarkdownProse>,
    );
    assert.ok(html.includes("架构图"));
    assert.equal(html.includes(TEXT.markdown.imageMissing("figures/pillars.svg")), false);
  });

  it("keeps an external image a plain image", () => {
    const html = renderToStaticMarkup(
      <MarkdownProse workspaceMedia={media()}>{"![remote](https://example.com/a.png)"}</MarkdownProse>,
    );
    assert.ok(html.includes('src="https://example.com/a.png"'));
  });
});

describe("a file link in an answer (#1797)", () => {
  it("opens a link to a workspace file in the panel even when it is outside the capped listing", async () => {
    const opened: string[] = [];
    const tree = await mount("[deck](deck.pptx)", { open: (path) => opened.push(path) });
    const [button] = tree.root.findAll((node) =>
      node.type === "button" && node.props.className === "md-file-link");
    assert.ok(button, "the link is drawn as a file link");
    await act(async () => { button.props.onClick(); });
    assert.deepEqual(opened, ["deck.pptx"]);
    tree.unmount();
  });

  it("leaves external, anchor, absolute and escaping links as ordinary links", () => {
    const html = renderToStaticMarkup(
      <MarkdownProse workspaceMedia={media()}>
        {"[论文](https://example.com/paper)\n\n[章节](#section)\n\n[绝对](/abs/path)\n\n[越界](../outside.txt)"}
      </MarkdownProse>,
    );
    assert.ok(html.includes('href="https://example.com/paper"'));
    assert.ok(html.includes('href="#section"'));
    assert.ok(html.includes('href="/abs/path"'));
    assert.ok(html.includes('href="../outside.txt"'));
    assert.equal(html.includes("md-file-link"), false);
  });
});

describe("a fenced block in an answer (#1797)", () => {
  const block = (lines: number, language = "python") =>
    `\`\`\`${language}\n${Array.from({ length: lines }, (_, index) => `value_${index} = ${index}`).join("\n")}\n\`\`\``;

  it("draws a card with the language and the actions, and the block in full", () => {
    const html = renderToStaticMarkup(<MarkdownProse>{block(40)}</MarkdownProse>);
    assert.equal(html.includes("<details"), false);
    assert.ok(html.includes('class="md-code-block"'));
    assert.ok(html.includes('<span class="md-code-lang">python</span>'));
    assert.ok(html.includes(TEXT.markdown.codeWrap));
    assert.ok(html.includes(TEXT.markdown.codeCopy));
    assert.ok(html.includes("value_0 = 0"));
    assert.ok(html.includes("value_39 = 39"), "the last line is in the document");
  });

  it("names a block with no info string", () => {
    const html = renderToStaticMarkup(<MarkdownProse>{"```\nplain\n```"}</MarkdownProse>);
    assert.ok(html.includes(`<span class="md-code-lang">${TEXT.markdown.codeBlock}</span>`));
  });
});