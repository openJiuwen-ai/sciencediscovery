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

import assert from "node:assert/strict";

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});

import type { ExportShellBridge } from "../src/app/export-bridge.js";
import { exportTimestamp, scrubExportName } from "../src/app/export-name.js";
import { saveTrajectoryExport, trajectoryFileName } from "../src/app/trajectory-export.js";
import { openTrajectoryExport } from "../src/api/trajectory.js";
import type { ApiClient } from "../src/api/client.js";

const NDJSON = "{}\n{}\n";
const text = (value: string | ArrayBuffer) => new TextDecoder().decode(value);
const response = (body: string) => new Response(body, { headers: { "content-type": "application/x-ndjson" } });

/** A shell that records what the save did, in order. */
function fakeBridge(overrides: Partial<ExportShellBridge> = {}) {
  const events: string[] = [];
  const bridge: ExportShellBridge = {
    saveDialog: async () => ({ canceled: false, token: "dest-1" }),
    write: async (_token, data) => {
      events.push(`write:${text(data)}`);
      return { ok: true };
    },
    streamBegin: async () => {
      events.push("begin");
      return { ok: true };
    },
    streamChunk: async (_token, data) => {
      events.push(`chunk:${text(data)}`);
      return { ok: true };
    },
    streamEnd: async (_token, meta) => {
      events.push(`end:${meta?.sessionTitle ?? ""}`);
      return { ok: true };
    },
    streamAbort: async () => {
      events.push("abort");
      return { ok: true };
    },
    showInFolder: async () => ({ ok: true }),
    downloadsDir: async () => "/tmp",
    ...overrides,
  };
  return { bridge, events };
}

