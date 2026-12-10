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
import { createElement } from "react";

import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "../src/app/panel-width.js";
import { useSidebarWidth, type SidebarResize } from "../src/app/use-sidebar-width.js";
import { SIDEBAR_WIDTH_STORAGE_KEY } from "../src/state/storage.js";
import { act, create } from "./support/dom-renderer.js";

// `react-test-renderer` only flushes effects inside `act` when the environment
// declares itself an act environment.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The hook `App` mounts, read back the way the splitter reads it. */
let latest: SidebarResize | undefined;
let panelOpen = false;

function Probe(): null {
  latest = useSidebarWidth(panelOpen);
  return null;
}

interface FakeShell {
  /** What is in `SIDEBAR_WIDTH_STORAGE_KEY`, parsed the way the hook reads it. */
  remembered(): unknown;
  /** Lay the window out at a new viewport width, as a resize does. */
  resizeTo(viewportWidth: number): Promise<void>;
  restore(): void;
}

function installShell(viewportWidth: number, rememberedWidth?: number): FakeShell {
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown): void => {
    if (!previous.has(key)) previous.set(key, Object.getOwnPropertyDescriptor(globals, key));
    // Node 22 exposes some of these as getters, so a descriptor is the only way
    // in and the only way back out.
    Object.defineProperty(globals, key, { configurable: true, value, writable: true });
  };
  const values = new Map<string, string>();
  if (rememberedWidth !== undefined) values.set(SIDEBAR_WIDTH_STORAGE_KEY, JSON.stringify(rememberedWidth));
  install("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    removeItem: (key: string) => { values.delete(key); },
    setItem: (key: string, value: string) => { values.set(key, String(value)); },
  });
  const listeners = new Set<() => void>();
  const fakeWindow = {
    innerWidth: viewportWidth,
    addEventListener: (type: string, listener: () => void) => {
      if (type === "resize") listeners.add(listener);
    },
    removeEventListener: (type: string, listener: () => void) => { listeners.delete(listener); },
  };
  install("window", fakeWindow);
  // The drag pins the cursor and selection through `document.body`, which the
  // renderer's fake shell does not provide.
  const bodyClasses = new Set<string>();
  install("document", {
    body: {
      classList: {
        add: (name: string) => { bodyClasses.add(name); },
        remove: (name: string) => { bodyClasses.delete(name); },
      },
    },
  });

  return {
    remembered: () => JSON.parse(values.get(SIDEBAR_WIDTH_STORAGE_KEY) ?? "null"),
    resizeTo: async (next: number) => {
      fakeWindow.innerWidth = next;
      await act(async () => { for (const listener of listeners) listener(); });
    },
    restore: () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else delete globals[key];
      }
    },
  };
}

async function mount(): Promise<ReturnType<typeof create>> {
  let renderer: ReturnType<typeof create> | undefined;
  await act(async () => {
    renderer = create(createElement(Probe));
  });
  return renderer!;
}

/** The splitter's element as the pointer handlers see it: pointer capture and
 *  the four listeners the drag registers. */
function pointerHandle() {
  const listeners = new Map<string, (event: { clientX: number }) => void>();
  return {
    addEventListener: (type: string, listener: (event: { clientX: number }) => void) => {
      listeners.set(type, listener);
    },
    removeEventListener: (type: string) => { listeners.delete(type); },
    setPointerCapture: () => {},
    fire(type: string, clientX: number) {
      listeners.get(type)?.({ clientX });
    },
    listening(): readonly string[] { return [...listeners.keys()]; },
  };
}

