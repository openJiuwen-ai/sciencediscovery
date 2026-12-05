/** The global select rule must stay a default, not an override (#1913 review).
 *
 * A stylesheet cannot be asserted in a unit test, but the two properties that
 * decide the cascade can: `:where()` keeps the specificity at zero, and the
 * absence of `!important` is what lets a component-level `height`/`padding`
 * win. This case exists so the next person to "fix" the appearance cannot
 * quietly restore either without a red test. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const raw = readFileSync(
  fileURLToPath(new URL("../src/styles/select-consistency.css", import.meta.url)),
  "utf8",
);
/** Comments mention `!important` when explaining why it is gone, so the rules
 *  are read without them. */
const sheet = raw.replace(/\/\*[\s\S]*?\*\//g, "");

test("the global select rule is a zero-specificity default, not an override", () => {
  assert.equal(
    /!important/.test(sheet),
    false,
    "an !important in this sheet overrides every component-level select in the app",
  );
  assert.match(
    sheet,
    /:where\(select:not\(\[multiple\]\)\)\s*\{/,
    "the selector must stay inside :where() so a component can still set its own size",
  );
  assert.equal(
    /appearance:\s*base-select/.test(sheet),
    false,
    "forcing appearance: base-select replaces a component's own appearance by load order",
  );
});
