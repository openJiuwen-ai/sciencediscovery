# Agent 后端：Native executor

**Status: Current native executor implementation**

本文只描述 `services/api/src/native-agent/` 的 **native executor**。本地源码（`--mode local`）与默认发行包使用 Hyperbot；Docker 镜像默认使用 JiuwenSwarm；用 `--no-jiuwenswarm` 或 `SCIENCE_AGENT_EXECUTOR=native` 选择 native。Executor 选择和共同控制面见[整体运行时架构](architecture.md)。

JiuwenSwarm 路径的协议适配以：

- `services/api/src/agent-run/jiuwenswarm-agent.ts`
- `services/api/src/agent-run/jiuwenswarm-model-gateway.ts`
- `services/adapter/`
- `services/adapter/README.md`

为准。

Hyperbot 路径在 API 侧的执行器为 `services/api/src/agent-run/hyperbot-agent.ts`，逐 run 的模型网关在 `services/api/src/agent-run/hyperbot-model-gateway.ts`。连接配置与 Hyperbot profile 见 [Agent 后端参考](../reference/agent-backends.md)。

## 1. Executor seam

所有主/子 Agent run 最终进入：

```text
createAgentRun(profile, bindings, input)
```

定义在：

```text
services/api/src/agent-run/create-agent-run.ts
```

`configuredAgentExecutor()` 根据部署配置选择：

```text
hyperbot     → createHyperbotAgentFactory
jiuwenswarm  → createJiuwenSwarmAgentFactory
native       → createNativeAgent
```

因此修改 `createAgentRun` 时要保持 executor-neutral；native 专属行为应留在 `native-agent/`。

## 2. Native executor 代码入口

当前 `services/api/src/native-agent/` 主要包含：

| 文件 | 作用 |
| --- | --- |
| `index.ts` | `NativeAgent`、主循环、tool dispatch、超时、context/model 调用 |
| `versioning.ts` | run/versioning snapshot 与 authority 记录 |
| `native-agent.test.ts` | native loop 核心单测 |
| `context-assembly.integration.test.ts` | context assembly 与 native loop 集成 |
| `empty-turn-replay.test.ts` | native loop 内的空回合重放 |
| `preamble-continuation.test.ts` | 工具轮次停在开场白后的续跑 |
| `versioning.test.ts` | versioning 行为 |

模型、工具、context 等能力大量来自 packages，而不是全部实现在该目录：

- `@sciencediscovery/model`
- `@sciencediscovery/context`
- `@sciencediscovery/tools`
- `@sciencediscovery/workspace`
- plugin runtime contributions

## 3. Native run 数据流

```text
API run orchestration
       │
       ▼
createAgentRun(...)
       │ native factory
       ▼
NativeAgent.execute(prompt)
       │
       ├─ assemble context
       ├─ stream model turn
       ├─ emit text/thinking/usage events
       ├─ parse tool calls
       ├─ execute tool handlers
       ├─ append tool results
       └─ repeat until no tool calls / abort / timeout
       │
       ▼
finalMessages
```

Tool handler 的真实基础设施仍由 API bindings 注入，因此 native executor 不直接拥有 Project/Session storage、permission persistence 或 Runner lifecycle。

## 4. Context 与 system prompt

Native executor 在构造/运行期间组合：

- Workspace system prompt；
- run contract；
- context contributors；
- Skill / durable context；
- deferred tool metadata；
- MCP routing hints；
- Agent history。

动态 context 机制本身由 `packages/context` 提供，见[动态上下文组装](context-assembly.md)。

修改 prompt/context 时，需要同时检查：

- `packages/context`；
- `packages/workspace`；
- capability plugin 的 contributor；
- native integration tests；
- JiuwenSwarm model/tool proxy 是否需要保持等价语义。

## 5. Model transport

Native executor 通过 ScienceDiscovery model package/client 直接调用用户配置的模型 endpoint，并把流式 delta 转成 Agent events。

需要保持的产品语义包括：

- provider / protocol variant；
- thinking / reasoning 控制；
- proxy policy；
- usage accounting；
- provider-specific assistant history；
- abort / timeout。

JiuwenSwarm 不直接绕过这些产品语义：其模型请求经 ScienceDiscovery 的 per-run model gateway/proxy 路径重新进入产品模型层。

### 被拒绝的请求字段

所有发送方共用一条规则：上游用 400 指名了本次请求携带的某个字段时，只剔除被指名的那些字段并重试一次。候选集合是六个字段——thinking 控制项（`thinking`、`reasoning_effort`、`reasoning_split`、`chat_template_kwargs`）与采样参数（`temperature`、`top_p`）。由哪一层执行、以及是否已经执行，按发送方而异。

