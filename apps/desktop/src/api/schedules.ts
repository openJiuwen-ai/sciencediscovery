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

import type { ApiClient } from "./client.js";

export type ScheduleState = "active" | "paused" | "ended";
export type ScheduleTarget = "this_session" | "new_once" | "new";
export type ScheduleDeliveryState = "delivered" | "failed";
export type ScheduleTimingKind = "after" | "every" | "cron" | "rrule";

export interface ScheduleTimingInput {
  kind: "after" | "every";
  seconds: number;
}

export type ScheduleTimingRequest =
  | ScheduleTimingInput
  | { kind: "cron"; expression: string; timezone: string }
  | { kind: "rrule"; rrule: string; timezone?: string };

export interface ScheduleTiming {
  kind: ScheduleTimingKind;
  expression: string;
  timezone?: string;
  intervalSeconds?: number;
}

export interface ScheduleDeliverySummary {
  at: string;
  dueAt: string;
  state: ScheduleDeliveryState;
  target?: ScheduleTarget;
  targetSessionId?: string;
  runId?: string;
  error?: string;
}

export interface ScheduleTask {
  id: string;
  sessionId: string;
  agentId: string;
  projectId: string;
  title: string;
  prompt: string;
  timing: ScheduleTiming;
  target: ScheduleTarget;
  targetSessionId?: string;
  state: ScheduleState;
  createdAt: string;
  updatedAt: string;
  nextAt?: string;
  lastDelivery?: ScheduleDeliverySummary;
}

export interface ScheduleDelivery {
  id: string;
  scheduleId: string;
  dueAt: string;
  deliveredAt: string;
  state: ScheduleDeliveryState;
  target: ScheduleTarget;
  targetSessionId?: string;
  runId?: string;
  error?: string;
}

export interface ScheduleListResponse {
  schedules: ScheduleTask[];
  total: number;
}

export interface ScheduleCreateRequest {
  title: string;
  prompt: string;
  timing: ScheduleTimingRequest;
  target?: ScheduleTarget;
}

export interface ScheduleUpdateRequest {
  title?: string;
  prompt?: string;
  timing?: ScheduleTimingRequest;
  target?: ScheduleTarget;
  action?: "update" | "pause" | "resume";
  expectedUpdatedAt?: string;
}

function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/schedules`;
}

export function listSchedules(client: ApiClient, sessionId: string, signal?: AbortSignal): Promise<ScheduleListResponse> {
  return client.request<ScheduleListResponse>(sessionPath(sessionId), signal ? { signal } : {});
}

export function getSchedule(client: ApiClient, sessionId: string, id: string): Promise<ScheduleTask> {
  return client.request<ScheduleTask>(`${sessionPath(sessionId)}/${encodeURIComponent(id)}`);
}

export function createSchedule(client: ApiClient, sessionId: string, input: ScheduleCreateRequest): Promise<ScheduleTask> {
  return client.request<ScheduleTask>(sessionPath(sessionId), { method: "POST", body: JSON.stringify(input) });
}

export function updateSchedule(client: ApiClient, sessionId: string, id: string, input: ScheduleUpdateRequest): Promise<ScheduleTask> {
  return client.request<ScheduleTask>(`${sessionPath(sessionId)}/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(input) });
}

export function deleteSchedule(client: ApiClient, sessionId: string, id: string, expectedUpdatedAt?: string): Promise<{ deleted: boolean }> {
  const query = expectedUpdatedAt === undefined ? "" : `?expectedUpdatedAt=${encodeURIComponent(expectedUpdatedAt)}`;
  return client.request<{ deleted: boolean }>(`${sessionPath(sessionId)}/${encodeURIComponent(id)}${query}`, { method: "DELETE" });
}

export function listScheduleHistory(client: ApiClient, sessionId: string, id: string, limit = 50): Promise<{ deliveries: ScheduleDelivery[] }> {
  return client.request<{ deliveries: ScheduleDelivery[] }>(
    `${sessionPath(sessionId)}/${encodeURIComponent(id)}/history?limit=${encodeURIComponent(String(limit))}`,
  );
}
