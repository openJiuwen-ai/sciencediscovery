/**
 * E2E-META
 * Purpose: Verify runner permissions through the Desktop product flow.
 * Steps:
 *   1. Verify that one pending decision locks every button and allow once does not authorize the next command.
 * Environment: Desktop Chromium with a loopback Control API and an isolated Store. The local Runner requires Linux and Bubblewrap. JiuwenSwarm is attached when the system fixture starts.
 * Type: mocked
 * LLM: Deterministic local model responses when a test sends a turn.
 * WebSearch: None.
 * PaperSources: None.
 * MCP: None.
 * OtherExternal: No external service calls required.
 * Credentials: Generated test credentials only.
 * CostSideEffects: Uses test-owned loopback services, app state and temporary files.
 */

import { requireValue } from "../../../test/helpers/st-assertions.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test, expect } from "./system-fixture.js";

test.use({ productEnvironment: { ROUND2_REAL_RUNNER: "1" } });

test.describe("Round2 Desktop permission decisions with actual bubblewrap Runner", { tag: ["@category:st", "@status:reviewed", "@isolation:global", "@os:linux", "@arch:amd64", "@arch:arm64", "@model:mock", "@mocked"] }, () => {
  // Catches a dropped busy guard, allow_once becoming a standing grant, or a
  // denied command reaching the actual Runner. Only model output is controlled.
  test("R2-APPC-108 one pending decision locks every button and allow once does not authorize the next command", { annotation: { type: "case", description: "R2-APPC-108" } }, async ({ product, page, workspace }) => {
    expect(product.runner?.pid).toBeGreaterThan(0);
    await product.api(`/api/sessions/${workspace.sessionId}`, { title: "Actual Runner permission" }, "PATCH");
    await product.api(`/api/sessions/${workspace.sessionId}`, { approvalMode: "ask_for_dangerous" }, "PATCH");
    await page.reload(); await page.locator(".side-session").filter({ hasText: "Actual Runner permission" }).click();
    await expect(page.locator(".task-head-title")).toHaveText("Actual Runner permission");
    const directory = resolve(product.data, "projects", workspace.id, "sessions", workspace.sessionId, "workspace");
    const decisions: Array<{ id: string; decision: string }> = [];
    const endpoint = "**/api/permission-requests/*/decision";
    let release!: () => void, barrier: Promise<void>, held = false;
    await page.route(endpoint, async route => {
      decisions.push({ id: new URL(route.request().url()).pathname.split("/").at(-2)!, decision: route.request().postDataJSON().decision });
      held = true; await barrier; await route.continue().catch(() => {});
    });
    try {
      for (const [index, decision, name] of [[0, "allow_once", "Allow once"], [1, "deny", "Deny"]] as const) {
        held = false; barrier = new Promise<void>(done => { release = done; });
        const file = index === 0 ? "allowed-once.txt" : "denied-next.txt";
        product.protocol.toolCalls.push({ name: "run_shell", arguments: { command: `printf 'owned actual command ${index}' > ${file}; printf 'executed-${index}'` } });
        await page.locator(".composer textarea").fill(`Write the owned permission sentinel ${index}`);
        await page.getByRole("button", { name: "Send", exact: true }).click();
        const pendingRequests = async () => (await product.api(`/api/permission-requests?sessionId=${workspace.sessionId}`))
          .filter((request: any) => request.state === "pending");
        await expect.poll(async () => (await pendingRequests()).length,
          { message: "the real Runner records a pending permission decision" }).toBe(1);
        const pending = await pendingRequests();
        const card = page.locator(".permission-card"); await expect(card).toHaveCount(1);
        const button = card.getByRole("button", { name, exact: true });
        const box = await button.boundingBox(); expect(box).not.toBeNull();
        await page.mouse.click(requireValue(box, "box").x + requireValue(box, "box").width / 2, requireValue(box, "box").y + requireValue(box, "box").height / 2);
        await expect.poll(() => held).toBe(true);
        for (const action of await card.getByRole("button").all()) await expect(action).toBeDisabled();
        // Real repeated pointer input at the same now-disabled button.
        await page.mouse.click(requireValue(box, "box").x + requireValue(box, "box").width / 2, requireValue(box, "box").y + requireValue(box, "box").height / 2);
        expect(decisions).toHaveLength(index + 1);
        expect(decisions[index]).toEqual({ id: pending[0].id, decision });
        expect(await readFile(resolve(directory, file), "utf8").catch(() => undefined)).toBeUndefined();
        release();
        await expect(card).toHaveCount(0);
        await expect.poll(async () => (await product.api(`/api/sessions/${workspace.sessionId}/runs`)).at(-1)?.status).toBe("completed");
        await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
        const resolved = (await product.api(`/api/permission-requests?sessionId=${workspace.sessionId}`)).find((request: any) => request.id === pending[0].id);
        expect(resolved.state).toBe(index === 0 ? "allowed" : "denied");
        if (index === 0) {
          expect(await readFile(resolve(directory, file), "utf8")).toBe("owned actual command 0");
          await expect(page.locator(".tool-card.is-completed")).toHaveCount(1);
        } else {
          expect(await readFile(resolve(directory, file), "utf8").catch(() => undefined)).toBeUndefined();
          await expect(page.locator(".tool-card.is-failed")).toHaveCount(1);
        }
        expect((await product.api(`/api/sessions/${workspace.sessionId}`)).approvalMode).toBe("ask_for_dangerous");
      }
      expect(decisions).toHaveLength(2);
      expect((await product.api(`/api/sessions/${workspace.sessionId}/execution-runs`)).filter((run: any) => run.status === "succeeded")).toHaveLength(1);
    } finally {
      requireValue(release, "release")(); await page.unroute(endpoint);
      await product.api(`/api/sessions/${workspace.sessionId}/runs/current/cancel`, {}, "POST");
    }
  });
});
