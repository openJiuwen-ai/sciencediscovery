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

import { createTest } from "../../../test/support/tagged/compat.mjs";
const { test } = createTest(import.meta.url, {
  tags: ["category:ut", "os:linux", "arch:amd64", "arch:arm64"],
});
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { ApiClient } from "../src/api/client.js";
import {
  createSchedule,
  deleteSchedule,
  listScheduleHistory,
  listSchedules,
  updateSchedule,
  type ScheduleTask,
} from "../src/api/schedules.js";
import {
  formatInterval,
  scheduleDeliveryLabel,
  scheduleLastDeliveryLabel,
  scheduleStateLabel,
  scheduleTargetLabel,
  scheduleTimingLabel,
} from "../src/app/schedules.js";
import { TEXT } from "../src/text.js";
import { AutomationPage } from "../src/views/AutomationPage.js";
import { Rail } from "../src/views/Rail.js";

test("schedule timing and status helpers produce localized summaries", () => {
  assert.equal(scheduleTimingLabel({ kind: "every", expression: "300", intervalSeconds: 300 }), TEXT.automation.timing.every(TEXT.automation.interval.minutes(5)));
  assert.equal(scheduleTimingLabel({ kind: "after", expression: "3600" }), TEXT.automation.timing.after(TEXT.automation.interval.hours(1)));
  assert.equal(scheduleTimingLabel({ kind: "cron", expression: "*/5 * * * *", timezone: "UTC" }), TEXT.automation.timing.cron("*/5 * * * *", "UTC"));
  assert.match(scheduleTimingLabel({ kind: "rrule", expression: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY" }), /RRULE/u);
  assert.equal(formatInterval(90), TEXT.automation.interval.seconds(90));
  assert.equal(scheduleStateLabel("active"), TEXT.automation.state.active);
  assert.equal(scheduleTargetLabel("new_once"), TEXT.automation.target.new_once);
  assert.equal(scheduleDeliveryLabel("failed"), TEXT.automation.deliveryState.failed);
  assert.equal(scheduleLastDeliveryLabel(undefined), TEXT.automation.lastDelivery.never);
  assert.match(scheduleLastDeliveryLabel({ at: "2026-01-01T00:00:00Z", dueAt: "2026-01-01T00:00:00Z", state: "failed", error: "missing session" }), /missing session/u);
});

test("schedule API helpers address the session-scoped routes", async () => {
  const calls: Array<{ path: string; init: RequestInit }> = [];
  const client = {
    request: async <T,>(path: string, init: RequestInit = {}) => {
      calls.push({ path, init });
      if (path.endsWith("/history?limit=50")) return { deliveries: [] } as T;
      if ((init.method ?? "GET") === "DELETE") return { deleted: true } as T;
      return { id: "t1", schedules: [], total: 0 } as T;
    },
  } as unknown as ApiClient;
  await listSchedules(client, "s 1");
  await createSchedule(client, "s 1", { title: "Check", prompt: "Check it", timing: { kind: "every", seconds: 300 } });
  await updateSchedule(client, "s 1", "t1", { action: "pause", expectedUpdatedAt: "u1" });
  await deleteSchedule(client, "s 1", "t1", "u1");
  await listScheduleHistory(client, "s 1", "t1");
  assert.deepEqual(calls.map((call) => `${call.init.method ?? "GET"} ${call.path}`), [
    "GET /api/sessions/s%201/schedules",
    "POST /api/sessions/s%201/schedules",
    "PATCH /api/sessions/s%201/schedules/t1",
    "DELETE /api/sessions/s%201/schedules/t1?expectedUpdatedAt=u1",
    "GET /api/sessions/s%201/schedules/t1/history?limit=50",
  ]);
  assert.match(String(calls[1]!.init.body), /"kind":"every"/u);
  assert.match(String(calls[2]!.init.body), /"action":"pause"/u);
});

test("the automation page and rail entry render their empty and navigation states", () => {
  const page = renderToStaticMarkup(<AutomationPage client={{} as ApiClient} onClose={() => {}} />);
  assert.ok(page.includes(TEXT.automation.title));
  assert.ok(page.includes(TEXT.automation.noSession));
  const rail = renderToStaticMarkup(<Rail onOpenSettings={() => {}} onSelectTask={() => {}} settingsOpen={false} automationOpen />);
  assert.ok(rail.includes(TEXT.automation.rail));
  assert.ok(rail.includes('aria-current="page"'));
});

test("the automation surface stylesheet is loaded", () => {
  const css = readFileSync(new URL("../src/styles/automation.css", import.meta.url), "utf8");
  const index = readFileSync(new URL("../src/styles/index.css", import.meta.url), "utf8");
  assert.ok(index.includes('@import "./automation.css";'));
  assert.match(css, /\.automation-panel\s*\{[\s\S]*?position:\s*fixed;/u);
});

export type _ScheduleTask = ScheduleTask;
