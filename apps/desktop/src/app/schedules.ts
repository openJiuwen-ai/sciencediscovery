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

import type { ScheduleDelivery, ScheduleTarget, ScheduleTask, ScheduleTiming } from "../api/schedules.js";
import { TEXT } from "../text.js";

export function scheduleStateLabel(state: ScheduleTask["state"]): string {
  return TEXT.automation.state[state] ?? state;
}

export function scheduleTargetLabel(target: ScheduleTarget): string {
  return TEXT.automation.target[target] ?? target;
}

export function scheduleDeliveryLabel(state: ScheduleDelivery["state"]): string {
  return TEXT.automation.deliveryState[state] ?? state;
}

/** A compact, human timing summary from the server's canonical expression. */
export function scheduleTimingLabel(timing: ScheduleTiming): string {
  if (timing.kind === "every") {
    const seconds = timing.intervalSeconds ?? Number(timing.expression);
    return TEXT.automation.timing.every(formatInterval(seconds));
  }
  if (timing.kind === "after") {
    return TEXT.automation.timing.after(formatInterval(Number(timing.expression)));
  }
  if (timing.kind === "cron") {
    return TEXT.automation.timing.cron(timing.expression, timing.timezone ?? "UTC");
  }
  return TEXT.automation.timing.rrule(timing.expression.replace(/\s+/gu, " ").slice(0, 80));
}

export function formatInterval(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  if (seconds % 86_400 === 0) return TEXT.automation.interval.days(seconds / 86_400);
  if (seconds % 3_600 === 0) return TEXT.automation.interval.hours(seconds / 3_600);
  if (seconds % 60 === 0) return TEXT.automation.interval.minutes(seconds / 60);
  return TEXT.automation.interval.seconds(seconds);
}

export function scheduleLastDeliveryLabel(delivery: ScheduleDelivery | ScheduleTask["lastDelivery"]): string {
  if (delivery === undefined) return TEXT.automation.lastDelivery.never;
  const prefix = delivery.state === "delivered" ? TEXT.automation.lastDelivery.delivered : TEXT.automation.lastDelivery.failed;
  return delivery.error ? `${prefix} · ${delivery.error}` : prefix;
}

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}
