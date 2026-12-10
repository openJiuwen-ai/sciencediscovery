// Static regression guard over the temporary signing keychain (Issue #2304).
//
// Why this lives here: the signed macOS packaging chain (`SD_MAC_SIGN=1`
// with a p12, i.e. every `Package` → `MacSigned`/`All-Signed` dispatch) imports the
// Developer ID certificate into a throwaway keychain. `security
// create-keychain` gives that keychain the macOS default lock policy —
// `lock-on-sleep timeout=300s` — while the DMG is only signed after the
// afterSign re-seal, notarization and staple, 16–25 minutes later. On a
// headless runner `codesign` cannot prompt for the password, so it waits
// instead of failing, and the job sits idle until `timeout-minutes` kills
// it (measured on 2026-12-07/09: runs 47790056039, 47843509654,
// 48252302465 — orphan `codesign` named by the runner cleanup).
//
// electron-builder cannot fix this for us: build-mac.sh exports
// `CSC_KEYCHAIN`, so app-builder-lib reuses this keychain instead of
// running its own create → unlock → set-keychain-settings sequence.
//
// The assertions read build-mac.sh as text (comment lines stripped, so a
// commented-out command cannot stand in for the real one — the false-pass
// hole recorded for .ci/ci-contract.test.mjs) and run on Linux without
// signing material, in build-mac.sh step 1 before step 5 spends ~30 minutes
// on a macOS runner. Precedent: mac-sign-ignore.test.ts,
// freeze-build-guards.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = dirname(fileURLToPath(import.meta.url)) + "/..";
const read = (rel: string): string => readFileSync(join(appDir, rel), "utf8");

const BUILD_MAC = "scripts/build-mac.sh";

/** build-mac.sh without its comment lines: a `# security ...` line must
 * never satisfy an assertion about what the script actually runs. */
