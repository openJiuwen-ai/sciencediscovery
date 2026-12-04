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

import React from "react";
import assert from "node:assert/strict";
import { createTest } from "../../../test/support/tagged/compat.mjs";

import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import type {
  SkillDescriptor,
  SkillDetail,
  SkillMarketplaceCatalog,
  SkillMarketplaceEntry,
  SkillMarketplaceEntryDetail,
  SkillMarketplaceInstallation,
} from "../src/api/types.js";
import type { ConfirmRequest } from "../src/app/use-workspace.js";
import { EN } from "../src/text/en.js";
import { TEXT } from "../src/text.js";
import { ZH } from "../src/text/zh.js";
import { SkillMarketplaceView } from "../src/views/settings/SkillMarketplaceView.js";
import { SkillsSettings } from "../src/views/settings/SkillsSettings.js";
import { StubClient } from "./api-stub.js";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "./support/dom-renderer.js";

const { test } = createTest(import.meta.url, { tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"] });

// The menus and dialogs listen on `document`; these cases drive state only.
Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: {
  addEventListener() {}, removeEventListener() {},
} });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });

const SNAPSHOT = "a".repeat(64);

function installation(value: SkillMarketplaceInstallation): SkillMarketplaceInstallation {
  return value;
}

function entry(over: Partial<SkillMarketplaceEntry> = {}): SkillMarketplaceEntry {
  const name = over.name ?? "alpha";
  return {
    assetId: over.assetId ?? `biology/bioinformatics/${name}`,
    author: "ScienceDiscovery",
    category: { domain: "biology", subdomain: "bioinformatics" },
    description: "Aligns sequences and reports the differences.",
    download: { sha256: "b".repeat(64), size: 2_048 },
    hardware: "cpu",
    labels: {
      domain: { en: "Biology", zh: "生物" },
      hardware: { en: "CPU", zh: "CPU" },
      subdomain: { en: "Bioinformatics", zh: "生物信息" },
      type: { en: "Tool", zh: "工具" },
    },
    name,
    source: "github.com/science/skills",
    type: "tool",
    version: "1.0.0",
    installation: installation({ kind: "not-installed" }),
    ...over,
  };
}

function catalog(entries: SkillMarketplaceEntry[], over: Partial<SkillMarketplaceCatalog> = {}): SkillMarketplaceCatalog {
  return {
    entries,
    fetchedAt: "2026-12-02T08:00:00.000Z",
    refreshing: false,
    snapshotId: SNAPSHOT,
    stale: false,
    ...over,
  };
}

function installed(over: Partial<SkillDescriptor> & { name: string }): SkillDescriptor {
  return {
    currentRevision: 1,
    diagnostics: [],
    hash: "hash",
    id: over.name,
    readOnly: false,
    resourceSummary: { bytes: 0, files: 0, kinds: { asset: 0, other: 0, reference: 0, script: 0 } },
    source: "managed",
    version: "revision:1",
    description: `${over.name} skill`,
    ...over,
  };
}

function entryDetail(target: SkillMarketplaceEntry): SkillMarketplaceEntryDetail {
  return {
    ...target,
    instructions: `# ${target.name}\n\nRead carefully.`,
    resources: [],
  };
}

const skillDetail = (name: string): SkillDetail => ({
  ...installed({ name }),
  frontmatter: {},
  instructions: "Read carefully.",
  resources: [],
});

/** Resolve promises an effect started and re-render what they set. */
async function settle(turns = 4): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

async function mount(node: React.ReactElement): Promise<ReactTestRenderer> {
  let view: ReactTestRenderer | undefined;
  await act(async () => { view = create(node); });
  assert.ok(view);
  await settle();
  return view;
}

function buttons(node: ReactTestRenderer | ReactTestInstance, label: string) {
  const root = "root" in node ? node.root : node;
  return root.findAllByType("button").filter((button) => (
    Array.isArray(button.children)
      ? button.children.some((child) => child === label)
      : button.children === label
  ));
}

function button(node: ReactTestRenderer | ReactTestInstance, label: string) {
  const found = buttons(node, label)[0];
  assert.ok(found, `no button labelled ${label}`);
  return found;
}

