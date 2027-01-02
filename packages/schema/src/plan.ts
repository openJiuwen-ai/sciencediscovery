// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

export const APPROVAL_MODES = ["always_allow", "ask_for_dangerous", "auto"] as const;

export type ApprovalMode = (typeof APPROVAL_MODES)[number];

/** The one accepted-mode check, shared by the store and the API route so a
 *  request is refused before any side effect (e.g. kernel teardown, #3066). */
export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === "string" && (APPROVAL_MODES as readonly string[]).includes(value);
}

export type PlanItemStatus = "completed" | "in_progress" | "pending";

export interface PlanItem {
  status: PlanItemStatus;
  step: string;
}

/** Latest committed plan projection for one Agent inside one Run. */
export interface PlanSnapshot {
  agentId: string;
  explanation?: string;
  items: PlanItem[];
  toolCallId: string;
  turn: number;
  updatedAt: string;
}

/** Model-facing whole-snapshot replacement. */
export interface UpdatePlanRequest {
  explanation?: string;
  plan: PlanItem[];
}
