// Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
import { useEffect, useState } from "react";
import type { ExecutionBlock, ExecutionBlockDecision } from "@sciencediscovery/schema";
import type { ApiClient } from "./api/client.js";
import { networkIsolationOf } from "./ComputeReadiness.js";
import { useLocale } from "./i18n/index.js";
import { readSettingsCache, writeSettingsCache } from "./settings-cache.js";

type RunnerReadiness = Awaited<ReturnType<ApiClient["getRunnerExecutionCapability"]>>;

export function RunnerReadinessPanel({ client, runnerId }: { client: ApiClient; runnerId: string }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  // The last answer stays on screen while the next probe runs. Blanking it to
  // "checking" on every visit made a known state look like an unknown one.
  const [value, setValue] = useState<RunnerReadiness | undefined>(() => readSettingsCache<RunnerReadiness>(client, `runner-capability:${runnerId}`));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(value === undefined);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    setError("");
    const read = async (refresh: boolean) => {
      try {
        const result = await client.getRunnerExecutionCapability(runnerId, refresh);
        writeSettingsCache(client, `runner-capability:${runnerId}`, result);
        if (active) { setValue(result); setError(""); }
      } catch (reason) { if (active) setError(String(reason)); }
      finally { if (active) { setBusy(false); timer = setTimeout(() => void read(false), 5000); } }
    };
    void read(revision > 0);
    return () => { active = false; clearTimeout(timer); };
  }, [client, runnerId, revision]);
  return <section className="runner-readiness-card" aria-label={zh ? "计算能力" : "Execution readiness"}>
    <strong>{zh ? "计算能力" : "Execution readiness"}</strong>
    <p role="status">{!value ? (error ? (zh ? "计算受限；工作台仍可使用" : "Compute unavailable; the workbench remains usable") : (zh ? "正在目标 Runner 检查…" : "Checking on the target Runner…")) : value.capability?.ready
      ? (zh ? "已连接，可执行" : "Runner ready")
      : (zh ? "计算受限；工作台仍可使用" : "Compute unavailable; the workbench remains usable")}</p>
    {value?.capability?.ready && networkIsolationOf(value.capability) === "proxy-only"
      ? <p className="runner-isolation-note">{zh
        ? "网络隔离未生效：直执行只过滤遵循 Runner 代理的客户端，忽略代理的进程仍能访问主机网络。"
        : "Network isolation is not in force: direct execution only filters clients that honour the Runner proxy; a process that ignores it reaches the host network."}</p>
      : null}
    <p>{error || value?.reason || (!value?.capability?.ready ? value?.capability?.detail ?? value?.capability?.reason : "")}</p>
    {value?.capability && <small>{value.capability.sandbox} · {value.capability.checkedAt}</small>}
    <button type="button" disabled={busy} onClick={() => { setBusy(true); setRevision(x => x + 1); }}>{zh ? "重新检查" : "Recheck"}</button>
  </section>;
}

export function ExecutionBlockCards({ client, sessionId }: { client: ApiClient; sessionId: string }) {
  const { locale } = useLocale();
  const zh = locale === "zh-CN";
  const [blocks, setBlocks] = useState<ExecutionBlock[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    setBlocks([]); setError("");
    const poll = async () => {
      controller = new AbortController();
      requestTimer = setTimeout(() => controller?.abort(), 5_000);
      try {
        const result = await client.listExecutionBlocks(sessionId, controller.signal);
        if (active && !controller.signal.aborted) { setBlocks(result); setError(""); }
      } catch (reason) { if (active) setError(String(reason)); }
      finally {
        clearTimeout(requestTimer);
        if (active) timer = setTimeout(poll, 2_000);
      }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); clearTimeout(requestTimer); controller?.abort(); };
  }, [client, sessionId]);
  const decide = async (id: string, decision: ExecutionBlockDecision) => {
    setBusy(id); setError("");
    try { await client.decideExecutionBlock(sessionId, id, decision); setBlocks(items => items.filter(x => x.id !== id)); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(undefined); }
  };
  return <>{blocks.map(block => <section className="runner-readiness-card" key={block.id} aria-label={zh ? "执行受阻" : "Execution blocked"}>
    <strong>{block.kind === "mcp" ? (zh ? "等待 MCP 修复" : "Waiting for MCP repair") : (zh ? "等待用户处理：代码尚未执行" : "Waiting for user: code has not executed")}</strong>
    {block.agentId && <p>{block.agentId}</p>}
    {block.summary && <p>{block.summary}</p>}
    <p>{block.runnerId}: {block.reason}</p>
    {block.suggestions?.map((suggestion, index) => <p key={index}>{suggestion}</p>)}
    <p>{block.kind === "mcp" ? (zh ? "修复并重新加载 MCP 后，点击重新检查。Agent 将检查工具状态后继续；此操作不授予权限。" : "Repair and reload MCP, then recheck. The Agent verifies tool status before continuing; this does not grant permission.") : zh ? "您的选择会返回 Agent。重新检查或切换 Runner 都不会自动执行代码，由 Agent 确认目标工作区与环境后决定下一步。" : "Your choice returns to the Agent. Rechecking or switching Runners never executes code automatically; the Agent decides the next step after verifying the target workspace and environment."}</p>
    <button type="button" disabled={busy === block.id} onClick={() => void decide(block.id, { action: "retry" })}>{zh ? "已修复，重新检查" : "Recheck after repair"}</button>
    {block.alternatives.map(target => <button type="button" key={target.runnerId} disabled={busy === block.id} onClick={() => void decide(block.id, { action: "switch", runnerId: target.runnerId })}>{zh ? "改用 " : "Use "}{target.label}</button>)}
    <button type="button" disabled={busy === block.id} onClick={() => void decide(block.id, { action: "cancel" })}>{zh ? "取消本次操作（非整个任务）" : "Cancel operation (not the whole task)"}</button>
  </section>)}{error && blocks.length > 0 ? <p role="alert">{error}</p> : null}</>;
}
