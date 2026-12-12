// [W39-L2] Contract: the peer-stagger gate must defer the heavy cold-start
// peers until the control API has bound its port, and must fail open.
//
// r21 field account (2026-12-01): on a fresh first launch the jw app
// cold-start (frozen Python + Defender first-scan), memory-graph and evolve
// cold-starts all competed with the api's own boot window — the api's
// entry0→listen stretched to 5.64s where an idle machine does it in 0.26s
// (W36: pure sibling competition; api code is sub-second). W39-L2 defers:
//   - memory-graph spawn → behind waitApiBoundGate()
//   - evolve spawn → behind waitApiBoundGate()
//   - jw app spawn → behind jwStart(cfg, { waitBeforeAppSpawn: waitApiBoundGate })
// The jw PRE-phase (init + applyConfig + ports + verifyPatches) still runs
// immediately: the adapter's deferred start polls the instance .env for the
// port group that init writes.
//
// These assertions lock the FORM (W35 lesson) on the two shipped scripts
// (backend payload copies them verbatim). A regression that un-defers any
// peer, drops the fail-open escape, or moves the gate BEFORE the api spawn
// (deadlock: the gate waits for a port the api child never got) must turn
// this red even if every behavioral test still passes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const stackSrc = readFileSync(join(repoRoot, "scripts", "start-stack.mjs"), "utf8");
const jwSrc = readFileSync(join(repoRoot, "scripts", "jiuwenswarm.mjs"), "utf8");

test("[W39-L2] the api-bind gate exists and is bounded + fail-open", () => {
  assert.match(stackSrc, /function waitApiBoundGate\(\)/, "start-stack.mjs must define waitApiBoundGate()");
  assert.match(
    stackSrc,
    /const deadline = gateStart \+ 60_000/,
    "the gate must be bounded (60s) — an unbounded gate turns a dead api into a hang",
  );
  assert.match(
    stackSrc,
    /peer-stagger-gate-failopen/,
    "the gate must fail open (start the deferred peers anyway) after the deadline",
  );
  assert.match(
    stackSrc,
    /const apiBindPort = useJiuwenswarm \? legacyPort : publicPort;/,
    "the gate probes the port the api child actually binds (legacy with jw, public without)",
  );
});

test("[W39-L2] memory-graph and evolve spawns are gated", () => {
  const mg = sliceAround(stackSrc, "perf(\"memory-graph-spawn\")");
  assert.ok(mg.includes("await waitApiBoundGate();"), "memory-graph spawn must await waitApiBoundGate() first");
  const ev = sliceAround(stackSrc, "perf(\"evolve-spawn\")");
  assert.ok(ev.includes("await waitApiBoundGate();"), "evolve spawn must await waitApiBoundGate() first");
});

test("[W39-L2] the jw app spawn is gated through the hook (both branches)", () => {
  assert.match(
    jwSrc,
    /typeof opts\?\.waitBeforeAppSpawn === "function"/,
    "cmdStart must honor the optional waitBeforeAppSpawn hook",
  );
  assert.match(
    jwSrc,
    /await opts\.waitBeforeAppSpawn\(\)/,
    "cmdStart must await the hook between the pre-phase and the app spawn",
  );
  const lazyBranch = stackSrc.indexOf("waitBeforeAppSpawn: waitApiBoundGate");
  assert.ok(lazyBranch > 0, "the lazy jw branch must pass the api-bind gate as waitBeforeAppSpawn");
  assert.equal(
    countOccurrences(stackSrc, "waitBeforeAppSpawn: waitApiBoundGate"),
    2,
    "both the lazy and the non-lazy jw branches must pass the gate hook",
  );
});

test("[W39-L2] the gate is defined BEFORE the api spawn (no self-deadlock)", () => {
  const gateDef = stackSrc.indexOf("function waitApiBoundGate()");
  const apiSpawn = stackSrc.indexOf("const apiChild = spawnService(");
  assert.ok(gateDef > 0 && apiSpawn > gateDef, "the gate must be defined before the api child is spawned");
  // And the gate only PROBES the port — it must not depend on anything that
  // the api child itself waits on. Sidecars settle after the spawn via
  // Promise.all(...).then / Promise.race (not a bare await that would block
  // the api child from starting).
  const sidecarSettle = stackSrc.indexOf("Promise.all(sidecarPromises)", apiSpawn);
  assert.ok(sidecarSettle > apiSpawn, "sidecar promises must still settle after the api spawn (ordering intact)");
});

/** Grab the source window around a marker line (for local assertions). */
function sliceAround(src: string, marker: string, window = 260): string {
  const at = src.indexOf(marker);
  if (at < 0) return "";
  return src.slice(Math.max(0, at - window), at + window);
}

function countOccurrences(src: string, needle: string): number {
  let n = 0;
  let at = src.indexOf(needle);
  while (at >= 0) {
    n++;
    at = src.indexOf(needle, at + needle.length);
  }
  return n;
}