- 流式请求里目前只有 OpenAI-chat 那条发送路径（`streamOpenAiTurn`，`packages/model/src/client.ts`）自己恢复。只有上游的 `param` 指针点名该字段，或拒绝语出现在字段名附近，才算“被拒绝”；对控制项取值、或发送时所处状态的抱怨不算，把请求体回显一遍更不算。重试只剔除被指名的字段，并且只有在剔除后请求成功之后，才把这次拒绝记到该 endpoint 上。对取值的抱怨——超范围、不支持的值、或上游只接受默认值——保留该字段；只有 400 明说“只接受默认值”时例外。
- 另外两条流式发送路径目前不恢复：`streamAnthropicTurn` 不做重试，所以 `anthropic-messages` 配置下被拒的 `thinking` 仍然失败；`openai-responses` 发的是 `reasoning`，不在那六个候选字段里，因此永远不会被剔除。让它们也具备同样的有界重试是另一项改动。
- 非流式请求走 `completeChatRequest`（`packages/model/src/completion.ts`），它保持为薄传输层：发什么、返回上游的状态码与正文，仅此而已。在它内部重试会替调用方吃掉那个 400 —— `services/api/src/session-naming.ts` 要在同一个 400 上重试*并且*把 `max_tokens` 从 64 提到 16 384，因为那条路径同时服务于“网关忽略控制项、把标题截断”的情况。
- 需要恢复的非流式调用方用 `rejectedRequestFields(detail)` 拿到这个 400 证明确实被拒绝的字段，再用 `carriedRequestFields(body)` 取交集（400 指的是上游拒绝的字段，不是本次请求发了什么），然后自行决定怎么做。恢复时必须把被指名的字段从已经构建好的请求体里删掉，而不是改请求另一个 thinking 模式：模式先经 catalog 归一（catalog 的 `modes` 不包含请求值时，`constrainCatalogThinking` 会把它改写成模型的声明默认值，`kimi-k3` 就声明了 `modes: ["enabled"]`），所以“换一个模式”完全可能把被拒绝的请求体一字不差地重建出来。Settings 的连通性探针（`services/api/src/model-connectivity.ts`）就是这么做的：删掉被指名的字段后重试一次；请求本来就没带这些字段时，这个 400 仍按上游错误上报。
- `services/api/src/papers.ts` 与 `services/api/src/evolution/llm-proxy.ts` 保留上游错误、不做恢复；这是决定，不是遗漏。

### 模型请求的线上诊断

每个流式模型请求输出一行 `[model-sse-summary]` JSON。记录包含本地请求 ID、响应头给出时的上游请求 ID、仅 scheme+host 的 endpoint 标识、模型别名、HTTP 状态、重试次数与每次重试的失败分类、dispatch / headers / first byte / first SSE record / completion 时间戳、传输块与 SSE 记录数、解析错误数、`finish_reason`、是否截断、是否组出文本或工具调用，以及上游是否流出了推理文本（`hasReasoning`）。记录不含提示词、响应正文、工具参数、请求头或凭证。`onWireDiagnostics` 在进程内传递同一条记录；native loop 与 JiuwenSwarm gateway 都会写入日志，因此 real-E2E 的 `stack.log` 保留逐请求证据。

以错误结束的请求，其 `error.classification` 写在同一行上，空补全也是：gateway 先保留记录到结果确定后再写，因此 502 不会留下一条没有分类的成功行。

任务回合已正常结束、却没有非空白文本也没有工具调用时，按错误处理，而不是成功终答，即使上游报告 `finish_reason=stop`。runtime client 与 gateway 都执行该规则，替代 streamer 也无法静默返回空结果。原本无法区分的两种情形，现在既有各自的 `hasReasoning` 取值，也有各自的分类：推理模型把预算全花在思考上、没有可见答案记为 `reasoning_only`（`hasReasoning: true`），relay 直接返回空 `stop` 记为 `empty_completion`（`hasReasoning: false`）。两者仍是错误，而不是最终答案，只有记录的类别不同。两条执行器都会把因此失败的那个 task 请求最多重放 `MAX_EMPTY_TURN_RETRIES`（2）次才让请求失败，用的是 `packages/model` 中同一份共享实现 `EmptyTurnReplay`，native runtime 的 model client 与 JiuwenSwarm gateway 都调用它：部署用哪条执行器，不会决定一次短暂的“空答案”是否结束整个 run。重放不提交任何文本或工具调用，也不会把隐藏推理再次发往下游；native loop 还会让重放留在同一个 model turn 内（只有一次 `response_start`）。gateway 把这些重放计入自身 `[model-sse-summary]` 的 `retryErrors`，native loop 则是每次尝试写一行。失败的前提是重试预算已耗尽：gateway 在响应开始前返回 `502`，推理已到达客户端时则发出 `model_gateway_error` 事件；native loop 则以同样的消息让 run 失败。该失败保留原线上分类，带上可读的“no answer for this step after 2 retries”消息，并把 run failure 归类为 `server-error` 而不是 `semantic-error`。辅助的 housekeeping 与 compaction 调用不重放。被输出上限截断的回合仍走既有截断恢复，但*终局*截断——被截断的那一轮没有任何工具调用，不会再有任何东西产出答案——按失败处理，而不是报成 `completed`：两个 backend 都拒绝"unrecovered output limit"，native 一侧在消息里带上配置的 `max_tokens`，让可调项一目了然。错误消息保留线上摘要（请求 ID、状态、记录数、结束原因、是否有推理），不包含正文。