describe("the trajectory export's filenames", () => {
  it("scrubs the title and stamps the local minute", () => {
    assert.equal(scrubExportName("  a/b:c*?  "), "a_b_c__");
    assert.equal(exportTimestamp(new Date(2026, 11, 3, 9, 4)), "20261203_0904");
    assert.equal(
      trajectoryFileName("晶体/结构:分析", new Date(2026, 11, 3, 9, 41)),
      "晶体_结构_分析_轨迹_20261203_0941.ndjson",
    );
  });

  it("names an untitled session instead of leaving the name empty", () => {
    assert.equal(trajectoryFileName("   ", new Date(2026, 11, 3, 9, 41)), "会话_轨迹_20261203_0941.ndjson");
  });

  it("caps the title by encoded bytes, so a long Chinese title still saves", () => {
    // 120 Chinese characters were 360 bytes under the old code-unit cap; with
    // the stamp and suffix the whole name went past the 255-byte limit.
    const title = "晶".repeat(120);
    const name = scrubExportName(title);
    assert.ok(new TextEncoder().encode(name).length <= 180, `title half is ${new TextEncoder().encode(name).length} bytes`);
    const filename = trajectoryFileName(title, new Date(2026, 11, 3, 9, 41));
    assert.ok(new TextEncoder().encode(filename).length <= 255, `filename is ${new TextEncoder().encode(filename).length} bytes`);
    assert.ok(filename.endsWith("_轨迹_20261203_0941.ndjson"));
  });

  it("still caps an ASCII title the same way", () => {
    assert.equal(scrubExportName("x".repeat(500)).length, 180);
  });

  it("escapes Windows reserved device names in the title half", () => {
    for (const [title, expected] of [
      ["CON", "_CON"],
      ["CON.txt", "_CON.txt"],
      ["cOn.TXT", "_cOn.TXT"],
      ["  CON .txt ", "_CON .txt"],
      ["PRN.log", "_PRN.log"],
      ["AUX", "_AUX"],
      ["NUL", "_NUL"],
      ["COM1", "_COM1"],
      ["COM9", "_COM9"],
      ["LPT1", "_LPT1"],
      ["LPT9", "_LPT9"],
      ["com1.TXT", "_com1.TXT"],
    ] as const) {
      assert.equal(scrubExportName(title), expected, title);
    }
    // Ordinary titles that merely start with or contain a device-like word
    // must stay usable instead of being prefixed.
    for (const title of ["CONSOLE", "COM10", "LPT0", "CON_", "XCON", "COM1x", "正常标题"]) {
      assert.equal(scrubExportName(title), title, title);
    }
    assert.equal(
      trajectoryFileName("CON.txt", new Date(2026, 11, 3, 9, 41)),
      "_CON.txt_轨迹_20261203_0941.ndjson",
    );
  });

  it("strips trailing dots and spaces and keeps otherwise unsafe titles empty for the fallback", () => {
    assert.equal(scrubExportName("尾点标题."), "尾点标题");
    assert.equal(scrubExportName("尾空格标题   "), "尾空格标题");
    assert.equal(scrubExportName("  前导空格标题"), "前导空格标题");
    assert.equal(scrubExportName("CON."), "_CON");
    assert.equal(scrubExportName("CON..."), "_CON");
    assert.equal(scrubExportName("PRN .log"), "_PRN .log");
    assert.equal(scrubExportName("..."), "");
    assert.equal(scrubExportName(" . . "), "");
    assert.equal(
      trajectoryFileName("尾点标题.", new Date(2026, 11, 3, 9, 41)),
      "尾点标题_轨迹_20261203_0941.ndjson",
    );
    assert.equal(
      trajectoryFileName("...", new Date(2026, 11, 3, 9, 41)),
      "会话_轨迹_20261203_0941.ndjson",
    );
  });

  it("drops control, zero-width and bidi characters", () => {
    assert.equal(scrubExportName("控制\u0001\u0007\t\r\n标题"), "控制标题");
    assert.equal(scrubExportName("零\u200b宽\u202e向标题"), "零宽向标题");
    assert.equal(scrubExportName("A\u007fB\u0085C\u200dD\u2060E"), "ABCDE");
    assert.equal(scrubExportName("\u200b\u202e"), "");
    assert.equal(
      trajectoryFileName("控制\u0001标题", new Date(2026, 11, 3, 9, 41)),
      "控制标题_轨迹_20261203_0941.ndjson",
    );
  });

  it("keeps the byte cap and final trailing-character safety after truncation", () => {
    const truncated = scrubExportName(`${"a".repeat(179)} b`);
    assert.equal(truncated, "a".repeat(179), "a cap landing on a trailing space must not keep it");
    assert.equal(new TextEncoder().encode(truncated).length, 179);

    const reservedLong = scrubExportName(`CON.${"x".repeat(200)}`);
    assert.ok(reservedLong.startsWith("_CON."), "the reserved prefix survives truncation");
    assert.ok(new TextEncoder().encode(reservedLong).length <= 180);
    assert.ok(!/[. ]$/u.test(reservedLong), "the capped name cannot end with a dot or space");
  });
});

describe("opening the export", () => {
  it("asks the API with the Session id encoded and carries the caller's signal", async () => {
    const calls: { path: string; signal?: AbortSignal | null }[] = [];
    const client = {
      fetchStream: async (path: string, init: RequestInit) => {
        calls.push({ path, signal: init.signal });
        return response(NDJSON);
      },
    } as unknown as ApiClient;
    const signal = new AbortController().signal;
    const result = await openTrajectoryExport(client, "session/1", signal);
    assert.equal(calls[0]?.path, "/api/sessions/session%2F1/trajectory/export");
    assert.equal(calls[0]?.signal, signal);
    assert.equal(await result.text(), NDJSON);
  });
});

