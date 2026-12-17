// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64", "sandbox:bubblewrap"] });
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { TestContext } from "node:test";


import {
  npuDeviceMapping,
  resolveNpuSelection,
  selectableNpuDevices,
  type NpuDeviceStatus,
  type NpuInventory,
} from "@sciencediscovery/schema";

import { buildSandboxLaunch, executePython, executeShell, type ExecutorConfig } from "./executor.js";
import {
  collectNpuInventory,
  NpuInventoryCache,
  npuDeviceBindArguments,
  npuDevicePath,
  npuProbeFailureReason,
  npuSandboxEnvironment,
  npuSandboxProbeArguments,
  npuSandboxPythonPath,
  parseNpuSmiInfo,
  parseNpuSmiMapping,
  readDcmiDevices,
  prepareSandboxNpu,
  resolveExecutionNpu,
  type NpuProbeContext,
} from "./npu-devices.js";

/** Verbatim `npu-smi info` output from the 8-card 910B3 host used for validation. */
const NPU_SMI_910B3 = `+------------------------------------------------------------------------------------------------+
| npu-smi 25.5.1                   Version: 25.5.1                                               |
+---------------------------+---------------+----------------------------------------------------+
| NPU   Name                | Health        | Power(W)    Temp(C)           Hugepages-Usage(page)|
| Chip                      | Bus-Id        | AICore(%)   Memory-Usage(MB)  HBM-Usage(MB)        |
+===========================+===============+====================================================+
| 0     910B3               | OK            | 102.8       45                0    / 0             |
| 0                         | 0000:C1:00.0  | 0           0    / 0          3445 / 65536         |
+===========================+===============+====================================================+
| 5     910B3               | OK            | 100.8       44                0    / 0             |
| 0                         | 0000:02:00.0  | 12          0    / 0          60156/ 65536         |
+===========================+===============+====================================================+
+---------------------------+---------------+----------------------------------------------------+
| NPU     Chip              | Process id    | Process name             | Process memory(MB)      |
+===========================+===============+====================================================+
| 5       0                 | 2290156       | VLLMEngineCore           | 56630                   |
+===========================+===============+====================================================+
`;

const CONTEXT: NpuProbeContext = {
  bwrapPath: "/usr/bin/bwrap",
  disableUserns: true,
  npuSmiPath: "/usr/local/bin/npu-smi",
  procMode: "new",
  toolkitPath: "/usr/local/Ascend/ascend-toolkit/latest",
};

describe("npu-smi parsing", () => {
  test("reads each card's identity, health and usage from the paired rows", () => {
    const devices = parseNpuSmiInfo(NPU_SMI_910B3);
    assert.equal(devices.length, 2);
    assert.deepEqual(devices[0], {
      aiCorePercent: 0,
      busId: "0000:C1:00.0",
      cardId: 0,
      chipId: 0,
      chipName: "910B3",
      health: "OK",
      hbmTotalMb: 65_536,
      hbmUsedMb: 3445,
      hostIndex: 0,
      powerWatts: 102.8,
      sandboxUsable: false,
      temperatureCelsius: 45,
    });
    assert.equal(devices[1]?.hostIndex, 5);
    assert.equal(devices[1]?.aiCorePercent, 12);
    assert.equal(devices[1]?.hbmUsedMb, 60_156);
  });

  test("never reports a card as sandbox-usable straight from the host listing", () => {
    // The host lists cards the sandbox cannot open; usability is probed separately.
    assert.ok(parseNpuSmiInfo(NPU_SMI_910B3).every((device) => !device.sandboxUsable));
  });

  test("skips rows it cannot parse instead of losing the whole table", () => {
    const devices = parseNpuSmiInfo(`${NPU_SMI_910B3}| garbage row without metrics |\n| not-a-number  x | y | z |\n`);
    assert.deepEqual(devices.map((device) => device.hostIndex), [0, 5]);
  });

  test("stops at the process table instead of listing processes as cards", () => {
    // npu-smi prints running processes in a second table whose rows start with
    // the same "<npu> <chip>" shape; parsing them would invent phantom cards.
    const devices = parseNpuSmiInfo(NPU_SMI_910B3);
    assert.deepEqual(devices.map((device) => device.hostIndex), [0, 5]);
    assert.ok(devices.every((device) => /[A-Za-z]/u.test(device.chipName)));
  });

  test("returns nothing for output that holds no device rows", () => {
    assert.deepEqual(parseNpuSmiInfo("dcmi model initialized failed\n"), []);
  });
});

/** Verbatim `npu-smi info -m` from the 8-card 910B3 host used for validation. */
const NPU_SMI_MAPPING_910B3 = `\tNPU ID                         Chip ID                        Chip Logic ID                  Chip Name                     
\t0                              0                              0                              Ascend 910B3
\t0                              1                              -                              Mcu                           
\t1                              0                              1                              Ascend 910B3
\t1                              1                              -                              Mcu                           
`;

/** A two-die card, as a 910C reports it: one board, two devices. */
const NPU_SMI_MAPPING_DUAL_DIE = `\tNPU ID                         Chip ID                        Chip Logic ID                  Chip Name
\t0                              0                              0                              Ascend 910C
\t0                              1                              1                              Ascend 910C
\t0                              2                              -                              Mcu
\t1                              0                              2                              Ascend 910C
\t1                              1                              3                              Ascend 910C
`;

