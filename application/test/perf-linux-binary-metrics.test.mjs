import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  budgetsForMachine,
  collectLinuxBinaryMetrics,
  inferMachine,
  judgeInstallMs,
  judgeSizeMB,
} from "../scripts/perf-linux-binary-metrics.mjs";

test("inferMachine prefers env, else binary name arch", () => {
  assert.equal(inferMachine("/x/ScienceDiscovery-linux-x86_64", "linux-custom"), "linux-custom");
  assert.equal(inferMachine("/x/ScienceDiscovery-linux-aarch64", ""), "linux-arm64");
  assert.equal(inferMachine("/x/ScienceDiscovery-linux-x86_64", null), "linux-x64");
});

test("judgeSizeMB hang / regression / ok bands", () => {
  assert.equal(judgeSizeMB(950, { hangMB: 900, baselineMB: 490 }).verdict, "hang");
  assert.equal(judgeSizeMB(700, { hangMB: 900, baselineMB: 490 }).verdict, "regression"); // > 490*1.4=686
  assert.equal(judgeSizeMB(490, { hangMB: 900, baselineMB: 490 }).verdict, "ok");
});

test("judgeInstallMs hang / ok", () => {
  assert.equal(judgeInstallMs(200_000, { hangMs: 180_000, baselineMs: 20_000 }).verdict, "hang");
  assert.equal(judgeInstallMs(19_000, { hangMs: 180_000, baselineMs: 20_000 }).verdict, "ok");
  assert.equal(judgeInstallMs(30_000, { hangMs: 180_000, baselineMs: 20_000 }).verdict, "regression");
});

// The calibrated lines exist because the design values (490MB / 20000ms) put
// every real run above the regression line, so the two-strike chain escalated a
// wrong number into a hard fail (run 48532828012's x64 job). These are the four
// real daily measurements the table was derived from; if a future edit moves a
// line below them, the gate goes back to failing on ordinary builds.
const MEASURED = {
  "linux-x64": { size: [703.1, 703.2, 703.2, 703.2], install: [29818, 41074, 34911, 22689] },
  "linux-arm64": { size: [673.9, 673.9, 673.9, 673.8], install: [26794, 26121, 25682, 26279] },
};

test("every measured run lands in the ok band under the calibrated lines", () => {
  for (const [machine, measured] of Object.entries(MEASURED)) {
    const b = budgetsForMachine(machine);
    for (const mb of measured.size) {
      const row = judgeSizeMB(mb, { hangMB: b.sizeHangMB, baselineMB: b.sizeBaselineMB, tolerance: b.tolerance });
      assert.equal(row.verdict, "ok", `${machine} size ${mb}MB must be ok, got ${row.verdict}`);
    }
    for (const ms of measured.install) {
      const row = judgeInstallMs(ms, { hangMs: b.installHangMs, baselineMs: b.installBaselineMs, tolerance: b.tolerance });
      assert.equal(row.verdict, "ok", `${machine} install ${ms}ms must be ok, got ${row.verdict}`);
    }
  }
});

// The invariant the two-strike chain depends on, same shape as
// perf-size-gate.test.mjs: if the hang line ever drops below the regression
// line the warn band is empty and every overage reads as an immediate hard
// fail. Raising the size baseline to the measured value is exactly what makes
// this reachable — the old 900MB hang line was fine against a 490 baseline and
// sits BELOW the new 986 regression line.
test("each machine's hang line sits above its regression line (no empty warn band)", () => {
  for (const machine of Object.keys(MEASURED)) {
    const b = budgetsForMachine(machine);
    const sizeRegression = Math.round(b.sizeBaselineMB * b.tolerance);
    assert.ok(
      b.sizeHangMB > sizeRegression,
      `${machine}: size hangMB ${b.sizeHangMB} must exceed regression line ${sizeRegression}`,
    );
    const installRegression = Math.round(b.installBaselineMs * b.tolerance);
    assert.ok(
      b.installHangMs > installRegression,
      `${machine}: install hangMs ${b.installHangMs} must exceed regression line ${installRegression}`,
    );
  }
});