describe("saving the trajectory", () => {
  it("streams the response into the destination the shell issued", async () => {
    const { bridge, events } = fakeBridge();
    const result = await saveTrajectoryExport({
      bridge,
      sessionTitle: "晶体结构分析",
      fetchExport: async () => response(NDJSON),
    });
    assert.equal(result?.token, "dest-1");
    assert.match(result?.filename ?? "", /^晶体结构分析_轨迹_\d{8}_\d{4}\.ndjson$/u);
    assert.deepEqual(events, ["begin", `chunk:${NDJSON}`, "end:晶体结构分析"]);
  });

  it("writes the response in one piece when the shell has no streaming channels", async () => {
    const { bridge, events } = fakeBridge({ streamBegin: undefined, streamChunk: undefined, streamEnd: undefined });
    const result = await saveTrajectoryExport({
      bridge,
      sessionTitle: "晶体结构分析",
      fetchExport: async () => response(NDJSON),
    });
    assert.equal(result?.token, "dest-1");
    assert.deepEqual(events, [`write:${NDJSON}`]);
  });

  it("asks the server for nothing when the save dialog is cancelled", async () => {
    let fetched = 0;
    const { bridge } = fakeBridge({ saveDialog: async () => ({ canceled: true, token: null }) });
    const result = await saveTrajectoryExport({
      bridge,
      sessionTitle: "晶体结构分析",
      fetchExport: async () => {
        fetched += 1;
        return response(NDJSON);
      },
    });
    assert.equal(result, null);
    assert.equal(fetched, 0);
  });

  it("lets a write failure surface instead of reporting a save", async () => {
    const { bridge } = fakeBridge({ write: async () => { throw new Error("disk full"); } });
    await assert.rejects(
      saveTrajectoryExport({
        bridge: { ...bridge, streamBegin: undefined, streamChunk: undefined, streamEnd: undefined },
        sessionTitle: "晶体结构分析",
        fetchExport: async () => response(NDJSON),
      }),
      /disk full/u,
    );
  });

  it("writes through the browser's save dialog when one exists", async () => {
    const events: string[] = [];
    let downloads = 0;
    const result = await saveTrajectoryExport({
      bridge: null,
      sessionTitle: "晶体结构分析",
      fetchExport: async () => response(NDJSON),
      browserTarget: async () => ({
        abort: async () => {
          events.push("abort");
        },
        close: async () => {
          events.push("close");
        },
        write: async (blob) => {
          events.push(`write:${await blob.text()}`);
        },
      }),
      download: () => {
        downloads += 1;
      },
    });
    assert.equal(result?.token, undefined);
    assert.deepEqual(events, [`write:${NDJSON}`, "close"]);
    assert.equal(downloads, 0);
  });

  it("refuses an empty 200 response in the browser save dialog without writing or closing", async () => {
    const events: string[] = [];
    let downloads = 0;
    await assert.rejects(
      saveTrajectoryExport({
        bridge: null,
        sessionTitle: "晶体结构分析",
        fetchExport: async () => response(""),
        browserTarget: async () => ({
          abort: async () => {
            events.push("abort");
          },
          close: async () => {
            events.push("close");
          },
          write: async (blob) => {
            events.push(`write:${await blob.text()}`);
          },
        }),
        download: () => {
          downloads += 1;
        },
      }),
      /导出数据为空，未保存。/u,
    );
    assert.deepEqual(events, ["abort"]);
    assert.equal(downloads, 0);
  });

  it("refuses an empty 200 response in the download fallback without downloading", async () => {
    let downloads = 0;
    await assert.rejects(
      saveTrajectoryExport({
        bridge: null,
        sessionTitle: "晶体结构分析",
        fetchExport: async () => response(""),
        browserTarget: async () => "unavailable",
        download: () => {
          downloads += 1;
        },
      }),
      /导出数据为空，未保存。/u,
    );
    assert.equal(downloads, 0);
  });

  it("asks for a destination before it fetches, so a cancel costs no request", async () => {
    let fetched = 0;
    let downloads = 0;
    const result = await saveTrajectoryExport({
      bridge: null,
      sessionTitle: "晶体结构分析",
      fetchExport: async () => {
        fetched += 1;
        return response(NDJSON);
      },
      browserTarget: async () => "canceled",
      download: () => {
        downloads += 1;
      },
    });
    assert.equal(result, null);
    assert.equal(fetched, 0);
    assert.equal(downloads, 0);
  });

  it("falls back to the platform download without a browser picker", async () => {
    const saved: { blob: Blob; filename: string }[] = [];
    const result = await saveTrajectoryExport({
      bridge: null,
      sessionTitle: "晶体结构分析",
      fetchExport: async () => response(NDJSON),
      browserTarget: async () => "unavailable",
      download: (blob, filename) => {
        saved.push({ blob, filename });
      },
    });
    assert.equal(result?.token, undefined);
    assert.equal(saved.length, 1);
    assert.match(saved[0]!.filename, /^晶体结构分析_轨迹_\d{8}_\d{4}\.ndjson$/u);
    assert.equal(await saved[0]!.blob.text(), NDJSON);
  });

  it("aborts a failed browser save instead of downloading a second copy", async () => {
    const events: string[] = [];
    let downloads = 0;
    await assert.rejects(
      saveTrajectoryExport({
        bridge: null,
        sessionTitle: "晶体结构分析",
        fetchExport: async () => response(NDJSON),
        browserTarget: async () => ({
          abort: async () => {
            events.push("abort");
          },
          close: async () => {
            events.push("close");
          },
          write: async () => {
            throw new Error("quota");
          },
        }),
        download: () => {
          downloads += 1;
        },
      }),
      /quota/u,
    );
    assert.deepEqual(events, ["abort"]);
    assert.equal(downloads, 0);
  });

  it("forwards the caller's abort signal on both save paths", async () => {
    const controller = new AbortController();
    const shellSeen: (AbortSignal | undefined)[] = [];
    const { bridge } = fakeBridge();
    await saveTrajectoryExport({
      bridge,
      sessionTitle: "晶体结构分析",
      signal: controller.signal,
      fetchExport: async (signal) => {
        shellSeen.push(signal);
        return response(NDJSON);
      },
    });
    assert.equal(shellSeen[0], controller.signal);

    const browserSeen: (AbortSignal | undefined)[] = [];
    await saveTrajectoryExport({
      bridge: null,
      sessionTitle: "晶体结构分析",
      signal: controller.signal,
      browserTarget: async () => ({
        abort: async () => undefined,
        close: async () => undefined,
        write: async () => undefined,
      }),
      fetchExport: async (signal) => {
        browserSeen.push(signal);
        return response(NDJSON);
      },
    });
    assert.equal(browserSeen[0], controller.signal);
  });

  it("aborts the browser destination when the export request fails", async () => {
    const events: string[] = [];
    let downloads = 0;
    await assert.rejects(
      saveTrajectoryExport({
        bridge: null,
        sessionTitle: "晶体结构分析",
        fetchExport: async () => {
          throw new Error("gone");
        },
        browserTarget: async () => ({
          abort: async () => {
            events.push("abort");
          },
          close: async () => {
            events.push("close");
          },
          write: async () => {
            events.push("write");
          },
        }),
        download: () => {
          downloads += 1;
        },
      }),
      /gone/u,
    );
    // The picker already opened the file; without this its lock would survive
    // the failed request and refuse a retry.
    assert.deepEqual(events, ["abort"]);
    assert.equal(downloads, 0);
  });

  it("reports a refused picker rather than falling back to a download", async () => {
    let downloads = 0;
    await assert.rejects(
      saveTrajectoryExport({
        bridge: null,
        sessionTitle: "晶体结构分析",
        fetchExport: async () => response(NDJSON),
        browserTarget: async () => {
          throw new Error("denied");
        },
        download: () => {
          downloads += 1;
        },
      }),
      /denied/u,
    );
    assert.equal(downloads, 0);
  });
});