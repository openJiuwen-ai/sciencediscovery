// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

import { expect } from "@playwright/test";

/** True when this stack is Hyperbot rather than Jiuwen Swarm. */
export function isHyperbotBackend(): boolean {
  return process.env.CI_E2E_BACKEND === "hyperbot";
}

/**
 * Research/literature journeys need task delegation. Jiuwen marks that with
 * E2E_SWARM_TASK=1; Hyperbot uses E2E_TASK_DELEGATION=1 without pretending to
 * be Swarm.
 */
export function requireTaskDelegation(message = "BLOCKED: backend task-delegation capability required"): void {
  if (isHyperbotBackend()) {
    expect(process.env.E2E_TASK_DELEGATION, message).toBe("1");
    return;
  }
  expect(process.env.E2E_SWARM_TASK, message).toBe("1");
}

/**
 * Quota-mutating research cases need an exclusive disposable stack. On Jiuwen
 * that is E2E_SWARM_EXCLUSIVE; on Hyperbot the E2E layer already owns an
 * isolated runtime, so task-delegation alone is enough.
 */
export function requireExclusiveTaskStack(message = "BLOCKED: needs an exclusive task-delegation test stack"): void {
  if (isHyperbotBackend()) {
    expect(process.env.E2E_TASK_DELEGATION, message).toBe("1");
    return;
  }
  expect(
    process.env.E2E_SWARM_TASK !== "1" || process.env.E2E_SWARM_EXCLUSIVE !== "1",
    message,
  ).toBe(false);
}

/** Offline literature API fixture plus task delegation on the active backend. */
export function requireLiteratureFixture(message = "BLOCKED: requires dedicated offline literature API fixture and task delegation"): void {
  if (process.env.E2E_LITERATURE_FIXTURE !== "1") {
    expect(process.env.E2E_LITERATURE_FIXTURE, message).toBe("1");
    return;
  }
  requireTaskDelegation(message);
}
