// afterSign hook (electron-builder.yml): re-snapshot the frozen-payload
// manifest AFTER codesign has stamped every nested Mach-O.
//
// WHY THIS EXISTS. assemble 5.5c snapshots the frozen onedirs BEFORE
// electron-builder signs (path+size+sha256 per file, frozen-manifest.json).
// A per-file codesign REWRITES every Mach-O it touches — the embedded
// LC_CODE_SIGNATURE blob is replaced and __LINKEDIT grows. Two gates
// therefore fight: the integrity manifest pins the pre-sign bytes, while
// Apple's notary REQUIRES every nested executable to carry a Developer ID
// signature (verified the hard way: the 2026-12-08 SD_MAC_SIGN=1 run —
// notary Invalid, 1920 errors, every one a signIgnore'd .so/.dylib/exe
// "not signed with a valid Developer ID certificate").
//
// The resolution: sign EVERYTHING (the notary's requirement), then
// RE-SNAPSHOT the manifest against the signed tree (this hook) and
// re-seal the bundle. The manifest then pins the exact bytes the user
// receives; first-launch verification is unchanged. Integrity is not
// weakened — every file is still pinned byte-for-byte, post-sign.
//
// ORDERING (review F1/F2/F3, verified against app-builder-lib@26.15.3):
// PlatformPackager.doSignAfterPack() runs signApp() and THEN emits
// afterSign. On darwin, MacPackager.sign() signs per-file and (when
// mac.notarize is on) notarizes + staples INSIDE signApp() — before this
// hook could run. The re-seal changes the outer CDHash, which would
// invalidate that ticket (an old staple does not describe the new bundle).
// electron-builder.yml therefore sets mac.notarize: false — the .app's
// notarization moves to build-mac.sh 5c" (after this hook has re-sealed),
// exactly like the DMG's notarization already lives in 5e. The bytes that
// get notarized are then the bytes that ship.
//
// PLATFORM GUARD (review F2/F3): this is a TOP-LEVEL hook — electron-
// builder emits afterSign for every platform that signs, including
// Windows (winPackager emits it whenever signApp returns true, which it
// does even without a Windows certificate: signing is skipped, the event
// still fires). Non-darwin packagers must no-op, never throw.
//
// AD-HOC MUST RE-SNAPSHOT TOO (review F3, round 2). With the /frozen/
// signIgnore entries gone, the ad-hoc per-file pass ALSO rewrites every
// frozen Mach-O (the deleted lines here measured +1456 bytes on the jw
// exe under `codesign --force --sign -`), so the assemble-time manifest
// is stale on ad-hoc builds exactly as on Developer-ID ones. The hook
// therefore re-snapshots UNCONDITIONALLY on darwin whenever a manifest
// ships; the re-seal identity differs:
//   - Developer-ID builds: CSC_NAME/SD_MAC_IDENTITY + --timestamp +
//     --options runtime (+ entitlements) — notarization prerequisites.
//   - Ad-hoc builds (identity "-", build-mac.sh's default): re-seal with
//     "-" and no timestamp/options — the ad-hoc bundle does not notarize.
// build-mac.sh 5c' gates BOTH modes (the manifest must describe the
// post-sign tree, whichever signature class wrote it).
// The hook MUST fail loud (throw) on darwin builds when any surprise
// appears — a silent pass ships a stale manifest that reddens every
// first launch.

const { readdirSync, statSync, existsSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");

// Mirrors assemble 5.5c's staging map (rootKey -> onedir dir) under the
// .app Resources root, and frozen-verify.ts's resolveEntry — three sites
// that must never drift. Kept in sync by mac-sign-ignore.test.ts, which
// also asserts this hook is wired in electron-builder.yml and exercises
// the exported snapshot/verify functions (review F6).
const ONEDIR_MAP = [
  { key: "jw", dir: join("backend", "jw", "frozen", "sd-jw", "sd-jw") },
  { key: "services", dir: join("envs-template", "frozen", "sd-services", "sd-services") },
];

// Exported for mac-sign-ignore.test.ts (review F6): the mapping and the
// digest functions are the parts that decide whether first launch passes;
// they get direct unit coverage instead of only substring greps.
exports.ONEDIR_MAP = ONEDIR_MAP;
exports.snapshotResources = snapshotResources;
exports.verifyManifest = verifyManifest;
exports.buildManifest = buildManifest;

function findApp(appOutDir) {
  for (const entry of readdirSync(appOutDir)) {
    if (entry.endsWith(".app")) return join(appOutDir, entry);
  }
  return null;
}

async function sha256File(path) {
  const { createHash } = require("node:crypto");
  const { createReadStream } = require("node:fs");
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

// Same walk discipline as scripts/lib/frozen-manifest.mjs snapshotOnedir
// (the bootstrap must not import from the build graph, so the shape is
// duplicated here; frozen-manifest.test.mjs pins the shared contract).
async function snapshotOnedir(rootKey, onedirDir) {
  const { readdir, stat } = require("node:fs/promises");
  const { relative, sep } = require("node:path");
  const entries = [];
  async function walk(dir) {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile()) {
        const { size } = await stat(full);
        const rel = relative(onedirDir, full).split(sep).join("/");
        entries.push({ path: `${rootKey}/${rel}`, size, sha256: await sha256File(full) });
      }
    }
  }
  await walk(onedirDir);
  return entries;
}

/** Snapshot every frozen onedir under a Resources root. Returns null when
 *  the payload carries no manifest (a non-frozen staging — Windows and
 *  non-packaged paths). Throws when a manifest exists but a mapped onedir
 *  is missing: that is a payload shape change the hook must hear about. */
