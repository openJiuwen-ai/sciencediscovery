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

/**
 * P07: sequence and structure channel status and verified query display.
 *
 * Unavailable or closed channels must read as degradation. Native retrieval
 * that has not been verified must not be labelled as passed. Unverified hits
 * stay uncitable. A late response from a previous session must not appear.
 */

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { describe, it } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import React from "react";

import {
  historyCallCount,
  historyElapsedMs,
  mergeHistoryHits,
  queryResearchHistory,
  readResearchHistoryStatus,
  type HistoryVerifiedHit,
  type ResearchHistoryQuery,
  type ResearchHistoryStatus,
} from "../src/api/research-history.js";
import { setLanguage, TEXT } from "../src/text.js";
import { historyChannelLabel, HistoryChannelStatus } from "../src/views/HistoryChannelStatus.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestRenderer } from "./support/dom-renderer.js";

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

const status = (): ResearchHistoryStatus => ({
  scopeId: "project:p1",
  generation: 1,
  nativeVerified: false,
  channels: [
    { channel: "sequence", status: "unavailable", reason: "native MMseqs2 is unverified" },
    { channel: "structure", status: "unavailable", reason: "native Foldseek is unverified" },
  ],
});

const artifact = { id: "art-1", name: "seq.fasta" };
const version = { id: "ver-1", version: 2, artifactId: "art-1" };

const hit = (over: Partial<HistoryVerifiedHit> = {}): HistoryVerifiedHit => ({
  caseId: "case-a",
  citations: [{
    caseId: "case-a",
    versionId: "ver-1",
    artifactId: "art-1",
    name: "seq.fasta",
    version: 2,
    sha256: "abc123",
  }],
  channels: [{
    channel: "sequence",
    externalId: "seq-1",
    objectId: "obj-1",
    generation: 1,
    basis: { metric: "identity", value: 0.91, unit: "ratio" },
    sourceId: "source-a",
  }],
  ...over,
});

const queryResult = (over: Partial<ResearchHistoryQuery> = {}): ResearchHistoryQuery => ({
  scopeId: "project:p1",
  object: { versionId: "ver-1" },
  nativeVerified: false,
  hits: [hit()],
  channels: [
    { channel: "sequence", status: "hits", hits: [hit()], rejected: 0 },
    { channel: "structure", status: "closed", reason: "channel closed", hits: [], rejected: 1 },
  ],
  ...over,
});

function queryButton(view: ReactTestRenderer) {
  return view.root.findAll((node) =>
    node.type === "button" && String(node.props.children) === TEXT.researchHistory.query)[0];
}

