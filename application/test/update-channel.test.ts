// Option A channel store and About-page channel setter wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UPDATE_CHANNEL_FILE, classifyCheckFailure, fileChannelStore, setupAutoUpdate, type AutoUpdaterLike, type ChannelStore } from "../src/updater.ts";
import { UPDATE_ERROR_CODES, parseUpdateChannel } from "../src/release-manifest.ts";

test("fileChannelStore defaults to release, persists the choice and ignores corrupt values", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-update-channel-"));
  try {
    const store = fileChannelStore(dir);
    assert.equal(store.read(), "release");
    store.write("daily");
    assert.equal(readFileSync(join(dir, UPDATE_CHANNEL_FILE), "utf8").trim(), "daily");
    assert.equal(fileChannelStore(dir).read(), "daily");
    writeFileSync(join(dir, UPDATE_CHANNEL_FILE), "nonsense\n", "utf8");
    assert.equal(store.read(), "release");
    assert.throws(() => store.write("beta" as never), /invalid update channel/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseUpdateChannel accepts only the two product channels and aliases", () => {
  assert.equal(parseUpdateChannel("release"), "release");
  assert.equal(parseUpdateChannel("stable"), "release");
  assert.equal(parseUpdateChannel("daily"), "daily");
  assert.equal(parseUpdateChannel("dev"), "daily");
  assert.equal(parseUpdateChannel("beta"), null);
  assert.equal(parseUpdateChannel(undefined), null);
});

test("new updater errors classify into feed-missing/network/timeout/unknown", () => {
  const error = (code: string) => Object.assign(new Error(code), { code });
  assert.equal(classifyCheckFailure(error(UPDATE_ERROR_CODES.manifestNotFound)), "feed-missing");
  assert.equal(classifyCheckFailure(error(UPDATE_ERROR_CODES.packageMissing)), "feed-missing");
  assert.equal(classifyCheckFailure(error(UPDATE_ERROR_CODES.network)), "network");
  assert.equal(classifyCheckFailure(error(UPDATE_ERROR_CODES.timeout)), "timeout");
  assert.equal(classifyCheckFailure(error(UPDATE_ERROR_CODES.manifestInvalid)), "unknown");
  assert.equal(classifyCheckFailure(error(UPDATE_ERROR_CODES.checksumMismatch)), "unknown");
});

test("channel setter persists, clears the old offer and refuses while a download is in flight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-update-channel-wire-"));
  try {
    const store: ChannelStore = { value: "release", read() { return this.value; }, write(channel) { this.value = channel; } };
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    let checkCalls = 0;
    let releaseDownload: (() => void) | null = null;
    const updater: AutoUpdaterLike = {
      autoDownload: false,
      autoInstallOnAppQuit: false,
      on(event, listener) {
        let set = listeners.get(event);
        if (!set) { set = new Set(); listeners.set(event, set); }
        set.add(listener);
        return updater;
      },
      async checkForUpdates() {
        checkCalls += 1;
        for (const listener of listeners.get("update-available") ?? []) listener({ version: "0.4.4" });
        return { isUpdateAvailable: true, updateInfo: { version: "0.4.4" } };
      },
      async downloadUpdate() {
        await new Promise<void>((resolve) => { releaseDownload = resolve; });
      },
      quitAndInstall() {},
    };
    let setChannel: ((channel: "release" | "daily") => { ok: boolean; channel: "release" | "daily"; reason?: "busy" }) | null = null;
    let cardAction: (() => void) | null = null;
    const cards: string[] = [];
    setupAutoUpdate({
      app: { getVersion: () => "0.4.3", on: () => {} } as unknown as Parameters<typeof setupAutoUpdate>[0]["app"],
      autoUpdater: updater,
      log: () => {},
      onCard: (model) => { cards.push(model.visible ? `${model.title}:${model.version}` : "hidden"); },
      locale: () => "zh-CN",
      stackFacts: () => ({ hasHandle: false, stopInFlight: false }),
      stopStack: async () => {},
      setTimeout: (() => 0) as unknown as typeof setTimeout,
      registerCardAction: (action) => { cardAction = action; },
      registerChannelSetter: (setter) => { setChannel = setter; },
      channelStore: store,
    });
    assert.ok(setChannel);
    const first = setChannel!("daily");
    assert.deepEqual(first, { ok: true, channel: "daily" });
    assert.equal(store.value, "daily");
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(checkCalls, 1);
    assert.ok(cards.some((title) => title.includes("0.4.4")));
    cardAction?.();
    const busy = setChannel!("release");
    assert.deepEqual(busy, { ok: false, channel: "daily", reason: "busy" });
    assert.equal(store.value, "daily", "a refused switch must not change the persisted channel");
    releaseDownload?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