// A calibrated line that cannot fail is not a gate. Each band boundary must
// still produce its own verdict, or the calibration has only bought silence.
test("the calibrated lines still have teeth at every boundary", () => {
  for (const machine of Object.keys(MEASURED)) {
    const b = budgetsForMachine(machine);
    const sizeRegression = Math.round(b.sizeBaselineMB * b.tolerance);
    assert.equal(
      judgeSizeMB(sizeRegression + 1, { hangMB: b.sizeHangMB, baselineMB: b.sizeBaselineMB, tolerance: b.tolerance }).verdict,
      "regression",
    );
    assert.equal(
      judgeSizeMB(b.sizeHangMB + 1, { hangMB: b.sizeHangMB, baselineMB: b.sizeBaselineMB, tolerance: b.tolerance }).verdict,
      "hang",
    );
    const installRegression = Math.round(b.installBaselineMs * b.tolerance);
    assert.equal(
      judgeInstallMs(installRegression + 1, { hangMs: b.installHangMs, baselineMs: b.installBaselineMs, tolerance: b.tolerance }).verdict,
      "regression",
    );
    assert.equal(
      judgeInstallMs(b.installHangMs + 1, { hangMs: b.installHangMs, baselineMs: b.installBaselineMs, tolerance: b.tolerance }).verdict,
      "hang",
    );
  }
});

// The two architectures differ by ~30MB and by a factor of two on unpack, so a
// shared table would either red one of them or loosen both. An unknown tag
// takes the wider (x64) entry rather than the tighter arm64 one: an unexpected
// tag is not evidence of a regression.
test("the architectures carry their own lines and an unknown tag falls back to the wider entry", () => {
  const x64 = budgetsForMachine("linux-x64");
  const arm64 = budgetsForMachine("linux-arm64");
  assert.ok(x64.sizeBaselineMB > arm64.sizeBaselineMB, "x64 ships the larger binary");
  assert.ok(x64.installBaselineMs > arm64.installBaselineMs, "x64 unpack is the noisier of the two");

  const unknown = budgetsForMachine("linux-riscv64");
  assert.equal(unknown.sizeBaselineMB, x64.sizeBaselineMB);
  assert.equal(unknown.installBaselineMs, x64.installBaselineMs);
});

