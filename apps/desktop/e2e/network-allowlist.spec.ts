/**
 * E2E-META
 * Purpose: Prove on the real settings page, in both interface languages, that the sandbox network cards, the allowlist rows and the open-network confirmation behave as the redesign says.
 * Steps:
 *   1. Save a URL with a note through the add-domain form and read the raw PUT body back.
 *   2. Edit that note from the row's edit button and confirm the persisted metadata.
 *   3. Switch to No network, assert the allowlist section disappears and the hosts stay in the write, then switch back and find the rows again.
 *   4. Delete the last rule and assert the policy falls back to No network, not to an empty allowlist.
 *   5. Cancel the open-network confirmation, then accept it and assert the saved mode.
 *   6. Check the narrow layout keeps the three cards without horizontal overflow.
 * Environment: Isolated Desktop Vite app with deterministic local API mocks; 1920x1080 and 600x900; Chinese and English UI.
 * Type: mocked
 * LLM: none; no model call is made.
 * WebSearch: none
 * PaperSources: none
 * MCP: none
 * OtherExternal: none; the mock answers every /api/ request.
 * Credentials: none beyond the fixture's local token.
 * CostSideEffects: none; hostnames only, no network access.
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
 * Issue #1399 at the browser level, in the two interface languages this app
 * ships.
 *
 * The unit suite pins the requests this page sends; this case pins what a
 * person sees around the same presses after the redesign: three illustrated
 * mode cards instead of pills, one row per allowlist entry with its own
 * edit/delete actions and optional note, and an explicit confirmation before
 * open networking. It also pins the two behaviours the redesign introduced:
 * an empty allowlist is staged rather than saved, and deleting the last rule
 * falls back to No network instead of leaving an active empty list the API
 * would reject.
 *
 * The English run exists because the two dictionaries are separate: the same
 * states must hold when every label on the pane is a different string.
 */
import { expect, test, type Page } from "@playwright/test";

import { TOKEN, TOKEN_STORAGE_KEY, installMockApi, type Mock } from "./fixtures.js";

/** Deliberately not the field's placeholder (`https://example.com`) and not
 *  a host the seeded policy already holds, so a capture cannot be mistaken
 *  for state that was there before the press. Deliberately written without a
 *  scheme: the field promises 域名或网址 / "domain or URL", and a URL pasted
 *  without `https://` must still become its host rather than the page's
 *  "add at least one allowed domain" error. */
const ADDED_URL = "example.org/docs";
const ADDED_HOST = "example.org";

const LOCALE_KEY = "sciencediscovery-desktop:locale";

interface Copy {
  readonly rail: string;
  readonly dialog: string;
  readonly group: string;
  readonly none: string;
  readonly allowlist: string;
  readonly open: string;
  readonly add: string;
  readonly address: string;
  readonly note: string;
  readonly confirm: string;
  readonly edit: string;
  readonly remove: string;
  readonly saved: string;
  readonly addNote: string;
  readonly editNote: string;
  readonly seedNote: string;
  readonly invalid: string;
}

const CHINESE: Copy = {
  rail: "设置",
  dialog: "设置",
  group: "沙箱网络",
  none: "无网络",
  allowlist: "域名白名单",
  open: "开放网络",
  add: "新增白名单",
  address: "网站地址",
  note: "备注（非必填）",
  confirm: "确定",
  edit: "编辑白名单",
  remove: "删除白名单",
  saved: "沙箱网络已保存",
  addNote: "参考资料站点",
  editNote: "改过的备注",
  seedNote: "Python 包索引",
  invalid: "请输入裸主机名，例如 example.org、*.example.org:443 或 127.0.0.1:8000。",
};

const ENGLISH: Copy = {
  rail: "Settings",
  dialog: "Settings",
  group: "Sandbox network",
  none: "No network",
  allowlist: "Domain allowlist",
  open: "Open network",
  add: "Add allowed domain",
  address: "Website address",
  note: "Note (optional)",
  confirm: "Confirm",
  edit: "Edit allowed domain",
  remove: "Delete allowed domain",
  saved: "Sandbox network saved",
  addNote: "Reference site",
  editNote: "Edited note",
  seedNote: "Python package index",
  invalid: "Enter a bare host such as example.org, *.example.org:443, or 127.0.0.1:8000.",
};

const SEEDED = ["pypi.org"];