test("nothing stored starts at the width the stylesheet draws", async () => {
  const shell = installShell(1800);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, SIDEBAR_DEFAULT_WIDTH);
    assert.equal(shell.remembered(), null);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("a drag follows the pointer and remembers where it stopped", async () => {
  const shell = installShell(1800, SIDEBAR_DEFAULT_WIDTH);
  try {
    const renderer = await mount();
    const handle = pointerHandle();
    await act(async () => {
      latest?.start({ clientX: 1000, currentTarget: handle, pointerId: 1 } as unknown as React.PointerEvent<HTMLElement>);
    });
    // The task column is on the left, so dragging right widens it.
    await act(async () => { handle.fire("pointermove", 1064); });
    assert.equal(latest?.width, 360);
    // Past the maximum the pointer keeps going, and the width stops at 480.
    await act(async () => { handle.fire("pointermove", 1400); });
    assert.equal(latest?.width, SIDEBAR_MAX_WIDTH);
    await act(async () => { handle.fire("pointerup", 1400); });
    assert.equal(shell.remembered(), SIDEBAR_MAX_WIDTH);
    assert.deepEqual(handle.listening(), [], "the drag's listeners are removed");
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("a drag that runs past the floor comes back where the pointer is", async () => {
  const shell = installShell(1800, SIDEBAR_DEFAULT_WIDTH);
  try {
    const renderer = await mount();
    const handle = pointerHandle();
    await act(async () => {
      latest?.start({ clientX: 1000, currentTarget: handle, pointerId: 1 } as unknown as React.PointerEvent<HTMLElement>);
    });
    await act(async () => { handle.fire("pointermove", 500); });
    assert.equal(latest?.width, SIDEBAR_MIN_WIDTH);
    await act(async () => { handle.fire("pointerup", 500); });
    assert.equal(shell.remembered(), SIDEBAR_MIN_WIDTH);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("a click with no drag does not overwrite the remembered width", async () => {
  // 900 - 76 - 512 = 312. A press that never moves is not a width the user
  // chose: writing the ceiling here would replace the 480 picked on a wider
  // window, and widening the window again could never give it back.
  const shell = installShell(900, SIDEBAR_MAX_WIDTH);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 312);
    const handle = pointerHandle();
    await act(async () => {
      latest?.start({ clientX: 1000, currentTarget: handle, pointerId: 1 } as unknown as React.PointerEvent<HTMLElement>);
    });
    await act(async () => { handle.fire("pointerup", 1000); });
    assert.equal(shell.remembered(), SIDEBAR_MAX_WIDTH);
    assert.equal(latest?.width, 312);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("an outward-then-back drag returns to where it started", async () => {
  // 1800px leaves the column unclamped, so the edge follows the pointer in
  // both directions. Comparing against the previous move instead of the
  // pre-drag width would ratchet 296 -> 360 and never come back.
  const shell = installShell(1800, SIDEBAR_DEFAULT_WIDTH);
  try {
    const renderer = await mount();
    const handle = pointerHandle();
    await act(async () => {
      latest?.start({ clientX: 1000, currentTarget: handle, pointerId: 1 } as unknown as React.PointerEvent<HTMLElement>);
    });
    await act(async () => { handle.fire("pointermove", 1064); });
    assert.equal(latest?.width, 360);
    await act(async () => { handle.fire("pointermove", 1000); });
    assert.equal(latest?.width, SIDEBAR_DEFAULT_WIDTH, "the edge follows the pointer back");
    // One pixel past the start is one pixel narrower, not a jump past it.
    await act(async () => { handle.fire("pointermove", 990); });
    assert.equal(latest?.width, 286);
    await act(async () => { handle.fire("pointermove", 1000); });
    await act(async () => { handle.fire("pointerup", 1000); });
    assert.equal(shell.remembered(), SIDEBAR_DEFAULT_WIDTH);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("an outward drag at the ceiling keeps the width chosen on a wider window", async () => {
  // Stored 480 renders 312 at 900px. The edge cannot move outward, so a +20px
  // pointer move the user cannot see must not replace the 480 preference with
  // 332; dragging back inward is a width they can see, and does write.
  const shell = installShell(900, SIDEBAR_MAX_WIDTH);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 312);
    const outward = pointerHandle();
    await act(async () => {
      latest?.start({ clientX: 1000, currentTarget: outward, pointerId: 1 } as unknown as React.PointerEvent<HTMLElement>);
    });
    await act(async () => { outward.fire("pointermove", 1020); });
    assert.equal(latest?.width, 312);
    await act(async () => { outward.fire("pointerup", 1020); });
    assert.equal(shell.remembered(), SIDEBAR_MAX_WIDTH);
    await shell.resizeTo(1440);
    assert.equal(latest?.width, SIDEBAR_MAX_WIDTH, "the wide window gives the chosen width back");
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("an inward drag from the clamped edge lowers the preference", async () => {
  const shell = installShell(900, SIDEBAR_MAX_WIDTH);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 312);
    const inward = pointerHandle();
    await act(async () => {
      latest?.start({ clientX: 1000, currentTarget: inward, pointerId: 1 } as unknown as React.PointerEvent<HTMLElement>);
    });
    await act(async () => { inward.fire("pointermove", 980); });
    assert.equal(latest?.width, 292);
    await act(async () => { inward.fire("pointerup", 980); });
    assert.equal(shell.remembered(), 292);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("a narrow window clamps what is drawn and leaves the preference alone", async () => {
  const shell = installShell(1800, SIDEBAR_MAX_WIDTH);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, SIDEBAR_MAX_WIDTH);
    // 900 - 76 - 512 = 312, so the column is drawn narrower...
    await shell.resizeTo(900);
    assert.equal(latest?.width, 312);
    // ...but the resize is not a choice and must not overwrite the stored one.
    assert.equal(shell.remembered(), SIDEBAR_MAX_WIDTH);
    await shell.resizeTo(1800);
    assert.equal(latest?.width, SIDEBAR_MAX_WIDTH, "widening gives the remembered width back");
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("with the panel on screen the column stops where three columns fit", async () => {
  // 1300 - 76 - 480 - 348 = 396. The drag may still ask for 480, and the
  // render folds it back; closing the panel then gives the full width back.
  const shell = installShell(1300, SIDEBAR_MAX_WIDTH);
  try {
    panelOpen = true;
    const renderer = await mount();
    assert.equal(latest?.width, 396);
    // A nudge past the window's ceiling does nothing at all — not even a write
    // of the ceiling in place of the remembered 480.
    await act(async () => { latest?.nudge(16); });
    assert.equal(shell.remembered(), SIDEBAR_MAX_WIDTH);
    assert.equal(latest?.width, 396);
    // End is a request for the bound itself, so it is remembered as asked even
    // when this window can only draw part of the way there.
    await act(async () => { latest?.jumpTo(SIDEBAR_MAX_WIDTH); });
    assert.equal(shell.remembered(), SIDEBAR_MAX_WIDTH);
    await act(async () => { renderer.unmount(); });
  } finally {
    panelOpen = false;
    shell.restore();
  }
});

test("Enter and double-click put the default back", async () => {
  const shell = installShell(1800, 360);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 360);
    await act(async () => { latest?.reset(); });
    assert.equal(latest?.width, SIDEBAR_DEFAULT_WIDTH);
    assert.equal(shell.remembered(), SIDEBAR_DEFAULT_WIDTH);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});

test("a nudge is written only when the window can lay it out", async () => {
  // 900 - 76 - 512 = 312, so a press from 312 has nowhere to go; storing the
  // ceiling would replace the width the user chose on a larger window.
  const shell = installShell(900, SIDEBAR_MAX_WIDTH);
  try {
    const renderer = await mount();
    assert.equal(latest?.width, 312);
    await act(async () => { latest?.nudge(16); });
    assert.equal(shell.remembered(), SIDEBAR_MAX_WIDTH);
    await act(async () => { latest?.nudge(-16); });
    assert.equal(shell.remembered(), 296);
    await act(async () => { renderer.unmount(); });
  } finally {
    shell.restore();
  }
});
