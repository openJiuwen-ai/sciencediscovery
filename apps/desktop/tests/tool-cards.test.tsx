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

// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";

import { createTest } from "../../../test/support/tagged/compat.mjs";
import type { ApiClient } from "../src/api/client.js";
import type { PermissionRequest, ToolTrace } from "../src/api/types.js";
import { setLanguage, TEXT } from "../src/text.js";
import { PermissionCard } from "../src/views/PermissionCard.js";
import { ToolCard } from "../src/views/ToolCard.js";
import { ToolDetail } from "../src/views/ToolDetail.js";

const { describe, it } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

/**
 * A client that fails loudly. The cards must not read anything on their own —
 * the tool result is fetched when the card is opened, and a static render never
 * opens one — so any call reaching here is a bug in the card, not in the test.
 */
const client = new Proxy({} as ApiClient, {
  get: () => () => Promise.reject(new Error("the card made a request it should not have")),
});

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(node);
}

function trace(overrides: Partial<ToolTrace> = {}): ToolTrace {
  return { id: "c1", name: "run_python", status: "completed", ...overrides };
}

function card(props: Partial<Parameters<typeof ToolCard>[0]> = {}): string {
  return render(
    <ToolCard
      authorized={false}
      client={client}
      sessionId="s1"
      trace={trace()}
      {...props}
    />,
  );
}

describe("a tool call says what happened in its summary", () => {
  it("names the tool while it runs and says it was called once it is done", () => {
    assert.match(card({ trace: trace({ status: "running" }) }), /run_python/);
    assert.match(card(), new RegExp(TEXT.conversation.toolCompleted("run_python")));
    assert.match(card({ trace: trace({ status: "failed" }) }), new RegExp(TEXT.conversation.toolFailed("run_python")));
  });

  it("describes search and listing from their real arguments and retains the tool identity", () => {
    setLanguage("zh-CN");
    assert.match(card({ trace: trace({ name: "web_search", args: { query: "免疫细胞图谱" } }) }), /搜索网页：免疫细胞图谱/);
    assert.match(card({ trace: trace({ name: "List_files", args: { path: "data" } }) }), /列出文件：data/);
    assert.match(card({ trace: trace({ name: "web_search", input: JSON.stringify({ query: "真实参数" }) }) }), /搜索网页：真实参数/);
    // A completed record may replace the started args with an empty object while
    // the serialized input still holds them; the label has to read the same
    // source the input fold does.
    assert.match(card({ trace: trace({ name: "web_search", args: {}, input: JSON.stringify({ query: "空参数真实值" }) }) }), /搜索网页：空参数真实值/);
    assert.match(card({ trace: trace({ name: "web_search", input: "plain command" }) }), /搜索网页/);
    assert.match(card({ trace: trace({ name: "List_files", args: { path: "." } }) }), /列出工作区文件/);
    assert.match(card({ trace: trace({ name: "List_files" }) }), /title="List_files"/);
    assert.doesNotMatch(card({ trace: trace({ name: "List_files" }) }), /查看技能/);
    assert.match(card({ trace: trace({ name: "web_search", status: "failed" }) }), new RegExp(TEXT.conversation.toolFailed(TEXT.conversation.searchAction(""))));
  });

  it("localizes readable actions and preserves truthful unknown-tool fallbacks", () => {
    setLanguage("en");
    try {
      assert.match(card({ trace: trace({ name: "web_search", args: { query: "immune atlas" }, status: "running" }) }), /Search the web: immune atlas/);
      assert.match(card({ trace: trace({ name: "List_files" }) }), /List workspace files/);
      assert.match(card({ trace: trace({ name: "custom_tool", summary: "do not turn output into an action" }) }), /Called custom_tool/);
      assert.doesNotMatch(card({ trace: trace({ name: "custom_tool", summary: "do not turn output into an action" }) }), /Search the web/);
    } finally { setLanguage("zh-CN"); }
  });

  it("labels every card as a tool call", () => {
    assert.match(card(), new RegExp(TEXT.conversation.toolCall));
  });

  it("mentions an authorization only when one covered the call", () => {
    assert.doesNotMatch(card(), new RegExp(TEXT.conversation.authorized));
    assert.match(card({ authorized: true }), new RegExp(TEXT.conversation.authorized));
  });

  it("shows the input it was given", () => {
    assert.match(card({ trace: trace({ args: { code: "print(1)" } }) }), /print\(1\)/);
  });
});

