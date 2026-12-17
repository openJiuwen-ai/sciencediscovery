// Issue #2546 small issue 2 — the screen-reader half of the stop-failure note.
//
// The card's announce region is a live region that speaks only on TRANSITION.
// A stop-failure card keeps its normal title ("更新已下载，可以安装" — the
// download did finish) and carries the explanation on the note line, so
// announcing only the title would speak the same sentence as before the click
// and the user who cannot see the card would never hear that nothing
// installed. The overlay therefore appends the note to the announcement when
// the card is not a failed download (whose title already is the news, with the
// note as the follow-up sentence).
//
// Static contract over preload.ts, like update-card-position.test.ts: the
// overlay is a string-built shadow DOM that only runs inside Electron, and the
// failure this guards against is drift — someone simplifying paintCard back to
// `const announcement = model.title` would pass every pure model test.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const preload = readFileSync(join(appDir, "src", "preload.ts"), "utf8");

test("card announce: a non-failed note is spoken with the title", () => {
  const paint = /function paintCard[\s\S]*?\n\}/u.exec(preload)?.[0] ?? "";
  assert.ok(paint.length > 0, "paintCard was not found in preload.ts");
  assert.match(paint, /!model\.failed\s*&&\s*model\.note\s*\?\s*`\$\{base\}\s*\$\{model\.note\}`\s*:\s*base/u,
    "paintCard must append the note to the announcement for a non-failed card with a note");
  // The busy percentage-tail stripping stays: a download tick must not
  // re-announce the same phase.
  assert.match(paint, /model\.title\.replace\(\/\\s\*\\d\+%\$\/,\s*""\)\.trim\(\)/u,
    "the busy-percentage stripping in the announcement must stay");
});

test("card announce: the note line still renders the model's note verbatim", () => {
  const paint = /function paintCard[\s\S]*?\n\}/u.exec(preload)?.[0] ?? "";
  assert.match(paint, /refs\.note\.querySelector\("\.text"\)!\.textContent\s*=\s*model\.note\s*\?\?\s*"";/u,
    "the note text is painted from model.note");
  assert.match(paint, /refs\.note\.hidden\s*=\s*!model\.note;/u,
    "an empty note hides the note line");
});
