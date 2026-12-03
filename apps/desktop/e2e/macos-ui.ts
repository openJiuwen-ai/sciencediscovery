import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ElectronApplication } from "@playwright/test";
import { expect } from "./native-fixture.js";

const execute = promisify(execFile);
const quoted = (value: string) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
export async function cleanupMenu(app: ElectronApplication) {
  const selected = await app.evaluate(({ app, Menu }) => {
    const menu = Menu.getApplicationMenu();
    for (const [groupIndex, group] of (menu?.items || []).entries()) {
      const itemIndex = group.submenu?.items.findIndex(item => item.label === "卸载与数据清理…") ?? -1;
      if (itemIndex >= 0) return { name: app.getName(), group: groupIndex + 1, item: itemIndex + 1 };
    }
    throw new Error("Production Mac cleanup menu entry is missing");
  });
  await execute("/usr/bin/osascript", ["-e", `tell application "System Events" to tell process ${quoted(selected.name)}\nset frontmost to true\nclick menu item ${selected.item} of menu 1 of menu bar item ${selected.group} of menu bar 1\nend tell`]);
}
export async function dialogButton(app: ElectronApplication, label: string) {
  const name = await app.evaluate(({ app }) => app.getName());
  await expect.poll(async () => execute("/usr/bin/osascript", ["-e", `tell application "System Events" to tell process ${quoted(name)} to return exists (button ${quoted(label)} of window 1)`]).then(result => result.stdout.trim()).catch(() => "false")).toBe("true");
  await execute("/usr/bin/osascript", ["-e", `tell application "System Events" to tell process ${quoted(name)} to click button ${quoted(label)} of window 1`]);
}