describe("a card with no result yet says which of the three reasons it is", () => {
  it("says the tool is running, not that it produced nothing", () => {
    const html = card({ trace: trace({ status: "running" }) });
    assert.match(html, new RegExp(TEXT.conversation.toolRunning));
    assert.doesNotMatch(html, new RegExp(TEXT.conversation.noOutput));
  });

  it("says the result is still loading when a substream is named", () => {
    const html = card({ trace: trace({ outputStream: "tool-c1" }) });
    assert.match(html, new RegExp(TEXT.conversation.loadingResult));
    assert.doesNotMatch(html, new RegExp(TEXT.conversation.noOutput));
  });

  it("says the tool finished without output when there is nowhere to read from", () => {
    assert.match(card(), new RegExp(TEXT.conversation.noOutput));
  });

  it("splits an inline result into sections rather than showing it as one blob", () => {
    const html = card({ trace: trace({ output: "stdout: 3\nstderr: wobble" }) });
    assert.match(html, /stdout/);
    assert.match(html, /stderr/);
    assert.doesNotMatch(html, new RegExp(TEXT.conversation.noOutput));
  });

  it("reports an inline result and a truncation note together", () => {
    const html = card({ trace: trace({ output: "stdout: 3", outputTruncated: true }) });
    assert.match(html, new RegExp(TEXT.conversation.outputTruncated));
  });
});

