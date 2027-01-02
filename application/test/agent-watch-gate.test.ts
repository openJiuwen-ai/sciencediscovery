// [W39-L1'②] Contract: the JiuwenSwarm readiness watch must not race the
// UI-origin probe on a cold boot.
//
// r21 field account (2026-12-01): watchAgentReady and loadUi's
// waitForUiOrigin both fired at HEALTH-200 against the SAME ui origin; each
// /agent/info probe then hung ~2s on a dead-gateway RPC while the adapter's
// port was only just bound, and the interleaved probes starved the UI-origin
// GET / behind them — the first UI-origin answer came 4.6s after bind, exactly
// one agent-info RPC behind (the GET / finally answered in 1ms once it was
// its turn). Probing the gateway before the adapter answers HTTP at all buys
// nothing: the gateway cannot be reachable before the adapter is up.
//
// The fix gates the FIRST poll on waitForUiOrigin resolving (bounded by its
// own 30s budget, then probe anyway so a dead adapter still surfaces
// reachable=false). These assertions lock the FORM (W35 lesson: lock the
// form, not the existence) — a regression that calls poll() before the
// origin gate must turn this red even if every behavioral test still passes,
// because the 4.6s UI stall only manifests against a just-bound adapter in
// the field.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mainSrc = readFileSync(join(here, "..", "src", "main.ts"), "utf8");

test("[W39-L1'②] watchAgentReady gates the first poll behind waitForUiOrigin", () => {
  const watchFn = extractFunction(mainSrc, "function watchAgentReady(");
  assert.ok(watchFn, "watchAgentReady must exist in main.ts");
  assert.match(
    watchFn,
    /void waitForUiOrigin\(/,
    "watchAgentReady must run the ui origin through waitForUiOrigin before polling /agent/info",
  );
  assert.match(
    watchFn,
    /\.then\(\(\) => \{ void poll\(\); \}\)/,
    "the first poll() must be scheduled from the waitForUiOrigin gate, not called inline",
  );
});

test("[W39-L1'②] the origin gate is bounded — a dead adapter still gets probed", () => {
  const watchFn = extractFunction(mainSrc, "function watchAgentReady(");
  assert.match(
    watchFn,
    /\.catch\(\(\) => \{ void poll\(\); \}\)/,
    "waitForUiOrigin rejection must fall through to polling anyway (dead adapter surfaces reachable=false)",
  );
  assert.match(
    watchFn,
    /waitForUiOrigin\(endpoints\.ui, 30_000,/,
    "the origin gate uses the 30s budget consistent with loadUi's probe",
  );
});

test("[W39-L1'②] the renderer still gets the initial starting state immediately", () => {
  const watchFn = extractFunction(mainSrc, "function watchAgentReady(");
  // The send() of the initial state must come BEFORE the waitForUiOrigin gate
  // so the UI shows "starting" without waiting for the adapter.
  const initialSend = watchFn.indexOf('send({ ready: false, elapsed: 0, attempt: 0');
  const gate = watchFn.indexOf("void waitForUiOrigin(");
  assert.ok(initialSend >= 0 && gate >= 0 && initialSend < gate, "initial state push must precede the origin gate");
});

/** Slice one top-level function body out of a TS source by its signature. */
function extractFunction(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start < 0) return "";
  // Brace-match from the first '{' after the signature.
  let depth = 0;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return src.slice(start);
}