function marketplaceCard(view: ReactTestRenderer, name: string) {
  const card = view.root.findAllByProps({ className: "settings-card skill-card skill-marketplace-card" })
    .find((node) => node.findAllByType("strong").some((strong) => strong.children.includes(name)));
  assert.ok(card, `no marketplace card for ${name}`);
  return card;
}

async function openMarketplace(view: ReactTestRenderer): Promise<void> {
  await act(async () => {
    button(view, TEXT.settings.skills.marketplace.entry).props.onClick();
  });
  await settle();
}

async function pressInstall(view: ReactTestRenderer, name: string, asks: ConfirmRequest[]): Promise<ConfirmRequest> {
  const before = asks.length;
  await act(async () => {
    button(marketplaceCard(view, name), TEXT.settings.skills.marketplace.install).props.onClick();
  });
  await settle();
  assert.equal(asks.length, before + 1, "安装 did not ask for confirmation");
  return asks.at(-1)!;
}

/** Press one install-like control in `scope` and return the confirmation it made. */
async function pressAction(
  scope: ReactTestRenderer | ReactTestInstance,
  label: string,
  asks: ConfirmRequest[],
): Promise<ConfirmRequest> {
  const before = asks.length;
  await act(async () => { button(scope, label).props.onClick(); });
  await settle();
  assert.equal(asks.length, before + 1, `${label} did not ask for confirmation`);
  return asks.at(-1)!;
}

const marketplacePage = (
  stub: StubClient,
  skills: SkillDescriptor[] = [],
  swarm: Array<Record<string, unknown>> = [],
) => {
  stub.reply(skills).reply({ backend: swarm.length > 0 ? "jiuwenswarm" : "native", skills: swarm });
  return stub;
};

test("no hub hides the marketplace entry and still leaves 添加技能 in place", async () => {
  const stub = marketplacePage(new StubClient(), [installed({ name: "review" })]);
  const view = await mount(<SkillsSettings client={stub.asClient()} />);
  try {
    assert.equal(buttons(view, TEXT.settings.skills.marketplace.entry).length, 0,
      "a marketplace entry is offered without a configured hub");
    assert.equal(buttons(view, TEXT.settings.skills.addMenu.label).length, 1, "添加技能 disappeared with the probe");
    assert.ok(stub.calls.some((call) => call.path === "/api/skill-marketplace/catalog"),
      "the page did not probe whether a hub exists");
  } finally { await act(async () => { view.unmount(); }); }
});

test("entering the marketplace shows its breadcrumb and one card per listed entry", async () => {
  const entries = [entry({ name: "alpha" }), entry({ assetId: "biology/genetics/beta", name: "beta" })];
  const stub = marketplacePage(new StubClient()).replyMarketplace(catalog(entries));
  const view = await mount(<SkillsSettings client={stub.asClient()} />);
  try {
    await openMarketplace(view);
    const markup = JSON.stringify(view.toJSON());
    assert.ok(markup.includes(TEXT.settings.skills.marketplace.title), "the breadcrumb does not name 技能广场");
    assert.equal(view.root.findAllByProps({ className: "settings-card skill-card skill-marketplace-card" }).length, entries.length);
    assert.ok(markup.includes(TEXT.settings.skills.marketplace.results(entries.length, entries.length)));
  } finally { await act(async () => { view.unmount(); }); }
});

