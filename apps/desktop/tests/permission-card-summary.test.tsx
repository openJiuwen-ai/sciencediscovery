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
const { afterEach, test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import type { PermissionDescription } from "@sciencediscovery/schema";
// The test runner compiles JSX with the classic runtime, so React has to be in
// scope even though the app itself uses the automatic one.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { PermissionRequest } from "../src/api/types.js";
import { formatPermissionRequest } from "../src/permission-summary.js";
import { setLanguage } from "../src/text.js";
import { EN } from "../src/text/en.js";
import { ZH } from "../src/text/zh.js";
import { PermissionCard, RefusedPermissionRow } from "../src/views/PermissionCard.js";

// The language store is module state: leave it in the default for the next test
// file the runner loads.
afterEach(() => setLanguage("zh-CN"));

function request(description: PermissionDescription | undefined, summary: string): PermissionRequest {
  return {
    action: description?.kind === "direct-host" ? "direct_code" : "code",
    createdAt: "2026-01-01T00:00:00Z",
    ...(description ? { description } : {}),
    id: "permission-1",
    resource: "workspace-code",
    state: "pending",
    summary,
  };
}

const card = (value: PermissionRequest) => renderToStaticMarkup(
  <PermissionCard busy={false} interactive onDecision={() => {}} request={value} />,
);

test("a zh-CN card says a shell request in Chinese, not the API's English sentence", () => {
  const html = card(request({ kind: "shell" }, "Run a shell script in the Session workspace"));
  assert.match(html, /在会话工作区中运行 Shell 脚本/);
  assert.doesNotMatch(html, /Run a shell script/);
});

test("an environment install card names the environment instead of its id", () => {
  const html = card(request({
    environmentId: "external-f553f5d4-5167-461e-8b2c-04a97aff123b",
    kind: "environment",
    manager: "pip",
    name: "mac-venv",
    operation: "install",
  }, "Install pip packages in named environment external-f553f5d4-5167-461e-8b2c-04a97aff123b"));
  assert.match(html, /在命名环境 mac-venv 中安装 pip 软件包/);
  assert.doesNotMatch(html, /external-f553f5d4/);
});

test("a direct-host request keeps its command and warning in Chinese", () => {
  const html = card(request({
    account: "user:1000:1000",
    command: "printf hello\nrm -rf build",
    cwd: "",
    kind: "direct-host",
    runnerId: "local",
    target: "machine:instance",
    workspaceRoot: "/data/projects/session-1/workspace",
  }, "DIRECT HOST EXECUTION: Runner local, machine:instance, account user:1000:1000"));
  assert.match(html, /直接在主机上执行/);
  assert.match(html, /不会隔离文件系统、进程或网络/);
  assert.match(html, /「允许同类操作」覆盖本会话内同一类命令/);
  assert.match(html, /账号 user:1000:1000/);
  // The command is the most consequential line of the card: its newline must
  // survive rendering, which needs the pre-wrap the summary used to lack.
  assert.match(html, /命令：\nprintf hello\nrm -rf build/);
  assert.doesNotMatch(html, /DIRECT HOST EXECUTION/);
});

test("the same persisted request is rendered in whichever language is in force", () => {
  const persisted = request({ kind: "shell", remoteHostAlias: "build-01" }, "Run a shell script on build-01 in the Session workspace");
  assert.match(card(persisted), /在 build-01 上的会话工作区中运行 Shell 脚本/);
  setLanguage("en");
  const english = card(persisted);
  assert.match(english, /Run a shell script on build-01 in the Session workspace/);
  assert.doesNotMatch(english, /运行 Shell 脚本/);
});

test("an unstructured request falls back to a localized action, not to English prose", () => {
  const legacy = request(undefined, "Query PubMed for BRCA1");
  const html = card({ ...legacy, action: "connector" });
  assert.match(html, /使用连接器/);
  assert.doesNotMatch(html, /Query PubMed for BRCA1/);
  // The canonical summary is still the last resort for an action this build
  // does not know, so nothing is silently dropped.
  assert.equal(formatPermissionRequest({ action: "unknown" as never, summary: "Raw summary" }), "Raw summary");
  assert.match(card({ ...legacy, action: "unknown" as never }), /Query PubMed for BRCA1/);
});

test("a tool approval card shows the command or arguments the user is approving", () => {
  const toolCall = request({ detail: "rm -rf out", kind: "tool-call", toolName: "run_shell" }, "run_shell: rm -rf out");
  // run_shell approves the fixed workspace-code resource, so the command is
  // only available as the description's detail.
  assert.match(card(toolCall), /在本会话中运行工具 run_shell\nrm -rf out/);
  const withArguments = request(
    { detail: '{"celsius": -40}', kind: "tool-call", toolName: "mcp__custom-1__to_kelvin" },
    'mcp__custom-1__to_kelvin: {"celsius": -40}',
  );
  assert.match(card(withArguments), /工具 mcp__custom-1__to_kelvin\n\{&quot;celsius&quot;: -40\}/);
  setLanguage("en");
  assert.match(card(toolCall), /Run tool run_shell in this Session\nrm -rf out/);
  assert.match(card(withArguments), /Run tool mcp__custom-1__to_kelvin in this Session\n\{&quot;celsius&quot;: -40\}/);
});

test("every description kind has Chinese and English wording", () => {
  // A kind added without copy would otherwise render as a blank line; the
  // renderer table is exhaustive by type, so this only has to prove the
  // default language is applied to all of them.
  setLanguage("en");
  assert.equal(formatPermissionRequest(request({ kind: "file-copy", fileCount: 3 }, "summary")), "Copy 3 selected files between authorized Workspaces");
  setLanguage("zh-CN");
  assert.equal(formatPermissionRequest(request({ fileCount: 3, kind: "file-copy" }, "summary")), "在已授权的工作区之间复制 3 个选中的文件");
});

/**
 * #1383: the configured allowlist is the starting policy, not a boundary. An
 * approval adds its hosts to the one execution that carries the token, and a
 * denial neither rewrites the setting nor covers the host path, which runs
 * outside the sandbox.
 */
test("a network card states the per-execution widening and that denial leaves the allowlist alone", () => {
  const description: PermissionDescription = {
    hosts: ["eutils.ncbi.nlm.nih.gov:443"],
    kind: "network",
    purpose: "Retrieve requested PubMed records.",
    runnerId: "local",
  };
  const value = { ...request(description, "Sandbox network on local"), action: "sandbox_network" as const };
  const chinese = card(value);
  assert.match(chinese, /临时加入使用该授权的那一次执行的允许域名/);
  assert.match(chinese, /不改动设置里的白名单/);
  assert.match(chinese, /拒绝只拒绝沙箱内的这条通道/);
  assert.match(chinese, /主机直执行也不受沙箱网络策略约束/);
  // The host and purpose the decision is about stay on the card.
  assert.match(chinese, /eutils\.ncbi\.nlm\.nih\.gov:443/);
  assert.match(chinese, /Retrieve requested PubMed records/);
  setLanguage("en");
  const english = card(value);
  assert.match(english, /adds these hosts to the allowed domains of the single execution/);
  assert.match(english, /without editing the configured allowlist/);
  assert.match(english, /Deny blocks only this sandbox channel/);
  assert.match(english, /direct host execution is not subject to the sandbox network policy/);
});

test("a directory card states read-only scope and that denial keeps the paths invisible", () => {
  const description: PermissionDescription = {
    kind: "directory",
    mode: "read-only",
    paths: ["/data/reports", "/data/references"],
    purpose: "Read the report the user named in the conversation.",
    runnerId: "local",
  };
  const value = { ...request(description, "Mount host directories read-only"), action: "directory" as const };
  const chinese = card(value);
  assert.match(chinese, /只读方式挂载进 local 上的沙箱/);
  assert.match(chinese, /\/data\/reports、\/data\/references/);
  assert.match(chinese, /沙箱内可读取、不可写入（写入会失败）/);
  assert.match(chinese, /本次批准不修改任何全局设置/);
  assert.match(chinese, /拒绝则保持现状：这些路径在沙箱内不可见/);
  // The store never auto-approves a directory action, so "allow matching" has
  // nothing to skip: the card offers only the two answers that exist.
  assert.match(chinese, /仅允许一次/);
  assert.match(chinese, /拒绝/);
  assert.doesNotMatch(chinese, /允许同类操作/);
  // Other actions keep the full three answers — asserted while the Chinese
  // language is still in force, before the switch below.
  const shell = card(request({ kind: "shell" }, "Run a shell script"));
  assert.match(shell, /允许同类操作/);
  setLanguage("en");
  const english = card(value);
  assert.match(english, /Mount host directories read-only into the sandbox on local/);
  assert.match(english, /readable inside the sandbox, never writable \(writes fail\)/);
  assert.match(english, /Deny keeps the status quo: these paths stay invisible to the sandbox/);
  assert.doesNotMatch(english, /Allow this kind/);
  assert.match(card(request({ kind: "shell" }, "Run a shell script")), /Allow this kind/);
});

test("a direct-host card says the sandbox network policy and its allowlist do not apply", () => {
  const description: PermissionDescription = {
    account: "user:1000:1000",
    command: "curl https://example.org",
    cwd: "",
    kind: "direct-host",
    runnerId: "local",
    target: "machine:instance",
    workspaceRoot: "/data/projects/session-1/workspace",
  };
  const value = request(description, "DIRECT HOST EXECUTION: Runner local");
  const chinese = card(value);
  assert.match(chinese, /沙箱网络模式与域名白名单对它不生效/);
  assert.match(chinese, /沙箱里刚被拒绝的主机仍可能经此通道访问/);
  setLanguage("en");
  const english = card(value);
  assert.match(english, /sandbox network mode and domain allowlist do not apply/);
  assert.match(english, /a host just denied in the sandbox may still be reached/);
});

test("every permission card offers all three answers, including a host command (#2136)", () => {
  const directHost = {
    action: "direct_code",
    createdAt: "2026-12-08T00:00:00Z",
    description: {
      account: "user:1000:1000",
      command: "gh issue edit 2136",
      cwd: "",
      kind: "direct-host",
      runnerId: "local",
      target: "machine:instance",
      workspaceRoot: "/data/projects/session-1/workspace",
    },
    id: "permission-direct",
    resource: "direct:sha256:9f2c1d",
    state: "pending",
    summary: "DIRECT HOST EXECUTION",
  } as const;
  const specialist = {
    action: "direct_code",
    createdAt: "2026-12-08T00:00:00Z",
    description: { kind: "specialist-runtime", runtime: "codex", workspaceRoot: "/data/specialists/codex-1" },
    id: "permission-specialist",
    resource: "specialist-runtime:codex-1:/data/specialists/codex-1",
    state: "pending",
    summary: "Run the specialist",
  } as const;
  const sandboxed = request({ kind: "shell" }, "Run a shell script");

  // 「允许同类操作」 is honored again: the grant covers the command's class, so
  // the card does not protest that the answer cannot keep its promise (#2136).
  for (const value of [directHost, specialist, sandboxed]) {
    const html = card(value as never);
    assert.match(html, new RegExp(ZH.permission.allowOnce));
    assert.match(html, new RegExp(ZH.permission.allowMatching));
    assert.match(html, new RegExp(ZH.permission.deny));
  }
});

test("the Full access description promises no direct-host exception (#2136)", () => {
  // The exception was removed from the backend, so the copy must not keep
  // announcing it: Always Allow means Always Allow.
  assert.doesNotMatch(ZH.composer.permissionFullDesc, /仍会每次询问/u);
  assert.doesNotMatch(EN.composer.permissionFullDesc, /still ask each time/u);
});

/** A refusal that already happened in the same turn, with the structured
 *  description the product sends today. */
function refused(id: string, description: PermissionDescription): PermissionRequest {
  return { ...request(description, "refused in this turn"), decidedAt: "2026-01-01T00:00:10Z", decision: "denied", id, state: "denied" };
}

const SHELL: PermissionDescription = { kind: "shell" };
const DIRECT_HOST: PermissionDescription = {
  account: "user:1000:1000",
  command: "printf hello",
  cwd: "",
  kind: "direct-host",
  runnerId: "local",
  target: "machine:instance",
  workspaceRoot: "/data/projects/session-1/workspace",
};

test("a repeated ask says which request it is, and a first one says nothing", () => {
  const first = renderToStaticMarkup(
    <PermissionCard busy={false} interactive onDecision={() => {}} request={request(SHELL, "Run a shell script")} />,
  );
  assert.doesNotMatch(first, /次请求/u);
  const second = renderToStaticMarkup(
    <PermissionCard busy={false} count={2} interactive onDecision={() => {}} request={request(SHELL, "Run a shell script")} />,
  );
  assert.match(second, /<span class="permission-count">第 2 次请求：<\/span>/u);
});

test("the refusals of a turn are one folded line, not three buttons again", () => {
  const html = renderToStaticMarkup(
    <RefusedPermissionRow requests={[refused("permission-a", SHELL), refused("permission-b", DIRECT_HOST)]} />,
  );
  assert.match(html, /class="permission-refused"/u);
  assert.match(html, /本回合已拒绝（2 次请求）/u);
  // Each refusal still names the ask it was about.
  assert.match(html, /Shell/u);
  assert.match(html, /workspace-code/u);
  // A direct-host refusal is a sentence plus a command: the newline the sentence
  // introduces it with has to survive the row, or a multi-line script reads as one
  // command (#1599 review F3).
  assert.match(html, /命令：\n/);
  // The row is a record: it offers no decision.
  assert.doesNotMatch(html, /<button/u);

  setLanguage("en");
  const english = renderToStaticMarkup(<RefusedPermissionRow requests={[refused("permission-a", SHELL)]} />);
  assert.match(english, /Refused this turn \(1 request\)/u);

  assert.equal(renderToStaticMarkup(<RefusedPermissionRow requests={[]} />), "");
});

test("PTC approval summarizes read-only access and groups all tools in closed details", () => {
  const tools = Array.from({ length: 32 }, (_, i) => `${["arxiv", "pubmed", "chembl", "other"][i % 4]}:read_${i}`);
  const approval: PermissionRequest = {
    ...request({
      kind: "ptc", tools, command: "MY_TOKEN=[REDACTED] python query.py", cwd: "papers",
      sandbox: "none", subagentId: "researcher", truncated: true,
    }, "Short fallback"),
    action: "connector", resource: "ptc:batch",
  };
  for (const language of ["zh-CN", "en"] as const) {
    setLanguage(language);
    const html = card(approval);
    const [visible, details] = html.split("<details><summary>");
    assert.ok(visible && details);
    assert.match(visible, language === "en" ? /Allow the script to query research databases/ : /允许脚本查询科研数据库吗/);
    assert.match(visible, language === "en" ? /Read-only access to 4 sources.*for this run only/ : /只读访问.*4 个数据源，仅限本次运行/);
    assert.match(visible, /arXiv.*PubMed.*ChEMBL/);
    assert.match(visible, language === "en" ? /without a sandbox.*external data sources/ : /无沙箱隔离.*外部数据源/);
    assert.doesNotMatch(visible, /networking is disabled|沙箱禁网|API/);
    assert.doesNotMatch(visible, /read_|papers|MY_TOKEN|PTC|run_shell|researcher/);
    assert.match(details, /researcher/);
    assert.match(details, language === "en" ? /API enforces.*permissions and limits/ : /API.*权限和额度/);
    assert.doesNotMatch(details, /stays in the sandbox|仍在沙箱内/);
    assert.match(details, language === "en" ? /32 tools/ : /32 个工具/);
    assert.match(details, language === "en" ? /Command \(truncated\)/ : /命令（已截断）/);
    assert.match(details, /MY_TOKEN=\[REDACTED\] python query\.py/);
    assert.match(details, /papers/);
    const refused = renderToStaticMarkup(<RefusedPermissionRow requests={[approval]} />);
    assert.match(refused, /researcher/);
    assert.doesNotMatch(refused, /sandbox|沙箱|run_shell/i);
    const rows = [...details.matchAll(/<div><dt>([^<]+)<\/dt><dd>(.*?)<\/dd><\/div>/gu)];
    assert.deepEqual(rows.map(row => row[1]), ["arXiv", "PubMed", "ChEMBL", "other"]);
    for (const [i, row] of rows.entries()) {
      assert.deepEqual([...String(row[2]).matchAll(/<code>([^<]+)<\/code>/gu)].map(match => match[1]),
        tools.filter((_, index) => index % 4 === i));
    }
  }
});

test("Sandboxed PTC cards disclose external queries before expansion without implying host execution", () => {
  for (const language of ["zh-CN", "en"] as const) {
    setLanguage(language);
    for (const sandbox of ["bubblewrap", "seatbelt"] as const) {
      const approval = request({ kind: "ptc", sandbox, tools: ["pubmed:search"], command: "python query.py" }, "Fallback");
      const html = card({ ...approval, action: "connector" });
      const [visible, details] = html.split("<details><summary>");
      assert.ok(visible && details);
      assert.match(visible, language === "en" ? /Read-only access to PubMed for this run only/ : /只读访问 PubMed，仅限本次运行/);
      assert.match(visible, language === "en"
        ? /external data sources even when sandbox networking is disabled/
        : /即使沙箱禁网.*外部数据源/);
      assert.doesNotMatch(visible, /API|pubmed:search|python query/);
      assert.doesNotMatch(html, /without a sandbox|无沙箱隔离|Subagent|子代理/i);
      assert.match(details, language === "en" ? /stays in the sandbox.*network policy does not apply.*API/ : /仍在沙箱内.*API.*不受沙箱网络策略限制/);
      assert.doesNotMatch(html, /arXiv|ChEMBL|truncated|已截断|工作目录|Working directory/);
      assert.match(details, language === "en" ? /1 tool\)/ : /1 个工具/);
      assert.match(details, /pubmed:search/);
    }
  }
});

test("Invalid PTC keys keep the connector fallback and never show a partial grant", () => {
  const approval = request({ kind: "ptc", sandbox: "none", tools: ["pubmed:search", "broken"], command: "hidden" }, "Fallback");
  const html = card({ ...approval, action: "connector" });
  assert.match(html, /使用连接器/);
  assert.doesNotMatch(html, /PubMed|hidden|ptc-permission/);
});

test("direct-host immediate submission is disclosed before approval", () => {
  const html = card(request({ kind: "direct-host", command: "gh pr list", account: "user", cwd: ".",
    runnerId: "local", target: "instance", workspaceRoot: "/project", executeAfterApproval: true }, "host"));
  assert.match(html, /gh 仅匹配完全相同的命令和提交方式|For gh, only the exact command and submission mode match/);
  assert.match(html, /批准后将立即执行一次|Approval immediately runs this command once/);
  assert.doesNotMatch(html, /批准不会执行命令|Approval does not execute/);
});
