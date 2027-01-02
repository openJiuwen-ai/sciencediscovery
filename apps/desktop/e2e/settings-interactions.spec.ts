/**
 * E2E-META
 * Purpose: Exercise the Desktop settings interactions journey against the deterministic API fixture.
 * Steps:
 *   1. Open the Desktop browser entry and drive the user-facing interaction.
 *   2. Assert the resulting UI state and fixture-side request or persistence effect.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks.
 * Type: mocked
 * LLM: none; model behavior is deterministic fixture data.
 * WebSearch: none
 * PaperSources: none
 * MCP: deterministic fixture responses only where the journey requires them.
 * OtherExternal: none
 * Credentials: none
 * CostSideEffects: none
 */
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
 * The settings pages as write paths, not as first paints.
 *
 * `settings-screens.test.tsx` proves what each pane looks like before any data
 * arrives. These cases press the controls: a form that forgets to send a field,
 * a toggle that writes the wrong record, or a save that stays open after the
 * server refused it would all pass that static render and fail here.
 */
import { expect, test as base, type Locator, type Page } from "@playwright/test";

import { createJourneyReporter, type JourneyReporter } from "../../../test/helpers/journey-report.ts";

import { LOCALE_STORAGE_KEY } from "../src/state/storage.js";
import {
  TOKEN,
  TOKEN_STORAGE_KEY,
  installMockApi,
  type JsonRecord,
  type ModelRecord,
  type Mock,
} from "./fixtures.js";

const test = base.extend<{ journey: JourneyReporter }>({
  journey: async ({ page }, use, info) => {
    const reporter = createJourneyReporter(page, info);
    try {
      await use(reporter);
    } finally {
      await reporter.finalize();
    }
  },
});

const MODELS: ModelRecord[] = [
  { id: "model-1", model: "qwen-max", name: "Qwen Max", providerId: "provider-1" },
];

function specialist(over: JsonRecord = {}): JsonRecord {
  return {
    builtIn: false,
    connectorIds: [],
    createdAt: "2026-10-01T08:00:00.000Z",
    description: "读晶体结构",
    enabled: true,
    enabledSkillIds: [],
    id: "specialist-1",
    instructions: "先读结构，再回答。",
    name: "晶体专家",
    updatedAt: "2026-10-01T08:00:00.000Z",
    ...over,
  };
}

function mcpServer(over: JsonRecord = {}): JsonRecord {
  return {
    args: [],
    authMode: "headers",
    checkedAt: "2026-10-01T08:00:00.000Z",
    command: "",
    cwd: "",
    description: "检索外部文献",
    durationMs: 4,
    enabled: true,
    env: {},
    headers: {},
    id: "mcp-1",
    name: "检索服务",
    oauth: { clientId: "", clientMetadataUrl: "", clientSecret: null, scope: "" },
    sourceId: "custom-1",
    status: "ready",
    timeoutSeconds: 30,
    tools: [{ id: "search", name: "search" }],
    transport: "http",
    url: "https://mcp.example/sse",
    ...over,
  };
}

function skill(over: JsonRecord = {}): JsonRecord {
  return {
    currentRevision: 1,
    // The version the package declared in SKILL.md; the card prints it as `v…`
    // and falls back to 第 N 版 only when it is missing.
    declaredVersion: "1.0.0",
    description: "按 DOI 检索文献",
    diagnostics: [],
    hash: "hash-1",
    id: "skill-1",
    name: "文献检索",
    readOnly: true,
    resourceSummary: { bytes: 10, files: 2, kinds: {} },
    source: "built-in",
    ...over,
  };
}

async function openSettings(page: Page, group: string, settingsLabel = "设置"): Promise<Locator> {
  await page.goto("/");
  await page.getByRole("button", { name: settingsLabel, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: settingsLabel });
  await expect(dialog).toBeVisible();
  const capability = group === "MCP 服务器" || group === "MCP servers" ? "MCP"
    : group === "技能" || group === "Skills" || group === "专家" || group === "Specialists" ? group : null;
  if (capability !== null) {
    await page.locator(".rail").getByRole("button", { name: capability, exact: true }).click();
  } else {
    await dialog.getByRole("button", { name: group, exact: true }).click();
  }
  return dialog;
}

function writeCall(mock: Mock, method: string, path: string | RegExp): Record<string, unknown> | undefined {
  const match = (entry: { path: string }) => (
    typeof path === "string" ? entry.path === path : path.test(entry.path)
  );
  const call = mock.calls.find((entry) => entry.method === method && match(entry));
  return call?.body === undefined ? undefined : JSON.parse(call.body) as Record<string, unknown>;
}

/** The last write of a route, for a pane that rewrites the same object as the
 *  reader moves through its fields. */
function lastWriteCall(mock: Mock, method: string, path: string | RegExp) {
  const match = (entry: { path: string }) => (
    typeof path === "string" ? entry.path === path : path.test(entry.path)
  );
  const call = [...mock.calls].reverse().find((entry) => entry.method === method && match(entry));
  return call?.body === undefined ? undefined : JSON.parse(call.body) as Record<string, unknown>;
}

/** The writes that would leave a provider or a model behind.
 *
 *  The draft probe and the model listing are POSTs under `/api/providers` that
 *  save nothing, so they are not writes here: what a closed dialog must not
 *  leave is a provider record, a provider update or a profile. Asserting on
 *  the recorded calls — rather than only on the visible rows — is what catches
 *  a write that the catalog refresh happens to hide. */
