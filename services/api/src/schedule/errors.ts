// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

export type ScheduleErrorCode =
  | "SCHEDULE_INVALID_INPUT"
  | "SCHEDULE_INVALID_TIMING"
  | "SCHEDULE_INTERVAL_TOO_SHORT"
  | "SCHEDULE_INVALID_TARGET"
  | "SCHEDULE_QUOTA_EXCEEDED"
  | "SCHEDULE_NOT_FOUND"
  | "SCHEDULE_CONFLICT"
  | "SCHEDULE_RULE_EXHAUSTED"
  | "SCHEDULE_INVALID_STATE"
  | "SCHEDULE_TARGET_UNAVAILABLE";

export type ScheduleErrorStatus = 400 | 404 | 409 | 503;

/** Structured refusal from the schedule service. HTTP routes forward `code`
 *  and `status`; Agent tools see the same code in the error message. */
export class ScheduleError extends Error {
  readonly code: ScheduleErrorCode;
  readonly status: ScheduleErrorStatus;

  constructor(code: ScheduleErrorCode, message: string, status: ScheduleErrorStatus = 400) {
    super(message);
    this.name = "ScheduleError";
    this.code = code;
    this.status = status;
  }
}

/** Thrown by a delivery handler when the target Session or Project is gone.
 *  The service records the failure and pauses the task instead of retrying it
 *  on every future occurrence. */
export class ScheduleTargetUnavailableError extends Error {
  readonly code = "SCHEDULE_TARGET_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "ScheduleTargetUnavailableError";
  }
}
