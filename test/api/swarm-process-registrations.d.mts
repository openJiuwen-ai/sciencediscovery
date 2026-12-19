// Copyright (C) 2026 Huawei Technologies Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import type { createTest } from "../support/tagged/compat.mjs";

export function registerSwarmProcessJourneys(
  runner: Pick<ReturnType<typeof createTest>, "test">,
  group?: "transport" | "cron" | "cronRecovery" | "cronValidation" | "mediaMigration" | "generation" | "skills",
): void;
