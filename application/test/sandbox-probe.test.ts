import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  interpretSeatbeltProbe,
  interpretAppContainerProbe,
  runSeatbeltProbe,
  runAppContainerProbe,
  appContainerLauncherToProbe,
  SEATBELT_PROBE_PROFILE,
  SEATBELT_PROBE_TARGET,
  APPCONTAINER_PROBE_OK,
  type ProbeSpawn,
  type AppContainerProbeSpawn,
} from "../src/sandbox-probe.ts";

// --- pure decision ------------------------------------------------------------

test("win32/linux short-circuit to not-applicable without spawning", () => {
  for (const platform of ["win32", "linux"] as const) {
    const verdict = interpretSeatbeltProbe({ code: 0, signal: null }, platform);
    assert.equal(verdict.kind, "not-applicable");
    assert.equal(verdict.platform, platform);
  }
});

test("darwin: exit 0 = ok (profile compiled, target ran)", () => {
  const verdict = interpretSeatbeltProbe({ code: 0, signal: null }, "darwin");
  assert.equal(verdict.kind, "ok");
});

test("darwin: nonzero exit = failed with MDM/virtualization copy + diagnostics", () => {
  const verdict = interpretSeatbeltProbe({ code: 71, signal: null }, "darwin");
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") {
    assert.ok(verdict.reason.includes("71"), verdict.reason);
    assert.ok(verdict.reason.includes("沙箱"), verdict.reason);
    assert.ok(verdict.diagnostics.length >= 2);
    assert.ok(verdict.diagnostics.some(d => d.includes("sandbox-exec")));
    assert.ok(verdict.diagnostics.some(d => d.includes("profiles")));
    // Review follow-up: machine-readable shape the error page keys its EN
    // reason line off — not a translation of the zh string.
    assert.equal(verdict.detail.failCode, "exit-code");
    assert.equal(verdict.detail.exitCode, 71);
  }
});

test("darwin: signal kill = failed (POSIX semantics: code null, signal set)", () => {
  const verdict = interpretSeatbeltProbe({ code: null, signal: "SIGKILL" }, "darwin");
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") {
    assert.ok(verdict.reason.includes("SIGKILL"), verdict.reason);
    assert.equal(verdict.detail.failCode, "signal");
    assert.equal(verdict.detail.signal, "SIGKILL");
  }
});

test("darwin: spawn error (no sandbox-exec) = failed with existence-check diagnostic", () => {
  const verdict = interpretSeatbeltProbe(
    { code: null, signal: null, spawnError: "spawn sandbox-exec ENOENT" },
    "darwin",
  );
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") {
    assert.ok(verdict.reason.includes("找不到"), verdict.reason);
    assert.ok(verdict.diagnostics.some(d => d.includes("/usr/bin/sandbox-exec")));
    assert.equal(verdict.detail.failCode, "spawn-error");
    assert.equal(verdict.detail.spawnError, "spawn sandbox-exec ENOENT");
  }
});

test("probe contract: minimal profile, /usr/bin/true target", () => {
  assert.equal(SEATBELT_PROBE_PROFILE, "(version 1)(allow default)");
  assert.equal(SEATBELT_PROBE_TARGET, "/usr/bin/true");
});

// --- thin IO ------------------------------------------------------------------
// Fakes only: the agent sandbox denies sandbox-exec (exit 71 — the same
// restricted-environment class B1-3 hit with process-group signals), so a
// REAL spawn here would fake a "failed" verdict on every dev machine.

function fakeSpawn(events: {
  error?: NodeJS.ErrnoException;
  close?: [number | null, NodeJS.Signals | null];
  throwSync?: Error;
}): ProbeSpawn {
  return (_cmd: string, _args: string[]) => ({
    on(event: string, cb: (...a: unknown[]) => void) {
      // Queue microtask so the promise's finish() runs after runSeatbeltProbe
      // has wired both listeners (mirrors real async event order).
      if (event === "error" && events.error) {
        queueMicrotask(() => cb(events.error));
      } else if (event === "close" && events.close) {
        queueMicrotask(() => cb(events.close![0], events.close![1]));
      }
      return this as never;
    },
  }) as never;
}