function providerOrModelWrites(mock: Mock) {
  return mock.calls.filter((call) => {
    if (call.method === "GET") return false;
    if (call.path === "/api/providers") return true;
    if (call.path === "/api/providers/preview-models" || call.path === "/api/providers/test-connection") return false;
    return /^\/api\/providers\/[^/]+(\/models)?$/u.test(call.path);
  });
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test.describe("专家", () => {
  const data = (over: JsonRecord = {}) => ({ connectors: [{ displayName: "PubMed", id: "connector-1", trustLevel: "bundled" }], skills: [skill()], specialists: [specialist(over)] });
  const editor = (page: Page, name = "编辑专家") => page.getByRole("region", { name, exact: true });
  const detail = (page: Page) => page.getByRole("region", { name: "专家详情", exact: true });
  const openDetail = async (page: Page, name = "晶体专家") => {
    await page.getByRole("button", { name: `查看专家「${name}」`, exact: true }).click();
    await expect(detail(page)).toBeVisible();
  };

  test("create a specialist on a full page, discard a draft, then persist examples", async ({ page, journey }) => {
    const mock = await installMockApi(page);
    const settings = await openSettings(page, "专家");
    const form = editor(page, "新增专家");
    await journey.step("1. Discard a new full-page draft", "Cancel returns to the catalog without creating a record.", async () => {
      await settings.getByRole("button", { name: "新增专家", exact: true }).click();
      await form.getByLabel("专家名称", { exact: true }).fill("discard");
      await form.getByRole("button", { name: "取消", exact: true }).click();
      expect(writeCall(mock, "POST", "/api/specialists")).toBeUndefined();
    });
    await journey.step("2. Create with a prompt example", "The saved detail has the example and the catalog shows its new card.", async () => {
      await settings.getByRole("button", { name: "新增专家", exact: true }).click();
      await expect(form.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
      await form.getByLabel("专家名称", { exact: true }).fill("新建测试专家");
      await form.getByLabel("描述", { exact: true }).fill("检查数据");
      await form.getByLabel("指令", { exact: true }).fill("报告异常及证据。");
      await expect(form.getByRole("radio", { name: /使用全部能力/u })).toBeChecked();
      await form.getByRole("button", { name: /配置提问示例/u }).click();
      await form.getByLabel("提问示例 1", { exact: true }).fill("检查这个数据集");
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await expect(detail(page)).toContainText("检查这个数据集");
      // The mode is written explicitly, and an untouched runtime is omitted so
      // the stored object keeps it.
      const created = writeCall(mock, "POST", "/api/specialists");
      expect(created).toMatchObject({ capabilityAccess: "all", name: "新建测试专家", promptExamples: ["检查这个数据集"], instructions: "报告异常及证据。", enabledSkillIds: [], connectorIds: [] });
      expect(created && "runtime" in created).toBe(false);
      await detail(page).getByRole("button", { name: "返回", exact: true }).click();
      await expect(settings.locator(".specialist-card")).toHaveCount(1);
    });
  });

  test("drawer cancellation preserves the draft and confirmation configures separate skills and MCP", async ({ page, journey }) => {
    const mock = await installMockApi(page, data());
    await openSettings(page, "专家"); await openDetail(page);
    await detail(page).getByRole("button", { name: "编辑", exact: true }).click();
    const form = editor(page);
    await journey.step("1. Cancel a capability selection", "Unconfirmed checkboxes do not change the editor.", async () => {
      await form.getByRole("radio", { name: /指定可用能力/u }).click();
      await form.getByRole("button", { name: /配置技能/u }).click();
      const drawer = page.getByRole("dialog", { name: "配置技能", exact: true });
      await expect(drawer.getByRole("tab")).toHaveText(["全部技能", "我的技能", "官方技能"]);
      await drawer.getByRole("checkbox", { name: /文献检索/u }).check();
      await drawer.getByRole("button", { name: "取消", exact: true }).click();
      // Nothing was confirmed, so the editor still lists no skill. A specific
      // selection with nothing listed stays saveable and is written as specific,
      // so the empty state is explained instead of blocking 保存.
      await expect(form.getByText(/未选择任何技能或 MCP 服务/u)).toBeVisible();
      await form.getByRole("button", { name: /配置技能/u }).click();
      await expect(drawer.getByRole("checkbox", { name: /文献检索/u })).not.toBeChecked();
      await drawer.getByRole("checkbox", { name: /文献检索/u }).check();
      await drawer.getByRole("button", { name: "确定", exact: true }).click();
    });
    await journey.step("2. Apply MCP and an external runtime", "Saved capabilities and runtime match the explicit draft.", async () => {
      await form.getByRole("button", { name: /配置 MCP 服务/u }).click();
      const drawer = page.getByRole("dialog", { name: "配置 MCP 服务", exact: true });
      await expect(drawer.getByRole("tab")).toHaveText(["全部 MCP", "我的 MCP", "官方 MCP"]);
      await drawer.getByRole("checkbox", { name: "PubMed", exact: true }).check();
      await drawer.getByRole("button", { name: "确定", exact: true }).click();
      await form.getByLabel("运行配置", { exact: true }).selectOption("codex");
      await form.getByLabel("模型", { exact: true }).fill("test-model");
      await form.getByRole("button", { name: "保存", exact: true }).click();
      const saved = writeCall(mock, "PUT", "/api/specialists/specialist-1");
      expect(saved).toMatchObject({ capabilityAccess: "specific", enabledSkillIds: ["skill-1"], connectorIds: ["connector-1"], runtime: { kind: "codex", model: "test-model" } });
      await expect(detail(page)).toContainText("PubMed");
    });
  });

  test("keeps an explicit specific selection with nothing listed", async ({ page, journey }) => {
    const mock = await installMockApi(page, data({ capabilityAccess: "specific" }));
    await openSettings(page, "专家"); await openDetail(page);
    await journey.step("1. Reopen a specific role that lists nothing", "The stored mode survives instead of collapsing to full access.", async () => {
      await detail(page).getByRole("button", { name: "编辑", exact: true }).click();
      const form = editor(page);
      await expect(form.getByRole("radio", { name: /指定可用能力/u })).toBeChecked();
      await expect(form.getByRole("radio", { name: /使用全部能力/u })).not.toBeChecked();
      await form.getByLabel("描述", { exact: true }).fill("只使用自己的来源");
      await form.getByRole("button", { name: "保存", exact: true }).click();
      const saved = writeCall(mock, "PUT", "/api/specialists/specialist-1");
      expect(saved).toMatchObject({ capabilityAccess: "specific", connectorIds: [], enabledSkillIds: [] });
      expect(saved && "runtime" in saved).toBe(false);
      await expect(detail(page)).toContainText("只使用自己的来源");
      // The page the user lands on must read the saved mode too: the list and
      // the detail used to infer "all capabilities" from the empty lists.
      await expect(detail(page).getByText("不使用能力", { exact: true })).toBeVisible();
      await expect(detail(page)).toContainText("未选择任何技能或 MCP 服务：该专家将不使用这些能力。");
      await expect(detail(page)).not.toContainText("使用主智能体的全部技能和连接器");
    });
  });

  test("a refused save retains all fields and retry succeeds", async ({ page, journey }) => {
    const options = { ...data(), fail: { message: "name already exists", method: "PUT", path: "/api/specialists/specialist-1", status: 400 } };
    await installMockApi(page, options); await openSettings(page, "专家"); await openDetail(page);
    await detail(page).getByRole("button", { name: "编辑", exact: true }).click();
    const form = editor(page);
    await journey.step("1. Observe a refused save", "The error stays beside an intact editable draft.", async () => {
      await form.getByLabel("专家名称", { exact: true }).fill("重复的专家");
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await expect(form.getByRole("alert")).toContainText("name already exists");
      await expect(form.getByLabel("专家名称", { exact: true })).toHaveValue("重复的专家");
    });
    await journey.step("2. Retry the same draft", "A successful retry opens the saved detail.", async () => {
      options.fail.path = "/not-this-request";
      await form.getByRole("button", { name: "点击重试", exact: true }).click();
      await expect(detail(page)).toContainText("重复的专家");
    });
  });

  test("custom cards use Try and Delete while editing is in details", async ({ page, journey }) => {
    const mock = await installMockApi(page, data()); const settings = await openSettings(page, "专家");
    await journey.step("1. Edit from details", "Custom edits are available in the detail header.", async () => {
      await openDetail(page); await detail(page).getByRole("button", { name: "编辑", exact: true }).click();
      const form = editor(page); await form.getByLabel("专家名称", { exact: true }).fill("晶体专家改");
      await form.getByRole("button", { name: "保存", exact: true }).click();
      // A legacy record stores no mode: the form writes the one it resolved,
      // and a name-only edit does not rewrite the untouched runtime.
      const renamed = writeCall(mock, "PUT", "/api/specialists/specialist-1");
      expect(renamed).toMatchObject({ capabilityAccess: "all", name: "晶体专家改" });
      expect(renamed && "runtime" in renamed).toBe(false);
      await detail(page).getByRole("button", { name: "「晶体专家改」的操作", exact: true }).click();
      await detail(page).getByRole("menuitem", { name: "删除", exact: true }).click();
      const confirm = page.getByRole("dialog", { name: "删除专家「晶体专家改」？", exact: true });
      await expect(confirm).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(confirm).toBeHidden();
      await expect(detail(page)).toBeVisible();
      await detail(page).getByRole("button", { name: "返回", exact: true }).click();
    });
    await journey.step("2. Cancel then confirm pointer deletion", "Cancel preserves the card; confirmed deletion removes it.", async () => {
      const card = settings.locator(".specialist-card").filter({ hasText: "晶体专家改" });
      const menu = card.getByRole("button", { name: "「晶体专家改」的操作", exact: true });
      await menu.click(); await expect(card.getByRole("menuitem")).toHaveText(["去试试", "删除"]);
      await card.getByRole("menuitem", { name: "删除", exact: true }).click();
      let confirm = page.getByRole("dialog", { name: "删除专家「晶体专家改」？", exact: true });
      await confirm.getByRole("button", { name: "取消", exact: true }).last().click();
      await expect(card).toBeVisible(); await menu.click(); await card.getByRole("menuitem", { name: "删除", exact: true }).click();
      confirm = page.getByRole("dialog", { name: "删除专家「晶体专家改」？", exact: true });
      await confirm.getByRole("button", { name: "删除", exact: true }).click();
      await expect(card).toHaveCount(0);
      expect(mock.calls.some(c => c.method === "DELETE" && c.path === "/api/specialists/specialist-1")).toBe(true);
    });
  });

  test("built-in details are read-only and disabling prevents Try", async ({ page, journey }) => {
    const mock = await installMockApi(page, data({ builtIn: true, name: "内置专家" }));
    const settings = await openSettings(page, "专家");
    await journey.step("1. Inspect a read-only built-in", "No edit or delete is offered.", async () => {
      await openDetail(page, "内置专家");
      await expect(detail(page).getByRole("button", { name: "编辑", exact: true })).toHaveCount(0);
      await detail(page).getByRole("button", { name: "「内置专家」的操作", exact: true }).click();
      await expect(detail(page).getByRole("menuitem")).toHaveText(["去试试"]);
      await page.keyboard.press("Escape");
      await expect(detail(page)).toBeVisible();
      await expect(detail(page).getByRole("menu")).toHaveCount(0);
      await detail(page).getByRole("button", { name: "返回", exact: true }).click();
    });
    await journey.step("2. Disable and inspect actions", "The saved switch is off, Try is disabled, Delete is absent.", async () => {
      const card = settings.locator(".specialist-card").filter({ hasText: "内置专家" });
      await card.getByRole("switch").click(); await expect(card.getByRole("switch")).toHaveAttribute("aria-checked", "false");
      await card.getByRole("button", { name: "「内置专家」的操作", exact: true }).click();
      await expect(card.getByRole("menuitem", { name: "去试试", exact: true })).toBeDisabled();
      await expect(card.getByRole("menuitem", { name: "删除", exact: true })).toHaveCount(0);
      expect(writeCall(mock, "PUT", "/api/specialists/specialist-1")).toEqual({ enabled: false });
    });
  });

  test("a partial bulk failure reloads the rows already saved", async ({ page, journey }) => {
    await installMockApi(page, { ...data(), specialists: [specialist({ id: "custom-a", name: "先保存的专家" }), specialist({ id: "custom-b", name: "失败的专家" })], fail: { message: "Bulk save refused", method: "PUT", path: "/api/specialists/custom-b", status: 500 } });
    const settings = await openSettings(page, "专家");
    await journey.step("1. Bulk disable with a partial failure", "Saved cards refresh even though the later write failed.", async () => {
      await settings.getByRole("button", { name: "一键关闭", exact: true }).click();
      await expect(settings.getByRole("alert")).toContainText("Bulk save refused");
      await expect(settings.locator(".specialist-card").filter({ hasText: "先保存的专家" }).getByRole("switch")).toHaveAttribute("aria-checked", "false");
      await expect(settings.locator(".specialist-card").filter({ hasText: "失败的专家" }).getByRole("switch")).toHaveAttribute("aria-checked", "true");
    });
  });

  test("catalog source tabs and search filter the cards", async ({ page, journey }) => {
    await installMockApi(page, { ...data(), specialists: [specialist(), specialist({ id: "builtin", name: "内置图表专家", builtIn: true })] });
    const settings = await openSettings(page, "专家");
    await journey.step("1. Filter by source and text", "Counts describe the catalog and matching cards remain reachable.", async () => {
      await expect(settings.locator(".specialist-card")).toHaveCount(2);
      await settings.getByRole("tab", { name: /我的专家/u }).click(); await expect(settings.locator(".specialist-card")).toHaveCount(1);
      await settings.getByRole("tab", { name: /官方专家/u }).click(); await expect(settings.locator(".specialist-card")).toContainText("内置图表专家");
      await settings.getByRole("tab", { name: /全部专家/u }).click();
      await settings.getByRole("searchbox", { name: "搜索", exact: true }).fill("图表"); await expect(settings.locator(".specialist-card")).toHaveCount(1);
      await settings.getByRole("searchbox", { name: "搜索", exact: true }).fill("missing-no-match"); await expect(settings.locator(".specialist-card")).toHaveCount(0);
    });
  });

  test("a prompt example opens a new bound session without submitting a Run", async ({ page, journey }) => {
    const mock = await installMockApi(page, data({ promptExamples: ["复核这个数据集"] }));
    await openSettings(page, "专家"); await openDetail(page);
    await journey.step("1. Try a prompt example", "The composer is prefilled in a new session with the actual binding and no Run.", async () => {
      await detail(page).getByRole("button", { name: /复核这个数据集/u }).click();
      await expect(page.getByRole("dialog", { name: "设置", exact: true })).toBeHidden();
      await expect(page.locator("#composer-textarea")).toHaveValue("复核这个数据集");
      expect(mock.state.sessions.some(s => (s as JsonRecord).specialistId === "specialist-1")).toBe(true);
      expect(mock.calls.some(c => c.method === "POST" && /\/runs$/u.test(c.path))).toBe(false);
    });
  });

  test("Try reports a concurrent disable rejected by the API", async ({ page, journey }) => {
    const mock = await installMockApi(page, data());
    let attempted = false;
    await page.route("**/api/projects/*/sessions", async route => {
      if (route.request().method() !== "POST") return route.fallback();
      attempted = true;
      await route.fulfill({ status: 409, json: { error: "Specialist is disabled", code: "SPECIALIST_DISABLED" } });
    });
    const settings = await openSettings(page, "专家"); await openDetail(page);
    await journey.step("1. Refuse a trial for a disabled Specialist", "The server rejects creation and settings show a localized error.", async () => {
      await detail(page).getByRole("button", { name: "去试试", exact: true }).click();
      await expect(settings.getByRole("alert")).toHaveText(/请先启用该专家/u);
      expect(attempted).toBe(true);
      expect(mock.state.sessions.some(s => (s as JsonRecord).specialistId === "specialist-1")).toBe(false);
      await expect(settings).toBeVisible();
      expect(mock.calls.some(c => c.method === "POST" && /\/runs$/u.test(c.path))).toBe(false);
    });
  });
});


test("Skills toolbar stays right-aligned before load and after a load error", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await installMockApi(page, { skills: [skill()] });
  let respond!: () => void;
  const pending = new Promise<void>(resolve => { respond = resolve; });
  let failCatalog = true;
  await page.route("**/api/skills", async route => {
    if (!failCatalog) return route.fallback();
    await pending;
    await route.fulfill({ status: 500, json: { error: "Skills catalog could not load" } });
  });
  const dialog = await openSettings(page, "技能");
  const toolbar = dialog.locator(".settings-catalog-toolbar");
  const tabs = toolbar.getByRole("tablist");
  const addInset = () => toolbar.evaluate(element =>
    element.getBoundingClientRect().right
    - element.querySelector(".pill-button")!.getBoundingClientRect().right);

  try {
    await expect(tabs).toHaveCount(0);
    expect(Math.abs(await addInset()), "loading").toBeLessThanOrEqual(1);
  } finally {
    respond();
  }

  await expect(dialog.getByText("Skills catalog could not load", { exact: true })).toBeVisible();
  await expect(tabs).toHaveCount(0);
  expect(Math.abs(await addInset()), "load error").toBeLessThanOrEqual(1);
  failCatalog = false;
  await dialog.getByRole("button", { name: "重试", exact: true }).click();
  await expect(tabs).toBeVisible();
  expect(Math.abs(await addInset()), "after retry").toBeLessThanOrEqual(1);
});

for (const locale of [
  { id: "zh-CN", settings: "设置", skills: "技能", specialists: "专家", mcp: "MCP 服务器", bulkScope: "批量操作仅影响当前显示的自定义服务", clear: "清空搜索" },
  { id: "en", settings: "Settings", skills: "Skills", specialists: "Specialists", mcp: "MCP servers", bulkScope: "Bulk actions affect only the custom servers shown", clear: "Clear search" },
] as const) {
  test(`catalog toolbars keep search and add together at narrow widths (${locale.id})`, async ({ page }) => {
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE_STORAGE_KEY, locale.id]);
    await installMockApi(page, {
      specialists: [specialist()],
      skills: [skill()],
      mcpSources: [{ manifest: { id: "built-in-search", displayName: "Built-in search", description: "Search", tools: {} }, status: { status: "ready" } }],
    });

    await page.setViewportSize({ width: 1600, height: 900 });
    const dialog = await openSettings(page, locale.skills, locale.settings);
    for (const group of [locale.skills, locale.specialists, locale.mcp]) {
      await page.locator(".rail").getByRole("button", { name: group === "MCP 服务器" || group === "MCP servers" ? "MCP" : group, exact: true }).click();
      const toolbar = dialog.locator(".settings-catalog-toolbar");
      await expect(toolbar).toBeVisible();

      for (const width of [1600, 1100, 960, 650, 520]) {
        await page.setViewportSize({ width, height: 900 });
        const layout = await toolbar.evaluate(element => {
          const tabs = element.querySelector("[role=tablist]")!.getBoundingClientRect();
          const actions = element.querySelector(".settings-catalog-actions")!;
          const bulk = actions.querySelector(".settings-bulk")!.getBoundingClientRect();
          const search = actions.querySelector(".settings-catalog-search")!.getBoundingClientRect();
          const add = actions.querySelector(".pill-button")!.getBoundingClientRect();
          const bounds = element.getBoundingClientRect();
          const container = element.closest<HTMLElement>(".settings-group-detail.is-skill-list, .specialist-page, .mcp-settings")!;
          const containerStyle = getComputedStyle(container);
          const containerWidth = container.clientWidth - parseFloat(containerStyle.paddingLeft) - parseFloat(containerStyle.paddingRight);
          const centerY = (rect: DOMRect) => rect.y + rect.height / 2;
          return {
            containerWidth,
            tabsToActions: actions.getBoundingClientRect().top - tabs.bottom,
            tabsCenter: centerY(tabs),
            bulkCenter: centerY(bulk),
            bulkBottom: bulk.bottom,
            searchTop: search.top,
            searchCenter: centerY(search),
            addCenter: centerY(add),
            addInset: bounds.right - add.right,
            overflow: element.scrollWidth - element.clientWidth,
          };
        });
        const at = `${locale.id} / ${group} / ${width}`;
        expect(Math.abs(layout.searchCenter - layout.addCenter), at).toBeLessThanOrEqual(1);
        expect(Math.abs(layout.addInset), at).toBeLessThanOrEqual(1);
        expect(layout.overflow, at).toBeLessThanOrEqual(1);
        if (width === 1600) expect(Math.abs(layout.tabsCenter - layout.searchCenter), at).toBeLessThanOrEqual(1);
        if (layout.containerWidth <= 900) expect(layout.tabsToActions, at).toBeGreaterThanOrEqual(0);
        if (width === 520) expect(layout.containerWidth, at).toBeLessThanOrEqual(520);
        if (layout.containerWidth <= 520) {
          expect(layout.bulkBottom, at).toBeLessThanOrEqual(layout.searchTop);
        } else {
          expect(Math.abs(layout.bulkCenter - layout.searchCenter), at).toBeLessThanOrEqual(1);
        }
      }

      const search = toolbar.getByRole("searchbox");
      await search.fill("no matching entries");
      await toolbar.getByRole("button", { name: locale.clear, exact: true }).click();
      await expect(search).toHaveValue("");
      await expect(search).toBeFocused();

      const bulk = toolbar.locator(".settings-bulk");
      await expect(bulk).toBeVisible();
      if (group === locale.mcp) {
        const buttons = bulk.getByRole("button");
        await expect(buttons).toHaveCount(2);
        await expect(buttons.nth(0)).toBeDisabled();
        await expect(buttons.nth(1)).toBeDisabled();
        await expect(dialog.getByText(locale.bulkScope, { exact: false })).toBeVisible();
      }
    }
  });
}

