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

/**
 * The composer's evolve-readiness gate (#3083).
 *
 * A `/evolve-design` draft is still a paid turn: while the runtime is not
 * ready the send button and Enter must both refuse it, leave the sentence and
 * command token in place, and explain why. Ordinary chat stays sendable, and
 * the same draft sends exactly once after the runtime answers ready again.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";

import type { EvolveDirectionInput } from "@sciencediscovery/schema";
import { TEXT } from "../src/text.js";
import { Composer } from "../src/views/Composer.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  document: {
    addEventListener() {},
    documentElement: { lang: "" },
    fonts: { ready: Promise.resolve() },
    removeEventListener() {},
    visibilityState: "visible",
  },
  window: {
    addEventListener() {},
    removeEventListener() {},
  },
});

type Sent = { content: string; command?: string; direction?: EvolveDirectionInput };

function composer(
  sent: Sent[],
  checks: { count: number },
  ready: () => boolean | Promise<boolean>,
  seededCommand?: { command: string; direction?: EvolveDirectionInput; nonce: number; owner: string; text: string },
) {
  return (
    <Composer
      attachments={[]}
      landing
      models={[{ id: "m1", name: "测试模型" } as never]}
      onApprovalMode={() => {}}
      onCheckEvolveReady={async () => {
        checks.count += 1;
        return ready();
      }}
      onClearAttachments={() => {}}
      onCreateProject={() => {}}
      onOpenSettings={() => {}}
      onRemoveAttachment={() => {}}
      onRetryAttachment={() => {}}
      onSelectModel={() => {}}
      onSelectProject={() => {}}
      onSend={(content, command, direction) => {
        sent.push({
          content,
          ...(command === undefined ? {} : { command }),
          ...(direction === undefined ? {} : { direction }),
        });
      }}
      onStop={() => {}}
      onUpload={() => {}}
      projects={[]}
      running={false}
      seededCommand={seededCommand}
      selectedModelId="m1"
      surfaceKey="s1"
      uploading={false}
    />
  );
}

async function flush() {
  await act(async () => {
    for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
  });
}

function sendButton(root: ReactTestInstance) {
  const button = root.findAllByType("button")
    .find((node) => node.props["aria-label"] === TEXT.composer.send);
  assert.ok(button, "the send button is drawn");
  return button;
}

function textarea(renderer: ReactTestRenderer) {
  return renderer.root.findByProps({ id: "composer-textarea" });
}

function hint(renderer: ReactTestRenderer) {
  return renderer.root.findAllByProps({ className: "composer-hint" })[0];
}

function tokenDrawn(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) => node.props.className === "composer-command").length > 0;
}

function pressEnter(renderer: ReactTestRenderer) {
  return act(async () => {
    textarea(renderer).props.onKeyDown?.({
      key: "Enter",
      preventDefault() {},
      shiftKey: false,
    });
  });
}

test("a seeded design is refused while unready, keeps its draft and token, and sends once after recovery", async () => {
  const sent: Sent[] = [];
  const checks = { count: 0 };
  const direction: EvolveDirectionInput = { baseline: '{"ratio":9}', editable: ["ratio"] };
  let ready = false;
  let view: ReactTestRenderer | undefined;
  await act(async () => {
    view = create(composer(sent, checks, () => ready, {
      command: "/evolve-design --algorithm puct",
      direction,
      nonce: 1,
      owner: "s1",
      text: "让压缩比更高",
    }));
  });
  assert.ok(view);
  const mounted = view;
  try {
    await act(async () => { sendButton(mounted.root).props.onClick?.(); });
    await flush();

    assert.equal(checks.count, 1, "the send refreshed the runtime status");
    assert.deepEqual(sent, [], "no send happened while the runtime was not ready");
    assert.equal(textarea(mounted).props.value, "让压缩比更高", "the sentence is preserved");
    assert.equal(tokenDrawn(mounted), true, "the command token is preserved");
    const line = hint(mounted);
    assert.ok(line, "the refusal is explained in the composer");
    assert.equal(line.props.role, "status");
    assert.equal(line.children.map(String).join(""), TEXT.composer.evolveRuntimeNotReady);
    assert.equal(textarea(mounted).props["aria-describedby"], "composer-evolve-not-ready-hint");

    ready = true;
    await act(async () => { sendButton(mounted.root).props.onClick?.(); });
    await flush();

    assert.equal(checks.count, 2, "the retry refreshed the runtime status again");
    assert.deepEqual(sent, [{
      command: "/evolve-design --algorithm puct",
      content: "让压缩比更高",
      direction,
    }], "the recovered draft sends once with its token and parameters");
    assert.equal(textarea(mounted).props.value, "", "the sent draft clears");
    assert.equal(tokenDrawn(mounted), false, "the token clears with the sent draft");
    assert.equal(hint(mounted), undefined, "the readiness error clears after a successful send");
    assert.equal(sendButton(mounted.root).props.disabled, true, "nothing is left to send twice");
  } finally {
    await act(async () => { mounted.unmount(); });
  }
});

test("a typed evolve design command is refused by Enter while unready and sends once after recovery", async () => {
  const sent: Sent[] = [];
  const checks = { count: 0 };
  let ready = false;
  let view: ReactTestRenderer | undefined;
  await act(async () => { view = create(composer(sent, checks, () => ready)); });
  assert.ok(view);
  const mounted = view;
  try {
    await act(async () => {
      textarea(mounted).props.onChange?.({ target: { value: "/evolve-design 让压缩比更高" } });
    });
    await pressEnter(mounted);
    await flush();

    assert.equal(checks.count, 1, "Enter refreshed the runtime status");
    assert.deepEqual(sent, [], "Enter did not send while the runtime was not ready");
    assert.equal(textarea(mounted).props.value, "/evolve-design 让压缩比更高", "the typed draft is preserved");
    assert.equal(hint(mounted)?.children.map(String).join(""), TEXT.composer.evolveRuntimeNotReady);

    ready = true;
    await pressEnter(mounted);
    await flush();

    assert.equal(checks.count, 2);
    assert.deepEqual(sent, [{ content: "/evolve-design 让压缩比更高" }],
      "the recovered typed draft sends exactly once");
    assert.equal(textarea(mounted).props.value, "");
    assert.equal(hint(mounted), undefined);
  } finally {
    await act(async () => { mounted.unmount(); });
  }
});

test("ordinary chat remains sendable while the evolve runtime is unready", async () => {
  const sent: Sent[] = [];
  const checks = { count: 0 };
  let view: ReactTestRenderer | undefined;
  await act(async () => { view = create(composer(sent, checks, () => false)); });
  assert.ok(view);
  const mounted = view;
  try {
    await act(async () => {
      textarea(mounted).props.onChange?.({ target: { value: "普通聊天消息" } });
    });
    await act(async () => { sendButton(mounted.root).props.onClick?.(); });
    await flush();

    assert.equal(checks.count, 0, "ordinary chat does not inspect evolve readiness");
    assert.deepEqual(sent, [{ content: "普通聊天消息" }],
      "ordinary chat still sends by button while evolve is unready");
    assert.equal(hint(mounted), undefined, "no evolve readiness error is drawn for ordinary chat");

    await act(async () => {
      textarea(mounted).props.onChange?.({ target: { value: "再发一条普通消息" } });
    });
    await pressEnter(mounted);
    await flush();
    assert.equal(checks.count, 0);
    assert.deepEqual(sent.at(-1), { content: "再发一条普通消息" },
      "ordinary chat still sends by Enter while evolve is unready");
  } finally {
    await act(async () => { mounted.unmount(); });
  }
});

test("two send clicks in the same task share one evolve readiness check and one send", async () => {
  const sent: Sent[] = [];
  const checks = { count: 0 };
  let pending: ((ready: boolean) => void) | undefined;
  let ready: () => boolean | Promise<boolean> = () => new Promise<boolean>((resolve) => { pending = resolve; });
  let view: ReactTestRenderer | undefined;
  await act(async () => { view = create(composer(sent, checks, () => ready())); });
  assert.ok(view);
  const mounted = view;
  try {
    await act(async () => {
      textarea(mounted).props.onChange?.({ target: { value: "/evolve-design 让压缩比更高" } });
    });
    await act(async () => {
      const onClick = sendButton(mounted.root).props.onClick as (() => void) | undefined;
      onClick?.();
      onClick?.();
    });
    assert.equal(checks.count, 1, "two same-task clicks refreshed the runtime status once");
    assert.deepEqual(sent, [], "no send starts before the readiness check resolves");
    assert.equal(sendButton(mounted.root).props.disabled, true, "a pending check blocks another press");
    assert.ok(pending, "the readiness check is pending");
    await act(async () => { pending?.(false); await Promise.resolve(); });
    await flush();

    assert.deepEqual(sent, [], "the refused draft is not sent");
    assert.equal(textarea(mounted).props.value, "/evolve-design 让压缩比更高", "the draft is preserved");
    assert.equal(hint(mounted)?.children.map(String).join(""), TEXT.composer.evolveRuntimeNotReady);

    ready = () => true;
    await act(async () => {
      const onClick = sendButton(mounted.root).props.onClick as (() => void) | undefined;
      onClick?.();
      onClick?.();
    });
    await flush();

    assert.equal(checks.count, 2, "the recovery press refreshed the runtime status once");
    assert.deepEqual(sent, [{ content: "/evolve-design 让压缩比更高" }],
      "the recovered draft sends exactly once");
    assert.equal(textarea(mounted).props.value, "", "the sent draft clears");
    assert.equal(hint(mounted), undefined, "the readiness error clears after recovery");
  } finally {
    await act(async () => { mounted.unmount(); });
  }
});
