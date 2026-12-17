// Static regression guard over build-mac.sh's update-feed gate (5f) and the
// stale same-version cleanup, for BOTH packaging modes (ad-hoc and signed).
//
// Why this lives here: the zip target emits `latest-mac.yml` +
// `<zip>.blockmap` and the updater consumes them; 5f gates that those update
// assets exist, describe THIS build's version and name this build's zip.
// Before this change 5f sat inside the `SD_MAC_SIGN=1` notarization block
// (5e) and the stale-artifact wipe sat only in the signed branch, so an
// ad-hoc build could report green while `latest-mac.yml` was missing or a
// previous run's same-version yml/zip was still in release/. Electron-updater
// would then fetch a stale or absent feed.
//
// The assertions read build-mac.sh as text (comment lines stripped) and run
// on Linux/macOS without signing material, inside build-mac.sh step 1 before
// step 5 spends minutes in electron-builder. Precedent:
// mac-keychain-lock.test.ts, mac-sign-ignore.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = dirname(fileURLToPath(import.meta.url)) + "/..";
const BUILD_MAC = "scripts/build-mac.sh";
const source = readFileSync(join(appDir, BUILD_MAC), "utf8");
const lines = source.replace(/\r\n?/g, "\n").split("\n");

/** Lines with comment-only rows removed, keeping original indices. Rows
 * inside shell single-quoted blocks (the inline `node -e '...'` manifest
 * check has JS `if (...) {` rows) are skipped too, so a JS brace is never
 * read as a shell `if`/`fi`. */
const inQuote = (() => {
  // Rows inside a multi-line shell single-quoted block (the inline
  // `node -e '...'` JS check carries `if (...) {` rows) are not shell code.
  // A block opens on a line containing `node -e '` and closes on the first
  // line whose trimmed text starts with a single quote.
  const out: boolean[] = [];
  let open = false;
  for (const line of lines) {
    const t = line.trim();
    if (!open) {
      out.push(false);
      if (t.startsWith("#")) continue;
      if (/(^|[\s;|&])node\s+-e\s+'/.test(t) && (t.match(/'/g) ?? []).length % 2 === 1) open = true;
    } else {
      out.push(true);
      if (t.startsWith("'")) open = false;
    }
  }
  return out;
})();

function code(i: number): boolean {
  if (inQuote[i]) return false;
  const t = lines[i].trim();
  return t.length > 0 && !t.startsWith("#");
}

interface IfBlock {
  start: number;
  end: number;
  elseStart: number;
  thenRange: { from: number; to: number };
  elseRange: { from: number; to: number };
}

/** Find the first `if ...; then` at/after `from` matching `test` and return
 * its full span plus both branch bodies. Counts nested if/fi so a later `fi`
 * of an inner block is never taken as the closer. */
function ifBlock(from: number, test: (t: string) => boolean, what: string): IfBlock {
  let start = -1;
  for (let i = from; i < lines.length; i++) {
    if (code(i) && test(lines[i].trim())) {
      start = i;
      break;
    }
  }
  assert.notEqual(start, -1, `${what} not found in ${BUILD_MAC}`);
  let depth = 0;
  let elseStart = -1;
  for (let i = start; i < lines.length; i++) {
    if (!code(i)) continue;
    const t = lines[i].trim();
    if (/^if\b/.test(t)) depth++;
    else if (/^fi\b/.test(t)) {
      depth--;
      if (depth === 0) {
        return {
          start,
          end: i,
          elseStart,
          thenRange: { from: start + 1, to: elseStart === -1 ? i : elseStart },
          elseRange: elseStart === -1 ? { from: i, to: i } : { from: elseStart + 1, to: i },
        };
      }
    } else if (t === "else" && depth === 1 && elseStart === -1) {
      elseStart = i;
    }
  }
  assert.fail(`${what} has no matching fi in ${BUILD_MAC}`);
}

/** Join backslash-continued lines and return trimmed logical statements. */
function logical(range: { from: number; to: number }): string[] {
  const out: string[] = [];
  let carry = "";
  for (let i = range.from; i < range.to; i++) {
    if (!code(i)) continue;
    const line = lines[i];
    const t = line.trim();
    const continues = t.endsWith("\\");
    carry += (carry ? " " : "") + (continues ? t.slice(0, -1).trim() : t);
    if (!continues) {
      out.push(carry.replace(/\s+/g, " ").trim());
      carry = "";
    }
  }
  if (carry) out.push(carry.replace(/\s+/g, " ").trim());
  return out;
}