test.describe("MCP 服务器", () => {
  const sources: JsonRecord[] = [
    {
      manifest: {
        description: "随产品提供的检索工具",
        displayName: "内置检索",
        id: "builtin-search",
        tools: { search: { description: "检索", id: "search" } },
      },
      status: { status: "ready" },
    },
  ];

  /**
   * E2E-META
   * Purpose: Create a custom MCP server from an empty desktop settings list.
   * Steps:
   *   1. Open the form, inspect the defaults, and cancel a draft.
   *   2. Reopen the form and save a local server, retrying after a failed write.
   *   3. Test the saved server and verify it was not selected for sessions.
   * Environment: Desktop browser with the local mocked control plane.
   * Type: mocked
   * LLM: none
   * WebSearch: none
   * PaperSources: none
   * MCP: mocked settings and connection test only
   * OtherExternal: none
   * Credentials: local fixture token only
   * CostSideEffects: in-memory browser fixture only
   */
  test("creates and tests a custom server from an empty list", async ({ page, journey }) => {
    const mock = await installMockApi(page);
    journey.scenario({ goal: "Add a custom MCP server in desktop settings", preconditions: ["Empty MCP list"] });
    const settings = await openSettings(page, "MCP 服务器");
    const create = settings.getByRole("button", { name: "新增 MCP 服务器", exact: true });
    const form = page.getByRole("dialog", { name: "新增 MCP 服务器" });
    const name = form.getByRole("textbox", { name: "名称", exact: true });
    const transport = form.getByLabel("传输方式");
    const save = form.getByRole("button", { name: "确认添加", exact: true });

    await journey.step("Open and discard a new MCP configuration", "The empty list offers a blank form with the documented defaults.", async () => {
      await expect(settings.getByText("暂无可用的内置或自定义 MCP 来源。")).toBeVisible();
      await create.click();
      await settings.getByRole("menuitem", { name: "手动填写", exact: true }).click();
      await expect(form.getByRole("switch", { name: "启用服务" })).not.toBeChecked();
      await expect(form.getByRole("spinbutton", { name: "超时（秒）" })).toHaveValue("60");
      await expect(transport).toHaveValue("http");
      await name.fill("Discarded server");
      await form.getByRole("button", { name: "取消", exact: true }).click();
      await expect(form).toBeHidden();
    });

    await journey.step("Create a local MCP server after a refused save", "The draft survives the error, and a retry creates exactly one server.", async () => {
      await create.click();
      await settings.getByRole("menuitem", { name: "手动填写", exact: true }).click();
      await expect(name).toHaveValue("");
      await name.fill("Local Echo");
      await transport.selectOption("stdio");
      await form.getByRole("textbox", { name: "命令", exact: true }).fill("node");
      const args = form.getByRole("textbox", { name: "参数", exact: true });
      const scriptPath = "/srv/my MCP server/echo.mjs";
      await args.fill(`${scriptPath}\n--quiet`);
      await page.route("**/api/mcp/servers", async (route) => {
        await route.fulfill({ status: 503, json: { error: "保存服务暂不可用" } });
      }, { times: 1 });
      await save.click();
      await expect(form.getByRole("alert")).toContainText("保存服务暂不可用");
      await expect(name).toHaveValue("Local Echo");
      await expect(args).toHaveValue(`${scriptPath}\n--quiet`);
      await save.click();
      await expect(form).toBeHidden();
      await expect(settings.locator(".settings-card").filter({ hasText: "Local Echo" })).toBeVisible();
      expect(mock.state.mcpServers).toHaveLength(1);
      expect(writeCall(mock, "POST", "/api/mcp/servers")).toMatchObject({
        args: [scriptPath, "--quiet"], command: "node", enabled: false,
        name: "Local Echo", timeoutSeconds: 60, transport: "stdio",
      });
    });

    await journey.step("Test the saved connection", "The server can be tested without changing which sources sessions use by default.", async () => {
      const card = settings.locator(".settings-card").filter({ hasText: "Local Echo" });
      await card.getByRole("button", { name: "测试", exact: true }).click();
      await expect(page.locator(".toast-info").filter({ hasText: "连接测试成功" })).toBeVisible();
      await expect(card.getByRole("switch", { name: "Local Echo · 启用服务" })).not.toBeChecked();
      expect(mock.state.mcpServers[0]?.enabled).toBe(false);
    });
  });

  test("a custom server is written whole, with its env and transport", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [mcpServer()], mcpSources: sources });
    const dialog = await openSettings(page, "MCP 服务器");

    // Custom and built-in servers share one page: the ones the user added are
    // listed first, and the product's own follow with a switch instead of
    // edit/delete, because they have no record of their own.
    await expect(dialog.locator(".settings-card").filter({ hasText: "内置检索" })).toBeVisible();

    const card = dialog.locator(".settings-card").filter({ hasText: "检索服务" });
    await card.getByRole("button", { name: "检索服务的更多操作" }).click();
    await card.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const form = page.getByRole("dialog", { name: "编辑服务器" });
    await form.getByLabel("说明", { exact: true }).fill("跑在本地");
    await form.getByLabel("传输方式").selectOption("stdio");
    await form.locator(".settings-row", { hasText: "命令" }).locator("input").fill("node");
    await form.getByRole("button", { name: "新增一项" }).click();
    await form.getByLabel("环境变量 键 1").fill("TOKEN");
    await form.getByLabel("环境变量 值 1").fill("secret");
    await form.getByRole("button", { name: "保存", exact: true }).click();

    await expect(form).toBeHidden();
    // The whole record goes on a save, not only the fields that changed: the
    // switch in it, the transport it now speaks and the secret it now carries
    // are one write.
    expect(writeCall(mock, "PUT", "/api/mcp/servers/mcp-1")).toMatchObject({
      args: [],
      command: "node",
      description: "跑在本地",
      enabled: true,
      env: { TOKEN: "secret" },
      name: "检索服务",
      transport: "stdio",
    });
  });

  test("a server can be tested from its card and stopped or started in its edit form", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [mcpServer()],
      mcpSources: sources,
    });
    const dialog = await openSettings(page, "MCP 服务器");
    const card = dialog.locator(".settings-card").filter({ hasText: "检索服务" });

    await card.getByRole("button", { name: "测试" }).click();
    await expect(page.locator(".toast-info").filter({ hasText: "连接测试成功" })).toBeVisible();
    expect(mock.calls.some((call) => call.method === "POST" && call.path === "/api/mcp/servers/mcp-1/test")).toBe(
      true,
    );

    const selection = card.getByRole("switch", { name: "检索服务 · 启用服务" });
    await expect(selection).toHaveAttribute("aria-checked", "true");
    for (const enabled of [false, true]) {
      await card.getByRole("button", { name: "检索服务的更多操作" }).click();
    await card.getByRole("menuitem", { name: "编辑", exact: true }).click();
      const form = page.getByRole("dialog", { name: "编辑服务器" });
      await form.getByRole("switch", { name: "启用服务", exact: true }).setChecked(enabled);
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await expect(form).toBeHidden();
      await expect(card.getByRole("button", { name: "检索服务的更多操作" })).toBeEnabled();
      expect(lastWriteCall(mock, "PUT", "/api/mcp/servers/mcp-1")).toMatchObject({ enabled });
      expect(mock.state.mcpServers[0]?.enabled).toBe(enabled);
      await expect(selection).toHaveAttribute("aria-checked", String(enabled));
    }
    expect(mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/settings")).toHaveLength(0);
  });

  test("default source selection survives reopening without changing permissions or service state", async ({ page }) => {
    const plugins = { "connector.builtin-search": { enabled: false, config: { mode: "fixture" } } };
    const mock = await installMockApi(page, {
      mcpServers: [mcpServer({ enabled: false, status: "disabled" })],
      mcpSources: sources,
      overrides: { plugins },
    });
    let dialog = await openSettings(page, "MCP 服务器");
    const builtin = () => dialog.getByRole("switch", { name: "内置检索 · 默认使用" });
    const details = page.getByRole("dialog", { name: "服务器详情", exact: true });
    const custom = () => details.getByRole("switch", { name: "默认使用", exact: true });
    const openCustom = async () => { await dialog.getByRole("button", { name: "查看检索服务详情", exact: true }).click(); };
    await expect(builtin()).toHaveAttribute("aria-checked", "false");
    await builtin().click();
    await expect(builtin()).toHaveAttribute("aria-checked", "true");
    await openCustom();
    await custom().click();
    await expect(custom()).toHaveAttribute("aria-checked", "true");
    expect(lastWriteCall(mock, "PUT", "/api/settings")).toMatchObject({
      enabledConnectorIds: ["web", "builtin-search", "mcp-1"], plugins,
    });
    expect(mock.state.mcpServers[0]?.enabled).toBe(false);
    expect(mock.calls.some((call) => call.method === "PUT" && call.path.startsWith("/api/mcp/servers/"))).toBe(false);

    await page.keyboard.press("Escape");
    // A fresh page reads the stored selection, including a source whose
    // permission still prohibits calls. Selection never grants permission.
    dialog = await openSettings(page, "MCP 服务器");
    await expect(builtin()).toHaveAttribute("aria-checked", "true");
    await openCustom();
    await expect(custom()).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
    await builtin().click();
    await expect(builtin()).toHaveAttribute("aria-checked", "false");
    await openCustom();
    await custom().click();
    await expect(custom()).toHaveAttribute("aria-checked", "false");
    await page.keyboard.press("Escape");
    dialog = await openSettings(page, "MCP 服务器");
    await expect(builtin()).toHaveAttribute("aria-checked", "false");
    await openCustom();
    await expect(custom()).toHaveAttribute("aria-checked", "false");
    expect(mock.state.overrides.enabledConnectorIds).toEqual(["web"]);
    expect(mock.state.overrides.plugins).toEqual(plugins);
  });

  test("bulk enablement preserves unlisted defaults and unrelated overrides", async ({ page }) => {
    const plugins = { "connector.builtin-search": { enabled: false } };
    const mock = await installMockApi(page, { mcpServers: [mcpServer({ enabled: false })], mcpSources: sources,
      overrides: { enabledConnectorIds: ["unlisted"], plugins } });
    const dialog = await openSettings(page, "MCP 服务器");
    const custom = dialog.getByRole("switch", { name: "检索服务 · 启用服务" });
    await dialog.getByRole("button", { name: "一键启用", exact: false }).click();
    await expect(custom).toBeChecked();
    await dialog.getByRole("button", { name: "一键关闭", exact: false }).click();
    await expect(custom).not.toBeChecked();
    expect(mock.state.overrides).toMatchObject({ enabledConnectorIds: ["unlisted"], plugins });
    expect(mock.calls.filter((call) => call.method === "PUT" && call.path === "/api/settings")).toHaveLength(0);
    expect(mock.state.mcpServers[0]?.enabled).toBe(false);
  });

  test("a rejected default selection keeps the saved value and allows retry", { tag: "@ui-st" }, async ({ page }) => {
    const options = {
      mcpSources: sources,
      fail: { message: "selection save refused", method: "PUT", path: "/api/settings" },
    };
    const mock = await installMockApi(page, options);
    const dialog = await openSettings(page, "MCP 服务器");
    const selection = dialog.getByRole("switch", { name: "内置检索 · 默认使用" });
    await selection.click();
    await expect(dialog.locator(".row-note.is-error")).toHaveText("selection save refused");
    await expect(selection).toHaveAttribute("aria-checked", "false");
    await expect(selection).toBeEnabled();
    expect(mock.state.overrides.enabledConnectorIds).toBeUndefined();
    options.fail.path = "/not-this-request";
    await selection.click();
    await expect(selection).toHaveAttribute("aria-checked", "true");
    await expect(dialog.locator(".row-note.is-error")).toHaveCount(0);
    expect(mock.state.overrides.enabledConnectorIds).toEqual(["web", "builtin-search"]);
  });

  test("a failed test shows the provider's own reason", async ({ page }) => {
    await installMockApi(page, {
      mcpServers: [mcpServer()],
      mcpSources: sources,
      mcpTest: "error",
    });
    const dialog = await openSettings(page, "MCP 服务器");
    const card = dialog.locator(".settings-card").filter({ hasText: "检索服务" });

    await card.getByRole("button", { name: "测试" }).click();
    await expect(page.locator(".toast")).toContainText("connection refused");
  });

  test("a blank secret key is refused before a request is made", async ({ page }) => {
    const mock = await installMockApi(page, { mcpServers: [mcpServer()], mcpSources: sources });
    const dialog = await openSettings(page, "MCP 服务器");

    const card = dialog.locator(".mcp-server-card").filter({ hasText: "检索服务" });
    await card.getByRole("button", { name: "检索服务的更多操作" }).click();
    await card.getByRole("menuitem", { name: "编辑", exact: true }).click();
    const form = page.getByRole("dialog", { name: "编辑服务器" });
    await form.getByLabel("传输方式").selectOption("stdio");
    await form.getByRole("button", { name: "新增一项" }).click();
    await form.getByRole("button", { name: "保存", exact: true }).click();

    // A keyless slot would send an environment variable with no name, so the
    // form refuses it instead of letting the server guess.
    await expect(form.locator(".row-note.is-error")).toHaveText("键不能为空。");
    expect(mock.calls.some((call) => call.method === "PUT" && call.path === "/api/mcp/servers/mcp-1")).toBe(false);
  });

  test("deleting a custom server asks first", async ({ page }) => {
    const mock = await installMockApi(page, {
      mcpServers: [mcpServer()],
      mcpSources: sources,
    });
    const dialog = await openSettings(page, "MCP 服务器");
    const card = dialog.locator(".settings-card").filter({ hasText: "检索服务" });

    await card.getByRole("button", { name: "检索服务的更多操作" }).click();
    await card.getByRole("menuitem", { name: "删除", exact: true }).click();
    const confirm = page.getByRole("dialog", { name: "删除服务器「检索服务」？" });
    // See the note on the 专家 delete case: the settings overlay covers the
    // confirmation's backdrop, so the button is activated by keyboard.
    await confirm.getByRole("button", { name: "删除" }).press("Enter");

    await expect(dialog.locator(".settings-card").filter({ hasText: "检索服务" })).toHaveCount(0);
    expect(mock.calls.some((call) => call.method === "DELETE" && call.path === "/api/mcp/servers/mcp-1")).toBe(true);
  });

  test("the explanation mark is the same control inside the MCP dialog (review 2026-11-30)", async ({ page }) => {
    // The add/edit dialog renders the same `Row` primitive, but under
    // `.mcp-config-modal > .settings-card`, with no `.settings-section`
    // ancestor. The mark's rules therefore have to be scoped to every Row, or
    // this dialog gets a bare default button and an inline explanation.
    await installMockApi(page);
    const settings = await openSettings(page, "MCP 服务器");
    await settings.getByRole("button", { name: "新增 MCP 服务器", exact: true }).click();
    await settings.getByRole("menuitem", { name: "手动填写", exact: true }).click();
    const form = page.getByRole("dialog", { name: "新增 MCP 服务器" });
    await form.getByLabel("传输方式").selectOption("stdio");

    const row = form.locator(".settings-row").filter({ hasText: "参数" });
    const mark = row.locator(".row-hint-affordance");
    await expect(mark).toBeVisible();
    const markStyle = await mark.evaluate((element) => {
      const style = getComputedStyle(element);
      return { borderRadius: style.borderRadius, cursor: style.cursor, height: style.height, width: style.width };
    });
    expect(markStyle).toEqual({ borderRadius: "50%", cursor: "help", height: "15px", width: "15px" });

    await mark.hover();
    const tooltip = form.getByRole("tooltip");
    await expect(tooltip).toBeVisible();
    const tooltipStyle = await tooltip.evaluate((element) => {
      const style = getComputedStyle(element);
      return { fontSize: style.fontSize, position: style.position };
    });
    expect(tooltipStyle).toEqual({ fontSize: "11px", position: "absolute" });
    await expect(tooltip).toContainText("每行一个参数。");
  });
});


