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
import type { PreviewSlot } from "../src/app/preview-tabs.js";
import type { WorkspaceMedia } from "../src/app/workspace-media.js";
import { TEXT } from "../src/text.js";
import { DocumentPreview } from "../src/views/DocumentPreview.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

// React 19 only suppresses the act warning when the environment says it is a test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');

function slot(over: Partial<PreviewSlot> & { content: string }): PreviewSlot {
  return { home: false, id: "tab-1", label: "report.md", loading: false, path: "", ...over };
}

/** A media that holds `paths`, records every read and answers 404 otherwise. */
function media(paths: readonly string[], reads: string[] = []): WorkspaceMedia {
  return {
    open: () => undefined,
    read: (path) => {
      reads.push(path);
      return paths.includes(path)
        ? Promise.resolve({ bytes: SVG, mediaType: "image/svg+xml" })
        : Promise.reject(new ApiRequestError("not found", 404));
    },
  };
}

async function mount(
  value: PreviewSlot,
  workspaceMediaFor?: (sessionId?: string) => WorkspaceMedia | undefined,
): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <DocumentPreview
        expanded={false}
        onExpand={() => {}}
        slot={value}
        workspaceMediaFor={workspaceMediaFor}
      />,
    );
  });
  return renderer;
}

const images = (tree: ReactTestRenderer) =>
  tree.root.findAll((node) => node.type === "img" && node.props.className === "md-image");

describe("a markdown document's own images (#2414)", () => {
  it("reads a picture beside the document from the document's directory", async () => {
    const reads: string[] = [];
    const tree = await mount(
      slot({ content: "![图 1](fig.png)", path: "reports/x.md" }),
      () => media(["reports/fig.png"], reads),
    );
    const [image] = images(tree);
    assert.ok(image, "the picture beside the report is drawn");
    assert.match(String(image.props.src), /^data:image\/png;base64,/u);
    assert.equal(image.props.alt, "图 1");
    assert.deepEqual(reads, ["reports/fig.png"]);
    tree.unmount();
  });

  it("still finds a path written relative to the workspace root", async () => {
    const reads: string[] = [];
    const tree = await mount(
      slot({ content: "![图 2](figures/a.png)", path: "reports/x.md" }),
      () => media(["figures/a.png"], reads),
    );
    assert.equal(images(tree).length, 1);
    // The document's own directory is tried first, then the workspace root.
    assert.deepEqual(reads, ["reports/figures/a.png", "figures/a.png"]);
    tree.unmount();
  });

  it("says the picture was not found only after the real reads answer 404", async () => {
    const reads: string[] = [];
    const tree = await mount(
      slot({ content: "![图 3](fig.png)", path: "reports/x.md" }),
      () => media([], reads),
    );
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const html = JSON.stringify(tree.toJSON());
    assert.ok(html.includes(TEXT.markdown.imageMissing("reports/fig.png")));
    assert.equal(images(tree).length, 0);
    assert.deepEqual(reads, ["reports/fig.png", "fig.png"]);
    tree.unmount();
  });

  it("distinguishes a workspace with no media channel from a missing picture", () => {
    const html = renderToStaticMarkup(
      <DocumentPreview
        expanded={false}
        onExpand={() => {}}
        slot={slot({ content: "![图 4](fig.png)", path: "reports/x.md" })}
      />,
    );
    // No channel: the alt text stands in, as the transcript always did.
    assert.ok(html.includes("图 4"));
    assert.equal(html.includes(TEXT.markdown.imageMissing("reports/fig.png")), false);
  });

  it("reads a cross-session artifact's picture with its own Session", async () => {
    const asked: (string | undefined)[] = [];
    const reads: string[] = [];
    const tree = await mount(
      slot({ content: "![图 5](fig.png)", path: "reports/x.md", sessionId: "session-b", source: "artifact" }),
      (sessionId) => {
        asked.push(sessionId);
        return sessionId === "session-b" ? media(["reports/fig.png"], reads) : media([], []);
      },
    );
    assert.equal(images(tree).length, 1);
    assert.ok(asked.length > 0);
    assert.ok(asked.every((sessionId) => sessionId === "session-b"), "only the version's Session is asked");
    assert.deepEqual(reads, ["reports/fig.png"]);
    tree.unmount();
  });

  it("keeps an https picture a plain image", () => {
    const html = renderToStaticMarkup(
      <DocumentPreview
        expanded={false}
        onExpand={() => {}}
        slot={slot({ content: "![remote](https://example.com/a.png)", path: "reports/x.md" })}
        workspaceMediaFor={() => media([])}
      />,
    );
    assert.ok(html.includes('src="https://example.com/a.png"'));
  });
});
