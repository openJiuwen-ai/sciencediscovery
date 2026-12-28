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

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import { ApiRequestError } from "../src/api/client.js";
import {
  MAX_WORKSPACE_READ_CACHE_BYTES,
  resolveRelativeTo,
  resolveWorkspaceFileLink,
  resolveWorkspaceImageSource,
  settleWorkspaceRead,
  trimWorkspaceReads,
  workspaceFileFingerprint,
  workspaceImageFailure,
} from "../src/app/workspace-media.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

describe("an image destination in an answer (#1797)", () => {
  it("reads a relative image path as a workspace image", () => {
    assert.deepEqual(resolveWorkspaceImageSource("figures/pillars.svg"), {
      kind: "workspace",
      path: "figures/pillars.svg",
      candidates: ["figures/pillars.svg"],
    });
    assert.deepEqual(resolveWorkspaceImageSource("./figures/plot%20one.png"), {
      kind: "workspace",
      path: "figures/plot one.png",
      candidates: ["figures/plot one.png"],
    });
    // react-markdown percent-encodes a non-ASCII name before the renderer sees it.
    assert.deepEqual(resolveWorkspaceImageSource("figures/%E6%9E%B6%E6%9E%84%E5%9B%BE.svg"), {
      kind: "workspace",
      path: "figures/架构图.svg",
      candidates: ["figures/架构图.svg"],
    });
    assert.deepEqual(resolveWorkspaceImageSource("plot.png?v=2#top"), {
      kind: "workspace",
      path: "plot.png",
      candidates: ["plot.png"],
    });
  });

  it("keeps an external image external", () => {
    assert.deepEqual(resolveWorkspaceImageSource("https://example.com/plot.png"), {
      kind: "direct",
      src: "https://example.com/plot.png",
    });
  });

  it("refuses a path that climbs out, a root path, another scheme and a non-image name", () => {
    assert.equal(resolveWorkspaceImageSource("../outside.png").kind, "unsupported");
    // Decoding happens before the climb check, so an encoded `..` is refused too.
    assert.equal(resolveWorkspaceImageSource("figures/%2e%2e/outside.png").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("/etc/passwd.png").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("javascript:alert(1)").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("gen_pillars.py").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("data:image/png;base64,AAAA").kind, "unsupported");
  });
});

describe("a relative image in a document (#2414)", () => {
  it("resolves it from the document's own directory, then the workspace root", () => {
    assert.equal(resolveRelativeTo("reports/x.md", "fig.png"), "reports/fig.png");
    assert.equal(resolveRelativeTo("reports/x.md", "figures/a.png"), "reports/figures/a.png");
    assert.equal(resolveRelativeTo("reports/x.md", "../fig.png"), "fig.png");
    assert.equal(resolveRelativeTo("x.md", "figures/a.png"), "figures/a.png");
    assert.deepEqual(resolveWorkspaceImageSource("fig.png", "reports/x.md"), {
      kind: "workspace",
      path: "reports/fig.png",
      candidates: ["reports/fig.png", "fig.png"],
    });
    assert.deepEqual(resolveWorkspaceImageSource("figures/a.png", "reports/x.md"), {
      kind: "workspace",
      path: "reports/figures/a.png",
      candidates: ["reports/figures/a.png", "figures/a.png"],
    });
  });

  it("still refuses a destination that climbs above the workspace", () => {
    assert.equal(resolveRelativeTo("reports/x.md", "../../outside.png"), undefined);
    assert.equal(resolveWorkspaceImageSource("../../outside.png", "reports/x.md").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("figures/%2e%2e/%2e%2e/%2e%2e/outside.png", "reports/x.md").kind, "unsupported");
  });
});