test.describe("a row's explanation opens where it can be read", () => {
  /** Presses at the text's first padding pixel and drags across it. The padding
   *  edge is the discriminating end: an overlay that stops at the content box
   *  still takes the press there, and the selection comes back empty. */
  async function dragAcross(page: Page, tip: Locator): Promise<{ selected: string; sentence: string }> {
    const sentence = ((await tip.textContent()) ?? "").trim();
    const box = await tip.boundingBox();
    if (box === null) throw new Error("the text has no box");
    const across = box.y + box.height / 2;
    await page.mouse.move(box.x + 4, across);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 4, across, { steps: 8 });
    await page.mouse.up();
    const selected = await page.evaluate(() => window.getSelection()?.toString().trim() ?? "");
    return { selected, sentence };
  }

  const HYPERBOT_FIXTURE = {
    enabled: true,
    configured: true,
    missing: [],
    source: "file",
    hasToken: true,
    hasGatewayToken: false,
    url: "http://127.0.0.1:8787",
    modelRoute: "science-text",
    model: "deepseek-chat",
    botId: "bot-1",
    unlimitedModelTurns: false,
  };

  async function mockHyperbotPage(page: Page) {
    await installMockApi(page, { healthExtra: { hyperbotConfigured: true }, models: MODELS });
    await page.route("**/api/hyperbot/connection", (route) =>
      route.fulfill({ contentType: "application/json", json: HYPERBOT_FIXTURE, status: 200 }));
  }

  test("a mark at the bottom of the pane flips its text above the mark", async ({ page }) => {
    // #1646 review F1/F3: exercise the flip branch on a page with multiple
    // hinted rows (Hyperbot 连接) where shrinking the viewport leaves no room
    // below the lowest mark so it opens above itself.
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE_STORAGE_KEY, "zh-CN"]);
    await mockHyperbotPage(page);
    await page.setViewportSize({ width: 1280, height: 520 });
    const dialog = await openSettings(page, "Hyperbot 连接");

    const marks = dialog.locator(".row-hint-affordance");
    const count = await marks.count();
    expect(count, "the page carries hinted rows").toBeGreaterThan(0);
    const last = marks.nth(count - 1);
    const pane = dialog.locator(".settings-group-detail");
    // Put the lowest mark right against the bottom edge of the scroll container
    // so there is no room below it (the Hyperbot page has trailing controls
    // below the last mark, so scrollIntoView leaves room unless positioned).
    await last.scrollIntoViewIfNeeded();
    await pane.evaluate((el, target) => {
      const paneRect = el.getBoundingClientRect();
      const markRect = target.getBoundingClientRect();
      const room = paneRect.bottom - markRect.bottom;
      if (room > 8) el.scrollTop = Math.max(0, el.scrollTop - (room - 4));
    }, await last.elementHandle());
    const markBox = await last.boundingBox();
    if (markBox === null) throw new Error("the mark has no box");

    await last.hover();
    const tip = dialog.getByRole("tooltip");
    await expect(tip).toHaveCount(1);
    await expect(tip, "the text flipped above the mark").toHaveClass(/is-above/u);
    const tipBox = await tip.boundingBox();
    if (tipBox === null) throw new Error("the tooltip has no box");
    expect(tipBox.y + tipBox.height, "the text ends above the mark").toBeLessThanOrEqual(markBox.y);

    const paneBox = await pane.boundingBox();
    if (paneBox === null) throw new Error("the pane has no box");
    expect(tipBox.y, "and it starts inside the pane").toBeGreaterThanOrEqual(paneBox.y);
  });

  test("the pointer can travel from the mark into the text, in both directions", async ({ page }) => {
    // #1646 review F2: hover content has to be hoverable (WCAG 2.2 SC 1.4.13).
    // A single mouse.move jumps the gap; a real pointer crosses it in steps, and
    // that is what used to close the text. The text is ~183px wide, so aiming at
    // its first 40px is the easiest path there is: a strip that only met the
    // mark still lost the pointer that went past the mark's side on the way to
    // the middle or the far side of the text, which is why all three are walked
    // here, with the text below the mark and with it flipped above.
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE_STORAGE_KEY, "zh-CN"]);
    await mockHyperbotPage(page);

    type Box = { height: number; width: number; x: number; y: number };
    const aims: { at: (text: Box) => number; name: string }[] = [
      { at: (text) => text.x + 40, name: "the near side" },
      { at: (text) => text.x + text.width / 2, name: "the middle" },
      { at: (text) => text.x + text.width - 4, name: "the far side" },
    ];

    for (const viewport of [{ width: 1280, height: 720 }, { width: 1280, height: 520 }]) {
      await page.setViewportSize(viewport);
      const dialog = await openSettings(page, "Hyperbot 连接");
      const marks = dialog.locator(".row-hint-affordance");
      for (const aim of aims) {
        const last = marks.nth((await marks.count()) - 1);
        await last.scrollIntoViewIfNeeded();
        await last.hover();
        const tip = dialog.getByRole("tooltip");
        await expect(tip).toHaveCount(1);
        const markBox = await last.boundingBox();
        const tipBox = await tip.boundingBox();
        if (markBox === null || tipBox === null) throw new Error("expected boxes");
        const from = { x: markBox.x + markBox.width / 2, y: markBox.y + markBox.height / 2 };
        const to = { x: aim.at(tipBox), y: tipBox.y + tipBox.height / 2 };
        await page.mouse.move(from.x, from.y);
        await page.mouse.move(to.x, to.y, { steps: 25 });
        await expect(
          dialog.getByRole("tooltip"),
          `the pointer reached ${aim.name} of the text at ${viewport.height}px`,
        ).toHaveCount(1);

        // Escape closes the text and leaves the pane open.
        await page.keyboard.press("Escape");
        await expect(dialog.getByRole("tooltip")).toHaveCount(0);
        await expect(dialog, "Escape closed the settings dialog instead of the text").toBeVisible();
      }
    }
  });

  test("the sentence can be dragged over and copied once it is open", async ({ page }) => {
    // The hover region exists so the pointer can reach the sentence to read,
    // select and copy it (#1646 review F5). A strip that reaches the text's own
    // box takes the press that starts the selection, which is why the drag
    // starts at the padding edge and not further in.
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE_STORAGE_KEY, "zh-CN"]);
    await mockHyperbotPage(page);
    const dialog = await openSettings(page, "Hyperbot 连接");
    const marks = dialog.locator(".row-hint-affordance");
    const last = marks.nth((await marks.count()) - 1);
    await last.scrollIntoViewIfNeeded();
    await last.hover();
    const tip = dialog.getByRole("tooltip");
    await expect(tip).toHaveCount(1);
    expect(((await tip.textContent()) ?? "").trim().length, "the open text carries no sentence").toBeGreaterThan(4);

    const { selected, sentence } = await dragAcross(page, tip);
    expect(selected, "dragging across the sentence selected nothing").not.toBe("");
    expect(sentence, "the selection is not part of the sentence the drag crossed").toContain(selected);
    await expect(tip, "the drag closed the text it was selecting").toHaveCount(1);
  });

  test("the sentence can still be selected after the text was opened by a click", async ({ page }) => {
    // A click leaves focus on the mark, so the press that starts the selection
    // blurs it; a blur that closes the text deletes the sentence under the
    // pointer (#1646 review F2).
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE_STORAGE_KEY, "zh-CN"]);
    await mockHyperbotPage(page);
    const dialog = await openSettings(page, "Hyperbot 连接");
    const marks = dialog.locator(".row-hint-affordance");
    const last = marks.nth((await marks.count()) - 1);
    await last.scrollIntoViewIfNeeded();
    await last.click();
    const tip = dialog.getByRole("tooltip");
    await expect(tip, "the click did not open the text").toHaveCount(1);

    const { selected, sentence } = await dragAcross(page, tip);
    expect(selected, "the click-opened text could not be selected").not.toBe("");
    expect(sentence, "the selection is not part of the sentence the drag crossed").toContain(selected);
    await expect(tip, "the press on the sentence closed the text it was selecting").toHaveCount(1);
  });
});

test("a half-filled tool catalog cannot silently clear the saved catalog", async ({ page }) => {
  await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE_STORAGE_KEY, "en"]);
  const writes: JsonRecord[] = [];
  let status: JsonRecord = {
    enabled: true,
    configured: true,
    missing: [],
    source: "file",
    hasToken: true,
    hasGatewayToken: false,
    url: "http://127.0.0.1:8787",
    modelRoute: "science-text",
    model: "deepseek-chat",
    botId: "bot-1",
    toolCatalog: { id: "science-tools", version: "1" },
    unlimitedModelTurns: false,
  };
  await installMockApi(page, { healthExtra: { hyperbotConfigured: true }, models: MODELS });
  await page.route("**/api/hyperbot/connection", async (route) => {
    if (route.request().method() === "PUT") {
      const patch = route.request().postDataJSON() as JsonRecord;
      writes.push(patch);
      status = { ...status, toolCatalog: patch.toolCatalog };
      await route.fulfill({ contentType: "application/json", json: status, status: 200 });
      return;
    }
    await route.fulfill({ contentType: "application/json", json: status, status: 200 });
  });
  const dialog = await openSettings(page, "Hyperbot connection", "Settings");
  const idInput = dialog.getByLabel("Catalog ID");
  const versionInput = dialog.getByLabel("Catalog version");
  const save = dialog.getByRole("button", { name: "Save", exact: true });
  await expect(idInput).toHaveValue("science-tools");
  await expect(versionInput).toHaveValue("1");

  // Clearing only the version must not turn into toolCatalog: null.
  await versionInput.fill("");
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("Enter both a catalog ID and a catalog version");
  expect(writes, "no PUT may erase the saved catalog").toHaveLength(0);
  await expect(dialog.getByText("Connected", { exact: true })).toBeVisible();
  await expect(idInput).toHaveValue("science-tools");
  await expect(versionInput).toHaveValue("");

  // Restoring the version saves the complete catalog.
  await versionInput.fill("2");
  await save.click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ toolCatalog: { id: "science-tools", version: "2" } });
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  // Clearing both fields is the explicit removal.
  await idInput.fill("");
  await versionInput.fill("");
  await save.click();
  await expect.poll(() => writes.length).toBe(2);
  expect(writes[1]).toMatchObject({ toolCatalog: null });
});

