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

// The `/` palette with a catalog larger than its fold: the whole catalog is
// offered, and the arrow keys carry the highlight all the way to the last row
// while the list alone scrolls under it (#2268).
//
// The component test cannot lay a real box out, so the list and the rows are
// modelled the way a browser reports them: each row is one row-height tall,
// positioned at `index * height - scrollTop`, inside a viewport of
// `LIST_VIEWPORT` pixels. A scroll helper that moves anything but the list's
// own `scrollTop` therefore shows up as a selected row outside the list.
import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
// Classic JSX runtime under tsx, so React has to be in scope here.
import React from "react";
import type { ApiClient } from "../src/api/client.js";
import type { SkillDescriptor } from "../src/api/types.js";
import { Composer } from "../src/views/Composer.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROW_HEIGHT = 55;
const LIST_VIEWPORT = 200;

/** The catalog of the reported case: larger than the fold, and alphabetical
 *  order puts more than eight skills in front of the ones the palette used to
 *  cut off. */
const SKILLS = Array.from({ length: 15 }, (_, index) => ({
  currentRevision: 1,
  description: `Description of skill ${index}`,
  diagnostics: [],
  hash: `hash-${index}`,
  id: `skill-${String(index).padStart(2, "0")}`,
  name: `Skill ${String(index).padStart(2, "0")}`,
  readOnly: true,
  resourceSummary: { bytes: 1, files: 1, kinds: {} },
})) as SkillDescriptor[];

function rect(top: number, bottom: number): DOMRect {
  return {
    bottom,
    height: bottom - top,
    left: 0,
    right: 320,
    top,
    width: 320,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

/** A list box with a scroll offset, as the browser would report it. */
class ListScroller {
  clientHeight = LIST_VIEWPORT;
  scrollTop = 0;

  getBoundingClientRect(): DOMRect {
    return rect(0, LIST_VIEWPORT);
  }
}

/** One palette row: it moves with the list's own offset and with nothing else. */
class RowNode {
  constructor(
    private readonly index: number,
    private readonly list: ListScroller,
  ) {}

  getBoundingClientRect(): DOMRect {
    const top = this.index * ROW_HEIGHT - this.list.scrollTop;
    return rect(top, top + ROW_HEIGHT);
  }
}

/** The row's skill name, read out of the element `createNodeMock` is handed:
 *  the renderer exposes `type` and `props` only, not the React `key`. */
function skillNameIn(children: unknown): string {
  if (typeof children === "string") return "";
  if (Array.isArray(children)) return children.map(skillNameIn).join("");
  if (children !== null && typeof children === "object" && "props" in children) {
    const element = children as { props?: { children?: unknown; className?: string } };
    if (element.props?.className === "expert-name") return String(element.props.children ?? "");
    return skillNameIn(element.props?.children);
  }
  return "";
}

const client = {
  request: async (path: string) => path === "/api/skills" ? SKILLS : [],
} as unknown as ApiClient;

function element() {
  return (
    <Composer
      attachments={[]}
      client={client}
      models={[{ id: "m1", name: "测试模型" } as never]}
      onApprovalMode={() => {}}
      onClearAttachments={() => {}}
      onCreateProject={() => {}}
      onOpenSettings={() => {}}
      onRemoveAttachment={() => {}}
      onRetryAttachment={() => {}}
      onSelectModel={() => {}}
      onSelectProject={() => {}}
      onSend={() => {}}
      onStop={() => {}}
      onUpload={() => {}}
      projects={[]}
      running={false}
      selectedModelId="m1"
      surfaceKey="s1"
      uploading={false}
    />
  );
}

interface Mounted {
  list: ListScroller;
  nodes: Map<string, RowNode>;
  renderer: ReactTestRenderer;
  rows: () => ReactTestInstance[];
}

async function mount(): Promise<Mounted> {
  const list = new ListScroller();
  const nodes = new Map<string, RowNode>();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(element(), {
      createNodeMock: (node: { props: { children?: unknown; className?: string; role?: string } }) => {
        if (node.props.className === "composer-skills") return list;
        if (node.props.role === "option") {
          const index = SKILLS.findIndex((skill) => skill.name === skillNameIn(node.props.children));
          const row = new RowNode(index, list);
          nodes.set(SKILLS[index]!.id, row);
          return row;
        }
        // Every other ref in the composer is out of scope here; a null node
        // keeps its layout effect out of the way, as an unmocked ref would.
        return null;
      },
    });
  });
  // The catalog is read after mount, so the palette exists a microtask later.
  await act(async () => { await Promise.resolve(); });
  return {
    list,
    nodes,
    renderer,
    rows: () => renderer.root.findAllByProps({ role: "option" }),
  };
}

