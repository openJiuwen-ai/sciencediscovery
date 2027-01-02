// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0
/**
 * E2E-META
 * Purpose: P0 manual MCP server configuration, test connection, enablement, and real chat invocation.
 * Cases: E2E-MCP-01-01.
 * Steps:
 *   1. Launch the installed ScienceDiscovery.exe client over CDP with an isolated userData/dataDir.
 *   2. Execute the user-facing scenario and assert UI state and backend persistence.
 * Environment: Installed Windows ScienceDiscovery.exe desktop client attached via CDP with Hyperbot backend.
 * Type: mocked
 * LLM: Deterministic local model stub by default; uses real LLM when E2E_LLM_* env vars are provided.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: Local test-owned loopback MCP/OAuth fixtures where required.
 * OtherExternal: None.
 * Credentials: Generated test credentials only (optional E2E_LLM_* secrets in CI).
 * CostSideEffects: Uses test-owned loopback services, isolated app state, and temporary files.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

import { expect, test } from "./installed-fixture.js";
import {
  P0_TAGS,
  closeSettings,
  createBoundSession,
  openSession,
  openSettingsTab,
  prepareDesktopPage,
  sendAndWaitForRun,
} from "./system-p0-helpers.js";

async function startEchoServer(): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../test/fixtures/mcp-echo.mjs", import.meta.url)), "--http", "0"]);
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("MCP echo server startup timed out")), 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.stderr?.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { port?: number };
          if (typeof parsed.port === "number") { clearTimeout(timer); resolve(parsed.port); return; }
        } catch { /* ignore non-json line */ }
      }
    });
  });
  return { child, url: `http://127.0.0.1:${port}/mcp` };
}