test.describe("超时", () => {
  async function openTimeouts(page: Page, over: JsonRecord = {}) {
    const mock = await installMockApi(page, { models: MODELS, ...over });
    const dialog = await openSettings(page, "超时");
    return { dialog, mock };
  }

  const ORDER_NOTE = "单轮超时不能短于网关空闲超时";

  test("states the ordering rule and writes a value in milliseconds when its field is left", async ({ page }) => {
    const { dialog, mock } = await openTimeouts(page);

    // #2689: timeout row explanations stay visible directly under each title
    // instead of behind a "!" mark.
    await expect(dialog.locator(".row-hint-affordance")).toHaveCount(0);
    await expect(
      dialog.locator(".settings-row").filter({ hasText: "单轮超时" }).locator(".row-title small"),
    ).toContainText(/两者都设置时，单轮时限不短于网关空闲时限/u);

    const idle = dialog.getByRole("spinbutton", { name: "网关空闲超时" });
    // The shipped default (#1821: fifteen minutes), as the fixture reports it
    // for a data directory that never saved a setting, shown in seconds.
    await expect(idle).toHaveValue("900");
    // Nothing is written while the field still has focus: the value on screen
    // is a draft until the reader leaves it.
    await idle.fill("90");
    expect(writeCall(mock, "PUT", "/api/timeout-settings")).toBeUndefined();

    await idle.blur();
    await expect
      .poll(() => lastWriteCall(mock, "PUT", "/api/timeout-settings"))
      .toMatchObject({ gatewayIdleTimeoutMs: 90_000 });

    // The switch is not a draft at all: it writes on the press, and the value
    // it restores is one the pair still accepts — the idle limit here, not a
    // fixed 60 s the service would refuse against it.
    const unlimited = dialog.getByRole("switch", { name: "单轮超时 · 不限" });
    await expect(unlimited).toHaveAttribute("aria-checked", "true");
    await unlimited.click();
    const turn = dialog.getByRole("spinbutton", { name: "单轮超时" });
    await expect(turn).toHaveValue("90");
    await expect
      .poll(() => lastWriteCall(mock, "PUT", "/api/timeout-settings"))
      .toMatchObject({ gatewayIdleTimeoutMs: 90_000, gatewayTurnTimeoutMs: 90_000 });
    await expect(turn).not.toHaveAttribute("aria-invalid", "true");
    await expect(dialog.locator(".row-note.is-error")).toHaveCount(0);
  });

  test("a sub-second timeout can be typed through its leading zero", async ({ page }) => {
    const mock = await installMockApi(page, { models: MODELS });
    const dialog = await openSettings(page, "超时");
    const idle = dialog.getByRole("spinbutton", { name: "网关空闲超时" });

    // "0" is the first key of "0.5". Turned into a draft it means 不限, which
    // disabled the field and swallowed the rest of the number.
    await idle.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("0");
    await expect(idle).toBeEnabled();
    await expect(idle).toHaveValue("0");
    expect(writeCall(mock, "PUT", "/api/timeout-settings")).toBeUndefined();

    await page.keyboard.type(".5");
    await expect(idle).toHaveValue("0.5");
    await idle.blur();
    await expect
      .poll(() => lastWriteCall(mock, "PUT", "/api/timeout-settings"))
      .toMatchObject({ gatewayIdleTimeoutMs: 500 });
    await expect(idle).toHaveValue("0.5");

    // A zero typed on its own is refused: 不限 belongs to the switch, so the
    // field keeps what was typed and the saved value does not change.
    await idle.click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("0");
    await idle.blur();
    await expect(idle).toBeEnabled();
    await expect(dialog.locator(".row-note.is-error")).toHaveText("请输入有效的数值。");
    await expect
      .poll(() => lastWriteCall(mock, "PUT", "/api/timeout-settings"))
      .toMatchObject({ gatewayIdleTimeoutMs: 500 });
  });

  test("refuses a turn limit below the idle limit at the field, without a write", async ({ page }) => {
    const { dialog, mock } = await openTimeouts(page, {
      timeouts: { gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 60_000 },
    });

    const turn = dialog.getByRole("spinbutton", { name: "单轮超时" });
    await expect(turn).toHaveValue("60");
    await turn.fill("30");
    await turn.blur();

    // The page refuses the pair itself: the draft stays where the reader can
    // correct it, the field says why, and nothing is put on the wire.
    await expect(turn).toHaveValue("30");
    await expect(turn).toHaveAttribute("aria-invalid", "true");
    await expect(dialog.locator(".row-note.is-error")).toContainText(ORDER_NOTE);
    expect(mock.calls.some((call) => call.method === "PUT" && call.path === "/api/timeout-settings")).toBe(false);

    // Correcting the draft writes the pair and clears the mark.
    await turn.fill("240");
    await turn.blur();
    await expect
      .poll(() => lastWriteCall(mock, "PUT", "/api/timeout-settings"))
      .toMatchObject({ gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 240_000 });
    await expect(turn).not.toHaveAttribute("aria-invalid", "true");
    await expect(dialog.locator(".row-note.is-error")).toHaveCount(0);
  });

  test("keeps the reader's edits when the service refuses the write", async ({ page }) => {
    const { dialog, mock } = await openTimeouts(page, {
      failOnce: {
        message: "gatewayTurnTimeoutMs must be greater than or equal to gatewayIdleTimeoutMs when both timeouts are finite",
        method: "PUT",
        path: "/api/timeout-settings",
      },
      timeouts: { gatewayIdleTimeoutMs: 240_000, gatewayTurnTimeoutMs: 60_000 },
    });

    const idle = dialog.getByRole("spinbutton", { name: "网关空闲超时" });
    const turn = dialog.getByRole("spinbutton", { name: "单轮超时" });
    await idle.fill("30");
    await idle.blur();

    // The reader gets a sentence about their two timeouts, not the store's
    // field names, and the field the refusal names is the one marked.
    await expect(dialog.locator(".row-note.is-error")).toContainText(ORDER_NOTE);
    await expect(dialog.getByText(/gatewayTurnTimeoutMs/u)).toHaveCount(0);
    await expect(turn).toHaveAttribute("aria-invalid", "true");
    // The idle edit was not what the refusal named, so it is still theirs.
    await expect(idle).toHaveValue("30");

    // The retry carries both edits: nothing the reader changed was reverted.
    await turn.fill("240");
    await turn.blur();
    await expect
      .poll(() => lastWriteCall(mock, "PUT", "/api/timeout-settings"))
      .toMatchObject({ gatewayIdleTimeoutMs: 30_000, gatewayTurnTimeoutMs: 240_000 });
    await expect(dialog.locator(".row-note.is-error")).toHaveCount(0);
  });

  test("a click or Space keeps the explanation focus or hover opened (review 2026-11-30)", async ({ page }) => {
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE_STORAGE_KEY, "zh-CN"]);
    await installMockApi(page, { healthExtra: { hyperbotConfigured: true }, models: MODELS });
    await page.route("**/api/hyperbot/connection", (route) => route.fulfill({
      contentType: "application/json",
      json: {
        enabled: true,
        configured: true,
        missing: [],
        source: "file",
        hasToken: true,
        hasGatewayToken: false,
        url: "http://127.0.0.1:8787",
        modelRoute: "science-text",
        model: "deepseek-chat",
        botId: "bot-1",
        unlimitedModelTurns: false,
      },
      status: 200,
    }));
    const dialog = await openSettings(page, "Hyperbot 连接");
    const row = dialog.locator(".settings-row").filter({ hasText: "服务地址" });
    const mark = row.locator(".row-hint-affordance");
    const tooltip = dialog.getByRole("tooltip");

    // Hover opens it; the first click used to toggle it shut while the pointer
    // was still on the mark, because mouseenter does not fire again.
    await mark.hover();
    await expect(tooltip).toBeVisible();
    await mark.click();
    await expect(tooltip).toBeVisible();

    await page.mouse.move(4, 4);
    await expect(tooltip).toHaveCount(0);

    // Keyboard: focus opens it, and Space (a click on a focused button) must
    // keep it, not remove the sentence the reader just asked for. Blur first:
    // the click above already focused the mark, and focusing an element that
    // already has focus fires no event.
    await mark.blur();
    await mark.focus();
    await expect(tooltip).toBeVisible();
    await page.keyboard.press("Space");
    await expect(tooltip).toBeVisible();

    // Escape stays the one way to close it without moving focus.
    await page.keyboard.press("Escape");
    await expect(tooltip).toHaveCount(0);
  });

  for (const locale of [
    { id: "zh-CN", group: "超时", idle: "网关空闲超时", rule: "两者都设置时，单轮时限不短于网关空闲时限", saved: "已保存", settings: "设置", turn: "单轮超时", unlimited: "不限" },
    { id: "en", group: "Timeouts", idle: "Gateway idle timeout", rule: "When both are set, the turn limit is at least the idle limit", saved: "Saved", settings: "Settings", turn: "Turn timeout", unlimited: "Unlimited" },
  ] as const) {
    test(`the ordering note keeps its own line, and the rule stays visible under the row title (${locale.id})`, async ({ page }) => {
      await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LOCALE_STORAGE_KEY, locale.id]);
      const mock = await installMockApi(page, {
        models: MODELS,
        timeouts: { gatewayIdleTimeoutMs: 120_000, gatewayTurnTimeoutMs: 0 },
      });
      await page.setViewportSize({ width: 1280, height: 900 });
      const dialog = await openSettings(page, locale.group, locale.settings);
      // #2689: timeout row explanations stay visible directly under each title
      // without a "!" mark.
      await expect(dialog.locator(".row-hint-affordance")).toHaveCount(0);
      const labelledRow = dialog.locator(".settings-row").filter({ hasText: locale.turn });
      const subtitle = labelledRow.locator(".row-title small");
      await expect(subtitle).toBeVisible();
      await expect(subtitle).toContainText(locale.rule);

      // The turn limit starts unlimited; turning it off seeds the idle limit,
      // and a shorter value produces the note under the row.
      await dialog.getByRole("switch", { name: `${locale.turn} · ${locale.unlimited}` }).click();
      const turn = dialog.getByRole("spinbutton", { name: locale.turn });
      await expect(turn).toHaveValue("120");
      await expect(dialog.locator(".settings-detail-meta")).toContainText(locale.saved);
      await turn.fill("30");
      await turn.blur();
      await expect(turn).toHaveAttribute("aria-invalid", "true");

      const row = dialog.locator(".settings-row").filter({ hasText: locale.turn });
      const title = row.locator(".row-title");
      const note = row.locator(".row-note.is-error");
      await expect(note).toBeVisible();
      expect(writeCall(mock, "PUT", "/api/timeout-settings")).toMatchObject({ gatewayTurnTimeoutMs: 120_000 });

      for (const width of [1280, 960]) {
        await page.setViewportSize({ width, height: 900 });
        const [titleBox, noteBox] = await Promise.all([title.boundingBox(), note.boundingBox()]);
        if (titleBox === null || noteBox === null) {
          throw new Error(`${locale.id}@${width}: expected label and note boxes`);
        }
        // The note is a line under the row's label, not text across it.
        expect(noteBox.y, `${locale.id}@${width}: note is not under the label`).toBeGreaterThanOrEqual(
          titleBox.y + titleBox.height - 1,
        );
        // And the row itself does not overflow horizontally.
        const overflow = await row.evaluate((element) => element.scrollWidth - element.clientWidth);
        expect(overflow, `${locale.id}@${width}: row overflows`).toBeLessThanOrEqual(1);
      }

      // And the timestamp from the seed write no longer describes this draft.
      await expect(dialog.locator(".settings-detail-meta")).not.toContainText(locale.saved);
    });
  }

  test("a refused write says why and keeps the draft", async ({ page }) => {
    const { dialog } = await openTimeouts(page, {
      fail: { message: "quota exceeded", method: "PUT", path: "/api/timeout-settings" },
    });

    const idle = dialog.getByRole("spinbutton", { name: "网关空闲超时" });
    await idle.fill("90");
    await idle.blur();

    await expect(dialog.locator(".row-note.is-error")).toHaveText("quota exceeded");
    // A failure the page cannot attribute keeps the draft visible with the
    // reason beside it, instead of silently restoring the stored values.
    await expect(idle).toHaveValue("90");
  });

  test("leaving a pane keeps what was written, because there is no draft to drop", async ({ page }) => {
    const { dialog } = await openTimeouts(page);

    const idle = dialog.getByRole("spinbutton", { name: "网关空闲超时" });
    await idle.fill("90");
    await idle.blur();
    await expect(idle).toHaveValue("90");

    await dialog.getByRole("button", { name: "通用", exact: true }).click();
    await dialog.getByRole("button", { name: "超时", exact: true }).click();

    await expect(dialog.getByRole("spinbutton", { name: "网关空闲超时" })).toHaveValue("90");
  });
});

test.describe("设置对话框", () => {
  test("Escape and the rail's 会话 both leave it, and 设置 opens it again", async ({ page }) => {
    await installMockApi(page, { models: MODELS });
    await page.goto("/");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "设置" });
    await expect(dialog).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: "设置", exact: true }).click();
    await expect(dialog).toBeVisible();
    // The surface covers the whole window, so there is no corner of backdrop
    // left to click and no close control of its own: the rail's 会话 is the
    // pointer's way out, and Escape the keyboard's.
    await expect(dialog.getByRole("button", { name: "关闭" })).toHaveCount(0);
    await page.getByRole("button", { name: "会话", exact: true }).click();
    await expect(dialog).toBeHidden();
  });

  test("a category folds without losing the pane on screen", async ({ page }) => {
    await installMockApi(page, { models: MODELS });
    const dialog = await openSettings(page, "模型");

    const category = dialog.getByRole("button", { name: "智能", exact: true });
    await expect(dialog.getByRole("button", { name: "模型", exact: true })).toBeVisible();
    await category.click();
    await expect(dialog.getByRole("button", { name: "模型", exact: true })).toBeHidden();
    await category.click();
    await expect(dialog.getByRole("button", { name: "模型", exact: true })).toBeVisible();
    await expect(dialog.locator(".model-row")).toHaveCount(1);
  });

  test("there is no footer to save or close with, because every pane writes on its press", async ({ page }) => {
    await installMockApi(page, { models: MODELS });
    const dialog = await openSettings(page, "模型");

    // A shared 保存 could only ever be disabled, and 保存并关闭 would be a
    // second way out of a dialog that already has two.
    await expect(dialog.getByRole("button", { name: "保存", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "保存并关闭" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "关闭" })).toHaveCount(0);

    // Every pane has already written what the reader did, so leaving needs no
    // confirmation step of its own.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
});

