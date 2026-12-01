// [W31-②] Contract test: the initial MCP catalog refresh must stay off the
// /api/health gate. The refresh spawns three sd-services.exe stdio children
// (~1.3s spawn+handshake); awaiting it inside initializePlatformServices
// serialized that cost into every launch's health-200 wait. This locks the
// source shape: fire-and-forget (`void ... .catch(...)`) stays, `await` does
// not come back. Behavioral coverage is impractical here — the surrounding
// function is a full store bootstrap — so the contract is asserted on the
// source, same pattern as application/test/stack.test.ts.
// [W37-②] The call site moved from bootstrap/platform.ts to http/index.ts's
// ready.then hook: E1's three-arm attribution measured the void refresh still
// spawning its three sd-services.exe children INSIDE initialize_platform_
// services' IO window (arm A 10795ms vs arm B 4546ms with the spawn neutered),
// so "not awaited" was not enough — the spawn also had to leave the boot
// window. The contract follows: fire-and-forget in http/index.ts, and neither
// file regains an in-boot trigger.
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const httpSourcePath = resolve(import.meta.dirname, "../http/index.ts");
const platformSourcePath = resolve(import.meta.dirname, "platform.ts");

test("initial MCP catalog refresh stays off the health gate (void, not await)", async () => {
  const source = await readFile(httpSourcePath, "utf8");
  // The fire-and-forget shape: refresh kicks off inside the ready.then hook,
  // failures are handled by the .catch chain, and the boot does not wait.
  assert.match(
    source,
    /void mcpCatalog\.refresh\(\)\.catch\(/,
    "http/index.ts must keep the initial mcpCatalog.refresh() fire-and-forget (void ... .catch) — awaiting it puts a ~1.3s stdio handshake back into every launch's /api/health gate",
  );
  // Regression lock: no direct await of the same call anywhere in the file.
  assert.doesNotMatch(
    source,
    /await mcpCatalog\.refresh\(\)/,
    "http/index.ts must not await mcpCatalog.refresh() directly — route it through the void/.catch background path so failures stay non-fatal",
  );
});

test("the MCP refresh trigger lives in the ready hook, not the boot (W37-2)", async () => {
  const platformSource = await readFile(platformSourcePath, "utf8");
  // The boot path must not regain a refresh trigger: E1 measured the void
  // refresh inside initializePlatformServices still starving the remaining
  // store work (artifact_recovery queued 6.0s behind the three spawns).
  assert.doesNotMatch(
    platformSource,
    /mcpCatalog\.refresh\(\)/,
    "platform.ts must not trigger mcpCatalog.refresh() at all — the initial refresh belongs to http/index.ts's ready.then hook, outside the boot IO window (W37-2)",
  );
});