test("runSeatbeltProbe: darwin + exit 0 → ok", async () => {
  const verdict = await runSeatbeltProbe("darwin", fakeSpawn({ close: [0, null] }));
  assert.equal(verdict.kind, "ok");
});

test("runSeatbeltProbe: darwin + exit 71 → failed with code in reason", async () => {
  const verdict = await runSeatbeltProbe("darwin", fakeSpawn({ close: [71, null] }));
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") assert.ok(verdict.reason.includes("71"));
});

test("runSeatbeltProbe: darwin + spawn ENOENT → failed (never ok on missing binary)", async () => {
  const verdict = await runSeatbeltProbe(
    "darwin",
    fakeSpawn({ error: Object.assign(new Error("spawn sandbox-exec ENOENT"), { code: "ENOENT" }) }),
  );
  assert.equal(verdict.kind, "failed");
});

test("runSeatbeltProbe: darwin + sync throw → failed, not a crash", async () => {
  const thrower: ProbeSpawn = () => {
    throw new Error("no child_process");
  };
  const verdict = await runSeatbeltProbe("darwin", thrower);
  assert.equal(verdict.kind, "failed");
});

test("runSeatbeltProbe: win32 never spawns (contract: no sandbox-exec call off darwin)", async () => {
  let spawned = false;
  const guard: ProbeSpawn = (_cmd: string, _args: string[]) => {
    spawned = true;
    return fakeSpawn({ close: [0, null] })("", []);
  };
  const verdict = await runSeatbeltProbe("win32", guard);
  assert.equal(verdict.kind, "not-applicable");
  assert.equal(spawned, false, "win32 must short-circuit before spawning");
});

test("runSeatbeltProbe: only one event settles the promise (no double resolve)", async () => {
  // error AND close both fire (can happen with some spawn failures); the
  // settled flag must keep the verdict stable — first event wins.
  const both: ProbeSpawn = (_cmd: string, _args: string[]) => ({
    on(event: string, cb: (...a: unknown[]) => void) {
      if (event === "error") queueMicrotask(() => cb(new Error("ENOENT")));
      if (event === "close") queueMicrotask(() => queueMicrotask(() => cb(0, null)));
      return this as never;
    },
  }) as never;
  const verdict = await runSeatbeltProbe("darwin", both);
  assert.equal(verdict.kind, "failed", "error arrived first and must win");
});

// --- F12: the probe must never hang the startup gate -------------------------

test("runSeatbeltProbe (F12): a wedged probe times out to a fail-closed SIGKILL verdict", async () => {
  // Neither close nor error ever fires — the wedged-sandbox-exec shape.
  const wedged: ProbeSpawn = (_cmd: string, _args: string[]) => ({
    on() { return this as never; },
    kill(sig?: NodeJS.Signals) { killedSig = sig ?? null; return true; },
  }) as never;
  let killedSig: NodeJS.Signals | null = null;
  // Injected timer: fire immediately, assert the timeout path.
  const verdict = await runSeatbeltProbe(
    "darwin",
    wedged,
    10_000,
    (fn: () => void) => { queueMicrotask(fn); return 1 as unknown as ReturnType<typeof setTimeout>; },
    () => {},
  );
  assert.equal(verdict.kind, "failed", "a wedged probe must never pass or hang");
  if (verdict.kind === "failed") {
    assert.equal(verdict.detail.failCode, "signal");
    assert.equal(verdict.detail.signal, "SIGKILL");
  }
  assert.equal(killedSig, "SIGKILL", "the wedged child must also be killed");
});

test("runSeatbeltProbe (F12): the timeout never races a healthy probe", async () => {
  // close fires before the timeout — the verdict is the child's own. The
  // injected timer pair must be REAL and matched: the production code arms
  // the timeout then clearTimeout's the handle after the close, and a fake
  // handle (or a noop clear) leaves a real 60s timer keeping the process
  // alive long after the test passed (W14). Real setTimeout + real
  // clearTimeout = the cleanup actually unarms the timer.
  const verdict = await runSeatbeltProbe(
    "darwin",
    fakeSpawn({ close: [0, null] }),
    10_000,
    (fn: () => void) => setTimeout(fn, 60_000) as ReturnType<typeof setTimeout>,
    clearTimeout,
  );
  assert.equal(verdict.kind, "ok", "exit 0 wins even with a timeout armed");
});