const networkPuts = (mock: Mock) =>
  mock.calls
    .filter((call) => call.method === "PUT" && call.path === "/api/sandbox-network-settings")
    .map((call) => JSON.parse(call.body ?? "{}") as {
      allowedDomains?: string[];
      domainNotes?: Record<string, string>;
      mode?: string;
    });

const card = (page: Page, label: string) =>
  page.getByRole("button", { name: label, exact: true }).and(page.locator(".sandbox-network-card"));

async function openNetworkSettings(page: Page, copy: Copy) {
  await page.getByRole("button", { name: copy.rail, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: copy.dialog });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: copy.group, exact: true }).click();
  await expect(dialog.locator(".settings-group-detail h3").first()).toHaveText(copy.group);
  return dialog;
}

/** The allowlist row for a host. Located by its own edit action, because the
 *  row prints the address as typed (#2426 SL-T1) and its text is no longer the
 *  normalized host. */
const row = (page: Page, copy: Copy, host: string) =>
  page.locator(".sandbox-allowlist li").filter({ has: page.getByRole("button", { name: `${copy.edit}: ${host}`, exact: true }) });

async function manageSandboxNetwork(page: Page, copy: Copy) {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const mock = await installMockApi(page, {
    sandboxNetwork: { allowedDomains: [...SEEDED], mode: "domain-allowlist", domainNotes: { "pypi.org": copy.seedNote } } as never,
    sessions: [],
  });
  await page.goto("/");

  const dialog = await openNetworkSettings(page, copy);
  // Three illustrated cards replaced the mode pills.
  await expect(page.locator(".sandbox-network-card")).toHaveCount(3);
  await expect(card(page, copy.allowlist)).toHaveAttribute("aria-pressed", "true");
  await expect(row(page, copy, "pypi.org")).toContainText(copy.seedNote);

  // 1. A URL becomes a host rule and its optional note is written as metadata.
  await dialog.getByRole("button", { name: copy.add, exact: false }).click();
  const form = page.getByRole("dialog", { name: copy.add, exact: true });
  // A single label is not a host: the dialog says so in the page's own words
  // rather than "add at least one allowed domain" (the field is not empty).
  await form.getByLabel(copy.address, { exact: true }).fill("example");
  await form.getByRole("button", { name: copy.confirm, exact: true }).click();
  await expect(form.getByRole("alert")).toHaveText(copy.invalid);
  await form.getByLabel(copy.address, { exact: true }).fill(ADDED_URL);
  await form.getByLabel(copy.note, { exact: true }).fill(copy.addNote);
  await form.getByRole("button", { name: copy.confirm, exact: true }).click();
  await expect.poll(() => mock.state.sandboxNetwork.allowedDomains).toEqual(["pypi.org", ADDED_HOST]);
  const added = networkPuts(mock).at(-1)!;
  expect(added.mode).toBe("domain-allowlist");
  expect(added.domainNotes).toMatchObject({ "pypi.org": copy.seedNote, [ADDED_HOST]: copy.addNote });
  await expect(row(page, copy, ADDED_HOST)).toContainText(copy.addNote);
  // #2426 SL-T1: the row shows the address as typed, while the rule that
  // enforces the boundary is still the bare host.
  await expect(row(page, copy, ADDED_HOST)).toContainText(ADDED_URL);
  expect(added.allowedDomains).toEqual(["pypi.org", ADDED_HOST]);

  // An internationalised URL keeps working: the URL parser turns the host into
  // its punycode form instead of the form rejecting it (review F4).
  await dialog.getByRole("button", { name: copy.add, exact: false }).click();
  const idnForm = page.getByRole("dialog", { name: copy.add, exact: true });
  await idnForm.getByLabel(copy.address, { exact: true }).fill("https://中文.中国/x");
  await idnForm.getByRole("button", { name: copy.confirm, exact: true }).click();
  await expect.poll(() => mock.state.sandboxNetwork.allowedDomains).toContain("xn--fiq228c.xn--fiqs8s");
  // Removed again: the next block adds the same host in its other spellings,
  // and a duplicate is (correctly) refused, which would leave the dialog open.
  await row(page, copy, "xn--fiq228c.xn--fiqs8s").getByRole("button", { name: `${copy.remove}: xn--fiq228c.xn--fiqs8s`, exact: true }).click();
  await expect.poll(() => mock.state.sandboxNetwork.allowedDomains).toEqual(["pypi.org", ADDED_HOST]);
  // The field's promise must not depend on how the address was copied, on a
  // spelled-out port, or on a wildcard label (reviews F5/F6).
  for (const [written, expected] of [
    ["中文.中国", "xn--fiq228c.xn--fiqs8s"],
    ["中文.中国:443", "xn--fiq228c.xn--fiqs8s:443"],
    ["*.中文.中国", "*.xn--fiq228c.xn--fiqs8s"],
  ] as const) {
    await dialog.getByRole("button", { name: copy.add, exact: false }).click();
    const writtenForm = page.getByRole("dialog", { name: copy.add, exact: true });
    await writtenForm.getByLabel(copy.address, { exact: true }).fill(written);
    await writtenForm.getByRole("button", { name: copy.confirm, exact: true }).click();
    // The dialog closes with its own transition; pressing a row while it runs
    // never settles (Playwright keeps waiting for a stable target).
    await expect(writtenForm).toHaveCount(0);
    await expect.poll(() => mock.state.sandboxNetwork.allowedDomains).toContain(expected);
    await row(page, copy, expected).getByRole("button", { name: `${copy.remove}: ${expected}`, exact: true }).click();
    await expect.poll(() => mock.state.sandboxNetwork.allowedDomains).toEqual(["pypi.org", ADDED_HOST]);
  }

  // 2. The row's own edit action reopens the note and persists the change.
  await row(page, copy, ADDED_HOST).getByRole("button", { name: `${copy.edit}: ${ADDED_HOST}`, exact: true }).click();
  const edit = page.getByRole("dialog", { name: copy.edit, exact: true });
  await expect(edit.getByLabel(copy.note, { exact: true })).toHaveValue(copy.addNote);
  await edit.getByLabel(copy.note, { exact: true }).fill(copy.editNote);
  await edit.getByRole("button", { name: copy.confirm, exact: true }).click();
  await expect.poll(() => mock.state.sandboxNetwork.domainNotes?.[ADDED_HOST]).toBe(copy.editNote);

  // 3. No network hides the list but keeps the hosts in the saved policy.
  await card(page, copy.none).click();
  await expect(card(page, copy.none)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".sandbox-allowlist")).toHaveCount(0);
  await expect.poll(() => mock.state.sandboxNetwork.mode).toBe("none");
  expect(networkPuts(mock).at(-1)).toMatchObject({ mode: "none", allowedDomains: ["pypi.org", ADDED_HOST] });
  await card(page, copy.allowlist).click();
  await expect(page.locator(".sandbox-allowlist li")).toHaveCount(2);

  // 4. Deleting the last rule falls back to No network rather than leaving an
  //    active empty list the API rejects.
  await row(page, copy, ADDED_HOST).getByRole("button", { name: `${copy.remove}: ${ADDED_HOST}`, exact: true }).click();
  await expect.poll(() => mock.state.sandboxNetwork.allowedDomains).toEqual(["pypi.org"]);
  await row(page, copy, "pypi.org").getByRole("button", { name: `${copy.remove}: pypi.org`, exact: true }).click();
  await expect.poll(() => mock.state.sandboxNetwork.allowedDomains).toEqual([]);
  await expect.poll(() => mock.state.sandboxNetwork.mode).toBe("none");
  await expect(card(page, copy.none)).toHaveAttribute("aria-pressed", "true");

  // 5. Open networking is still an explicit confirmation: Escape keeps the
  //    current mode, the confirm button saves it.
  await card(page, copy.open).click();
  const confirm = page.getByRole("dialog", { name: copy.open, exact: true });
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  expect((await mock.state.sandboxNetwork).mode).toBe("none");
  await card(page, copy.open).click();
  await page.getByRole("dialog", { name: copy.open, exact: true }).getByRole("button", { name: copy.confirm, exact: true }).click();
  await expect.poll(() => mock.state.sandboxNetwork.mode).toBe("open");
  await expect(page.locator(".toast.toast-info").last()).toContainText(copy.saved);

  // 6. The narrow layout keeps all three cards and does not scroll sideways.
  await page.setViewportSize({ width: 600, height: 900 });
  await expect(page.locator(".sandbox-network-card")).toHaveCount(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [TOKEN_STORAGE_KEY, TOKEN] as const,
  );
});

test("卡片、白名单行与开放网络确认按设计工作", async ({ page }) => {
  await manageSandboxNetwork(page, CHINESE);
});

test("Cards, allowlist rows and open-network confirmation work (English UI)", async ({ page }) => {
  await page.addInitScript((key) => localStorage.setItem(key, "en"), LOCALE_KEY);
  await manageSandboxNetwork(page, ENGLISH);
});
