// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { createElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { ApiClient } from "../src/api.js";
import { ApiRequestError } from "../src/api/auth.js";
import { ResearchPackageDownloadStalledError } from "../src/api/research-package-stream.js";
import { LocaleProvider } from "../src/i18n/index.js";
import { ResearchPackageDialogs } from "../src/research-package/ResearchPackageActions.js";
import { ExportPreviewCache } from "../src/research-package/export-preview-cache.js";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function button(renderer: ReactTestRenderer, name: string): ReactTestInstance {
  return renderer.root.find((item) => item.type === "button" && (item.children.join("") === name || item.findAllByType("strong").some((child) => child.children.join("") === name)));
}

test("evidence export choices update the estimate and custom workspace selection", async () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
  globalThis.document = {
    activeElement: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Document;
  const previews: Array<{ level: string; paths?: string[] }> = [];
  const client = {
    getResearchPackagePreviews: async () => ({ revision: "r1",
      necessary: { revision: "r1", estimatedBytes: 1024, files: [{ path: "data/result.csv", size: 20, selected: true }, { path: "analysis.ipynb", size: 40, selected: false }], omissions: [] },
      complete: { revision: "r1", estimatedBytes: 2048, files: [{ path: "data/result.csv", size: 20, selected: true }, { path: "analysis.ipynb", size: 40, selected: true }], omissions: [] },
      completeWithTrajectory: { revision: "r1", estimatedBytes: 4096, files: [], omissions: [] },
      completeWithMemoryGraph: { revision: "r1", estimatedBytes: 8192, files: [], omissions: [] },
      completeWithTrajectoryAndMemoryGraph: { revision: "r1", estimatedBytes: 16384, files: [], omissions: [] },
    }),
    previewResearchPackage: async (_projectId: string, _sessionId: string, level: string, paths?: string[]) => {
      previews.push({ level, paths });
      return { estimatedBytes: level === "complete" ? 2048 : 1024, files: [{ path: "data/result.csv", size: 20 }, { path: "analysis.ipynb", size: 40 }].map((file) => ({ ...file, selected: paths ? paths.includes(file.path) : level === "complete" || file.path === "data/result.csv" })), omissions: ["省略历史轨迹"] };
    },
    exportResearchPackage: async () => new Response(),
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  try {
    await new ExportPreviewCache(client).refreshDefaults("project-a", "session-a");
    await act(async () => {
      renderer = create(createElement(LocaleProvider, { initialLocale: "zh-CN" }, createElement(ResearchPackageDialogs, {
        client,
        onClose: () => undefined,
        target: { projectId: "project-a", sessionId: "session-a", kind: "package" },
      })));
    });
    assert.ok(renderer!.root.findByProps({ role: "dialog" }));
    assert.ok(renderer!.root.findAllByType("strong").some((node) => node.children.join("").includes("预计 1.0 KiB")));
    assert.deepEqual(renderer!.root.findAllByType("input").map((node) => node.props.checked), [true, false]);
    await act(async () => { button(renderer!, "完整导出").props.onClick(); });
    await act(async () => { await Promise.resolve(); });
    assert.ok(renderer!.root.findAllByType("strong").some((node) => node.children.join("").includes("预计 2.0 KiB")));
    const checkboxes = renderer!.root.findAll((item) => item.type === "input" && item.props.type === "checkbox");
    await act(async () => { checkboxes[0]!.props.onChange({ target: { checked: false } }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 220)); });
    assert.ok(previews.some((item) => item.paths?.length === 1 && item.paths[0] === "analysis.ipynb"));
    await act(async () => { button(renderer!, "必要导出").props.onClick(); });
    assert.equal(previews.filter((item) => item.level === "necessary" && !item.paths).length, 0, "switching back reuses the necessary background preview");
    assert.deepEqual(renderer!.root.findAllByType("input").map((node) => node.props.checked), [true, false]);
    await act(async () => { renderer!.root.findAllByType("input")[0]!.props.onChange({ target: { checked: false } }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 220)); });
    assert.deepEqual(previews.at(-1)?.paths, []);
    assert.deepEqual(renderer!.root.findAllByType("input").map((node) => node.props.checked), [false, false]);
    await act(async () => { button(renderer!, "完整导出").props.onClick(); });
    assert.equal(previews.filter((item) => item.level === "complete" && !item.paths).length, 0);
    assert.deepEqual(renderer!.root.findAllByType("input").map((node) => node.props.checked), [true, true, false, false]);
    const toggles = renderer!.root.findAllByProps({ className: "research-export-toggle" });
    await act(async () => { toggles[1]!.findByType("input").props.onChange({ target: { checked: true } }); });
    assert.ok(renderer!.root.findAllByType("strong").some((node) => node.children.join("").includes("预计 8.0 KiB")));
    await act(async () => { toggles[0]!.findByType("input").props.onChange({ target: { checked: true } }); });
    assert.ok(renderer!.root.findAllByType("strong").some((node) => node.children.join("").includes("预计 16.0 KiB")));
    assert.equal(renderer!.root.findAll((item) => item.type === "button" && item.children.join("") === "刷新大小").length, 0);
    assert.equal(previews.filter((item) => item.level === "complete" && !item.paths).length, 0, "default previews are ready before the dialog opens");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});