describe("a link destination in an answer (#1797, #2943)", () => {
  it("resolves a relative path without needing the capped listing", () => {
    assert.equal(resolveWorkspaceFileLink("gen_pillars.py"), "gen_pillars.py");
    assert.equal(resolveWorkspaceFileLink("./gen_pillars.py"), "gen_pillars.py");
    // The encoded destination resolves against the file's real name.
    assert.equal(resolveWorkspaceFileLink("plot%20one.png"), "plot one.png");
    // A file hidden past the scan cap is still a workspace path; opening it
    // lets the server's own read report whether it exists.
    assert.equal(resolveWorkspaceFileLink("deck.pptx"), "deck.pptx");
  });

  it("leaves a page, an anchor, a scheme, an absolute path and an escape alone", () => {
    assert.equal(resolveWorkspaceFileLink("https://example.com/paper"), undefined);
    assert.equal(resolveWorkspaceFileLink("#section"), undefined);
    assert.equal(resolveWorkspaceFileLink("/abs/path"), undefined);
    assert.equal(resolveWorkspaceFileLink("../gen_pillars.py"), undefined);
    assert.equal(resolveWorkspaceFileLink("%2e%2e/gen_pillars.py"), undefined);
  });
});
describe("the fingerprint that decides whether a file's bytes are re-read", () => {
  const file = { modifiedAt: "2026-12-05T10:00:00.000Z", path: "figures/架构图.svg", size: 120 };

  it("changes when the file is rewritten", () => {
    assert.notEqual(workspaceFileFingerprint(file), workspaceFileFingerprint({ ...file, size: 121 }));
    assert.notEqual(workspaceFileFingerprint(file), workspaceFileFingerprint({ ...file, modifiedAt: "2026-12-05T10:01:00.000Z" }));
  });

  it("stays the same when the listing reports the same file", () => {
    assert.equal(workspaceFileFingerprint(file), workspaceFileFingerprint({ ...file }));
  });
});

describe("the sentence a failed image read earns", () => {
  it("separates a missing file, a file too large and a failed read", () => {
    assert.equal(workspaceImageFailure(new ApiRequestError("not found", 404)), "missing");
    assert.equal(workspaceImageFailure(new ApiRequestError("too large", 413, "FILE_TOO_LARGE")), "failed");
    assert.equal(workspaceImageFailure(new ApiRequestError("unauthorized", 401)), "unreadable");
    assert.equal(workspaceImageFailure(new Error("connection reset")), "unreadable");
  });
});

describe("the budget on the Session's decoded image reads", () => {
  it("drops the oldest settled read until the cache fits", () => {
    const reads = new Map<string, string>([["a", "a"], ["b", "b"], ["c", "c"]]);
    const sizes = new Map([["a", 40], ["b", 40], ["c", 40]]);
    const cache = { bytes: 120, reads, sizes };
    trimWorkspaceReads(cache, 100);
    assert.deepEqual([...reads.keys()], ["b", "c"]);
    assert.equal(cache.bytes, 80);
    assert.equal(sizes.has("a"), false);
  });

  it("leaves a read still in flight alone until it has a size", () => {
    const reads = new Map<string, string>([["pending", "pending"], ["settled", "settled"]]);
    const sizes = new Map([["settled", MAX_WORKSPACE_READ_CACHE_BYTES + 1]]);
    const cache = { bytes: MAX_WORKSPACE_READ_CACHE_BYTES + 1, reads, sizes };
    trimWorkspaceReads(cache);
    assert.deepEqual([...reads.keys()], ["pending"]);
    assert.equal(cache.bytes, 0);
  });
});

describe("recording a read that may have outlived its Session", () => {
  it("records a read the cache still holds", () => {
    const read = { id: "a" };
    const cache = { bytes: 0, reads: new Map([["k", read]]), sizes: new Map<string, number>() };
    settleWorkspaceRead(cache, "k", read, 10);
    assert.equal(cache.bytes, 10);
    assert.equal(cache.sizes.get("k"), 10);
  });

  it("ignores a resolve whose read the cache no longer holds", () => {
    const stale = { id: "old" };
    const current = { id: "new" };
    const cache = { bytes: 0, reads: new Map([["k", current]]), sizes: new Map<string, number>() };
    settleWorkspaceRead(cache, "k", stale, 10);
    assert.equal(cache.bytes, 0);
    assert.equal(cache.sizes.has("k"), false);
    assert.equal(cache.reads.get("k"), current);
  });

  it("ignores a stale rejection instead of deleting the current read", () => {
    const stale = { id: "old" };
    const current = { id: "new" };
    const cache = { bytes: 0, reads: new Map([["k", current]]), sizes: new Map([["k", 5]]) };
    settleWorkspaceRead(cache, "k", stale, undefined);
    assert.equal(cache.reads.get("k"), current);
    assert.equal(cache.sizes.get("k"), 5);
  });

  it("removes a held read that rejected", () => {
    const read = { id: "a" };
    const cache = { bytes: 0, reads: new Map([["k", read]]), sizes: new Map([["k", 5]]) };
    settleWorkspaceRead(cache, "k", read, undefined);
    assert.equal(cache.reads.has("k"), false);
    assert.equal(cache.sizes.has("k"), false);
  });
});
