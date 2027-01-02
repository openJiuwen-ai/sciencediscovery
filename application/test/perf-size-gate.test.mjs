// Pins the perf-1-installer-size CLI contract (D4, metric 1): the unified row
// shape (D3), the two-layer verdict, the platform table selection, and the
// F1 shape — a manifest without piecesMB must never read as green.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(dirname(fileURLToPath(import.meta.url))); // test/ -> application/

function runGate(installer, manifest, env = {}) {
  return spawnSync(
    process.execPath,
    [join(here, "scripts", "perf-1-installer-size.mjs"), installer, manifest, "--json"],
    { encoding: "utf8", env: { ...process.env, SD_PERF_MACHINE: "ci-test", ...env } },
  );
}

function tmp() {
  return mkdtempSync(join(tmpdir(), "size-gate-test."));
}

// The real 0.4.0 darwin-arm64 manifest values (ScienceDiscovery.app /
// Contents/Resources/version.json from the shipped installer):
// backend 947.7 / envs-template 350.4 / python 62 / micromamba 13.8.
// Rounded to whole MB to sit exactly on the calibrated baselines.
const MANIFEST_OK = {
  platform: "darwin-arm64", // the contract value assemble-backend writes (win32-x64 / darwin-arm64 / darwin-x64)
  piecesMB: { backend: 948, "envs-template": 350, python: 62, micromamba: 14 },
};

