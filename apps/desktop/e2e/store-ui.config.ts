import { defineConfig } from "@playwright/test";
import system from "./system.config.js";
export default defineConfig({ ...system,
  testMatch: "store-ui.evidence.ts", timeout: 300_000,
  projects: [{ name: "round2-store-desktop-chromium" }],
});