test("runSeatbeltProbe (F12): timeout=0 disables the ceiling (backward compat)", async () => {
  const wedged: ProbeSpawn = (_cmd: string, _args: string[]) => ({
    on() { return this as never; },
  }) as never;
  // Must NOT resolve from the timer; the win32 short-circuit and the
  // event paths are the only exits. We cannot await a never-resolving
  // promise — pin the contract by racing a short delay against it.
  const verdict = await Promise.race([
    runSeatbeltProbe("darwin", wedged, 0),
    new Promise<"still-pending">(r => setTimeout(() => r("still-pending"), 150)),
  ]);
  assert.equal(verdict, "still-pending", "timeout=0 must leave the promise pending");
});

// --- [U5c] The startup-gate section is retired ---------------------------------
//
// seatbeltGateDecision / seatbeltErrorPageQuery (and the fail-closed error
// page they served) were removed with the gate: a failed probe blocks
// nothing — the session records the failure, the stack spawns direct, and
// 设置 › 连接 › 沙箱网络's status row is where it is shown (owner decision 2026-11-23).
// The probe itself (runSeatbeltProbe + interpretSeatbeltProbe) keeps its
// coverage above.

// --- Windows AppContainer (issue #1690) -----------------------------------------
// Windows is sandboxed by default through the launcher the installer carries.
// Its probe follows the macOS contract exactly — once at startup, bounded,
// never blocking — and differs in one thing only: the launcher's own verdict
// line decides, because a process that starts is not proof it was isolated.

const SDBOX = "C:\\Program Files\\ScienceDiscovery\\resources\\backend\\native\\sdbox\\sdbox.exe";
const outcome = (over: Partial<Parameters<typeof interpretAppContainerProbe>[0]> = {}) =>
  ({ code: 0, signal: null, stdout: `${APPCONTAINER_PROBE_OK}\n`, launcherPath: SDBOX, ...over });

test("win32: the launcher's ok line with exit 0 = ok", () => {
  const verdict = interpretAppContainerProbe(outcome(), "win32");
  assert.deepEqual(verdict, { kind: "ok", platform: "win32" });
});

test("win32: a missing launcher = failed (spawn-error), pointing at a repair", () => {
  const verdict = interpretAppContainerProbe(
    outcome({ code: null, spawnError: `spawn ${SDBOX} ENOENT` }), "win32",
  );
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") {
    assert.equal(verdict.platform, "win32");
    assert.equal(verdict.detail.failCode, "spawn-error");
    assert.ok(verdict.reason.includes("sdbox.exe"), verdict.reason);
    assert.ok(verdict.diagnostics.some(d => /reinstall/i.test(d)), "the fix for a missing bundled file");
  }
});

test("win32: the launcher's fail line is the cause, even when it exits 0", () => {
  // A container that starts but is not isolated can still exit 0: the line is
  // the authority, the exit code only corroborates it.
  const verdict = interpretAppContainerProbe(
    outcome({ stdout: `sdbox-probe-child in-appcontainer=0\r\nappcontainer=fail:CreateAppContainerProfile failed (5)\r\n` }), "win32",
  );
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") {
    assert.equal(verdict.detail.failCode, "launcher-refused");
    assert.equal(verdict.detail.launcherReason, "CreateAppContainerProfile failed (5)");
    assert.ok(verdict.reason.includes("CreateAppContainerProfile failed (5)"), verdict.reason);
  }
});

test("win32: exit 0 with NO verdict line is a refusal, never a pass", () => {
  const verdict = interpretAppContainerProbe(outcome({ stdout: "" }), "win32");
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") assert.equal(verdict.detail.failCode, "exit-code");
});

test("win32: a nonzero exit without a fail line reports the exit code", () => {
  const verdict = interpretAppContainerProbe(outcome({ code: 1, stdout: "" }), "win32");
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") {
    assert.equal(verdict.detail.failCode, "exit-code");
    assert.equal(verdict.detail.exitCode, 1);
  }
});

