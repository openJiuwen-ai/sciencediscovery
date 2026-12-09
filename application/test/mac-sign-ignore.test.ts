// Static regression guard over mac.signIgnore in electron-builder.yml (W23a).
//
// Why this lives here: signIgnore is a persistent policy that grows per
// incident (W23 added \.pyc$, W23a added 13 data-file patterns) and is
// applied to every future payload — but the safety invariant it rests on
// ("patterns match N data files, 0 true Mach-O harmed") was enforced only
// by a one-off scan of a 92,376-file bundle on the author's Mac. A single
// added pattern such as /lib/ or \.so$ would silently skip real Mach-O and
// only surface as a failed launch or a codesign --verify --deep --strict
// failure after a multi-hour signed build.
//
// The patterns are read out of electron-builder.yml, not restated here —
// an assertion that repeats a pattern cannot catch that pattern changing.
// This is pure path/regex logic (same compile+match semantics as
// app-builder-lib's MacTargetHelper: new RegExp(it) tested against the
// absolute file path), so it runs on Linux and macOS without signing
// material, in build-mac.sh step 1 BEFORE step 5 spends hours in codesign.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFrozenManifest } from "../../scripts/lib/frozen-manifest.mjs";

const appDir = dirname(fileURLToPath(import.meta.url)) + "/..";
const read = (rel: string): string => readFileSync(join(appDir, rel), "utf8");

/** mac.signIgnore entries, parsed with the same semantics the toolchain
 * uses: app-builder-lib@26.15.3 MacTargetHelper compiles each entry with
 * new RegExp(it) and tests it against the absolute file path. Parsing stops
 * at the first non-list line after the signIgnore key, so a later YAML list
 * at the same indentation (dmg contents) can never leak in. Surrounding
 * quotes are stripped so a quoted entry ("\\.fits$") is compiled the way
 * YAML consumers see it, not with literal quote characters. */