test("search, discipline, install-state and type narrow the grid and the result count", async () => {
  const alpha = entry({
    assetId: "biology/bioinformatics/alpha",
    description: "Aligns long nucleotide sequences.",
    name: "alpha",
  });
  const beta = entry({
    assetId: "chemistry/quantum/beta",
    category: { domain: "chemistry", subdomain: "quantum" },
    description: "Folds a molecule.",
    installation: { kind: "installed", locallyModified: false, revision: 1, skillId: "beta", updateAvailable: false },
    labels: { domain: { en: "Chemistry", zh: "化学" }, subdomain: { en: "Quantum", zh: "量子" }, type: { en: "Tool", zh: "工具" } },
    name: "beta",
    type: "tool",
  });
  const stub = marketplacePage(new StubClient()).replyMarketplace(catalog([alpha, beta]));
  const view = await mount(<SkillsSettings client={stub.asClient()} />);
  try {
    await openMarketplace(view);
    assert.equal(view.root.findAllByProps({ className: "settings-card skill-card skill-marketplace-card" }).length, 2);
    assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.settings.skills.marketplace.results(2, 2)));

    // The search reads the description as well as the name.
    const search = view.root.findAllByType("input")
      .find((input) => input.props["aria-label"] === TEXT.settings.skills.marketplace.search);
    assert.ok(search);
    await act(async () => { search.props.onChange({ target: { value: "nucleotide" } }); });
    assert.equal(view.root.findAllByProps({ className: "settings-card skill-card skill-marketplace-card" }).length, 1);
    assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.settings.skills.marketplace.results(1, 2)));

    await act(async () => { search.props.onChange({ target: { value: "" } }); });
    const discipline = view.root.findAllByType("select")
      .find((select) => select.props["aria-label"] === TEXT.settings.skills.marketplace.discipline);
    assert.ok(discipline);
    await act(async () => { discipline.props.onChange({ target: { value: "chemistry" } }); });
    assert.equal(view.root.findAllByProps({ className: "settings-card skill-card skill-marketplace-card" }).length, 1);
    const shown = JSON.stringify(view.toJSON());
    assert.ok(shown.includes("beta"), "the chemistry entry is not the one left");
    assert.ok(!shown.includes("Aligns long nucleotide"), "the biology entry survived the discipline filter");

    await act(async () => { discipline.props.onChange({ target: { value: "all" } }); });
    const state = view.root.findAllByType("select")
      .find((select) => select.props["aria-label"] === TEXT.settings.skills.marketplace.installation);
    assert.ok(state);
    await act(async () => { state.props.onChange({ target: { value: "not-installed" } }); });
    const filtered = JSON.stringify(view.toJSON());
    assert.ok(filtered.includes(TEXT.settings.skills.marketplace.results(1, 2)));
    assert.ok(!filtered.includes("Folds a molecule"), "an installed entry survived the 未安装 filter");
  } finally { await act(async () => { view.unmount(); }); }
});

test("the five install states draw their own control", async () => {
  const entries = [
    entry({ name: "alpha" }),
    entry({
      assetId: "biology/bioinformatics/beta",
      installation: { kind: "installed", locallyModified: false, revision: 1, skillId: "beta", updateAvailable: false },
      name: "beta",
    }),
    entry({
      assetId: "biology/bioinformatics/gamma",
      installation: { kind: "installed", locallyModified: true, revision: 2, skillId: "gamma", updateAvailable: true },
      name: "gamma",
    }),
    entry({
      assetId: "biology/bioinformatics/delta",
      installation: { kind: "name-taken", skillId: "delta" },
      name: "delta",
    }),
    entry({
      assetId: "biology/bioinformatics/Bad_Name",
      installation: { kind: "incompatible", reason: "name-rule" },
      name: "Bad_Name",
    }),
  ];
  const stub = marketplacePage(new StubClient()).replyMarketplace(catalog(entries));
  const view = await mount(<SkillsSettings client={stub.asClient()} />);
  try {
    await openMarketplace(view);
    assert.equal(buttons(marketplaceCard(view, "alpha"), TEXT.settings.skills.marketplace.install).length, 1);
    assert.equal(buttons(marketplaceCard(view, "beta"), TEXT.settings.skills.marketplace.installed).length, 1);
    assert.equal(buttons(marketplaceCard(view, "gamma"), TEXT.settings.skills.marketplace.update).length, 1);
    assert.equal(buttons(marketplaceCard(view, "delta"), TEXT.settings.skills.marketplace.viewDetail).length, 1);
    const unavailable = button(marketplaceCard(view, "Bad_Name"), TEXT.settings.skills.marketplace.incompatible);
    assert.equal(unavailable.props.disabled, true);
    assert.equal(unavailable.props.title, TEXT.settings.skills.marketplace.incompatibleHint);
  } finally { await act(async () => { view.unmount(); }); }
});