test("win32: a wedged launcher (killed at the ceiling) = failed (timeout)", () => {
  const verdict = interpretAppContainerProbe(outcome({ code: null, signal: "SIGKILL", stdout: "" }), "win32");
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") assert.equal(verdict.detail.failCode, "timeout");
});

test("win32: the diagnostics name the launcher that was probed", () => {
  const verdict = interpretAppContainerProbe(outcome({ code: 1, stdout: "" }), "win32");
  if (verdict.kind === "failed") {
    assert.ok(verdict.diagnostics.some(d => d.includes(SDBOX)), verdict.diagnostics.join("\n"));
  }
});

test("win32: the AppContainer probe is not-applicable off Windows", () => {
  assert.equal(interpretAppContainerProbe(outcome(), "darwin").kind, "not-applicable");
  assert.equal(interpretAppContainerProbe(outcome(), "linux").kind, "not-applicable");
});

/** A fake sdbox.exe: emits stdout then closes, with the real stream shape. */
function fakeLauncher(events: { stdout?: string; close?: [number | null, NodeJS.Signals | null]; error?: NodeJS.ErrnoException; wedged?: boolean }): AppContainerProbeSpawn {
  return (_cmd: string, _args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { setEncoding() { return this; } }),
      kill() { return true; },
    });
    const emit = () => {
      if (events.stdout !== undefined) child.stdout.emit("data", events.stdout);
      if (events.error) child.emit("error", events.error);
      if (events.close) child.emit("close", events.close[0], events.close[1]);
    };
    if (!events.wedged) queueMicrotask(emit);
    return child as unknown as ReturnType<AppContainerProbeSpawn>;
  };
}

test("runAppContainerProbe: reads the verdict from stdout and spawns --probe", async () => {
  let command = "";
  let args: string[] = [];
  const verdict = await runAppContainerProbe(SDBOX, "win32", (cmd, argv) => {
    command = cmd; args = argv;
    return fakeLauncher({ stdout: `${APPCONTAINER_PROBE_OK}\r\n`, close: [0, null] })(cmd, argv);
  });
  assert.deepEqual(verdict, { kind: "ok", platform: "win32" });
  assert.equal(command, SDBOX);
  assert.deepEqual(args, ["--probe"]);
});

test("runAppContainerProbe: a refused launcher reaches the verdict with its reason", async () => {
  const verdict = await runAppContainerProbe(SDBOX, "win32",
    fakeLauncher({ stdout: "appcontainer=fail:spawn-in-container\n", close: [1, null] }));
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") assert.equal(verdict.detail.launcherReason, "spawn-in-container");
});

test("runAppContainerProbe: a launcher that cannot be spawned = failed, not a crash", async () => {
  const verdict = await runAppContainerProbe(SDBOX, "win32",
    fakeLauncher({ error: Object.assign(new Error("spawn sdbox.exe ENOENT"), { code: "ENOENT" }) }));
  assert.equal(verdict.kind, "failed");
  if (verdict.kind === "failed") assert.equal(verdict.detail.failCode, "spawn-error");
});

test("runAppContainerProbe: a sync throw from spawn = failed, not a crash", async () => {
  const verdict = await runAppContainerProbe(SDBOX, "win32", () => { throw new Error("no child_process"); });
  assert.equal(verdict.kind, "failed");
});

test("runAppContainerProbe: a wedged launcher times out and is killed", async () => {
  let killed = false;
  const wedged: AppContainerProbeSpawn = (_cmd, _args) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: Object.assign(new EventEmitter(), { setEncoding() { return this; } }),
      kill() { killed = true; return true; },
    });
    return child as unknown as ReturnType<AppContainerProbeSpawn>;
  };
  const verdict = await runAppContainerProbe(
    SDBOX, "win32", wedged, 10_000,
    (fn: () => void) => { queueMicrotask(fn); return 1 as unknown as ReturnType<typeof setTimeout>; },
    () => {},
  );
  assert.equal(verdict.kind, "failed", "a wedged launcher must never pass or hang");
  if (verdict.kind === "failed") assert.equal(verdict.detail.failCode, "timeout");
  assert.equal(killed, true, "the wedged launcher must also be killed");
});

