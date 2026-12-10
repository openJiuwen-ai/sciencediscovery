import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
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