describe("reading the driver through DCMI", () => {
  test("CDR7-002 the inventory collector forwards its Python into an isolated single-card probe", async (context) => {
    const root = resolve(process.cwd(), ".tmp", `dcmi-collector-${process.pid}-${Date.now()}`);
    await mkdir(root, { recursive: true });
    context.after(() => rm(root, { force: true, recursive: true }));
    const python = resolve(root, "host-python");
    const bwrap = resolve(root, "bwrap");
    const trace = resolve(root, "probe-arguments");
    await writeFile(python, `#!/bin/sh\nprintf '%s' '[{"cardId":1,"chipId":0,"hostIndex":2,"chipName":"910C"}]'\n`);
    await writeFile(bwrap, `#!/bin/sh\nprintf '%s\\n' "$@" > '${trace}'\n`);
    await chmod(python, 0o755);
    await chmod(bwrap, 0o755);
    // Only device-node existence is simulated. Real fixture processes exercise
    // collectNpuInventory -> readDcmiDevices -> sandbox probe argument assembly.
    const original = fsPromises.access;
    const access = context.mock.method(fsPromises, "access", async (path: Parameters<typeof original>[0], mode?: number) => {
      if (String(path).startsWith("/dev/")) return;
      return await original(path, mode);
    });
    syncBuiltinESMExports();
    try {
      const inventory = await collectNpuInventory({ bwrapPath: bwrap, disableUserns: false,
        procMode: "new", only: [2], tools: { pythonPath: python, npuSmiPath: "/fixture/npu-smi",
          toolkitPath: "/usr/local/Ascend/ascend-toolkit/latest" } });
      assert.equal(inventory.devices.length, 1);
      assert.equal(inventory.devices[0]?.hostIndex, 2);
      assert.equal(inventory.devices[0]?.sandboxUsable, true);
      const args = (await readFile(trace, "utf8")).split("\n");
      assert.ok(args.includes(python), "the resolved Python must reach the sandbox probe");
      assert.ok(args.some(argument => argument.includes("dcmi_init")));
      assert.ok(!args.includes("/fixture/npu-smi"), "do not silently use the global-enumeration fallback");
      const chips = args.flatMap((argument, index) => argument === "--dev-bind"
        && /^\/dev\/davinci\d+$/.test(args[index + 1] ?? "") ? [args[index + 1]] : []);
      assert.deepEqual(chips, ["/dev/davinci2"], "another card may already be computing");
    } finally {
      access.mock.restore();
      syncBuiltinESMExports();
    }
  });
  test("a machine with no usable Python falls back instead of failing", async () => {
    assert.equal(await readDcmiDevices(undefined), undefined);
    assert.equal(await readDcmiDevices("/nonexistent/python3"), undefined);
  });

  test("turns the driver's own answer into chips, keyed by their device number", async (context) => {
    // Stand in for the host Python: the contract under test is the JSON shape
    // the shipped script prints, which was verified against a real 910B3.
    const root = resolve(process.cwd(), ".tmp", `dcmi-${process.pid}-${Date.now()}`);
    await mkdir(root, { recursive: true });
    context.after(() => rm(root, { force: true, recursive: true }));
    const fake = resolve(root, "python3");
    await writeFile(fake, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify([
      { aiCorePercent: 0, cardId: 0, chipId: 0, chipName: "910C", hbmPercent: 94, hbmTotalMb: 65_536, hbmUsedMb: 62_099, health: "OK", hostIndex: 0, powerDeciwatts: 1039, temperatureCelsius: 47 },
      { aiCorePercent: 41, cardId: 0, chipId: 1, chipName: "910C", hbmPercent: 10, hbmTotalMb: 65_536, hbmUsedMb: 6_553, health: "OK", hostIndex: 1, powerDeciwatts: 1388, temperatureCelsius: 51 },
    ])}\nJSON\n`);
    await chmod(fake, 0o755);

    const devices = await readDcmiDevices(fake);
    assert.equal(devices?.length, 2);
    // One card, two dies, two device numbers: this is what the card number
    // alone cannot express and what a rank actually runs on.
    assert.deepEqual(devices?.map((device) => [device.cardId, device.chipId, device.hostIndex]), [[0, 0, 0], [0, 1, 1]]);
    assert.equal(devices?.[1]?.aiCorePercent, 41);
    assert.equal(devices?.[1]?.hbmPercent, 10);
    // The driver answers power in tenths of a watt; the card reads 103.9 W.
    assert.equal(devices?.[0]?.powerWatts, 103.9);
    assert.equal(devices?.[1]?.powerWatts, 138.8);
    // Absolute capacity too, so the memory reading stays "used / total" rather
    // than falling back to a bare percentage.
    assert.equal(devices?.[0]?.hbmTotalMb, 65_536);
    assert.equal(devices?.[0]?.hbmUsedMb, 62_099);
    assert.ok(devices?.every((device) => device.sandboxUsable === false), "usability is still decided by the sandbox probe");
  });

  test("output that is not the expected JSON falls back rather than inventing cards", async (context) => {
    const root = resolve(process.cwd(), ".tmp", `dcmi-bad-${process.pid}-${Date.now()}`);
    await mkdir(root, { recursive: true });
    context.after(() => rm(root, { force: true, recursive: true }));
    for (const [name, body] of [["empty", "[]"], ["garbage", "Traceback (most recent call last):"]] as const) {
      const fake = resolve(root, name);
      await writeFile(fake, `#!/bin/sh\nprintf '%s' '${body}'\n`);
      await chmod(fake, 0o755);
      assert.equal(await readDcmiDevices(fake), undefined, name);
    }
  });
});

describe("chip mapping", () => {
  test("reads the device node each chip owns, not the card number", () => {
    const mapping = parseNpuSmiMapping(NPU_SMI_MAPPING_910B3);
    assert.deepEqual(mapping, [
      { cardId: 0, chipId: 0, chipName: "Ascend 910B3", logicId: 0 },
      { cardId: 1, chipId: 0, chipName: "Ascend 910B3", logicId: 1 },
    ]);
  });

  test("skips chips that are not compute devices", () => {
    // An Mcu sits on every card and has no device node; listing it would offer
    // an operator something that can never be bound.
    assert.ok(parseNpuSmiMapping(NPU_SMI_MAPPING_910B3).every((chip) => chip.chipName !== "Mcu"));
  });

  test("gives each die of a two-die card its own device node", () => {
    // On a 910C the card number is not the device number: card 1 carries the
    // dies that are /dev/davinci2 and /dev/davinci3.
    const mapping = parseNpuSmiMapping(NPU_SMI_MAPPING_DUAL_DIE);
    assert.deepEqual(mapping.map((chip) => [chip.cardId, chip.chipId, chip.logicId]), [
      [0, 0, 0], [0, 1, 1], [1, 0, 2], [1, 1, 3],
    ]);
    assert.deepEqual([...new Set(mapping.map((chip) => chip.chipName))], ["Ascend 910C"]);
  });

  test("ignores headers and anything that is not four columns", () => {
    assert.deepEqual(parseNpuSmiMapping(NPU_SMI_MAPPING_910B3.split("\n")[0] ?? ""), []);
    assert.deepEqual(parseNpuSmiMapping("garbage\n\t1 2\n"), []);
  });
});