// The SD_* overrides are how a one-off experiment avoids a table edit. They must
// still win over the calibrated entry, or this file's own band tests would be
// the only way to judge a value and a CI experiment could not.
test("SD_* overrides still win over the calibrated table", () => {
  const saved = { ...process.env };
  try {
    process.env.SD_SIZE_BASELINE_MB = "500";
    process.env.SD_SIZE_HANG_MB = "700";
    process.env.SD_INSTALL_BUDGET = "60000";
    const b = budgetsForMachine("linux-x64");
    assert.equal(b.sizeBaselineMB, 500);
    assert.equal(b.sizeHangMB, 700);
    assert.equal(b.installHangMs, 60000);
  } finally {
    for (const key of ["SD_SIZE_BASELINE_MB", "SD_SIZE_HANG_MB", "SD_INSTALL_BUDGET"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test("collectLinuxBinaryMetrics writes D3 JSON without inventing sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-linux-perf-test-"));
  const binary = join(root, "ScienceDiscovery-test-linux-x86_64");
  // ~1 MiB stub so size is tiny and ok under default budget
  writeFileSync(binary, Buffer.alloc(1024 * 1024, 1));
  chmodSync(binary, 0o755);
  const jsonDir = join(root, "perf-metrics");
  mkdirSync(jsonDir);

  const result = await collectLinuxBinaryMetrics({
    binary,
    machine: "linux-x64",
    jsonDir,
    runExtractFn: async (_bin, extractDir) => {
      mkdirSync(join(extractDir, "app"), { recursive: true });
      writeFileSync(join(extractDir, "manifest.json"), "{\"ok\":true}\n");
      return { code: 0, output: "Unpacked the runtime payload into " + extractDir };
    },
    listResidueFn: () => [],
    now: () => new Date("2026-12-08T06:00:00.000Z"),
  });

  assert.equal(result.exitCode, 0);
  assert.equal(result.sizeDoc.rows[0].component, "installer");
  assert.equal(result.sizeDoc.platform, "linux");
  assert.equal(result.installDoc.rows[0].component, "install-extract");
  assert.equal(result.uninstallDoc.rows.length, 3);
  assert.ok(result.capabilityDoc.notMeasured.some((x) => /sessions\.first/.test(x)));

  const size = JSON.parse(readFileSync(join(jsonDir, "perf-1-installer-size-linux.json"), "utf8"));
  const install = JSON.parse(readFileSync(join(jsonDir, "perf-2-install-duration-linux.json"), "utf8"));
  const uninstall = JSON.parse(readFileSync(join(jsonDir, "perf-6-uninstall-residue-linux.json"), "utf8"));
  assert.equal(size.machine, "linux-x64");
  assert.equal(install.rows[0].sessionKind, "install");
  assert.equal(uninstall.rows[0].verdict, "ok");
  // Must not invent a sessions file
  assert.throws(() => readFileSync(join(jsonDir, "sessions.json")));
  assert.throws(() => readFileSync(join(jsonDir, "perf-5-first-chat-linux.json")));
});

// The scan-targets file exists so a clean residue verdict can be read against
// the scope it actually covered. If it ever stops naming the path the sweep
// used, "clean" becomes unfalsifiable — so pin both the file and the path.
test("residue scan targets name the paths the sweep actually used", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-linux-perf-targets-"));
  const binary = join(root, "ScienceDiscovery-targets-linux-aarch64");
  writeFileSync(binary, Buffer.alloc(1024, 1));
  chmodSync(binary, 0o755);
  const jsonDir = join(root, "perf-metrics");
  mkdirSync(jsonDir);

  let sweptNeedle = null;
  const result = await collectLinuxBinaryMetrics({
    binary,
    machine: "linux-arm64",
    jsonDir,
    runExtractFn: async (_bin, extractDir) => {
      mkdirSync(join(extractDir, "app"), { recursive: true });
      return { code: 0, output: "" };
    },
    listResidueFn: (needle) => {
      sweptNeedle = needle;
      return [];
    },
  });

  const targets = JSON.parse(
    readFileSync(join(jsonDir, "perf-6-residue-scan-targets-linux.json"), "utf8"),
  );
  assert.equal(targets.machine, "linux-arm64");
  assert.equal(targets.kind, "residue-scan-targets");
  // The recorded app path must be the very string the process sweep matched on.
  assert.equal(targets.app, sweptNeedle);
  assert.equal(targets.binary, binary);
  // Written before cleanup, so the scope survives the temp tree being removed.
  assert.ok(result.scanTargetsDoc.dataDir.length > 0);
  // `dataDir` is handed to the product but is NOT swept, so the file has to
  // say which paths the verdict covers. Without these two fields a clean
  // verdict reads against a scope wider than the one examined — the exact
  // failure this file exists to prevent.
  assert.equal(targets.scanned.processes, sweptNeedle);
  assert.equal(targets.scanned.dataFootprint, sweptNeedle);
  assert.equal(targets.notScanned.dataDir, result.scanTargetsDoc.dataDir);
  assert.ok(
    !Object.values(targets.scanned).includes(result.scanTargetsDoc.dataDir),
    "the payload cache must not be advertised as scanned",
  );
});

// [SD-PERF] G9 (three-end alignment): the Linux collector must read
// payloadManifest.agentBackend from the payload manifest BEFORE removing the
// extract dir, and surface it — with the fixture vocabulary shared with the
// win smoke — on the size doc, the scan-targets hand-off and the capability
// doc. Otherwise a Linux artifact cannot name the backend it measured and the
// report falls back to inference.
test("G9: the payload manifest's agentBackend + fixture ride the size, scan-targets and capability docs", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-linux-perf-g9-"));
  const binary = join(root, "ScienceDiscovery-g9-linux-x86_64");
  writeFileSync(binary, Buffer.alloc(1024, 1));
  chmodSync(binary, 0o755);
  const jsonDir = join(root, "perf-metrics");
  mkdirSync(jsonDir);

  const result = await collectLinuxBinaryMetrics({
    binary,
    machine: "linux-x64",
    jsonDir,
    runExtractFn: async (_bin, extractDir) => {
      mkdirSync(join(extractDir, "app"), { recursive: true });
      writeFileSync(join(extractDir, "manifest.json"), JSON.stringify({
        formatVersion: 2,
        product: "sciencediscovery",
        version: "0.4.0",
        agentBackend: "hyperbot",
        architecture: "x86_64",
        runtimeArchitecture: "x64",
        hyperbot: { home: "hyperbot" },
      }));
      return { code: 0, output: "" };
    },
    listResidueFn: () => [],
    now: () => new Date("2026-12-16T00:00:00.000Z"),
  });

  const size = JSON.parse(readFileSync(join(jsonDir, "perf-1-installer-size-linux.json"), "utf8"));
  const targets = JSON.parse(readFileSync(join(jsonDir, "perf-6-residue-scan-targets-linux.json"), "utf8"));
  assert.equal(size.agentBackend, "hyperbot", "the size doc carries the backend read before the extract dir was removed");
  assert.equal(targets.agentBackend, "hyperbot", "the scan-targets hand-off carries the same agentBackend key as win/mac");
  assert.equal(targets.fixture, "bundled-runtime", "a hyperbot manifest with the hyperbot section is a bundled-runtime fixture");
  assert.equal(result.capabilityDoc.agentBackend, "hyperbot");
  assert.equal(result.capabilityDoc.fixture, "bundled-runtime");
  assert.deepEqual(result.capabilityDoc.coverage.notMeasured, ["3-cold-start", "4-warm-start"],
    "the Linux coverage boundary names ③④ as unmeasured (desktop shell only)");
  assert.ok(result.capabilityDoc.coverage.apiGate.includes("5-first-chat"),
    "⑤ is measured by the Linux api gate, not this extract-only collector");
  assert.ok(result.capabilityDoc.coverage.apiGate.includes("7-prompt-size"),
    "⑦ prompt size comes from the same api gate (perf-api-gate.mjs), not this extract-only collector");
  assert.ok(!result.capabilityDoc.notMeasured.some((x) => /sessions\.chat/.test(x)),
    "⑤ first chat is measured by the api gate since the Linux smoke landed, so the capability doc must not still list sessions.chat as unmeasured");
});