function signIgnorePatterns(): string[] {
  const yml = read("electron-builder.yml");
  const m = /^  signIgnore:\n((?:    - .*\n)+)/m.exec(yml);
  assert.ok(m, "mac.signIgnore block not found in electron-builder.yml");
  return m[1]
    .split("\n")
    .filter((l) => l.startsWith("    - "))
    .map((l) => l.slice(6))
    .map((p) => p.replace(/^("|')(.*)\1$/, "$2"));
}

/** The one Mach-O skip that predates W23a and is safe by design: .pyc is
 * bytecode, never executable, and stays sealed under CodeResources. */
const PYC = "\\.pyc$";

const patterns = signIgnorePatterns();
const compiled = patterns.map((p) => new RegExp(p));

/** Mirrors @electron/osx-sign shouldIgnoreFilePath: the compiled pattern is
 * tested against the file's absolute path inside the bundle. */
const ignores = (absPath: string): boolean =>
  compiled.some((re) => re.test(absPath));

const APP_ROOT = "/release/mac-arm64/ScienceDiscovery.app";

/** Representative payload Mach-O paths — every executable shape the bundle
 * ships (bot F1 table): the app binary, the Electron framework, a helper
 * bundle binary, the bundled CPython interpreter, a framework dylib, and a
 * native extension module. If any signIgnore pattern matches one of these,
 * a future signed build skips a real Mach-O. */
const MACH_O_PATHS: [string, string][] = [
  ["app binary", `${APP_ROOT}/Contents/MacOS/ScienceDiscovery`],
  [
    "Electron framework",
    `${APP_ROOT}/Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework`,
  ],
  [
    "helper bundle binary",
    `${APP_ROOT}/Contents/Frameworks/ScienceDiscovery Helper.app/Contents/MacOS/ScienceDiscovery Helper`,
  ],
  [
    "bundled CPython interpreter",
    `${APP_ROOT}/Contents/Resources/python/bin/python3.12`,
  ],
  [
    "framework dylib",
    `${APP_ROOT}/Contents/Resources/python/lib/libpython3.12.dylib`,
  ],
  [
    "native extension module (.so)",
    `${APP_ROOT}/Contents/Resources/backend/jw/.venv/lib/python3.12/site-packages/orjson/orjson.cpython-312-darwin.so`,
  ],
];

test("signIgnore: patterns parse out of electron-builder.yml", () => {
  // W23's original entry plus the 14 W23a cohort patterns plus the W23b
  // \.py$ entry (2026-12-01, transformers modeling_*.py TSA death) = 16.
  // The two [P3-5/W39] frozen-onedir entries were REMOVED (2026-12-08
  // notary failure): the notary requires nested Mach-O to carry a
  // Developer ID signature, and the manifest tension is now resolved by
  // the afterSign re-snapshot hook instead of by skipping the signer.
  // The exact count asserts neither a pattern was lost in a merge nor a
  // stray one added without widening this test's tables.
  assert.equal(patterns.length, 16);
  assert.ok(patterns.includes(PYC), "the W23 \\.pyc$ entry must stay");
});

/** [P3-5/W39 → F1-fix] The frozen onedirs must be PER-FILE SIGNED.
 *
 * History: the two /frozen/ signIgnore entries (2026-12-08 head) traded a
 * valid pre-sign manifest for notarization failure — Apple's notary
 * rejected every signIgnore'd Mach-O ("not signed with a valid Developer
 * certificate", submission 5f84fb3b). The resolution keeps BOTH gates:
 * sign everything, then re-snapshot frozen-manifest.json against the
 * signed tree in the afterSign hook (scripts/after-sign-refreeze.cjs).
 * The frozen Mach-O paths below are therefore folded into MACH_O_PATHS —
 * they must match NO pattern, like every other real Mach-O.
 */
const FROZEN_MACH_O: [string, string][] = [
  ["frozen jw launcher", `${APP_ROOT}/Contents/Resources/backend/jw/frozen/sd-jw/sd-jw/sd-jw`],
  [
    "frozen jw native payload",
    `${APP_ROOT}/Contents/Resources/backend/jw/frozen/sd-jw/sd-jw/_internal/libpython3.12.dylib`,
  ],
  [
    "frozen services launcher",
    `${APP_ROOT}/Contents/Resources/envs-template/frozen/sd-services/sd-services/sd-services`,
  ],
];

test("signIgnore: no pattern matches a representative Mach-O path", () => {
  for (const [what, path] of [...MACH_O_PATHS, ...FROZEN_MACH_O]) {
    const offender = patterns.find((p) => new RegExp(p).test(path));
    assert.ok(
      !offender,
      `pattern ${offender} would skip a real Mach-O (${what}): ${path}`,
    );
  }
});

test("signIgnore: every pattern is individually load-bearing", () => {
  // F2: a probe path matched by TWO patterns guards neither — narrowing one
  // while the other still matches leaves the suite green (bot proved this by
  // mutating each pattern in turn). The probe table below stores only PATHS
  // (plus a label); the patterns themselves come from the yml via
  // signIgnorePatterns(), never restated here — a narrowed/dropped pattern
  // loses its only probe and fails loudly.
  //
  // Probe construction rule: suffix patterns get a file in a neutral
  // directory (site-packages/_cohort/) where no directory pattern applies;
  // directory patterns get a file whose extension no suffix pattern covers.
  // Each probe is matched by EXACTLY ONE pattern from the parsed list, and
  // each pattern matches EXACTLY ONE probe — a bijection, so breaking any
  // single pattern fails exactly one assertion, naming it.
  const NEUTRAL = `${APP_ROOT}/Contents/Resources/backend/jw/.venv/lib/python3.12/site-packages/_cohort`;
  const SP = `${APP_ROOT}/Contents/Resources/backend/jw/.venv/lib/python3.12/site-packages`;
  const probes: [string, string][] = [
    ["bytecode", `${APP_ROOT}/Contents/Resources/backend/jw/src/core/mod.cpython-312.pyc`],
    ["pure python source", `${NEUTRAL}/module.py`],
    ["numpy archive", `${NEUTRAL}/asset.npz`],
    ["matlab data", `${NEUTRAL}/pair.mat`],
    ["spss data", `${NEUTRAL}/asset.sav`],
    ["audio", `${NEUTRAL}/asset.wav`],
    ["fits image", `${NEUTRAL}/asset.fits`],
    ["static lib", `${NEUTRAL}/libcore.a`],
    ["type1 font", `${NEUTRAL}/font.pfb`],
    ["tzdata blob", `${SP}/tzdata/zoneinfo/America/New_York`],
    ["pdfminer CMap", `${SP}/pdfminer/cmap/Adobe-Japan1.ucd.gz`],
    ["test data dir", `${SP}/numpy/_core/tests/data/astype.npy`],
    ["sklearn dataset image", `${SP}/sklearn/datasets/images/china.jpg`],
    ["reportlab non-pfb font", `${SP}/reportlab/fonts/DarkGardenMK.afm`],
    ["babel locale data", `${SP}/babel/locale-data/en_US.dat`],
    ["matplotlib data", `${SP}/matplotlib/mpl-data/matplotlibrc`],
  ];
  assert.equal(probes.length, patterns.length, "probe table and pattern list must stay in lockstep (16 patterns, 16 probes)");
  // Direction 1 — every probe is matched by exactly one parsed pattern.
  for (const [what, probe] of probes) {
    const matchers = patterns.filter((p) => new RegExp(p).test(probe));
    assert.equal(
      matchers.length,
      1,
      `probe "${what}" is matched by ${JSON.stringify(matchers)} — need exactly 1 (shadowed = guards nothing, zero = its pattern was narrowed/dropped and the cohort re-enters the timestamp marathon): ${probe}`,
    );
  }
  // Direction 2 — every parsed pattern matches at least one probe, so none
  // of the 16 can be dropped from the yml and stay green.
  for (const p of patterns) {
    const re = new RegExp(p);
    const hits = probes.filter(([, probe]) => re.test(probe));
    assert.ok(hits.length >= 1, `pattern ${p} matches no probe — it is either new (add one, in a neutral path) or narrowed past its cohort`);
  }
});

test("afterSign: the re-snapshot hook is wired (the F1-fix counterpart)", () => {
  // The /frozen/ signIgnore entries are gone; the manifest/notary tension
  // they papered over is resolved by signing everything and re-snapshotting
  // frozen-manifest.json after the per-file pass. This guard fails when
  // either half of that contract regresses:
  //   1. the afterSign hook is unwired from electron-builder.yml, or
  //   2. the frozen onedirs re-enter signIgnore (papering over a broken
  //      hook would reintroduce the notary failure this change fixes).
  const yml = read("electron-builder.yml");
  assert.match(
    yml,
    /^afterSign: scripts\/after-sign-refreeze\.cjs$/m,
    "electron-builder.yml must wire afterSign: scripts/after-sign-refreeze.cjs — without the re-snapshot hook, a signed build ships a stale pre-sign manifest and every first launch fails the integrity verify",
  );
  // F1: electron-builder's notarization runs BEFORE afterSign — it must be
  // off here. The .app's notarization lives INSIDE the afterSign hook
  // (after the re-seal, before the DMG/zip carriers are built).
  assert.match(
    yml,
    /^  notarize: false$/m,
    "mac.notarize must be false — electron-builder's notarize+staple runs before the afterSign re-seal and would pin a ticket to the pre-rewrite CDHash (the hook itself notarizes after re-sealing)",
  );
  const hook = read("scripts/after-sign-refreeze.cjs");
  assert.match(
    hook,
    /backend.*jw.*frozen.*sd-jw/,
    "the afterSign hook must snapshot the jw onedir (backend/jw/frozen/sd-jw/sd-jw)",
  );
  assert.match(
    hook,
    /envs-template.*frozen.*sd-services/,
    "the afterSign hook must snapshot the services onedir (envs-template/frozen/sd-services/sd-services)",
  );
  assert.match(
    hook,
    /codesign/,
    "the afterSign hook must re-seal the bundle over the rewritten manifest",
  );
  for (const p of patterns) {
    assert.ok(
      !new RegExp(p).test("/frozen/sd-jw/sd-jw/sd-jw"),
      `pattern ${p} re-matches the frozen jw onedir — the signIgnore escape hatch is back; use the afterSign hook instead`,
    );
  }
});

test("afterSign: the .app notarization chain runs INSIDE the hook (review P1, round 3)", () => {
  // The signed zip is the electron-updater carrier; updater.ts reads the
  // app's embedded app-update.yml (PublishManager writes it in afterPack,
  // which requires dmg/zip targets). The two-stage `--mac dir` +
  // `--prepackaged` layout never wrote it — stage 1's afterPack saw
  // targets:[] (PublishManager returns without writing), stage 2's doPack
  // returns before afterPack on prepackaged builds. The single-stage
  // layout + in-hook notarization is what keeps BOTH the ticket and the
  // publish config inside the carriers. These greps pin the load-bearing
  // halves of that chain:
  const hook = read("scripts/after-sign-refreeze.cjs");
  assert.match(
    hook,
    /notarytool", "submit/,
    "the afterSign hook must submit the .app to the notary (ditto zip + notarytool submit --wait) — without it the carriers embed an un-notarized app",
  );
  assert.match(
    hook,
    /stapler", "staple/,
    "the afterSign hook must staple the ticket onto the .app before the carriers are built",
  );
  assert.match(
    hook,
    /ditto/,
    "the afterSign hook must ditto-zip the .app before submitting — notarytool rejects a bare .app directory",
  );
  // The build script must NOT rebuild the carriers from the notarized app
  // (the abandoned two-stage layout) and must gate the staple + the
  // embedded app-update.yml on the source app AND inside both carriers.
  // (--prepackaged only counts on an electron-builder invocation line;
  // the comments above explain the history and must stay greppable.)
  const build = read("scripts/build-mac.sh");
  const ebInvocations = build.split("\n").filter((l) => /electron-builder/.test(l) && !/^\s*#/.test(l));
  assert.ok(
    ebInvocations.every((l) => !/--prepackaged/.test(l)),
    "build-mac.sh must not run electron-builder with --prepackaged (the two-stage layout dropped app-update.yml: stage-2 doPack never emits afterPack) — the afterSign hook notarizes before the carriers are built instead",
  );
  assert.ok(
    ebInvocations.every((l) => !/--mac dir\b/.test(l)),
    "build-mac.sh must not package with `--mac dir` in sign mode (stage-1 afterPack sees targets:[] and PublishManager writes no app-update.yml)",
  );
  assert.match(
    build,
    /app-update\.yml/,
    "build-mac.sh must gate the embedded app-update.yml (source .app + both carriers) — the P1 regression this chain fixed",
  );
});

test("afterSign: the re-snapshot logic itself (review F6)", async () => {
  // Direct coverage of the exported snapshot/verify functions — the parts
  // that decide whether first launch passes. A wiring grep cannot catch a
  // wrong join depth or a skipped subtree; this can. Runs anywhere (a
  // throwaway tree in mkdtemp), no signing material needed.
  const hook = await import(join(appDir, "scripts", "after-sign-refreeze.cjs"));
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");

  const base = mkdtempSync(join(tmpdir(), "sd-aftersign-"));
  try {
    // The staging shape under a Resources root: backend/jw/frozen/sd-jw/sd-jw
    // and envs-template/frozen/sd-services/sd-services, plus the staged manifest.
    const jwDir = join(base, "backend", "jw", "frozen", "sd-jw", "sd-jw");
    const svcsDir = join(base, "envs-template", "frozen", "sd-services", "sd-services");
    mkdirSync(join(jwDir, "_internal"), { recursive: true });
    mkdirSync(svcsDir, { recursive: true });
    writeFileSync(join(jwDir, "sd-jw"), "JW-EXE");
    writeFileSync(join(jwDir, "_internal", "libpython3.12.dylib"), "DYLIB");
    writeFileSync(join(svcsDir, "sd-services"), "SVCS-EXE");
    const staged = await buildFrozenManifest({ jw: jwDir, services: svcsDir });
    writeFileSync(join(base, "frozen-manifest.json"), JSON.stringify(staged));

    // 1. snapshotResources: entry paths use the rootKey spelling that
    //    frozen-verify.ts resolveEntry maps back to the same dirs.
    const manifest = await hook.snapshotResources(base);
    assert.ok(manifest, "a Resources root with a manifest marker must snapshot");
    assert.deepEqual(
      manifest.files.map((f: { path: string }) => f.path).sort(),
      ["jw/_internal/libpython3.12.dylib", "jw/sd-jw", "services/sd-services"],
      "entry paths must be <rootKey>/<rel> — frozen-verify.ts resolves exactly this shape",
    );
    assert.equal(manifest.onedirs.jw.fileCount, 2);
    assert.equal(manifest.onedirs.services.fileCount, 1);
    assert.equal(manifest.onedirs.jw.totalBytes, 6 + 5); // "JW-EXE" + "DYLIB"

    // 2. verifyManifest on the untouched tree: clean.
    assert.deepEqual(await hook.verifyManifest(manifest, base), []);

    // 3. Mutation coverage: same-size content change -> hash; truncation
    //    -> size; deletion -> missing.
    writeFileSync(join(jwDir, "sd-jw"), "JW-EXZ"); // same length, last byte flipped
    writeFileSync(join(svcsDir, "sd-services"), "SV"); // truncated
    rmSync(join(jwDir, "_internal", "libpython3.12.dylib"));
    const problems = await hook.verifyManifest(manifest, base);
    const kinds = Object.fromEntries(problems.map((p: { path: string; kind: string }) => [p.path, p.kind]));
    assert.equal(kinds["jw/sd-jw"], "hash", "a same-size flip must surface as a hash problem");
    assert.equal(kinds["services/sd-services"], "size", "a truncation must surface as a size problem");
    assert.equal(kinds["jw/_internal/libpython3.12.dylib"], "missing", "a deletion must surface as a missing problem");

    // 4. A Resources root WITHOUT the manifest marker: no snapshot (the
    //    Windows / non-frozen staging shapes must no-op, not throw).
    const bare = mkdtempSync(join(tmpdir(), "sd-aftersign-bare-"));
    try {
      mkdirSync(join(bare, "backend", "jw", "frozen", "sd-jw", "sd-jw"), { recursive: true });
      writeFileSync(join(bare, "backend", "jw", "frozen", "sd-jw", "sd-jw", "sd-jw"), "X");
      assert.equal(await hook.snapshotResources(bare), null, "no manifest marker -> no snapshot (non-frozen staging)");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }

    // 5. ONEDIR_MAP stays in lockstep with frozen-verify.ts's resolver —
    //    the two ends of the first-launch contract must never drift. The
    //    resolver spells the dirs as join(resourcesPath, "backend", "jw",
    //    "frozen", "sd-jw", "sd-jw") etc.; match the path components.
    const verifySrc = read("src/frozen-verify.ts");
    for (const m of hook.ONEDIR_MAP) {
      const components = m.dir.split(/[\\/]/);
      assert.ok(
        components.every((c: string) => verifySrc.includes(`"${c}"`)),
        `frozen-verify.ts no longer resolves the ${m.key} onedir (components ${JSON.stringify(components)}) — the manifest entry paths and the bootstrap resolver have drifted`,
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("afterSign: re-snapshots a Hyperbot bundle and fails if its staged files are missing", async (context) => {
  const hook = await import(join(appDir, "scripts", "after-sign-refreeze.cjs"));
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const base = mkdtempSync(join(tmpdir(), "sd-aftersign-hyperbot-"));
  context.after(() => rmSync(base, { recursive: true, force: true }));

  const services = join(base, "envs-template", "frozen", "sd-services", "sd-services");
  mkdirSync(services, { recursive: true });
  const launcher = join(services, "sd-services");
  writeFileSync(launcher, "unsigned launcher");
  const staged = await buildFrozenManifest({ services });
  writeFileSync(join(base, "frozen-manifest.json"), JSON.stringify(staged));
  writeFileSync(launcher, "signed launcher");

  const packed = await hook.snapshotResources(base);
  assert.deepEqual(Object.keys(packed.onedirs), ["services"]);
  assert.equal(packed.files[0].path, staged.files[0].path);
  assert.notEqual(packed.files[0].sha256, staged.files[0].sha256);
  assert.deepEqual(await hook.verifyManifest(packed, base), []);

  rmSync(launcher);
  await assert.rejects(hook.snapshotResources(base), /frozen file list differs/);
  rmSync(services, { recursive: true });
  await assert.rejects(hook.snapshotResources(base), /frozen onedir missing/);
});

test("signIgnore: .pyc bytecode still matches (W23 regression guard)", () => {
  const pyc = `${APP_ROOT}/Contents/Resources/backend/jw/src/core/foundation/store/module.cpython-312.pyc`;
  assert.ok(ignores(pyc), "the W23 \\.pyc$ skip must keep matching bytecode");
});