describe("a card with two dies", () => {
  const DUAL_DIE_TABLE = `+------------------------------------------------------------------------------------------------+
| npu-smi 25.5.1                   Version: 25.5.1                                               |
+===========================+===============+====================================================+
| 0     910C                | OK            | 210.8       52                0    / 0             |
| 0                         | 0000:C1:00.0  | 30          0    / 0          1024 / 65536         |
| 1                         | 0000:C1:00.1  | 70          0    / 0          2048 / 65536         |
+===========================+===============+====================================================+
`;

  test("reads one entry per die from the readings table", () => {
    // The card row is shared; each chip row is its own device with its own load.
    const devices = parseNpuSmiInfo(DUAL_DIE_TABLE);
    assert.equal(devices.length, 2);
    assert.deepEqual(devices.map((device) => [device.cardId, device.chipId, device.aiCorePercent, device.hbmUsedMb]), [
      [0, 0, 30, 1024],
      [0, 1, 70, 2048],
    ]);
    // Both carry the card-level readings, which are per board on this hardware.
    assert.ok(devices.every((device) => device.temperatureCelsius === 52 && device.health === "OK"));
  });
});

describe("device binds and sandbox numbering", () => {
  test("renumbers the selection from 0 in host order", () => {
    const args = npuDeviceBindArguments([6, 4], ["/dev/davinci_manager"]);
    assert.deepEqual(args, [
      "--dev-bind", "/dev/davinci4", "/dev/davinci0",
      "--dev-bind", "/dev/davinci6", "/dev/davinci1",
      "--dev-bind", "/dev/davinci_manager", "/dev/davinci_manager",
    ]);
  });

  test("gives the same layout however the operator ordered the boxes", () => {
    assert.deepEqual(npuDeviceBindArguments([7, 4, 5], []), npuDeviceBindArguments([5, 7, 4], []));
  });

  test("collapses a repeated card instead of binding it twice", () => {
    // Two names for one card fails the driver's enumeration, so never emit that.
    assert.deepEqual(npuDeviceBindArguments([4, 4], []), ["--dev-bind", "/dev/davinci4", "/dev/davinci0"]);
  });

  test("never offers a selected card a second time through the enumeration list", () => {
    // Measured on the 16-chip 910 host: card 1 bound at both /dev/davinci0 and
    // /dev/davinci1 exits 172 with "Different containers share the same device",
    // and the same card passes once the duplicate is dropped.
    const args = npuDeviceBindArguments([1], ["/dev/davinci_manager", "/dev/davinci1", "/dev/davinci2"]);
    assert.deepEqual(args, [
      "--dev-bind", "/dev/davinci1", "/dev/davinci0",
      "--dev-bind", "/dev/davinci_manager", "/dev/davinci_manager",
      "--dev-bind", "/dev/davinci2", "/dev/davinci2",
    ]);
  });

  test("never lets the enumeration list overwrite a card's remapped node", () => {
    // /dev/davinci1 carries selected card 3 here; binding host card 1 over it
    // would hand the sandbox a card the run was never granted.
    const args = npuDeviceBindArguments([2, 3], ["/dev/davinci1", "/dev/davinci4"]);
    assert.deepEqual(args, [
      "--dev-bind", "/dev/davinci2", "/dev/davinci0",
      "--dev-bind", "/dev/davinci3", "/dev/davinci1",
      "--dev-bind", "/dev/davinci4", "/dev/davinci4",
    ]);
  });

  test("emits nothing at all when no card was selected", () => {
    assert.deepEqual(npuDeviceBindArguments([], ["/dev/davinci_manager"]), []);
  });

  test("binds only the management nodes this host actually has", () => {
    const args = npuDeviceBindArguments([0], ["/dev/davinci_manager", "/dev/hisi_hdc"]);
    assert.ok(args.includes("/dev/hisi_hdc"));
    assert.ok(!args.includes("/dev/devmm_svm"));
  });

  test("names the host device by index", () => {
    assert.equal(npuDevicePath(13), "/dev/davinci13");
  });
});

