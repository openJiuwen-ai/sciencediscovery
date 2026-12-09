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
import type { WorkspaceMedia } from "../src/app/workspace-media.js";
import { TEXT } from "../src/text.js";
import { UploadCards } from "../src/views/UploadCards.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');

function media(over: Partial<WorkspaceMedia> = {}): WorkspaceMedia {
  return {
    has: () => true,
    open: () => undefined,
    read: () => Promise.resolve({ bytes: SVG, mediaType: "image/svg+xml" }),
    ...over,
  };
}

describe("uploaded image cards in the transcript", () => {
  it("keeps a non-image upload as the page-icon card", () => {
    const html = renderToStaticMarkup(
      <UploadCards files={[{ kind: "pdf", name: "paper.pdf", path: "paper.pdf" }]} media={media()} />,
    );
    assert.match(html, /class="upload-card"/u);
    assert.doesNotMatch(html, /upload-card is-image/u);
    assert.doesNotMatch(html, /upload-card-thumb/u);
    assert.match(html, /class="upload-glyph"/u);
  });

  it("falls back to the page icon when the workspace cannot be read", () => {
    const html = renderToStaticMarkup(
      <UploadCards files={[{ kind: "image", name: "shot.svg", path: "shot.svg" }]} />,
    );
    assert.match(html, /class="upload-card"/u);
    assert.doesNotMatch(html, /upload-card is-image/u);
    assert.match(html, /class="upload-glyph"/u);
  });

  it("draws the image bytes and opens the file in the panel", async () => {
    const opened: string[] = [];
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <UploadCards
          files={[{ kind: "image", name: "shot.svg", path: "uploads/shot.svg" }]}
          media={media({ open: (path) => opened.push(path) })}
        />,
      );
    });
    const [image] = renderer.root.findAll(
      (node) => node.type === "img" && node.props.className === "upload-card-thumb",
    );
    assert.ok(image, "the uploaded image is drawn as a thumbnail");
    assert.match(String(image.props.src), /^data:image\//u);
    assert.equal(image.props.alt, "shot.svg");
    const [button] = renderer.root.findAll(
      (node) => node.type === "button" && String(node.props.className).includes("upload-card is-image"),
    );
    assert.ok(button, "the image card is openable");
    assert.match(String(button.props.title), new RegExp(TEXT.markdown.imageOpen, "u"));
    await act(async () => {
      button.props.onClick();
    });
    assert.deepEqual(opened, ["uploads/shot.svg"]);
    renderer.unmount();
  });

  it("keeps the page icon when the image bytes cannot be shown", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <UploadCards
          files={[{ kind: "image", name: "broken.jpg", path: "broken.jpg" }]}
          media={media({ read: () => Promise.reject(new Error("missing")) })}
        />,
      );
    });
    assert.equal(
      renderer.root.findAll((node) => node.type === "img" && node.props.className === "upload-card-thumb").length,
      0,
    );
    assert.ok(
      renderer.root.findAll((node) => node.type === "svg" && node.props.className === "upload-glyph").length >= 1,
    );
    renderer.unmount();
  });
});