const press = (renderer: ReactTestRenderer, key: string) =>
  act(async () => {
    const area = renderer.root.findByProps({ id: "composer-textarea" });
    (area.props.onKeyDown as (event: { key: string; preventDefault: () => void }) => void)({
      key,
      preventDefault() {},
    });
  });

const type = (renderer: ReactTestRenderer, value: string) =>
  act(async () => {
    const area = renderer.root.findByProps({ id: "composer-textarea" });
    (area.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
  });

/** The selected row's box lies inside the list's box, which is what the Issue
 *  asks a reader to see after every key press. */
function assertSelectedVisible({ list, nodes, renderer }: Mounted, index: number) {
  const rows = renderer.root.findAllByProps({ role: "option" });
  const selected = rows.filter((row) => row.props["aria-selected"] === true);
  assert.equal(selected.length, 1, "exactly one row is selected");
  assert.equal(selected[0], rows[index], `row ${index} is the selected one`);
  const node = nodes.get(SKILLS[index]!.id);
  assert.ok(node !== undefined, `row ${index} was laid out`);
  const box = node.getBoundingClientRect();
  const viewport = list.getBoundingClientRect();
  assert.ok(box.top >= viewport.top, `row ${index} starts at ${box.top}, above the list's ${viewport.top}`);
  assert.ok(box.bottom <= viewport.bottom, `row ${index} ends at ${box.bottom}, below the list's ${viewport.bottom}`);
}

test("a bare slash offers the whole catalog, not the first eight skills", async () => {
  const mounted = await mount();
  try {
    await type(mounted.renderer, "/");
    // Every skill is in the DOM, so the arrow keys can reach the last one.
    assert.equal(mounted.rows().length, SKILLS.length);
  } finally {
    await act(async () => { mounted.renderer.unmount(); });
  }
});

test("ArrowDown walks to the last skill and the list scrolls it into view", async () => {
  const mounted = await mount();
  try {
    await type(mounted.renderer, "/");
    assert.equal(mounted.list.scrollTop, 0);
    assertSelectedVisible(mounted, 0);

    for (let index = 1; index < SKILLS.length; index += 1) {
      await press(mounted.renderer, "ArrowDown");
      assertSelectedVisible(mounted, index);
    }
    // Fifteen rows do not fit 200px, so reaching the last one moved the list.
    assert.ok(mounted.list.scrollTop > 0, `the list scrolled to ${mounted.list.scrollTop}`);
    // The last row is not merely "somewhere": the list stops on it.
    assert.equal(mounted.list.scrollTop, SKILLS.length * ROW_HEIGHT - LIST_VIEWPORT);

    // ↓ wraps to the first row, and the list comes back to the top.
    await press(mounted.renderer, "ArrowDown");
    assertSelectedVisible(mounted, 0);
    assert.equal(mounted.list.scrollTop, 0);

    // ↑ from the first wraps to the last, scrolling down again.
    await press(mounted.renderer, "ArrowUp");
    assertSelectedVisible(mounted, SKILLS.length - 1);
    assert.ok(mounted.list.scrollTop > 0);
  } finally {
    await act(async () => { mounted.renderer.unmount(); });
  }
});

test("the whole keyboard journey ends in the draft, and Escape still closes", async () => {
  const mounted = await mount();
  try {
    await type(mounted.renderer, "/");
    for (let index = 1; index < SKILLS.length; index += 1) await press(mounted.renderer, "ArrowDown");
    for (let index = SKILLS.length - 1; index > 0; index -= 1) await press(mounted.renderer, "ArrowUp");
    assertSelectedVisible(mounted, 0);
    assert.equal(mounted.list.scrollTop, 0);

    await press(mounted.renderer, "Tab");
    const area = mounted.renderer.root.findByProps({ id: "composer-textarea" });
    assert.equal(area.props.value, `/${SKILLS[0]!.id} `);
    assert.equal(mounted.renderer.root.findAllByProps({ role: "option" }).length, 0);

    // Escape closes the palette without touching the draft, as it did before.
    await type(mounted.renderer, "/");
    assert.equal(mounted.renderer.root.findAllByProps({ role: "option" }).length, SKILLS.length);
    await press(mounted.renderer, "Escape");
    assert.equal(mounted.renderer.root.findAllByProps({ role: "option" }).length, 0);
    assert.equal(mounted.renderer.root.findByProps({ id: "composer-textarea" }).props.value, "/");

    // Enter is the other key that commits the highlighted row. A query change
    // reopens the palette Escape closed, as typing another character does.
    await type(mounted.renderer, "/s");
    await press(mounted.renderer, "ArrowDown");
    await press(mounted.renderer, "Enter");
    assert.equal(
      mounted.renderer.root.findByProps({ id: "composer-textarea" }).props.value,
      `/${SKILLS[1]!.id} `,
    );
  } finally {
    await act(async () => { mounted.renderer.unmount(); });
  }
});