const exportProfileView = (fullTrajectory: boolean) => ({
  level: "complete" as const,
  included: { messages: 3, artifactVersions: 1, executionRuns: 2, trajectoryEvents: fullTrajectory ? 5 : 0, memoryNodes: 0 },
  capabilities: { fullTrajectory, fullMemoryGraph: false },
});

/** The shape `/research-package/preview` answers after the size fallback (#1539 A2). */
const sizeDroppedPreview = () => ({
  revision: "r1", estimatedBytes: 1024,
  files: [{ path: "data/result.csv", size: 20, selected: true }],
  omissions: ["完整轨迹已被省略：包含完整轨迹时 records.json 为 702240776 字节，超过导入端 67108864 字节的元数据上限。"],
  exportProfile: exportProfileView(false),
  trajectoryOmittedForSize: true,
});

const completePreview = () => ({
  revision: "r1", estimatedBytes: 4096,
  files: [{ path: "data/result.csv", size: 20, selected: true }],
  omissions: [],
  exportProfile: exportProfileView(true),
});

for (const { locale, sentence, generic } of [
  { locale: "zh-CN" as const, sentence: "轨迹已省略", generic: "包含轨迹摘要" },
  { locale: "en" as const, sentence: "The trajectory was omitted", generic: "A trajectory summary is included" },
]) {
  test(`the export dialog names a size-dropped trajectory before writing the file (${locale})`, async () => {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
    globalThis.document = {
      activeElement: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    } as unknown as Document;
    const necessary = { revision: "r1", estimatedBytes: 1024, files: [{ path: "data/result.csv", size: 20, selected: true }], omissions: [], exportProfile: exportProfileView(false) };
    const client = {
      getResearchPackagePreviews: async () => ({ revision: "r1", necessary, complete: completePreview(),
        completeWithTrajectory: sizeDroppedPreview(), completeWithMemoryGraph: completePreview(),
        completeWithTrajectoryAndMemoryGraph: sizeDroppedPreview() }),
      previewResearchPackage: async () => sizeDroppedPreview(),
      getSession: async () => ({ title: "session" }),
    } as unknown as ApiClient;
    let renderer: ReactTestRenderer | undefined;
    try {
      await new ExportPreviewCache(client).refreshDefaults("project-a", "session-a");
      await act(async () => {
        renderer = create(createElement(LocaleProvider, { initialLocale: locale }, createElement(ResearchPackageDialogs, {
          client,
          onClose: () => undefined,
          target: { projectId: "project-a", sessionId: "session-a", kind: "package" },
        })));
      });
      // Complete profile, then the full-trajectory toggle: that selection is the one
      // the preview answers with the dropped profile.
      const profileButtons = renderer!.root.findAll((item) => item.type === "button" && typeof item.props.onClick === "function" && item.props["aria-pressed"] !== undefined);
      await act(async () => { profileButtons[1]!.props.onClick(); });
      const toggles = renderer!.root.findAllByProps({ className: "research-export-toggle" });
      await act(async () => { toggles[0]!.findByType("input").props.onChange({ target: { checked: true } }); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 260)); });
      const rendered = JSON.stringify(renderer!.toJSON());
      assert.ok(rendered.includes(sentence), `the dialog says the trajectory was dropped, got: ${rendered.slice(0, 400)}`);
      assert.ok(!rendered.includes(generic), "a dropped trajectory is not described as a retained summary");
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      globalThis.document = previousDocument;
      globalThis.window = previousWindow;
    }
  });
}

