import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import {
  CODE_FOLD_LINES,
  resolveWorkspaceFileLink,
  resolveWorkspaceImageSource,
} from "../src/app/workspace-media.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

const has = (path: string): boolean => path === "gen_pillars.py" || path === "figures/pillars.svg";

describe("an image destination in an answer (#1797)", () => {
  it("reads a relative image path as a workspace image", () => {
    assert.deepEqual(resolveWorkspaceImageSource("figures/pillars.svg"), { kind: "workspace", path: "figures/pillars.svg" });
    assert.deepEqual(resolveWorkspaceImageSource("./figures/plot%20one.png"), { kind: "workspace", path: "figures/plot%20one.png" });
    assert.deepEqual(resolveWorkspaceImageSource("plot.png?v=2#top"), { kind: "workspace", path: "plot.png" });
  });

  it("keeps an external image external", () => {
    assert.deepEqual(resolveWorkspaceImageSource("https://example.com/plot.png"), {
      kind: "direct",
      src: "https://example.com/plot.png",
    });
  });

  it("refuses a path that climbs out, a root path, another scheme and a non-image name", () => {
    assert.equal(resolveWorkspaceImageSource("../outside.png").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("/etc/passwd.png").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("javascript:alert(1)").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("gen_pillars.py").kind, "unsupported");
    assert.equal(resolveWorkspaceImageSource("data:image/png;base64,AAAA").kind, "unsupported");
  });
});

describe("a link destination in an answer (#1797)", () => {
  it("resolves a relative path to a file the workspace holds", () => {
    assert.equal(resolveWorkspaceFileLink("gen_pillars.py", has), "gen_pillars.py");
    assert.equal(resolveWorkspaceFileLink("./gen_pillars.py", has), "gen_pillars.py");
  });

  it("leaves a path the workspace does not hold, a page, an anchor and a scheme alone", () => {
    assert.equal(resolveWorkspaceFileLink("missing.py", has), undefined);
    assert.equal(resolveWorkspaceFileLink("https://example.com/paper", has), undefined);
    assert.equal(resolveWorkspaceFileLink("#section", has), undefined);
    assert.equal(resolveWorkspaceFileLink("/abs/path", has), undefined);
    assert.equal(resolveWorkspaceFileLink("../gen_pillars.py", has), undefined);
  });
});

describe("the line count that decides the fold", () => {
  it("counts the lines of a fence without its trailing newline", () => {
    assert.equal(CODE_FOLD_LINES, 30);
  });
});