function cleanupStatements(range: { from: number; to: number }): string[] {
  return logical(range)
    .filter((s) => /^rm -(f|rf) /.test(s) && /release\//.test(s))
    .sort();
}

const step5 = lines.findIndex((l) => /^# --- 5\. electron-builder packaging/.test(l));
assert.notEqual(step5, -1, `step 5 banner not found in ${BUILD_MAC}`);

const skipEb = ifBlock(
  step5,
  (t) => /^if \[ "\$\{SKIP_EB:-0\}" = "1" \]; then$/.test(t),
  "the SKIP_EB switch",
);
const signBlock = ifBlock(
  skipEb.start,
  (t) => /^if \[ "\$\{SD_MAC_SIGN:-0\}" = "1" \]; then$/.test(t),
  "the SD_MAC_SIGN switch",
);
const feedGate = lines.findIndex((l) => /^\s*# --- 5f\. release asset manifest/.test(l));
assert.notEqual(feedGate, -1, `step 5f (release asset manifest) is gone from ${BUILD_MAC}`);

/** Every `if [ "${SD_MAC_SIGN:-0}" = "1" ]; then` block inside step 5. */
function signGatedSpans(from: number, to: number): IfBlock[] {
  const out: IfBlock[] = [];
  let at = from;
  while (at < to) {
    const next = lines.findIndex(
      (l, i) => i >= at && i < to && code(i) && /^if \[ "\$\{SD_MAC_SIGN:-0\}" = "1" \]; then$/.test(l.trim()),
    );
    if (next === -1) break;
    const b = ifBlock(next, (t) => /^if \[ "\$\{SD_MAC_SIGN:-0\}" = "1" \]; then$/.test(t), "a SD_MAC_SIGN switch");
    out.push(b);
    at = b.end + 1;
  }
  return out;
}

test("5f: the update-feed gate runs outside every signed-only block", () => {
  assert.ok(
    feedGate < skipEb.end,
    "5f must stay inside step 5's packaging else-branch (SKIP_EB=1 skips packaging, and there are no assets to gate)",
  );
  const signedBlocks = signGatedSpans(skipEb.start, skipEb.end);
  const before = signedBlocks.filter((b) => b.start < feedGate);
  assert.ok(
    before.length > 0,
    "step 5 must still contain the signed-only blocks (5e notarization / Gatekeeper)",
  );
  assert.ok(
    before.every((b) => b.end < feedGate),
    `5f (line ${feedGate + 1}) is enclosed by an SD_MAC_SIGN-only block — an ad-hoc build must gate latest-mac.yml/zip/blockmap too`,
  );
  // The hint printed by 5f itself still picks signed vs ad-hoc wording.
  assert.ok(
    signedBlocks.some((b) => b.start > feedGate && b.end < skipEb.end),
    "5f must keep its own SD_MAC_SIGN hint branch (signed publish command vs ad-hoc note)",
  );
  const text = lines.slice(feedGate, skipEb.end).join("\n");
  for (const needle of [
    '[ -f "$LATEST_YML" ]',
    'BLOCKMAP="${ZIP}.blockmap"',
    'YML_VERSION="$(sed -n',
    '[ "$YML_VERSION" = "$APP_VERSION" ]',
    'grep -q "url: $(basename "$ZIP")" "$LATEST_YML"',
    'UNINSTALLER="$SHELL_ROOT/scripts/uninstall-mac.command"',
  ]) {
    assert.ok(text.includes(needle), `5f must keep gating \`${needle}\` for both modes`);
  }
});

test("5f: ad-hoc builds wipe same-version stale artifacts exactly like signed builds", () => {
  assert.ok(signBlock.elseStart !== -1, "the SD_MAC_SIGN switch must keep an ad-hoc else branch");
  const signed = cleanupStatements(signBlock.thenRange);
  const adhoc = cleanupStatements(signBlock.elseRange);
  assert.ok(
    signed.some((s) => s.includes("latest-mac.yml")) &&
      signed.some((s) => s.includes("release/mac-arm64")),
    "the signed branch must still wipe latest-mac.yml and release/mac-arm64 (F14)",
  );
  assert.deepEqual(
    adhoc,
    signed,
    "the ad-hoc branch must wipe the same same-version stale artifacts as the signed branch — a leftover yml/zip from an earlier run otherwise satisfies the version-pinned discovery and 5f",
  );
  const adhocText = lines.slice(signBlock.elseRange.from, signBlock.elseRange.to).join("\n");
  assert.ok(
    adhocText.includes("--config.mac.identity=-"),
    "the ad-hoc branch must still pin mac.identity to - (W12)",
  );
  const ebLine = lines.findIndex((l) => /npx electron-builder "\$\{EB_ARGS\[@\]\}"/.test(l));
  assert.ok(ebLine > signBlock.end, "electron-builder must still run after the mode switch");
  const cleanupAt = lines.findIndex(
    (l, i) => i > signBlock.elseStart && i < signBlock.end && /rm -f .*APP_VERSION_EARLY/.test(l),
  );
  assert.ok(
    cleanupAt > signBlock.elseStart && cleanupAt < ebLine,
    "the ad-hoc stale-artifact wipe must run before electron-builder packages",
  );
});

test("5f: build-mac.sh parses under bash", () => {
  const res = spawnSync("bash", ["-n", join(appDir, BUILD_MAC)], { encoding: "utf8" });
  assert.equal(res.error, undefined, "bash must be runnable to check build-mac.sh syntax");
  assert.equal(res.status, 0, `bash -n ${BUILD_MAC} failed:\n${res.stderr}`);
});