test.describe("技能", () => {
  const skills = [
    skill(),
    skill({ description: "画分子图", id: "skill-2", name: "分子绘图", resourceSummary: { bytes: 4, files: 3, kinds: {} } }),
  ];

  test("JiuwenSwarm built-in and local switches work without ScienceDiscovery skills", async ({ page }, testInfo) => {
    await installMockApi(page, {
      models: MODELS,
      jiuwenSwarmSkills: [
        { name: "xlsx", description: "Read spreadsheets", enabled: true, source: "builtin" },
        { name: "local-tool", description: "A local skill", enabled: false, source: "local" },
      ],
    });
    let dialog: Locator;
    await test.step("1. Open skills and identify JiuwenSwarm sources", async () => {
      dialog = await openSettings(page, "技能");
      await expect(dialog.locator(".settings-card")).toHaveCount(2);
      await expect(dialog.locator(".settings-card").filter({ hasText: "xlsx" })).toContainText("内置");
      await expect(dialog.locator(".settings-card").filter({ hasText: "local-tool" })).toContainText("外部");
      await expect(dialog.getByRole("switch", { name: "启用或停用「xlsx」" })).toHaveAttribute("aria-checked", "true");
      await expect(dialog.getByRole("switch", { name: "启用或停用「local-tool」" })).toHaveAttribute("aria-checked", "false");
    });
    await test.step("2. Disable the built-in and enable the local skill", async () => {
      await dialog.getByRole("switch", { name: "启用或停用「xlsx」" }).click();
      await expect(dialog.getByRole("switch", { name: "启用或停用「xlsx」" })).toHaveAttribute("aria-checked", "false");
      await dialog.getByRole("switch", { name: "启用或停用「local-tool」" }).click();
      await expect(dialog.getByRole("switch", { name: "启用或停用「local-tool」" })).toHaveAttribute("aria-checked", "true");
      await page.screenshot({ path: testInfo.outputPath("jiuwenswarm-skills.png") });
    });
    await test.step("3. Reload and verify both saved switches", async () => {
      await page.reload();
      dialog = await openSettings(page, "技能");
      await expect(dialog.getByRole("switch", { name: "启用或停用「xlsx」" })).toHaveAttribute("aria-checked", "false");
      await expect(dialog.getByRole("switch", { name: "启用或停用「local-tool」" })).toHaveAttribute("aria-checked", "true");
    });
  });

  test("a bulk press moves every row before the write answers", async ({ page }, testInfo) => {
    const catalog = Array.from({ length: 4 }, (_, index) => skill({
      description: `A catalog skill ${index + 1}`,
      id: `skill-${index + 1}`,
      name: `技能 ${index + 1}`,
    }));
    const mock = await installMockApi(page, {
      // The write is held open: what the page shows while it is in flight is
      // the thing the press promises, not something the answer painted.
      hold: { method: "PUT", path: "/api/jiuwenswarm/skills-batch" },
      models: MODELS,
      skills: catalog,
      jiuwenSwarmSkills: [
        ...catalog.map((entry) => ({
          description: entry.description,
          enabled: true,
          name: entry.id,
          skillId: entry.id,
          source: "sciencediscovery",
        })),
        { name: "xlsx", description: "Read spreadsheets", enabled: true, source: "builtin" },
        { name: "pdf", description: "Read papers", enabled: true, source: "builtin" },
      ],
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    const dialog = await openSettings(page, "技能");
    await expect(dialog.locator(".settings-card")).toHaveCount(6);
    await expect(dialog.getByRole("switch", { checked: true })).toHaveCount(6);
    // The whole list is in the shot: a screenshot of a scrolled pane would
    // say "every switch moved" while showing a few rows.
    await expect(dialog.locator(".settings-card").last()).toBeInViewport();

    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();

    // Still before the batch answers: every switch and tag already reads Off,
    // both bulk buttons are busy, and no row accepts a second writable press.
    await expect(dialog.getByRole("switch", { checked: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "一键启用", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "一键关闭", exact: true })).toBeDisabled();
    await expect(dialog.locator(".switch:disabled")).toHaveCount(6);
    await dialog.locator(".settings-group-detail").screenshot({
      animations: "disabled",
      path: testInfo.outputPath("disable-all-in-flight.png"),
    });

    mock.release();
    await expect(dialog.getByRole("button", { name: "一键关闭", exact: true })).toBeEnabled();
    await expect(dialog.getByRole("switch", { checked: true })).toHaveCount(0);
  });

  test("same-named skills use separate switches and bulk actions include built-ins", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      skills: [skill({ id: "xlsx", name: "SD spreadsheets" })],
      jiuwenSwarmSkills: [
        { name: "xlsx", description: "Native spreadsheets", enabled: true, source: "builtin" },
        { name: "sciencediscovery-xlsx", skillId: "xlsx", description: "Imported spreadsheets", enabled: true, source: "sciencediscovery" },
      ],
    });
    const dialog = await openSettings(page, "技能");
    await expect(dialog.locator(".settings-card")).toHaveCount(2);
    await dialog.getByRole("switch", { name: "启用或停用「xlsx」", exact: true }).click();
    await expect(dialog.getByRole("switch", { name: "启用或停用「xlsx」", exact: true })).toHaveAttribute("aria-checked", "false");
    await expect(dialog.getByRole("switch", { name: "启用或停用「SD spreadsheets」", exact: true })).toHaveAttribute("aria-checked", "true");
    expect(writeCall(mock, "PUT", /^\/api\/jiuwenswarm\/skills\/xlsx$/u)).toEqual({ enabled: false });
    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();
    await expect(dialog.getByRole("switch", { checked: true })).toHaveCount(0);
    // One write for both rows, not one per skill: the catalog row brings the
    // JiuwenSwarm name it is installed as, and the built-in its own name.
    expect(writeCall(mock, "PUT", "/api/jiuwenswarm/skills-batch")).toMatchObject({
      enabled: false,
      targets: [{ name: "sciencediscovery-xlsx", skillId: "xlsx" }, { name: "xlsx" }],
    });
    expect(mock.calls.some((call) => call.path.includes("skills-by-id"))).toBe(false);
    await dialog.getByRole("button", { name: "一键启用", exact: true }).click();
    await expect(dialog.getByRole("switch", { checked: true })).toHaveCount(2);
    expect(lastWriteCall(mock, "PUT", "/api/jiuwenswarm/skills-batch")).toMatchObject({ enabled: true });
  });

  test("a refused built-in switch keeps its saved state and reports the failure", async ({ page }, testInfo) => {
    const mock = await installMockApi(page, {
      models: MODELS, skills, skillBatchFailures: ["xlsx"], skillToggleFailures: ["xlsx"],
      jiuwenSwarmSkills: [{ name: "xlsx", description: "Native spreadsheets", enabled: true, source: "builtin" }],
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    const dialog = await openSettings(page, "技能");
    await expect(dialog.locator(".settings-card")).toHaveCount(3);
    await dialog.getByRole("button", { name: "一键关闭", exact: true }).click();
    // The bulk answer is per target: only the refused row reports, and it is
    // back at the value the server still holds while the rest moved.
    await expect(dialog.getByRole("switch", { name: "启用或停用「xlsx」", exact: true })).toHaveAttribute("aria-checked", "true");
    await expect(dialog).toContainText("xlsx: Skill switch failed");
    await expect(dialog.getByRole("switch", { name: "启用或停用「分子绘图」", exact: true })).toHaveAttribute("aria-checked", "false");
    await expect(dialog.getByRole("switch", { name: "启用或停用「文献检索」", exact: true })).toHaveAttribute("aria-checked", "false");
    expect(writeCall(mock, "PUT", "/api/jiuwenswarm/skills-batch")).toMatchObject({ enabled: false });
    await dialog.locator(".settings-group-detail").screenshot({
      animations: "disabled",
      path: testInfo.outputPath("bulk-refused-row.png"),
    });
    await dialog.getByRole("switch", { name: "启用或停用「xlsx」", exact: true }).click();
    await expect(dialog).toContainText("Skill switch failed");
    await expect(dialog.getByRole("switch", { name: "启用或停用「xlsx」", exact: true })).toBeChecked();
    await dialog.locator(".settings-group-detail").screenshot({
      animations: "disabled",
      path: testInfo.outputPath("single-switch-refused.png"),
    });
  });

  test("a bundled skill defaults on and its first disable survives a reload", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      jiuwenSwarmSkills: [{ skillId: "skill-1", name: "skill-1", description: "", enabled: true, source: "sciencediscovery" }],
      skills,
    });
    const dialog = await openSettings(page, "技能");

    const card = dialog.locator(".settings-card").filter({ hasText: "分子绘图" });
    await expect(card.getByRole("switch", { name: "启用或停用「分子绘图」" })).toHaveAttribute("aria-checked", "true");
    await card.getByRole("switch", { name: "启用或停用「分子绘图」" }).click();
    await expect(card.getByRole("switch", { name: "启用或停用「分子绘图」" })).toHaveAttribute("aria-checked", "false");

    expect(writeCall(mock, "PUT", /^\/api\/jiuwenswarm\/skills-by-id\/skill-2$/u)).toEqual({ enabled: false });
    expect(mock.state.jiuwenSwarmSkills.find((skill) => skill.skillId === "skill-2")?.enabled).toBe(false);
    expect(mock.calls.some((call) => call.method === "PUT" && /\/projects\/[^/]+\/settings$/u.test(call.path))).toBe(false);

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.reload();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const reopened = page.getByRole("dialog", { name: "设置" });
    await page.locator(".rail").getByRole("button", { name: "技能", exact: true }).click();
    await expect(reopened.getByRole("switch", { name: "启用或停用「分子绘图」" })).toHaveAttribute("aria-checked", "false");
  });

  test("bulk enable continues after one skill fails and shows the saved state", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS, skills, skillBatchFailures: ["skill-1"],
      jiuwenSwarmSkills: [{ skillId: "skill-1", name: "skill-1", description: "", enabled: false, source: "sciencediscovery" }],
    });
    const dialog = await openSettings(page, "技能");
    await expect(dialog.locator(".settings-card")).toHaveCount(2);
    await dialog.getByRole("button", { name: "一键启用", exact: true }).click();
    await expect(dialog.getByRole("switch", { name: "启用或停用「分子绘图」" })).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByRole("switch", { name: "启用或停用「文献检索」" })).toHaveAttribute("aria-checked", "false");
    await expect(dialog).toContainText("Skill switch failed");
    expect(mock.state.jiuwenSwarmSkills.find((skill) => skill.skillId === "skill-1")?.enabled).toBe(false);
    expect(mock.state.jiuwenSwarmSkills.find((skill) => skill.skillId === "skill-2")?.enabled).toBe(true);
    const batch = writeCall(mock, "PUT", "/api/jiuwenswarm/skills-batch") as { enabled: boolean; targets: unknown[] };
    expect(batch.enabled).toBe(true);
    // The second row had no JiuwenSwarm name yet, so the bulk write carries
    // only its id; the server imports it because the action enables it.
    expect(batch.targets).toEqual([{ name: "skill-1", skillId: "skill-1" }, { skillId: "skill-2" }]);
    expect(mock.calls.some((call) => call.path.includes("skills-by-id"))).toBe(false);
  });

  test("a card opens to the skill's source and instructions", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      projectSettings: { effective: { enabledSkillIds: [] }, overrides: {}, sources: {} },
      skills,
    });
    await page.route("**/api/skills/skill-2", route => route.fulfill({ json: {
      ...skills[1], frontmatter: { license: "Apache-2.0" }, instructions: "读取分子结构并生成图像。", resources: [],
    } }));
    const dialog = await openSettings(page, "技能");
    const card = dialog.locator(".settings-card").filter({ hasText: "分子绘图" });

    await card.locator(".settings-card-main").click();
    // The card opens the Skill's own page: the source sits beside its name,
    // and the package's instructions are the page, not a folded box.
    const detail = dialog.locator(".skill-detail-page");
    await expect(detail).toBeVisible();
    await expect(detail.locator(".skill-detail-page-tag")).toContainText("内置");
    await expect(detail.locator(".skill-detail-doc")).toContainText("读取分子结构并生成图像。");
  });

  test("switching back paints the remembered list before the refresh answers", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      projectSettings: { effective: { enabledSkillIds: [] }, overrides: {}, sources: {} },
      skills,
    });
    const dialog = await openSettings(page, "技能");
    const card = dialog.locator(".settings-card").filter({ hasText: "分子绘图" });
    await expect(card).toBeVisible();
    const reads = () => mock.calls.filter((call) => call.method === "GET" && call.path === "/api/skills").length;
    const before = reads();

    // Hold the next read back. The pane is about to be remounted, and its
    // answer must not be what puts the list on screen.
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/api/skills", async (route) => {
      await held;
      await route.fallback();
    });

    await page.locator(".rail").getByRole("button", { name: "专家", exact: true }).click();
    await page.locator(".rail").getByRole("button", { name: "技能", exact: true }).click();

    // The last answer is painted at once; the loading frame a returning user
    // used to read as "the app is slow" is not drawn.
    await expect(card).toBeVisible();
    await expect(dialog.getByText("正在读取…")).toHaveCount(0);

    // And the read still went out behind it, so a remembered list is shown
    // only until the server answers rather than instead of asking.
    release();
    await expect.poll(reads).toBeGreaterThan(before);
    await expect(card).toBeVisible();
  });

  test("a refresh that fails keeps the remembered list under the failure", async ({ page }) => {
    await installMockApi(page, {
      models: MODELS,
      projectSettings: { effective: { enabledSkillIds: [] }, overrides: {}, sources: {} },
      skills,
    });
    const dialog = await openSettings(page, "技能");
    const card = dialog.locator(".settings-card").filter({ hasText: "分子绘图" });
    await expect(card).toBeVisible();

    // Every later read of the list fails. The pane is about to be opened from
    // its last answer, and the refresh behind it must not take that answer
    // away — a stale list under a visible failure beats an empty page.
    await page.route("**/api/skills", (route) =>
      route.fulfill({ body: JSON.stringify({ error: "service unavailable" }), contentType: "application/json", status: 503 }));

    await page.locator(".rail").getByRole("button", { name: "专家", exact: true }).click();
    await page.locator(".rail").getByRole("button", { name: "技能", exact: true }).click();

    await expect(dialog.getByRole("button", { name: "重试" })).toBeVisible();
    await expect(card).toBeVisible();
  });
});

