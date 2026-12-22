# Agent 后端

Agent 后端负责一次 Session Run 的模型循环。当前只有两个后端：

| 后端 | 实现 | 选择方式 |
| --- | --- | --- |
| JiuwenSwarm | `services/api/src/agent-run/jiuwenswarm-agent.ts` + `services/adapter/` | `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` |
| Hyperbot | `services/api/src/agent-run/hyperbot-agent.ts` + `hyperbot-model-gateway.ts` | `SCIENCE_AGENT_EXECUTOR=hyperbot` |

进程内的 **native executor**（`services/api/src/native-agent/`）已移除。
`SCIENCE_AGENT_EXECUTOR=native` 会明确报错
`SCIENCE_AGENT_EXECUTOR=native has been removed; SCIENCE_AGENT_EXECUTOR must be jiuwenswarm or hyperbot`。
未设置 `SCIENCE_AGENT_EXECUTOR` 时不会选择任何后端：创建 run 会报
"No agent executor is configured: set SCIENCE_AGENT_EXECUTOR to jiuwenswarm or hyperbot."。
不会有后端静默回落到另一个后端；启动器的 `--no-jiuwenswarm` 同样会被拒绝。

两个后端的配置与行为见 [Agent 后端](../reference/agent-backends.md)；
执行器接缝与控制面见[运行时架构](architecture.md)和[控制面](control-plane.md)。

## 执行器接缝与共享 helper

`createAgentRun()`（`services/api/src/agent-run/create-agent-run.ts`）是执行器接缝：
主/子 Agent 的每次 run 都经过它，并由 `configuredAgentExecutor()` 选择后端工厂
（`jiuwenswarm` 或 `hyperbot`）。两个后端及其测试共用的 helper 位于
`services/api/src/agent-run/agent-runtime.ts`：

- `AgentRuntimeOptions` / `AgentRuntimeHandle` — 后端工厂的选项与句柄形状；
- `createToolRegistry`、`startPluginScope`、`buildTools` — 产品工具注册表与插件作用域；
- `composeSystemPrompt`、`formatRunContract` — 产品系统提示词与 run contract 文本；
- `modelEndpointFor` — 解析传给后端的模型 endpoint；
- `DEFAULT_AGENT_IDLE_TIMEOUT_MS` / `DEFAULT_AGENT_TURN_TIMEOUT_MS` 与 `configuredMaxParallelToolCalls`。

版本记录（`AgentVersionRecorder`、`jsonValue`、`agentHeadName`、`harnessBuildDigest`
以及快照/记录类型）位于 `services/api/src/agent-run/versioning.ts`。它们冻结影响轨迹的权威输入
（plan、resources、tool policy、budget、external version refs），不复制 Session 持久化。
Prompt Manifest 与 provenance 记录一次 run 对应的记录。

## 模型传输

两个后端都走产品语义：provider/protocol 变体、thinking 控件与采样字段、代理策略、usage 记账、
特定 provider 的 assistant 历史、abort 与超时。JiuwenSwarm 的模型请求经 adapter per-run LLM proxy
回到 ScienceDiscovery model gateway；Hyperbot 走自己的 model gateway
（`services/api/src/agent-run/hyperbot-model-gateway.ts`）。

OpenAI-chat 流式发送端（`streamOpenAiTurn`，`packages/model/src/client.ts`）在 400 指名
thinking 或采样字段时剥离该字段并重试一次；其他流式发送端目前还没有这一恢复。
非流式调用方通过 `rejectedRequestFields` / `carriedRequestFields` 自行决定。

每个流式模型请求输出一行 `[model-sse-summary]` JSON：请求 ID、endpoint、模型别名、状态、重试、
耗时、传输与 SSE 记录数、解析错误、`finish_reason`、截断、是否有文本或 tool call、
是否有 reasoning。它不包含提示词、响应文本、工具参数、请求头或凭据。一次已完成的任务回合
如果没有非空白文本也没有 tool call，按错误处理而不是最终回答（分类为 `reasoning_only` /
`empty_completion`）；两个后端都通过 `packages/model` 的 `EmptyTurnReplay` 最多重放
`MAX_EMPTY_TURN_RETRIES`（2）次。Housekeeping 与压缩调用不重放；终态截断的回合让 run 失败，
而不是报告为 `completed`。

需要受控对比中继与直连端点时使用
`node scripts/model-endpoint-compare.mjs --model <alias> --a-base-url … --b-base-url … --prompt-file …`。

## 工具分发、期限与历史

- 模型 tool call 经产品工具注册表与产品的权限/provenance 路径执行；结果按调用顺序进入历史；
- 期限覆盖整次 run 期限、无进展 idle 超时、取消，以及通过 `beginExternalWait()` 登记的外部等待
  （权限 / 子代理工作）；
- run 事件与取消/超时走各后端自己的取消路径（JiuwenSwarm adapter / Hyperbot host）。

## 测试

先用：

```bash
pnpm --filter @sciencediscovery/api test
```

关键用例：`agent-run/create-agent-run.test.ts`、`agent-run/jiuwenswarm-agent.test.ts`、
`agent-run/hyperbot-agent.test.ts`、`agent-run/jiuwenswarm-model-gateway.test.ts`。

## 已退役架构

不要再引入：

- 进程内 native executor 或 `createNativeAgent` 工厂；
- `SCIENCE_AGENT_EXECUTOR` 未设置或后端不可用时的静默回落；
- `--no-jiuwenswarm` 或 `SCIENCE_AGENT_EXECUTOR=native`；
- 以 Python gateway 作为主 Agent loop，或以 deer-flow 作为当前 Agent runtime；
- 旧的 `POST /run` 与 `/internal/tool-exec` 边界。

## 相关文档

- [运行时架构](architecture.md)
- [控制面](control-plane.md)
- [Agent 后端](../reference/agent-backends.md)
- [插件架构](plugins.md)
- `services/adapter/README.md`
