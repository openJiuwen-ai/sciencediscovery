// Static assertions over build/installer.nsh and its coupled constants.
//
// Why these live here rather than in a real install run: every failure this
// guards against is a CROSS-FILE COUPLING that drifts silently. makensis proves
// the script compiles; it cannot prove that the install root the script writes
// is the one assemble-backend.mjs budgeted MAX_PATH against, or that the root is
// still disjoint from the data dir the wizard defaults to. Both of those have
// already broken once (problems W15: a threshold back-derived from a stale
// measurement; problems W16: two defaults that were the same literal, so
// uninstalling deleted user data).
//
// The literals are read out of the source files, not restated here — an
// assertion that repeats a constant cannot catch that constant changing.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installRootCollision } from "../src/wizard-data-dir.ts";

const winDesktopDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => readFileSync(join(winDesktopDir, rel), "utf8");

/** Where pnpm links the installed package. The templates are read back from
 * here rather than reconstructed from the patch, because a patch on disk
 * proves only what the repo intends to apply — not what the build compiles.
 * Resolve through pnpm's own link aliases first: a stale store directory left
 * behind by a re-install (new patch hash → new .pnpm/<pkg>_pat_<hash> dir)
 * would otherwise be picked by the readdir scan below and the tests would
 * assert against the OLD template. */
function installedAppBuilderTemplate(): string | undefined {
  const pnpmStore = join(winDesktopDir, "node_modules/.pnpm");
  const candidates = [
    join(winDesktopDir, "node_modules/app-builder-lib/templates/nsis/installSection.nsh"),
    join(pnpmStore, "node_modules/app-builder-lib/templates/nsis/installSection.nsh"),
  ];
  if (existsSync(pnpmStore)) {
    for (const dir of readdirSync(pnpmStore)) {
      if (dir.startsWith("electron-builder@")) {
        candidates.push(join(pnpmStore, dir, "node_modules/app-builder-lib/templates/nsis/installSection.nsh"));
      }
    }
  }
  const linked = candidates.find((p) => existsSync(p));
  if (linked) return linked;
  if (existsSync(pnpmStore)) {
    for (const dir of readdirSync(pnpmStore)) {
      if (dir.startsWith("app-builder-lib@")) {
        candidates.push(join(pnpmStore, dir, "node_modules/app-builder-lib/templates/nsis/installSection.nsh"));
      }
    }
  }
  return candidates.find((p) => existsSync(p));
}

const installerNsh = read("build/installer.nsh");
const assembleBackend = read("scripts/assemble-backend.mjs");
const wizardDataDir = read("src/wizard-data-dir.ts");
const builderYml = read("electron-builder.yml");

/** A 20-char Windows username is the platform maximum, so this is the worst
 * case every budget in these files is measured against (problems W6). */
const USERNAME = "u".repeat(20);
const LOCALAPPDATA = `C:\\Users\\${USERNAME}\\AppData\\Local`;

/** The `%LOCALAPPDATA%\<name>` literal customInit falls back to. */
function installRootName(): string {
  const m = /StrCpy \$INSTDIR "\$LOCALAPPDATA\\([A-Za-z0-9_-]+)"/.exec(installerNsh);
  assert.ok(m, "customInit's default-root StrCpy not found in installer.nsh");
  return m![1];
}

/** The name defaultDataDir() joins onto LOCALAPPDATA. */
function defaultDataDirName(): string {
  const m = /join\(env\.LOCALAPPDATA, "([A-Za-z0-9_-]+)"\)/.exec(wizardDataDir);
  assert.ok(m, "defaultDataDir's LOCALAPPDATA join not found in wizard-data-dir.ts");
  return m![1];
}

/** `!define SD_INSTALL_ROOT_MAX <n>` from installer.nsh. */
function installRootMax(): number {
  const m = /!define SD_INSTALL_ROOT_MAX (\d+)/.exec(installerNsh);
  assert.ok(m, "SD_INSTALL_ROOT_MAX not defined in installer.nsh");
  return Number(m![1]);
}

/** The four registers of customInit's install-root decision, in source order:
 * the InstallLocation read, its emptiness test, GetDParameter's outVar, and the
 * test of THAT result. One variable threaded through four places — if any of the
 * four is renamed on its own the chain silently breaks (see the test below). */
function installRootRegisters(): { read: string; testRead: string; dparam: string; testDparam: string } {
  // Built from parts rather than as a literal: the chain spans four source
  // lines and the working tree is CRLF, and a regex literal cannot hold a
  // newline. Each `\s*` already absorbs the line break (and the \r).
  const m = new RegExp([
    'ReadRegStr (\\$R?\\d+) SHCTX "\\$\\{INSTALL_REGISTRY_KEY\\}" "InstallLocation"\\s*',
    '\\$\\{If\\} (\\$R?\\d+) == ""\\s*',
    '!insertmacro GetDParameter (\\$R?\\d+)\\s*',
    '\\$\\{If\\} (\\$R?\\d+) == ""',
  ].join("")).exec(installerNsh);
  assert.ok(m, "customInit's install-root decision chain not found in installer.nsh");
  return { read: m![1], testRead: m![2], dparam: m![3], testDparam: m![4] };
}

/** `const DEFAULT_ROOT_LEN = <n>` from assemble-backend.mjs. */
function assembleDefaultRootLen(): number {
  const m = /const DEFAULT_ROOT_LEN = (\d+)/.exec(assembleBackend);
  assert.ok(m, "DEFAULT_ROOT_LEN not found in assemble-backend.mjs");
  return Number(m![1]);
}

// ---------------------------------------------------------------------------
// problems W17: the registry key that carries InstallLocation.
// ---------------------------------------------------------------------------

test("installer.nsh reads InstallLocation from the key electron-builder WRITES", () => {
  // app-builder-lib 26.15.3 writes InstallLocation exactly once, into
  // ${INSTALL_REGISTRY_KEY} (templates/nsis/include/installer.nsh:104);
  // ${UNINSTALL_REGISTRY_KEY} carries DisplayName / UninstallString /
  // DisplayVersion and never InstallLocation. multiUser.nsh:26 reads the
  // install key too, which is the tell that the earlier version of this file
  // had it backwards.
  const reads = [...installerNsh.matchAll(
    /ReadRegStr (\$R?\d+) SHCTX "\$\{(\w+)\}" "?InstallLocation"?/g,
  )].map((m) => ({ outVar: m[1], key: m[2] }));
  assert.ok(reads.length >= 1, "expected customInit to read InstallLocation at all");
  for (const { outVar, key } of reads) {
    assert.equal(key, "INSTALL_REGISTRY_KEY",
      `InstallLocation was read from \${${key}} — that key never carries it, so the read always yields ""`);
    assert.ok(outVar !== "$R8" && outVar !== "$R9",
      `${outVar} is clobbered by GetDParameter's own register restore`);
  }
});

test("customInit's install-root chain threads ONE register through all four steps", () => {
  // This is the coupling the test above cannot see on its own. The chain is:
  //   ReadRegStr $R3 ... InstallLocation   →   ${If} $R3 == ""
  //   !insertmacro GetDParameter $R3       →   ${If} $R3 == ""
  // GetDParameter writes its outVar and only THEN pops its five saved registers
  // back over it (multiUser.nsh:105-137), so $R8/$R9 as outVar are overwritten
  // by their own cleanup — the /D= fallback would then always fire. The four
  // registers must be identical, and none of them may be $R8/$R9.
  const r = installRootRegisters();
  assert.equal(r.testRead, r.read,
    `the emptiness test reads ${r.testRead} but ReadRegStr wrote ${r.read} — `
    + `the prior-install check would always take the fallback branch`);
  assert.equal(r.dparam, r.read,
    `GetDParameter writes ${r.dparam} but the ${r.read} emptiness test above it `
    + `already branched — the two reads of the install root disagree`);
  assert.equal(r.testDparam, r.dparam,
    `the /D= emptiness test reads ${r.testDparam} but GetDParameter wrote ${r.dparam} — `
    + `the default-root StrCpy would always fire, clobbering every /D= install`);
  for (const [where, reg] of [["ReadRegStr", r.read], ["GetDParameter", r.dparam]] as const) {
    assert.ok(reg !== "$R8" && reg !== "$R9",
      `${where} uses ${reg}, which GetDParameter's own restore clobbers`);
  }
});

test("installer.nsh never writes InstallLocation itself", () => {
  // If it did, the read above would be proving its own assumption.
  assert.equal(/WriteRegStr[^]*InstallLocation/.test(installerNsh), false);
});

// ---------------------------------------------------------------------------
// problems W16: the install root must not overlap the data dir.
// ---------------------------------------------------------------------------

test("the default install root and the default data dir are different names", () => {
  const root = installRootName();
  const data = defaultDataDirName();
  assert.notEqual(root, data,
    "the two defaults must not be the same literal: the uninstall tail deletes "
    + "$INSTDIR unconditionally, so a user who accepted the wizard default "
    + "would lose envs/, secrets/ and every session (problems W16)");
});

test("the default install root does not collide with the default data dir", () => {
  // Run the shipped gate over the two REAL defaults, so renaming either side
  // into a parent/child of the other fails here.
  const root = join(LOCALAPPDATA, installRootName());
  const data = join(LOCALAPPDATA, defaultDataDirName());
  const verdict = installRootCollision(data, root);
  assert.equal(verdict.collides, false, `${data} vs ${root}: ${verdict.reason}`);
});

test("the default install root contains APP_FILENAME, so instFilesPre cannot re-expand it", () => {
  // assistedInstaller.nsh:33-38 appends "\<APP_FILENAME>" whenever $INSTDIR does
  // not already contain it. A short root name ("SD") would therefore be
  // re-expanded to SD\ScienceDiscovery, and every budget below would be
  // measuring the wrong string. APP_FILENAME is the productName for this app
  // (oneClick:false → targetUtil.js:40-41 takes the productFilename branch).
  const appFilename = /^productName:\s*(.+)$/m.exec(builderYml);
  assert.ok(appFilename, "productName not found in electron-builder.yml");
  const root = installRootName();
  assert.ok(root.includes(appFilename![1].trim()),
    `the install root "${root}" must contain APP_FILENAME "${appFilename![1].trim()}"`);
});

// ---------------------------------------------------------------------------
// The MAX_PATH budget coupling (problems W6 / W15, lessons L46).
// ---------------------------------------------------------------------------

test("assemble-backend's DEFAULT_ROOT_LEN matches the install root installer.nsh actually uses", () => {
  // maxRelRuntime is derived as MAX_PATH_USABLE - DEFAULT_ROOT_LEN - 1, so a
  // too-small DEFAULT_ROOT_LEN reports headroom the payload does not have and
  // the A5 gate passes a tree that breaches MAX_PATH — the same
  // "threshold derived from a stale measurement" failure as problems W15, just
  // in the unsafe direction.
  const root = join(LOCALAPPDATA, installRootName());
  assert.equal(assembleDefaultRootLen(), root.length,
    `DEFAULT_ROOT_LEN is ${assembleDefaultRootLen()} but the real default root `
    + `"${root}" is ${root.length} chars at a 20-char username (the Windows cap)`);
});

test("the default install root fits SD_INSTALL_ROOT_MAX with margin", () => {
  const root = join(LOCALAPPDATA, installRootName());
  const max = installRootMax();
  assert.ok(root.length <= max,
    `the default root is ${root.length} chars but SD_INSTALL_ROOT_MAX is ${max}`);
  // The margin is what makes the guard meaningful rather than nominal: at 0 the
  // default root would itself trip the warning dialog on every install.
  assert.ok(max - root.length >= 2,
    `only ${max - root.length} char(s) of headroom left under SD_INSTALL_ROOT_MAX`);
});

test("the budget chain in assemble-backend.mjs is arithmetically consistent", () => {
  // Recompute from the source constants rather than trusting the comments'
  // numbers: the comments have been wrong before (198/179 vs the real 195/176).
  const num = (name: string): number => {
    const m = new RegExp(`const ${name} = (\\d+)`).exec(assembleBackend);
    assert.ok(m, `${name} not found in assemble-backend.mjs`);
    return Number(m![1]);
  };
  const usable = num("MAX_PATH_USABLE");
  const rootLen = num("DEFAULT_ROOT_LEN");
  const margin = num("COMPILEALL_TEMP_MARGIN");
  const expectRuntime = usable - rootLen - 1;
  const expectBuild = expectRuntime - margin;
  const actualRuntime = /const maxRelRuntime = MAX_PATH_USABLE - DEFAULT_ROOT_LEN - 1;.*?(\d+)/s.exec(assembleBackend);
  const actualBuild = /const maxRelBuild = maxRelRuntime - COMPILEALL_TEMP_MARGIN;.*?(\d+)/s.exec(assembleBackend);
  assert.ok(actualRuntime, "maxRelRuntime derivation not found");
  assert.ok(actualBuild, "maxRelBuild derivation not found");
  assert.equal(Number(actualRuntime![1]), expectRuntime,
    `the maxRelRuntime comment says ${actualRuntime![1]}, arithmetic says ${expectRuntime}`);
  assert.equal(Number(actualBuild![1]), expectBuild,
    `the maxRelBuild comment says ${actualBuild![1]}, arithmetic says ${expectBuild}`);
  // MAX_PATH is 260 INCLUDING the NUL, so the usable component length is 259
  // unless LongPathsEnabled is set (problems W6 measured failures at ~265).
  assert.equal(usable, 259);
});

// ---------------------------------------------------------------------------
// The uninstall tail must resolve the same data dir the shell writes.
// ---------------------------------------------------------------------------

test("customUnInstall's data-dir fallback is defaultDataDir(), not the install root", () => {
  // installer.nsh resolves $R5 for the "also delete user data" section and
  // falls back to a literal when data-dir.txt is absent. That fallback must be
  // the DATA dir: pointing it at the install root would make the optional
  // section delete the program tree twice and leave real user data behind.
  const m = /StrCpy \$R5 "\$LOCALAPPDATA\\([A-Za-z0-9_-]+)"/.exec(installerNsh);
  assert.ok(m, "customUnInstall's data-dir fallback not found");
  assert.equal(m![1], defaultDataDirName(),
    `the uninstall fallback is "${m![1]}" but defaultDataDir() is "${defaultDataDirName()}"`);
  assert.notEqual(m![1], installRootName(),
    "the uninstall fallback must not be the install root");
});

