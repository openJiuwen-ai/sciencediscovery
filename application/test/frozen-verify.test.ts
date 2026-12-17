// [W29] frozen-verify parallel full-pass tests: worker pool vs serial
// classification parity, pool-size clamp, and the small-manifest serial
// path. Uses a tiny synthetic manifest under a temp dir — the real
// payload is too big for a unit test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { verifyFrozenPayload } from "../src/frozen-verify.ts";

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Build a synthetic payload: rootKey dirs with N files, one manifest. */
function buildPayload(root: string, count: number): { resDir: string } {
  const resDir = join(root, "res-" + count);
  // resolveEntry maps jw/... under backend/jw/frozen/sd-jw/sd-jw and
  // services/... under envs-template/frozen/sd-services/sd-services.
  const jwDir = join(resDir, "backend", "jw", "frozen", "sd-jw", "sd-jw");
  const svcsDir = join(resDir, "envs-template", "frozen", "sd-services", "sd-services");
  mkdirSync(jwDir, { recursive: true });
  mkdirSync(svcsDir, { recursive: true });
  const files: { path: string; size: number; sha256: string }[] = [];
  for (let i = 0; i < count; i++) {
    const content = `payload-${i}-`.repeat(20);
    const rel = `pkg/file-${i}.py`;
    const target = i % 2 === 0 ? join(jwDir, rel) : join(svcsDir, rel);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf8");
    files.push({
      path: (i % 2 === 0 ? "jw/" : "services/") + rel,
      size: Buffer.byteLength(content),
      sha256: sha256(content),
    });
  }
  writeFileSync(join(resDir, "frozen-manifest.json"), JSON.stringify({
    schemaVersion: 1,
    onedirs: {
      jw: { fileCount: Math.ceil(count / 2), totalBytes: files.filter(f => f.path.startsWith("jw/")).reduce((s, f) => s + f.size, 0) },
      services: { fileCount: Math.floor(count / 2), totalBytes: files.filter(f => f.path.startsWith("services/")).reduce((s, f) => s + f.size, 0) },
    },
    files,
  }), "utf8");
  return { resDir };
}

