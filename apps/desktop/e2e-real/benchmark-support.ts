// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0

/**
 * Shared boundary for migrated benchmark journeys.
 *
 * The benchmark helpers still own API polling, model stubs, scoring and
 * cleanup. This module supplies the Desktop browser fixture and the two UI
 * actions that used to be provided by the retired Web harness.
 */
import { test as base, type TestInfo } from "@playwright/test";

import { createJourneyReporter, type JourneyReporter } from "../../../test/helpers/journey-report.ts";
import {
  API_ORIGIN,
  api,
  requireEnv,
  requireModelSource,
  requireStack,
  seedToken,
} from "./support.js";

export { API_ORIGIN, api, requireModelSource, seedToken };
export { openSession as openProjectSession, sendMessage as sendUserMessage } from "./support.js";
export type { RealFixture, RealRun, RealSession, RealProject, RealModel } from "./support.js";

export const test = base.extend<{ journey: JourneyReporter; desktopAuth: void }>({
  desktopAuth: [async ({ page }, use) => {
    await seedToken(page);
    await use();
  }, { auto: true }],
  journey: async ({ page }, use, info) => {
    const reporter = createJourneyReporter(page, info);
    try {
      await use(reporter);
    } finally {
      await reporter.finalize();
    }
  },
});

export function requireRealEnv(testInfo: TestInfo, ...names: string[]): Record<string, string> {
  return requireEnv(testInfo, ...names);
}

export function allowRealEnvException(testInfo: TestInfo, reason: string): void {
  if (!reason.trim()) throw new Error("A real environment gate exception requires a reason");
  testInfo.annotations.push({ type: "real-env-gate-exception", description: reason });
}

export async function requireRealStack(testInfo: TestInfo, _apiOrigin = API_ORIGIN): Promise<void> {
  await requireStack(testInfo);
}