test("install confirms, posts the listing, flips the card, enables the Skill and toasts", async () => {
  const alpha = entry({ name: "alpha" });
  const stub = marketplacePage(new StubClient(), [], [{ name: "alpha", skillId: "alpha", enabled: false, source: "sciencediscovery", description: "" }]);
  stub.replyMarketplace(catalog([alpha]));
  const asks: ConfirmRequest[] = [];
  const view = await mount(<SkillsSettings client={stub.asClient()} onConfirm={(request) => asks.push(request)} />);
  try {
    await openMarketplace(view);
    const ask = await pressInstall(view, "alpha", asks);
    assert.equal(ask.title, TEXT.settings.skills.marketplace.confirmInstallTitle("alpha"));
    assert.equal(ask.body, TEXT.settings.skills.marketplace.confirmInstallBody);

    stub.replyMarketplace({ skill: skillDetail("alpha"), status: "imported" });
    // afterInstall re-reads the installed list once.
    marketplacePage(stub, [installed({ name: "alpha" })], [{ name: "alpha", skillId: "alpha", enabled: true, source: "sciencediscovery", description: "" }]);
    await act(async () => { await ask.onAccept(); });
    await settle(8);

    const install = stub.calls.find((call) => call.path === "/api/skill-marketplace/install");
    assert.ok(install, "the install route was not called");
    assert.deepEqual(JSON.parse(String(install.init.body)), { assetId: alpha.assetId, snapshotId: SNAPSHOT });
    assert.equal(buttons(marketplaceCard(view, "alpha"), TEXT.settings.skills.marketplace.installed).length, 1,
      "the card did not flip to 已安装 in place");
    const enable = stub.calls.find((call) => call.path === "/api/jiuwenswarm/skills-by-id/alpha");
    assert.ok(enable, "the new Skill was not switched on");
    assert.deepEqual(JSON.parse(String(enable.init.body)), { enabled: true });
    assert.ok(JSON.stringify(view.toJSON()).includes(TEXT.settings.skills.marketplace.installedToast("alpha")),
      "no success toast");
  } finally { await act(async () => { view.unmount(); }); }
});

test("an update of a clean install asks, posts no revision and leaves the switch alone", async () => {
  const alpha = entry({
    name: "alpha",
    installation: installation({ kind: "installed", locallyModified: false, revision: 2, skillId: "alpha", updateAvailable: true }),
  });
  const stub = marketplacePage(new StubClient(), [installed({ name: "alpha", currentRevision: 2 })], [{ name: "alpha", skillId: "alpha", enabled: false, source: "sciencediscovery", description: "" }]);
  stub.replyMarketplace(catalog([alpha]));
  const asks: ConfirmRequest[] = [];
  const view = await mount(<SkillsSettings client={stub.asClient()} onConfirm={(request) => asks.push(request)} />);
  try {
    await openMarketplace(view);
    const ask = await pressAction(marketplaceCard(view, "alpha"), TEXT.settings.skills.marketplace.update, asks);
    assert.equal(ask.title, TEXT.settings.skills.marketplace.confirmUpdateTitle("alpha"));
    assert.equal(ask.body, TEXT.settings.skills.marketplace.confirmUpdateBody);

    stub.replyMarketplace({ skill: skillDetail("alpha"), status: "updated" });
    marketplacePage(stub, [installed({ name: "alpha", currentRevision: 3 })], [{ name: "alpha", skillId: "alpha", enabled: false, source: "sciencediscovery", description: "" }]);
    await act(async () => { await ask.onAccept(); });
    await settle(8);

    const install = stub.calls.find((call) => call.path === "/api/skill-marketplace/install");
    assert.ok(install, "the update route was not called");
    // The server names the installed revision itself for an unedited Skill.
    assert.deepEqual(JSON.parse(String(install.init.body)), { assetId: alpha.assetId, snapshotId: SNAPSHOT });
    assert.ok(!stub.calls.some((call) => call.path.startsWith("/api/jiuwenswarm/skills-by-id/")),
      "an update touched the enable switch");
  } finally { await act(async () => { view.unmount(); }); }
});

