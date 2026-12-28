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

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import type { ChatMessage, SessionDetail, WorkspaceFile } from "../src/api/types.js";
import { emptyRunStream } from "../src/run-stream/model.js";
import { Conversation } from "../src/views/Conversation.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { window?: unknown }).window = {
  clearTimeout,
  setTimeout: (callback: () => void, ms: number) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return timer;
  },
};

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function flush(rounds = 5): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => { await tick(); });
  }
}

function dataUrl(bytes: Uint8Array): string {
  return `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`;
}

test("a capped-out image is re-read after a rewrite while a listed image stays cached", async () => {
  const bytes = new Map<string, Uint8Array>([
    ["listed.png", Uint8Array.from([1, 2, 3, 4])],
    ["unlisted.png", Uint8Array.from([5, 6, 7, 8])],
  ]);
  const fileReads: string[] = [];
  const client = {
    token: "",
    fetchStream: async (path: string) => {
      if (path.includes("/file?path=")) {
        fileReads.push(path);
        const requested = new URL(path, "http://test.invalid").searchParams.get("path") ?? "";
        return new Response(bytes.get(requested) ?? Uint8Array.from([]), {
          headers: { "content-type": "image/png" },
        });
      }
      return new Response(new Uint8Array(), { headers: { "content-type": "application/octet-stream" } });
    },
    request: async (path: string) => path.endsWith("/runs") ? [] : { byRun: [], invocations: [] },
  } as unknown as ApiClient;
  const listed: WorkspaceFile[] = [{
    modifiedAt: "2026-01-01T00:00:00.000Z",
    path: "listed.png",
    size: 4,
  }];
  const onOpenWorkspaceFile = () => undefined;
  const answer = (content: string): SessionDetail => ({
    id: "session-1",
    messages: [{
      content,
      createdAt: "2026-01-01T00:00:00.000Z",
      id: "a1",
      role: "assistant",
    } satisfies ChatMessage],
  }) as never;
  const element = (detail: SessionDetail) => (
    <Conversation
      client={client}
      detail={detail}
      loading={false}
      onDecidePermission={() => Promise.resolve()}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
      replays={[]}
      run={emptyRunStream()}
      workspaceFiles={listed}
    />
  );
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(element(answer("![listed](listed.png)\n\n![unlisted](unlisted.png)")));
  });
  await flush();
  const image = (alt: string) => renderer.root.findAll(
    (node) => node.type === "img" && node.props.className === "md-image" && node.props.alt === alt,
  )[0];
  assert.equal(image("listed")?.props.src, dataUrl(bytes.get("listed.png")!));
  assert.equal(image("unlisted")?.props.src, dataUrl(bytes.get("unlisted.png")!));
  assert.equal(fileReads.length, 2);

  // A run rewrites both images, but only the listed one changes its listing
  // fingerprint; the capped-out image has no listing entry at all.
  bytes.set("listed.png", Uint8Array.from([9, 9, 9, 9]));
  bytes.set("unlisted.png", Uint8Array.from([8, 8, 8, 8]));
  await act(async () => { renderer.update(element(answer("no images right now"))); });
  await act(async () => {
    renderer.update(element(answer("![listed](listed.png)\n\n![unlisted](unlisted.png)")));
  });
  await flush();

  assert.equal(image("listed")?.props.src, dataUrl(Uint8Array.from([1, 2, 3, 4])),
    "the listed image keeps its fingerprint cache");
  assert.equal(image("unlisted")?.props.src, dataUrl(Uint8Array.from([8, 8, 8, 8])),
    "the capped-out image reads fresh bytes instead of reusing an empty-fingerprint entry");
  assert.equal(fileReads.filter((path) => path.includes("path=listed.png")).length, 1,
    "the listed file is not fetched again for the same fingerprint");
  assert.equal(fileReads.filter((path) => path.includes("unlisted.png")).length, 2,
    "the unlisted file is fetched again on the remount");
  await act(async () => { renderer.unmount(); });
});