test("parallel full pass (>=64 files) classifies exactly like the manifest", async () => {
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-p-"));
  try {
    const { resDir } = buildPayload(root, 100); // >=64 → worker pool path
    const lines: string[] = [];
    const verdict = await verifyFrozenPayload(resDir, (l: string) => lines.push(l), {});
    assert.equal(verdict.ok, true);
    assert.equal(verdict.checked, 100);
    assert.equal(verdict.mode, "full"); // no stamp → full pass
    assert.equal(verdict.problems.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parallel pass reports corruption (hash mismatch) with the right file", async () => {
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-c-"));
  try {
    const { resDir } = buildPayload(root, 80);
    // Corrupt one file: same size, different bytes.
    const victim = join(resDir, "backend", "jw", "frozen", "sd-jw", "sd-jw", "pkg", "file-0.py");
    const orig = Buffer.from(`payload-0-`.repeat(20));
    const flipped = Buffer.from(orig.map(b => b === 0x70 ? 0x71 : b)); // 'p'→'q' keeps length
    writeFileSync(victim, flipped);
    const verdict = await verifyFrozenPayload(resDir, () => {}, {});
    assert.equal(verdict.ok, false);
    assert.equal(verdict.problems.length, 1);
    assert.equal(verdict.problems[0].kind, "hash");
    assert.equal(verdict.problems[0].path, "jw/pkg/file-0.py");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parallel pass reports missing and size-drift files", async () => {
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-s-"));
  try {
    const { resDir } = buildPayload(root, 70);
    const missingFile = join(resDir, "backend", "jw", "frozen", "sd-jw", "sd-jw", "pkg", "file-2.py");
    rmSync(missingFile);
    const grown = join(resDir, "envs-template", "frozen", "sd-services", "sd-services", "pkg", "file-1.py");
    writeFileSync(grown, "extra-bytes-appended", { flag: "a" });
    const verdict = await verifyFrozenPayload(resDir, () => {}, {});
    assert.equal(verdict.ok, false);
    assert.equal(verdict.problems.length, 2);
    const kinds = verdict.problems.map(p => p.kind).sort();
    assert.deepEqual(kinds, ["missing", "size"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("small manifest (<64 files) stays on the serial path and still verifies", async () => {
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-sm-"));
  try {
    const { resDir } = buildPayload(root, 10); // <64 → serial
    const verdict = await verifyFrozenPayload(resDir, () => {}, {});
    assert.equal(verdict.ok, true);
    assert.equal(verdict.checked, 10);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stamp round-trip: full pass writes the stamp, second call goes fast", async () => {
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-st-"));
  try {
    const { resDir } = buildPayload(root, 100);
    const stampPath = join(root, "envs", ".frozen-verified");
    const identity = "test-identity@2026-11-27";
    const first = await verifyFrozenPayload(resDir, () => {}, { stampPath, identity });
    assert.equal(first.mode, "full");
    assert.equal(first.ok, true);
    // Stamp written by the parallel pass too (W17 discipline unchanged).
    const second = await verifyFrozenPayload(resDir, () => {}, { stampPath, identity });
    assert.equal(second.mode, "fast");
    assert.equal(second.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// [W39-L3] Install-tree stamp relocation contract.

test("W39: win32 stamp rides the install tree (fresh dataDir hits the fast tier)", async () => {
  // Relocation semantics: on win32 the stamp keys on the INSTALL tree, so
  // a fresh data dir (first run, uninstall-with-data, a wipe) no longer
  // re-pays the full hash — the r21 field box measured 1928ms purely
  // because its stamp died with the data dir.
  const { frozenVerifyStampPath } = await import("../src/bootstrap.ts");
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-w39-"));
  try {
    const { resDir } = buildPayload(root, 30);
    const stampPath = frozenVerifyStampPath(join(root, "data"), { resourcesPath: resDir, platform: "win32" });
    assert.equal(stampPath, join(resDir, ".frozen-verified"),
      "win32 stamp is dataDir-independent (rides the install tree)");
    // darwin and the legacy single-arg call keep the dataDir spelling
    // (codesign seal — a stamp inside the .app bundle breaks W22).
    assert.equal(frozenVerifyStampPath(join(root, "data"), { resourcesPath: resDir, platform: "darwin" }),
      join(root, "data", "envs", ".frozen-verified"));
    assert.equal(frozenVerifyStampPath(join(root, "data")), join(root, "data", "envs", ".frozen-verified"));

    const identity = "w39-identity@2026-12-01";
    // What the install-time probe does (full pass over the INSTALL tree).
    const first = await verifyFrozenPayload(resDir, () => {}, { stampPath, identity });
    assert.equal(first.mode, "full");
    assert.ok(first.ok);
    // The shell's first launch with a brand-new data dir: fast tier.
    const second = await verifyFrozenPayload(resDir, () => {}, { stampPath, identity });
    assert.equal(second.mode, "fast");
    assert.ok(second.ok);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W39: probe stamp spelling equals frozenVerifyStampPath's win32 branch", async () => {
  // Cross-file spelling lock: the install-time probe derives the stamp
  // path as a literal join (it must not drag the whole bootstrap module
  // graph into its bundle), and the shell computes it via
  // frozenVerifyStampPath({resourcesPath}). The two MUST agree or the
  // probe writes a stamp nobody reads and the L4 gate watches a marker
  // next to a stamp nobody trusts.
  const probeSrc = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/frozen-verify-probe.ts", import.meta.url), "utf8"));
  assert.ok(probeSrc.includes('const stampPath = join(resourcesPath, ".frozen-verified");'),
    "the probe's stamp spelling must stay the literal join (pinned equal to frozenVerifyStampPath's win32 branch)");
  const { frozenVerifyStampPath } = await import("../src/bootstrap.ts");
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-spell-"));
  try {
    const dataDir = join(root, "data");
    const resourcesPath = join(root, "resources");
    assert.equal(
      frozenVerifyStampPath(dataDir, { resourcesPath, platform: "win32" }),
      join(resourcesPath, ".frozen-verified"),
      "the shell's win32 spelling must equal the probe's literal spelling");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// [PR #1806 F1] Worker-death bookkeeping: the pool must survive a worker
// dying mid-pass (the slot falls back inline, no double counting, no
// phantom-green), and must never hang when workers cannot start at all
// (inline drain — the "falls back to the serial path" docstring promise).

test("F1: a worker dying mid-pass still verifies every file exactly once", async () => {
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-f1a-"));
  const scratch = mkdtempSync(join(tmpdir(), "frozen-verify-f1a-w-"));
  try {
    const { resDir } = buildPayload(root, 100); // >=64 → worker pool path
    // A worker script that answers its FIRST task correctly, then exits
    // hard on the second: every pool worker dies after one success. The
    // old code fired one stale once("error") listener PER registered
    // task here — settled raced to tasks.length and the pass reported
    // green with ~half the files never dispatched. The new per-worker
    // slot design must land every task exactly once (inline fallback).
    const dyingWorker = join(scratch, "dying-worker.cjs");
    writeFileSync(dyingWorker, [
      "const { parentPort } = require('node:worker_threads');",
      "let answered = false;",
      "parentPort.on('message', (msg) => {",
      "  if (answered) process.exit(1);",
      "  answered = true;",
      "  const { createHash } = require('node:crypto');",
      "  const { createReadStream, statSync } = require('node:fs');",
      "  let st; try { st = statSync(msg.path); } catch { process.exit(2); }",
      "  const h = createHash('sha256');",
      "  const s = createReadStream(msg.path);",
      "  s.on('data', c => h.update(c));",
      "  s.on('end', () => {",
      "    if (h.digest('hex') === msg.sha256) parentPort.postMessage({ kind: 'ok', bytes: st.size });",
      "    else parentPort.postMessage({ kind: 'hash', expected: msg.sha256, actual: h.digest('hex') });",
      "  });",
      "});",
    ].join("\n"), "utf8");
    process.env.SD_FROZEN_VERIFY_WORKER_OVERRIDE = dyingWorker;
    try {
      const verdict = await verifyFrozenPayload(resDir, () => {}, {});
      assert.equal(verdict.mode, "full");
      assert.equal(verdict.checked, 100, "every manifest entry counted exactly once");
      assert.equal(verdict.problems.length, 0, "inline fallback verifies the dead workers' slots — no phantom corruption");
      assert.equal(verdict.ok, true);
    } finally {
      delete process.env.SD_FROZEN_VERIFY_WORKER_OVERRIDE;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("F1: workers that never start drain inline and never hang", async () => {
  const root = mkdtempSync(join(tmpdir(), "frozen-verify-f1b-"));
  const scratch = mkdtempSync(join(tmpdir(), "frozen-verify-f1b-w-"));
  try {
    const { resDir } = buildPayload(root, 100);
    // A worker script that dies on load: every pool worker exits before
    // answering anything. The old code's outer promise never settled
    // (reviewer measured an 8s watchdog timeout). The drain must finish
    // the whole manifest inline, correctly.
    const deadWorker = join(scratch, "dead-worker.cjs");
    writeFileSync(deadWorker, "process.exit(3);", "utf8");
    process.env.SD_FROZEN_VERIFY_WORKER_OVERRIDE = deadWorker;
    try {
      const watchdog = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("verifyFrozenPayload hung: workers never started and no inline drain engaged")), 30_000));
      const verdict = await Promise.race([verifyFrozenPayload(resDir, () => {}, {}), watchdog]);
      assert.equal(verdict.mode, "full");
      assert.equal(verdict.checked, 100, "the inline drain covered the whole manifest");
      assert.equal(verdict.problems.length, 0);
      assert.equal(verdict.ok, true);
    } finally {
      delete process.env.SD_FROZEN_VERIFY_WORKER_OVERRIDE;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});