test("the collision guard and the length guard share the final-root append rule", () => {
  // Both guards run in customPageAfterChangeDir, where $INSTDIR still lacks the
  // \${APP_FILENAME} that instFilesPre appends later. Each must replicate that
  // append DECISION before measuring, or one systematically under-counts
  // 1+16 chars. The decision is the same ${StrContains} test in both; how the
  // compensation is applied differs and legitimately so — the length guard adds
  // StrLen(APP_FILENAME)+1 to a number it is counting, the collision guard
  // needs the resulting STRING to compare, so it concatenates.
  const page = /!macro customPageAfterChangeDir([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(page, "customPageAfterChangeDir macro not found");
  const body = page![1];
  const containsChecks = body.split("${StrContains}").length - 1;
  assert.ok(containsChecks >= 2,
    `expected BOTH guards to test whether $INSTDIR already carries APP_FILENAME, `
    + `found ${containsChecks} StrContains check(s)`);
  assert.ok(body.includes('\\${APP_FILENAME}"'),
    "the collision guard must build the final root string to compare against");
  assert.ok(/IntOp \$0 \$0 \+ 1/.test(body) && /IntOp \$0 \$0 \+ \$1/.test(body),
    "the length guard must count the appended backslash AND the product name");
  // The collision guard must read the shell's mirror file so an UPGRADE is
  // checked against the user's real data dir, not just the default.
  assert.ok(body.includes("$APPDATA\\sd-shell\\data-dir.txt"),
    "the collision guard must read data-dir.txt (the wizard's mirror) to cover upgrades");
});

test("both install-dir guards cancel with Quit, never Abort", () => {
  // Both guards live in a custom page's CREATOR function, where Abort means
  // "skip this page" — the wizard advances to InstFiles and installs into the
  // root the user just declined, while the MessageBox and DetailPrint claim it
  // returned to the directory page. That shipped as eb99ee2e and was caught by
  // review (agent-ci-infra-bot F9), not by any test; this one exists so the
  // regression cannot come back silently.
  const page = /!macro customPageAfterChangeDir([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(page, "customPageAfterChangeDir macro not found");
  const body = page![1];

  // Comment lines are stripped first: the header explains why Abort is wrong, so
  // the word appears in prose. Only an instruction-line Abort is a regression.
  // [Issue #2546 ④] One Abort IS allowed now: the top-of-page skip for a
  // ${isUpdated} run (same mechanism as skipPageIfUpdated on stock pages).
  // It must be the ONLY Abort and must sit inside a leading ${If} ${isUpdated}
  // guard; the two user-declined guards still cancel with Quit.
  const code = body
    .split(/\r?\n/)
    .filter((l) => !/^\s*;/.test(l))
    .join("\n");
  const aborts = code.match(/^\s*Abort\s*$/gm) ?? [];
  assert.ok(aborts.length <= 1,
    `expected at most one Abort (the ${"${isUpdated}"} page skip), found ${aborts.length}`);
  if (aborts.length === 1) {
    const abortAt = code.search(/^\s*Abort\s*$/m);
    const guardBefore = code.lastIndexOf("${If} ${isUpdated}", abortAt);
    const lenGuardAt = code.indexOf("StrLen $0 $INSTDIR");
    assert.ok(guardBefore >= 0 && abortAt > guardBefore && abortAt < lenGuardAt,
      "the only Abort must be the top-of-page ${isUpdated} skip, before the first guard runs");
  }

  // Each of the two guards needs its own cancel: one MessageBox per guard, one
  // Quit per guard, and the Quit must be the instruction right after the
  // DetailPrint that logs the decline (IDYES jumps past it).
  const declines = code.match(/^\s*Quit\s*$/gm) ?? [];
  assert.equal(declines.length, 2,
    `expected one Quit per guard (length + collision), found ${declines.length}`);
  const msgBoxes = code.match(/MessageBox MB_YESNO/g) ?? [];
  assert.equal(msgBoxes.length, 2,
    `expected one MB_YESNO MessageBox per guard, found ${msgBoxes.length}`);

  // The prompts must not promise behaviour the instruction does not implement:
  // that mismatch is what made the broken version actively misleading.
  for (const phrase of ["返回重选目录", "返回目录页", "returning to the directory page"]) {
    assert.ok(!body.includes(phrase),
      `the guard still says "${phrase}", but Quit cancels the install instead of `
      + "going back — the text would mislead the user again");
  }
  assert.ok((body.match(/将取消本次安装/g) ?? []).length === 2,
    "both MessageBoxes must tell the user that declining cancels this install");
});

test("every guard Quit sets a non-zero error level first", () => {
  // A bare Quit in a custom page CREATOR exits 0. Measured, on this machine,
  // with NSIS 3.0.4.1 from the electron-builder cache and a marker file proving
  // Quit really took effect (the section never ran) rather than the installer
  // having completed: see logs/f11/probe2.nsi and probe3.nsi.
  //   .onInit, bare Quit                     -> 2
  //   page creator, bare Quit                -> 0
  //   page creator, SetErrorLevel 1 + Quit   -> 1
  // Position within the wizard does not change it. So the two guards — which
  // live in customPageAfterChangeDir — told any scripted caller "installed
  // successfully" after installing nothing, the automation-facing twin of F9.
  // The expected code is 1, matching the Cancel button; electron-builder's own
  // quitSuccess macro (common.nsh:78-82) deliberately sets 0 on its SUCCESS
  // path, which is why its `# avoid exit code 2` comment is about .onInit and
  // not a counter-example here.
  const page = /!macro customPageAfterChangeDir([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(page, "customPageAfterChangeDir macro not found");
  const code = page![1]
    .split(/\r?\n/)
    .filter((l) => !/^\s*;/.test(l));

  const quitIndexes = code
    .map((l, i) => (/^\s*Quit\s*$/.test(l) ? i : -1))
    .filter((i) => i >= 0);
  assert.equal(quitIndexes.length, 2,
    `expected one Quit per guard, found ${quitIndexes.length}`);

  for (const at of quitIndexes) {
    // The instruction IMMEDIATELY before each Quit must be a SetErrorLevel with
    // a non-zero value. Checking each token separately would pass on a file that
    // has both somewhere but not together, which is exactly the coupling that
    // matters: NSIS uses the error level set at the moment of Quit.
    const prev = (code[at - 1] ?? "").trim();
    const m = /^SetErrorLevel\s+(.+)$/.exec(prev);
    assert.ok(m,
      `the Quit at instruction ${at} is preceded by ${prev || "(nothing)"}, not a `
      + "SetErrorLevel — a bare Quit exits 0 from a page creator, so a declined "
      + "install reports success to its caller");
    const value = m![1].replace(/^0[xX]/, "");
    assert.ok(!/^0+$/.test(value),
      `SetErrorLevel ${m![1]} before Quit would still report success; the Cancel `
      + "button's code is 1");
  }
});

// ---------------------------------------------------------------------------
// [W30] Install-time AV warm-up contract. The warm-up moves a measured
// one-time Defender image scan (sd-services.exe +5.24s, sd-jw.exe +9.24s on
// the same-machine A/B logs, 2026-11-27) out of first start and into the
// install tail. These assertions pin the coupling the comment block relies
// on; a drifted warm-up that silently stops warming is worse than none —
// it costs install time AND the cold-start gap stays.
test("W30 warm-up probes BOTH frozen exes with the exact payload paths", () => {
  // The payload onedir shapes come from assemble-backend.mjs's PyInstaller
  // --distpath layout (frozen/sd-jw/sd-jw/sd-jw.exe, TWO levels) and
  // jiuwenswarm.mjs frozenJwExeCandidates' payload-deploy rel. If assemble
  // ever moves them, both files change together — this catches the third.
  assert.ok(installerNsh.includes('resources\\envs-template\\frozen\\sd-services\\sd-services\\sd-services.exe'),
    "sd-services.exe probe path drifted from the payload onedir shape");
  assert.ok(installerNsh.includes('resources\\backend\\jw\\frozen\\sd-jw\\sd-jw\\sd-jw.exe'),
    "sd-jw.exe probe path drifted from the payload onedir shape");
});

test("W30 warm-up supports services-only payloads and never judges the exit code", () => {
  const m = /!macro customInstall([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customInstall macro not found");
  const body = m![1];
  const codeOnly = body.split("\n").filter(l => !l.trim().startsWith(";")).join("\n");
  assert.match(codeOnly, /\$\{If\} \$\{FileExists\} "[^"\n]+sd-services\.exe"\s+\$\{GetTime\}/);
  assert.match(codeOnly, /SetOutPath "\$INSTDIR\\resources\\backend"\s+nsExec::ExecToLog [^\n]+sd-services\.exe[^\n]+\s+Pop \$R0\s+SetOutPath "\$INSTDIR"/);
  assert.match(codeOnly, /\$\{If\} \$\{FileExists\} "[^"\n]+sd-jw\.exe"[\s\S]*?warmup sd-jw:[\s\S]*?\$\{EndIf\}/);
  assert.doesNotMatch(codeOnly, /\$\{AndIf\} \$\{FileExists\} "[^"\n]+sd-jw\.exe"/);
  // Usage probes legitimately exit 2; AV blocks/quarantines exit their own
  // ways. The macro must LOG $R0, never branch on it — a judged exit code
  // would turn a moved probe's death into a failed install.
  assert.ok(!/\$\{If\} \$R0/.test(body),
    "customInstall branches on the probe exit code — warm-up must be "
    + "best-effort (log-only), a failed warm-up is not a failed install");
  // Detachment is the W34-② contract: the 14th package's real install showed
  // a 12s frozen tail (two serial nsExec waits, no UI feedback). Every
  // warm-up probe line must go through cmd `start /b` — a probe that waits
  // is the "installer babysits the probe" antipattern back.
  const probeLines = codeOnly.match(/nsExec::ExecToLog[^\n]*/g) ?? [];
  assert.ok(probeLines.length >= 3,
    `expected at least 3 warm-up probe lines (sd-services/sd-jw/main-exe), found ${probeLines.length}`);
  for (const line of probeLines) {
    assert.ok(line.includes("cmd /c start /b"),
      `warm-up probe is not detached: "${line.trim()}" — serial probes caused `
      + "the 12s frozen install tail (W34-②)");
  }
});

test("W30 warm-up logs to install-diagnostics.log through ONE handle", () => {
  // Interleaving guard: NSIS FileOpen "a" on one file from two live handles
  // risks torn lines in the diagnostic log. The macro must open $9 once and
  // close it once, with every warm-up FileWrite going through $9.
  const m = /!macro customInstall([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customInstall macro not moved");
  const body = m![1];
  const opens = (body.match(/FileOpen \$9/g) ?? []).length;
  const closes = (body.match(/FileClose \$9/g) ?? []).length;
  assert.equal(opens, 1, `expected exactly one FileOpen $9, found ${opens}`);
  assert.equal(closes, 1, `expected exactly one FileClose $9, found ${closes}`);
  assert.ok(!/FileOpen \$[0-8]/.test(body),
    "customInstall opens a second log handle — two live handles on one file "
    + "interleave partial lines");
  const warmupWrites = (body.match(/FileWrite \$9 "[^"]*warmup/g) ?? []).length;
  // W34-② backgrounded the probes: the log now records LAUNCHES, not
  // exits — one line per probe (2 frozen + 1 main-exe with its fired-gate
  // skip line) = 4 writes; [W35] probe 4 (api-tree file-cache warmup)
  // adds a 5th; [W39] probe 5 (install-time frozen-verify, L3/L4) adds
  // a 6th.
  assert.equal(warmupWrites, 6,
    `expected 6 warm-up log lines (bg-start ×3 + main-exe start/skip pair + api-files + frozen-verify), found ${warmupWrites}`);
});

// ---------------------------------------------------------------------------
// [W35] api-tree file-cache warmup probe contract.
//
// The 15th package's cold-start bill still carries api spawn→listen ~4.2s:
// the module graph is cheap warm (~0.9s) but its COLD read pays 24-27s of
// file IO + Defender per-file scanning (W35-lab, 2026-11-30). One sequential
// read pass over services\api\dist + node_modules collapses a following
// cold import 29x (24.2s→0.85s on the r15 tree). The installer-side probe
// must follow the established discipline: staged PS1, detached launch,
// innermost redirection, fail-open, GetTime-stamped log line.
test("W35 api-file warmup PS1 is staged and launched detached with a done-marker", () => {
  const m = /!macro customInstall([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customInstall macro not found");
  const body = m![1];
  const codeOnly = body.split("\n").filter(l => !l.trim().startsWith(";")).join("\n");
  // [2026-12-21b] The PS1 is NOT staged to $PLUGINSDIR anymore — it runs
  // from the INSTALLED tree. extraResources ships build/extra →
  // $INSTDIR\resources\, so install_file_warmup.ps1 is a payload file that
  // outlives the installer process. The old $PLUGINSDIR staging was fatal:
  // NSIS deletes $PLUGINSDIR at installer exit, a /S silent install exits
  // 1-2s after the bg-start line, and powershell's ~2s cold start meant the
  // PS1 vanished before -File could open it (E1/E3 field measurements
  // 2026-12-21: warmup never alive in 3s polls, no warmup-done.txt, first
  // launch paid the full 75s hyperbot dark segment). Contract: the launch
  // line points at $INSTDIR\resources\install_file_warmup.ps1 and NO File
  // staging for this PS1 exists in customInstall.
  assert.ok(codeOnly.includes('"$INSTDIR\\resources\\install_file_warmup.ps1"'),
    "the file-warmup launch must point at the INSTALLED ps1 "
    + "($INSTDIR\\resources\\install_file_warmup.ps1 — extraResources payload) "
    + "so the probe outlives the installer; a $PLUGINSDIR copy is deleted at "
    + "installer exit and kills the warmup at spawn on /S installs");
  assert.ok(!codeOnly.includes('File "${BUILD_RESOURCES_DIR}\\extra\\install_file_warmup.ps1"'),
    "no $PLUGINSDIR staging dance for install_file_warmup.ps1 — the ps1 is "
    + "already a payload file; staging a second copy only creates the "
    + "die-at-installer-exit failure the [2026-12-21b] fix removes");
  // The target dir argument is the payload's backend root.
  assert.ok(codeOnly.includes('"$INSTDIR\\resources\\backend"'),
    "the file-warmup probe must receive the payload backend root ($INSTDIR\\resources\\backend)");
  // [2026-12-21] The launch gate must fire for the Hyperbot payload too,
  // not only the JiuwenSwarm one: the 0.4.3 field box paid 75s of first
  // launch waiting on the 770MB hyperbot tree that no probe touched. The
  // gate is OR — either rail's marker file arms the warmup.
  assert.match(codeOnly,
    /\$\{If\} \$\{FileExists\} "[^"\n]+sd-jw\.exe"\s*\$\{OrIf\} \$\{FileExists\} "\$INSTDIR\\resources\\backend\\hyperbot\\bin\\node\.exe"/,
    "the file-warmup launch gate must include the Hyperbot install "
    + "(${OrIf} backend\\hyperbot\\bin\\node.exe), or a services-only "
    + "payload skips the warmup and first launch pays the Defender scan");
  // Detached: innermost-cmd double form (W34R discipline — a bare
  // powershell layer would hold the nsExec pipe's write handle for the
  // whole 48s+ warmup in interactive mode).
  assert.ok(/nsExec::ExecToLog 'cmd \/c start \/b "" cmd \/c "powershell[^\n]*install_file_warmup[^\n]*< nul > nul 2>&1/.test(codeOnly),
    "the file-warmup probe must launch through the innermost-cmd double form "
    + "(powershell inside cmd /c with < nul > nul 2>&1) — a bare powershell "
    + "layer holds the nsExec pipe for the whole warmup duration (W34R)");
});

test("W35 api-file warmup PS1 shape: whole-tree sequential read, fail-open, done-marker", () => {
  const ps1 = read("build/extra/install_file_warmup.ps1");
  assert.ok(ps1.includes("$ErrorActionPreference = \"SilentlyContinue\""),
    "fail-open discipline: every failure path exits quietly, the warmup "
    + "never blocks or fails an install");
  assert.ok(ps1.includes('"services\\api\\dist"'),
    "the warmup must cover services\\api\\dist (the api module graph)");
  assert.ok(ps1.includes('"node_modules"'),
    "the warmup must cover the backend node_modules tree (the import graph's dependency half)");
  assert.ok(ps1.includes('"hyperbot"'),
    "the warmup must cover the backend hyperbot tree (the bundled service's "
    + "worker\\lib python runtime + bin\\node.exe + server — the 0.4.3 field "
    + "box paid 75s of first launch Defender scanning on exactly this rail)");
  // [2026-12-21] Order contract: hyperbot must be the FIRST walked tree.
  // It is the launch-critical rail (the 75s dark segment) and the largest
  // (770MB vs ~280MB); walked last, a user who launches right after the
  // installer completes catches the warmup still on the cheaper trees and
  // pays the hyperbot scan inside the launch anyway.
  // [2026-12-21 F2] Parse the $dirs = @(...) block itself and assert the
  // entry order inside it: whole-file indexOf can match a quoted name in a
  // comment or unrelated string, and it never sees node_modules — a future
  // reorder to (node_modules, hyperbot, services\api\dist) would pass the
  // old two-index check while breaking the contract it claims to lock.
  const dirsBlock = /\$dirs = @\(([\s\S]*?)\)\s*\r?\n/.exec(ps1);
  assert.ok(dirsBlock, "the warmup PS1 must declare its walk list as a $dirs = @(...) array");
  const walkOrder: string[] = [];
  const entryRe = /Join-Path \$targetDir "([^"]+)"/g;
  let em: RegExpExecArray | null;
  while ((em = entryRe.exec(dirsBlock![1])) !== null) walkOrder.push(em[1]);
  // The parse must find all three entries — a silent partial parse (e.g.
  // the block regex stopping at the first inner ")" of a Join-Path line)
  // would deepStrictEqual a truncated list and fail loudly here instead.
  assert.ok(walkOrder.length === 3,
    "the $dirs block parse must yield exactly 3 walk entries; found "
    + walkOrder.length + " [" + walkOrder.join(", ") + "] — the block regex "
    + "is broken, not the walk order");
  assert.deepStrictEqual(walkOrder, ["hyperbot", "services\\api\\dist", "node_modules"],
    "the $dirs walk order must be exactly (hyperbot, services\\api\\dist, "
    + "node_modules) — hyperbot FIRST (launch-critical, largest rail); "
    + "found: [" + walkOrder.join(", ") + "]");
  assert.ok(ps1.includes("[IO.File]::Open("),
    "the warmup must actually READ file contents (open+read to the end) - "
    + "enumerating alone does not populate the OS file cache or trigger the "
    + "Defender scan");
  assert.ok(ps1.includes("warmup-done.txt"),
    "the done-marker (with duration) is what a support session or next "
    + "install reads to know the warmup ran and how long it took");
  // Arg contract: the target dir comes from $args[0] (installer passes
  // $INSTDIR\resources\backend); an absent arg must exit 0, not walk a
  // wrong default.
  assert.ok(ps1.includes("$args[0]"),
    "the target dir must come from the installer's argument, not a guessed default");
});

// ---------------------------------------------------------------------------
// [W34] Install-time Defender prewarm sentinel contract.
//
// The sentinel moves the main exe's 27s Defender image scan (measured on the
// 14th package's real-user first start, inside CreateProcess — before app
// code runs) into the extraction window. Three coupling rules, each of which
// the first implementation broke in the field:
//   1. the PS1 must be STAGED before it is launched (launching from
//      $INSTDIR\resources at .onInit points at a file extraction has not
//      written yet);
//   2. the dir marker must be writable from the directory page — the only
//      NSIS hook that fires there is the NATIVE .onVerifyInstDir callback,
//      not an electron-builder macro (26.15.3 has no onVerifyInstDir
//      expansion point; a !macro of that name is dead code);
//   3. the main-exe probe must not double-scan when the sentinel already
//      fired (fired.txt gate in customInstall).
test("W34 sentinel PS1 is staged to $PLUGINSDIR before launch, never from $INSTDIR", () => {
  // Stage: customInit must `File` the PS1 from BUILD_RESOURCES_DIR into
  // $PLUGINSDIR, then launch it FROM $PLUGINSDIR. The broken first version
  // launched from $INSTDIR\resources — nonexistent at .onInit, so the
  // sentinel never ran.
  const init = /!macro customInit([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(init, "customInit macro not found");
  const body = init![1];
  const codeOnly = body.split("\n").filter(l => !l.trim().startsWith(";")).join("\n");
  const stageIdx = codeOnly.indexOf("File \"${BUILD_RESOURCES_DIR}\\extra\\install_prewarm_sentinel.ps1\"");
  const launchIdx = codeOnly.indexOf("nsExec::ExecToLog 'cmd /c start /b \"\" cmd /c \"powershell");
  assert.ok(stageIdx >= 0,
    "customInit must stage install_prewarm_sentinel.ps1 via File from ${BUILD_RESOURCES_DIR}");
  assert.ok(launchIdx > stageIdx,
    "the sentinel launch must come after the File staging (launching before "
    + "staging points at a file that does not exist yet)");
  assert.ok(codeOnly.includes("-File \"$PLUGINSDIR\\install_prewarm_sentinel.ps1\""),
    "the sentinel must be launched from $PLUGINSDIR — $INSTDIR\\resources is an "
    + "extraction product and does not exist at .onInit");
  assert.match(codeOnly, /install_prewarm_sentinel\.ps1" < nul > nul 2>&1/);
});

test("W34 dir marker comes from the NATIVE .onVerifyInstDir callback", () => {
  // electron-builder 26.15.3 has NO !macro onVerifyInstDir expansion point
  // (verified: templates/nsis/ greps clean). The first version wrote a
  // !macro of that name — dead code, dir.txt never written. The native
  // NSIS callback is the only hook that fires on directory-page changes.
  assert.ok(!/^!macro onVerifyInstDir/m.test(installerNsh),
    "a !macro onVerifyInstDir is dead code — electron-builder 26.15.3 never "
    + "expands it (no expansion point in templates/nsis/); use the native "
    + "NSIS `Function .onVerifyInstDir` callback instead");
  const fn = /Function \.onVerifyInstDir([\s\S]*?)FunctionEnd/.exec(installerNsh);
  assert.ok(fn, "the native .onVerifyInstDir callback is missing");
  const code = fn![1]
    .split(/\r?\n/)
    .filter((l) => !/^\s*;/.test(l))
    .join("\n");
  assert.ok(code.includes("sd-sentinel\\dir.txt"),
    ".onVerifyInstDir must write the dir.txt marker under %TEMP%\\sd-sentinel");
  // The marker carries the BARE $INSTDIR — the APP_FILENAME append decision
  // (StrContains at instFilesPre) runs LATER than this callback, so a
  // replication here would just be a guess the sentinel re-makes anyway;
  // the sentinel PS1 probes BOTH candidate exe paths instead.
  assert.ok(!/\$\{StrContains\}/.test(code),
    ".onVerifyInstDir must NOT re-run the instFilesPre append logic — it runs "
    + "later than this callback; the sentinel resolves both candidates itself");
  assert.ok(/FileWrite \$9 "\$INSTDIR"/.test(code),
    "the marker must carry the bare $INSTDIR for the sentinel's dual-candidate probe");
});

test("W34 customInstall main-exe probe defers to the sentinel's fired marker", () => {
  // The sentinel fires the main-exe probe during extraction; customInstall's
  // tail probe is the fail-open FALLBACK. Without the fired.txt gate the
  // tail would re-scan the same 195MB image — a second 27s Defender scan
  // hidden in the install tail (exactly the W34-② antipattern).
  const m = /!macro customInstall([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customInstall macro not found");
  const body = m![1];
  assert.ok(body.includes('IfFileExists "$TEMP\\sd-sentinel\\fired.txt"'),
    "customInstall must gate the main-exe probe on the sentinel's fired marker");
  assert.ok(/ELECTRON_RUN_AS_NODE=1/.test(body),
    "the main-exe probe must run in ELECTRON_RUN_AS_NODE mode (no app code, "
    + "no single-instance lock, exits on stdin EOF)");
  assert.ok(/< nul/.test(body),
    "the main-exe probe must redirect stdin from NUL so the Node process "
    + "exits immediately after the scan (REPL gets EOF)");
});

test("W34 sentinel PS1 exists in build/extra and carries the probe contract", () => {
  // The PS1 is staged from ${BUILD_RESOURCES_DIR}\extra — if it moves or
  // loses its core moves (dual-candidate poll, exclusive-read readiness,
  // fired marker, detached probe), the sentinel silently no-ops. Static
  // shape assertions, same discipline as the nsh ones.
  const ps1 = read("build/extra/install_prewarm_sentinel.ps1");
  assert.ok(ps1.includes("sd-sentinel"),
    "the sentinel must key on the %TEMP%\\sd-sentinel marker directory");
  assert.ok(ps1.includes('"dir.txt"'),
    "the sentinel must read the .onVerifyInstDir dir marker");
  assert.ok((ps1.match(/Join-Path \$dir/g) ?? []).length >= 2,
    "the sentinel must probe BOTH exe landing spots (bare $INSTDIR and the "
    + "instFilesPre-appended subdirectory) — the dir marker carries the bare "
    + "path and the append decision runs later than the marker write");
  assert.ok(ps1.includes('[IO.File]::Open($candidate, "Open", "Read", "None")'),
    "the exclusive-read probe is what detects the exe is fully written (the "
    + "writer's open handle blocks a Read-sharing-mode-None open)");
  assert.ok(ps1.includes("-gt 100MB"),
    "the size gate keeps a torn/placeholder file from being executed");
  assert.ok(ps1.includes('"fired.txt"'),
    "the fired marker is what lets customInstall skip a re-scan");
  assert.ok(ps1.includes("ELECTRON_RUN_AS_NODE=1"),
    "the probe must run the main exe in Node mode — zero app side effects");
  assert.ok(ps1.includes("< nul"),
    "stdin EOF from NUL makes the Node process self-exit after the scan");
  assert.ok(ps1.includes("$ErrorActionPreference = \"SilentlyContinue\""),
    "fail-open discipline: every failure path exits quietly, the sentinel "
    + "never blocks or fails an install");
});

// ---------------------------------------------------------------------------
// [W34R] Interactive-install tail-freeze fix contract.
//
// The 15th package's field report ("install tail frozen tens of seconds")
// exposed two defects the silent-install acceptance could not see:
//   1. PIPE-HANDLE INHERITANCE: nsExec::ExecToLog reads its output pipe to
//      EOF in interactive mode; a `start /b` grandchild inherits the pipe's
//      WRITE handle, so a "detached" probe held the pipe open for its whole
//      lifetime (X6 experiment: form A held 56s, form B 23s — vs 1.4s with
//      the redirection on the INNERMOST cmd). /S silent installs return
//      fast (no UI message pump), which is why the 15th package's SILENT
//      acceptance read as "zero hang" while the real interactive install
//      froze ~50s at the tail. THE FIX: every probe line redirects
//      stdin/stdout/stderr at the INNERMOST cmd layer, so nothing
//      downstream ever touches the nsExec pipe.
//   2. FIRST-SEEN-WINS SENTINEL LOCK-ON: .onVerifyInstDir fires first with
//      the DEFAULT directory (the 15th package's dir.txt existed at 9:09:55,
//      before the user had even seen the page) and rewrites it when the user
//      picks a real one (9:10:02). The sentinel's old two-phase design read
//      the marker ONCE and locked on — staring at the default path's
//      nonexistent exe for its whole 180s window. THE FIX: the dir wait is
//      folded into the probe loop and re-reads the marker every tick
//      (latest-wins). customInit additionally sweeps stale markers from a
//      PREVIOUS install before launching the sentinel.
test("W34R warm-up probes detach at the INNERMOST cmd (no pipe-handle inheritance)", () => {
  const m = /!macro customInstall([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customInstall macro not found");
  const body = m![1];
  const codeOnly = body.split("\n").filter(l => !l.trim().startsWith(";")).join("\n");
  const probeLines = codeOnly.match(/nsExec::ExecToLog[^\n]*/g) ?? [];
  assert.ok(probeLines.length >= 3,
    `expected at least 3 warm-up probe lines, found ${probeLines.length}`);
  for (const line of probeLines) {
    // The fixed form: outer cmd `start /b` + INNERMOST `cmd /c "... < nul > nul 2>&1"`
    assert.ok(line.includes("cmd /c start /b \"\" cmd /c "),
      `warm-up probe is not double-cmd detached: "${line.trim()}" — a single `
      + "cmd layer leaves the probe inheriting the nsExec pipe (W34R form-A bug)");
    assert.ok(/< nul > nul 2>&1/.test(line),
      `warm-up probe lacks INNERMOST redirection: "${line.trim()}" — without `
      + "< nul > nul 2>&1 on the inner cmd the start /b grandchild inherits the "
      + "nsExec output pipe's write handle and the interactive install's tail "
      + "freezes until the probe dies (15th package: ~50s)");
  }
});

test("W34R each warm-up log line re-stamps GetTime (no stale register reuse)", () => {
  // The 15th package's install-diagnostics.log printed three probe lines all
  // stamped "9:10:53" while the file's mtime said 9:11:43 — one GetTime call
  // served all three writes and the 50s Pop block hid between the stamps.
  // Every warmup FileWrite must be PRECEDED by its own GetTime.
  const m = /!macro customInstall([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customInstall macro not found");
  const body = m![1];
  const codeOnly = body.split("\n").filter(l => !l.trim().startsWith(";")).join("\n");
  const lines = codeOnly.split("\n");
  let stampCount = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/FileWrite \$9 "\[\$3-\$2-\$1 \$5:\$6:\$7\] warmup/.test(lines[i])) {
      // look back for a GetTime between the previous warmup write and this one
      let j = i - 1;
      let found = false;
      while (j >= 0 && !/FileWrite \$9/.test(lines[j])) {
        if (/\$\{GetTime\}/.test(lines[j])) { found = true; break; }
        j--;
      }
      if (!found) {
        assert.fail(`warmup write at line ${i} has no preceding GetTime: "${lines[i].trim()}"`);
      }
      stampCount++;
    }
  }
  assert.ok(stampCount >= 3,
    `expected at least 3 timestamped warmup writes, found ${stampCount}`);
});

test("W34R customInit sweeps stale sentinel markers before launching the sentinel", () => {
  // A previous install's dir.txt/fired.txt survive in %TEMP%\sd-sentinel.
  // A stale dir.txt sentry-locks the sentinel onto the PREVIOUS install's
  // directory before .onVerifyInstDir rewrites it; a stale fired.txt makes
  // customInstall skip the main-exe probe on a fresh install that never
  // got warmed. Both must be deleted before the sentinel launches.
  const init = /!macro customInit([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(init, "customInit macro not found");
  const body = init![1];
  const codeOnly = body.split("\n").filter(l => !l.trim().startsWith(";")).join("\n");
  const dirDel = codeOnly.indexOf('Delete "$TEMP\\sd-sentinel\\dir.txt"');
  const firedDel = codeOnly.indexOf('Delete "$TEMP\\sd-sentinel\\fired.txt"');
  const launch = codeOnly.indexOf("nsExec::ExecToLog 'cmd /c start /b \"\" cmd /c \"powershell");
  assert.ok(dirDel >= 0 && firedDel >= 0,
    "customInit must Delete both stale sd-sentinel markers (dir.txt + fired.txt)");
  assert.ok(launch > dirDel && launch > firedDel,
    "the stale-marker sweep must precede the sentinel launch — markers left "
    + "behind sentry-lock the sentinel or falsely suppress the tail probe");
});

test("W34R sentinel re-reads the dir marker every tick (latest-wins, no lock-on)", () => {
  // The sentinel's dir wait is folded INTO the probe loop: every 500ms tick
  // re-reads dir.txt, so a user who changes the directory AFTER the page's
  // first paint redirects the sentinel to the real target. The old
  // two-phase design locked onto the first non-empty content (the DEFAULT
  // path — .onVerifyInstDir fires on first paint) and stared at a
  // nonexistent exe for the whole window.
  const ps1 = read("build/extra/install_prewarm_sentinel.ps1");
  const probeLoop = /while \(\[DateTime\]::UtcNow -lt \$deadline\) \{([\s\S]*?)\n\}/.exec(ps1);
  assert.ok(probeLoop,
    "the sentinel's single probe loop was not found — the dir wait and the exe "
    + "probe must be ONE loop (latest-wins)");
  const loopBody = probeLoop![1];
  assert.ok(/Get-Content -LiteralPath \$dirMarker -Raw/.test(loopBody),
    "the probe loop must re-read dir.txt on every tick — a one-shot read "
    + "locks onto the directory page's FIRST value (the default path) and "
    + "the sentinel dies staring at a nonexistent exe (15th package fired.txt "
    + "mystery)");
  assert.ok(/Join-Path \$dir/g.test(loopBody) && (loopBody.match(/Join-Path \$dir/g) ?? []).length >= 2,
    "the in-loop probe must still cover BOTH exe landing spots");
  assert.ok(ps1.includes("AddSeconds(240)"),
    "the fused loop's window is 240s (was 60s dir wait + 180s probe, but "
    + "in-sequence they double-counted the navigation delay)");
  // Single loop, not two: the old shape had two while-loops.
  const whileCount = (ps1.match(/while \(\[DateTime\]::UtcNow/g) ?? []).length;
  assert.equal(whileCount, 1,
    `expected exactly ONE while loop (the fused latest-wins loop), found ${whileCount}`);
});

// ---------------------------------------------------------------------------
// [W39-L3/L4] install-time frozen-verify probe (probe 5) contract.
//
// The stamp the shell's first launch trusts must be evidence about the
// INSTALL tree, so the pass runs at install time: the packaged exe in
// ELECTRON_RUN_AS_NODE mode executes frozen-verify-probe.cjs (a plain
// file OUTSIDE the asar — entry-script loading through Electron's asar
// shim is version-fragile) against the just-extracted tree and writes
// <resources>\.frozen-verified. The probe family discipline applies
// unchanged: detached, innermost redirection, fail-open, exit codes
// are diagnostics only. Its inflight marker is the L4 completion gate
// signal (bootstrapPackaged's bounded wait, W39-5).
test("W39 probe 5: install-time frozen-verify launches detached with RUN_AS_NODE against the install tree", () => {
  const m = /!macro customInstall([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customInstall macro not found");
  const body = m![1];
  const codeOnly = body.split("\n").filter(l => !l.trim().startsWith(";")).join("\n");
  // Gated on BOTH the probe bundle and the manifest: a payload without
  // either is not a frozen install (venv rail / partial install) and
  // must not run the probe.
  const probeGate = codeOnly.indexOf("${If} ${FileExists} \"$INSTDIR\\resources\\frozen-verify-probe.cjs\"");
  assert.ok(probeGate >= 0, "probe 5 must be FileExists-gated on frozen-verify-probe.cjs");
  const manifestGate = codeOnly.indexOf("${AndIf} ${FileExists} \"$INSTDIR\\resources\\frozen-manifest.json\"");
  assert.ok(manifestGate > probeGate, "probe 5 must ALSO be gated on frozen-manifest.json (a probe without a manifest verifies nothing)");
  // Locate probe 5's own launch line (NOT the W34 main-exe probe, which also
  // sets ELECTRON_RUN_AS_NODE=1 earlier in the macro).
  const line = codeOnly.split("\n").find(l =>
    l.includes("ELECTRON_RUN_AS_NODE=1") && l.includes("frozen-verify-probe.cjs"));
  assert.ok(line, "probe 5 launch line not found");
  assert.ok(line!.indexOf("ELECTRON_RUN_AS_NODE=1") > 0
    && codeOnly.indexOf(line!) > manifestGate,
    "probe 5 must launch AFTER its gates, in RUN_AS_NODE mode");
  assert.ok(line!.includes("cmd /c start /b"),
    "probe 5 must be detached (cmd start /b) — a serial probe babysits the installer (W34-②)");
  assert.ok(line!.includes("< nul > nul 2>&1"),
    "probe 5 must use the innermost NUL redirection (W34R: an inherited pipe handle re-freezes the install tail)");
  assert.ok(line!.includes("frozen-verify-probe.cjs") && line!.includes("$INSTDIR\\resources"),
    "probe 5 must run the probe bundle against the install resources root");
});

test("W39 probe 5: the probe bundle ships as a PLAIN file next to the asar (electron-builder extraResources)", () => {
  const yml = read("electron-builder.yml");
  // The probe must NOT ride inside the asar: entry-script loading through
  // Electron's asar fs shim in RUN_AS_NODE mode is version-fragile, and a
  // probe that fails to load silently wastes the whole L3 install-window
  // win. extraResources "from: dist/frozen-verify-probe.cjs" lands it at
  // $INSTDIR\resources\frozen-verify-probe.cjs where the installer's
  // FileExists gate and the launch line both point.
  assert.ok(/from:\s*dist\/frozen-verify-probe\.cjs/.test(yml),
    "electron-builder.yml must ship frozen-verify-probe.cjs via extraResources (plain file, not asar)");
  assert.ok(!/"asarUnpack"/.test(yml) || /asarUnpack:\s*\[\s*\]/.test(yml),
    "the probe must not be asarUnpacked — a plain extraResources file is the stable contract");
});

// ---------------------------------------------------------------------------
// [SD-PERF-②] Install wall clock — the real install's own millisecond timing.
//
// Metric ② (silent install duration) could not be collected from a real
// install at all until this: the two marker lines' GetTime stamps are
// second-resolution, and an overwrite install inherits the previous log's
// birthtime (measured: a 65.7s install whose log's birth→mtime read 0.5s).
// The installer now times itself with GetTickCount64, start in customInit and
// end in customInstall.
//
// Every assertion below pins a coupling that a plausible edit breaks SILENTLY
// — the installer still installs, still writes both markers, and the report
// simply reads no duration (or a wrong one) forever.
// ---------------------------------------------------------------------------

/** The customInit/customInstall macro bodies, comments stripped. */
function perfMacroBodies(): { init: string; install: string } {
  const init = /!macro customInit([\s\S]*?)!macroend/.exec(installerNsh);
  const install = /!macro customInstall([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(init, "customInit macro not found");
  assert.ok(install, "customInstall macro not found");
  const strip = (s: string): string =>
    s.split(/\r?\n/).filter((l) => !/^\s*;/.test(l)).join("\n");
  return { init: strip(init![1]), install: strip(install![1]) };
}

test("SD-PERF-②: the start tick is written BEFORE customInit's first read of $0", () => {
  // GetTickCount64's only working output form is `.r0` (measured: `q .r0` and
  // `i .r6` both return an empty string), so the call CLOBBERS $0. customInit
  // reads $0 from ReadRegStr UninstallString to decide the old-install-present
  // flag. Move the tick block below that read and the flag compares a tick
  // value against "" — always "yes", on every install, forever, with no error.
  const { init } = perfMacroBodies();
  const tickAt = init.indexOf("System::Call 'kernel32::GetTickCount64() i .r0'");
  const readAt = init.indexOf('ReadRegStr $0 SHCTX "${UNINSTALL_REGISTRY_KEY}"');
  assert.ok(tickAt >= 0, "customInit does not take a start tick at all");
  assert.ok(readAt >= 0, "customInit's UninstallString read not found");
  assert.ok(tickAt < readAt,
    "the start tick is taken AFTER ReadRegStr $0 — GetTickCount64 writes $0, so "
    + "the old-install-present flag would compare a tick value against \"\" and "
    + "report \"yes\" on every install");
});

test("SD-PERF-②: the start tick calls InitPluginsDir before opening its file", () => {
  // Measured: $PLUGINSDIR is EMPTY until InitPluginsDir runs (before=[] vs
  // after=[C:\...\nszXXXX.tmp]). The tick block sits at the top of customInit,
  // while this file's only other InitPluginsDir is in the later W34 sentinel
  // block — so without its own call the FileOpen writes to the bare path
  // "\sd-install-tick.txt", the tail's read finds nothing, and ② is silently
  // unmeasurable again. The call is idempotent (two calls, same directory).
  const { init } = perfMacroBodies();
  const tickAt = init.indexOf("System::Call 'kernel32::GetTickCount64() i .r0'");
  const openAt = init.indexOf('FileOpen $9 "$PLUGINSDIR\\sd-install-tick.txt" w');
  assert.ok(openAt > tickAt, "the tick file must be opened after the tick is taken");
  const initPluginsAt = init.lastIndexOf("InitPluginsDir", openAt);
  assert.ok(initPluginsAt >= 0 && initPluginsAt < openAt,
    "the tick file is opened before any InitPluginsDir — $PLUGINSDIR is empty "
    + "until that call, so the write lands on the bare path \\sd-install-tick.txt");
});

test("SD-PERF-②: the tick file carries no trailing newline", () => {
  // FileRead is what reads the tick back, and a trailing newline would have to
  // be stripped before IntOp can subtract it. Keeping the file newline-free is
  // what makes the read-back a bare integer.
  const { init } = perfMacroBodies();
  assert.ok(/FileWrite \$9 "\$0"/.test(init),
    'the tick must be written as a bare "$0" — a newline or any other text '
    + "would have to be stripped before IntOp");
});

test("SD-PERF-②: the end tick subtracts the start tick and writes the difference", () => {
  const { install } = perfMacroBodies();
  const readAt = install.indexOf('FileOpen $R2 "$PLUGINSDIR\\sd-install-tick.txt" r');
  assert.ok(readAt >= 0, "customInstall does not read the start tick back");
  // The subtraction must be END - START, in that order: the other order gives a
  // negative duration on every install.
  assert.ok(/IntOp \$R3 \$0 - \$R1/.test(install),
    "the duration must be computed as end($0) - start($R1); the reversed order "
    + "would write a negative duration");
  assert.ok(/install duration: \$R3 ms/.test(install),
    "the duration line must print the computed $R3");
});

test("SD-PERF-②: no duration line is written when the start tick is missing", () => {
  // An absent tick file leaves $R1 empty (measured: FileRead leaves the outVar
  // empty rather than failing). IntOp on an empty operand would print garbage,
  // so the write must sit INSIDE a non-empty guard. A wrong number is worse
  // than no number.
  const { install } = perfMacroBodies();
  const guardAt = install.indexOf("${If} $R1 != \"\"");
  const writeAt = install.indexOf("install duration: $R3 ms");
  assert.ok(guardAt >= 0, "the duration write is not guarded on a non-empty tick");
  assert.ok(guardAt < writeAt,
    "the duration is written before/outside the non-empty guard — a failed "
    + "start-tick write would then print a duration computed from an empty operand");
});

test("SD-PERF-②: the duration line re-stamps GetTime instead of borrowing one", () => {
  // The W34R lesson, applied to this line: the 15th package's log printed three
  // probe lines all stamped 9:10:53 while the file's mtime said 9:11:43, and
  // that 50s gap was misread as proof of a non-blocking tail. The "end" marker
  // a few lines above already stamped $1-$7; reusing those would date this line
  // to the marker's moment rather than its own.
  const { install } = perfMacroBodies();
  const writeAt = install.indexOf("install duration: $R3 ms");
  assert.ok(writeAt >= 0, "the duration line not found");
  const before = install.slice(0, writeAt);
  const guardAt = before.lastIndexOf("${If} $R1 != \"\"");
  const stampAt = before.lastIndexOf("${GetTime}");
  assert.ok(stampAt > guardAt,
    "the duration line borrows a GetTime taken before its own guard — it would "
    + "be dated to the marker's moment, the W34R stale-stamp shape");
});

test("SD-PERF-②: the tick carriers are $R* registers, never $1-$7", () => {
  // ${GetTime} clobbers $1-$7 (this file's own stated convention). The tick
  // file is read into a register BEFORE the duration line's GetTime, and the
  // difference is held across it — both must therefore be $R* registers or the
  // value is destroyed between the read and the write.
  const { install } = perfMacroBodies();
  assert.ok(/FileRead \$R2 \$R1/.test(install),
    "the read-back must land in an $R* register — ${GetTime} clobbers $1-$7");
  assert.ok(/IntOp \$R3 \$0 - \$R1/.test(install),
    "the difference must be held in an $R* register for the same reason");
});

test("SD-PERF-②: the tick read-back does not open a second $9 log handle", () => {
  // customInstall's log discipline (asserted above): exactly one FileOpen $9
  // and one FileClose $9, because two live handles on one file interleave
  // partial lines. The tick read uses its own $R2 handle — a $9 read here would
  // break that contract even though the file is a different one.
  const { install } = perfMacroBodies();
  const opens = (install.match(/FileOpen \$9/g) ?? []).length;
  assert.equal(opens, 1, `expected exactly one FileOpen $9, found ${opens}`);
  assert.ok(!/FileOpen \$9 "\$PLUGINSDIR/.test(install),
    "the tick read-back opened the log handle $9 — the macro's single-handle "
    + "discipline would break");
});

test("W39 probe 5: inflight marker semantics are pinned in the probe source", () => {
  const probeSrc = read("src/frozen-verify-probe.ts");
  // The L4 gate reads this marker: written before the pass starts, removed
  // in the finally block, so "marker present && stamp absent" means "a
  // verify is running RIGHT NOW" and the shell parks briefly instead of
  // double-verifying.
  assert.ok(probeSrc.includes("const inflightPath = `${stampPath}.inflight`;"),
    "the probe must derive the inflight marker from the stamp path");
  assert.ok(/writeFileSync\(inflightPath/.test(probeSrc),
    "the probe must write the inflight marker before the pass starts");
  assert.ok(/rmSync\(inflightPath, \{ force: true \}\)/.test(probeSrc),
    "the probe must remove the inflight marker in its finally block (a leaked marker parks the L4 gate for its bounded wait only — fail-open, but the marker must not leak on success)");
});

// ---------------------------------------------------------------------------
// problems W38: same-root upgrade must not run the old uninstaller first.
// The patch below carries the gate; these tests pin its shape. Style note:
// the app-builder patch is a build INPUT (read as a file, like the nsh), so
// its assertions live here next to the installer.nsh ones they couple to.
// ---------------------------------------------------------------------------

const appBuilderPatch = read("patches/app-builder-lib@26.15.3.patch");

/** The patched installSection.nsh template, reconstructed from the patch's
 * added lines. Contract tests assert against the PATCH (what ships in the
 * repo), not against node_modules (recreated on every install). */
function patchedInstallSection(): string {
  const fileHeader = "diff --git a/templates/nsis/installSection.nsh";
  const start = appBuilderPatch.indexOf(fileHeader);
  assert.ok(start >= 0, "installSection.nsh section missing from the app-builder patch");
  const next = appBuilderPatch.indexOf("\ndiff --git ", start + 1);
  const section = next < 0 ? appBuilderPatch.slice(start) : appBuilderPatch.slice(start, next);
  // '+' lines are the patched content (strip the leading '+' only).
  return section.split("\n").filter(l => l.startsWith("+")).map(l => l.slice(1)).join("\n");
}

/** Where pnpm links the installed package — see the top of this file. */


test("W38 gate reaches the INSTALLED template, not just the patch file", (t) => {
  // F20: the pin in pnpm-workspace.yaml + pnpm-lock.yaml fails a version bump
  // or a stale lockfile, but not the deliberate case — drop the
  // patchedDependencies entry, regenerate the lockfile, and `pnpm install`
  // succeeds with an UNPATCHED app-builder-lib. Every other test in this
  // section still passes, because they reconstruct the template from the
  // patch instead of reading what the build will actually compile. So does
  // nsh-syntax-check.mjs: its stub includes multiUser.nsh and installer.nsh,
  // never installSection.nsh.
  //
  // Reading the installed copy closes that hole. It is skipped, loudly, when
  // node_modules is absent — this file is otherwise static and must keep
  // running on a bare checkout.
  const installed = installedAppBuilderTemplate();
  if (!installed) {
    t.skip("app-builder-lib is not installed; run pnpm install to assert the patch reached it");
    return;
  }
  const template = readFileSync(installed, "utf8");
  assert.match(template, /sdInplaceUpgrade/,
    `the installed app-builder-lib template carries no W38 gate: ${installed}\n`
    + "The patch did not apply — check that application/pnpm-workspace.yaml still "
    + "registers app-builder-lib in patchedDependencies and that the lockfile hash matches it.");
  // Both halves of the W38 promise, read from the copy makensis compiles:
  // the gate that decides, and the skip of the old uninstaller it decides on.
  assert.match(template, /Var \/GLOBAL sdInplaceUpgrade/,
    "the installed template declares no sdInplaceUpgrade variable");
  assert.match(template, /SD_INPLACE_UPGRADE|sdInplaceUpgrade/,
    "the installed template's install section does not consult the gate");
});

test("W38 same-root gate exists: sdInplaceUpgrade is computed from registry InstallLocation", () => {
  // The gate variable is the ONE decision everything else reads. It must be
  // computed from the key electron-builder WRITES (INSTALL_REGISTRY_KEY),
  // not the uninstall key, and must require BOTH a matching
  // InstallLocation and an existing UninstallString (old version present).
  const t = patchedInstallSection();
  const m = [
    'Var /GLOBAL sdInplaceUpgrade',
    'StrCpy $sdInplaceUpgrade "0"',
    'ReadRegStr $R8 SHCTX "${INSTALL_REGISTRY_KEY}" "InstallLocation"',
    'ReadRegStr $R9 SHCTX "${UNINSTALL_REGISTRY_KEY}" "UninstallString"',
    '${If} $R8 == "$INSTDIR"',
    '${AndIf} $R9 != ""',
    'StrCpy $sdInplaceUpgrade "1"',
  ];
  for (const line of m) {
    assert.ok(t.includes(line), `gate line missing from patched template: ${line}`);
  }
  const decl = (t.match(/Var \/GLOBAL sdInplaceUpgrade/g) ?? []).length;
  assert.equal(decl, 1, "sdInplaceUpgrade must be declared exactly once");
});

test("W38 handshake gate: same-root skips uninstallOldVersion, different-root keeps it verbatim", () => {
  // The stock calls must SURVIVE inside the ${Else} branch (different-root /
  // disabled-switch builds keep the old behavior), and the same-root branch
  // must contain the resources pre-clean. Order matters: gate → pre-clean.
  const t = patchedInstallSection();
  const gate = t.indexOf('${If} $sdInplaceUpgrade == "1"');
  const skip = t.indexOf("skipping old-uninstaller handshake");
  const preclean = t.indexOf('RMDir /r "$INSTDIR\\resources"');
  const stockCall = t.indexOf("!insertmacro uninstallOldVersion SHELL_CONTEXT");
  assert.ok(gate >= 0, "the ${If} same-root branch is missing");
  assert.ok(skip > gate, "the skip DetailPrint must be inside the same-root branch");
  assert.ok(preclean > gate && preclean > skip,
    "the resources pre-clean must come after the gate decision");
  assert.ok(stockCall > gate,
    "the stock uninstallOldVersion call must survive (different-root branch) — "
    + "W38 REMOVES the handshake only for same-root upgrades, never wholesale");
  // The pre-clean must be FileExists-gated (idempotent re-runs) and must NOT
  // touch anything outside $INSTDIR\resources.
  assert.ok(/IfFileExists "\$INSTDIR\\resources\\\*\. \*"/.test(t.replace(/\s+/g, " ")) || t.includes('IfFileExists "$INSTDIR\\resources\\*.*"'),
    "the pre-clean must be guarded by IfFileExists (idempotency)");
});

test("W38 logs rotation: install-diagnostics.log survives upgrades with one kept generation", () => {
  // With the ⓪ uninstall-first flow gone, $INSTDIR\logs is no longer wiped
  // on every update — the log would grow unboundedly across versions
  // without bounded rotation (risk 5 of design/D1 §4.3).
  const init = /!macro customInit([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(init, "customInit macro not found");
  const body = init![1];
  const codeOnly = body.split("\n").filter(l => !l.trim().startsWith(";")).join("\n");
  const rotate = codeOnly.indexOf('Delete "$INSTDIR\\logs\\install-diagnostics.log.1"');
  const rename = codeOnly.indexOf('Rename "$INSTDIR\\logs\\install-diagnostics.log" "$INSTDIR\\logs\\install-diagnostics.log.1"');
  const open = codeOnly.indexOf('FileOpen $9 "$INSTDIR\\logs\\install-diagnostics.log" a');
  assert.ok(rotate >= 0 && rename >= 0,
    "customInit must rotate install-diagnostics.log (Delete .1 then Rename to .1)");
  assert.ok(open > rename,
    "the rotation must run BEFORE the FileOpen that writes the start marker");
  // Only ONE generation kept — no .2/.3 chain (bounded, not a tail).
  assert.ok(!body.includes("install-diagnostics.log.2"),
    "rotation keeps exactly one previous generation (.1), not a chain");
});

test("W38 escape hatch: main-exe missing after the extract chain wipes the tree and aborts", () => {
  // Risk 3 of design/D1 §4.3: after pre-clean, a half-written tree would
  // hard-fail frozen-verify on first launch ("reinstall" UX). The hatch
  // turns that into a clean abort: fail marker → wipe → non-zero exit.
  const t = patchedInstallSection();
  const hatch = t.indexOf("${If} $sdInplaceUpgrade == \"1\"\n${AndIfNot} ${FileExists} \"$INSTDIR\\${APP_EXECUTABLE_FILENAME}\"");
  assert.ok(hatch >= 0,
    "the escape-hatch gate (same-root AND main exe missing) is missing");
  assert.ok(t.includes("[W38-FAIL]"),
    "the fail marker line is missing — the diagnostics log must record WHY the tree was wiped");
  assert.ok(/SetErrorLevel 3/.test(t),
    "silent installs (quitAndInstall) must get a non-zero exit code (SetErrorLevel 3)");
  // The hatch runs AFTER the pre-clean gate (both read the same variable —
  // the hatch is meaningless on a flow that never skipped the handshake),
  // and BEFORE the phase-③ bar collapse (the tail that follows a
  // successful extract). Stock anchors (installApplicationFiles /
  // registryAddInstallInfo) are hunk CONTEXT lines, not + lines, so the
  // order is pinned against the W38 blocks themselves.
  const gate = t.indexOf('${If} $sdInplaceUpgrade == "1"');
  const collapse = t.indexOf("# Phase ③: collapse the bar");
  assert.ok(gate >= 0 && hatch > gate,
    "the hatch must come after the same-root gate — a fresh/different-root install never wipes");
  assert.ok(collapse < 0 || hatch < collapse,
    "the hatch must come before the phase-③ tail collapse — a failed install "
    + "aborts before the success tail runs");
});

test("W38 rollback switch: SD_DISABLE_INPLACE_UPGRADE restores the stock handshake", () => {
  // Emergency lever: defining SD_DISABLE_INPLACE_UPGRADE at compile time
  // must short-circuit the gate to 0, which sends BOTH the handshake gate
  // and the marquee back to stock behavior. The switch wraps the gate
  // computation itself, so the pre-clean can never run in a disabled build.
  const t = patchedInstallSection();
  const ifndef = t.indexOf("!ifndef SD_DISABLE_INPLACE_UPGRADE");
  const gate = t.indexOf("ReadRegStr $R8 SHCTX");
  const endif = t.indexOf("!endif", ifndef);
  assert.ok(ifndef >= 0 && gate > ifndef && gate < endif,
    "the gate computation must sit INSIDE !ifndef SD_DISABLE_INPLACE_UPGRADE");
});

test("W38 marquee coupling: same-root upgrades get the fresh-install bar, not the ⓪ marquee", () => {
  // The marquee branch announces the old-uninstaller removal phase; with the
  // handshake skipped the marquee would scroll forever with nothing behind
  // it. The branch must additionally require the gate to be 0.
  const t = patchedInstallSection();
  const marqueeIf = t.indexOf('${If} $9 != ""');
  assert.ok(marqueeIf >= 0, "the marquee ReadRegStr/If pair was not found");
  const andIf = t.indexOf('${AndIf} $sdInplaceUpgrade == "0"', marqueeIf);
  assert.ok(andIf >= 0 && andIf - marqueeIf < 400,
    "the marquee branch must carry ${AndIf} $sdInplaceUpgrade == \"0\" right after its ${If} — "
    + "otherwise a same-root upgrade starts a marquee for a phase that never runs");
});

test("W38 logs structural exemption: pre-clean path never touches $INSTDIR\\logs", () => {
  // $INSTDIR\logs (shell.log + install diagnostics) is the ONLY run-time
  // writable thing inside the install root; the pre-clean deletes
  // $INSTDIR\resources, a SIBLING of logs. The patch must not contain any
  // RMDir/Delete that targets logs (guard shape, risk 6 of design/D1 §4.3).
  const t = patchedInstallSection();
  const deleters = [...t.matchAll(/(RMDir|Delete)\b[^\n]*/g)].map(m => m[0]);
  for (const d of deleters) {
    assert.ok(!d.includes("logs"),
      `a delete instruction targets the logs path: ${d} — logs must survive the pre-clean`);
  }
});

test("W38 installer.nsh contract: diagnostics rotation and patch pin live in the same repo state", () => {
  // Cross-file coupling: installer.nsh's rotation only makes sense BECAUSE
  // the patch stops wiping logs; the patch's gate only makes sense BECAUSE
  // installer.nsh's customInit keeps feeding the diagnostics markers. If
  // someone reverts one without the other, this fails.
  assert.ok(installerNsh.includes("install-diagnostics.log.1"),
    "installer.nsh lost the W38 rotation while the patch still ships the inplace gate");
  assert.ok(appBuilderPatch.includes("sdInplaceUpgrade"),
    "the app-builder patch lost the W38 gate while installer.nsh still ships the rotation");
});

// [SD-PERF-② wizard] The two ticks that make ② the owner's stopwatch span:
// 「点下一步」 → 「完成页出现」.
//
// Before these, ② measured .onInit -> install-section tail. That span folds in
// however long the wizard sat on screen and stops before the finish page, so the
// same install read 76.7 s here against the owner's 58.35 s — two numbers for one
// install, which is not a rounding difference but two different questions.
//
// Every assertion below pins a coupling whose failure is SILENT: the installer
// still installs, still writes its markers, and ② simply reports the wrong span
// (or none) forever. Where a placement is load-bearing it was MEASURED with a
// probe installer (出包记录/probe-wizard-ticks.nsi + out-probe/drive-probe.ps1):
//
//   click 1 (install-mode page -> directory page)   no tick
//   click 2 (directory page -> install)             guard-creator, then
//                                                   section-begin 31 ms later
//   finish page                                     finish-pre, finish-show
//   guard-leave                                     NEVER fires
//   /S silent install                               no page callback at all
// ---------------------------------------------------------------------------

/** The directory-page creator's body, comments stripped. */
function dirGuardBody(): string {
  const m = /Function SdCheckInstallDirLength([\s\S]*?)FunctionEnd/.exec(installerNsh);
  assert.ok(m, "SdCheckInstallDirLength function not found in installer.nsh");
  return m![1].split(/\r?\n/).filter((l) => !/^\s*;/.test(l)).join("\n");
}

/** The customFinishPage macro body, comments stripped. */
function finishPageBody(): string {
  const m = /!macro customFinishPage([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customFinishPage macro not found in installer.nsh");
  return m![1].split(/\r?\n/).filter((l) => !/^\s*;/.test(l)).join("\n");
}

/** The finish page's SHOW callback body, comments stripped. */
function finishShownBody(): string {
  const m = /Function SdFinishPageShown([\s\S]*?)FunctionEnd/.exec(installerNsh);
  assert.ok(m, "SdFinishPageShown function not found in installer.nsh");
  return m![1].split(/\r?\n/).filter((l) => !/^\s*;/.test(l)).join("\n");
}

/** The customUnInstall macro body, comments stripped. */
function customUnInstallBody(): string {
  const m = /!macro customUnInstall\r?\n([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customUnInstall macro not found in installer.nsh");
  return m![1].split(/\r?\n/).filter((l) => !/^\s*;/.test(l)).join("\n");
}

/** customInit's own "install start" marker, as it is written: the literal
 * text between the closing bracket of the stamp and the variable. Read out of
 * the FileWrite line, so a reworded marker fails here instead of leaving the
 * orphan behind again. */
function startMarkerNeedle(): string {
  const m = /FileWrite \$9 "\[[^\]]*\] (install start: old-install-present=)\$8\$\\r\$\\n"/.exec(installerNsh);
  assert.ok(m, "customInit's install-start FileWrite line not found in installer.nsh");
  return `] ${m![1]}`;
}

test("D7 uninstall: the start marker's orphan in the bare root is cleaned by the uninstaller, not by the checker", () => {
  // customInit writes "install start" into $INSTDIR\logs BEFORE instFilesPre
  // appends \ScienceDiscovery, so under the assisted installer that one file
  // lands in the BARE root - one level above the dir every later write (and
  // the uninstall) addresses. It stayed behind on every uninstall, and the CI
  // residue check, which judges the bare root, failed on it (P-008).
  const body = customUnInstallBody();
  assert.ok(body.includes('StrCpy $sdBareRoot "$INSTDIR" $sdMarkerOff'),
    "customUnInstall does not derive the bare root — the start marker's orphan is left behind");
  // The deletion is gated on the file being OURS: the path shape alone also
  // fits a silent install pointed at a dir that already ends with the product
  // name, and its parent's logs\ is not this installer's.
  assert.ok(body.includes('FileOpen $sdMarkerHdl "$sdBareRoot\\logs\\install-diagnostics.log" r'),
    "the orphan's content is never read — a same-named file of someone else's would be deleted");
  const needle = startMarkerNeedle();
  assert.ok(body.includes(`StrCpy $sdMarkerNeedle "${needle}"`),
    "the content gate no longer looks for customInit's own start marker");
  const gateAt = body.indexOf("${If} $sdMarkerHit != \"\"");
  const firstDeleteAt = body.indexOf("Delete \"$sdBareRoot\\logs\\install-diagnostics.log.1\"");
  assert.ok(gateAt >= 0 && firstDeleteAt > gateAt,
    "the deletes must sit inside the content gate");
});

test("D7 uninstall: the orphan cleanup addresses literal paths only and never the bare root itself", () => {
  // A wrong deletion here is unrecoverable for the user, so the shape of the
  // cleanup is pinned, not just its presence.
  const body = customUnInstallBody();
  // Strict suffix compare, not StrContains: the append lands at the END, and a
  // user folder that merely CONTAINS the name must not be truncated. StrContains
  // is also illegal here (it Calls a non-un. function in the uninstall section).
  assert.ok(body.includes('${If} $sdMarkerTail == "\\${APP_FILENAME}"'),
    "the bare root is not derived by a strict suffix compare");
  assert.ok(!/\$\{StrContains\}/.test(body),
    "StrContains expands to a Call of a non-un. function — illegal in the uninstall section");
  const minLen = /!define SD_BARE_ROOT_MIN_LEN (\d+)/.exec(installerNsh);
  assert.ok(minLen, "SD_BARE_ROOT_MIN_LEN not defined");
  assert.ok(Number(minLen![1]) >= 3,
    "SD_BARE_ROOT_MIN_LEN below 3 would accept a drive root as the bare root");
  // Exactly two files by literal path, plus a NON-recursive RMDir of logs.
  const deletes = body.match(/Delete "[^"]*"/g) ?? [];
  assert.deepEqual(deletes.filter((d) => d.includes("$sdBareRoot")),
    ["Delete \"$sdBareRoot\\logs\\install-diagnostics.log.1\"", "Delete \"$sdBareRoot\\logs\\install-diagnostics.log\""],
    "the orphan cleanup must delete exactly the two diagnostic log files by literal path");
  assert.ok(body.includes('RMDir "$sdBareRoot\\logs"'),
    "the logs dir is not removed with a non-recursive RMDir");
  assert.ok(!/RMDir \/r "\$sdBareRoot/.test(body),
    "a recursive RMDir on the bare root would delete the user's chosen folder");
  assert.ok(!/Delete "\$sdBareRoot\\"/.test(body),
    "a wildcard delete under the bare root would hit files that are not ours");
  assert.ok(!/(RMDir|Delete) "\$sdBareRoot"/.test(body),
    "the bare root itself must never be removed — it is the user's folder");
});

test("SD-PERF-② wizard: the start tick sits in the directory-page creator, not in customInit/customInstall", () => {
  // The owner's stopwatch starts at the click that leaves the directory page.
  // A tick taken in customInit would fold in the whole wizard wait (the 18.3 s
  // gap between the installer's 76.7 s and the owner's 58.35 s is exactly that
  // wait), and a tick taken in customInstall would start the clock 31 ms AFTER
  // the click — silently shorter than what a person measures.
  const guard = dirGuardBody();
  assert.ok(guard.includes("System::Call 'kernel32::GetTickCount64() i .r0'"),
    "the directory-page creator takes no tick at all — the wizard span has no start");

  const { init, install } = perfMacroBodies();
  assert.ok(!init.includes("sd-install-wizard-tick.txt"),
    "the wizard start tick was moved into customInit — that runs before the wizard, "
    + "so ② would fold the user's page time into the duration again");
  assert.ok(!install.includes("sd-install-wizard-tick.txt"),
    "the wizard start tick was moved into customInstall — the probe measured the "
    + "section starting 31 ms after the click, so the span would be shorter than "
    + "the one a person measures");
});

test("SD-PERF-② wizard: the start tick is taken BEFORE the length guard's StrLen $0", () => {
  // GetTickCount64's only working output form is '.r0', so the call CLOBBERS
  // $0 — the same trap the .onInit tick documents. The length guard counts into
  // $0 ('StrLen $0 $INSTDIR') and compares it against SD_INSTALL_ROOT_MAX.
  // Take the tick after that StrLen and $0 holds a tick value (~215,000,000)
  // instead of a character count, so '$0 > 66' is true on EVERY install and the
  // guard prompts a user who picked a perfectly short directory.
  const guard = dirGuardBody();
  const tickAt = guard.indexOf("System::Call 'kernel32::GetTickCount64() i .r0'");
  const strlenAt = guard.indexOf("StrLen $0 $INSTDIR");
  assert.ok(tickAt >= 0, "the directory-page creator takes no tick at all");
  assert.ok(strlenAt >= 0, "the length guard's StrLen $0 $INSTDIR not found");
  assert.ok(tickAt < strlenAt,
    "the start tick is taken AFTER StrLen $0 — GetTickCount64 writes $0, so the "
    + "length guard would compare a tick value against the 66-char limit and "
    + "prompt on every install");
});

test("SD-PERF-② wizard: the start tick file carries no trailing newline", () => {
  // FileRead reads the file back and IntOp subtracts it directly. A trailing
  // newline would have to be stripped first; keeping the file newline-free is
  // what makes the read-back a bare integer (same rule as sd-install-tick.txt).
  const guard = dirGuardBody();
  assert.ok(/FileWrite \$9 "\$0"/.test(guard),
    'the tick must be written as a bare "$0" — a newline or any other text would '
    + "have to be stripped before IntOp");
});

test("SD-PERF-② wizard: the end tick rides the finish page's SHOW callback, never LEAVE", () => {
  // The probe measured all three finish-page callbacks:
  //   finish-pre   215807171   before the dialog is built
  //   finish-show  215807187   immediately before nsDialogs::Show
  //   finish-leave 215809187   when the user clicks 完成 (2 s later)
  // LEAVE depends on how long the user READS the page, so it is not a duration
  // end at all — it would add arbitrary human time to ②.
  const body = finishPageBody();
  assert.ok(body.includes("!define MUI_PAGE_CUSTOMFUNCTION_SHOW SdFinishPageShown"),
    "the end tick must ride MUI_PAGE_CUSTOMFUNCTION_SHOW — that is the callback "
    + "adjacent to the page actually appearing");
  assert.ok(!/MUI_PAGE_CUSTOMFUNCTION_LEAVE/.test(body),
    "the finish page defines a LEAVE callback — the probe measured it firing 2 s "
    + "after the page appeared, when the user clicks 完成, which would fold "
    + "reading time into ②");
});

test("SD-PERF-② wizard: taking customFinishPage re-creates the run-after-finish branch", () => {
  // assistedInstaller.nsh:47-49 is an if/else: defining customFinishPage means
  // its else branch — StartApp + MUI_FINISHPAGE_RUN — never compiles. Without
  // re-creating it here, the 「运行」 checkbox this installer ships with
  // (electron-builder.yml: runAfterFinish: true) would vanish silently.
  const body = finishPageBody();
  assert.ok(body.includes("!define MUI_FINISHPAGE_RUN"),
    "customFinishPage takes over the finish page but does not re-define "
    + "MUI_FINISHPAGE_RUN — runAfterFinish would be lost");
  assert.ok(body.includes("!define MUI_FINISHPAGE_RUN_FUNCTION"),
    "MUI_FINISHPAGE_RUN is defined without a function to call — the checkbox "
    + "would be inert");
  const startApp = /Function SdStartApp([\s\S]*?)FunctionEnd/.exec(installerNsh);
  assert.ok(startApp, "the re-created StartApp function is missing");
  // The original reads $launchLink and passes --updated on an upgrade
  // (assistedInstaller.nsh:51-58). Dropping either changes what launches.
  assert.ok(startApp![1].includes("$launchLink"),
    "the re-created StartApp does not use $launchLink — it would not launch the "
    + "installed app");
  assert.ok(startApp![1].includes("--updated"),
    "the re-created StartApp dropped the --updated flag an upgrade launch needs");
  assert.ok(startApp![1].includes("\${isUpdated}"),
    "the re-created StartApp no longer tests isUpdated — every launch would look "
    + "like a fresh install to the app");
});

test("SD-PERF-② wizard: the end tick is guarded on a non-empty start tick", () => {
  // A /S install never reaches the directory page, so the start tick file is
  // absent and FileRead leaves the outVar empty (measured). IntOp on an empty
  // operand would print garbage — an absent number is correct, a wrong one is
  // not (the same rule customInstall follows).
  const shown = finishShownBody();
  const guardAt = shown.indexOf('\${If} $R1 != ""');
  const writeAt = shown.indexOf("wizard duration: $R3 ms");
  assert.ok(guardAt >= 0, "the end tick's write is not guarded on a non-empty tick");
  assert.ok(writeAt >= 0, "the wizard duration line not found");
  assert.ok(guardAt < writeAt,
    "the wizard duration is written before/outside the non-empty guard — a missing "
    + "start tick would then print a duration computed from an empty operand");
});

test("SD-PERF-② wizard: the end tick subtracts in END - START order and carries $R* registers", () => {
  const shown = finishShownBody();
  // The other order gives a negative duration on every interactive install.
  assert.ok(/IntOp \$R3 \$0 - \$R1/.test(shown),
    "the duration must be computed as end($0) - start($R1); the reversed order "
    + "would write a negative duration");
  // \${GetTime} clobbers $1-$7 (this file's stated convention), and the read value
  // and the difference both have to survive it.
  assert.ok(/FileRead \$R2 \$R1/.test(shown),
    "the read-back must land in an $R* register — \${GetTime} clobbers $1-$7");
});

test("SD-PERF-② wizard: the duration line re-stamps GetTime instead of borrowing one", () => {
  // The W34R lesson: the 15th package's log printed three probe lines all stamped
  // 9:10:53 while the file's mtime said 9:11:43, and that 50 s gap was misread as
  // proof of a non-blocking tail. A line that borrows another line's stamp is the
  // same class of lie.
  const shown = finishShownBody();
  const writeAt = shown.indexOf("wizard duration: $R3 ms");
  assert.ok(writeAt >= 0, "the wizard duration line not found");
  const before = shown.slice(0, writeAt);
  const guardAt = before.lastIndexOf('\${If} $R1 != ""');
  const stampAt = before.lastIndexOf("\${GetTime}");
  assert.ok(stampAt > guardAt,
    "the wizard duration line borrows a GetTime taken before its own guard — it "
    + "would be dated to another line's moment, the W34R stale-stamp shape");
});

test("SD-PERF-② wizard: the wizard duration line cannot be confused with the .onInit one", () => {
  // The report reads ONE of these as ②. If the two lines ever shared a prefix,
  // windowsInstallDuration()'s regex would match the wrong span and the card
  // would report the .onInit number under the wizard label.
  assert.ok(installerNsh.includes("wizard duration: $R3 ms"),
    "the wizard duration line not found");
  assert.ok(installerNsh.includes("install duration: $R3 ms"),
    "the .onInit duration line not found — both spans must stay distinguishable");
  assert.ok(!/install duration:[^\n]*next-click to finish page/.test(installerNsh),
    "the wizard duration is written with the 'install duration:' prefix — the "
    + "report's regex would match it and attribute the wizard span to the "
    + ".onInit measurement");
});

test("SD-PERF-② wizard: the end tick opens and closes its own log handle in append mode", () => {
  // customInstall's single $9 handle is closed at that macro's tail, long before
  // any page runs, so this is a separate open/close pair on the same file — not a
  // second live handle. APPEND matters because nothing ever truncates this log
  // and a machine that installed several times carries several sections.
  const shown = finishShownBody();
  assert.ok(/FileOpen \$9 "\$INSTDIR\\logs\\install-diagnostics\.log" a/.test(shown),
    "the end tick must open install-diagnostics.log in APPEND mode — the log "
    + "accumulates across installs and nothing truncates it");
  assert.ok(shown.includes("FileClose $9"),
    "the end tick opens a log handle it never closes");
});
// ---------------------------------------------------------------------------
// Issue #2546 ④ — an update is one click: no wizard pages, same scope, same
// directory, the app comes back by itself.
// ---------------------------------------------------------------------------

/** Raw lines of one file's diff section in the app-builder patch (hunk
 * headers excluded): context lines keep their leading space, added lines
 * start with '+' — adjacency can be asserted directly. */
function patchSectionLines(fileHeader: string): string[] {
  const start = appBuilderPatch.indexOf(fileHeader);
  assert.ok(start >= 0, `${fileHeader} missing from the app-builder patch`);
  const next = appBuilderPatch.indexOf("\ndiff --git ", start + 1);
  const section = next < 0 ? appBuilderPatch.slice(start) : appBuilderPatch.slice(start, next);
  return section.split("\n").filter(l => !l.startsWith("@@") && !l.startsWith("diff --git"));
}

test("#2546 ④ patch: assisted pages skipped on ${isUpdated} — install mode and finish", () => {
  const lines = patchSectionLines("diff --git a/templates/nsis/assistedInstaller.nsh");
  // Installer branch only: everything before the first `!else` boundary is the
  // installer page list (the uninstaller's PAGE_INSTALL_MODE stays untouched).
  const elseAt = lines.findIndex(l => /^[ +]!else\s*$/.test(l));
  assert.ok(elseAt > 0, "assistedInstaller.nsh !else boundary not found in the patch");
  const beforeElse = lines.slice(0, elseAt);
  const skipLine = "+    !insertmacro skipPageIfUpdated";
  for (const pageLine of ["     !insertmacro PAGE_INSTALL_MODE", "     !insertmacro MUI_PAGE_FINISH"]) {
    const at = beforeElse.indexOf(pageLine);
    assert.ok(at > 0, `context line for ${pageLine.trim()} missing from the installer branch hunk`);
    assert.equal(beforeElse[at - 1], skipLine,
      `${pageLine.trim()} must be directly preceded by ${skipLine.trim()} — `
      + "otherwise the update still shows that page");
  }
  // The uninstaller branch keeps its install-mode page.
  const afterElse = lines.slice(elseAt);
  const unModeAt = afterElse.findIndex(l => l === "+    !insertmacro PAGE_INSTALL_MODE");
  if (unModeAt >= 0) {
    assert.notEqual(afterElse[unModeAt - 1], skipLine,
      "the uninstaller branch must keep its install-mode prompt");
  }
});

test("#2546 ④ patch: updated assisted install launches the app again (isUpdated + isForceRun)", () => {
  const lines = patchSectionLines("diff --git a/templates/nsis/installSection.nsh");
  // Stock assisted branch (context lines, not added):
  const silentAt = lines.findIndex(l => l.trim() === "${andIf} ${Silent}");
  assert.ok(silentAt > 0, "the stock silent force-run branch must stay");
  assert.equal(lines[silentAt - 1].trim(), "${if} ${isForceRun}");
  // Added arm right after the stock doStartApp:
  const addedArm = lines.findIndex(l => l.trim() === "+  ${elseif} ${isForceRun}");
  assert.ok(addedArm > silentAt, "the assisted branch needs an ${elseif} ${isForceRun} + ${isUpdated} arm");
  assert.equal(lines[addedArm + 1].trim(), "+  ${andIf} ${isUpdated}",
    "the updated arm must be ${elseif} ${isForceRun} ${andIf} ${isUpdated}");
  const armTail = lines.slice(addedArm + 2, addedArm + 12).join("\n");
  assert.ok(armTail.includes("+    !insertmacro doStartApp"),
    "the ${isUpdated} arm must call doStartApp (HideWindow + StartApp with --updated)");
  assert.ok(armTail.includes("${endIf}"),
    "the arm must close the ${endIf} of the stock ${if} chain");
});

test("#2546 ④ installer.nsh: the custom finish page is skipped on ${isUpdated} too", () => {
  // customFinishPage replaces the default MUI_PAGE_FINISH branch wholesale
  // (assistedInstaller.nsh: the !ifmacrodef arm does not compile the patched
  // `skipPageIfUpdated; MUI_PAGE_FINISH` lines). Without its own skip an
  // update still ends on a 完成 page waiting for a click.
  const body = finishPageBody();
  const skipAt = body.indexOf("!insertmacro skipPageIfUpdated");
  const showAt = body.indexOf("!define MUI_PAGE_CUSTOMFUNCTION_SHOW SdFinishPageShown");
  const pageAt = body.indexOf("!insertmacro MUI_PAGE_FINISH");
  assert.ok(skipAt >= 0, "customFinishPage lost the ${isUpdated} skip");
  assert.ok(showAt >= 0 && showAt < pageAt, "MUI_PAGE_CUSTOMFUNCTION_SHOW must sit before MUI_PAGE_FINISH");
  assert.ok(skipAt > showAt && skipAt < pageAt,
    "skipPageIfUpdated must sit immediately before MUI_PAGE_FINISH (after SHOW is defined), "
    + "because MUI_PAGE_FINISH consumes MUI_PAGE_CUSTOMFUNCTION_PRE via MUI_PAGE_FUNCTION_CUSTOM");
});

test("#2546 ④ installer.nsh: directory check page skipped on ${isUpdated}, guards still Quit", () => {
  const page = /!macro customPageAfterChangeDir([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(page, "customPageAfterChangeDir macro not found");
  const body = page![1];
  const code = body.split(/\r?\n/).filter(l => !/^\s*;/.test(l)).join("\n");
  const fn = code.slice(code.indexOf("Function SdCheckInstallDirLength"));
  const skipAt = fn.indexOf("${If} ${isUpdated}");
  const abortAt = fn.search(/^\s*Abort\s*$/m);
  const firstGuardAt = fn.indexOf("StrLen $0 $INSTDIR");
  assert.ok(skipAt >= 0 && abortAt > skipAt && abortAt < firstGuardAt,
    "SdCheckInstallDirLength must Abort at the top on ${isUpdated}, before any guard runs");
  const guard = fn.slice(skipAt, abortAt);
  assert.match(guard, /DetailPrint/, "the skip must leave one DetailPrint line in the diagnostics log");
  // Both declines still Quit with SetErrorLevel 1 (unchanged).
  assert.equal((code.match(/^\s*Quit\s*$/gm) ?? []).length, 2,
    "the two directory guards must still cancel with Quit");
});

test("#2546 ④ customInit: per-machine update elevates in .onInit before pages/sections", () => {
  const m = /!macro customInit([\s\S]*?)!macroend/.exec(installerNsh);
  assert.ok(m, "customInit macro not found");
  const code = m![1].split(/\r?\n/).filter(l => !/^\s*;/.test(l)).join("\n");
  const at = code.indexOf("${If} ${isUpdated}");
  assert.ok(at >= 0, "customInit has no ${isUpdated} elevation block");
  const block = code.slice(at, code.indexOf("!ifndef BUILD_UNINSTALLER", at));
  assert.ok(block.includes('${AndIf} $installMode == "all"'),
    "elevation must be limited to per-machine installs ($installMode == all)");
  assert.ok(block.includes("${AndIfNot} ${UAC_IsAdmin}"),
    "elevation must be skipped when already admin (the UAC inner instance)");
  assert.ok(block.includes("DetailPrint"), "the elevation decision must be logged");
  assert.ok(block.includes("$0 == 1223"),
    "a cancelled UAC prompt must exit quietly with the Cancel code (non-zero)");
  assert.ok(/SetErrorLevel\s+[1-9]/.test(block),
    "every Quit path of the elevation block must set a non-zero error level");
  const calls = (block.match(/!insertmacro UAC_RunElevated/g) ?? []).length;
  assert.equal(calls, 1,
    "the block must expand the stock UAC_RunElevated exactly once (one elevation prompt)");
  // It must come BEFORE the install-root / sentinel logic and use only
  // .onInit-safe macros (no PageEx-era helpers).
  assert.ok(code.indexOf("ReadRegStr $R3 SHCTX") > at,
    "the elevation block must run before the install-root decision");
  // Per-user updates must never enter the elevation branch.
  assert.ok(!/scope change|setInstallModePerAllUsers/.test(block),
    "the elevation block must not change the install scope itself — initMultiUser resolved it from the registry");
});

test("#2546 ④ installed template carries the updated assisted pages", (t) => {
  const installed = installedAppBuilderTemplate();
  if (!installed) {
    t.skip("app-builder-lib is not installed; run pnpm install to assert the patch reached it");
    return;
  }
  const dir = dirname(installed);
  const assisted = readFileSync(join(dir, "assistedInstaller.nsh"), "utf8");
  const section = readFileSync(installed, "utf8");
  // The installed assisted template: 2 stock skips (license, directory) + 2 new
  // (install mode, finish).
  const skipCount = (assisted.match(/!insertmacro skipPageIfUpdated/g) ?? []).length;
  assert.equal(skipCount, 4,
    `expected 4 skipPageIfUpdated calls in the installed assistedInstaller.nsh, found ${skipCount}`);
  assert.match(section, /\$\{elseif\} \$\{isForceRun\}\s*\n\s*\$\{andIf\} \$\{isUpdated\}/,
    "the installed installSection.nsh lacks the updated assisted auto-start arm");
  // An update keeps the registry InstallLocation / /D= root verbatim: stock
  // instFilesPre appends \\<APP_FILENAME> whenever $INSTDIR lacks it, which
  // moved a root like D:\\apps\\sd one level deeper on every update (observed
  // on a real 0.4.3 -> 0.4.4 upgrade: install landed in ...\\sd\\ScienceDiscovery,
  // the registry InstallLocation changed with it, and the same-root W38 gate
  // missed). The append now runs only when NOT ${isUpdated}.
  assert.match(assisted, /\$\{IfNot\} \$\{isUpdated\}\s*\n\s*\$\{StrContains\} \$0 "\$\{APP_FILENAME\}" \$INSTDIR/,
    "instFilesPre must keep $INSTDIR unchanged on ${isUpdated} (no APP_FILENAME append)");
  const instFilesPre = /Function instFilesPre([\s\S]*?)FunctionEnd/.exec(assisted);
  assert.ok(instFilesPre, "instFilesPre function missing from installed assistedInstaller.nsh");
  const preBody = instFilesPre![1];
  const guarded = preBody.slice(preBody.indexOf("${IfNot} ${isUpdated}"));
  assert.ok(guarded.includes('StrCpy $INSTDIR "$INSTDIR\\${APP_FILENAME}"'),
    "the fresh-install append must stay inside the ${IfNot} ${isUpdated} guard");
  assert.ok(preBody.indexOf("${IfNot} ${isUpdated}") < preBody.indexOf("${StrContains}"),
    "the guard must wrap the StrContains + append, not follow it");
});

test("#2546 ④ patch: instFilesPre keeps the update's install directory", () => {
  const lines = patchSectionLines("diff --git a/templates/nsis/assistedInstaller.nsh");
  const added = lines.filter(l => l.startsWith("+")).map(l => l.slice(1));
  const guard = added.findIndex(l => l.trim() === "${IfNot} ${isUpdated}");
  assert.ok(guard >= 0, "the patch must add the ${IfNot} ${isUpdated} guard in instFilesPre");
  const tail = added.slice(guard + 1).join("\n");
  assert.ok(tail.includes('${StrContains} $0 "${APP_FILENAME}" $INSTDIR'),
    "the guard must wrap the stock StrContains check");
  assert.ok(tail.includes("StrCpy $INSTDIR \"$INSTDIR\\${APP_FILENAME}\""),
    "the stock append must be inside the guard");
});

// --- #2546 ④ page-chain compile guard -------------------------------------
// The nsh-syntax-check stub compiles installer.nsh WITHOUT the assisted
// template chain (assistedInstaller.nsh + multiUserUi.nsh PAGE_INSTALL_MODE +
// the stock MUI pages), so it cannot catch a macro left behind in
// MUI_PAGE_CUSTOMFUNCTION_PRE: skipPageIfUpdated sets that define, and only a
// page whose PRE function consumes it via MUI_PAGE_FUNCTION_CUSTOM PRE clears
// it. Measured with makensis 3.0.4.1 on the installed patched templates:
//  - real chain (templates as installed)  → exit 0
//  - negative control (multiUserUi.nsh's PRE consumption removed) → exit 1
//    `!define: "MUI_PAGE_CUSTOMFUNCTION_PRE" already defined!`
// The mock below is the same page order the real assisted build gets: the
// installer-side page list of assistedInstaller.nsh (skip → install mode →
// skip → directory → instfiles → skip → finish), plus the Skip-custom page
// that installer.nsh's customPageAfterChangeDir declares in the real build.
// It is pinned to the macro contract, not to string equality of the templates:
// if upstream or our patch makes the page list non-compilable, this fails here
// in <1 s instead of after a 20-minute electron-builder run.

function findMakensisForTest(): string | undefined {
  if (process.env.MAKENSIS) return existsSync(process.env.MAKENSIS) ? process.env.MAKENSIS : undefined;
  const local = process.env.LOCALAPPDATA ?? process.env.APPDATA ?? "";
  const cache = local ? join(local, "electron-builder", "Cache") : "";
  if (!cache || !existsSync(cache)) return undefined;
  const find = (root: string, prefix: string): string | undefined => {
    for (const name of readdirSync(root).sort()) {
      if (!name.startsWith(prefix)) continue;
      const full = join(root, name);
      const inner = readdirSync(full).filter(n => n.startsWith(prefix)).sort()[0];
      for (const cand of [inner ? join(full, inner, "Bin", "makensis.exe") : "", join(full, "Bin", "makensis.exe"), join(full, "makensis.exe")]) {
        if (cand && existsSync(cand)) return cand;
      }
    }
    return undefined;
  };
  return find(cache, "nsis-3");
}

function findNsisPluginsForTest(): string | undefined {
  const local = process.env.LOCALAPPDATA ?? process.env.APPDATA ?? "";
  const cache = local ? join(local, "electron-builder", "Cache") : "";
  if (!cache || !existsSync(cache)) return undefined;
  for (const name of readdirSync(cache).sort()) {
    if (!name.startsWith("nsis-resources-")) continue;
    const full = join(cache, name);
    const inner = readdirSync(full).filter(n => n.startsWith("nsis-resources-")).sort()[0];
    const candidate = join(inner ? join(full, inner) : full, "plugins", "x86-unicode");
    if (existsSync(join(candidate, "StdUtils.dll"))) return candidate;
  }
  return undefined;
}

function findMui2Dir(): string | undefined {
  const local = process.env.LOCALAPPDATA ?? process.env.APPDATA ?? "";
  const cache = local ? join(local, "electron-builder", "Cache") : "";
  if (!cache || !existsSync(cache)) return undefined;
  for (const name of readdirSync(cache).sort()) {
    if (!name.startsWith("nsis-3")) continue;
    const full = join(cache, name);
    const inner = readdirSync(full).filter(n => n.startsWith("nsis-3")).sort()[0];
    for (const cand of [inner ? join(full, inner, "Contrib", "Modern UI 2") : "", join(full, "Contrib", "Modern UI 2")]) {
      if (cand && existsSync(join(cand, "MUI2.nsh"))) return cand;
    }
  }
  return undefined;
}

test("#2546 ④ page-chain compile: patched templates + installer.nsh page list compiles (and a leftover PRE define fails)", (t) => {
  const installed = installedAppBuilderTemplate();
  const makensis = findMakensisForTest();
  const plugins = findNsisPluginsForTest();
  const mui2 = findMui2Dir();
  if (!installed || !makensis || !plugins || !mui2) {
    t.skip("app-builder-lib templates + NSIS compiler + MUI2 cache are required");
    return;
  }
  const tplDir = dirname(installed);
  const tmp = mkdtempSync(join(tmpdir(), "sd-pagechain-"));
  try {
    // installer.nsh's customInit writes the prewarm sentinel from
    // ${BUILD_RESOURCES_DIR}\extra and installs from $INSTDIR: a private empty
    // resource tree keeps the mock independent of the app's real build/extra.
    const res = join(tmp, "res");
    mkdirSync(join(res, "extra"), { recursive: true });
    for (const f of ["install_prewarm_sentinel.ps1", "install_file_warmup.ps1", "uninstall_helper.ps1"]) {
      writeFileSync(join(res, "extra", f), "; mock for page-chain compile\r\n");
    }
    const mock = [
      "Unicode true",
      `!addincludedir "${mui2}"`,
      `!addincludedir "${tplDir}"`,
      `!addincludedir "${tplDir}\\include"`,
      `!addplugindir /x86-unicode "${plugins}"`,
      `OutFile "${join(tmp, "chain.exe")}"`,
      "RequestExecutionLevel user",
      'Name "chain"',
      'InstallDir "$LOCALAPPDATA\\Programs"',
      '!define APP_GUID "c4c5a1a2-6a4e-5b8f-9c3d-0e1f2a3b4c5d"',
      '!define UNINSTALL_APP_KEY "c4c5a1a2-6a4e-5b8f-9c3d-0e1f2a3b4c5d"',
      '!define APP_FILENAME "ScienceDiscovery"',
      '!define PRODUCT_FILENAME "ScienceDiscovery"',
      '!define PRODUCT_NAME "ScienceDiscovery"',
      '!define APP_PACKAGE_NAME "sd-shell"',
      '!define SHORTCUT_NAME "ScienceDiscovery"',
      '!define MENU_FILENAME "ScienceDiscovery"',
      '!define APP_ID "cn.sciencediscovery.desktop"',
      '!define APP_DESCRIPTION "ScienceDiscovery"',
      '!define COMPANY_NAME "ScienceDiscovery"',
      '!define APP_INSTALLER_STORE_FILE "sd-shell-updater\\pending\\installer.exe"',
      '!define UNINSTALL_DISPLAY_NAME "ScienceDiscovery 0.4.3"',
      '!define INSTALL_SECTION_ID "install"',
      "!define INSTALL_MODE_PER_ALL_USERS_REQUIRED",
      "!define allowToChangeInstallationDirectory",
      `!define BUILD_RESOURCES_DIR "${res}"`,
      '!include "MUI2.nsh"',
      '!include "LogicLib.nsh"',
      '!include "FileFunc.nsh"',
      `!include "${tplDir}\\include\\StdUtils.nsh"`,
      // NsisTarget.computeCommonInstallerScriptHeader → nsisScriptGenerator.flags([...])
      "!macro _isUpdated _a _b _t _f",
      '  ${StdUtils.TestParameter} $R9 "updated"',
      '  StrCmp "$R9" "true" `${_t}` `${_f}`',
      "!macroend",
      '!define isUpdated `"" isUpdated ""`',
      "!macro _isForceRun _a _b _t _f",
      '  ${StdUtils.TestParameter} $R9 "force-run"',
      '  StrCmp "$R9" "true" `${_t}` `${_f}`',
      "!macroend",
      '!define isForceRun `"" isForceRun ""`',
      "!macro _isForAllUsers _a _b _t _f",
      '  StrCmp "" "" `${_t}` `${_f}`',
      "!macroend",
      '!define isForAllUsers `"" isForAllUsers ""`',
      "!macro _isForCurrentUser _a _b _t _f",
      '  StrCmp "" "" `${_t}` `${_f}`',
      "!macroend",
      '!define isForCurrentUser `"" isForCurrentUser ""`',
      `!include "${winDesktopDir}\\build\\installer.nsh"`,
      `!include "${tplDir}\\common.nsh"`,
      `!include "${tplDir}\\include\\UAC.nsh"`,
      `!include "${tplDir}\\multiUser.nsh"`,
      `!include "${tplDir}\\include\\allowOnlyOneInstallerInstance.nsh"`,
      `!include "${tplDir}\\assistedInstaller.nsh"`,
      '!insertmacro MUI_LANGUAGE "SimpChinese"',
      "Function .onInit",
      "  !insertmacro initMultiUser",
      "  !insertmacro customInit",
      "FunctionEnd",
      'Section "install"',
      "  SetOutPath $INSTDIR",
      "  !insertmacro customInstall",
      "SectionEnd",
      "",
    ].join("\n");
    const script = join(tmp, "chain.nsi");
    writeFileSync(script, mock, "utf8");
    const run = () => spawnSync(makensis, ["-INPUTCHARSET", "UTF8", script], {
      cwd: tmp, encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" }, timeout: 60_000,
    });
    const res1 = run();
    const out1 = `${res1.stdout ?? ""}${res1.stderr ?? ""}`;
    assert.equal(res1.status, 0, `real page chain must compile:\n${out1.slice(-3000)}`);
    assert.doesNotMatch(out1, /already defined/i, out1.slice(-2000));
    // Negative control: multiUserUi.nsh's PRE consumption is what keeps
    // skipPageIfUpdated on PAGE_INSTALL_MODE from leaking its define into the
    // later `!define MUI_PAGE_CUSTOMFUNCTION_PRE instFilesPre` in
    // assistedInstaller.nsh. Removing it must fail — otherwise this test is
    // not exercising the hazard it exists for.
    const mu = join(tplDir, "multiUserUi.nsh");
    const muText = readFileSync(mu, "utf8");
    const neg = muText.replace(/^\s*!insertmacro MUI_PAGE_FUNCTION_CUSTOM PRE\s*$/m, "");
    assert.notEqual(neg, muText, "multiUserUi.nsh must consume MUI_PAGE_FUNCTION_CUSTOM PRE");
    // Use a shadow copy of the template dir for the negative control so the
    // installed app-builder-lib stays untouched.
    const negTpl = join(tmp, "tpl_neg");
    mkdirSync(join(negTpl, "include"), { recursive: true });
    for (const f of readdirSync(tplDir)) {
      if (f.endsWith(".nsh") || f.endsWith(".nsi")) {
        writeFileSync(join(negTpl, f), readFileSync(join(tplDir, f)));
      }
    }
    for (const f of readdirSync(join(tplDir, "include"))) {
      writeFileSync(join(negTpl, "include", f), readFileSync(join(tplDir, "include", f)));
    }
    writeFileSync(join(negTpl, "multiUserUi.nsh"), neg, "utf8");
    const negScript = join(tmp, "chain_neg.nsi");
    writeFileSync(negScript, mock
      .replaceAll(tplDir, negTpl)
      .replaceAll(join(tmp, "chain.exe"), join(tmp, "chain_neg.exe")), "utf8");
    const res2 = spawnSync(makensis, ["-INPUTCHARSET", "UTF8", "-DSD_NEG=1", negScript], {
      cwd: tmp, encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" }, timeout: 60_000,
    });
    const out2 = `${res2.stdout ?? ""}${res2.stderr ?? ""}`;
    assert.notEqual(res2.status, 0, `negative control must fail:\n${out2.slice(-2000)}`);
    assert.match(out2, /MUI_PAGE_CUSTOMFUNCTION_PRE"? already defined/i, out2.slice(-2000));
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

// --- #2546 ④ section compile guard -----------------------------------------
// The page-chain test above compiles only the page list (assistedInstaller.nsh
// + multiUserUi.nsh) and a `Section "install"` that just calls customInstall.
// It never expands `installSection.nsh`, where `doStartApp` lives — so it
// missed a real failure: the updated arm added a SECOND `!insertmacro
// doStartApp` alongside stock's silent one, and stock's `!macro StartApp`
// declared `Var /GLOBAL startAppArgs` INSIDE the macro. makensis aborts with
// `Error: variable "startAppArgs" already declared` after ~13 min of 7z
// packing. This guard compiles the real install section (onInit +
// installSection.nsh + setSpaceRequired) with the stock variable header, so a
// macro that cannot be expanded twice fails here in ~1 s.
// Measured on the installed templates with makensis 3.0.4.1:
//  - patched common.nsh (Var at top level)      → exit 0
//  - stock common.nsh (Var inside StartApp)     → exit 1 `already declared`
// The negative control swaps only common.nsh in a shadow template dir.

test("#2546 ④ section compile: installSection.nsh expands doStartApp twice — StartApp's var is declared at top level", (t) => {
  const installed = installedAppBuilderTemplate();
  const makensis = findMakensisForTest();
  const plugins = findNsisPluginsForTest();
  const mui2 = findMui2Dir();
  if (!installed || !makensis || !plugins || !mui2) {
    t.skip("app-builder-lib templates + NSIS compiler + MUI2 cache are required");
    return;
  }
  const tplDir = dirname(installed);
  // Static half: the patched common.nsh declares startAppArgs OUTSIDE StartApp,
  // and installSection.nsh expands doStartApp more than once.
  const commonText = readFileSync(join(tplDir, "common.nsh"), "utf8");
  const varDecl = commonText.indexOf("Var /GLOBAL startAppArgs");
  const macroStart = commonText.indexOf("!macro StartApp");
  assert.ok(varDecl >= 0, "installed common.nsh declares no startAppArgs");
  assert.ok(macroStart >= 0, "installed common.nsh has no StartApp macro");
  assert.ok(varDecl < macroStart,
    "Var /GLOBAL startAppArgs must sit OUTSIDE !macro StartApp: a second doStartApp expansion re-declares it (makensis: variable already declared)");
  // ...and guarded by !ifndef BUILD_UNINSTALLER: the uninstaller build compiles
  // with -WX (NsisTarget.executeMakensis), and a declaration it never references
  // is `warning 6001: … not referenced or never set` → treated as an error.
  const guardStart = commonText.lastIndexOf("!ifndef BUILD_UNINSTALLER", varDecl);
  assert.ok(guardStart >= 0, "common.nsh must guard the startAppArgs declaration with !ifndef BUILD_UNINSTALLER");
  const guardEnd = commonText.indexOf("!endif", varDecl);
  assert.ok(guardEnd > varDecl, "common.nsh: !ifndef BUILD_UNINSTALLER block around startAppArgs is not closed");
  assert.ok(macroStart > guardEnd, "the !ifndef BUILD_UNINSTALLER guard must close before !macro StartApp");
  const sectionText = readFileSync(installed, "utf8");
  const expansions = (sectionText.match(/^\s*!insertmacro doStartApp\s*$/gm) ?? []).length;
  assert.ok(expansions >= 2, `expected ≥2 doStartApp expansions in installSection.nsh, found ${expansions}`);
  // Compile half: same mock as the page-chain test, plus the real .onInit,
  // the real install section body and setInstallSectionSpaceRequired.
  const tmp = mkdtempSync(join(tmpdir(), "sd-sectionchain-"));
  try {
    const res = join(tmp, "res");
    mkdirSync(join(res, "extra"), { recursive: true });
    for (const f of ["install_prewarm_sentinel.ps1", "install_file_warmup.ps1", "uninstall_helper.ps1"]) {
      writeFileSync(join(res, "extra", f), "; mock for section compile\r\n");
    }
    const uninst = join(tmp, "uninst.exe");
    writeFileSync(uninst, "MZ");
    const sevenZ = join(tmp, "payload.7z");
    writeFileSync(sevenZ, "MZ");
    const iu = "install" + "Util.nsh";
    const mock = [
      "Unicode true",
      `!addincludedir "${mui2}"`,
      `!addincludedir "${tplDir}"`,
      `!addincludedir "${tplDir}\\include"`,
      `!addplugindir /x86-unicode "${plugins}"`,
      `OutFile "${join(tmp, "chain.exe")}"`,
      "RequestExecutionLevel user",
      'Name "chain"',
      'InstallDir "$LOCALAPPDATA\\Programs"',
      '!define APP_GUID "c4c5a1a2-6a4e-5b8f-9c3d-0e1f2a3b4c5d"',
      '!define UNINSTALL_APP_KEY "c4c5a1a2-6a4e-5b8f-9c3d-0e1f2a3b4c5d"',
      '!define APP_FILENAME "ScienceDiscovery"',
      '!define PRODUCT_FILENAME "ScienceDiscovery"',
      '!define PRODUCT_NAME "ScienceDiscovery"',
      '!define APP_PACKAGE_NAME "sd-shell"',
      '!define SHORTCUT_NAME "ScienceDiscovery"',
      '!define MENU_FILENAME "ScienceDiscovery"',
      '!define APP_ID "cn.sciencediscovery.desktop"',
      '!define APP_DESCRIPTION "ScienceDiscovery"',
      '!define COMPANY_NAME "ScienceDiscovery"',
      '!define APP_INSTALLER_STORE_FILE "sd-shell-updater\\pending\\installer.exe"',
      '!define UNINSTALL_DISPLAY_NAME "ScienceDiscovery 0.4.3"',
      `!define UNINSTALLER_OUT_FILE "${uninst}"`,
      `!define APP_64 "${sevenZ}"`,
      '!define APP_64_NAME "sd-shell-0.4.3-x64.nsis.7z"',
      '!define APP_64_HASH "00"',
      '!define APP_64_UNPACKED_SIZE "100"',
      '!define VERSION "0.4.3"',
      '!define COMPRESS "auto"',
      '!define COMPRESSION_METHOD "7z"',
      '!define ESTIMATED_SIZE "100"',
      "!define MULTIUSER_INSTALLMODE_ALLOW_ELEVATION",
      "!define INSTALL_MODE_PER_ALL_USERS_REQUIRED",
      "!define allowToChangeInstallationDirectory",
      "!define RUN_AFTER_FINISH",
      `!define BUILD_RESOURCES_DIR "${res}"`,
      '!include "MUI2.nsh"',
      '!include "LogicLib.nsh"',
      '!include "FileFunc.nsh"',
      `!include "${tplDir}\\include\\StdUtils.nsh"`,
      "!macro _isUpdated _a _b _t _f",
      '  ${StdUtils.TestParameter} $R9 "updated"',
      '  StrCmp "$R9" "true" `${_t}` `${_f}`',
      "!macroend",
      '!define isUpdated `"" isUpdated ""`',
      "!macro _isForceRun _a _b _t _f",
      '  ${StdUtils.TestParameter} $R9 "force-run"',
      '  StrCmp "$R9" "true" `${_t}` `${_f}`',
      "!macroend",
      '!define isForceRun `"" isForceRun ""`',
      "!macro _isKeepShortcuts _a _b _t _f",
      '  StrCmp "" "" `${_t}` `${_f}`',
      "!macroend",
      '!define isKeepShortcuts `"" isKeepShortcuts ""`',
      "!macro _isNoDesktopShortcut _a _b _t _f",
      '  StrCmp "" "" `${_t}` `${_f}`',
      "!macroend",
      '!define isNoDesktopShortcut `"" isNoDesktopShortcut ""`',
      "!macro _isDeleteAppData _a _b _t _f",
      '  StrCmp "" "" `${_t}` `${_f}`',
      "!macroend",
      '!define isDeleteAppData `"" isDeleteAppData ""`',
      "!macro _isForAllUsers _a _b _t _f",
      '  StrCmp "" "" `${_t}` `${_f}`',
      "!macroend",
      '!define isForAllUsers `"" isForAllUsers ""`',
      "!macro _isForCurrentUser _a _b _t _f",
      '  StrCmp "" "" `${_t}` `${_f}`',
      "!macroend",
      '!define isForCurrentUser `"" isForCurrentUser ""`',
      // installer.nsi's top-level vars (setLinkVars reads $oldShortcutName…)
      "Var newStartMenuLink",
      "Var oldStartMenuLink",
      "Var newDesktopLink",
      "Var oldDesktopLink",
      "Var oldShortcutName",
      "Var oldMenuDirectory",
      `!include "${winDesktopDir}\\build\\installer.nsh"`,
      `!include "${tplDir}\\common.nsh"`,
      `!include "${tplDir}\\multiUser.nsh"`,
      `!include "${tplDir}\\include\\allowOnlyOneInstallerInstance.nsh"`,
      "Var appExe",
      "Var launchLink",
      `!include "${tplDir}\\assistedInstaller.nsh"`,
      '!insertmacro MUI_LANGUAGE "SimpChinese"',
      "Function .onInit",
      "  !insertmacro initMultiUser",
      "  !insertmacro customInit",
      "FunctionEnd",
      `!include "${tplDir}\\include\\${iu}"`,
      'Section "install" INSTALL_SECTION_ID',
      `  !include "${tplDir}\\installSection.nsh"`,
      "SectionEnd",
      "Function setInstallSectionSpaceRequired",
      "  !insertmacro setSpaceRequired ${INSTALL_SECTION_ID}",
      "FunctionEnd",
      "",
    ].join("\n");
    const run = (script: string, cwd: string, extra: string[] = []) => spawnSync(makensis, [...extra, "-INPUTCHARSET", "UTF8", script], {
      cwd, encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" }, timeout: 60_000,
    });
    const script = join(tmp, "chain.nsi");
    writeFileSync(script, mock, "utf8");
    const res1 = run(script, tmp);
    const out1 = `${res1.stdout ?? ""}${res1.stderr ?? ""}`;
    assert.equal(res1.status, 0, `real install section must compile:\n${out1.slice(-3000)}`);
    assert.doesNotMatch(out1, /already declared/i, out1.slice(-2000));
    // Uninstaller build: electron-builder compiles the intermediate uninstaller
    // with -DBUILD_UNINSTALLER and -WX (NsisTarget.executeMakensis). A top-level
    // Var that this build never references is `warning 6001: … not referenced or
    // never set` → "warning treated as error", which failed the real package
    // after 7z packing. Compile a minimal uninstaller-style script with -WX.
    const uninstScript = join(tmp, "uninst_wx.nsi");
    writeFileSync(uninstScript, [
      "Unicode true",
      `!addincludedir "${tplDir}"`,
      `!addincludedir "${tplDir}\\include"`,
      `OutFile "${join(tmp, "uninst_wx.exe")}"`,
      '!define PRODUCT_NAME "ScienceDiscovery"',
      '!define PRODUCT_FILENAME "ScienceDiscovery"',
      '!define VERSION "0.4.3"',
      '!define APP_64_UNPACKED_SIZE "100"',
      '!include "common.nsh"',
      "",
      'Section "Dummy"',
      "SectionEnd",
      'Section "Uninstall"',
      "  RMDir $INSTDIR",
      "SectionEnd",
      "Function .onInit",
      `  WriteUninstaller "${join(tmp, "uninst_wx_uninst.exe")}"`,
      "FunctionEnd",
      "",
    ].join("\n"), "utf8");
    const resWx = run(uninstScript, tmp, ["-WX", "-DBUILD_UNINSTALLER"]);
    const outWx = `${resWx.stdout ?? ""}${resWx.stderr ?? ""}`;
    assert.equal(resWx.status, 0, `-WX -DBUILD_UNINSTALLER build of common.nsh must compile clean:\n${outWx.slice(-3000)}`);
    assert.doesNotMatch(outWx, /warning 6001|not referenced or never set/i, outWx.slice(-2000));
    // Negative control: put the Var back INSIDE StartApp (stock shape) in a
    // shadow template dir. makensis must reject the second expansion.
    const negTpl = join(tmp, "tpl_neg");
    mkdirSync(join(negTpl, "include"), { recursive: true });
    for (const f of readdirSync(tplDir)) {
      if (f.endsWith(".nsh") || f.endsWith(".nsi")) writeFileSync(join(negTpl, f), readFileSync(join(tplDir, f)));
    }
    for (const f of readdirSync(join(tplDir, "include"))) {
      writeFileSync(join(negTpl, "include", f), readFileSync(join(tplDir, "include", f)));
    }
    const stockCommon = commonText
      .replace(/!ifndef BUILD_UNINSTALLER\r?\n[^\n]*\r?\n(?:[^\n]*\r?\n)*?  Var \/GLOBAL startAppArgs\r?\n!endif\r?\n(?:\r?\n)?/, "")
      .replace(/^(!macro StartApp\r?\n)/m, "$1  Var /GLOBAL startAppArgs\n");
    assert.notEqual(stockCommon, commonText, "could not rebuild the stock common.nsh for the negative control");
    writeFileSync(join(negTpl, "common.nsh"), stockCommon, "utf8");
    const negScript = join(tmp, "chain_neg.nsi");
    writeFileSync(negScript, mock
      .replaceAll(tplDir, negTpl)
      .replaceAll(join(tmp, "chain.exe"), join(tmp, "chain_neg.exe")), "utf8");
    const res2 = run(negScript, tmp);
    const out2 = `${res2.stdout ?? ""}${res2.stderr ?? ""}`;
    assert.notEqual(res2.status, 0, `negative control (Var inside StartApp) must fail:\n${out2.slice(-2000)}`);
    assert.match(out2, /variable "startAppArgs" already declared/i, out2.slice(-2000));
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});


// ---------------------------------------------------------------------------
// Issue #3210 — NSIS FileOpen "a" leaves the file pointer at offset 0, so an
// append-mode log write without FileSeek 0 END overwrites the previous line
// from its start. Every append-only log write in installer.nsh and in the
// app-builder installSection.nsh patch must seek to the end first.
// ---------------------------------------------------------------------------

/** Every `FileOpen $H "... log ..." a` in a script: handle, target and the
 * offset at which the first write to that handle happens after the open. */
function appendLogOpens(script: string): Array<{ handle: string; line: string; after: string; index: number }> {
  const out: Array<{ handle: string; line: string; after: string; index: number }> = [];
  const lines = script.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*FileOpen\s+(\$\w+)\s+"([^"]+)"\s+a\s*$/i.exec(lines[i]);
    if (!m) continue;
    const handle = m[1]!;
    const end = lines.findIndex((l, k) => k > i && new RegExp(`^\\s*FileClose\\s+${handle.replace("$", "\\$")}\\s*$`).test(l));
    const after = lines.slice(i + 1, end < 0 ? undefined : end).join("\n");
    out.push({ handle, line: lines[i]!.trim(), after, index: i + 1 });
  }
  return out;
}

test("#3210 every append-mode log write seeks to END before writing", () => {
  // installer.nsh: all 7 append-mode diagnostics writes (install start, wizard
  // duration, install section end, uninstall tail, and the three lines of
  // %TEMP%\sd-data-delete.log). Without FileSeek 0 END each FileWrite starts
  // at offset 0 and overwrites the previous line — the uninstall log lost its
  // `begin` and `SKIPPED` lines (the SKIPPED line is the ownership guard's only
  // visible refusal reason).
  const nshOpens = appendLogOpens(installerNsh);
  assert.ok(nshOpens.length >= 7,
    `expected at least 7 append-mode log opens in installer.nsh, found ${nshOpens.length}`);
  for (const open of nshOpens) {
    const seek = new RegExp(`^\\s*FileSeek\\s+${open.handle.replace("$", "\\$")}\\s+0\\s+END\\s*$`, "m");
    assert.match(open.after, seek,
      `installer.nsh:${open.index} opens "${open.line}" in append mode without FileSeek ${open.handle} 0 END `
      + "before its FileWrite — NSIS leaves the pointer at offset 0, so the write overwrites the previous line (#3210)");
    const seekIdx = open.after.search(seek);
    const writeIdx = open.after.search(new RegExp(`^\\s*FileWrite\\s+${open.handle.replace("$", "\\$")}\\b`, "m"));
    assert.ok(seekIdx >= 0 && (writeIdx < 0 || seekIdx < writeIdx),
      `installer.nsh:${open.index} seeks after it writes — the first write still collides with the previous line (#3210)`);
  }

  // The app-builder patch adds a W38-FAIL marker write in installSection.nsh
  // with the same FileOpen ... a / FileWrite shape.
  const t = patchedInstallSection();
  const patchOpens = appendLogOpens(t);
  assert.ok(patchOpens.length >= 1,
    "expected at least 1 append-mode log open in the patched installSection.nsh template");
  for (const open of patchOpens) {
    const seek = new RegExp(`^\\s*FileSeek\\s+${open.handle.replace("$", "\\$")}\\s+0\\s+END\\s*$`, "m");
    assert.match(open.after, seek,
      `app-builder patch installSection.nsh opens "${open.line}" in append mode without FileSeek 0 END (#3210)`);
  }
});

test("#3210 the app-builder patch hunk headers match the lines they carry", () => {
  // Adding a line inside a hunk changes its new-line count and every later
  // hunk's new start line; a stale header makes the patch fail to apply, so
  // the "applied" app-builder-lib silently loses the whole W38 block and this
  // fix with it. Headers are counted from the hunk body, not assumed.
  const lines = appBuilderPatch.split("\n");
  let hunks = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(lines[i]!);
    if (!m) continue;
    hunks++;
    let oldCount = 0, newCount = 0;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const l = lines[j]!;
      if (l.startsWith("@@") || l.startsWith("diff --git")) break;
      if (l.startsWith("+")) newCount++;
      else if (l.startsWith("-")) oldCount++;
      else if (l.startsWith("\\")) continue;
      else if (l === "" && j === lines.length - 1) break;
      else { oldCount++; newCount++; }
    }
    const wantOld = m[2] === undefined ? 1 : Number(m[2]);
    const wantNew = m[4] === undefined ? 1 : Number(m[4]);
    assert.equal(oldCount, wantOld,
      `app-builder patch hunk at line ${i + 1} declares ${wantOld} old lines, carries ${oldCount}`);
    assert.equal(newCount, wantNew,
      `app-builder patch hunk at line ${i + 1} declares ${wantNew} new lines, carries ${newCount}`);
  }
  assert.ok(hunks >= 11, `expected the app-builder patch hunks, found ${hunks}`);
});
