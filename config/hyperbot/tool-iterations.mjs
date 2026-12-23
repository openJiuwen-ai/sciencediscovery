// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");

export function resolveNativeToolIterations(processEnv = process.env) {
  const raw = processEnv.SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS?.trim();
  if (!raw || raw === "unlimited") return "unlimited";
  if (/^[1-9]\d*$/u.test(raw)) {
    const iterations = Number(raw);
    if (Number.isSafeInteger(iterations)) return iterations;
  }
  throw new Error('SCIENCE_AGENT_HYPERBOT_TOOL_ITERATIONS must be "unlimited" or a positive safe integer');
}
