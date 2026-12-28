// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

/**
 * E2E-META
 * Purpose: Verify swarm research package through the Desktop product flow.
 * Steps:
 *   1. Verify that Desktop imports a trimmed complete package from a completed Swarm conversation with the exact selected workspace bytes.
 *   2. Also verify that Desktop continues a restored Swarm package as a separate writable session with its own durable reply.
 *   3. Verify that Desktop refuses a corrupt, old-schema, tampered and oversized package on inspect without importing anything, and imports the valid package after the refused attempts.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { readFile } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Page, Response } from "@playwright/test";
import type { ResearchContinuationOperation, SessionDetail, SessionRun } from "@sciencediscovery/schema";
import { RESEARCH_PACKAGE_MAX_ENTRIES } from "../../../packages/research-package/src/index.ts";
import { verifySwarmRuntime } from "../../../test/api/swarm-runtime.fixture.js";
import { expect, test, type Product } from "./system-fixture.js";

test.use({ productEnvironment: { SCIENCE_AGENT_EXECUTOR: "jiuwenswarm" } });
test.beforeAll(verifySwarmRuntime);
const tag = ["@category:st", "@status:external", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked", "@swarm:required"];
const packageTitle = "Calibration package";
const prompt = "Record the calibration observation before packaging it.";

function packageResponse(page: Page, suffix: string, predicate = (_response: Response) => true) {
  return page.waitForResponse(response => {
    const path = new URL(response.url()).pathname;
    return path.includes("/research-package/") && path.endsWith(suffix) && predicate(response);
  });
}

async function send(page: Page, product: Product, session: string, content: string) {
  await page.locator("#composer-textarea").fill(content);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const find = async () => (await product.api(`/api/sessions/${session}/runs`) as SessionRun[]).find(row => row.prompt === content);
  await expect.poll(async () => (await find())?.status, { timeout: 40_000 }).toBe("completed");
  expect((await find())?.assistantMessageId).toBeTruthy();
}

async function setup(page: Page, product: Product, session: string) {
  const path = `/api/sessions/${session}`;
  await product.api(path, { title: packageTitle, enabledSkillIds: [], skillSelectionMode: "selected" }, "PATCH");
  await page.reload();
  const row = page.locator(".side-session-name").filter({ hasText: packageTitle });
  await row.click();
  await expect(page.locator(".task-head-title")).toHaveText(packageTitle);
  await send(page, product, session, prompt);
  const upload = async (name: string, bytes: string) => {
    const response = await page.request.post(`${product.origin}${path}/workspace/upload`, {
      headers: { authorization: `Bearer ${product.token}` },
      multipart: { files: { name, buffer: Buffer.from(bytes), mimeType: "text/plain" } },
    });
    expect(response.status(), await response.text()).toBe(201);
    expect((await response.json()).uploaded).toEqual([expect.objectContaining({ path: name, status: "created" })]);
  };
  return { upload };
}

async function exportDialog(page: Page) {
  const row = page.locator(".side-sub.is-active");
  await row.locator(".side-session-name").hover();
  await row.getByRole("button", { name: "Session menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Export", exact: true }).press("ArrowRight");
  await page.getByRole("menu", { name: "Export", exact: true }).getByRole("menuitem", { name: "Export conversation", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Export conversation" });
  await expect(dialog.getByRole("button", { name: "Start export", exact: true })).toBeEnabled({ timeout: 20_000 });
  return dialog;
}

async function download(page: Page) {
  const pending = page.waitForEvent("download", { timeout: 45_000 });
  await page.getByRole("dialog", { name: "Export conversation" }).getByRole("button", { name: "Start export", exact: true }).click();
  const file = await pending;
  expect(file.suggestedFilename()).toMatch(/\.sdresearch$/u);
  expect(await file.failure()).toBeNull();
  const bytes = await readFile((await file.path())!);
  expect([...bytes.subarray(0, 2)]).toEqual([0x1f, 0x8b]);
  return { name: file.suggestedFilename(), mimeType: "application/octet-stream", buffer: bytes };
}

async function importDialog(page: Page, project: string) {
  await page.getByRole("button", { name: "Import conversation", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Import conversation" });
  await dialog.locator(".research-import-select").selectOption(project);
  return dialog;
}

async function inspect(page: Page, dialog: Awaited<ReturnType<typeof importDialog>>, file: Awaited<ReturnType<typeof download>>) {
  const response = packageResponse(page, "/inspect");
  await dialog.locator(".research-package-upload-input").setInputFiles(file);
  const accepted = await response;
  expect(accepted.status(), await accepted.text()).toBe(200);
  const receipt = await accepted.json();
  expect(receipt.manifest.source.title).toBeTruthy();
  await expect(dialog.locator(".research-import-meta")).toContainText(receipt.manifest.source.title);
  return accepted;
}

test("Desktop imports a trimmed complete package from a completed Swarm conversation with the exact selected workspace bytes", { tag }, async ({ page, product, workspace }) => {
  const f = await setup(page, product, workspace.sessionId);
  const kept = "checked-observation.txt", skipped = "unselected-observation.txt";
  const body = "Calibrated spectral intensity 0.442";
  await f.upload(kept, body);
  await f.upload(skipped, "Uncalibrated control 0.126");
  const dialog = await exportDialog(page);
  await dialog.getByRole("button", { name: /^Complete\b/u }).click();
  const omit = dialog.locator(`.research-file-grid label[title="${skipped}"]`).getByRole("checkbox");
  await expect(omit).toBeChecked();
  await omit.uncheck();
  const started = packageResponse(page, "/exports", response => response.request().method() === "POST");
  const file = await download(page);
  expect((await started).request().postDataJSON()).toMatchObject({ level: "complete", filePaths: [kept] });
  const importer = await importDialog(page, workspace.id);
  await inspect(page, importer, file);
  const imported = packageResponse(page, "/import");
  await importer.getByRole("button", { name: "Import", exact: true }).click();
  const restored = await imported;
  expect(restored.ok(), await restored.text()).toBe(true);
  const { importedSessionIds: [id] } = await restored.json();
  await expect(page.locator(".conversation")).toContainText(prompt);
  await expect(page.locator("#composer-textarea")).toHaveCount(0);
  const read = (path: string) => page.request.get(`${product.origin}/api/sessions/${id}/file?${new URLSearchParams({ path })}`, { headers: { authorization: `Bearer ${product.token}` } });
  const included = await read(kept);
  expect(included.status()).toBe(200);
  expect(await included.text()).toBe(body);
  expect((await read(skipped)).status()).toBe(404);
});

test("Desktop retries import with the original Swarm package bytes after an inspected receipt is lost on Control restart", { tag }, async ({ page, product, workspace }) => {
  await setup(page, product, workspace.sessionId);
  await exportDialog(page);
  const file = await download(page);
  const dialog = await importDialog(page, workspace.id);
  const preview = await inspect(page, dialog, file);
  const { packageChecksum } = await preview.json();
  expect(packageChecksum).toBeTruthy();
  await product.restartApi();
  const cacheMiss = packageResponse(page, "/import", response => response.status() === 409);
  const fallback = packageResponse(page, "/import", response => response.ok());
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  const expired = await cacheMiss;
  expect(new URL(expired.url()).searchParams.get("inspectionChecksum")).toBe(packageChecksum);
  expect(expired.request().postDataBuffer()).toBeNull();
  const saved = await fallback;
  expect(new URL(saved.url()).searchParams.has("inspectionChecksum")).toBe(false);
  expect(saved.request().postDataBuffer()).toEqual(file.buffer);
  await expect(page.locator(".conversation")).toContainText(prompt);
  await expect(page.locator(".research-package-resume")).toBeVisible();
});

test("Desktop replaces a rejected local archive with a valid Swarm package and creates only the confirmed snapshot", { tag }, async ({ page, product, workspace }) => {
  await setup(page, product, workspace.sessionId);
  await exportDialog(page);
  const file = await download(page);
  const dialog = await importDialog(page, workspace.id);
  const confirm = dialog.getByRole("button", { name: "Import", exact: true });
  const rejected = packageResponse(page, "/inspect");
  await dialog.locator(".research-package-upload-input").setInputFiles({ ...file, name: "invalid.sdresearch", buffer: Buffer.from("Incomplete local draft") });
  expect((await rejected).ok()).toBe(false);
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(confirm).toBeDisabled();
  const sessions = () => product.api(`/api/projects/${workspace.id}/sessions`) as Promise<SessionDetail[]>;
  expect((await sessions()).map(row => row.id)).toEqual([workspace.sessionId]);
  await inspect(page, dialog, file);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await confirm.click();
  await expect(page.locator(".research-package-resume")).toBeVisible();
  const rows = await sessions();
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.id !== workspace.sessionId)?.researchSnapshot?.role).toBe("imported_snapshot");
});

test("Desktop continues a restored Swarm package as a separate writable session with its own durable reply", { tag }, async ({ page, product, workspace }) => {
  await setup(page, product, workspace.sessionId);
  await exportDialog(page);
  const file = await download(page);
  const dialog = await importDialog(page, workspace.id);
  await inspect(page, dialog, file);
  const imported = packageResponse(page, "/import");
  await dialog.getByRole("button", { name: "Import", exact: true }).click();
  const { importedSessionIds: [snapshot] } = await (await imported).json();
  const admitted = page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === `/api/sessions/${snapshot}/research-continuations`);
  await page.getByRole("button", { name: "Continue chatting", exact: true }).click();
  const operation = await admitted;
  expect(operation.status()).toBe(202);
  const { id } = await operation.json() as ResearchContinuationOperation;
  const read = () => product.api(`/api/sessions/${snapshot}/research-continuations/${id}`) as Promise<ResearchContinuationOperation>;
  await expect.poll(async () => (await read()).state).toBe("ready");
  const { entrySessionId } = await read();
  expect(entrySessionId).toBeTruthy();
  expect(entrySessionId).not.toBe(snapshot);
  expect(entrySessionId).not.toBe(workspace.sessionId);
  const followup = "Continue the copied calibration with a second reproducible observation.";
  await expect(page.locator(".conversation")).toContainText(prompt);
  await send(page, product, entrySessionId!, followup);
  const details = (sessionId: string) => product.api(`/api/sessions/${sessionId}`) as Promise<SessionDetail>;
  expect((await details(entrySessionId!)).messages.some(row => row.content === followup)).toBe(true);
  expect((await details(snapshot)).messages.some(row => row.content === followup)).toBe(false);
  expect((await details(workspace.sessionId)).messages.some(row => row.content === followup)).toBe(false);
});

interface TarEntry { path: string; bytes: Buffer }

/** The archive is plain ustar (the package writer creates it); this reads and writes the same minimal header the writer emits. */
function readTarEntries(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (!header.some((byte) => byte !== 0)) break;
    const path = header.subarray(0, 100).toString("utf8").replace(/\0.*$/su, "");
    const size = Number.parseInt(header.subarray(124, 136).toString("ascii").replace(/\0.*$/su, "").trim() || "0", 8);
    entries.push({ path, bytes: Buffer.from(tar.subarray(offset + 512, offset + 512 + size)) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function writeTarEntries(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512);
    header.write(entry.path, 0, "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${entry.bytes.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.write("        ", 148, "ascii");
    header[156] = 0x30;
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    parts.push(header, entry.bytes, Buffer.alloc((512 - (entry.bytes.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

test("Desktop refuses corrupt, old-schema, tampered and oversized research packages without importing, then imports the valid package", { tag }, async ({ page, product, workspace }) => {
  await setup(page, product, workspace.sessionId);
  await exportDialog(page);
  const valid = await download(page);
  const entries = readTarEntries(gunzipSync(valid.buffer));
  const manifestEntry = entries.find((entry) => entry.path === "manifest.json");
  expect(manifestEntry, "an exported package carries manifest.json").toBeTruthy();
  const manifest = JSON.parse(manifestEntry!.bytes.toString("utf8")) as Record<string, unknown>;

  const corrupt = Buffer.from(valid.buffer);
  corrupt[Math.floor(corrupt.length / 2)] ^= 0xff;
  const replace = (entryPath: string, mutate: (bytes: Buffer) => Buffer) =>
    entries.map((entry) => entry.path === entryPath ? { path: entry.path, bytes: mutate(entry.bytes) } : entry);
  const repack = (changed: readonly TarEntry[], name: string) =>
    ({ name, mimeType: "application/octet-stream", buffer: gzipSync(writeTarEntries(changed)) });
  const oldSchema = repack(
    replace("manifest.json", () => Buffer.from(JSON.stringify({ ...manifest, schemaVersion: 0 }), "utf8")),
    "old-schema.sdresearch",
  );
  const tampered = repack(
    replace("records.json", (bytes) => Buffer.concat([bytes, Buffer.from(" ", "utf8")])),
    "tampered.sdresearch",
  );
  // One entry over the package contract's entry bound: a real archive whose byte size stays small because the entries are empty.
  const oversized = {
    name: "oversized.sdresearch",
    mimeType: "application/octet-stream",
    buffer: gzipSync(writeTarEntries(Array.from({ length: RESEARCH_PACKAGE_MAX_ENTRIES + 1 }, (_, index) => ({
      path: `entry-${index}`, bytes: Buffer.alloc(0),
    })))),
  };

  const dialog = await importDialog(page, workspace.id);
  const confirm = dialog.getByRole("button", { name: "Import", exact: true });
  const sessions = () => product.api(`/api/projects/${workspace.id}/sessions`) as Promise<SessionDetail[]>;
  const before = (await sessions()).map((row) => row.id);
  const refusals = [
    { file: { ...valid, name: "corrupt.sdresearch", buffer: corrupt }, code: "RESEARCH_PACKAGE_INVALID", text: "not a valid research package" },
    { file: oldSchema, code: "RESEARCH_PACKAGE_SCHEMA_UNSUPPORTED", text: "newer version" },
    { file: tampered, code: "RESEARCH_PACKAGE_INVALID", text: "checksum mismatch" },
    { file: oversized, code: "RESEARCH_PACKAGE_INVALID", text: "exceeds its limits" },
  ];
  for (const refusal of refusals) {
    const refused = packageResponse(page, "/inspect");
    await dialog.locator(".research-package-upload-input").setInputFiles(refusal.file);
    const response = await refused;
    expect(response.ok(), refusal.file.name).toBe(false);
    expect((await response.json() as { code?: string }).code, refusal.file.name).toBe(refusal.code);
    await expect(dialog.getByRole("alert"), refusal.file.name).toContainText(refusal.text);
    await expect(confirm, refusal.file.name).toBeDisabled();
    expect((await sessions()).map((row) => row.id), `${refusal.file.name} must not add a session`).toEqual(before);
  }

  // The valid package still imports after the refused attempts, and the receipt stays readable.
  await inspect(page, dialog, valid);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(dialog.locator(".research-import-omissions")).toBeVisible();
  const imported = packageResponse(page, "/import");
  await confirm.click();
  const restored = await imported;
  expect(restored.ok(), await restored.text()).toBe(true);
  const { importedSessionIds: [snapshot] } = await restored.json();
  const rows = await sessions();
  expect(rows.map((row) => row.id).sort()).toEqual([...before, snapshot].sort());
  expect(rows.find((row) => row.id === snapshot)?.researchSnapshot?.role).toBe("imported_snapshot");
});