describe("sandbox probe argv", () => {
  const probeArgs = npuSandboxProbeArguments({
    context: CONTEXT,
    hostIndex: 6,
    managementDevices: ["/dev/davinci_manager", "/dev/devmm_svm", "/dev/hisi_hdc"],
  });

  test("gives the probed card the sandbox's device 0", () => {
    const at = probeArgs.indexOf("/dev/davinci6");
    assert.equal(probeArgs[at + 1], "/dev/davinci0");
  });

  test("mounts a fresh /dev before binding any card", () => {
    // Binding onto the host's /dev would expose every card and fail enumeration.
    assert.ok(probeArgs.indexOf("--dev") < probeArgs.indexOf("--dev-bind"));
    assert.equal(probeArgs[probeArgs.indexOf("--dev") + 1], "/dev");
    assert.ok(!probeArgs.includes("--dev-bind /dev /dev"));
  });

  test("probes under the same isolation a real execution uses", () => {
    for (const option of ["--unshare-all", "--unshare-user", "--cap-drop", "--disable-userns"]) {
      assert.ok(probeArgs.includes(option), `probe must keep ${option}`);
    }
    assert.equal(probeArgs[probeArgs.indexOf("--cap-drop") + 1], "ALL");
  });

  test("omits --disable-userns when the host's bubblewrap cannot apply it", () => {
    const args = npuSandboxProbeArguments({
      context: { ...CONTEXT, disableUserns: false },
      hostIndex: 0,
      managementDevices: [],
    });
    assert.ok(!args.includes("--disable-userns"));
  });

  test("runs npu-smi as the probe when the machine has no Python", () => {
    assert.deepEqual(probeArgs.slice(-2), ["/usr/local/bin/npu-smi", "info"]);
  });

  test("opens the card through DCMI when the machine has a Python", () => {
    // Measured on the 16-chip 910 host: dcmi_init answers -8020 for a card
    // another container holds and 0 for a free one, without needing to see any
    // other card — which npu-smi cannot do.
    const args = npuSandboxProbeArguments({
      context: { ...CONTEXT, pythonPath: "/usr/bin/python3" },
      hostIndex: 6,
      managementDevices: ["/dev/davinci_manager"],
    });
    assert.equal(args.at(-3), "/usr/bin/python3");
    assert.equal(args.at(-2), "-c");
    assert.match(String(args.at(-1)), /dcmi_init/u);
    assert.ok(!args.includes("/dev/davinci1"), "the DCMI probe must bind no card but its own");
  });

  test("carries the driver library path the loader needs", () => {
    const value = probeArgs[probeArgs.lastIndexOf("LD_LIBRARY_PATH") + 1] ?? "";
    assert.ok(value.includes("/usr/local/Ascend/driver/lib64/common"));
  });
});

describe("sandbox environment", () => {
  test("includes driver/lib64/common, without which libascend_hal fails to load", () => {
    // libascend_hal.so links libc_sec.so, which lives only in common/.
    const paths = npuSandboxEnvironment(CONTEXT).LD_LIBRARY_PATH.split(":");
    assert.ok(paths.includes("/usr/local/Ascend/driver/lib64/common"));
    assert.ok(paths.includes("/usr/local/Ascend/driver/lib64/driver"));
    assert.ok(paths.includes("/usr/local/Ascend/ascend-toolkit/latest/lib64"));
  });

  test("points the operator compiler at the toolkit's Python packages", () => {
    assert.deepEqual(npuSandboxPythonPath(CONTEXT), [
      "/usr/local/Ascend/ascend-toolkit/latest/python/site-packages",
      "/usr/local/Ascend/ascend-toolkit/latest/opp/built-in/op_impl/ai_core/tbe",
    ]);
  });

  test("follows a relocated toolkit", () => {
    const env = npuSandboxEnvironment({ toolkitPath: "/opt/ascend/latest" });
    assert.equal(env.ASCEND_TOOLKIT_HOME, "/opt/ascend/latest");
    assert.equal(env.ASCEND_OPP_PATH, "/opt/ascend/latest/opp");
  });
});

describe("prepareSandboxNpu", () => {
  test("stays out of the launch entirely when nothing was selected", async () => {
    assert.equal(await prepareSandboxNpu([], CONTEXT), undefined);
  });

  test("hands an execution its own cards and no others", async () => {
    // A foreign card node in the launch makes the driver refuse two concurrent
    // executions with "Different containers share the same device", which is
    // what kept every multi-card search on one worker.
    const npu = await prepareSandboxNpu([5, 4], CONTEXT);
    const bound = (npu?.bindArgs ?? [])
      .map((argument, index, all) => (all[index - 1] === "--dev-bind" ? argument : undefined))
      .filter((argument): argument is string => /^\/dev\/davinci\d+$/u.test(argument ?? ""));
    assert.deepEqual(bound, ["/dev/davinci4", "/dev/davinci5"]);
  });

  test("reports how the selected cards appear inside the sandbox", async () => {
    const npu = await prepareSandboxNpu([5, 4], CONTEXT);
    assert.deepEqual(npu?.mapping, [
      { hostIndex: 4, sandboxIndex: 0 },
      { hostIndex: 5, sandboxIndex: 1 },
    ]);
  });
});

describe("probe failure reasons", () => {
  test("surfaces the driver's own explanation, not the log-level noise", () => {
    const error = Object.assign(new Error("Command failed"), {
      stderr: "DrvMngGetConsoleLogLevel failed. (ret=4)\n"
        + "dcmi model initialized failed, because the device is used. ret is -8020\n",
    });
    assert.equal(
      npuProbeFailureReason(error, 0),
      "NPU 0 cannot be opened inside the sandbox: dcmi model initialized failed, because the device is used. ret is -8020",
    );
  });

  test("falls back to the process error when the probe printed nothing", () => {
    assert.match(npuProbeFailureReason(new Error("spawn ENOENT"), 3), /NPU 3 .*spawn ENOENT/u);
  });
});

describe("inventory cache", () => {
  const inventory = (capturedAt: string) => ({ capturedAt, devices: [], supported: true });

  test("serves a fresh inventory instead of re-probing every card", async () => {
    const cache = new NpuInventoryCache(60_000);
    let loads = 0;
    const load = async () => { loads += 1; return inventory(new Date(1_000).toISOString()); };
    await cache.get(load, 1_000);
    await cache.get(load, 2_000);
    assert.equal(loads, 1);
  });

  test("re-probes once the inventory is older than the cache window", async () => {
    const cache = new NpuInventoryCache(1_000);
    let loads = 0;
    const load = async () => { loads += 1; return inventory(new Date(loads * 1_000).toISOString()); };
    await cache.get(load, 1_000);
    await cache.get(load, 9_000);
    assert.equal(loads, 2);
  });

  test("re-probes after an explicit refresh", async () => {
    const cache = new NpuInventoryCache(60_000);
    let loads = 0;
    const load = async () => { loads += 1; return inventory(new Date(1_000).toISOString()); };
    await cache.get(load, 1_000);
    cache.invalidate();
    await cache.get(load, 1_100);
    assert.equal(loads, 2);
  });

  test("lets a failed probe be retried rather than caching the failure", async () => {
    const cache = new NpuInventoryCache(60_000);
    await assert.rejects(cache.get(async () => { throw new Error("probe failed"); }, 1_000));
    const recovered = await cache.get(async () => inventory(new Date(2_000).toISOString()), 2_000);
    assert.equal(recovered.supported, true);
  });
});