function uncommented(source: string): string {
  return source
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

/** The same text with backslash continuations joined, so a command whose
 * `|| die` sits on the next physical line is one statement. */
function logicalLines(source: string): string[] {
  const joined = uncommented(source).replace(/\\\n\s*/g, " ");
  return joined.split("\n").filter((line) => line.trim().length > 0);
}

/** The `SD_MAC_P12` branch only (CI/relocation mode). It ends at the
 * 4-space-indented `else` of the login-keychain mode; the login path and the
 * EXIT trap must never be dragged into these assertions. */
function p12Branch(source: string): string {
  const text = uncommented(source);
  const start = text.search(/^[ \t]*if \[ -n "\$\{SD_MAC_P12:-\}" \]; then$/m);
  assert.notEqual(start, -1, `the SD_MAC_P12 branch is gone from ${BUILD_MAC}`);
  const rest = text.slice(start);
  const end = rest.search(/^    else$/m);
  assert.notEqual(end, -1, `the SD_MAC_P12 branch has no closing else in ${BUILD_MAC}`);
  return rest.slice(0, end);
}

/** The login-keychain mode: the 4-space-indented `else` that ends the
 * SD_MAC_P12 branch, up to its closing `fi`. */
function loginBranch(source: string): string {
  const text = uncommented(source);
  const start = text.search(/^    else$/m);
  assert.notEqual(start, -1, `the login-keychain else branch is gone from ${BUILD_MAC}`);
  const rest = text.slice(start);
  const end = rest.search(/^    fi$/m);
  assert.notEqual(end, -1, `the login-keychain branch has no closing fi in ${BUILD_MAC}`);
  return rest.slice(0, end);
}

const build = read(BUILD_MAC);

/** The branch statement that invokes a given `security` subcommand. */
function branchStatement(branch: string, subcommand: string): string | undefined {
  return logicalLines(branch).find((line) =>
    new RegExp(`(^|[\\s(])security ${subcommand}([\\s]|$)`).test(line));
}

test("temp-keychain: the p12 branch creates, unlocks and un-times-out $TEMP_KEYCHAIN", () => {
  const branch = p12Branch(build);
  for (const subcommand of ["create-keychain", "set-keychain-settings", "unlock-keychain"]) {
    const statement = branchStatement(branch, subcommand);
    assert.ok(
      statement,
      `build-mac.sh's SD_MAC_P12 branch never runs \`security ${subcommand}\` — the throwaway keychain keeps a lock policy it cannot satisfy; without set-keychain-settings macOS applies its 300 s default and the DMG's codesign blocks until the job cap (Issue #2304)`,
    );
    // The keychain argument, not just a mention: the `|| die` message also
    // names $TEMP_KEYCHAIN, so matching the whole statement would accept a
    // command that targets the wrong keychain.
    const command = statement.split(/\|\|\s*die\b/)[0];
    assert.match(
      command,
      /"\$TEMP_KEYCHAIN"/,
      `\`security ${subcommand}\` must target $TEMP_KEYCHAIN (the keychain the p12 is imported into and CSC_KEYCHAIN points at): ${command.trim()}`,
    );
    assert.match(
      statement,
      /\|\|\s*die\b/,
      `\`security ${subcommand}\` must be guarded with \`|| die\` like every other step in this branch, otherwise a failed setup is silently ignored: ${statement}`,
    );
  }
});

test("temp-keychain: the lock is disabled with no timeout, or one beyond the job cap", () => {
  // `security set-keychain-settings <keychain>` with no -lut removes the
  // timeout entirely (the mature upstream/electron-builder shape). The
  // `-lut <seconds>` variant is only acceptable while it outlives the job:
  // a value below the cap would reintroduce the deadlock later in the run.
  const statement = branchStatement(p12Branch(build), "set-keychain-settings");
  assert.ok(statement, "the p12 branch must run `security set-keychain-settings`");
  const lut = /-lut\s+(\d+)/.exec(statement);
  if (!lut) return;
  const ciPath = join(appDir, "..", ".github", "workflows", "ci.yml");
  assert.ok(existsSync(ciPath), `cannot check the -lut value against the job cap: ${ciPath} is missing`);
  const ci = readFileSync(ciPath, "utf8");
  const macos = ci.slice(ci.indexOf("  macos-desktop:"));
  const cap = /^ {4}timeout-minutes: (\d+)$/m.exec(macos);
  assert.ok(cap, "the macos-desktop job must still declare timeout-minutes");
  const capSeconds = Number(cap[1]) * 60;
  assert.ok(
    Number(lut[1]) >= capSeconds,
    `set-keychain-settings -lut ${lut[1]} locks the signing keychain after ${lut[1]} s, before the macos-desktop job cap of ${capSeconds} s — the DMG would sign against a locked keychain again (Issue #2304)`,
  );
});

test("temp-keychain: the lifecycle runs after creation and before electron-builder", () => {
  const branch = p12Branch(build);
  const create = branch.indexOf("security create-keychain");
  const settings = branch.indexOf("security set-keychain-settings");
  const unlock = branch.indexOf("security unlock-keychain");
  assert.ok(create !== -1 && settings !== -1 && unlock !== -1,
    "all three keychain-lifecycle commands must be present in the SD_MAC_P12 branch");
  assert.ok(
    create < settings,
    "set-keychain-settings must follow create-keychain (the keychain has to exist first)",
  );
  assert.ok(
    create < unlock,
    "unlock-keychain must follow create-keychain (the keychain has to exist first)",
  );
  const eb = uncommented(build).indexOf("npx electron-builder");
  assert.notEqual(eb, -1, "build-mac.sh must still package with `npx electron-builder`");
  for (const subcommand of ["create-keychain", "set-keychain-settings", "unlock-keychain"]) {
    assert.ok(
      uncommented(build).indexOf(`security ${subcommand}`) < eb,
      `\`security ${subcommand}\` must run before the electron-builder invocation that signs the DMG — a keychain fixed up after packaging is too late for the DMG signature`,
    );
  }
});

test("temp-keychain: the login-keychain mode gains no keychain lifecycle", () => {
  // The `else` branch (SD_MAC_P12 unset, a developer machine) signs with the
  // login keychain. Creating or reconfiguring a keychain there would change
  // local behaviour and is explicitly out of scope for this fix.
  const login = loginBranch(build);
  assert.ok(
    !/security (create|set-keychain-settings|unlock)-keychain/.test(login),
    "the SD_MAC_P12-unset path must not create, unlock or reconfigure a keychain — local signed builds use the login keychain untouched",
  );
});

test("artifact discovery matches the carrier name this mode actually writes", () => {
  // Why: the two macOS modes write into the same `release/` directory and, now
  // that the ad-hoc build carries `-unsigned`, they write DIFFERENT names. A
  // single version-pinned glob cannot serve both — `*-VERSION-mac-*.dmg`
  // matches the signed carrier AND `-unsigned.dmg`, so an ad-hoc run would see
  // two candidates and die, while a signed run that ran after an ad-hoc one
  // would report two as well. Each mode therefore has to discover its own
  // suffix, or the discovery points at the wrong file.
  const build = uncommented(read(BUILD_MAC));

  // The discovery must branch on the signing mode, not use one shared glob.
  assert.match(
    build,
    /if \[ "\$\{SD_MAC_SIGN:-0\}" = "1" \]; then\s*\n\s*DMG_GLOB="\*-"?\$\{APP_VERSION\}"?-mac-\*\.dmg"/,
    "the signed mode must discover the plain carrier name",
  );
  assert.match(
    build,
    /DMG_GLOB="\*-"?\$\{APP_VERSION\}"?-mac-\*-unsigned\.dmg"/,
    "the ad-hoc mode must discover the `-unsigned` carrier, or a leftover signed DMG satisfies the version-pinned glob and an ad-hoc assertion runs against a notarized artifact",
  );
  // The signed glob also matches `-unsigned.dmg`; it must exclude it rather
  // than rely on the count failing.
  assert.match(
    build,
    /grep -v -- '-unsigned\\\.'/,
    "the signed mode must exclude `-unsigned` carriers from its candidate list",
  );
  // The zip name is derived from the DMG name, so the two cannot drift apart.
  assert.match(
    build,
    /ZIP_GLOB="\$\{DMG_GLOB%\.dmg\}\.zip"/,
    "the zip glob must be derived from the DMG glob so the carriers stay paired",
  );
  // The signed mode must overwrite any inherited value, or a shell that
  // exported it would rename a notarized release to `-unsigned`. It must be an
  // exported empty string, not `unset`: electron-builder expands
  // ${env.SD_MAC_UNSIGNED_SUFFIX} unconditionally and app-builder-lib treats an
  // undefined env macro as a fatal error, which would abort the signed build.
  assert.match(
    build,
    /export SD_MAC_UNSIGNED_SUFFIX=""/,
    "the signed mode must export an empty SD_MAC_UNSIGNED_SUFFIX so the macro expands to nothing",
  );
  assert.doesNotMatch(
    build,
    /unset SD_MAC_UNSIGNED_SUFFIX/,
    "`unset` leaves the variable undefined, which aborts electron-builder on the signed path",
  );
  // The size gate must reuse step 5's mode-aware pick instead of globbing
  // again: a bare `*-mac-*.dmg | head -1` also matches the `-unsigned` carrier,
  // so on a tree holding both modes' artifacts it could measure the wrong one.
  assert.match(
    build,
    /DMG_PATH="\$\{DMG:-\}"/,
    "the size gate must reuse the DMG discovery already resolved for this mode",
  );
});