需要受控的 relay/direct 对比时，使用 `node scripts/model-endpoint-compare.mjs --model <alias> --a-base-url … --b-base-url … --prompt-file …`：两个 endpoint 收到同一份请求体，请求交错执行，凭证只从 token 环境变量读取，报告只含逐请求延迟、错误与 token 汇总。

## 6. Tool dispatch

Native executor 接收模型 tool call 后调用 ScienceDiscovery tool table。

核心约束：

- 一个 assistant turn 中可并发执行允许并发的 tool；
- 结果按调用顺序进入 history；
- 参数解析错误返回结构化 tool error，而不是崩掉整个 run；
- tool handler 异常转换为结构化失败结果；
- deferred tool 未暴露时要求先经过 discovery；
- 重复 tool call 有循环保护；
- abort signal 要贯通模型和工具执行。

Tool policy、permission、Runner、MCP、Artifact/provenance 等不是 native loop 自己的持久化职责。

## 7. 超时与外部等待

Native executor 区分：

- run 总时长；
- 无进展 idle timeout；
- 主动 cancel；
- permission / subagent 等外部等待。

`beginExternalWait()` 用于暂停 run deadline，使等待人工审批或子 Agent 时不被错误计入主 Agent 的 active time。

超时错误 wording 与子 Agent failure classification 存在契约关系，修改前应先查相关测试。

## 8. History 与版本记录

Native executor 保存模型 assistant message 和 tool result，最终返回 `finalMessages` 给控制面。

Versioning 记录的目标不是复制 Session store，而是冻结本次 Agent trajectory 中对结果有影响的 authority，例如：

- plan；
- resources；
- tool policy；
- budget；
- 外部版本引用。

相关代码：

- `native-agent/versioning.ts`
- `agent-run/versioning-authorities.ts`
- Prompt Manifest / provenance 相关代码

## 9. Native 与 JiuwenSwarm 必须保持的共同语义

如果修改的是产品行为，而非 native-only optimization，应检查 JiuwenSwarm 路径是否仍一致：

| 语义 | Native | JiuwenSwarm |
| --- | --- | --- |
| Project/Session authority | API | API |
| Tool implementations | ScienceDiscovery bindings | adapter MCP bridge → 同一 bindings |
| Permission | ScienceDiscovery | ScienceDiscovery tool bridge |
| Artifact/provenance | ScienceDiscovery | ScienceDiscovery tool bridge |
| Model provider semantics | product model client | adapter/API model gateway |
| Run events | native AgentEvent mapping | adapter frame mapping |
| Cancel/timeout | native executor | JiuwenSwarm agent adapter |

不要只修改 `native-agent/index.ts` 就假设发行版行为已经改变。

## 10. 测试入口

优先运行：

```bash
pnpm --filter @sciencediscovery/api test
```

关键测试包括：

- `native-agent/native-agent.test.ts`
- `native-agent/context-assembly.integration.test.ts`
- `native-agent/empty-turn-replay.test.ts`
- `native-agent/preamble-continuation.test.ts`
- `native-agent/versioning.test.ts`
- `agent-run/create-agent-run.test.ts`
- `agent-run/jiuwenswarm-agent.test.ts`
- `agent-run/jiuwenswarm-model-gateway.test.ts`

若变更用户可观察行为，还需要相应 E2E / journey。

## 11. 已退役架构

以下内容不属于当前实现，不应在新代码中恢复：

- Python gateway 承载主 Agent loop；
- deer-flow 作为当前 Agent runtime；
- Node API 通过旧 `POST /run` 把一轮完整对话交给 gateway；
- gateway 通过旧 `/internal/tool-exec` 作为统一工具回调；
- 所有生产部署固定使用 native loop。

历史兼容命名可能仍存在于字段或环境目录中，但不代表旧服务边界仍成立。

## 相关文档

- [整体运行时架构](architecture.md)
- [控制面](control-plane.md)
- [动态上下文组装](context-assembly.md)
- [组件与插件机制](plugins.md)
- `services/adapter/README.md`
