// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import type { Server } from "node:net";

export function requireValue<T>(value: T, label: string): NonNullable<T> {
  assert.ok(value !== null && value !== undefined, `Expected ${label} to be present`);
  return value;
}

export function boundPort(server: Pick<Server, "address">): number {
  const address = server.address();
  assert.ok(address && typeof address === "object", "Expected a listening TCP server");
  return address.port;
}

export async function responseJson<T>(response: Response): Promise<T> {
  return await response.json() as T;
}