describe("which cards an operator may tick", () => {
  const device = (hostIndex: number, overrides: Partial<NpuDeviceStatus> = {}): NpuDeviceStatus => ({
    chipName: "910B3",
    health: "OK",
    hostIndex,
    sandboxUsable: true,
    ...overrides,
  });
  const inventory = (devices: NpuDeviceStatus[]): NpuInventory => ({
    capturedAt: "2026-09-10T00:00:00.000Z",
    devices,
    supported: true,
  });

  test("offers only the cards the sandbox probe could open", () => {
    const listed = inventory([
      device(0, { sandboxUsable: false, sandboxUnusableReason: "already claimed" }),
      device(4),
      device(6),
    ]);
    assert.deepEqual(selectableNpuDevices(listed).map((entry) => entry.hostIndex), [4, 6]);
  });

  test("offers nothing on a machine without Ascend cards", () => {
    assert.deepEqual(selectableNpuDevices(undefined), []);
    assert.deepEqual(selectableNpuDevices({ capturedAt: "", devices: [], supported: false }), []);
  });

  test("refuses a card the sandbox cannot open and says why", () => {
    const listed = inventory([
      device(0, { sandboxUsable: false, sandboxUnusableReason: "NPU 0 cannot be opened: device is used" }),
      device(4),
    ]);
    const resolved = resolveNpuSelection([0, 4], listed);
    assert.deepEqual(resolved.accepted, [4]);
    assert.deepEqual(resolved.rejected, [
      { hostIndex: 0, reason: "NPU 0 cannot be opened: device is used" },
    ]);
  });

  test("renumbers what survived so the sandbox still starts at 0", () => {
    const listed = inventory([device(0, { sandboxUsable: false }), device(5), device(7)]);
    const resolved = resolveNpuSelection([7, 5, 0], listed);
    assert.deepEqual(resolved.mapping, [
      { hostIndex: 5, sandboxIndex: 0 },
      { hostIndex: 7, sandboxIndex: 1 },
    ]);
  });

  test("refuses a card that has since disappeared from the machine", () => {
    const resolved = resolveNpuSelection([9], inventory([device(4)]));
    assert.deepEqual(resolved.accepted, []);
    assert.match(resolved.rejected[0]?.reason ?? "", /no longer present/u);
  });

  test("explains an NPU selection on a machine that has no NPUs", () => {
    const resolved = resolveNpuSelection([0], { capturedAt: "", devices: [], supported: false });
    assert.match(resolved.rejected[0]?.reason ?? "", /no Ascend NPU cards/u);
  });

  test("accepts a repeated tick once", () => {
    const resolved = resolveNpuSelection([4, 4], inventory([device(4)]));
    assert.deepEqual(resolved.accepted, [4]);
    assert.deepEqual(resolved.rejected, []);
  });

  test("maps an empty selection to an empty layout", () => {
    assert.deepEqual(npuDeviceMapping([]), []);
  });
});

describe("sandbox launch with NPU cards", () => {
  const npuLaunch = async (selection: number[]) => buildSandboxLaunch({
    chdir: "/workspace",
    disableUserns: true,
    environmentBinds: [],
    hostInterpreterMasks: [],
    hostRuntimeSupport: { bindArgs: [], env: {} },
    language: "python",
    npu: await prepareSandboxNpu(selection, CONTEXT),
    pathEnv: "/usr/bin",
    procMode: "new",
    workspaceBindArgs: ["--bind", "/data/workspace", "/workspace"],
  });

  test("binds the selected cards onto a fresh /dev, renumbered from 0", async () => {
    const args = (await npuLaunch([6, 4])).args;
    const devAt = args.indexOf("--dev");
    assert.equal(args[devAt + 1], "/dev");
    // Ordering matters: the binds must land on the fresh tmpfs, not the host /dev.
    assert.ok(devAt < args.indexOf("--dev-bind"));
    assert.equal(args[args.indexOf("/dev/davinci4") + 1], "/dev/davinci0");
    assert.equal(args[args.indexOf("/dev/davinci6") + 1], "/dev/davinci1");
  });

  test("never exposes a host card the operator did not select", async () => {
    // Only the bind sources name host cards; the destinations are the sandbox's
    // own renumbered nodes, so /dev/davinci0 legitimately appears as a target.
    const args = (await npuLaunch([4])).args;
    const boundHostDevices = args
      .map((arg, at) => (args[at - 1] === "--dev-bind" ? arg : undefined))
      .filter((arg): arg is string => arg !== undefined && arg.startsWith("/dev/davinci")
        && /\d$/u.test(arg));
    assert.deepEqual(boundHostDevices, ["/dev/davinci4"]);
  });

  test("keeps the sandbox byte-for-byte unchanged when no card was selected", async () => {
    const withoutNpu = (await npuLaunch([])).args;
    assert.ok(!withoutNpu.some((arg) => arg.startsWith("/dev/davinci")));
    assert.ok(!withoutNpu.includes("ASCEND_TOOLKIT_HOME"));
  });

  test("puts the Ascend host tools on PATH so npu-smi runs as a command", async () => {
    // `npu-smi` is a host binary in /usr/local/bin. The sandbox already binds
    // /usr, but the ordinary PATH stops at /usr/bin, so without this the tool
    // is present and still reported as "command not found".
    assert.equal((await npuLaunch([4])).env.PATH, "/usr/local/bin:/usr/bin");
  });

  test("leaves PATH exactly as it was when no card was selected", async () => {
    // The extra entry is a change to every command the sandbox resolves, so it
    // is spent only on launches that actually carry a card.
    assert.equal((await npuLaunch([])).env.PATH, "/usr/bin");
  });

  test("keeps the sandbox's isolation while the cards are bound", async () => {
    const args = (await npuLaunch([4])).args;
    for (const option of ["--unshare-all", "--unshare-user", "--die-with-parent", "--new-session"]) {
      assert.ok(args.includes(option), `expected ${option}`);
    }
    assert.equal(args[args.indexOf("--cap-drop") + 1], "ALL");
    assert.equal(args.at(-2), "--seccomp");
  });

  test("restates the CANN environment that --clearenv would otherwise wipe", async () => {
    const launch = await npuLaunch([4]);
    assert.equal(launch.env.ASCEND_TOOLKIT_HOME, "/usr/local/Ascend/ascend-toolkit/latest");
    assert.ok(launch.env.LD_LIBRARY_PATH?.includes("/usr/local/Ascend/driver/lib64/common"));
    assert.ok(launch.env.PYTHONPATH?.includes("/opp/built-in/op_impl/ai_core/tbe"));
  });

  test("adds the operator compiler to PYTHONPATH rather than replacing it", async () => {
    const launch = buildSandboxLaunch({
      chdir: "/workspace",
      disableUserns: true,
      environmentBinds: [],
      hostInterpreterMasks: [],
      hostRuntimeSupport: { bindArgs: [], env: {} },
      language: "python",
      npu: await prepareSandboxNpu([4], CONTEXT),
      pathEnv: "/usr/bin",
      procMode: "new",
      pythonPathEnv: "/env/site-packages",
      workspaceBindArgs: [],
    });
    assert.ok(launch.env.PYTHONPATH?.startsWith("/env/site-packages:"));
    assert.ok(launch.env.PYTHONPATH?.includes("/python/site-packages"));
  });
});