describe("a tool call's input and result are tiles, not another row of folds", () => {
  it("draws each block as a labeled code tile", () => {
    // One more click to read the result the card was opened for is the thing
    // the handoff removes: the tiles are open by construction.
    const html = card({ trace: trace({ args: { command: "ls -l" }, output: "stdout: a\nstderr: b" }) });
    assert.match(html, /class="tool-io-code-text"/);
    // The plural `tool-io-sections` is the card's own body; the singular class
    // was the nested fold that is gone.
    assert.doesNotMatch(html, /tool-io-section"/);
    assert.match(html, /ls -l/);
    assert.match(html, /stdout/);
    assert.match(html, /stderr/);
  });

  it("makes a tile a door to the panel when one is wired", () => {
    const html = card({
      onOpenTool: () => undefined,
      trace: trace({ id: "c9", name: "run_python", output: "stdout: 3" }),
    });
    assert.match(html, /role="button"/);
    assert.match(html, new RegExp(TEXT.conversation.openInPanel));
  });

  it("leaves the tiles plain where there is no panel to open", () => {
    const html = card({ trace: trace({ output: "stdout: 3" }) });
    assert.doesNotMatch(html, /role="button"/);
    assert.doesNotMatch(html, new RegExp(TEXT.conversation.openInPanel));
  });
});

describe("a tool result's runner and egress diagnostics follow the UI language", () => {
  it("shows Chinese instead of the producers' English sentences", () => {
    setLanguage("zh-CN");
    try {
      const html = card({
        trace: trace({
          status: "failed",
          output: "example.org:443 is not in the sandbox network allowed domains\nTunnel connection failed: 403 Forbidden",
        }),
      });
      assert.match(html, /沙箱网络拒绝访问 example\.org:443/);
      assert.match(html, /代理隧道连接失败：403 Forbidden/);
      assert.doesNotMatch(html, /is not in the sandbox network allowed domains|Tunnel connection failed/);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("shows a localized runner timeout in Chinese", () => {
    setLanguage("zh-CN");
    try {
      const html = card({
        trace: trace({ name: "run_shell", status: "failed", output: "Shell execution timed out after 5000 ms" }),
      });
      assert.match(html, /工具执行已超过 5 秒/);
      assert.doesNotMatch(html, /Shell execution timed out after 5000 ms/);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("localizes a diagnostic that arrives under a runner section marker", () => {
    setLanguage("zh-CN");
    try {
      const html = card({
        trace: trace({
          status: "failed",
          output: "stdout: started\nstderr: example.org:443 is not in the sandbox network allowed domains",
        }),
      });
      assert.match(html, /沙箱网络拒绝访问 example\.org:443/);
      assert.match(html, /started/);
      assert.doesNotMatch(html, /is not in the sandbox network allowed domains/);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("keeps the producer's English wording in an English UI", () => {
    setLanguage("en");
    const output = "Tunnel connection failed: 403 Forbidden\nShell execution timed out after 5000 ms";
    try {
      const html = card({ trace: trace({ status: "failed", output }) });
      assert.match(html, /Tunnel connection failed: 403 Forbidden/);
      assert.match(html, /Shell execution timed out after 5000 ms/);
      assert.doesNotMatch(html, /代理隧道连接失败|工具执行已超过/);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("shows the none-mode policy diagnostic in Chinese inside the run_shell result card", () => {
    setLanguage("zh-CN");
    try {
      const instruction = "sandbox network access is disabled for this execution, so the DNS-style failure is the sandbox policy blocking outbound access, not a DNS problem. If the command needs network access, call request_sandbox_network with the exact hosts it requires and retry in a new run_shell call with the returned network_authorization_id.";
      const output = `${JSON.stringify({
        executionId: "probe", state: "completed", outcome: "command-failed", exitCode: 6, networkPolicy: "none",
        diagnostic: { code: "SANDBOX_NETWORK_DISABLED", instruction },
      })}\nstdout:\nstderr:\ncurl: (6) Could not resolve host: arxiv.org\n`;
      const html = card({ trace: trace({ name: "run_shell", status: "completed", output }) });
      assert.match(html, /本次执行已关闭沙箱网络访问/);
      assert.match(html, /request_sandbox_network/);
      assert.match(html, /curl: \(6\) Could not resolve host: arxiv\.org/);
      assert.doesNotMatch(html, /not a DNS problem/);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("keeps the producer's English none-mode policy diagnosis in an English UI", () => {
    setLanguage("en");
    const instruction = "sandbox network access is disabled for this execution, so the DNS-style failure is the sandbox policy blocking outbound access, not a DNS problem. If the command needs network access, call request_sandbox_network with the exact hosts it requires and retry in a new run_shell call with the returned network_authorization_id.";
    const output = `${JSON.stringify({
      executionId: "probe", state: "completed", outcome: "command-failed", exitCode: 6, networkPolicy: "none",
      diagnostic: { code: "SANDBOX_NETWORK_DISABLED", instruction },
    })}\nstdout:\nstderr:\ncurl: (6) Could not resolve host: arxiv.org\n`;
    try {
      const html = card({ trace: trace({ name: "run_shell", status: "completed", output }) });
      assert.match(html, /not a DNS problem/);
      assert.doesNotMatch(html, /本次执行已关闭沙箱网络访问/);
    } finally {
      setLanguage("zh-CN");
    }
  });
});

describe("a run_shell command's card separates its exit from a tool failure", () => {
  const shellEnvelope = {
    executionId: "shell:1",
    state: "completed",
    outcome: "command-failed",
    exitCode: 1,
    networkPolicy: "open",
    createdFiles: [],
    modifiedFiles: [],
    writable_roots: ["/Users/alice/project/workspace"],
    recovery: { schemaVersion: 1, capability: "unknown", reason: "NOT_REPORTED" },
    instruction: "The command ran to completion and exited non-zero. That is the command's own result, not an execution failure.",
  };
  const shellOutput = [
    JSON.stringify(shellEnvelope),
    "stdout:",
    "stderr:",
    "Traceback (most recent call last):",
    "ModuleNotFoundError: No module named 'pptx'",
  ].join("\n");
  const commandFailed = trace({
    details: { outcome: "command-failed", exitCode: 1 },
    name: "run_shell",
    output: shellOutput,
    status: "failed",
  });

  it("shows the non-zero exit instead of call failed and hides the envelope and host paths", () => {
    setLanguage("en");
    try {
      const html = card({ trace: commandFailed });
      assert.match(html, /run_shell \(exit 1\)/);
      assert.match(html, /Exit code/);
      assert.doesNotMatch(html, /Call failed/);
      assert.doesNotMatch(html, /writable_roots|executionId|NOT_REPORTED|not an execution failure|\/Users\/alice/);
      assert.equal((html.match(/ModuleNotFoundError/g) ?? []).length, 1);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("uses the localized exit wording in Chinese", () => {
    setLanguage("zh-CN");
    const html = card({ trace: commandFailed });
    assert.match(html, /run_shell（退出码 1）/);
    assert.match(html, /退出码/);
    assert.doesNotMatch(html, /调用失败/);
    assert.doesNotMatch(html, /writable_roots|executionId|NOT_REPORTED/);
  });

  it("keeps the call-failed wording for a real shell tool failure", () => {
    setLanguage("zh-CN");
    const html = card({
      trace: trace({
        details: { outcome: "infrastructure-failed" },
        name: "run_shell",
        output: "Shell execution timed out after 5000 ms",
        status: "failed",
      }),
    });
    assert.match(html, new RegExp(TEXT.conversation.toolFailed("run_shell")));
    assert.doesNotMatch(html, /退出码/);
  });

  it("shows network-denied hosts and guidance without leaking internals", () => {
    setLanguage("en");
    try {
      const instruction = "Request the complete host set before a new execution";
      const topLevelInstruction = "The command exited 0, but the sandbox refused at least one outbound host, so its output may be incomplete. Inspect networkDeniedHosts and networkPermission before trusting the result.";
      const output = [
        JSON.stringify({
          executionId: "shell:net",
          state: "completed",
          outcome: "network-denied",
          exitCode: 0,
          networkPolicy: "domain-allowlist",
          networkDeniedHosts: ["blocked.example:443"],
          networkPermission: {
            state: "blocked",
            hosts: ["blocked.example:443"],
            blockedHosts: [{ host: "blocked.example:443", reason: "not approved" }],
            authorizationId: "one-use-secret-token",
            instruction,
          },
          writable_roots: ["/Users/alice/workspace"],
          recovery: { schemaVersion: 1, capability: "unknown", reason: "NOT_REPORTED" },
          instruction: topLevelInstruction,
        }),
        "stdout:",
        "partial",
        "stderr:",
      ].join("\n");
      const html = card({
        trace: trace({
          name: "run_shell",
          details: { outcome: "network-denied", exitCode: 0 },
          output,
          status: "failed",
        }),
      });
      assert.match(html, /Blocked hosts/);
      assert.match(html, /blocked\.example:443 \(not approved\)/);
      assert.match(html, /Request the complete host set before a new execution/);
      assert.match(html, /partial/);
      assert.doesNotMatch(html, /one-use-secret-token|authorizationId|writable_roots|executionId|NOT_REPORTED|Inspect networkDeniedHosts|\/Users\/alice/);
    } finally {
      setLanguage("zh-CN");
    }
  });

  it("leaves another tool's JSON result exactly as it arrived", () => {
    setLanguage("en");
    try {
      const output = JSON.stringify({
        executionId: "shell:1431",
        exitCode: 0,
        id: "timer-1",
        state: "completed",
      });
      const html = card({ trace: trace({ name: "timer_create", status: "completed", output }) });
      assert.match(html, /executionId/);
      assert.match(html, /shell:1431/);
      assert.doesNotMatch(html, /Exit code/);
    } finally {
      setLanguage("zh-CN");
    }
  });
});

describe("the panel shows the block the reader pressed", () => {
  it("draws the full text with the same label and no second door", () => {
    const html = render(
      <ToolDetail
        detail={{
          content: "the whole output\nsecond line",
          id: "result",
          label: TEXT.conversation.toolOutput,
          name: "run_python",
          status: "completed",
          toolId: "c1",
        }}
      />,
    );
    assert.match(html, /class="tool-io-code-text"/);
    assert.match(html, /the whole output\nsecond line/);
    assert.match(html, new RegExp(TEXT.conversation.toolOutput));
    assert.doesNotMatch(html, /role="button"/);
    assert.doesNotMatch(html, new RegExp(TEXT.conversation.openInPanel));
  });
});

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    action: "sandbox",
    createdAt: "2026-10-20T00:00:00.000Z",
    id: "p1",
    resource: "python:run",
    state: "pending",
    summary: "运行一段代码",
    toolCallId: "c1",
    ...overrides,
  };
}

function permission(props: Partial<Parameters<typeof PermissionCard>[0]> = {}): string {
  return render(
    <PermissionCard
      busy={false}
      interactive
      onDecision={() => undefined}
      request={request()}
      {...props}
    />,
  );
}

describe("a pending authorization offers exactly three answers", () => {
  it("shows the ask, the resource and all three buttons", () => {
    const html = permission();
    assert.match(html, new RegExp(TEXT.permission.authorizationTitle));
    assert.match(html, /运行一段代码/);
    assert.match(html, /python:run/);
    for (const label of [TEXT.permission.allowOnce, TEXT.permission.allowMatching, TEXT.permission.deny]) {
      assert.match(html, new RegExp(label));
    }
  });

  it("keeps the request's own identifiers in the detail fold", () => {
    const html = permission();
    assert.match(html, /c1/);
    assert.match(html, new RegExp(TEXT.permission.toolCall));
  });

  it("leaves the buttons live while a decision can still be made", () => {
    assert.doesNotMatch(permission(), /disabled/);
  });

  it("disables them while one is in flight, and once the run is over", () => {
    assert.match(permission({ busy: true }), /disabled/);
    assert.match(permission({ interactive: false }), /disabled/);
  });

  it("renders nothing at all once the request has been answered", () => {
    assert.equal(permission({ request: request({ state: "denied" }) }), "");
    assert.equal(permission({ request: request({ state: "allowed" }) }), "");
  });
});
