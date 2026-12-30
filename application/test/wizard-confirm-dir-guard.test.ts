// #2913 — a concurrent second `sd-shell:wizard-confirm-dir` must not run the
// startup flow twice.
//
// main.ts cannot be imported by `node --test` (it pulls `electron`), so the
// handler is extracted from the real source, stripped of TS types and driven
// behind injected fakes. That makes this a behavioural test of the shipped
// handler body rather than a re-implementation: two confirmations issued in
// the same tick must produce ONE saveWizardState and ONE runStartupFlow.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mainSrc = readFileSync(join(here, "..", "src", "main.ts"), "utf8");

/** The `async (_event, path) => { ... }` arrow registered on the channel. */
function extractConfirmDirHandler(src: string): string {
  const sig = 'ipcMain.handle("sd-shell:wizard-confirm-dir",';
  const at = src.indexOf(sig);
  assert.ok(at >= 0, "sd-shell:wizard-confirm-dir handler must exist in main.ts");
  const arrowAt = src.indexOf("=>", at);
  assert.ok(arrowAt > at, "confirm-dir handler must be an arrow function");
  const start = src.lastIndexOf("async", arrowAt);
  assert.ok(start > at, "confirm-dir handler is expected to be async");
  const open = src.indexOf("{", arrowAt);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  assert.fail("unbalanced braces in the confirm-dir handler");
}

interface Harness {
  handler: (event: unknown, path: unknown) => Promise<{ ok: boolean; message?: string; takeover?: boolean }>;
  calls: { probe: number; mkdir: number; save: number; run: number; perf: string[] };
  snapshot: () => {
    wizardData: Record<string, unknown>;
    persistedWizard: Record<string, unknown> | null;
    wizardMode: boolean;
    startupProxyEnv: Record<string, string> | null;
    startupFlowInFlight: boolean;
  };
  /** Resolve the fake in-flight startup flow so `startupFlowInFlight` resets. */
  releaseFlow: () => void;
  /** Make the directory probe or the confirm-time mkdir fail on later calls. */
  setProbeResult: (result: { ok: boolean; reason?: string }) => void;
  setMkdirResult: (ok: boolean) => void;
}

function buildHarness(): Harness {
  const js = stripTypeScriptTypes(extractConfirmDirHandler(mainSrc), { mode: "strip" });
  const calls: Harness["calls"] = { probe: 0, mkdir: 0, save: 0, run: 0, perf: [] };
  let probeResult: { ok: boolean; reason?: string } = { ok: true };
  let mkdirResult = true;
  let releaseFlow = () => {};

  const factory = new Function(
    "SD_PERF", "probeDataDir", "installRootForWizard", "ensureWritableDir",
    "saveWizardState", "userData", "proxyEnv", "runStartupFlow",
    `let wizardData = { step: "data-dir" };
     let persistedWizard = null;
     let wizardMode = true;
     let startupProxyEnv = null;
     let startupFlowInFlight = false;
     const handler = ${js};
     return {
       handler,
       snapshot: () => ({ wizardData, persistedWizard, wizardMode, startupProxyEnv, startupFlowInFlight }),
     };`,
  );

  const harness = factory(
    (event: string) => { calls.perf.push(event); },
    () => { calls.probe += 1; return probeResult; },
    () => null,
    () => { calls.mkdir += 1; return mkdirResult; },
    () => { calls.save += 1; },
    "/tmp/sd-user-data",
    { HTTPS_PROXY: "http://proxy.invalid" },
    () => {
      calls.run += 1;
      return new Promise<void>((resolve) => { releaseFlow = resolve; });
    },
  ) as Omit<Harness, "calls" | "releaseFlow" | "setProbeResult" | "setMkdirResult">;

  return {
    ...harness,
    calls,
    releaseFlow: () => {
      releaseFlow();
      releaseFlow = () => {};
    },
    setProbeResult: (result) => { probeResult = result; },
    setMkdirResult: (ok) => { mkdirResult = ok; },
  };
}

test("#2913 concurrent confirm-dir: one state write, one startup flow, both return the same result", async () => {
  const h = buildHarness();
  const [first, second] = await Promise.all([
    h.handler(null, "/tmp/data"),
    h.handler(null, "/tmp/data"),
  ]);
  assert.deepEqual(first, { ok: true, takeover: true });
  assert.deepEqual(second, { ok: true, takeover: true }, "the second confirmation reports the same takeover result");
  assert.equal(h.calls.save, 1, "wizard state must be written once, not once per concurrent confirm");
  assert.equal(h.calls.run, 1, "startupFlow must be started once, not once per concurrent confirm");
  assert.equal(h.calls.probe, 1, "the second call is a no-op before re-probing the directory");
  assert.equal(h.calls.mkdir, 1, "the second call is a no-op before re-creating the directory");
  assert.deepEqual(h.calls.perf, ["wizard-next-click"], "only the real click logs a perf event");
  const snapped = h.snapshot();
  assert.equal(snapped.wizardMode, false);
  assert.equal(snapped.startupFlowInFlight, true);
  assert.equal(snapped.wizardData.step, "done");
  assert.equal(snapped.wizardData.dataDir, "/tmp/data");
  h.releaseFlow();
});

test("#2913 confirm-dir after the wizard handed off is a no-op too", async () => {
  const h = buildHarness();
  const first = await h.handler(null, "/tmp/data");
  assert.deepEqual(first, { ok: true, takeover: true });
  // The startup flow settles; the wizard is already done (wizardMode=false).
  h.releaseFlow();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.snapshot().startupFlowInFlight, false);
  const late = await h.handler(null, "/tmp/other");
  assert.deepEqual(late, { ok: true, takeover: true }, "a late confirm must not overwrite the chosen directory");
  assert.equal(h.calls.save, 1);
  assert.equal(h.calls.run, 1);
  assert.equal(h.snapshot().wizardData.dataDir, "/tmp/data");
});

test("#2913 rejected confirmations keep the wizard open and do not start a flow", async () => {
  const h = buildHarness();
  const empty = await h.handler(null, "   ");
  assert.equal(empty.ok, false);
  h.setProbeResult({ ok: false, reason: "目录不可写" });
  const unwritable = await h.handler(null, "/tmp/data");
  assert.deepEqual(unwritable, { ok: false, message: "目录不可写" });
  h.setProbeResult({ ok: true });
  h.setMkdirResult(false);
  const mkdirFailed = await h.handler(null, "/tmp/data");
  assert.equal(mkdirFailed.ok, false);
  assert.equal(h.calls.save, 0);
  assert.equal(h.calls.run, 0);
  assert.equal(h.snapshot().wizardMode, true, "a rejected path leaves the wizard able to retry");
  h.setMkdirResult(true);
  const recovered = await h.handler(null, "/tmp/data");
  assert.deepEqual(recovered, { ok: true, takeover: true }, "the wizard still accepts a valid directory after a rejected attempt");
  assert.equal(h.calls.save, 1);
  assert.equal(h.calls.run, 1);
  h.releaseFlow();
});
