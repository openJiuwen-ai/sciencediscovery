// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { verifySwarmRuntime as verifyRuntime } from "../support/tagged/swarm.mjs";

export function verifySwarmRuntime(): Promise<void> {
  return verifyRuntime();
}