test("an update of a locally edited install warns, names the revision and keeps the switch off", async () => {
  const alpha = entry({
    name: "alpha",
    installation: installation({ kind: "installed", locallyModified: true, revision: 3, skillId: "alpha", updateAvailable: true }),
  });
  const stub = marketplacePage(new StubClient(), [installed({ name: "alpha", currentRevision: 3 })], [{ name: "alpha", skillId: "alpha", enabled: false, source: "sciencediscovery", description: "" }]);
  stub.replyMarketplace(catalog([alpha]));
  const asks: ConfirmRequest[] = [];
  const view = await mount(<SkillsSettings client={stub.asClient()} onConfirm={(request) => asks.push(request)} />);
  try {
    await openMarketplace(view);
    const ask = await pressAction(marketplaceCard(view, "alpha"), TEXT.settings.skills.marketplace.update, asks);
    assert.match(ask.body, new RegExp(TEXT.settings.skills.marketplace.locallyModified));

    stub.replyMarketplace({ skill: skillDetail("alpha"), status: "updated" });
    marketplacePage(stub, [installed({ name: "alpha", currentRevision: 4 })], [{ name: "alpha", skillId: "alpha", enabled: false, source: "sciencediscovery", description: "" }]);
    await act(async () => { await ask.onAccept(); });
    await settle(8);

    const install = stub.calls.find((call) => call.path === "/api/skill-marketplace/install");
    assert.ok(install, "the update route was not called");
    assert.deepEqual(JSON.parse(String(install.init.body)), {
      assetId: alpha.assetId,
      expectedRevision: 3,
      snapshotId: SNAPSHOT,
    });
    // The reader had the Skill switched off; replacing its files must not switch it on.
    assert.ok(!stub.calls.some((call) => call.path.startsWith("/api/jiuwenswarm/skills-by-id/")),
      "an update touched the enable switch");
  } finally { await act(async () => { view.unmount(); }); }
});

test("after content changed, 刷新 re-reads the listing, and the next install names that listing", async () => {
  const SECOND = "c".repeat(64);
  const alpha = entry({ name: "alpha" });
  const updated = entry({ name: "alpha", download: { sha256: SECOND, size: 4_096 } });
  const stub = marketplacePage(new StubClient());
  stub.replyMarketplace(catalog([alpha]));
  const asks: ConfirmRequest[] = [];
  const view = await mount(<SkillsSettings client={stub.asClient()} onConfirm={(request) => asks.push(request)} />);
  try {
    await openMarketplace(view);
    stub.replyMarketplace(entryDetail(alpha));
    await act(async () => {
      marketplaceCard(view, "alpha").findAllByProps({ className: "settings-card-main" })[0]!.props.onClick();
    });
    await settle();
    const ask = await pressAction(view, TEXT.settings.skills.marketplace.install, asks);
    stub.failMarketplace(new ApiRequestError("package changed", 409, "SKILL_HUB_CONTENT_CHANGED"));
    await act(async () => { await ask.onAccept(); });
    await settle();
    assert.ok(JSON.stringify(view.toJSON()).includes("b".repeat(64)), "the digest the first listing named is gone");

    // 刷新 brings a new snapshot and the document that belongs to it.
    stub.replyMarketplace(catalog([updated], { snapshotId: SECOND }));
    stub.replyMarketplace(entryDetail(updated));
    await act(async () => { button(view, TEXT.settings.skills.marketplace.remedy.refresh).props.onClick(); });
    await settle(8);
    assert.ok(JSON.stringify(view.toJSON()).includes(SECOND), "the refreshed digest is not shown");
    assert.ok(!JSON.stringify(view.toJSON()).includes("b".repeat(64)), "the old digest is still on screen");

    const next = await pressAction(view, TEXT.settings.skills.marketplace.install, asks);
    stub.replyMarketplace({ skill: skillDetail("alpha"), status: "imported" });
    await act(async () => { await next.onAccept(); });
    await settle(8);
    const installs = stub.calls.filter((call) => call.path === "/api/skill-marketplace/install");
    const body = JSON.parse(String(installs.at(-1)!.init.body));
    assert.equal(body.snapshotId, SECOND, "the install named a listing the reader did not see");
  } finally { await act(async () => { view.unmount(); }); }
});

