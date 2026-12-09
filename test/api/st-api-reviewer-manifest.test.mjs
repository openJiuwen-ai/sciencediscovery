import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createTest } from "../support/tagged/compat.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:st", "os:windows", "os:linux", "os:macos", "arch:amd64", "arch:arm64", "model:none", "isolation:fresh"],
});

test("API Reviewer ST manifest contains every mapped identity exactly once", async () => {
  const map = JSON.parse(await readFile("test/st-case-registry/st-branch-map.json", "utf8"));
  const manifest = JSON.parse(await readFile("test/api/st-api-reviewer.manifest.json", "utf8"));
  const expected = Object.entries(map).filter(([, branch]) => branch === "api-reviewer").map(([id]) => id).sort();
  const actual = manifest.cases.map((entry) => entry.id).sort();
  assert.deepEqual(actual, expected);
  assert.equal(new Set(actual).size, actual.length);
  for (const entry of manifest.cases) {
    assert.ok(entry.scenario, `${entry.id} needs a discoverable scenario`);
    assert.ok(["local", "fixture", "external"].includes(entry.kind), `${entry.id} has invalid kind`);
  }
});