test("runAppContainerProbe: never spawns off Windows", async () => {
  let spawned = false;
  const verdict = await runAppContainerProbe(SDBOX, "darwin", (cmd, argv) => {
    spawned = true;
    return fakeLauncher({ close: [0, null] })(cmd, argv);
  });
  assert.equal(verdict.kind, "not-applicable");
  assert.equal(spawned, false);
});

// --- which launcher the desktop probes (review F23, F30) ------------------------
// The desktop probe and the stack launch script must pick the same launcher:
// SCIENCE_AGENT_SDBOX_PATH is what the preflight's recovery message tells an
// operator to set, and a desktop that ignored it would run the session in
// direct mode with a launcher that works sitting right there. The same holds
// when the value is wrong: the launch script passes it on unchecked, so the
// probe must name it too rather than a bundled launcher the run never uses.

const BACKEND = "C:\\Program Files\\ScienceDiscovery\\resources\\backend";
const BUNDLED = `${BACKEND}\\native\\sdbox\\sdbox.exe`;
const CUSTOM = "D:\\tools\\sdbox.exe";

/** A file check that knows only the paths it is given. */
const existing = (...paths: string[]) => (path: string) => paths.includes(path);

test("desktop probe launcher: a packaged install uses the launcher the installer carried", () => {
  assert.equal(
    appContainerLauncherToProbe({ packagedBackend: BACKEND, platform: "win32", exists: existing(BUNDLED) }),
    BUNDLED,
  );
});

test("desktop probe launcher: an explicit SCIENCE_AGENT_SDBOX_PATH wins over the bundled one", () => {
  // Both exist and differ: the explicit path is the one the operator asked for.
  assert.equal(
    appContainerLauncherToProbe({
      explicit: CUSTOM, packagedBackend: BACKEND, platform: "win32", exists: existing(BUNDLED, CUSTOM),
    }),
    CUSTOM,
  );
  // Whitespace around the value is not part of the path.
  assert.equal(
    appContainerLauncherToProbe({
      explicit: `  ${CUSTOM}  `, packagedBackend: BACKEND, platform: "win32", exists: existing(CUSTOM),
    }),
    CUSTOM,
  );
});

test("desktop probe launcher: an explicit path is honoured in a source checkout too", () => {
  // No packaged backend at all: the explicit launcher is the only one there is,
  // and it must still be probed rather than reported missing.
  assert.equal(
    appContainerLauncherToProbe({ explicit: CUSTOM, platform: "win32", exists: existing(CUSTOM) }),
    CUSTOM,
  );
});

test("desktop probe launcher: an explicit path is probed as it stands, set or not to a file", () => {
  // The launch script hands an explicit path to the Runner and the API without
  // checking it, so a wrong one reaches the run. Probing the bundled launcher
  // instead would report the sandbox fine while that run falls back to direct
  // execution: the two layers must name the same launcher, right or wrong.
  assert.equal(
    appContainerLauncherToProbe({
      explicit: "Z:\\missing\\sdbox.exe", packagedBackend: BACKEND, platform: "win32", exists: existing(BUNDLED),
    }),
    "Z:\\missing\\sdbox.exe",
  );
});

test("desktop probe launcher: no launcher anywhere is undefined, never a guess", () => {
  assert.equal(
    appContainerLauncherToProbe({ packagedBackend: BACKEND, platform: "win32", exists: existing() }),
    undefined,
    "a payload without the bundled launcher has none to probe",
  );
  assert.equal(
    appContainerLauncherToProbe({ explicit: "   ", platform: "win32", exists: existing(CUSTOM) }),
    undefined,
    "a blank explicit path is not a path",
  );
  assert.equal(
    appContainerLauncherToProbe({ platform: "win32", exists: existing(CUSTOM) }),
    undefined,
  );
});

test("desktop probe launcher: there is no launcher to probe off Windows", () => {
  for (const platform of ["darwin", "linux"] as const) {
    assert.equal(
      appContainerLauncherToProbe({ explicit: CUSTOM, packagedBackend: BACKEND, platform, exists: existing(BUNDLED, CUSTOM) }),
      undefined,
    );
  }
});
