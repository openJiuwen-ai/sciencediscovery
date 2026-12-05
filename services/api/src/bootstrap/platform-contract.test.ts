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
// [F6] The call site moved again: the post-ready fire-and-forget hook left a
// window where a restart-time configuration preview read an unloaded catalog
// (run-only options vanished → 409; the agent-runtime integration suite
// failed 8/8). The refresh now runs INSIDE the ready chain as the
// mcp_catalog_reload readyStep — still after every initialize component, so
// the boot IO window stays clean, but before requests are admitted.
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const httpSourcePath = resolve(import.meta.dirname, "../http/index.ts");
const platformSourcePath = resolve(import.meta.dirname, "platform.ts");

test("initial MCP catalog refresh runs in the ready chain, off the health gate and off the boot window", async () => {
  const source = await readFile(httpSourcePath, "utf8");
  // [F6] The reload is a ready-chain step: it completes before requests are
  // admitted (await ready in every route) but after initialize_platform_
  // services' IO window, and reloadIfChanged() keeps the warm path free.
  assert.match(
    source,
    /readyStep\("mcp_catalog_reload", \(\) => mcpCatalog\.reloadIfChanged\(\)/,
    "http/index.ts must run the initial catalog load as the mcp_catalog_reload readyStep in the ready chain — the post-ready fire-and-forget hook left restart previews reading an unloaded catalog (F6)",
  );
  // The health gate does not await ready, so the reload stays off /api/health.
  assert.doesNotMatch(
    source,
    /await mcpCatalog\.refresh\(\)/,
    "http/index.ts must not await mcpCatalog.refresh() directly — route it through the ready chain so failures stay non-fatal",
  );
  // The old W37-② post-ready fire-and-forget shape must not come back: it
  // raced the restart-time preview against an unloaded catalog.
  assert.doesNotMatch(
    source,
    /void mcpCatalog\.refresh\(\)\.catch\(/,
    "http/index.ts must not use the void mcpCatalog.refresh().catch(...) post-ready hook — a request admitted before the catalog loaded answered 409 CONFIGURATION_OPTION_UNAVAILABLE (F6)",
  );
});

test("the MCP refresh trigger lives outside the boot path (W37-2)", async () => {
  const platformSource = await readFile(platformSourcePath, "utf8");
  // The boot path must not regain a refresh trigger: E1 measured the void
  // refresh inside initializePlatformServices still starving the remaining
  // store work (artifact_recovery queued 6.0s behind the three spawns).
  assert.doesNotMatch(
    platformSource,
    /mcpCatalog\.refresh\(\)/,
    "platform.ts must not trigger mcpCatalog.refresh() at all — the initial refresh belongs to http/index.ts's ready chain (mcp_catalog_reload readyStep), outside the boot IO window (W37-2, F6)",
  );
});
