// Copyright (C) 2026 Huawei Technologies Co., Ltd
// SPDX-License-Identifier: Apache-2.0

export type LoopGuardReceipt = { tool_call_id: string; content: string };

/**
 * Receipts in a parallel tool batch can arrive in a different order than the
 * provider declared them. Select the loop guard's different-arguments receipt
 * by identity so the repeated receipts never depend on arrival position.
 */
export function selectLoopGuardReceipts<T extends LoopGuardReceipt>(
  messages: readonly T[],
  differentPageId = "different-page",
): { differentPage: T | undefined; repeated: T[] } {
  return {
    differentPage: messages.find(row => row.tool_call_id === differentPageId),
    repeated: messages.filter(row => row.tool_call_id !== differentPageId),
  };
}
