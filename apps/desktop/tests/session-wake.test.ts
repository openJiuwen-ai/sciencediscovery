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
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import { subscribeSessionWake } from "../src/auth/session-refresh.js";

/** Install a fake `window` for one case: the module feature-detects the shell
 *  bridge there, and a plain browser must stay a no-op. */
async function withWindow(value: unknown, run: () => Promise<void>): Promise<void> {
  const had = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previous = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = value;
  try {
    await run();
  } finally {
    if (had) (globalThis as Record<string, unknown>).window = previous;
    else delete (globalThis as Record<string, unknown>).window;
  }
}

test("a plain browser gets a no-op wake subscription", async () => {
  await withWindow(undefined, async () => {
    let called = 0;
    const unsubscribe = subscribeSessionWake(() => { called += 1; });
    unsubscribe();
    assert.equal(called, 0);
  });
});

test("a system resume / unlock from the shell reaches the renewal listener", async () => {
  let deliver: (() => void) | undefined;
  let unsubscribed = 0;
  const bridge = {
    onWake: (callback: () => void) => {
      deliver = callback;
      return () => {
        unsubscribed += 1;
        deliver = undefined;
      };
    },
  };
  await withWindow({ sdShell: { sessionWake: bridge } }, async () => {
    let called = 0;
    const unsubscribe = subscribeSessionWake(() => { called += 1; });
    deliver?.();
    assert.equal(called, 1, "the renderer must renew on the shell's wake signal");
    unsubscribe();
    assert.equal(unsubscribed, 1, "an unmounted listener must be taken down");
    assert.equal(deliver, undefined);
  });
});