async function snapshotResources(resourcesPath) {
  const files = [];
  const onedirs = {};
  for (const { key, dir } of ONEDIR_MAP) {
    const onedirDir = join(resourcesPath, dir);
    if (!existsSync(onedirDir)) {
      // The manifest's absence decides: a payload without frozen onedirs
      // has nothing to re-snapshot (return null), one WITH a manifest but
      // a missing tree is a broken payload (throw).
      return existsSync(join(resourcesPath, "frozen-manifest.json")) ? "missing-onedir:" + dir : null;
    }
    const entries = await snapshotOnedir(key, onedirDir);
    files.push(...entries);
    onedirs[key] = {
      fileCount: entries.length,
      totalBytes: entries.reduce((n, e) => n + e.size, 0),
    };
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    onedirs,
    files,
  };
}

async function buildManifest(resourcesPath) {
  const manifest = await snapshotResources(resourcesPath);
  if (typeof manifest === "string") {
    throw new Error(
      `[afterSign] frozen onedir missing: ${manifest.replace("missing-onedir:", "")} — ` +
      `the manifest re-snapshot walks the same trees assemble 5.5c snapshotted; a missing tree means the payload changed shape`
    );
  }
  if (manifest === null) return null;
  return manifest;
}

async function verifyManifest(manifest, resourcesPath) {
  // Same self-check discipline as assemble 5.5c: the snapshot must verify
  // against the tree it just walked before it ships.
  const problems = [];
  for (const entry of manifest.files) {
    const [rootKey, ...rest] = entry.path.split("/");
    const map = ONEDIR_MAP.find((m) => m.key === rootKey);
    const full = join(resourcesPath, map.dir, ...rest);
    let st;
    try {
      st = statSync(full);
    } catch {
      problems.push({ path: entry.path, kind: "missing" });
      continue;
    }
    if (st.size !== entry.size) {
      problems.push({ path: entry.path, kind: "size", expected: entry.size, actual: st.size });
      continue;
    }
    const digest = await sha256File(full);
    if (digest !== entry.sha256) {
      problems.push({ path: entry.path, kind: "hash", expected: entry.sha256, actual: digest });
    }
  }
  return problems;
}

exports.default = async function afterSignRefreeze(context) {
  // F2: non-darwin packagers stage no .app — no-op, never throw.
  if (context.packager.platform.name !== "mac") {
    return;
  }
  const appPath = findApp(context.appOutDir);
  if (appPath === null) {
    // No .app staged (a non-darwin-shaped output) — nothing to do.
    return;
  }
  const resourcesPath = join(appPath, "Contents", "Resources");
  const manifestPath = join(resourcesPath, "frozen-manifest.json");
  if (!existsSync(manifestPath)) {
    // A darwin payload without a manifest is a pre-D3 / non-frozen shape;
    // the assembler (and frozen-verify.ts) treat that as legitimate.
    return;
  }

  const manifest = await buildManifest(resourcesPath);
  if (manifest === null) return;
  const covered = Object.keys(manifest.onedirs);
  if (covered.length !== ONEDIR_MAP.length) {
    throw new Error(`[afterSign] manifest covered ${covered.length} onedirs, expected ${ONEDIR_MAP.length}`);
  }

  const problems = await verifyManifest(manifest, resourcesPath);
  if (problems.length > 0) {
    throw new Error(
      `[afterSign] re-snapshot self-check FAILED (${problems.length} problems; first: ${JSON.stringify(problems[0])})`
    );
  }

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  // Re-seal the bundle so CodeResources covers the rewritten manifest.
  // codesign --force on the outer .app replaces the bundle signature; the
  // nested frameworks were already signed by the per-file pass and
  // --force without --deep does not touch them. The frozen onedirs live
  // under Resources as plain files — NOT nested bundles — so they are
  // sealed by CodeResources, not re-signed here; their per-file signatures
  // (Developer-ID or ad-hoc) are untouched.
  //
  // Identity resolution (review F3 round 2): env-based detection of the
  // ad-hoc mode is a silent-skip hazard, so BOTH modes re-snapshot and
  // only the seal differs. build-mac.sh exports CSC_NAME for SD_MAC_SIGN=1
  // (Developer ID); anything else — including the ad-hoc "-" pinned via
  // CLI --config.mac.identity without env — re-seals ad-hoc.
  const identity = process.env.CSC_NAME || process.env.SD_MAC_IDENTITY;
  const isAdhoc = !identity || identity === "-";
  const signArgs = ["--force", "--sign", isAdhoc ? "-" : identity];
  if (!isAdhoc) {
    // Notarization prerequisites — an ad-hoc seal carries none of these.
    signArgs.push("--timestamp", "--options", "runtime");
    // The entitlements the main bundle was signed with (electron-
    // builder.yml mac.entitlements) must ride the re-seal too. electron-
    // builder runs hooks with the project dir as cwd; fall back to the
    // script's own ../ (scripts/ -> application/).
    const projectDir = existsSync(join(process.cwd(), "build", "entitlements.mac.plist"))
      ? process.cwd()
      : join(__dirname, "..");
    const entitlements = join(projectDir, "build", "entitlements.mac.plist");
    if (existsSync(entitlements)) signArgs.push("--entitlements", entitlements);
    if (process.env.CSC_KEYCHAIN) {
      signArgs.push("--keychain", process.env.CSC_KEYCHAIN);
    }
  }
  execFileSync("codesign", [...signArgs, appPath], { stdio: "inherit" });

  const faces = Object.entries(manifest.onedirs).map(([k, v]) => `${k}=${v.fileCount}`).join(", ");
  console.log(
    `[afterSign] frozen manifest re-snapshotted post-sign: ${manifest.files.length} files (${faces}); ` +
    `bundle re-sealed (${isAdhoc ? "ad-hoc" : "Developer ID"}) over the rewritten manifest`
  );
};