test("G9: a manifest without agentBackend records null + fixture none (never a guessed backend)", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-linux-perf-g9-null-"));
  const binary = join(root, "ScienceDiscovery-g9b-linux-x86_64");
  writeFileSync(binary, Buffer.alloc(1024, 1));
  chmodSync(binary, 0o755);
  const jsonDir = join(root, "perf-metrics");
  mkdirSync(jsonDir);

  const result = await collectLinuxBinaryMetrics({
    binary,
    machine: "linux-x64",
    jsonDir,
    runExtractFn: async (_bin, extractDir) => {
      writeFileSync(join(extractDir, "manifest.json"), JSON.stringify({ formatVersion: 2, version: "0.4.0" }));
      return { code: 0, output: "" };
    },
    listResidueFn: () => [],
    now: () => new Date("2026-12-16T00:00:00.000Z"),
  });

  assert.equal(result.sizeDoc.agentBackend, null, "a legacy manifest records null, never a fabricated backend");
  assert.equal(result.scanTargetsDoc.agentBackend, null);
  assert.equal(result.scanTargetsDoc.fixture, "none");
});

// The file names are a contract with the shared trend chain and the report
// renderer. Renaming one silently drops the metric from both, and neither
// script errors when a file is missing — they read it as "gate did not run".
test("every metric file is written under its contracted name", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-linux-perf-names-"));
  const binary = join(root, "ScienceDiscovery-names-linux-x86_64");
  writeFileSync(binary, Buffer.alloc(1024, 1));
  chmodSync(binary, 0o755);
  const jsonDir = join(root, "perf-metrics");
  mkdirSync(jsonDir);

  await collectLinuxBinaryMetrics({
    binary,
    machine: "linux-x64",
    jsonDir,
    runExtractFn: async (_bin, extractDir) => {
      mkdirSync(extractDir, { recursive: true });
      return { code: 0, output: "" };
    },
    listResidueFn: () => [],
  });

  const written = readdirSync(jsonDir).sort();
  assert.deepEqual(written, [
    "perf-1-installer-size-linux.json",
    "perf-2-install-duration-linux.json",
    "perf-6-residue-scan-targets-linux.json",
    "perf-6-uninstall-residue-linux.json",
    "perf-capability-linux.json",
  ]);
  // The pre-rename names must NOT come back: a leftover would be ingested as a
  // second, unjudged copy of the same metric by the trend chain.
  for (const legacy of ["size.json", "install.json", "uninstall.json", "capability.json"]) {
    assert.throws(() => readFileSync(join(jsonDir, legacy)), `legacy name ${legacy} must not be written`);
  }
});

test("extract failure becomes install hang, not fabricated ok", async () => {
  const root = mkdtempSync(join(tmpdir(), "sd-linux-perf-fail-"));
  const binary = join(root, "ScienceDiscovery-fail-linux-x86_64");
  writeFileSync(binary, Buffer.alloc(64, 1));
  chmodSync(binary, 0o755);
  const jsonDir = join(root, "perf-metrics");
  mkdirSync(jsonDir);

  const result = await collectLinuxBinaryMetrics({
    binary,
    machine: "linux-x64",
    jsonDir,
    runExtractFn: async () => {
      throw new Error("extract exited 1");
    },
    listResidueFn: () => [],
  });

  assert.equal(result.installDoc.rows[0].verdict, "hang");
  assert.match(result.installDoc.rows[0].note || "", /extract failed/);
  assert.equal(result.exitCode, 1);
});