describe("validating a selection at launch time", () => {
  const probed: number[][] = [];
  const inventory = (devices: NpuDeviceStatus[]) => async (requested: readonly number[]) => {
    probed.push([...requested]);
    return { capturedAt: "2026-09-10T00:00:00.000Z", devices, supported: true };
  };
  const usable = (hostIndex: number): NpuDeviceStatus => ({
    chipName: "910B3", health: "OK", hostIndex, sandboxUsable: true,
  });

  test("probes nothing at all for an execution that wants no card", async () => {
    let consulted = false;
    const npu = await resolveExecutionNpu({
      bwrapPath: "/usr/bin/bwrap",
      npuDeviceProbe: async () => { consulted = true; throw new Error("must not be consulted"); },
    }, undefined);
    assert.equal(npu, undefined);
    assert.equal(consulted, false);
  });

  test("probes exactly the cards the execution asked for, and no others", async () => {
    // Re-probing the whole machine would cost seconds per execution and would
    // reach into cards another Session is using.
    probed.length = 0;
    await resolveExecutionNpu({
      bwrapPath: "/usr/bin/bwrap",
      npuDeviceProbe: inventory([usable(4), usable(6)]),
    }, [6, 4]);
    assert.deepEqual(probed, [[6, 4]]);
  });

  test("builds the device plumbing for cards that are still usable", async () => {
    const npu = await resolveExecutionNpu({
      bwrapPath: "/usr/bin/bwrap",
      npuDeviceProbe: inventory([usable(4), usable(6)]),
    }, [6, 4]);
    assert.deepEqual(npu?.mapping, [
      { hostIndex: 4, sandboxIndex: 0 },
      { hostIndex: 6, sandboxIndex: 1 },
    ]);
  });

  test("fails the execution by name when a card stopped being usable", async () => {
    // A shared machine can lose a card between the tick and the run; failing
    // here beats failing deep inside the framework with no card named.
    await assert.rejects(
      resolveExecutionNpu({
        bwrapPath: "/usr/bin/bwrap",
        npuDeviceProbe: inventory([
          { chipName: "910B3", health: "OK", hostIndex: 4, sandboxUsable: false,
            sandboxUnusableReason: "NPU 4 cannot be opened inside the sandbox: device is used" },
        ]),
      }, [4]),
      (error: Error) => {
        assert.equal(error.name, "NpuDevicesUnavailableError");
        assert.match(error.message, /NPU 4 cannot be opened inside the sandbox: device is used/u);
        return true;
      },
    );
  });

  test("refuses the whole execution rather than quietly running on fewer cards", async () => {
    await assert.rejects(resolveExecutionNpu({
      bwrapPath: "/usr/bin/bwrap",
      npuDeviceProbe: inventory([usable(4)]),
    }, [4, 5]), /NPU 5/u);
  });
});