test("a revision conflict on an installed entry offers 刷新, not the name's owner", async () => {
  const alpha = entry({
    name: "alpha",
    installation: installation({ kind: "installed", locallyModified: true, revision: 2, skillId: "alpha", updateAvailable: true }),
  });
  const stub = marketplacePage(new StubClient(), [installed({ name: "alpha", currentRevision: 2 })]);
  stub.replyMarketplace(catalog([alpha]));
  const asks: ConfirmRequest[] = [];
  const view = await mount(<SkillsSettings client={stub.asClient()} onConfirm={(request) => asks.push(request)} />);
  try {
    await openMarketplace(view);
    const ask = await pressAction(marketplaceCard(view, "alpha"), TEXT.settings.skills.marketplace.update, asks);
    // The installed revision moved under the reader; both conflicts carry SKILL_CONFLICT.
    stub.failMarketplace(new ApiRequestError("revision moved", 409, "SKILL_CONFLICT"));
    await act(async () => { await ask.onAccept(); });
    await settle();
    const card = marketplaceCard(view, "alpha");
    assert.equal(buttons(card, TEXT.settings.skills.marketplace.remedy.refresh).length, 1, "no 刷新 remedy");
    assert.equal(buttons(card, TEXT.settings.skills.marketplace.remedy.installed).length, 0,
      "a revision conflict was answered as a name conflict");
  } finally { await act(async () => { view.unmount(); }); }
});

test("a revision conflict recovered on the detail uses the refreshed installation", async () => {
  const clean = entry({
    name: "alpha",
    installation: installation({ kind: "installed", locallyModified: false, revision: 2, skillId: "alpha", updateAvailable: true }),
  });
  const edited = entry({
    name: "alpha",
    installation: installation({ kind: "installed", locallyModified: true, revision: 3, skillId: "alpha", updateAvailable: true }),
  });
  const stub = marketplacePage(new StubClient(), [installed({ name: "alpha", currentRevision: 2 })]);
  stub.replyMarketplace(catalog([clean])).replyMarketplace(entryDetail(clean));
  const asks: ConfirmRequest[] = [];
  const view = await mount(<SkillsSettings client={stub.asClient()} onConfirm={(request) => asks.push(request)} />);
  try {
    await openMarketplace(view);
    await act(async () => {
      marketplaceCard(view, "alpha").findAllByProps({ className: "settings-card-main" })[0]!.props.onClick();
    });
    await settle();

    // The first update believes the entry clean; the server says the revision moved.
    const first = await pressAction(view, TEXT.settings.skills.marketplace.update, asks);
    assert.equal(first.body, TEXT.settings.skills.marketplace.confirmUpdateBody);
    stub.failMarketplace(new ApiRequestError("revision moved", 409, "SKILL_CONFLICT"));
    await act(async () => { await first.onAccept(); });
    await settle();

    // A local edit moves the installed revision, not the hub listing, so the
    // snapshot stays the same and the detail does not re-read: the refreshed
    // installation can only reach the confirmation through the live prop.
    stub.replyMarketplace(catalog([edited]));
    await act(async () => { button(view, TEXT.settings.skills.marketplace.remedy.refresh).props.onClick(); });
    await settle(8);
    const second = await pressAction(view, TEXT.settings.skills.marketplace.update, asks);
    assert.match(second.body, new RegExp(TEXT.settings.skills.marketplace.locallyModified),
      "the refreshed local changes are not named in the confirmation");
    stub.replyMarketplace({ skill: skillDetail("alpha"), status: "updated" });
    await act(async () => { await second.onAccept(); });
    await settle(8);
    const body = JSON.parse(String(stub.calls.filter((call) => call.path === "/api/skill-marketplace/install").at(-1)!.init.body));
    assert.equal(body.expectedRevision, 3, "the install did not name the refreshed revision");
    assert.equal(body.snapshotId, SNAPSHOT);
  } finally { await act(async () => { view.unmount(); }); }
});