test.describe("模型", () => {
  test("names the API key input by its field label and keeps the visibility toggle separate", async ({ page }) => {
    await installMockApi(page, { models: MODELS });
    const dialog = await openSettings(page, "模型");
    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });

    // The toggle used to sit inside the label, so its copy became part of the
    // input's accessible name. The input is now named only by its field label.
    const keyInput = modal.getByLabel("API key", { exact: true });
    await expect(keyInput).toHaveCount(1);
    await expect(keyInput).toHaveAccessibleName("API key");
    await expect(keyInput).toHaveAttribute("type", "password");

    const reveal = modal.getByRole("button", { name: "显示", exact: true });
    await expect(reveal).toHaveAccessibleName("显示");
    await reveal.click();
    await expect(keyInput).toHaveAccessibleName("API key");
    await expect(keyInput).toHaveAttribute("type", "text");

    const conceal = modal.getByRole("button", { name: "隐藏", exact: true });
    await expect(conceal).toHaveAccessibleName("隐藏");
    await conceal.click();
    await expect(keyInput).toHaveAttribute("type", "password");
  });

  test("a failed probe says what to fix and keeps the endpoint's own reason", async ({ page }) => {
    await installMockApi(page, {
      modelTest: { category: "authorization", message: "invalid api key", ok: false },
      models: MODELS,
    });
    const dialog = await openSettings(page, "模型");

    await dialog.getByRole("button", { name: "测试连接" }).click();
    // The category decides the sentence — a zh-CN reader gets the action, not
    // the API's English diagnosis — and the diagnosis follows it, still visible.
    await expect(dialog.locator(".model-row-probe")).toContainText("✕ 密钥被拒绝，请确认这串 Key 与所选服务商匹配。");
    await expect(dialog.locator(".model-row-probe")).toContainText("· invalid api key");
  });

  test("an unreachable address is explained in Chinese with the API's sentence under it", async ({ page }) => {
    await installMockApi(page, {
      modelTest: {
        category: "network",
        message: "Could not connect to model provider; support is unknown",
        ok: false,
      },
      models: MODELS,
    });
    const dialog = await openSettings(page, "模型");
    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    await modal.getByLabel("基础URL").fill("http://127.0.0.1:9/v1");
    await modal.getByLabel("API key").fill("sk-anything");
    await modal.getByPlaceholder("例如 deepseek-chat").fill("probe-model");
    await modal.getByRole("button", { name: "测试连接" }).click();

    // The sentence the reader acts on names the field and the action; the API's
    // diagnosis stays visible underneath for anyone reading it with support.
    await expect(modal.locator(".test-result")).toContainText("连不上这个地址，请检查网络或自定义地址是否可达。");
    await expect(modal.locator(".test-result-detail")).toHaveText(
      "Could not connect to model provider; support is unknown",
    );
  });

  test("a category this client does not know keeps the API's own sentence", async ({ page }) => {
    await installMockApi(page, {
      modelTest: { category: "some_new_category", message: "The gateway answered in an unknown dialect", ok: false },
      models: MODELS,
    });
    const dialog = await openSettings(page, "模型");
    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    await modal.getByLabel("基础URL").fill("https://gateway.example/v1");
    await modal.getByLabel("API key").fill("sk-anything");
    await modal.getByPlaceholder("例如 deepseek-chat").fill("probe-model");
    await modal.getByRole("button", { name: "测试连接" }).click();

    await expect(modal.locator(".test-result")).toContainText("The gateway answered in an unknown dialect");
    // Nothing to add under it when the API sentence is the only one there is.
    await expect(modal.locator(".test-result-detail")).toHaveCount(0);
  });

  test("the add form creates the provider, its model and the default in one chain", async ({ page }) => {
    const mock = await installMockApi(page, { models: MODELS });
    const dialog = await openSettings(page, "模型");

    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    await modal.getByLabel("基础URL").fill("https://gateway.example/v1");
    await modal.getByLabel("API key").fill("sk-test");
    await modal.getByPlaceholder("例如 deepseek-chat").fill("deepseek-chat");
    await modal.getByRole("button", { name: "测试连接" }).click();
    await expect(modal.locator(".test-result")).toContainText("✓ 连接成功（12 ms）");

    // The passing probe tested the draft, not a saved profile: it wrote
    // nothing, and it carried the values typed into the form.
    expect(providerOrModelWrites(mock)).toEqual([]);
    expect(writeCall(mock, "POST", "/api/providers/test-connection")).toMatchObject({
      baseUrl: "https://gateway.example/v1",
      model: "deepseek-chat",
    });

    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toBeHidden();
    await expect(dialog.locator(".model-row").filter({ hasText: "deepseek-chat" })).toBeVisible();
    await expect(dialog.locator(".model-row").filter({ hasText: "deepseek-chat" })).toContainText("主模型");

    // 保存 still writes the profile the draft probe did not, and the probe is
    // not repeated: the shortcut trusts the draft answer rather than
    // `verified.profile.id`, which no longer exists.
    expect(mock.calls.filter((call) => call.method === "POST" && /^\/api\/models\/[^/]+\/test$/u.test(call.path))).toEqual([]);
    expect(
      mock.calls.some((call) => call.method === "POST" && call.path === "/api/providers"),
    ).toBe(true);
    expect(
      mock.calls.some((call) => call.method === "POST" && /^\/api\/providers\/[^/]+\/models$/u.test(call.path)),
    ).toBe(true);
    expect(writeCall(mock, "PUT", "/api/settings")).toMatchObject({ modelId: "model-2" });
  });

  test("a reused provider keeps its proxy policy in the draft probe and the save", async ({ page }) => {
    const mock = await installMockApi(page, {
      models: MODELS,
      providers: [{
        baseUrl: "https://gateway.example/v1",
        hasApiToken: true,
        id: "provider-proxy",
        name: "Existing gateway",
        proxyPolicy: "none",
        tokenOptional: false,
      }],
    });
    const dialog = await openSettings(page, "模型");

    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    await modal.getByLabel("基础URL").fill("https://gateway.example/v1");
    await modal.getByLabel("API key").fill("sk-test");
    await modal.getByPlaceholder("例如 deepseek-chat").fill("proxy-model");
    await modal.getByRole("button", { name: "测试连接" }).click();
    await expect(modal.locator(".test-result")).toContainText("✓ 连接成功");

    // The probe must resolve the route the reused provider already saves. The
    // form's body used to omit proxyPolicy, so the probe resolved "inherit"
    // while the save kept the provider's "none".
    expect(writeCall(mock, "POST", "/api/providers/test-connection")).toMatchObject({
      proxyPolicy: "none",
    });

    await modal.getByRole("button", { name: "保存", exact: true }).click();
    await expect(modal).toBeHidden();

    // 保存 reuses that provider with the same policy, and the passing draft
    // means the shortcut sends no saved-profile test.
    expect(writeCall(mock, "PUT", "/api/providers/provider-proxy")).toMatchObject({
      proxyPolicy: "none",
    });
    expect(mock.calls.some((call) => call.method === "POST" && /^\/api\/models\/[^/]+\/test$/u.test(call.path))).toBe(false);
    expect(mock.state.providers[0]).toMatchObject({ id: "provider-proxy", proxyPolicy: "none" });
  });

  test("测试连接 probes the draft, so 取消 leaves no provider or model behind", async ({ page }) => {
    const mock = await installMockApi(page, {
      modelTest: { category: "network", message: "Could not connect to model provider", ok: false },
      models: MODELS,
    });
    const dialog = await openSettings(page, "模型");
    const modelsBefore = mock.state.models.map((entry) => entry.id);

    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    await modal.getByLabel("基础URL").fill("http://127.0.0.1:9/v1");
    await modal.getByLabel("API key").fill("sk-ghost");
    await modal.getByPlaceholder("例如 deepseek-chat").fill("probe-cancel");
    await modal.getByRole("button", { name: "测试连接" }).click();
    await expect(modal.locator(".test-result")).toContainText("Could not connect to model provider");

    // The failed probe still carried the typed values, which is the only
    // reason this journey proves anything: a button that did nothing would
    // also produce no write.
    //
    // 取消 is a close, and the form now holds edits, so it asks first (#1837).
    // 继续编辑 has to hand the draft back exactly as it was typed, and only
    // 放弃 may throw it away.
    await modal.getByRole("button", { name: "取消", exact: true }).click();
    const question = page.getByRole("dialog", { name: "放弃未保存的修改？" });
    await expect(question).toBeVisible();
    await expect(modal).toBeVisible();
    await question.locator(".confirm-footer").getByRole("button", { name: "继续编辑", exact: true }).click();
    await expect(question).toBeHidden();
    await expect(modal.getByPlaceholder("例如 deepseek-chat")).toHaveValue("probe-cancel");
    await expect(modal.getByLabel("基础URL")).toHaveValue("http://127.0.0.1:9/v1");

    await modal.getByRole("button", { name: "取消", exact: true }).click();
    await question.locator(".confirm-footer").getByRole("button", { name: "放弃", exact: true }).click();
    await expect(modal).toBeHidden();
    expect(providerOrModelWrites(mock)).toEqual([]);
    expect(writeCall(mock, "POST", "/api/providers/test-connection")).toMatchObject({
      baseUrl: "http://127.0.0.1:9/v1",
      model: "probe-cancel",
    });
    expect(mock.state.models.map((entry) => entry.id)).toEqual(modelsBefore);
    expect(mock.state.providers).toEqual([]);
    await expect(dialog.locator(".model-row").filter({ hasText: "probe-cancel" })).toHaveCount(0);
  });

  test("测试连接 then X or Escape leaves no provider or model behind", async ({ page }) => {
    const mock = await installMockApi(page, { models: MODELS });
    const dialog = await openSettings(page, "模型");

    const openAndProbe = async (model: string) => {
      await dialog.getByRole("button", { name: "添加模型" }).click();
      const modal = page.getByRole("dialog", { name: "添加模型" });
      await modal.getByLabel("基础URL").fill("https://probe.example/v1");
      await modal.getByLabel("API key").fill("sk-ghost");
      await modal.getByPlaceholder("例如 deepseek-chat").fill(model);
      await modal.getByRole("button", { name: "测试连接" }).click();
      await expect(modal.locator(".test-result")).toContainText("✓ 连接成功");
      return modal;
    };

    // The × is the same close, so it asks too, and 放弃 is what closes.
    const question = page.getByRole("dialog", { name: "放弃未保存的修改？" });
    const withX = await openAndProbe("probe-x");
    await withX.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(question).toBeVisible();
    await question.locator(".confirm-footer").getByRole("button", { name: "放弃", exact: true }).click();
    await expect(withX).toBeHidden();
    expect(providerOrModelWrites(mock)).toEqual([]);

    // Escape with the form in front asks the question; a second Escape answers
    // the question and leaves the form, and its draft, where they were.
    const withEscape = await openAndProbe("probe-escape");
    await page.keyboard.press("Escape");
    await expect(question).toBeVisible();
    await expect(withEscape).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(question).toBeHidden();
    await expect(withEscape).toBeVisible();
    await expect(withEscape.getByPlaceholder("例如 deepseek-chat")).toHaveValue("probe-escape");
    await page.keyboard.press("Escape");
    await expect(question).toBeVisible();
    await question.locator(".confirm-footer").getByRole("button", { name: "放弃", exact: true }).click();
    await expect(withEscape).toBeHidden();
    expect(providerOrModelWrites(mock)).toEqual([]);

    // Both probes went to the draft route, and the catalog still has the one
    // model it started with.
    expect(mock.calls.filter((call) => call.path === "/api/providers/test-connection")).toHaveLength(2);
    expect(mock.state.models).toHaveLength(1);
    expect(mock.state.providers).toEqual([]);
  });

  test("a save that fails after a passing probe keeps the form open with the reason", async ({ page }) => {
    const mock = await installMockApi(page, {
      fail: { method: "POST", message: "provider store is unavailable", path: "/api/providers", status: 503 },
      models: MODELS,
    });
    const dialog = await openSettings(page, "模型");

    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    await modal.getByLabel("基础URL").fill("https://gateway.example/v1");
    await modal.getByLabel("API key").fill("sk-test");
    await modal.getByPlaceholder("例如 deepseek-chat").fill("deepseek-chat");
    await modal.getByRole("button", { name: "测试连接" }).click();
    await expect(modal.locator(".test-result")).toContainText("✓ 连接成功");

    await modal.getByRole("button", { name: "保存", exact: true }).click();

    // The reader sees why the save did not land, the form stays open so the
    // values are not lost, and no default was written for a profile that does
    // not exist. The primary line is the localized 保存失败 sentence; the
    // server's English sentence is the smaller detail underneath it.
    await expect(modal).toBeVisible();
    const failure = modal.locator(".test-result");
    await expect(failure).toContainText("保存失败");
    await expect(failure).toContainText("provider store is unavailable");
    const lines = (await failure.innerText()).trim().split(/\n+/u);
    expect(lines[0]).toBe("保存失败，请重试。");
    expect(lines.slice(1).join(" ")).toContain("provider store is unavailable");
    expect(mock.calls.some((call) => call.method === "PUT" && call.path === "/api/settings")).toBe(false);
  });

  test("a fetched model list opens over the dialog and scrolls to every entry", async ({ page }) => {
    const listed = Array.from({ length: 30 }, (_, index) => ({
      displayName: `Model ${index}`,
      id: `model-${index}`,
    }));
    await installMockApi(page, { models: MODELS });
    // Registered after the fixture, so it answers first for this one route: a
    // provider that reports a listing long enough to need scrolling.
    await page.route("**/api/providers/preview-models", (route) => route.fulfill({
      body: JSON.stringify({ models: listed }),
      contentType: "application/json",
      status: 200,
    }));

    const dialog = await openSettings(page, "模型");
    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    await modal.getByLabel("基础URL").fill("https://gateway.example/v1");
    await modal.getByLabel("API key").fill("sk-test");
    await modal.getByRole("button", { name: "刷新列表" }).click();

    // The click asked for the listing, so it opens without another click.
    const listbox = page.getByRole("listbox", { name: "模型名称" });
    await expect(listbox).toBeVisible();
    // Portalled to <body> (through the square anchor that backs its rounded
    // corners): the dialog's `overflow-y: auto` used to clip the menu after
    // its first row, which is what made the list hard to use.
    const anchor = page.locator(".field-combo-anchor");
    expect(await anchor.evaluate((element) => element.parentElement === document.body)).toBe(true);
    const box = await page.locator(".field-combo-menu").boundingBox();
    expect(box?.height ?? 0).toBeGreaterThan(200);

    // Scrolling the list — including a wheel over it — must not close the
    // menu the way the old input `onBlur` did.
    await listbox.hover();
    await page.mouse.wheel(0, 900);
    await expect(listbox).toBeVisible();
    await listbox.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(listbox.locator(".field-combo-option").last()).toContainText("model-29");

    // The last entry is reachable and choosing it fills the field.
    await listbox.locator(".field-combo-option").last().click();
    await expect(modal.getByPlaceholder("例如 deepseek-chat")).toHaveValue("model-29");
    await expect(listbox).toHaveCount(0);

    // A click on the field itself reopens the listing (not only the caret).
    await modal.getByPlaceholder("例如 deepseek-chat").click();
    await expect(listbox).toBeVisible();

    // The caret closes the list it opened. A real pointer sequence is what
    // catches the old order: the capture-phase outside handler closed the menu
    // on the button's pointerdown, and the click that followed reopened it.
    const caret = modal.locator(".field-combo-toggle");
    await caret.click();
    await expect(listbox).toHaveCount(0);
    await caret.click();
    await expect(listbox).toBeVisible();

    // Escape still belongs to the list when focus is not in the input: a click
    // on the list's own padding leaves focus on the page, where the input's
    // keydown handler never sees the key. Only the list may close.
    const menuBox = await page.locator(".field-combo-menu").boundingBox();
    if (!menuBox) throw new Error("the listing has no box");
    await page.mouse.click(menuBox.x + 2, menuBox.y + 2);
    await page.keyboard.press("Escape");
    await expect(listbox).toHaveCount(0);
    await expect(modal).toBeVisible();

    // Tab also closes the empty filtered state, so leaving the field does not
    // leave the 没有匹配 popup over the form. The empty state renders instead
    // of the listbox, so the assertion has to watch the portal itself.
    await caret.click();
    const modelInput = modal.getByPlaceholder("例如 deepseek-chat");
    await modelInput.fill("no-such-model");
    await expect(page.locator(".field-combo-empty")).toBeVisible();
    await modelInput.press("Tab");
    await expect(page.locator(".field-combo-anchor")).toHaveCount(0);
    await expect(page.locator(".field-combo-empty")).toHaveCount(0);
  });

  test("the provider chooser picks a preset and closes one Escape at a time", async ({ page }) => {
    const presets = [
      { baseUrl: "https://api.deepseek.com", id: "deepseek", name: "DeepSeek" },
      { baseUrl: "https://api.moonshot.cn/v1", id: "kimi", name: "Moonshot Kimi" },
    ];
    await installMockApi(page, { models: MODELS });
    await page.route("**/api/providers", (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return route.fulfill({
        body: JSON.stringify({ presets, providers: [] }),
        contentType: "application/json",
        status: 200,
      });
    });

    const dialog = await openSettings(page, "模型");
    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    const trigger = modal.getByRole("button", { name: "服务商类型" });
    await trigger.click();
    const listbox = page.getByRole("listbox", { name: "服务商类型" });
    await expect(listbox).toBeVisible();

    // The list is drawn by the app, not by the OS, so it can carry the same
    // rows as the model listing: a check on the current value and no native
    // blue selection bar.
    await page.getByRole("option", { name: "DeepSeek" }).click();
    await expect(modal.getByLabel("基础URL")).toHaveValue("https://api.deepseek.com");

    // Escape closes the list only. The dialog and the settings surface both
    // listen for the key; the list claims it in the capture phase so only the
    // list closes.
    await trigger.click();
    await expect(listbox).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(listbox).toHaveCount(0);
    await expect(modal).toBeVisible();
    await expect(dialog).toBeVisible();
  });

  test("a profile that fails its test is saved but never becomes the default", async ({ page }) => {
    const mock = await installMockApi(page, {
      modelTest: { category: "authorization", message: "key rejected", ok: false },
      models: MODELS,
    });
    const dialog = await openSettings(page, "模型");

    await dialog.getByRole("button", { name: "添加模型" }).click();
    const modal = page.getByRole("dialog", { name: "添加模型" });
    await modal.getByLabel("基础URL").fill("https://gateway.example/v1");
    await modal.getByLabel("API key").fill("sk-bad");
    await modal.getByPlaceholder("例如 deepseek-chat").fill("bad-model");
    await modal.getByRole("button", { name: "保存", exact: true }).click();

    await expect(modal).toBeVisible();
    // The form states the category in the reader's language first and keeps the
    // provider's own sentence under it: the category alone would lose which of
    // the several causes behind `authorization` this was.
    await expect(modal.locator(".test-result")).toContainText("密钥被拒绝，请确认这串 Key 与所选服务商匹配。");
    await expect(modal.locator(".test-result-detail")).toHaveText("key rejected");
    // The marker is scoped to this surface: the first-run wizard draws its own
    // `✗`, and a shared rule would print both there. It is drawn on the message
    // line, so the `✕` and the sentence share a line.
    expect(
      await modal
        .locator(".test-result.is-fail > div")
        .evaluate((node) => getComputedStyle(node, "::before").content),
    ).toBe('"✕ "');
    // An explicit 保存 of a failing configuration keeps the record it wrote:
    // correcting the form updates that profile instead of starting over.
    expect(mock.state.providers).toHaveLength(1);
    expect(mock.state.models.map((entry) => entry.model)).toEqual(["qwen-max", "bad-model"]);
    expect(mock.calls.some((call) => call.method === "PUT" && call.path === "/api/settings")).toBe(false);
  });

  test("a row's delete asks first, and the row leaves only with the request", async ({ page }) => {
    const mock = await installMockApi(page, { models: MODELS });
    const dialog = await openSettings(page, "模型");
    const row = dialog.locator(".model-row").filter({ hasText: "qwen-max" });

    await row.getByRole("button", { name: "删除" }).click();
    const confirm = page.getByRole("dialog", { name: "删除模型「Qwen Max」？" });
    await expect(confirm).toBeVisible();
    // Nothing is written until the confirmation is accepted.
    expect(mock.calls.some((call) => call.method === "DELETE")).toBe(false);

    // See the note on the 专家 delete case: the settings overlay covers the
    // confirmation's backdrop, so the button is activated by keyboard.
    await confirm.getByRole("button", { name: "删除" }).press("Enter");

    await expect(row).toHaveCount(0);
    expect(mock.calls.some((call) => call.method === "DELETE" && call.path === "/api/models/model-1")).toBe(true);
  });
});

