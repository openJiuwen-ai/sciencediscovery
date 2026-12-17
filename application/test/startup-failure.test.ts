// [2506] Startup-failure copy: pure decisions, no Electron.
//
// The field report's banner must answer three questions without scrolling:
// how many files drifted, in what way, and which ones. Everything here is a
// pure function so the wording can be pinned without booting the shell.
import assert from "node:assert/strict";
import { test } from "node:test";

import { describeProblem, startupFailureLogLines, startupFailureText, summarizeIntegrityProblems } from "../src/startup-failure.ts";

const fieldProblems = [
  { path: "services/_internal/sciencediscovery_evolve/vendor/puct/sandbox.py", kind: "size", expected: 16160, actual: 17058 },
  { path: "services/_internal/sciencediscovery_evolve/vendor/puct/__pycache__/__init__.cpython-312.pyc", kind: "size", expected: 3363, actual: 3405 },
  { path: "services/_internal/sciencediscovery_evolve/vendor/puct/__pycache__/domain.cpython-312.pyc", kind: "size", expected: 2691, actual: 2733 },
  { path: "services/_internal/sciencediscovery_evolve/vendor/puct/__pycache__/program.cpython-312.pyc", kind: "size", expected: 12786, actual: 12828 },
  { path: "services/_internal/sciencediscovery_evolve/vendor/puct/__pycache__/search.cpython-312.pyc", kind: "size", expected: 27710, actual: 27752 },
];

test("[2506] a size problem names both sizes", () => {
  assert.equal(
    describeProblem({ path: "a/b.py", kind: "size", expected: 3363, actual: 3405 }),
    "a/b.py（期望 3363 B，实际 3405 B）",
  );
  // Non-size kinds keep the bare path (expected/actual are hashes there, or absent).
  assert.equal(describeProblem({ path: "a/b.py", kind: "missing" }), "a/b.py");
  assert.equal(describeProblem({ path: "a/b.py", kind: "hash", expected: "aa", actual: "bb" }), "a/b.py");
});

test("[2506] the summary counts every kind but names at most three paths", () => {
  const text = summarizeIntegrityProblems(fieldProblems);
  assert.match(text, /^5 个文件与安装清单不一致（5 个大小不符）/);
  // Exactly three concrete paths, then a total — a 14k-file payload must never
  // turn the banner into a wall of names.
  assert.equal(text.split("例如 ")[1].split("、").length, 3);
  assert.match(text, /等（共 5 个）$/);
  assert.match(text, /sandbox\.py（期望 15\.8 KB，实际 16\.7 KB）/);
});

test("[2506 F1] a drift smaller than the rounding step still shows two different sizes", () => {
  // The field report's two 10 KB+ rows: 12786→12828 and 27710→27752 both
  // collapse to one decimal (12.5 KB and 27.1 KB on each side), which would
  // read as "no difference" inside a banner that claims 大小不符.
  assert.equal(
    describeProblem({ path: "program.cpython-312.pyc", kind: "size", expected: 12786, actual: 12828 }),
    "program.cpython-312.pyc（期望 12786 B，实际 12828 B）",
  );
  assert.equal(
    describeProblem({ path: "search.cpython-312.pyc", kind: "size", expected: 27710, actual: 27752 }),
    "search.cpython-312.pyc（期望 27710 B，实际 27752 B）",
  );
  // A drift wide enough to survive rounding keeps the compact form.
  assert.equal(
    describeProblem({ path: "big.bin", kind: "size", expected: 1048576, actual: 2097152 }),
    "big.bin（期望 1.0 MB，实际 2.0 MB）",
  );
});

test("[2506] mixed kinds keep their own labels and order", () => {
  const text = summarizeIntegrityProblems([
    { path: "x", kind: "size", expected: 1, actual: 2 },
    { path: "y", kind: "missing" },
    { path: "z", kind: "missing" },
  ]);
  assert.match(text, /3 个文件与安装清单不一致（1 个大小不符，2 个文件缺失）/);
});

test("[2506] an integrity failure tells the user to reinstall, not to retry", () => {
  const text = startupFailureText({ name: "FrozenPayloadIntegrityError", message: "frozen payload integrity check FAILED: size x", problems: fieldProblems });
  assert.match(text, /^安装文件校验未通过：5 个文件与安装清单不一致/);
  assert.match(text, /请重新安装 ScienceDiscovery/);
  // [2506 F4] The log keeps a bounded detail list, so the copy must not
  // promise a complete one.
  assert.match(text, /最多记录前 50 条/);
  assert.doesNotMatch(text, /完整清单/);
  assert.doesNotMatch(text, /点「重试」/);
});

test("[2506] any other startup error keeps the retry wording and is bounded", () => {
  assert.equal(
    startupFailureText(new Error("spawn start-stack failed")),
    "启动失败：spawn start-stack failed。可点「重试」重新启动；若反复失败请打开日志查看原因。",
  );
  const long = startupFailureText(new Error("x".repeat(1000)));
  assert.ok(long.length < 300, `the banner must stay short, got ${long.length} chars`);
  assert.match(long, /…/);
});

test("[2506] shell.log detail lists paths per line and caps the dump", () => {
  const lines = startupFailureLogLines({ problems: fieldProblems });
  assert.equal(lines.length, 5);
  assert.match(lines[0], /^ {2}size services\/.*sandbox\.py expected=16160 actual=17058$/);

  const many = Array.from({ length: 60 }, (_, i) => ({ path: `f${i}`, kind: "size", expected: 1, actual: 2 }));
  const capped = startupFailureLogLines({ problems: many });
  assert.equal(capped.length, 51); // 50 entries + the "… more" marker
  assert.match(capped.at(-1)!, /60 total, 50 listed$/);

  // No problems → nothing extra to log.
  assert.deepEqual(startupFailureLogLines(new Error("plain")), []);
});