test("an install failure keeps its remedy under the card", async () => {
  const cases: Array<{
    error: ApiRequestError;
    remedy?: string;
  }> = [
    { error: new ApiRequestError("hub did not answer", 503, "SKILL_HUB_UNAVAILABLE"), remedy: TEXT.settings.skills.marketplace.remedy.retry },
    { error: new ApiRequestError("package changed", 409, "SKILL_HUB_CONTENT_CHANGED"), remedy: TEXT.settings.skills.marketplace.remedy.refresh },
    { error: new ApiRequestError("name is taken", 409, "SKILL_CONFLICT"), remedy: TEXT.settings.skills.marketplace.remedy.installed },
    { error: new ApiRequestError("package is invalid", 400, "SKILL_VALIDATION") },
  ];
  for (const testCase of cases) {
    const alpha = entry({ name: "alpha" });
    const stub = marketplacePage(new StubClient()).replyMarketplace(catalog([alpha]));
    const asks: ConfirmRequest[] = [];
    const view = await mount(<SkillsSettings client={stub.asClient()} onConfirm={(request) => asks.push(request)} />);
    try {
      await openMarketplace(view);
      const ask = await pressInstall(view, "alpha", asks);
      stub.failMarketplace(testCase.error);
      await act(async () => { await ask.onAccept(); });
      await settle();
      const card = marketplaceCard(view, "alpha");
      const notes = card.findAllByProps({ className: "row-note is-error" });
      assert.ok(notes.some((note) => (Array.isArray(note.children) ? note.children.join("") : String(note.children)).includes(testCase.error.message)),
        `${testCase.error.code} message is not on its card`);
      for (const label of Object.values(TEXT.settings.skills.marketplace.remedy)) {
        const shown = buttons(card, label).length > 0;
        assert.equal(shown, label === testCase.remedy,
          `${testCase.error.code} ${shown ? "offers" : "does not offer"} ${label}`);
      }
    } finally { await act(async () => { view.unmount(); }); }
  }
});

test("uninstall checks references first, then confirms and marks the card not installed", async () => {
  const beta = entry({
    assetId: "biology/bioinformatics/beta",
    installation: { kind: "installed", locallyModified: false, revision: 1, skillId: "beta", updateAvailable: false },
    name: "beta",
  });
  const stub = marketplacePage(new StubClient(), [installed({ name: "beta" })]);
  stub.replyMarketplace(catalog([beta])).replyMarketplace(entryDetail(beta));
  const asks: ConfirmRequest[] = [];
  const view = await mount(<SkillsSettings client={stub.asClient()} onConfirm={(request) => asks.push(request)} />);
  try {
    await openMarketplace(view);
    await act(async () => {
      const open = marketplaceCard(view, "beta").findAllByType("button")
        .find((node) => node.props.className === "settings-card-main");
      assert.ok(open);
      open.props.onClick();
    });
    await settle();

    // A referenced package is not deleted and the page names the count.
    stub.reply({ references: [{ id: "project-1", label: "Project", scope: "project" }, { id: "session-1", label: "Session", scope: "session" }], skillId: "beta" });
    await act(async () => { button(view, TEXT.settings.skills.marketplace.detail.uninstall).props.onClick(); });
    await settle();
    assert.match(JSON.stringify(view.toJSON()), new RegExp(TEXT.settings.skills.marketplace.detail.uninstallReferenced("beta", 2)));
    assert.equal(asks.length, 0, "a referenced package still asked to delete");
    assert.equal(stub.calls.some((call) => call.init.method === "DELETE"), false);

    // A free package is confirmed, deleted, and returns to the list as 安装.
    stub.reply({ references: [], skillId: "beta" });
    await act(async () => { button(view, TEXT.settings.skills.marketplace.detail.uninstall).props.onClick(); });
    await settle();
    assert.equal(asks.length, 1, "uninstall did not ask for confirmation");
    const ask = asks[0]!;
    assert.equal(ask.body, TEXT.settings.skills.marketplace.detail.uninstallBody("beta"));
    stub.reply({ deleted: "beta" });
    marketplacePage(stub, [], []);
    await act(async () => { await ask.onAccept(); });
    await settle(8);
    assert.ok(stub.calls.some((call) => call.init.method === "DELETE"), "the package was not deleted");
    assert.equal(buttons(marketplaceCard(view, "beta"), TEXT.settings.skills.marketplace.install).length, 1,
      "the card did not return as not installed");
  } finally { await act(async () => { view.unmount(); }); }
});

