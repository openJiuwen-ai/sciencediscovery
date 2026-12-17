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
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";

import {
  clampDomain, domainOf, downsampleBlocks, isZoomed, layoutLane, panDomain, selectionRange, timeAt, zoomDomain,
  type TimeBlock, type TimeDomain,
} from "../src/app/trajectory-time-scale.js";

const block = (key: string, start: number, end: number): TimeBlock => ({
  key, lane: "main", start, end, rowKey: key, kind: "tool", label: key,
});

describe("trajectory time scale", () => {
  it("derives the recorded span from blocks", () => {
    assert.deepEqual(domainOf([block("a", 100, 140), block("b", 120, 200)]), { start: 100, end: 200 });
    assert.equal(domainOf([]), undefined);
    assert.deepEqual(domainOf([block("point", 500, 500)]), { start: 500, end: 502 });
  });

  it("zooms around the cursor and stays inside the recorded span", () => {
    const full: TimeDomain = { start: 0, end: 1000 };
    const zoomed = zoomDomain(full, full, 0.5, 500);
    assert.equal(zoomed.end - zoomed.start, 500);
    assert.equal((zoomed.start + zoomed.end) / 2, 500, "the anchor time keeps its ratio");
    const edge = zoomDomain(full, full, 0.5, 0);
    assert.equal(edge.start, 0);
    assert.equal(edge.end, 500);
    assert.deepEqual(zoomDomain(full, full, 10, 500), full, "zooming out clamps to the full span");
  });

  it("pans without leaving the recorded span and reports the zoom state", () => {
    const full: TimeDomain = { start: 0, end: 1000 };
    const half: TimeDomain = { start: 200, end: 700 };
    assert.deepEqual(panDomain(half, full, -100), { start: 100, end: 600 });
    assert.deepEqual(panDomain(half, full, 900), { start: 500, end: 1000 });
    assert.equal(isZoomed(half, full), true);
    assert.equal(isZoomed(full, full), false);
  });

  it("maps pixels to time and back", () => {
    const domain: TimeDomain = { start: 1000, end: 2000 };
    assert.equal(timeAt(0, domain, 500), 1000);
    assert.equal(timeAt(250, domain, 500), 1500);
    assert.equal(timeAt(500, domain, 500), 2000);
    assert.deepEqual(selectionRange(400, 100, domain, 500), { start: 1200, end: 1800 });
  });

  it("lays a lane out by real time or by equal width", () => {
    const domain: TimeDomain = { start: 0, end: 1000 };
    const blocks = [block("a", 0, 100), block("b", 500, 600)];
    const timed = layoutLane(blocks, 1000, "time", domain);
    assert.deepEqual(timed.map((placed) => [placed.x, placed.width]), [[0, 100], [500, 100]]);
    const equal = layoutLane(blocks, 1000, "equal", domain);
    assert.deepEqual(equal.map((placed) => [placed.x, placed.width]), [[0, 499], [500, 500]]);
    const point = layoutLane([block("p", 300, 300)], 100, "time", domain);
    assert.equal(point[0]!.width, 1, "a point record still has a visible width");
  });

  it("drops records outside a zoomed domain and clips the rest", () => {
    const zoomed: TimeDomain = { start: 400, end: 600 };
    const placed = layoutLane([
      block("before", 0, 100),
      block("edge", 350, 450),
      block("inside", 500, 700),
      block("after", 700, 800),
    ], 200, "time", zoomed);
    assert.deepEqual(placed.map((item) => item.block.key), ["edge", "inside"]);
    assert.deepEqual(placed.map((item) => [item.x, item.width]), [[0, 50], [100, 100]]);
    assert.equal(layoutLane([block("off", 0, 100)], 200, "equal", zoomed).length, 1, "equal-width mode keeps every row");
  });

  it("merges dense blocks per pixel bucket and keeps the first row", () => {
    const blocks = Array.from({ length: 40 }, (_, index) => block(`b${index}`, index * 10, index * 10 + 5));
    const merged = downsampleBlocks(blocks, (time) => time, 20);
    assert.ok(merged.length < blocks.length);
    assert.equal(merged[0]!.rowKey, "b0");
    assert.equal(merged[0]!.start, 0);
    assert.equal(merged.at(-1)!.end, blocks.at(-1)!.end);
  });
});
