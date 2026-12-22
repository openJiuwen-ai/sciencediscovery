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
// window. The contract follows: the refresh lives in the ready.then hook
// (catalogBootRefresh), and neither file regains an in-boot trigger.
// [CFG-T31 follow-up] Inside that hook the refresh is awaited (not void):
// the configuration recovery tick waits for catalogBootRefresh before its
// first settle, because isCurrent digests the catalog snapshot and an
// empty pre-refresh catalog permanently suppressed crash recovery. The
// health gate's settleWithin(ready) chain is still refresh-free, so the
// health semantics this file originally locked are unchanged.
import { createTest } from "../../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "os:macos", "os:windows", "arch:amd64", "arch:arm64"] });
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const httpSourcePath = resolve(import.meta.dirname, "../http/index.ts");
const platformSourcePath = resolve(import.meta.dirname, "platform.ts");

test("initial MCP catalog refresh stays off the health gate (ready.then, never the ready chain)", async () => {
  const source = await readFile(httpSourcePath, "utf8");
  // The contract is semantic: the refresh must never block /api/health. The
  // health route gates on `ready` (the 9-step chain); the refresh lives in a
  // separate ready.then hook (catalogBootRefresh) outside that chain, so it
  // cannot extend the health-200 wait. [W37-② regression, CFG-T31] The hook
  // now awaits its refresh instead of firing-and-forgetting: the
  // configuration recovery tick awaits catalogBootRefresh before starting,
  // so crash recovery cannot race the first refresh and misread an empty
  // catalog as a changed connectorCatalog baseline. Awaiting inside the
  // off-chain hook keeps the same health semantics (settleWithin(ready)) and
  // the same non-fatal failure handling (.catch resolves to a warn).
  assert.match(
    source,
    /const catalogBootRefresh = ready\.then\(async \(\) => \{/,
    "http/index.ts must route the initial mcpCatalog.refresh() through the catalogBootRefresh ready.then hook (outside the ready chain the health gate waits on)",
  );
  assert.match(
    source,
    /await mcpCatalog\.refresh\(\)\.catch\(/,
    "http/index.ts must await mcpCatalog.refresh() inside the catalogBootRefresh hook with a .catch handler — the recovery tick ordering (CFG-T31) needs the awaited completion, and failures must stay non-fatal",
  );
  // Regression lock: the ready chain itself must never await the refresh.
  assert.doesNotMatch(
    source,
    /readyStep\([^)]*,\s*\(\) => mcpCatalog\.refresh\(\)\)/,
    "the ready chain must not gain a refresh step — the refresh belongs to the ready.then hook, outside the health gate's settleWithin(ready) budget",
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


test("watch target resolvers are registered only after the session store is loaded", async () => {
  const source = await readFile(platformSourcePath, "utf8");
  const initStart = source.indexOf("export async function initializePlatformServices");
  assert.ok(initStart > 0);
  const init = source.slice(initStart);
  const loadAt = init.indexOf("initializeComponent(\"session_store\", () => store.load())");
  const resolverAt = init.indexOf("registerWatchTargetResolvers(");
  assert.ok(loadAt > 0, "initializePlatformServices must load the session store");
  assert.ok(resolverAt > loadAt, "watch resolvers must be registered after store.load() creates the watch store");
  const createStart = source.indexOf("export function createPlatformServices");
  const typeStart = source.indexOf("export type PlatformServices");
  assert.ok(createStart > 0 && typeStart > createStart);
  const create = source.slice(createStart, typeStart);
  assert.doesNotMatch(create, /store\.watches\.setTargetResolver/, "createPlatformServices runs before store.load() and must not touch the watch store");
});