test("the marketplace draws loading, stale and failed reads", async () => {
  // The first-paint loading frame, drawn by the view itself.
  let loading: ReactTestRenderer | undefined;
  await act(async () => {
    loading = create(
      <SkillMarketplaceView
        catalog={undefined}
        installFailures={{}}
        installing={new Set()}
        loading
        onInstall={() => {}}
        onOpenDetail={() => {}}
        onOpenInstalled={() => {}}
        onRefresh={() => {}}
        onUninstall={() => {}}
        refreshing={false}
      />,
    );
  });
  assert.ok(loading);
  assert.ok(JSON.stringify(loading.toJSON()).includes(TEXT.settings.skills.marketplace.loading));
  await act(async () => { loading!.unmount(); });

  // A stale answer stays on screen, marked.
  const staleCatalog = catalog([entry({ name: "alpha" })], { fetchedAt: "2026-12-01T00:00:00.000Z", stale: true });
  const staleStub = marketplacePage(new StubClient()).replyMarketplace(staleCatalog);
  const stale = await mount(<SkillsSettings client={staleStub.asClient()} />);
  try {
    await openMarketplace(stale);
    assert.ok(JSON.stringify(stale.toJSON()).includes(TEXT.settings.skills.marketplace.stale));
  } finally { await act(async () => { stale.unmount(); }); }

  // A hub that cannot be reached still leaves the entry point, and the page
  // offers a retry instead of pretending the catalog is empty.
  const failedStub = marketplacePage(new StubClient());
  failedStub.failMarketplace(new ApiRequestError("hub is down", 503, "SKILL_HUB_UNAVAILABLE"));
  const failed = await mount(<SkillsSettings client={failedStub.asClient()} />);
  try {
    assert.equal(buttons(failed, TEXT.settings.skills.marketplace.entry).length, 1,
      "a transient probe failure hid the marketplace");
    failedStub.failMarketplace(new ApiRequestError("hub is still down", 503, "SKILL_HUB_UNAVAILABLE"));
    await openMarketplace(failed);
    assert.ok(JSON.stringify(failed.toJSON()).includes("hub is still down"));
    assert.equal(buttons(failed, TEXT.settings.skills.marketplace.retry).length, 1);
  } finally { await act(async () => { failed.unmount(); }); }
});

test("both dictionaries define the same marketplace keys in the interface language", () => {
  const shape = (value: unknown): unknown => {
    if (typeof value === "function") return "function";
    if (Array.isArray(value)) return value.map(shape);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)]));
    }
    return typeof value;
  };
  assert.deepEqual(shape(EN.settings.skills.marketplace), shape(ZH.settings.skills.marketplace));

  const cjk = /[㐀-鿿]/u;
  const strings = (value: unknown, args: unknown[]): string[] => {
    if (typeof value === "string") return [value];
    if (typeof value === "function") {
      return [String((value as (...input: unknown[]) => string)(...args.map(() => "x")))];
    }
    if (value !== null && typeof value === "object") {
      return Object.values(value).flatMap((item) => strings(item, args));
    }
    return [];
  };
  for (const found of strings(EN.settings.skills.marketplace, ["x", "x"])) {
    assert.ok(!cjk.test(found), `en.ts still has Chinese text: ${found}`);
  }
  assert.ok(!cjk.test(EN.settings.skills.cardTag.marketplace));
});

test("a Skill installed from the hub carries the 技能广场 tag in 我的技能", async () => {
  const hubSkill = installed({
    name: "abalign",
    skillHub: {
      assetId: "biology/bioinformatics/abalign",
      revision: 1,
      sha256: "c".repeat(64),
      size: 1_859,
      version: "1.0.0",
    },
  });
  const stub = marketplacePage(new StubClient(), [hubSkill], [{ name: "abalign", skillId: "abalign", enabled: true, source: "sciencediscovery", description: "" }]);
  const view = await mount(<SkillsSettings client={stub.asClient()} />);
  try {
    const card = view.root.findAllByProps({ className: "settings-card skill-card" })
      .find((node) => node.findAllByType("strong").some((strong) => strong.children.includes("abalign")));
    assert.ok(card);
    const tags = card.findAllByProps({ className: "skill-card-tag" })
      .map((tag) => Array.isArray(tag.children) ? tag.children.join("") : String(tag.children));
    assert.ok(tags.includes(TEXT.settings.skills.cardTag.marketplace),
      "a hub-installed Skill is not marked 技能广场");
    assert.ok(!tags.includes(TEXT.settings.skills.cardTag.external),
      "a hub-installed Skill is still marked 外部");
  } finally { await act(async () => { view.unmount(); }); }
});
