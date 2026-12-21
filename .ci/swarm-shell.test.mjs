import assert from "node:assert/strict";
import { join } from "node:path";
import { createTest } from "../test/support/tagged/compat.mjs";
import { wrapperShell } from "../test/support/tagged/swarm.mjs";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"] });
const gitBash = root => join(root, "bin", "bash.exe");

test("the JiuwenSwarm wrapper runs under bash outside Windows and under Git Bash on Windows", () => {
  const noProbe = () => { throw new Error("no shell is looked up outside Windows"); };
  assert.equal(wrapperShell("linux", {}, noProbe), "bash");
  assert.equal(wrapperShell("darwin", {}, noProbe), "bash");
  // Git for Windows records its install in EXEPATH; the default location is the fallback.
  assert.equal(wrapperShell("win32", { EXEPATH: "D:\\Git" }, path => path === gitBash("D:\\Git")), gitBash("D:\\Git"));
  assert.equal(wrapperShell("win32", {}, path => path === gitBash("C:\\Program Files\\Git")), gitBash("C:\\Program Files\\Git"));
  assert.equal(wrapperShell("win32", {}, () => false), "bash");
});
