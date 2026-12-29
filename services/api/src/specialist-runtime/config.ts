// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
import type { Specialist, SpecialistRuntime } from "@sciencediscovery/schema";

export function normalizeSpecialistAllowedTools(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 128
    || value.some(name => typeof name !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,199}$/.test(name))) {
    throw new Error("Specialist allowedTools must contain at most 128 exact tool names");
  }
  return [...new Set(value)];
}

/** A task caller may narrow the selected role's ceiling, never widen it. */
export function specialistToolAllowlist(specialist: Pick<Specialist, "allowedTools"> | undefined,
  requested?: readonly string[] | null): string[] | undefined {
  const ceiling = specialist?.allowedTools;
  if (ceiling === undefined) return requested == null ? undefined : [...requested];
  return requested == null ? [...ceiling] : ceiling.filter(name => requested.includes(name));
}

export class SpecialistRuntimeConfigError extends Error {
  readonly code = "SPECIALIST_RUNTIME_INVALID";
}

/** Fail closed: metadata is never an argv, environment or credential channel. */
export function normalizeSpecialistRuntime(value: unknown): SpecialistRuntime | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new SpecialistRuntimeConfigError("Invalid Specialist runtime");
  const runtime = value as Record<string, unknown>;
  if (!["native", "codex", "claude-code", "acp"].includes(runtime.kind as string)) throw new SpecialistRuntimeConfigError("Unsupported Specialist runtime");
  // `fallback` selected the native fallback, which no longer exists. Catalogs and
  // clients from earlier releases still carry it: accept the key so those records
  // load and their edits keep working, and drop it from the normalized runtime.
  const allowed = runtime.kind !== "native" ? ["kind", "model", "fallback", "timeoutSeconds", "reasoningEffort", "execution"] : ["kind"];
  if (Object.keys(runtime).some(key => !allowed.includes(key))) throw new SpecialistRuntimeConfigError("Unknown runtime option; use the secret channel for credentials");
  if (runtime.kind === "native") return { kind: "native" };
  if (runtime.model !== undefined && (typeof runtime.model !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(runtime.model))) {
    throw new SpecialistRuntimeConfigError("Invalid Codex model ID");
  }
  if (runtime.execution !== undefined && !["sandbox", "direct"].includes(runtime.execution as string)) throw new SpecialistRuntimeConfigError("Invalid execution mode");
  if (runtime.fallback !== undefined && typeof runtime.fallback !== "boolean") throw new SpecialistRuntimeConfigError("Invalid fallback option");
  if (runtime.timeoutSeconds !== undefined && (!Number.isSafeInteger(runtime.timeoutSeconds) || (runtime.timeoutSeconds as number) < 1 || (runtime.timeoutSeconds as number) > 86400)) throw new SpecialistRuntimeConfigError("Invalid runtime timeout (1-86400 seconds)");
  if (runtime.reasoningEffort !== undefined && !["minimal", "low", "medium", "high", "xhigh"].includes(runtime.reasoningEffort as string)) throw new SpecialistRuntimeConfigError("Invalid reasoning effort");
  return { kind: runtime.kind as "codex" | "claude-code" | "acp", ...(runtime.execution ? { execution: runtime.execution as "sandbox" | "direct" } : {}),
    ...("timeoutSeconds" in runtime ? { timeoutSeconds: runtime.timeoutSeconds as number } : {}),
    ...("reasoningEffort" in runtime ? { reasoningEffort: runtime.reasoningEffort as Exclude<SpecialistRuntime, { kind: "native" }>["reasoningEffort"] } : {}), ...(runtime.model ? { model: runtime.model as string } : {}) };
}
