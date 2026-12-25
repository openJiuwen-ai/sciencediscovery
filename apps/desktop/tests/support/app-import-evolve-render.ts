// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

/**
 * Mount the real App against a local helper and walk the import entry into
 * Evolve continue and history evidence. Child panels are not mounted on
 * their own, so a missing App entry fails this journey.
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import React from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./dom-renderer.js";
import { GUIDE_STORAGE_KEY, LOCALE_STORAGE_KEY } from "../../src/state/storage.js";

const [language, origin, packagePath] = process.argv.slice(2);
assert.ok(language === "zh-CN" || language === "en");
assert.ok(origin);
assert.ok(packagePath);

const storage = new Map<string, string>([
  [GUIDE_STORAGE_KEY, "1"],
  [LOCALE_STORAGE_KEY, language],
  ["sciencediscovery-token", "test-token"],
]);
const localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};
const fakeWindow = Object.assign(new EventTarget(), {
  innerWidth: 1440,
  localStorage,
  sdShell: { wizardIntroDone: true },
  location: { hash: "", pathname: "/", origin, href: `${origin}/` },
  history: { replaceState: () => {}, state: null },
  setInterval,
  clearInterval,
  setTimeout,
  clearTimeout,
});
const fakeDocument = Object.assign(new EventTarget(), {
  documentElement: { lang: "" },
  visibilityState: "visible",
  activeElement: null,
  querySelector: () => null,
  querySelectorAll: () => [],
});
class FakeHTMLElement {}
Object.assign(globalThis, {
  HTMLElement: FakeHTMLElement,
  React,
  window: fakeWindow,
  document: fakeDocument,
  localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const nativeFetch = globalThis.fetch.bind(globalThis);
const fetchLog: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const raw = typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
  const url = raw.startsWith("http://") || raw.startsWith("https://")
    ? raw
    : `${origin}${raw.startsWith("/") ? raw : `/${raw}`}`;
  try {
    const response = await nativeFetch(url, init);
    fetchLog.push(`${init?.method ?? "GET"} ${url.replace(origin, "")} ${response.status}`);
    return response;
  } catch (error) {
    fetchLog.push(`${init?.method ?? "GET"} ${url.replace(origin, "")} ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}) as typeof fetch;

register("./render-css-loader.mjs", import.meta.url);
const { App } = await import("../../src/App.js");
const { TEXT } = await import("../../src/text.js");

function textOf(node: ReactTestInstance | string | null | undefined): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  return (node.children ?? []).map((child) => textOf(child as ReactTestInstance | string)).join("");
}

async function waitFor(check: () => boolean, label: string, detail?: () => string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await act(async () => { await new Promise((resolveWait) => setTimeout(resolveWait, 50)); });
  }
  throw new Error(`timed out waiting for ${label}${detail ? `: ${detail()}` : ""}; last=${fetchLog.slice(-12).join(" | ")}`);
}

function buttons(root: ReactTestRenderer): ReactTestInstance[] {
  return root.root.findAll((node) => node.type === "button");
}

function buttonByText(root: ReactTestRenderer, label: string): ReactTestInstance | undefined {
  return buttons(root).find((node) => String(node.props.children) === label)
    ?? buttons(root).find((node) => textOf(node) === label);
}

async function click(node: ReactTestInstance): Promise<void> {
  const onClick = node.props.onClick as ((event?: unknown) => void) | undefined;
  await act(async () => { onClick?.({ preventDefault() {}, stopPropagation() {} }); });
}

const packageBytes = await readFile(packagePath);
const file = new File([packageBytes], "synthetic-history.sdresearch");

let app: ReactTestRenderer | undefined;
await act(async () => {
  app = create(React.createElement(App, { initialToken: "test-token" }));
});

await waitFor(
  () => Boolean(buttonByText(app!, TEXT.researchPackage.import)),
  "import entry",
  () => textOf(app!.root).slice(0, 400),
);
await waitFor(
  () => fetchLog.some((line) => line.includes("/api/inbox")),
  "inbox project",
  () => fetchLog.slice(-8).join(" | "),
);
await click(buttonByText(app!, TEXT.researchPackage.import)!);

await waitFor(
  () => app!.root.findAll((node) => node.props.className === "research-import-select").length > 0,
  "import project select",
  () => textOf(app!.root).slice(0, 400),
);
const projectSelect = app!.root.findAll((node) => node.props.className === "research-import-select")[0]!;
assert.equal(projectSelect.props.value, "", "import dialog keeps the default Sessions destination");
assert.equal(
  projectSelect.findAll((node) => node.type === "option").some((node) => String(node.props.children) === TEXT.researchPackage.noProject),
  true,
);

const fileInput = app!.root.findAll((node) =>
  node.type === "input" && node.props.type === "file" && String(node.props.className).includes("research-package-upload-input"))[0];
assert.ok(fileInput, "import dialog is missing the file entry");
await act(async () => {
  const onChange = fileInput!.props.onChange as (event: { target: { files: File[] } }) => void;
  onChange({ target: { files: [file] } });
});
await waitFor(
  () => fetchLog.some((line) => line.includes("/research-package/inspect")),
  "inspect request",
  () => fetchLog.filter((line) => line.startsWith("POST") || line.includes("inbox") || line.includes("research-package")).join(" | ") || fetchLog.slice(-8).join(" | "),
);
await waitFor(
  () => {
    const confirm = buttonByText(app!, TEXT.researchPackage.confirmImport);
    return Boolean(confirm && !confirm.props.disabled);
  },
  "import inspection",
  () => `${textOf(app!.root).slice(0, 500)} inspect=${fetchLog.filter((line) => line.includes("inspect")).join(" | ")}`,
);
await click(buttonByText(app!, TEXT.researchPackage.confirmImport)!);

await waitFor(
  () => textOf(app!.root).includes(TEXT.researchPackage.readOnlyTitle),
  "imported snapshot conversation column",
  () => textOf(app!.root).slice(0, 600),
);
const runOpen = app!.root.findAll((node) =>
  node.type === "button" && String(node.props.className).includes("evolve-run-open"))[0];
assert.ok(runOpen, "imported snapshot is missing the Evolve run card");
await click(runOpen!);
await waitFor(
  () => Boolean(buttonByText(app!, TEXT.researchCase.memoryTitle)),
  "imported snapshot Memory card",
  () => textOf(app!.root).slice(0, 800),
);
await click(buttonByText(app!, TEXT.researchCase.memoryTitle)!);
await waitFor(
  () => textOf(app!.root).includes(TEXT.researchHistory.title),
  "imported snapshot history channels",
  () => textOf(app!.root).slice(0, 800),
);
assert.equal(textOf(app!.root).includes(TEXT.researchHistory.nativeUnverified), true);

await waitFor(
  () => app!.root.findAll((node) => node.type === "option")
    .some((node) => textOf(node).includes("seq.fa") || String(node.props.children) === "seq.fa"),
  "mapped seq.fa option",
  () => textOf(app!.root).slice(0, 600),
);
const historySelects = app!.root.findAll((node) =>
  node.type === "select" && node.findAll((child) => child.type === "option")
    .some((option) => String(option.props.children) === "seq.fa" || textOf(option).includes("seq.fa")));
assert.ok(historySelects[0], "history query is missing the mapped artifact select");
const selectedArtifact = historySelects[0]!.findAll((node) => node.type === "option")
  .find((node) => node.props.value === historySelects[0]!.props.value);
assert.equal(
  String(selectedArtifact?.props.children ?? textOf(selectedArtifact)).includes("seq.fa"),
  true,
  "history query defaulted to a research-case record",
);

await waitFor(
  () => {
    const query = buttonByText(app!, TEXT.researchHistory.query);
    return Boolean(query && !query.props.disabled);
  },
  "snapshot history query button",
);
await click(buttonByText(app!, TEXT.researchHistory.query)!);
await waitFor(
  () => textOf(app!.root).includes("seq.fa") && (
    textOf(app!.root).includes(TEXT.researchHistory.hits(TEXT.researchHistory.sequence))
    || textOf(app!.root).includes("版本")
  ),
  "snapshot history citation",
  () => textOf(app!.root).slice(0, 800),
);

const continueChat = buttonByText(app!, TEXT.researchPackage.continue);
assert.ok(continueChat, "snapshot is missing the writable-copy entry");
assert.equal(continueChat!.props.disabled, false);
await click(continueChat!);
await waitFor(
  () => !textOf(app!.root).includes(TEXT.researchPackage.readOnlyTitle)
    && textOf(app!.root).includes(TEXT.evolve.openPanel),
  "writable copy Evolve card",
  () => textOf(app!.root).slice(0, 800),
);

const openPanel = app!.root.findAll((node) =>
  node.type === "button" && String(node.props.className).includes("evolve-run-open"))[0];
assert.ok(openPanel, "copy conversation is missing the Evolve run card");
await click(openPanel!);
await waitFor(
  () => textOf(app!.root).includes(TEXT.evolve.continueRound.title),
  "Evolve continue panel from App 任务 tab",
  () => textOf(app!.root).slice(0, 800),
);
assert.equal(textOf(app!.root).includes(TEXT.evolve.continueRound.snapshot), false);

await waitFor(
  () => textOf(app!.root).includes(TEXT.evolve.continueRound.retrieval),
  "copy continue retrieval switch",
  () => textOf(app!.root).slice(0, 800),
);
const retrievalLabel = app!.root.findAll((node) =>
  node.type === "label" && textOf(node).includes(TEXT.evolve.continueRound.retrieval))[0];
const retrieval = retrievalLabel?.findAll((node) => node.type === "input" && node.props.type === "checkbox")[0];
assert.ok(retrieval, "copy continue panel is missing the history retrieval checkbox");
await act(async () => {
  const onChange = retrieval!.props.onChange as (event: { target: { checked: boolean } }) => void;
  onChange({ target: { checked: true } });
});
await waitFor(
  () => app!.root.findAll((node) => node.type === "option")
    .some((node) => String(node.props.children).startsWith("seq.fa")),
  "copy mapped seq.fa option",
);
const continueSelect = app!.root.findAll((node) => node.type === "select")
  .find((node) => node.findAll((child) => child.type === "option")
    .some((option) => String(option.props.children).startsWith("seq.fa")));
assert.ok(continueSelect, "continue panel is missing the mapped artifact select");
const continueSelected = continueSelect!.findAll((node) => node.type === "option")
  .find((node) => node.props.value === continueSelect!.props.value);
assert.equal(String(continueSelected?.props.children ?? "").startsWith("seq.fa"), true);

await waitFor(
  () => Boolean(buttonByText(app!, TEXT.evolve.continueRound.preview)),
  "preview button",
);
await click(buttonByText(app!, TEXT.evolve.continueRound.preview)!);
await waitFor(
  () => app!.root.findAll((node) => node.props.className === "evolve-continue-preview").length > 0,
  "history preview",
  () => textOf(app!.root).slice(0, 800),
);

await click(buttonByText(app!, TEXT.evolve.continueRound.continue)!);
await waitFor(
  () => fetchLog.some((line) => line.includes("/continue") && line.includes(" 201")),
  "continue POST 201",
  () => fetchLog.filter((line) => line.includes("continue")).join(" | "),
);
await waitFor(
  () => app!.root.findAll((node) =>
    node.type === "button" && String(node.props.className).includes("evolve-run-open")).length >= 2,
  "child run card",
  () => textOf(app!.root).slice(0, 800),
);
const childCard = app!.root.findAll((node) =>
  node.type === "button" && String(node.props.className).includes("evolve-run-open"))[0];
assert.ok(childCard, "copy conversation is missing the child run card");
await click(childCard!);
await waitFor(
  () => fetchLog.some((line) => line.startsWith("GET ") && line.includes("/continue") && line.includes(" 200")),
  "child continue receipt GET",
  () => fetchLog.filter((line) => line.includes("continue")).join(" | "),
);
await waitFor(
  () => {
    const panel = app!.root.findAll((node) => String(node.props.className ?? "").includes("evolve-continue"))[0];
    const receipt = panel?.findAll((node) => node.props.className === "evolve-continue-result")[0];
    if (!receipt) return false;
    const text = textOf(receipt);
    return text.includes(TEXT.evolve.continueRound.reused("A, B"))
      && text.includes(TEXT.evolve.continueRound.recomputed("n3"));
  },
  "panel continue receipt",
  () => {
    const panel = app!.root.findAll((node) => String(node.props.className ?? "").includes("evolve-continue"))[0];
    return panel ? textOf(panel).slice(0, 800) : textOf(app!.root).slice(0, 800);
  },
);
const continuePanel = app!.root.findAll((node) => String(node.props.className ?? "").includes("evolve-continue"))[0];
assert.ok(continuePanel, "Evolve continue panel is missing after continue");
const receipt = continuePanel!.findAll((node) => node.props.className === "evolve-continue-result")[0];
assert.ok(receipt, "continue panel is missing the verified receipt");
const receiptText = textOf(receipt);
assert.equal(receiptText.includes(TEXT.evolve.continueRound.reused("A, B")), true, receiptText);
assert.equal(receiptText.includes(TEXT.evolve.continueRound.recomputed("n3")), true, receiptText);
const citations = receipt!.findAll((node) => node.props.className === "evolve-continue-retrieval")[0];
assert.ok(citations, "continue receipt is missing verified history citations");
const citationText = textOf(citations);
assert.equal(citationText.includes("seq.fa"), true, citationText);
assert.equal(/[a-f0-9]{64}/.test(citationText), true, citationText);

process.stdout.write(`${JSON.stringify({
  ok: true,
  language,
  nativeVerified: false,
})}\n`);
await act(async () => { app!.unmount(); });