/**
 * The two heavy settings panes, read as first paints rather than as write
 * paths: what they show while the read is outstanding, and what a revisit
 * paints before the next read answers. The durations themselves (`/api/runners`
 * probes the Runner, `/api/usage/analytics` aggregates) are endpoint work, so
 * these cases hold the responses instead of measuring them.
 */
function localRunner(): JsonRecord {
  return {
    alias: "local",
    connectionKind: "direct",
    createdAt: "2026-10-01T08:00:00.000Z",
    id: "local",
    location: "local",
    runnerCommand: "sciencediscovery-runner",
    runnerStatus: { hostId: "local", state: "ready" },
    status: "ready",
    updatedAt: "2026-10-01T08:00:00.000Z",
  };
}

function usageSummary(): JsonRecord {
  const reporting = {
    invocationCount: 1, reportedInputCount: 1, reportedOutputCount: 1, reportedTotalCount: 1,
  };
  return {
    dailyByModel: [{
      cacheReadTokens: 60, cacheWriteTokens: 0, date: "2026-11-18", estimatedCosts: [],
      inputTokens: 80, model: "shared-model", modelProfileId: "profile-a",
      modelProfileName: "Model A", outputTokens: 20, reporting, totalTokens: 100,
    }],
    filters: { timeZone: "Asia/Shanghai" },
    generatedAt: "2026-11-18T04:05:00Z",
    overview: {
      cacheReadTokens: 60, cacheWriteTokens: 0, estimatedCosts: [], inputTokens: 80,
      outputTokens: 20, reporting, totalTokens: 100,
    },
  };
}

/** A route gate the spec opens and closes itself; `undefined` passes through. */
function routeGate() {
  let release: () => void = () => {};
  let gate: Promise<void> | undefined;
  return {
    hold: () => { gate = new Promise<void>((resolve) => { release = resolve; }); },
    pass: () => { gate = undefined; },
    wait: async () => {
      const waiting = gate;
      if (waiting) await waiting;
    },
    release: () => release(),
  };
}

test.describe("the heavy settings panes' first paint", () => {
  test("运行环境 paints Runner cards first, then the remembered catalog on a revisit", async ({ page }) => {
    const mock = await installMockApi(page, { runners: [localRunner()] });
    const gate = routeGate();
    await page.route("**/api/runners", async (route) => {
      await gate.wait();
      await route.fallback();
    });
    gate.hold();

    const dialog = await openSettings(page, "运行环境");
    const skeleton = dialog.locator(".settings-skeleton");
    const card = dialog.locator(".settings-card").filter({ hasText: "内置 Runner" });

    // The header and the section around the Runner list are drawn while the
    // catalog is still outstanding; only the values are missing.
    await expect(skeleton).toBeVisible();
    await expect(dialog.getByText("执行机器", { exact: true })).toBeVisible();
    await expect(dialog.locator(".settings-card.settings-skeleton-card")).toHaveCount(2);
    await expect(card).toHaveCount(0);

    const reads = () => mock.calls.filter((call) => call.method === "GET" && call.path === "/api/runners").length;
    const firstRead = reads();
    gate.release();
    gate.pass();
    await expect(card).toBeVisible();
    await expect(skeleton).toHaveCount(0);

    // A revisit is not a first visit: the catalog is painted from the cache,
    // the refresh still goes out, and the skeleton never returns.
    gate.hold();
    await dialog.getByRole("button", { name: "通用", exact: true }).click();
    await dialog.getByRole("button", { name: "运行环境", exact: true }).click();
    await expect(card).toBeVisible();
    await expect(skeleton).toHaveCount(0);

    gate.release();
    await expect.poll(reads).toBeGreaterThan(firstRead);
    await expect(card).toBeVisible();
  });

  test("模型用量 paints its metric and table skeleton first, then the remembered summary on a revisit", async ({ page }) => {
    await installMockApi(page, { models: MODELS });
    const gate = routeGate();
    let reads = 0;
    await page.route("**/api/usage/analytics*", async (route) => {
      reads += 1;
      await gate.wait();
      await route.fulfill({
        body: JSON.stringify(usageSummary()), contentType: "application/json", status: 200,
      });
    });
    gate.hold();

    const dialog = await openSettings(page, "模型用量");
    const skeleton = dialog.locator(".settings-skeleton");

    await expect(skeleton).toBeVisible();
    await expect(dialog.locator(".settings-skeleton-block.is-usage-metric-label")).toHaveCount(3);
    await expect(dialog.locator(".settings-skeleton-row")).toHaveCount(4);
    // The pane no longer falls back to a one-line loading placeholder.
    await expect(dialog.getByText("正在读取…", { exact: true })).toHaveCount(0);

    const firstRead = reads;
    gate.release();
    gate.pass();
    await expect(dialog.locator(".usage-settings-metric dd")).toHaveCount(3);
    await expect(dialog.getByText("Model A", { exact: true })).toBeVisible();
    await expect(skeleton).toHaveCount(0);

    // A revisit paints the last summary while the next read is still held.
    gate.hold();
    await dialog.getByRole("button", { name: "通用", exact: true }).click();
    await dialog.getByRole("button", { name: "模型用量", exact: true }).click();
    await expect(dialog.getByText("Model A", { exact: true })).toBeVisible();
    await expect(skeleton).toHaveCount(0);

    gate.release();
    await expect.poll(() => reads).toBeGreaterThan(firstRead);
    await expect(dialog.getByText("Model A", { exact: true })).toBeVisible();
  });
});