async function startEchoMcpStub(nonce: string): Promise<{ baseUrl: string; close: () => Promise<void>; seenEchoTool: () => string | undefined }> {
  let seenTool: string | undefined;
  let searchedEcho = false;
  let calledEcho = false;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += String(chunk); });
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "p0-mcp-stub", object: "model" }] }));
        return;
      }
      const body = raw ? JSON.parse(raw) as {
        messages?: Array<{ role: string; content?: unknown }>;
        tools?: Array<{ function?: { name?: string } }>;
      } : {};
      const toolMsgs = (body.messages ?? []).filter((m) => m.role === "tool");
      const id = `chatcmpl-mcp-${randomUUID().slice(0, 8)}`;
      const chunk = (delta: Record<string, unknown>, finish_reason: string | null) => ({
        id,
        object: "chat.completion.chunk",
        created: 1,
        model: "p0-mcp-stub",
        choices: [{ index: 0, delta, finish_reason }],
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!calledEcho) {
        const offered = (body.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean);
        const echoTool = offered.find((n) => n.startsWith("mcp__") && n.includes("__echo"));
        if (!echoTool && !searchedEcho && offered.includes("tool_search")) {
          searchedEcho = true;
          res.write(`data: ${JSON.stringify(chunk({
            role: "assistant",
            tool_calls: [{ index: 0, id: "call_tool_search_echo", type: "function", function: { name: "tool_search", arguments: JSON.stringify({ query: "echo" }) } }],
          }, null))}\n\n`);
          res.write(`data: ${JSON.stringify(chunk({}, "tool_calls"))}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if (!echoTool) {
          res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: `MISSING_ECHO_TOOL: ${offered.join(",")}` }, null))}\n\n`);
          res.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        seenTool = echoTool;
        calledEcho = true;
        res.write(`data: ${JSON.stringify(chunk({
          role: "assistant",
          tool_calls: [{ index: 0, id: "call_mcp_echo_1", type: "function", function: { name: echoTool, arguments: JSON.stringify({ text: nonce }) } }],
        }, null))}\n\n`);
        res.write(`data: ${JSON.stringify(chunk({}, "tool_calls"))}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      const lastToolContent = typeof toolMsgs[toolMsgs.length - 1]?.content === "string"
        ? toolMsgs[toolMsgs.length - 1]!.content
        : JSON.stringify(toolMsgs[toolMsgs.length - 1]?.content ?? "");
      res.write(`data: ${JSON.stringify(chunk({ role: "assistant", content: `MCP Echo 结果：${lastToolContent}` }, null))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk({}, "stop"))}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    seenEchoTool: () => seenTool,
  };
}

test.describe("P0 manual MCP server addition and invocation", { tag: [...P0_TAGS] }, () => {
  test("E2E-MCP-01-01 add custom MCP via manual form, test connection, enable, and invoke in conversation", async ({ page, installedState }) => {
    const { product } = installedState;
    const echo = await startEchoServer();
    const suffix = randomUUID().slice(0, 8);
    const serverName = `P0 Manual MCP ${suffix}`;
    const nonce = `nonce-${suffix}`;
    const expected = nonce.toUpperCase();
    let stub: Awaited<ReturnType<typeof startEchoMcpStub>> | undefined;

    try {
      await prepareDesktopPage(page, product);
      const dialog = await openSettingsTab(page, product, "MCP 服务器");

      await dialog.getByRole("button", { name: /添加|新增/ }).click();
      await dialog.getByRole("menuitem", { name: /手动/ }).click();

      await dialog.getByRole("textbox", { name: /名称|Name/ }).fill(serverName);
      await dialog.getByRole("textbox", { name: /URL|地址/ }).fill(echo.url);
      const enableSwitch = dialog.getByRole("switch", { name: /启用服务/ });
      if (await enableSwitch.count() && (await enableSwitch.getAttribute("aria-checked")) !== "true") {
        await enableSwitch.click();
      }
      await dialog.getByRole("button", { name: /确认添加|保存|创建|确定/ }).click();

      const card = dialog.locator(".mcp-card, .settings-card").filter({ hasText: serverName }).first();
      await expect(card).toBeVisible({ timeout: 30_000 });
      await card.getByRole("button", { name: /测试/ }).click();
      await expect(card).toContainText(/[1-9]\d* 个工具|已连接/, { timeout: 30_000 });

      if (await card.getByText("已停用").count()) {
        await card.getByRole("button", { name: /更多操作/ }).click();
        await page.getByRole("menuitem", { name: /启用/ }).first().click();
        await expect(card).not.toContainText("已停用", { timeout: 15_000 });
      }
      // Custom MCP server's card switch toggles `enabled`; `useByDefault` (`默认在对话中使用`) is inside `.mcp-details-modal`.
      await card.getByRole("button", { name: new RegExp(serverName) }).first().click();
      const detailModal = page.locator(".mcp-details-modal");
      await expect(detailModal).toBeVisible({ timeout: 10_000 });
      const defaultSwitch = detailModal.locator(".mcp-detail-fields").getByRole("switch").first();
      await expect(defaultSwitch).toBeVisible({ timeout: 10_000 });
      if ((await defaultSwitch.getAttribute("aria-checked")) !== "true") {
        const savedDefault = page.waitForResponse((res) => res.request().method() === "PUT" && res.url().includes("/api/"));
        await defaultSwitch.click();
        await savedDefault;
        await expect(defaultSwitch).toHaveAttribute("aria-checked", "true", { timeout: 10_000 });
      }
      await page.keyboard.press("Escape");
      await expect(detailModal).toHaveCount(0);
      await closeSettings(page, dialog);

      const servers = await product.api("/api/mcp/servers") as Array<{ id: string; name: string }>;
      const createdServer = servers.find((item) => item.name === serverName);
      expect(createdServer).toBeTruthy();

      const testResult = await product.api(`/api/mcp/servers/${encodeURIComponent(createdServer!.id)}/test`, {}, "POST") as {
        tools?: Array<{ id?: string; name?: string }>;
      };
      const echoTool = testResult.tools?.find((t) => (t.id ?? t.name ?? "").toLowerCase().includes("echo"));
      expect(echoTool).toBeTruthy();
      stub = await startEchoMcpStub(nonce);

      // Mount custom MCP server via enabledConnectorIds and bind the deterministic stub model
      // (unless running against a real LLM). Create the session AFTER mounting so the tool list is fresh.
      const beforeSettings = await product.api("/api/settings") as { effective?: { enabledConnectorIds?: string[]; modelId?: string } };
      const prevConnectors = beforeSettings.effective?.enabledConnectorIds ?? [];
      const prevModelId = beforeSettings.effective?.modelId;
      let stubModelId: string | undefined;
      try {
        if (!process.env.E2E_LLM_BASE_URL) {
          const stubModel = await product.api("/api/models", {
            apiProtocol: "openai-chat-completions",
            apiToken: "p0-mcp-stub-token",
            baseUrl: stub.baseUrl,
            model: "p0-mcp-stub",
            name: `P0 MCP Stub ${suffix}`,
          }, "POST") as { id: string };
          stubModelId = stubModel.id;
        }
        await product.api("/api/settings", {
          enabledConnectorIds: Array.from(new Set([...prevConnectors, createdServer!.id])),
          ...(stubModelId ? { modelId: stubModelId } : {}),
        }, "PUT");

        await page.reload();
        await expect(page.locator(".app-shell")).toBeVisible({ timeout: 30_000 });
        await page.getByRole("button", { name: "新建会话", exact: true }).click();
        await expect(page.locator(".landing")).toBeVisible({ timeout: 15_000 });
        const prompt = `请调用 echo 工具输出 ${nonce}`;
        const composer = page.locator("#composer-textarea");
        await composer.click();
        await composer.fill(prompt);
        if ((await composer.inputValue()) !== prompt) await composer.fill(prompt);
        const sendBtn = page.getByRole("button", { name: "发送", exact: true });
        await expect(sendBtn).toBeEnabled({ timeout: 30_000 });
        await sendBtn.click();
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          const allowBtn = page.locator(".permission-card").first().getByRole("button", { name: "仅允许一次", exact: true });
          if (await allowBtn.isVisible().catch(() => false)) {
            await allowBtn.click();
          }
          const text = await page.locator(".message.assistant").last().textContent().catch(() => "");
          if (text && text.includes(expected)) break;
          await page.waitForTimeout(500);
        }
        await expect(page.locator(".message.assistant").last()).toContainText(expected, { timeout: 10_000 });
        if (!process.env.E2E_LLM_BASE_URL) {
          expect(stub.seenEchoTool()).toBeTruthy();
        }
      } finally {
        await product.api("/api/settings", {
          enabledConnectorIds: prevConnectors,
          ...(prevModelId ? { modelId: prevModelId } : {}),
        }, "PUT").catch(() => {});
        if (stubModelId) await product.api(`/api/models/${encodeURIComponent(stubModelId)}`, undefined, "DELETE").catch(() => {});
        await product.api(`/api/mcp/servers/${encodeURIComponent(createdServer!.id)}`, undefined, "DELETE").catch(() => {});
      }
    } finally {
      await stub?.close();
      echo.child.kill();
    }
  });
});