test("an export that keeps its trajectory shows neither trajectory notice", async () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
  globalThis.document = {
    activeElement: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Document;
  const necessary = { revision: "r1", estimatedBytes: 1024, files: [], omissions: [], exportProfile: exportProfileView(false) };
  const client = {
    getResearchPackagePreviews: async () => ({ revision: "r1", necessary, complete: completePreview(),
      completeWithTrajectory: completePreview(), completeWithMemoryGraph: completePreview(),
      completeWithTrajectoryAndMemoryGraph: completePreview() }),
    previewResearchPackage: async () => completePreview(),
    getSession: async () => ({ title: "session" }),
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  try {
    await new ExportPreviewCache(client).refreshDefaults("project-a", "session-a");
    await act(async () => {
      renderer = create(createElement(LocaleProvider, { initialLocale: "zh-CN" }, createElement(ResearchPackageDialogs, {
        client,
        onClose: () => undefined,
        target: { projectId: "project-a", sessionId: "session-a", kind: "package" },
      })));
    });
    const profileButtons = renderer!.root.findAll((item) => item.type === "button" && typeof item.props.onClick === "function" && item.props["aria-pressed"] !== undefined);
    await act(async () => { profileButtons[1]!.props.onClick(); });
    const toggles = renderer!.root.findAllByProps({ className: "research-export-toggle" });
    await act(async () => { toggles[0]!.findByType("input").props.onChange({ target: { checked: true } }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 260)); });
    const rendered = JSON.stringify(renderer!.toJSON());
    assert.ok(!rendered.includes("轨迹已省略"), "a package that fits carries no trajectory notice");
    assert.ok(!rendered.includes("包含轨迹摘要"), "and no summary notice either");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});



test("an over-bound metadata selection is named and cannot be exported", async () => {
  // #1539 F2: the preview reports the state, and the dialog must neither promise an
  // export nor let the user start one that can only fail. The complete profiles are
  // over the bound; the necessary one still fits and must stay selectable.
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
  globalThis.document = {
    activeElement: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Document;
  const overBound = {
    revision: "r1", estimatedBytes: 1024, files: [], omissions: [],
    exportProfile: exportProfileView(true), recordsBytes: 73_403_247, metadataMaxBytes: 67_108_864, metadataTooLarge: true,
  };
  const necessary = { ...overBound, recordsBytes: 2_707, metadataTooLarge: undefined, exportProfile: exportProfileView(false) };
  const client = {
    getResearchPackagePreviews: async () => ({ revision: "r1", necessary, complete: overBound,
      completeWithTrajectory: overBound, completeWithMemoryGraph: overBound, completeWithTrajectoryAndMemoryGraph: overBound }),
    previewResearchPackage: async () => overBound,
    getSession: async () => ({ title: "session" }),
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  try {
    await new ExportPreviewCache(client).refreshDefaults("project-a", "session-a");
    await act(async () => {
      renderer = create(createElement(LocaleProvider, { initialLocale: "zh-CN" }, createElement(ResearchPackageDialogs, {
        client,
        onClose: () => undefined,
        target: { projectId: "project-a", sessionId: "session-a", kind: "package" },
      })));
    });
    const profileButtons = renderer!.root.findAll((item) => item.type === "button" && typeof item.props.onClick === "function" && item.props["aria-pressed"] !== undefined);
    await act(async () => { profileButtons[1]!.props.onClick(); });
    const rendered = JSON.stringify(renderer!.toJSON());
    assert.ok(rendered.includes("超出导入端的元数据上限"), `the dialog says why, got: ${rendered.slice(0, 400)}`);
    const buttons = renderer!.root.findAllByType("button");
    const immediate = buttons.find((item) => item.children.join("") === "立即导出");
    const background = buttons.find((item) => item.children.join("") === "后台导出");
    assert.equal(immediate?.props.disabled, true, "no export can be started from an over-bound selection");
    assert.equal(background?.props.disabled, true, "neither foreground nor background export");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});


for (const scenario of ["pending", "replaced", "timed out"] as const) {
  test(`custom export preview handles ${scenario} independently of default polling`, async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
    globalThis.document = { activeElement: null, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as Document;
    const files = [{ path: "one.csv", size: 1, selected: true }, { path: "two.csv", size: 2, selected: false }];
    const preview = { revision: "r1", estimatedBytes: 1_024, files, omissions: [] };
    const defaults = { revision: "r1", necessary: preview, complete: preview, completeWithTrajectory: preview, completeWithMemoryGraph: preview, completeWithTrajectoryAndMemoryGraph: preview };
    const requests: Array<{ paths?: string[]; signal?: AbortSignal }> = [];
    let releaseStale: ((value: typeof preview) => void) | undefined;
    let defaultPolls = 0;
    const client = {
      getResearchPackagePreviews: async () => {
        if (++defaultPolls > 1) throw new ApiRequestError("default refresh failed", 500);
        return defaults;
      },
      previewResearchPackage: async (...[, , , paths, , , signal]: Parameters<ApiClient["previewResearchPackage"]>) => {
        requests.push({ paths, signal });
        if (scenario === "replaced" && requests.length === 1) {
          return new Promise<typeof preview>((resolve) => { releaseStale = resolve; });
        }
        if (scenario === "timed out" && requests.length === 1) {
          return new Promise<typeof preview>((_, reject) => {
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
          });
        }
        if (scenario === "pending" && requests.length === 1) {
          throw new ApiRequestError("still pending", 202, "EXPORT_PREVIEW_PENDING");
        }
        return { ...preview, estimatedBytes: 2_048, files: files.map((file) => ({ ...file, selected: paths!.includes(file.path) })) };
      },
    } as unknown as ApiClient;
    let renderer: ReactTestRenderer | undefined;
    try {
      await act(async () => {
        renderer = create(createElement(LocaleProvider, { initialLocale: "en-US" }, createElement(ResearchPackageDialogs, {
          client,
          onClose: () => undefined,
          target: { projectId: "project-a", sessionId: "session-a", kind: "package" },
        })));
      });
      const tick = async (milliseconds: number) => { await act(async () => { context.mock.timers.tick(milliseconds); }); };
      const select = async (index: number, checked: boolean) => {
        await act(async () => { renderer!.root.findAllByType("input")[index]!.props.onChange({ target: { checked } }); });
      };
      await select(1, true);
      await tick(180);
      assert.deepEqual(requests[0]?.paths, ["one.csv", "two.csv"]);
      assert.equal(button(renderer!, "Immediate export").props.disabled, true);
      assert.equal(button(renderer!, "Background export").props.disabled, true);
      if (scenario === "pending") {
        assert.equal(renderer!.root.findAllByProps({ role: "alert" }).length, 0);
        await tick(1_000);
        assert.deepEqual(requests[1]?.paths, requests[0]?.paths);
      } else if (scenario === "replaced") {
        await select(0, false);
        assert.equal(requests[0]?.signal?.aborted, true);
        await tick(180);
        assert.deepEqual(requests[1]?.paths, ["two.csv"]);
        await act(async () => { releaseStale?.(preview); });
      } else {
        await tick(10_000);
        assert.equal(requests[0]?.signal?.aborted, true);
        assert.match(renderer!.root.findByProps({ role: "alert" }).children.join(""), /taking longer than expected/);
        await act(async () => { button(renderer!, "Retry").props.onClick(); });
        await tick(180);
        assert.deepEqual(requests[1]?.paths, requests[0]?.paths);
      }
      await tick(3_000);
      assert.ok(defaultPolls > 1);
      assert.equal(requests.length, 2);
      assert.equal(button(renderer!, "Immediate export").props.disabled, false);
      assert.equal(button(renderer!, "Background export").props.disabled, false);
      assert.ok(renderer!.root.findAllByType("strong").some((node) => node.children.join("").includes("2.0 KiB")));
      assert.equal(renderer!.root.findAllByProps({ role: "alert" }).length, 0);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      globalThis.document = previousDocument;
      globalThis.window = previousWindow;
      context.mock.timers.reset();
    }
  });
}

test("file selection shows inspection progress immediately and supports success, failure and retry", async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { activeElement: null, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as Document;
  let resolve!: (value: unknown) => void, reject!: (reason: Error) => void, closed = 0;
  const client = { inspectResearchPackage: () => new Promise((done, fail) => { resolve = done; reject = fail; }) } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  const selected = { name: "研究证据.sdresearch", size: 1024 };
  try {
    await act(async () => { renderer = create(createElement(LocaleProvider, { initialLocale: "zh-CN" }, createElement(ResearchPackageDialogs, { client, target: { projectId: "p", sessionId: "s", kind: "import" }, onClose: () => { closed++; } }))); });
    await act(async () => { renderer!.root.findByProps({ type: "file" }).props.onChange({ target: { files: [selected] } }); });
    assert.ok(renderer!.root.findByProps({ role: "status" }));
    assert.ok(renderer!.root.findByType("h3").children.join("").includes("正在读取证据包"));
    assert.equal(renderer!.root.findByProps({ "aria-label": "关闭" }).props.disabled, true);
    await act(async () => { reject(new Error("Invalid research package")); });
    assert.equal(renderer!.root.findByProps({ role: "alert" }).children.join(""), "Invalid research package");
    assert.ok(button(renderer!, "选择证据包"));
    assert.equal(renderer!.root.findByProps({ "aria-label": "关闭" }).props.disabled, false);
    await act(async () => { renderer!.root.findByProps({ type: "file" }).props.onChange({ target: { files: [selected] } }); });
    await act(async () => { resolve({ recordsBytes: 512, objectCount: 1, manifest: { source: { title: "原研究" } } }); });
    assert.ok(button(renderer!, "导入证据包"));
    assert.equal(renderer!.root.findAllByProps({ role: "status" }).length, 0);
    assert.equal(closed, 0);
    await act(async () => { button(renderer!, "重新选择").props.onClick(); });
    assert.ok(renderer!.root.findByProps({ type: "file" }));
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.document = previousDocument;
  }
});
test("a deleted scope keeps the last estimate but disables both export buttons", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
  globalThis.document = { activeElement: null, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as Document;
  const preview = { revision: "r1", estimatedBytes: 1024, files: [{ path: "data/result.csv", size: 20, selected: true }], omissions: [] };
  const defaults = { revision: "r1", necessary: preview, complete: preview, completeWithTrajectory: preview, completeWithMemoryGraph: preview, completeWithTrajectoryAndMemoryGraph: preview };
  let fail = false;
  const client = {
    getResearchPackagePreviews: async () => {
      if (fail) throw new ApiRequestError("该项目或会话已不存在；上方为删除前的大小，已不能导出。", 410, "EXPORT_PREVIEW_RESOURCE_DELETED");
      return defaults;
    },
    previewResearchPackage: async () => preview,
    exportResearchPackage: async () => new Response(),
    startResearchPackageExport: async () => ({ id: "task", status: "queued", filename: "x.sdresearch" }),
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  try {
    await new ExportPreviewCache(client).refreshDefaults("project-a", "session-a");
    await act(async () => {
      renderer = create(createElement(LocaleProvider, { initialLocale: "zh-CN" }, createElement(ResearchPackageDialogs, {
        client,
        onClose: () => undefined,
        target: { projectId: "project-a", sessionId: "session-a", kind: "package" },
      })));
    });
    // Ready to export while the scope exists.
    assert.equal(button(renderer!, "立即导出").props.disabled, false);
    assert.ok(renderer!.root.findAllByType("strong").some((node) => node.children.join("").includes("预计 1.0 KiB")));
    // The Project is deleted elsewhere; the dialog's own 3 s poll answers `deleted`.
    fail = true;
    await act(async () => { context.mock.timers.tick(3_000); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(button(renderer!, "立即导出").props.disabled, true, "a gone scope cannot be exported");
    assert.equal(button(renderer!, "后台导出").props.disabled, true);
    // The last estimate stays on screen as the pre-deletion snapshot, and the
    // sentence points at it (above, never below — #1074 F6).
    assert.ok(renderer!.root.findAllByType("strong").some((node) => node.children.join("").includes("预计 1.0 KiB")));
    assert.equal(renderer!.root.findByProps({ role: "alert" }).children.join(""), "该项目或会话已不存在；上方为删除前的大小，已不能导出。");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
    context.mock.timers.reset();
  }
});

test("a scope already gone at open claims no snapshot and stops promising a size", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
  globalThis.document = { activeElement: null, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as Document;
  const client = {
    getResearchPackagePreviews: async () => { throw new ApiRequestError("该项目或会话已不存在；上方为删除前的大小，已不能导出。", 410, "EXPORT_PREVIEW_RESOURCE_DELETED"); },
    previewResearchPackage: async () => ({ revision: "r1", estimatedBytes: 1024, files: [], omissions: [] }),
    exportResearchPackage: async () => new Response(),
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  try {
    // No refreshDefaults() for this scope: the dialog opens with no cached
    // snapshot, which is the state the F6 finding is about.
    await act(async () => {
      renderer = create(createElement(LocaleProvider, { initialLocale: "zh-CN" }, createElement(ResearchPackageDialogs, {
        client,
        onClose: () => undefined,
        target: { projectId: "project-gone", sessionId: "session-gone", kind: "package" },
      })));
    });
    await act(async () => { await Promise.resolve(); });
    assert.equal(button(renderer!, "立即导出").props.disabled, true);
    // Without a snapshot the sentence must not claim there is one.
    assert.equal(renderer!.root.findByProps({ role: "alert" }).children.join(""), "该项目或会话已不存在，已无法再读取大小。");
    // And nothing will ever be calculated, so the dialog must not keep saying it will.
    const strongs = renderer!.root.findAllByType("strong").map((node) => node.children.join(""));
    assert.equal(strongs.some((text) => text.includes("正在计算大小")), false);
    assert.ok(strongs.includes("—"), `expected the estimate to read as unavailable, got ${JSON.stringify(strongs)}`);
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
    context.mock.timers.reset();
  }
});

test("a gone scope still admits the sizes its scope cards are showing", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
  globalThis.document = { activeElement: null, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as Document;
  const preview = { revision: "r1", estimatedBytes: 1024, files: [{ path: "data/result.csv", size: 20, selected: true }], omissions: [] };
  const defaults = { revision: "r1", necessary: preview, complete: { ...preview, estimatedBytes: 2048 }, completeWithTrajectory: preview, completeWithMemoryGraph: preview, completeWithTrajectoryAndMemoryGraph: preview };
  let fail = false;
  const client = {
    getResearchPackagePreviews: async () => {
      if (fail) throw new ApiRequestError("该项目或会话已不存在；上方为删除前的大小，已不能导出。", 410, "EXPORT_PREVIEW_RESOURCE_DELETED");
      return defaults;
    },
    // Changing the file selection asks for a custom preview; after the deletion
    // that request answers 404, so the estimate stays empty while the two scope
    // cards keep the sizes they read from the cached defaults.
    previewResearchPackage: async () => {
      throw new ApiRequestError("Preview file is no longer available", 404, "EXPORT_PREVIEW_RESOURCE_DELETED");
    },
    exportResearchPackage: async () => new Response(),
    startResearchPackageExport: async () => ({ id: "task", status: "queued", filename: "x.sdresearch" }),
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  try {
    await new ExportPreviewCache(client).refreshDefaults("project-select", "session-select");
    await act(async () => {
      renderer = create(createElement(LocaleProvider, { initialLocale: "zh-CN" }, createElement(ResearchPackageDialogs, {
        client,
        onClose: () => undefined,
        target: { projectId: "project-select", sessionId: "session-select", kind: "package" },
      })));
    });
    const checked = renderer!.root.findAll((item) => item.type === "input" && item.props.type === "checkbox" && item.props.checked === true);
    assert.ok(checked.length > 0, "the dialog must list the selectable workspace file");
    await act(async () => { checked[0]!.props.onChange({ target: { checked: false } }); });
    assert.equal(renderer!.root.findAllByType("strong").some((node) => node.children.join("") === "预计 1.0 KiB"), false, "the estimate is gone once a custom selection is pending");
    fail = true;
    // The gone answer arrives through the dialog's own poll; wait for the state
    // instead of counting microtasks, so the assertion does not depend on how
    // many awaits the microtask queue happens to need on a given host.
    const alertText = () => renderer!.root.findAll((item) => item.props?.role === "alert").map((item) => item.children.join("")).join("|");
    for (let attempt = 0; attempt < 20 && !alertText().includes("上方为删除前的大小"); attempt += 1) {
      await act(async () => { context.mock.timers.tick(3_000); });
      await act(async () => { await Promise.resolve(); });
    }
    // The estimate is empty, but both cards still carry their sizes from the
    // cached defaults — so the sentence must admit that sizes remain visible.
    const strongs = renderer!.root.findAllByType("strong").map((node) => node.children.join("")).join("|");
    assert.ok(strongs.includes("—"), `the estimate should read as unavailable, got ${strongs}`);
    const rendered = renderer!.root.findAll((item) => typeof item.type === "string")
      .map((item) => item.children.filter((child) => typeof child === "string").join("")).join("|");
    assert.ok(rendered.includes("1.0 KiB") && rendered.includes("2.0 KiB"), `the scope cards keep their sizes: ${rendered}`);
    assert.equal(alertText(), "该项目或会话已不存在；上方为删除前的大小，已不能导出。");
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
    context.mock.timers.reset();
  }
});
test("canceling a foreground package export aborts its request", async () => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
  globalThis.document = {
    activeElement: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  } as unknown as Document;
  const preview = { revision: "r1", estimatedBytes: 1024, files: [], omissions: [] };
  const defaults = {
    revision: "r1",
    necessary: preview,
    complete: preview,
    completeWithTrajectory: preview,
    completeWithMemoryGraph: preview,
    completeWithTrajectoryAndMemoryGraph: preview,
  };
  let receivedSignal: AbortSignal | undefined;
  const client = {
    getResearchPackagePreviews: async () => defaults,
    exportResearchPackage: async (...args: unknown[]) => {
      receivedSignal = args.at(-1) as AbortSignal | undefined;
      return await new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
        if (receivedSignal?.aborted) abort();
        else receivedSignal?.addEventListener("abort", abort, { once: true });
      });
    },
  } as unknown as ApiClient;
  let renderer: ReactTestRenderer | undefined;
  try {
    await new ExportPreviewCache(client).refreshDefaults("project-cancel", "session-cancel");
    await act(async () => {
      renderer = create(createElement(LocaleProvider, { initialLocale: "zh-CN" }, createElement(ResearchPackageDialogs, {
        client,
        onClose: () => undefined,
        target: { projectId: "project-cancel", sessionId: "session-cancel", kind: "package" },
      })));
    });
    await act(async () => { await Promise.resolve(); });
    await act(async () => { void button(renderer!, "立即导出").props.onClick(); await Promise.resolve(); });
    assert.ok(receivedSignal, "the export request should receive a caller-owned signal");
    await act(async () => { button(renderer!, "取消").props.onClick(); await Promise.resolve(); });
    assert.equal(receivedSignal.aborted, true);
  } finally {
    if (renderer) await act(async () => renderer!.unmount());
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  }
});

for (const { locale, exportLabel, expected } of [
  { locale: "zh-CN", exportLabel: "立即导出", expected: "证据包下载长时间没有收到数据。请检查网络连接后重试。" },
  { locale: "en", exportLabel: "Immediate export", expected: "The evidence package download stalled. Check your connection and try again." },
] as const) {
  test(`foreground export shows the localized download stall alert (${locale})`, async () => {
    const previousDocument = globalThis.document;
    const previousWindow = globalThis.window;
    globalThis.window = { setInterval, clearInterval } as unknown as Window & typeof globalThis;
    globalThis.document = {
      activeElement: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    } as unknown as Document;
    const preview = { revision: "r1", estimatedBytes: 1024, files: [], omissions: [] };
    const client = {
      getResearchPackagePreviews: async () => ({
        revision: "r1",
        necessary: preview,
        complete: preview,
        completeWithTrajectory: preview,
        completeWithMemoryGraph: preview,
        completeWithTrajectoryAndMemoryGraph: preview,
      }),
      exportResearchPackage: async () => { throw new ResearchPackageDownloadStalledError(); },
    } as unknown as ApiClient;
    const target = { projectId: "project-stall", sessionId: "session-stall", kind: "package" } as const;
    let renderer: ReactTestRenderer | undefined;
    try {
      await new ExportPreviewCache(client).refreshDefaults(target.projectId, target.sessionId);
      await act(async () => {
        renderer = create(createElement(LocaleProvider, { initialLocale: locale }, createElement(ResearchPackageDialogs, {
          client, onClose: () => assert.fail("a stalled export should leave the dialog open"), target,
        })));
      });
      const immediateExport = button(renderer!, exportLabel);
      assert.equal(immediateExport.props.disabled, false);
      await act(async () => { await immediateExport.props.onClick(); });
      assert.deepEqual(renderer!.root.findAllByProps({ role: "alert" }).map(alert => alert.children.join("")), [expected]);
    } finally {
      if (renderer) await act(async () => renderer!.unmount());
      globalThis.document = previousDocument;
      globalThis.window = previousWindow;
    }
  });
}
