import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeSourcesForCategories, pythonSourcesForCategories } from "../test/support/tagged/shared.mjs";
import { createTest } from "../test/support/tagged/compat.mjs";
import { comparePlans, planIdentitySet } from "./plan-stability.mjs";

const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "os:windows", "os:macos", "arch:amd64", "arch:arm64"],
});

test("shared Node collection includes the category slices and ignores standalone tests", t => {
  const root = mkdtempSync(join(tmpdir(), "plan-stability-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const desktop = "apps/desktop/tests";
  mkdirSync(join(root, desktop), { recursive: true });
  mkdirSync(join(root, "application/test"), { recursive: true });
  mkdirSync(join(root, "test/api"), { recursive: true });
  writeFileSync(join(root, "application/test/build.st.test.ts"), '// "category:st"');
  writeFileSync(join(root, "test/api/agent_loop_smoke.ts"), '// "category:st"');
  writeFileSync(join(root, desktop, "standalone.test.ts"), 'import { test } from "node:test";');
  for (const category of ["ut", "st", "e2e"]) {
    writeFileSync(join(root, desktop, `${category}.test.ts`), `// "category:${category}"`);
  }
  const sources = categories => nodeSourcesForCategories(categories, root).map(file => file.replaceAll("\\", "/"));
  assert.deepEqual(sources(["ut", "st", "e2e"]), [
    "application/test/build.st.test.ts", `${desktop}/e2e.test.ts`, `${desktop}/st.test.ts`, `${desktop}/ut.test.ts`, "test/api/agent_loop_smoke.ts",
  ]);
  assert.deepEqual(sources(["ut"]), [`${desktop}/ut.test.ts`]);
});

test("ST-only collection includes Python system suites and combined collection does not duplicate them", t => {
  const root = mkdtempSync(join(tmpdir(), "python-plan-sources-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gateway = "services/gateway/tests";
  const system = `${gateway}/test_gateway_process.py`;
  const unit = `${gateway}/test_public_parser.py`;
  mkdirSync(join(root, gateway), { recursive: true });
  writeFileSync(join(root, system), 'pytestmark = pytest.mark.science_tags(\n    category="st", os="linux"\n)\n');
  writeFileSync(join(root, unit), 'def test_valid_atom(): pass\n');
  const sources = categories => pythonSourcesForCategories(categories, root)
    .map(({ project, sources }) => ({ project, sources: sources.map(file => file.replaceAll("\\", "/")) }));
  assert.deepEqual(sources(["st"]), [{ project: "gateway", sources: [system] }]);
  assert.deepEqual(sources(["ut", "st"]), [{ project: "gateway", sources: [system, unit] }]);
  assert.deepEqual(sources(["e2e"]), []);
});

test("plan stability compares revision, catalog, digest and identity set", () => {
  const first = {
    revision: "abc",
    catalogDigest: "catalog-a",
    digest: "plan-a",
    entries: [{ key: "one" }, { key: "two" }],
  };
  const same = {
    revision: "abc",
    catalogDigest: "catalog-a",
    digest: "plan-a",
    entries: [{ key: "two" }, { key: "one" }],
  };
  assert.deepEqual(planIdentitySet(first), ["one", "two"]);
  assert.deepEqual(comparePlans(first, same), []);
  assert.deepEqual(comparePlans(first, { ...same, digest: "plan-b" }), ["plan digest changed"]);
  assert.deepEqual(comparePlans(first, { ...same, digest: "plan-b", entries: [{ key: "one" }, { key: "three" }] }), ["plan digest changed", "plan identity set changed"]);
});