describe("the history channel status line", () => {
  it("accepts only explicit, consistent per-request measurements", () => {
    for (const value of [undefined, null, "1", false, -1, NaN, Infinity]) {
      assert.equal(historyCallCount({ callCount: value }), undefined);
      assert.equal(historyElapsedMs(value), undefined);
    }
    for (const callCount of [0.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(historyCallCount({ callCount }), undefined);
    }
    assert.equal(historyElapsedMs(0.5), 0.5);
    assert.equal(historyCallCount({ called: false }), undefined);
    assert.equal(historyCallCount({ called: true }), undefined);
    assert.equal(historyCallCount({ called: false, callCount: 1 }), undefined);
    assert.equal(historyCallCount({ called: true, callCount: 0 }), undefined);
    assert.equal(historyCallCount({ called: "false", callCount: 0 }), undefined);
    assert.equal(historyCallCount({ callCount: 2 }), 2);
  });

  it("asks the server for the scope of the session it was given", async () => {
    const stub = new StubClient().reply(status());
    await readResearchHistoryStatus(stub.asClient(), "s-1");
    assert.equal(stub.calls[0]!.path, "/api/sessions/s-1/research-history");
  });

  it("posts a versioned query without treating native retrieval as verified", async () => {
    const stub = new StubClient().reply(queryResult());
    await queryResearchHistory(stub.asClient(), "s-1", {
      object: { versionId: "ver-1" },
      channels: ["sequence", "structure"],
    });
    assert.equal(stub.calls[0]!.path, "/api/sessions/s-1/research-history/query");
    assert.equal(stub.calls[0]!.init.method, "POST");
  });

  it("merges the same case from two channels without adding scores", () => {
    const merged = mergeHistoryHits([
      hit(),
      hit({
        channels: [{
          channel: "structure",
          externalId: "st-1",
          objectId: "obj-1",
          generation: 1,
          basis: { metric: "tmscore", value: 0.8, unit: "ratio" },
          sourceId: "source-b",
        }],
      }),
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0]!.channels.length, 2);
    assert.equal("score" in merged[0]!, false);
  });

  it("names unavailable channels as degradation, not as a native pass", () => {
    setLanguage("zh-CN");
    assert.equal(
      historyChannelLabel(status().channels[0]!),
      TEXT.researchHistory.unavailable("序列通道", "native MMseqs2 is unverified"),
    );
    assert.equal(
      historyChannelLabel({ channel: "structure", status: "closed", reason: "channel closed" }),
      TEXT.researchHistory.closed("结构通道", "channel closed"),
    );
    assert.equal(TEXT.researchHistory.nativeUnverified.includes("尚未验证"), true);
    assert.equal(TEXT.researchHistory.nativeUnverified.includes("已通过"), false);
  });

  it("shows both channels and the unverified native notice", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient().reply(status()).reply([]);
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes(TEXT.researchHistory.nativeUnverified));
      assert.ok(html.includes("序列通道不可用"));
      assert.ok(html.includes("结构通道不可用"));
      assert.ok(!html.includes("已通过"));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("shows the verified native notice only after the server reports nativeVerified", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient().reply({
      ...status(),
      nativeVerified: true,
      channels: [
        { channel: "sequence", status: "empty", reason: "native MMseqs2" },
        { channel: "structure", status: "empty", reason: "native Foldseek" },
      ],
    }).reply([]);
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes(TEXT.researchHistory.nativeVerified));
      assert.ok(!html.includes(TEXT.researchHistory.nativeUnverified));
    } finally {
      await act(async () => view.unmount());
    }
  });

  for (const language of ["zh-CN", "en"] as const) {
    it(`shows only explicit per-query call facts and clears them on failure (${language})`, async () => {
      setLanguage(language);
      const legacy = queryResult({ hits: [], channels: [
        { channel: "sequence", status: "unavailable", reason: "channel closed", hits: [], rejected: 0 },
        { channel: "structure", status: "closed", reason: "channel closed", hits: [], rejected: 0 },
      ] });
      const current = queryResult({ hits: [], channels: [
        { ...legacy.channels[0]!, called: true },
        { ...legacy.channels[1]!, called: false },
      ] });
      const stub = new StubClient().reply(status()).reply([artifact]).reply([version])
        .reply(legacy)
        .reply(current)
        .reply(queryResult({ hits: [], elapsedMs: 0, channels: [
          { ...current.channels[0]!, callCount: 1 },
          { ...current.channels[1]!, callCount: 0 },
        ] }))
        .fail(new Error("offline"));
      let view!: ReactTestRenderer;
      await act(async () => { view = create(<HistoryChannelStatus client={stub.asClient()} sessionId="s-1" />); });
      try {
        await flush();
        const rows = () => view.root.findAllByType("li").map((node) => node.children.join(""));
        const query = () => act(async () => { queryButton(view)!.props.onClick(); });
        const initial = status().channels.map(historyChannelLabel);
        const [unavailable, closed] = legacy.channels.map(historyChannelLabel);
        const { calledYes, calledNo } = TEXT.evolve.continueRound;
        assert.deepEqual(rows(), initial);
        await query();
        assert.deepEqual(rows(), [...initial, unavailable, closed]);
        await query();
        assert.deepEqual(rows(), [...initial, `${unavailable} · ${calledYes}`, `${closed} · ${calledNo}`]);
        await query();
        const elapsed = language === "zh-CN" ? "本次请求的历史查询用时 0 毫秒" : "History query time for this request · 0 ms";
        const one = language === "zh-CN" ? "本次请求调用 1 次" : "1 call in this request";
        const zero = language === "zh-CN" ? "本次请求调用 0 次" : "0 calls in this request";
        assert.deepEqual(rows(), [...initial, `${unavailable} · ${calledYes} · ${one}`, `${closed} · ${calledNo} · ${zero}`]);
        assert.ok(JSON.stringify(view.toJSON()).includes(elapsed));
        await query();
        assert.deepEqual(rows(), initial);
        assert.ok(!JSON.stringify(view.toJSON()).includes(elapsed));
        assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchHistory.queryFailed));
      } finally {
        await act(async () => view.unmount());
      }
    });
  }

  it("shows merged verified provenance and keeps unverified hits uncitable", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient()
      .reply(status())
      .reply([artifact])
      .reply([version])
      .reply(queryResult({
        hits: [
          hit(),
          hit({
            channels: [{
              channel: "structure",
              externalId: "st-1",
              objectId: "obj-1",
              generation: 1,
              basis: { metric: "tmscore", value: 0.8, unit: "ratio" },
              sourceId: "source-b",
            }],
          }),
        ],
      }));
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      await flush();
      await act(async () => { queryButton(view)!.props.onClick(); });
      await flush();
      const html = JSON.stringify(view.toJSON());
      assert.ok(html.includes("seq.fasta"));
      assert.ok(html.includes("abc123"));
      assert.ok(html.includes("identity"));
      assert.ok(html.includes("tmscore"));
      assert.ok(html.includes(TEXT.researchHistory.closed("结构通道", "channel closed")));
      assert.ok(html.includes(TEXT.researchHistory.rejected(1)));
      assert.ok(html.includes(TEXT.researchHistory.notCitable));
      assert.equal(view.root.findAll((node) => node.type === "button" && String(node.props.children).includes("引用")).length, 0);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("shows an empty verified result and can retry a failed query", async () => {
    setLanguage("zh-CN");
    const stub = new StubClient()
      .reply(status())
      .reply([artifact])
      .reply([version])
      .fail(new Error("offline"))
      .reply(queryResult({ hits: [], channels: [
        { channel: "sequence", status: "empty", hits: [], rejected: 0 },
        { channel: "structure", status: "empty", hits: [], rejected: 0 },
      ] }));
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={stub.asClient()} sessionId="s-1" />);
    });
    try {
      await flush();
      await flush();
      await act(async () => { queryButton(view)!.props.onClick(); });
      await flush();
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchHistory.queryFailed));
      const retry = view.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.researchHistory.queryRetry)[0];
      await act(async () => { retry!.props.onClick(); });
      await flush();
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchHistory.noHits));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("drops a late query response after the session changes", async () => {
    setLanguage("zh-CN");
    let resolveQuery: ((value: ResearchHistoryQuery) => void) | undefined;
    const pending = new Promise<ResearchHistoryQuery>((resolve) => { resolveQuery = resolve; });
    const calls: string[] = [];
    const client = {
      request: async (path: string) => {
        calls.push(path);
        if (path.endsWith("/research-history") && path.includes("s-1")) return status();
        if (path.endsWith("/artifacts") && path.includes("s-1")) return [artifact];
        if (path.includes("/versions") && path.includes("s-1")) return [version];
        if (path.endsWith("/query") && path.includes("s-1")) return pending;
        if (path.endsWith("/research-history") && path.includes("s-2")) {
          return { ...status(), scopeId: "project:p2" };
        }
        if (path.endsWith("/artifacts") && path.includes("s-2")) return [];
        return [];
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={client as never} sessionId="s-1" />);
    });
    try {
      await flush();
      await flush();
      await act(async () => { queryButton(view)!.props.onClick(); });
      await act(async () => {
        view.update(<HistoryChannelStatus client={client as never} sessionId="s-2" />);
      });
      await flush();
      await act(async () => { resolveQuery?.(queryResult()); });
      await flush();
      const html = JSON.stringify(view.toJSON());
      assert.equal(html.includes("case-a"), false);
      assert.ok(html.includes("project:p2"));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("clears hits when the selected version changes and ignores a late query", async () => {
    setLanguage("zh-CN");
    let finish!: (value: ResearchHistoryQuery) => void;
    const pending = new Promise<ResearchHistoryQuery>((resolve) => { finish = resolve; });
    let queries = 0;
    const client = {
      request: async (path: string) => {
        if (path.endsWith("/research-history")) return status();
        if (path.endsWith("/artifacts")) return [artifact];
        if (path.endsWith("/versions")) return [{ ...version, id: "ver-0", version: 1 }, version];
        if (path.endsWith("/query")) {
          queries += 1;
          return queries === 1 ? queryResult() : pending;
        }
        throw new Error(path);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={client as never} sessionId="s-1" />);
    });
    try {
      await flush();
      await flush();
      await act(async () => { queryButton(view)!.props.onClick(); });
      await flush();
      assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), true);
      await act(async () => {
        view.root.findAll((node) => node.type === "select")[1]!.props.onChange({ target: { value: "ver-0" } });
      });
      assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), false);
      await act(async () => {
        view.root.findAll((node) => node.type === "select")[1]!.props.onChange({ target: { value: "ver-1" } });
      });
      await act(async () => { queryButton(view)!.props.onClick(); });
      await act(async () => {
        view.root.findAll((node) => node.type === "select")[1]!.props.onChange({ target: { value: "ver-0" } });
      });
      await act(async () => { finish(queryResult()); });
      await flush();
      assert.equal(view.root.findAll((node) => node.type === "select")[1]!.props.value, "ver-0");
      assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), false);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("keeps the query button usable after a status refresh during lookup", async () => {
    setLanguage("zh-CN");
    let finish!: (value: ResearchHistoryQuery) => void;
    const pending = new Promise<ResearchHistoryQuery>((resolve) => { finish = resolve; });
    const client = {
      request: async (path: string) => {
        if (path.endsWith("/research-history")) return status();
        if (path.endsWith("/artifacts")) return [artifact];
        if (path.endsWith("/versions")) return [version];
        if (path.endsWith("/query")) return pending;
        throw new Error(path);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={client as never} sessionId="s-1" />);
    });
    try {
      await flush();
      await flush();
      await act(async () => { queryButton(view)!.props.onClick(); });
      const refresh = view.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.researchHistory.retry)[0];
      await act(async () => { refresh!.props.onClick(); });
      await act(async () => { finish(queryResult()); });
      await flush();
      assert.equal(queryButton(view)!.props.disabled, false);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("clears verified query hits when Check again is clicked", async () => {
    setLanguage("zh-CN");
    const client = {
      request: async (path: string) => {
        if (path.endsWith("/research-history")) return status();
        if (path.endsWith("/artifacts")) return [artifact];
        if (path.endsWith("/versions")) return [version];
        if (path.endsWith("/query")) return queryResult();
        throw new Error(path);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={client as never} sessionId="s-1" />);
    });
    try {
      await flush();
      await flush();
      await act(async () => { queryButton(view)!.props.onClick(); });
      await flush();
      assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), true);
      const refresh = view.root.findAll((node) =>
        node.type === "button" && String(node.props.children) === TEXT.researchHistory.retry)[0];
      await act(async () => { refresh!.props.onClick(); });
      await flush();
      assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), false);
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not keep old hits after a later query fails", async () => {
    setLanguage("zh-CN");
    let queries = 0;
    const client = {
      request: async (path: string) => {
        if (path.endsWith("/research-history")) return status();
        if (path.endsWith("/artifacts")) return [artifact];
        if (path.endsWith("/versions")) return [version];
        if (path.endsWith("/query")) {
          queries += 1;
          if (queries > 1) throw new Error("offline");
          return queryResult();
        }
        throw new Error(path);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={client as never} sessionId="s-1" />);
    });
    try {
      await flush();
      await flush();
      await act(async () => { queryButton(view)!.props.onClick(); });
      await flush();
      assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), true);
      await act(async () => { queryButton(view)!.props.onClick(); });
      await flush();
      assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), false);
      assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.researchHistory.queryFailed));
    } finally {
      await act(async () => view.unmount());
    }
  });

  it("does not query the previous artifact version while the next list is loading", async () => {
    setLanguage("zh-CN");
    for (const mode of ["slow", "offline"] as const) {
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      const ids: string[] = [];
      const client = {
        request: async (path: string, init?: { body: string }) => {
          if (path.endsWith("/research-history")) return status();
          if (path.endsWith("/artifacts")) return [artifact, { id: "art-2", name: "other" }];
          if (path.endsWith("/versions")) {
            if (!path.includes("art-2")) return [version];
            await gate;
            if (mode === "offline") throw new Error("offline");
            return [{ ...version, id: "ver-2", artifactId: "art-2" }];
          }
          if (path.endsWith("/query")) {
            ids.push(JSON.parse(init!.body).object.versionId);
            return queryResult();
          }
          throw new Error(path);
        },
      };
      let view!: ReactTestRenderer;
      await act(async () => {
        view = create(<HistoryChannelStatus client={client as never} sessionId="s-1" />);
      });
      try {
        await flush();
        await flush();
        await act(async () => { queryButton(view)!.props.onClick(); });
        await flush();
        assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), true);
        await act(async () => {
          view.root.findAll((node) => node.type === "select")[0]!.props.onChange({ target: { value: "art-2" } });
        });
        await flush();
        assert.equal(view.root.findAll((node) => node.type === "select")[0]!.props.value, "art-2");
        assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), false);
        const button = queryButton(view);
        if (button && !button.props.disabled) await act(async () => { button.props.onClick(); });
        await flush();
        assert.deepEqual(ids, ["ver-1"]);
        await act(async () => { finish(); });
        await flush();
        assert.equal(JSON.stringify(view.toJSON()).includes("case-a"), false);
        if (mode === "slow") {
          assert.equal(view.root.findAll((node) => node.type === "select")[1]!.props.value, "ver-2");
          assert.equal(queryButton(view)!.props.disabled, false);
        } else {
          assert.equal(queryButton(view)?.props.disabled ?? true, true);
        }
      } finally {
        finish();
        await act(async () => view.unmount());
      }
    }
  });

  it("retries a starting 503 until the query button can appear", async () => {
    setLanguage("zh-CN");
    let statusReads = 0;
    let artifactReads = 0;
    const starting = Object.assign(new Error("Service is starting or unavailable"), { status: 503 });
    const client = {
      request: async (path: string) => {
        if (path.endsWith("/research-history")) {
          statusReads += 1;
          if (statusReads === 1) throw starting;
          return status();
        }
        if (path.endsWith("/artifacts")) {
          artifactReads += 1;
          if (artifactReads === 1) throw starting;
          return [artifact];
        }
        if (path.endsWith("/versions")) return [version];
        throw new Error(path);
      },
    };
    let view!: ReactTestRenderer;
    await act(async () => {
      view = create(<HistoryChannelStatus client={client as never} sessionId="s-1" />);
    });
    try {
      await act(async () => { await new Promise((resolveWait) => setTimeout(resolveWait, 80)); });
      await flush();
      await flush();
      assert.equal(statusReads >= 2, true);
      assert.equal(artifactReads >= 2, true);
      assert.ok(queryButton(view));
    } finally {
      await act(async () => view.unmount());
    }
  });

  for (const mode of ["recover", "unmount", "switch", "forbidden"] as const) {
    it(`503 retry lifecycle ${mode}`, async () => {
      setLanguage("zh-CN");
      const pending: Array<() => void> = [];
      let oldCalls = 0;
      let newCalls = 0;
      const client = {
        request: async (path: string) => {
          const old = path.includes("/s-1/");
          if (old) oldCalls += 1; else newCalls += 1;
          if (old && oldCalls <= 2) {
            await new Promise<void>((resolve) => pending.push(resolve));
            throw Object.assign(new Error("fixture"), { status: mode === "forbidden" ? 403 : 503 });
          }
          if (path.endsWith("/research-history")) return status();
          if (path.endsWith("/artifacts")) return [];
          throw new Error(path);
        },
      };
      const panel = (id: string) => <HistoryChannelStatus client={client as never} sessionId={id} />;
      let view!: ReactTestRenderer;
      await act(async () => { view = create(panel("s-1")); });
      try {
        assert.equal(pending.length, 2);
        if (mode === "switch") await act(async () => { view.update(panel("s-2")); });
        if (mode === "unmount") await act(async () => view.unmount());
        await act(async () => { pending.forEach((resolve) => resolve()); await new Promise((resolveWait) => setTimeout(resolveWait, 200)); });
        await flush();
        assert.equal(newCalls, mode === "switch" ? 2 : 0);
        assert.equal(oldCalls, mode === "recover" ? 4 : 2, `obsolete requests retried: ${mode}`);
      } finally {
        if (mode !== "unmount") await act(async () => view.unmount());
      }
    });
  }
});