test("a same-era installer + manifest judges ok and emits the D3 row shape", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "ScienceDiscovery.dmg");
    writeFileSync(installer, Buffer.alloc(554 * 1024 * 1024)); // 554MB == baseline
    const manifest = join(dir, "version.json");
    writeFileSync(manifest, JSON.stringify(MANIFEST_OK));
    const res = runGate(installer, manifest);
    assert.equal(res.status, 0, `gate must pass, stderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.machine, "ci-test");
    assert.equal(doc.kind, "size");
    assert.equal(doc.platform, "darwin");
    assert.equal(doc.installer.mb, 554);
    assert.equal(doc.rows.length, 5, "installer + 4 payload pieces");
    for (const row of doc.rows) {
      assert.equal(row.sessionKind, "size");
      assert.equal(row.verdict, "ok");
      assert.equal(typeof row.durationMs, "number");
      assert.ok("budget" in row);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a ballooned installer (over hang line) hard-fails with hang", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "ScienceDiscovery.dmg");
    writeFileSync(installer, Buffer.alloc(900 * 1024 * 1024)); // 900MB > 830 hang
    const manifest = join(dir, "version.json");
    writeFileSync(manifest, JSON.stringify(MANIFEST_OK));
    const res = runGate(installer, manifest);
    assert.equal(res.status, 1);
    const doc = JSON.parse(res.stdout);
    const installerRow = doc.rows.find((r) => r.component === "installer");
    assert.equal(installerRow.verdict, "hang");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a drifted installer (regression band: 776..830 mac) is a regression, exit 0 (warn layer)", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "ScienceDiscovery.dmg");
    // 800MB: above the mac regression line (round(554 * 1.4) = 776) and
    // below the hang line (830) — the band the two-strike chain samples.
    writeFileSync(installer, Buffer.alloc(800 * 1024 * 1024));
    const manifest = join(dir, "version.json");
    writeFileSync(manifest, JSON.stringify(MANIFEST_OK));
    const res = runGate(installer, manifest);
    assert.equal(res.status, 0, "regression is the warn layer — exit 0");
    const doc = JSON.parse(res.stdout);
    const installerRow = doc.rows.find((r) => r.component === "installer");
    assert.equal(installerRow.verdict, "regression");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a manifest missing piecesMB exits 3 (measured nothing, never green) — F1", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "ScienceDiscovery.dmg");
    writeFileSync(installer, Buffer.alloc(1024));
    const manifest = join(dir, "version.json");
    writeFileSync(manifest, JSON.stringify({ platform: "darwin" })); // no piecesMB
    const res = runGate(installer, manifest);
    assert.equal(res.status, 3, "no piecesMB -> nothing judged for the payload -> exit 3");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a piece ballooning over its hang line fails by component name", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "ScienceDiscovery.dmg");
    writeFileSync(installer, Buffer.alloc(554 * 1024 * 1024));
    const manifest = join(dir, "version.json");
    writeFileSync(manifest, JSON.stringify({
      platform: "darwin",
      piecesMB: { backend: 948, "envs-template": 600, python: 62, micromamba: 14 }, // envs 600 > 530 hang
    }));
    const res = runGate(installer, manifest);
    assert.equal(res.status, 1);
    const doc = JSON.parse(res.stdout);
    const envsRow = doc.rows.find((r) => r.component === "envs-template");
    assert.equal(envsRow.verdict, "hang", "the ballooned piece fails by name");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("win32 manifest selects the win32 table (installer baseline 587)", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "setup.exe");
    writeFileSync(installer, Buffer.alloc(587 * 1024 * 1024));
    const manifest = join(dir, "version.json");
    writeFileSync(manifest, JSON.stringify({ platform: "win32-x64", piecesMB: MANIFEST_OK.piecesMB }));
    const res = runGate(installer, manifest);
    assert.equal(res.status, 0);
    const doc = JSON.parse(res.stdout);
    assert.equal(doc.platform, "win32");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a partial piecesMB map is not-judged for the missing component and exits 3 — F1", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "ScienceDiscovery.dmg");
    writeFileSync(installer, Buffer.alloc(554 * 1024 * 1024));
    const manifest = join(dir, "version.json");
    // backend missing from an otherwise-complete map: the payload was only
    // partially measured, so the gate must not read as green (exit 3) and
    // must not dress the gap as a size hang either.
    writeFileSync(manifest, JSON.stringify({
      platform: "darwin-arm64",
      piecesMB: { "envs-template": 350, python: 62, micromamba: 14 },
    }));
    const res = runGate(installer, manifest);
    assert.equal(res.status, 3, "a partial map measured less than the table expects -> exit 3");
    const doc = JSON.parse(res.stdout);
    const backendRow = doc.rows.find((r) => r.component === "backend");
    assert.equal(backendRow.verdict, "not-judged");
    assert.equal(doc.summary["not-judged"], 1);
    // and the pieces that WERE measured still judged ok
    const pythonRow = doc.rows.find((r) => r.component === "python");
    assert.equal(pythonRow.verdict, "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The invariant the two-strike chain depends on: for EVERY component in
// EVERY platform table, the hang line must sit strictly above the
// regression line (round(baseline x tolerance)) or the warn band is empty
// and every overage reads as an immediate hard fail — the F7 shape that
// shipped with hangMB=800 < round(578*1.4)=809.
test("every component's hang line sits above its regression line (no empty warn band)", () => {
  // re-read the budget table through the same module under test
  const src = readFileSync(join(here, "scripts", "perf-1-installer-size.mjs"), "utf8");
  const tableMatch = src.match(/const SIZE_BUDGETS = (\{[\s\S]*?\n\});/);
  assert.ok(tableMatch, "SIZE_BUDGETS found in the source");
  const SIZE_BUDGETS = eval(`(${tableMatch[1]})`); // eslint-disable-line no-eval
  for (const [platform, table] of Object.entries(SIZE_BUDGETS)) {
    for (const [name, line] of Object.entries(table.components)) {
      // [SD-PERF] G10: the observation-only entry (phase 1 Hyperbot runtime)
      // has no line yet by construction, so the warn-band invariant does not
      // apply to it — it is judged on nothing until phase 2 sets a baseline.
      if (line.observeOnly) continue;
      const regressionLine = Math.round(line.baselineMB * table.toleranceRatio);
      assert.ok(
        line.hangMB > regressionLine,
        `${platform}/${name}: hangMB ${line.hangMB} must exceed the regression line ${regressionLine}`,
      );
    }
  }
});

// A mis-wired flag must fail loudly, not vanish: the CI wiring forwards
// flag sets around (SD_PERF_SMOKE_ARGS), and --hang-once reached this
// gate and was silently dropped by the old argv filter (review round 3).
test("an unknown flag is a usage error (exit 2), never a silent no-op", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "ScienceDiscovery.dmg");
    writeFileSync(installer, Buffer.alloc(1024));
    const manifest = join(dir, "version.json");
    writeFileSync(manifest, JSON.stringify(MANIFEST_OK));
    const res = runGate(installer, manifest);
    // sanity: the same invocation WITHOUT the flag runs clean
    assert.equal(res.status, 0, `gate passes without the flag, stderr: ${res.stderr}`);
    const res2 = spawnSync(
      process.execPath,
      [join(here, "scripts", "perf-1-installer-size.mjs"), installer, manifest, "--json", "--hang-only"],
      { encoding: "utf8", env: { ...process.env, SD_PERF_MACHINE: "ci-test" } },
    );
    assert.equal(res2.status, 2, "a timing-gate flag forwarded here must exit 2, not be dropped");
    assert.match(res2.stderr, /unknown flag: --hang-only/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// [SD-PERF] G10 (2026-12-16): the embedded Hyperbot runtime is recorded as
// its own piece (version.json piecesMB.hyperbot) and shown as an
// observation row — measured, no line yet. It must NOT be judged ok/hang and
// must NOT make a complete manifest look partial (exit 3).
test("G10: piecesMB.hyperbot is an observation row, never a verdict and never a missing piece", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "ScienceDiscovery.dmg");
    writeFileSync(installer, Buffer.alloc(554 * 1024 * 1024));
    const manifest = join(dir, "version.json");
    writeFileSync(manifest, JSON.stringify({
      platform: "darwin-arm64",
      piecesMB: { backend: 948, "envs-template": 350, python: 62, micromamba: 14, hyperbot: 402.1 },
    }));
    const res = runGate(installer, manifest);
    assert.equal(res.status, 0, `an observation row must not change the exit code, stderr: ${res.stderr}`);
    const doc = JSON.parse(res.stdout);
    const hb = doc.rows.find((r) => r.component === "hyperbot");
    assert.ok(hb, "the hyperbot row appears when the manifest carries it");
    assert.equal(hb.verdict, "observed");
    assert.equal(hb.durationMs, 402.1);
    assert.equal(hb.budget, null, "no line yet");
    assert.match(hb.note, /阶段 1 观测/);
    assert.equal(doc.summary.observed, 1);
    assert.equal(doc.summary.hang, 0);
    assert.equal(doc.summary["not-judged"], 0, "an observation row is not a missing piece");

    // No hyperbot key (JiuwenSwarm build): the row is simply absent, and the
    // manifest is still complete — not a gap.
    writeFileSync(manifest, JSON.stringify({ platform: "darwin-arm64", piecesMB: MANIFEST_OK.piecesMB }));
    const res2 = runGate(installer, manifest);
    assert.equal(res2.status, 0, "a JiuwenSwarm manifest keeps judging ok");
    const doc2 = JSON.parse(res2.stdout);
    assert.equal(doc2.rows.find((r) => r.component === "hyperbot"), undefined, "no row without the key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// [SD-PERF] G7 (2026-12-16): the size doc carries the backend the package was
// assembled with (version.json agentBackend, written by assemble-backend), so
// the report can show which backend a run measured. Sources, in order:
// manifest.agentBackend -> SD_PACKAGE_BACKEND env -> null (never a guess).
test("G7: the size doc records agentBackend from the manifest, falls back to SD_PACKAGE_BACKEND, else null", () => {
  const dir = tmp();
  try {
    const installer = join(dir, "setup.exe");
    writeFileSync(installer, Buffer.alloc(587 * 1024 * 1024));
    const manifest = join(dir, "version.json");

    // 1. manifest.agentBackend wins (assemble-backend stamps it into version.json).
    writeFileSync(manifest, JSON.stringify({ ...MANIFEST_OK, platform: "win32-x64", agentBackend: "hyperbot" }));
    const res = runGate(installer, manifest);
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.equal(JSON.parse(res.stdout).agentBackend, "hyperbot",
      "the size doc records the manifest's agentBackend");

    // 2. A pre-G7 manifest (no agentBackend key) with the build-time env var
    //    set records the env value.
    writeFileSync(manifest, JSON.stringify({ platform: "win32-x64", piecesMB: MANIFEST_OK.piecesMB }));
    const res2 = runGate(installer, manifest, { SD_PACKAGE_BACKEND: "hyperbot" });
    assert.equal(res2.status, 0, `stderr: ${res2.stderr}`);
    assert.equal(JSON.parse(res2.stdout).agentBackend, "hyperbot",
      "SD_PACKAGE_BACKEND is the fallback when the manifest predates the field");

    // 3. No manifest field + an empty/blank env var: null — an empty string is
    //    "not recorded", never a backend called "".
    const res3 = runGate(installer, manifest, { SD_PACKAGE_BACKEND: "" });
    assert.equal(res3.status, 0, `stderr: ${res3.stderr}`);
    assert.equal(JSON.parse(res3.stdout).agentBackend, null,
      "a manifest without the field and an unset env var records null, never a guessed backend");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
