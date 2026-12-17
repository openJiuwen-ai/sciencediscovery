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

// #1686: an archived Session's banner carries 恢复 and 返回会话管理. The banner is
// rendered by App only when `sessionReadOnly(detail) === "archived"`; this pins
// the row's own contract — the sentence it states, one call per press, and a
// restore that cannot be fired twice while it is in flight.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import React from "react";

import { TEXT } from "../src/text.js";
import { ArchivedSessionBanner } from "../src/views/ArchivedSessionBanner.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

function markup(renderer: ReactTestRenderer): string {
  return JSON.stringify(renderer.toJSON());
}

function buttons(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) => node.type === "button");
}

describe("an archived Session's banner", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  it("says why the Session takes no input, and offers both ways out", async () => {
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<ArchivedSessionBanner onBack={() => undefined} onRestore={() => undefined} restoring={false} />);
    });
    try {
      const painted = markup(view);
      assert.match(painted, new RegExp(TEXT.errors.archivedBanner), "the reason is gone from the banner");
      assert.match(painted, new RegExp(TEXT.errors.archivedRestore), "no 恢复 action");
      assert.match(painted, new RegExp(TEXT.errors.archivedBackToSessions), "no way back to the list");
      assert.equal(buttons(view).length, 2, "the row grew an action nobody asked for");
      // The sentence is the live region; the buttons are not part of it.
      const status = view.root.findAll((node) => node.props?.role === "status");
      assert.equal(status.length, 1, "the banner is no longer announced once");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("restores once per press, and cannot be pressed again while the request is out", async () => {
    let restores = 0;
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<ArchivedSessionBanner onBack={() => undefined} onRestore={() => { restores += 1; }} restoring={false} />);
    });
    try {
      const restore = buttons(view).find((node) => String(node.props.className).includes("primary-button"));
      assert.ok(restore, "no 恢复 button");
      await act(async () => { restore.props.onClick(); });
      assert.equal(restores, 1, "the press did not reach the restore");
    } finally {
      await act(async () => { view.unmount(); });
    }

    await act(async () => {
      view = create(<ArchivedSessionBanner onBack={() => undefined} onRestore={() => { restores += 1; }} restoring />);
    });
    try {
      const restore = buttons(view).find((node) => String(node.props.className).includes("primary-button"));
      assert.ok(restore);
      assert.equal(restore.props.disabled, true, "a restore in flight is still pressable");
      assert.match(markup(view), new RegExp(TEXT.errors.archivedRestoring), "the button does not say it is working");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });

  it("goes back to the session list without restoring anything", async () => {
    let backs = 0;
    let restores = 0;
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <ArchivedSessionBanner
          onBack={() => { backs += 1; }}
          onRestore={() => { restores += 1; }}
          restoring={false}
        />,
      );
    });
    try {
      const back = buttons(view).find((node) => String(node.props.className).includes("secondary-button"));
      assert.ok(back, "no 返回会话管理 button");
      await act(async () => { back.props.onClick(); });
      assert.equal(backs, 1, "the press did not reach the settings list");
      assert.equal(restores, 0, "going back also restored the Session");
    } finally {
      await act(async () => { view.unmount(); });
    }
  });
});
