// [3175] Wiring contract for the bounded startup/recovery flow.
//
// The pure deadline/generation behaviour lives in startup-deadline.test.ts.
// main.ts cannot be imported under `node --test` (it pulls in Electron), so
// these assertions pin the wiring that makes a hung bootstrap await surface
// the visible error/retry state instead of freezing the loading page:
//   - startupFlow/recovery carry one overall StartupDeadline
//   - ensureBackend bounds precheck + bootstrapPackaged + health wait
//   - late continuations check AttemptGuard after awaits and before side effects
//   - runStartupFlow only surfaces for the current attempt; a stale attempt
//     never clears a newer retry's in-flight flag
//   - the wizard's bootstrapPackaged is bounded too
//   - recovery failure still reaches surfaceBackendDead (and its lock release)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const mainSrc = readFileSync(join(here, "..", "src", "main.ts"), "utf8");

/** Comment-free source so prose quoting the old shapes cannot decide verdicts. */
const code = mainSrc
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .map((line) => line.replace(/(^|[^:])\/\/.*$/, "$1"))
  .join("\n");

function extractFunction(src: string, signature: string): string {
  const start = src.indexOf(signature);
  if (start < 0) return "";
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

test("[3175] startupFlow runs under one overall deadline and guards stale continuations", () => {
  const flow = extractFunction(code, "async function startupFlow(");
  assert.ok(flow, "startupFlow must exist");
  assert.match(flow, /new StartupDeadline\("startup",\s*startupBudgetMs\(provisioningThisRun\)\)/);
  assert.match(flow, /deadline\.run\("startupEndpoints",\s*startupEndpoints\(dataDir\)\)/);
  assert.match(flow, /ensureBackend\(endpoints,\s*proxyEnv,\s*dataDir,\s*attempt,\s*deadline\)/);

  const endpointsAt = flow.indexOf('deadline.run("startupEndpoints"');
  const ensureAt = flow.indexOf("await ensureBackend(");
  const loadUiAt = flow.indexOf("void loadUi(");
  const checkAfterEndpoints = flow.indexOf("startupAttempts.isCurrent(attempt)", endpointsAt);
  const checkAfterEnsure = flow.indexOf("startupAttempts.isCurrent(attempt)", ensureAt);
  assert.ok(endpointsAt >= 0 && ensureAt > endpointsAt && loadUiAt > ensureAt, "expected flow order");
  assert.ok(
    checkAfterEndpoints > endpointsAt && checkAfterEndpoints < ensureAt,
    "a timeout during startupEndpoints must stop before ensureBackend",
  );
  assert.ok(
    checkAfterEnsure > ensureAt && checkAfterEnsure < loadUiAt,
    "a late ensureBackend completion must not call loadUi for a retired attempt",
  );
});

test("[3175] ensureBackend bounds bootstrapPackaged with the shared deadline and keeps slow watch", () => {
  const ensure = extractFunction(code, "async function ensureBackend(");
  assert.ok(ensure, "ensureBackend must exist");
  assert.match(ensure, /attempt: number,\s*deadline: StartupDeadline/);
  assert.match(ensure, /await deadline\.run\("ensureBackend-precheck",\s*waitHealthy\(endpoints\.health, 250, fetch\)\)/);
  assert.match(
    ensure,
    /const bootstrapLog = guardedStageLog\(\s*\(\) => startupAttempts\.isCurrent\(attempt\) && !deadline\.expired\(\),\s*\)/,
  );
  assert.match(ensure, /await deadline\.run\("bootstrapPackaged",\s*bootstrapPackaged\(packaged, dataDir, bootstrapLog\)\)/);
  assert.match(ensure, /deadline\.run\("waitHealthyOrExited",\s*waitHealthyOrExited\(handle, endpoints\.health, budgetMs, fetch\)\)/);
  assert.match(ensure, /err instanceof DeadlineExceededError/);
  assert.match(ensure, /pushStage\("slow"/);
  assert.match(ensure, /watchBackendInBackground\(endpoints, dataDir\)/);

  const bootstrapAt = ensure.indexOf('deadline.run("bootstrapPackaged"');
  const spawnAt = ensure.indexOf("spawnStack(process.execPath");
  const checkAfterBootstrap = ensure.indexOf("startupAttempts.isCurrent(attempt)", bootstrapAt);
  assert.ok(bootstrapAt >= 0 && spawnAt > bootstrapAt, "bootstrap must precede spawn");
  assert.ok(
    checkAfterBootstrap > bootstrapAt && checkAfterBootstrap < spawnAt,
    "late bootstrap completion after timeout must not spawn a stack",
  );
});

test("[3175] runStartupFlow retires the generation and only surfaces a current failure", () => {
  const wrapper = extractFunction(code, "function runStartupFlow(");
  assert.ok(wrapper, "runStartupFlow must exist");
  assert.match(wrapper, /const attempt = startupAttempts\.begin\(\)/);
  assert.match(wrapper, /startupFlow\(proxyEnv,\s*attempt\)/);
  assert.match(wrapper, /if \(!startupAttempts\.isCurrent\(attempt\)\) return;/);
  assert.match(wrapper, /startupAttempts\.expire\(attempt\)/);
  assert.match(wrapper, /await surfaceStartupFailure\(err\)/);
  assert.match(wrapper, /finally\s*\{\s*startupAttempts\.finish\(attempt\);/);
});

test("[3175] recovery and retry share the generation guard without bare finally cleanup", () => {
  const recover = extractFunction(code, "async function recoverStackAfterDeath(");
  assert.ok(recover, "recoverStackAfterDeath must exist");
  assert.match(recover, /if \(startupAttempts\.inFlight\) return;/);
  assert.match(recover, /await runStartupFlow\(startupProxyEnv\)/);
  assert.match(
    recover,
    /if \(!quitConfirmed && !\(stack && stackOwnedByShell && stack\.running\(\)\)\) await surfaceBackendDead\(code\)/,
  );
  assert.doesNotMatch(recover, /\.finally\(/);
  assert.doesNotMatch(code, /startupFlowInFlight/, "bare boolean cleanup is the retry-clobber race");

  const retryStart = code.indexOf('ipcMain.handle("sd-shell:retry-backend"');
  assert.ok(retryStart >= 0, "retry handler must exist");
  const retry = code.slice(retryStart, code.indexOf("\n});", retryStart));
  assert.match(retry, /if \(startupAttempts\.inFlight \|\| wizardMode\) return;/);
  assert.match(retry, /void runStartupFlow\(startupProxyEnv\)/);
  assert.doesNotMatch(retry, /\.finally\(/);
});

test("[3175] wizard bootstrapPackaged is bounded and settles failure on timeout", () => {
  const wizard = extractFunction(code, "async function startWizardBackend(");
  assert.ok(wizard, "startWizardBackend must exist");
  assert.match(wizard, /const bootstrapDeadline = new StartupDeadline\("wizard",\s*startupBudgetMs\(provisioningThisRun\)\)/);
  assert.match(
    wizard,
    /const bootstrapLog = guardedStageLog\(\s*\(\) => run === wizardEnsureRun && !bootstrapDeadline\.expired\(\),\s*\)/,
  );
  assert.match(wizard, /await bootstrapDeadline\.run\("bootstrapPackaged",\s*bootstrapPackaged\(packaged, dataDir, bootstrapLog\)\)/);
  assert.match(wizard, /if \(run !== wizardEnsureRun\) return;/);
  assert.match(wizard, /settle\("failed", null, String\(\(err as Error\)\?\.message \?\? err\)\)/);
});

test("[3175] stage pushes gate terminal errors and guarded bootstrap logs stop stale stages", () => {
  const push = extractFunction(code, "function pushStage(");
  assert.ok(push, "pushStage must exist");
  assert.match(push, /if \(!acceptLoadingStage\(loadingStageGate, stage\)\) return;/);

  const show = extractFunction(code, "function showLoading(");
  assert.ok(show, "showLoading must exist");
  assert.match(show, /resetLoadingStageGate\(loadingStageGate\)/);

  const guarded = extractFunction(code, "function guardedStageLog(");
  assert.ok(guarded, "guardedStageLog must exist");
  assert.match(guarded, /log\(line\)/);
  assert.match(guarded, /if \(!isActive\(\)\) return;/);
  assert.match(guarded, /forwardStageLine\(line\)/);
});

test("[3175] timeout failure still surfaces retry state and handles the single-instance lock", () => {
  const surfaceFailure = extractFunction(code, "async function surfaceStartupFailure(");
  assert.ok(surfaceFailure, "surfaceStartupFailure must exist");
  assert.match(surfaceFailure, /pushStage\("error",\s*startupFailureText\(err\)\)/);
  assert.match(surfaceFailure, /app\.releaseSingleInstanceLock\(\)/);

  const surfaceDead = extractFunction(code, "async function surfaceBackendDead(");
  assert.ok(surfaceDead, "surfaceBackendDead must exist");
  assert.match(surfaceDead, /pushStage\("error"/);
  assert.match(surfaceDead, /app\.releaseSingleInstanceLock\(\)/);
});