describe("an execution request drives the sandbox's cards", () => {
  // These run the real product entry points on this machine. It has no Ascend
  // cards, which is exactly what makes the negative case meaningful and lets
  // the positive case be observed through the bind bwrap refuses to make.
  const fixture = async (context: TestContext, npu?: (requested: readonly number[]) => Promise<NpuInventory>) => {
    const dataDir = resolve(process.cwd(), ".tmp", `npu-request-${process.pid}-${Date.now()}-${Math.random()}`);
    const workspaceRoot = resolve(dataDir, "projects", "project", "sessions", "session", "workspace");
    await mkdir(workspaceRoot, { recursive: true });
    context.after(() => rm(dataDir, { force: true, recursive: true }));
    const config: ExecutorConfig = {
      bwrapPath: process.env.SCIENCE_AGENT_BWRAP_PATH?.trim() || "bwrap",
      dataDir,
      execTimeoutMs: 60_000,
      maxOutputBytes: 1_000_000,
      maxWorkspaceBytes: 0,
      npuDeviceProbe: npu,
    };
    return { config, request: {
      agentId: "main",
      executionId: `npu-request-${Math.random()}`,
      permissionEpoch: {
        createdAt: new Date().toISOString(),
        environmentRevisionId: "system-python3-bwrap-v1",
        id: "epoch-npu",
        mounts: [{ mode: "read-write" as const, source: "workspace" as const }],
        networkPolicy: "none" as const,
        reason: "test",
        secretRefs: [],
        sessionId: "session-test",
      },
      workspaceRoot,
    } };
  };
  const inventory = (devices: NpuDeviceStatus[]) => async (): Promise<NpuInventory> => ({
    capturedAt: "2026-09-10T00:00:00.000Z", devices, supported: true,
  });
  const occupied = (hostIndex: number): NpuDeviceStatus => ({
    chipName: "910B3", health: "OK", hostIndex, sandboxUsable: false,
    sandboxUnusableReason: `NPU ${hostIndex} cannot be opened inside the sandbox: dcmi model initialized failed, because the device is used. ret is -8020`,
  });

  test("a request without ticked cards leaves the sandbox with no NPU device at all", async (context) => {
    const { config, request } = await fixture(context);
    const python = await executePython(config, {
      ...request,
      code: "import os\nprint('davinci=' + ','.join(sorted(n for n in os.listdir('/dev') if n.startswith('davinci'))))",
    });
    assert.equal(python.exitCode, 0, python.stderr);
    assert.match(python.stdout, /^davinci=$/mu);
    const shell = await executeShell(config, {
      ...request,
      code: "printf 'davinci=%s\\n' \"$(ls /dev | grep davinci | wc -l)\"",
      executionId: "npu-request-shell-empty",
    });
    assert.equal(shell.exitCode, 0, shell.stderr);
    assert.match(shell.stdout, /^davinci=0$/mu);
  });

  test("a card named on the request is bound into the sandbox by that request alone", async (context) => {
    // Use an absent device even on a host with real Ascend cards. The fixture's
    // inventory alone authorizes it; bwrap must still attempt the requested bind.
    const hostIndex = 1_000_000;
    assert.equal(existsSync(`/dev/davinci${hostIndex}`), false);
    // Nothing else in the execution mentions this card: the bind bwrap reports can
    // only have come from `request.npuDevices`, which is the wiring under test.
    const { config, request } = await fixture(context, inventory([
      { chipName: "910B3", health: "OK", hostIndex, sandboxUsable: true },
    ]));
    const python = await executePython(config, { ...request, code: "print('unreached')", npuDevices: [hostIndex] });
    assert.notEqual(python.exitCode, 0);
    assert.ok(python.stderr.includes(`/dev/davinci${hostIndex}`), python.stderr);
    const shell = await executeShell(config, {
      ...request, code: "echo unreached", executionId: "npu-request-shell-bound", npuDevices: [hostIndex],
    });
    assert.notEqual(shell.exitCode, 0);
    assert.ok(shell.stderr.includes(`/dev/davinci${hostIndex}`), shell.stderr);
  });

  test("a request naming a card this machine cannot open fails by name instead of running without it", async (context) => {
    const { config, request } = await fixture(context, inventory([
      { chipName: "910B3", health: "OK", hostIndex: 4, sandboxUsable: false,
        sandboxUnusableReason: "NPU 4 cannot be opened inside the sandbox: device is used" },
    ]));
    await assert.rejects(
      executePython(config, { ...request, code: "print('unreached')", npuDevices: [4] }),
      /NPU 4 cannot be opened inside the sandbox: device is used/u,
    );
  });

  test("a card the cached status still calls usable does not get waved through", async (context) => {
    // The status surface caches its inventory for a minute; on a shared host a
    // card can be claimed inside that minute. The execution asks again.
    const cached: NpuInventory = {
      capturedAt: new Date().toISOString(), supported: true,
      devices: [{ chipName: "910B3", health: "OK", hostIndex: 4, sandboxUsable: true }],
    };
    const asked: number[][] = [];
    const { config, request } = await fixture(context, async (requested) => {
      asked.push([...requested]);
      return { capturedAt: new Date().toISOString(), devices: [occupied(4)], supported: true };
    });
    await assert.rejects(
      executePython(config, { ...request, code: "print('unreached')", npuDevices: [4] }),
      /NPU 4 cannot be opened inside the sandbox: dcmi model initialized failed/u,
    );
    assert.deepEqual(asked, [[4]], "the execution probes the card it asked for");
    assert.equal(cached.devices[0]?.sandboxUsable, true, "the cached verdict is what it contradicts");
  });

  test("an immediate bubblewrap failure is reported instead of leaving the execution pending", { timeout: 5_000 }, async (context) => {
    // Hold the seccomp fd close while the shim exits. Observing the child must
    // not wait for that close: this test releases the gate only after
    // executePython settles, so an awaited close would instead reject at
    // execTimeoutMs (1 500 ms) before the shim's stderr can be asserted.
    const { config, request } = await fixture(context, inventory([
      { chipName: "910B3", health: "OK", hostIndex: 1_000_000, sandboxUsable: true },
    ]));
    const shim = resolve(config.dataDir, "bwrap");
    await writeFile(shim, "#!/bin/sh\necho \"bwrap: Can't find source path /dev/davinci1000000: No such file or directory\" >&2\nexit 1\n");
    await chmod(shim, 0o755);
    config.bwrapPath = shim;
    config.execTimeoutMs = 1_500;
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    let closeStarted = false;
    let closeFinished = false;
    let markClosed!: () => void;
    const closed = new Promise<void>((resolve) => { markClosed = resolve; });
    config.closeSeccompFilter = async (handle) => {
      closeStarted = true;
      await closeGate;
      try {
        await handle.close();
      } finally {
        closeFinished = true;
        markClosed();
      }
    };
    // Release the gate even when an assertion above fails, so no close remains
    // pending for the rest of the file.
    context.after(async () => {
      releaseClose();
      if (closeStarted) await closed;
    });
    const python = await executePython(config, { ...request, code: "print('unreached')", npuDevices: [1_000_000] });
    // Startup work is load-sensitive, so timing is not the signal: the execution
    // must have settled while the seccomp close was still blocked.
    assert.equal(closeStarted, true, "the seccomp close must start without blocking the execution");
    assert.equal(closeFinished, false, "the execution settled only after the seccomp close completed");
    assert.notEqual(python.exitCode, 0);
    assert.match(python.stderr, /\/dev\/davinci1000000/u);
    releaseClose();
    await closed;
  });

  test("a child that dies by signal ends its execution as a termination, not as a command exit", { timeout: 5_000 }, async (context) => {
    // Die by SIGKILL after listeners are attached, and leave a grandchild on
    // the same pipes. Nothing asked for the stop, so the signal is the outcome
    // and has no exit code. The rest of the process group is killed with the
    // child (#2278), so the pipes close at once: the execution ends with the
    // signal and does not wait for a timeout to supply a reason.
    const { config, request } = await fixture(context);
    const shim = resolve(config.dataDir, "bwrap");
    await writeFile(shim, [
      "#!/bin/sh",
      "if [ \"$1\" = \"--unshare-all\" ]; then exit 0; fi",
      "sleep 0.15",
      "sleep 30 &",
      "kill -9 $$",
      "",
    ].join("\n"));
    await chmod(shim, 0o755);
    config.bwrapPath = shim;
    config.execTimeoutMs = 2_000;
    await assert.rejects(
      executePython(config, { ...request, code: "print('unreached')" }),
      /Python execution was terminated by signal SIGKILL/u,
    );
  });

  test("a stop's reason still wins when a signalled child's close is missed", { timeout: 5_000 }, async (context) => {
    // The same death by signal, but the grandchild starts its own session, so
    // the group kill cannot reach it and it keeps the pipes open: `close` never
    // arrives. The execution timeout then asks for the stop, and that reason is
    // what the execution reports once the observed exit is taken as its outcome.
    const { config, request } = await fixture(context);
    const escaped = resolve(request.workspaceRoot, "escaped").replaceAll("'", "'\\''");
    const shim = resolve(config.dataDir, "bwrap");
    await writeFile(shim, [
      "#!/bin/sh",
      "if [ \"$1\" = \"--unshare-all\" ]; then exit 0; fi",
      `python3 -c 'import os, time; os.setsid(); open("${escaped}", "w").close(); time.sleep(2)' &`,
      // Die only once the grandchild has left the process group.
      `while [ ! -e "${escaped}" ]; do sleep 0.02; done`,
      "kill -9 $$",
      "",
    ].join("\n"));
    await chmod(shim, 0o755);
    config.bwrapPath = shim;
    config.execTimeoutMs = 400;
    config.terminationGraceMs = 1_000;
    await assert.rejects(
      executePython(config, { ...request, code: "print('unreached')" }),
      /Python execution timed out after 400 ms/u,
    );
  });

  test("a managed execution settles when its process exits but close is missed", { timeout: 5_000 }, async (context) => {
    // The command completes, then leaves a descendant holding the inherited
    // stdout pipes, so Node records `exit` but never emits `close`. Managed
    // executions carry no execution timeout, so their exit alone must end them.
    const { config, request } = await fixture(context);
    const shim = resolve(config.dataDir, "bwrap");
    await writeFile(shim, [
      "#!/bin/sh",
      "if [ \"$1\" = \"--unshare-all\" ]; then exit 0; fi",
      "printf 'result\\n'",
      "sleep 5 &",
      "exit 0",
      "",
    ].join("\n"));
    await chmod(shim, 0o755);
    config.bwrapPath = shim;
    config.execTimeoutMs = 0;
    config.terminationGraceMs = 150;
    const started = Date.now();
    const shell = await executeShell(config, { ...request, code: "printf 'unreached\\n'", executionId: "close-missed-managed" });
    assert.equal(shell.exitCode, 0, shell.stderr);
    assert.match(shell.stdout, /^result$/mu);
    assert.ok(Date.now() - started < 2_000,
      `the execution stayed pending for ${Date.now() - started} ms after its command exited`);
  });

  test("a kill whose exit is never observed settles as unverified instead of pending", { timeout: 5_000 }, async (context) => {
    // Model a process the Runner cannot reap: the signal never lands, so `exit`
    // never arrives and no timeout would ever fire for a managed execution.
    const { config, request } = await fixture(context);
    const shim = resolve(config.dataDir, "bwrap");
    const pidFile = resolve(config.dataDir, "shim.pid");
    await writeFile(shim, [
      "#!/bin/sh",
      "if [ \"$1\" = \"--unshare-all\" ]; then exit 0; fi",
      `echo $$ > '${pidFile}'`,
      "exec sleep 30",
      "",
    ].join("\n"));
    await chmod(shim, 0o755);
    config.bwrapPath = shim;
    config.execTimeoutMs = 0;
    config.terminationGraceMs = 150;
    const kill = process.kill.bind(process);
    context.mock.method(process, "kill", () => true);
    const controller = new AbortController();
    const started = Date.now();
    const run = executeShell(config, { ...request, code: "printf 'unreached\\n'", executionId: "kill-unverified" }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(run, (error: Error & { code?: string }) => {
      assert.equal(error.code, "PROCESS_TERMINATION_UNVERIFIED");
      return true;
    });
    assert.ok(Date.now() - started < 2_000, `the cancelled execution stayed pending for ${Date.now() - started} ms`);
    // The mock kept the signal from ever reaching the process; clean it up with
    // the real kill so this test does not leave the command running.
    context.mock.restoreAll();
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    try { kill(pid, "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  });

  test("an execution without cards never reaches the probe", async (context) => {
    // Re-probing the machine for every ordinary run would put seconds of
    // bubblewrap launches in front of code that wants no NPU at all.
    let probes = 0;
    const { config, request } = await fixture(context, async () => {
      probes += 1;
      return { capturedAt: new Date().toISOString(), devices: [], supported: true };
    });
    const result = await executePython(config, { ...request, code: "print('no npu')" });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(probes, 0);
  });
});
