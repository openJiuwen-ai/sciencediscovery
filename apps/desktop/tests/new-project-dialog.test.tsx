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

// #2142: the new-Project dialog is the only place the app chooses an external
// workspace. These cases pin the two things it must not get wrong: a folder the
// shell handed out travels with the Project, and a surface without a shell
// creates the managed Project instead of inventing a path.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import React from "react";

import { getLanguage, setLanguage, TEXT } from "../src/text.js";
import { NewProjectDialog } from "../src/views/NewProjectDialog.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

function buttons(renderer: ReactTestRenderer) {
  return renderer.root.findAll((node) => node.type === "button");
}

function buttonWithLabel(renderer: ReactTestRenderer, label: string) {
  return buttons(renderer).find((node) => JSON.stringify(node.props.children).includes(label));
}

async function withWindow<T>(value: unknown, body: () => Promise<T> | T): Promise<T> {
  const host = globalThis as { window?: unknown };
  const previous = host.window;
  host.window = value;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete host.window;
    else host.window = previous;
  }
}

async function renderDialog(painted: (view: ReactTestRenderer) => void): Promise<void> {
  let view!: ReactTestRenderer;
  await act(async () => {
    view = create(
      <NewProjectDialog
        accept={TEXT.menu.confirm}
        onCancel={() => undefined}
        onSubmit={() => undefined}
        projects={[]}
        title={TEXT.sidebar.newProject}
      />,
    );
  });
  try {
    painted(view);
  } finally {
    await act(async () => { view.unmount(); });
  }
}

describe("the new-Project dialog", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  it("carries a folder picked by the shell into the submitted Project", async () => {
    const previousWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      sdShell: {
        projectFolders: {
          open: async () => ({ ok: true }),
          pick: async () => ({ path: "/home/me/repo" }),
        },
      },
    };
    const submitted: Array<{ name: string; root?: string }> = [];
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <NewProjectDialog
          accept={TEXT.menu.confirm}
          onCancel={() => undefined}
          onSubmit={(name, externalRoot) => submitted.push({ name, root: externalRoot })}
          projects={[]}
          title={TEXT.sidebar.newProject}
        />,
      );
    });
    try {
      const input = view.root.findByType("input");
      await act(async () => { input.props.onChange({ target: { value: "我的仓库" } }); });

      const choose = buttonWithLabel(view, TEXT.projectFolders.choose);
      assert.ok(choose, "the dialog offers the native folder picker");
      await act(async () => { await choose!.props.onClick(); });
      assert.match(JSON.stringify(view.toJSON()), /\/home\/me\/repo/, "the chosen folder is shown before submitting");

      const accept = buttonWithLabel(view, TEXT.menu.confirm);
      assert.ok(accept);
      await act(async () => { accept!.props.onClick(); });
      assert.deepEqual(submitted, [{ name: "我的仓库", root: "/home/me/repo" }]);
    } finally {
      (globalThis as { window?: unknown }).window = previousWindow;
    }
  });

  it("creates the managed Project, and says so, when there is no shell", async () => {
    const submitted: Array<{ name: string; root?: string }> = [];
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(
        <NewProjectDialog
          accept={TEXT.menu.confirm}
          onCancel={() => undefined}
          onSubmit={(name, externalRoot) => submitted.push({ name, root: externalRoot })}
          projects={[]}
          title={TEXT.sidebar.newProject}
        />,
      );
    });
    const painted = JSON.stringify(view.toJSON());
    assert.match(painted, new RegExp(TEXT.projectFolders.noShell), "a browser says it cannot reach a local folder");
    assert.doesNotMatch(painted, /\/home\//, "no path is invented without the shell");

    const input = view.root.findByType("input");
    await act(async () => { input.props.onChange({ target: { value: "Managed" } }); });
    const accept = buttonWithLabel(view, TEXT.menu.confirm);
    await act(async () => { accept!.props.onClick(); });
    assert.deepEqual(submitted, [{ name: "Managed", root: undefined }]);
  });

  it("shows the Windows-only unsandboxed warning only on win32 in both locales", async () => {
    const previousLanguage = getLanguage();
    const shellBridge = { open: async () => ({ ok: true }), pick: async () => ({ path: "/home/me/repo" }) };
    try {
      for (const language of ["zh-CN", "en"] as const) {
        setLanguage(language);
        const hint = TEXT.projectFolders.hint;
        const warning = TEXT.projectFolders.windowsUnsandboxed;
        assert.ok(warning.length > 0, "the Windows warning has copy in both locales");
        assert.ok(!hint.includes(warning), "the shared hint stays platform-neutral");
        if (language === "zh-CN") {
          assert.doesNotMatch(hint, /Windows|沙箱/u);
          assert.match(warning, /Windows 上运行的命令没有操作系统级沙箱隔离/u);
        } else {
          assert.doesNotMatch(hint, /Windows|sandbox/iu);
          assert.match(warning, /Commands run on Windows have no operating-system sandbox isolation/u);
        }

        const cases: Array<{ label: string; window: unknown; warning: boolean }> = [
          { label: "win32", window: { sdShell: { platform: "win32", projectFolders: shellBridge } }, warning: true },
          { label: "darwin", window: { sdShell: { platform: "darwin", projectFolders: shellBridge } }, warning: false },
          { label: "no shell", window: {}, warning: false },
          { label: "no window", window: undefined, warning: false },
        ];
        for (const testCase of cases) {
          await withWindow(testCase.window, () => renderDialog((view) => {
            const painted = JSON.stringify(view.toJSON());
            assert.ok(painted.includes(hint), `${language} ${testCase.label} keeps the general folder hint`);
            assert.equal(
              painted.includes(warning),
              testCase.warning,
              `${language} ${testCase.label} ${testCase.warning ? "shows" : "hides"} the Windows warning`,
            );
          }));
        }
      }
    } finally {
      setLanguage(previousLanguage);
    }
  });
});
