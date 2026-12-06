# Agent 后端

ScienceDiscovery 的本地源码、Docker 和发行包启动器**默认使用 JiuwenSwarm**。需要旧版 Node 原生循环时，使用 `--no-jiuwenswarm`（或 `SCIENCE_AGENT_EXECUTOR=native`）。源码模式第一次启动前先运行 `scripts/jiuwenswarm.sh setup`；Docker 镜像和发行包自带运行环境。若绕过启动器直接启动 API，未设置 `SCIENCE_AGENT_EXECUTOR` 时仍会选择 native。

| 启动方式 | Agent executor | 对外 `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode docker` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

adapter 把运行请求转给 JiuwenSwarm，其余 HTTP 路由代理到 API。Project、Session、权限、工作区工具、Runner 执行、Artifact、溯源和运行事件仍由 API 管理。JiuwenSwarm 保存自己的模型对话与上下文；在 API 可见历史里编辑或回退消息，不会重写它的对话。模型调用经 adapter 和 API 模型网关转发。JiuwenSwarm 模式下可用带访问令牌的 `GET /agent/info` 检查对外入口。

## Hyperbot 文本试点

源码栈可用 `./scripts/start-stack.sh --mode local --hyperbot` 连接单独运行的 Hyperbot headless 服务。直接启动 API 时设置 `SCIENCE_AGENT_EXECUTOR=hyperbot`。该模式由 ScienceDiscovery API 直接提供公开入口。用带访问令牌的 `GET /api/health` 可检查选定的 `agentExecutor`。API 提交文本、运行指令和模型调用预算，并将模型用量和最终回复映射到现有运行事件。事件流轮换或断开后从最后的游标继续读取。固定模型路由可随执行提交最近八轮文本历史。

使用包含 Hyperbot PR #78 的发行包。为 ScienceDiscovery 单独创建应用、服务主体和 Bot，给应用令牌开放 `bots` 权限。Hyperbot 自带的 trusted-host 示例可用于创建这些对象。使用同一份 Hyperbot 数据库启动下面的专用 profile。

1. 在 Hyperbot 服务环境设置 `HYPERBOT_HOME` 为发行包路径，`HYPERBOT_PROFILE` 为本仓库 `config/hyperbot/profile.json` 的绝对路径。将包含 `appId`、`userId` 和 `botId` 的绑定文件设为 `SCIENCE_HYPERBOT_BINDING_FILE`。按 Hyperbot 安装指南设置 API 令牌和 Worker 模型。
2. 在 Hyperbot 服务环境设置 `SCIENCE_HYPERBOT_MODEL_URL` 和 `SCIENCE_HYPERBOT_MODEL_KEY`，使用 OpenAI Chat Completions 端点。设置 `SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION=1`。两边都设置 `SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE=science-text` 和相同的 `SCIENCE_AGENT_HYPERBOT_MODEL`。
3. 启动 Hyperbot 的 `headless serve`。在 ScienceDiscovery 服务环境设置 `SCIENCE_AGENT_HYPERBOT_URL` 和 `SCIENCE_AGENT_HYPERBOT_TOKEN`，后者使用应用令牌。设定 `SCIENCE_AGENT_EXECUTOR=hyperbot` 后启动源码栈，并在 ScienceDiscovery 选中该模型。

Hyperbot 模式下，ScienceDiscovery 仍是 Session、分支、消息历史、审批、Runner、科研工作流和产物的权威所有者；adapter 将某个产品 run、上下文 revision 与授权历史映射为 Hyperbot execution。Hyperbot 保存执行 run 和上下文快照，不接管产品会话。adapter 不再静默截成最近八轮；host execution 接受最多 256 轮、单请求最多 2 MiB，超过边界会明确拒绝。

使用支持执行级模型路由的 Hyperbot 构建时，可将 Hyperbot 的 `SCIENCE_HYPERBOT_MODEL_GATEWAY_URL` 设为 ScienceDiscovery API 的 `/internal/hyperbot-model` 地址，并在两个服务设置相同的独立 `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN`。主模型请求、Agent Core 上下文压缩及记忆提取都必须经过该 run 的 ScienceDiscovery 模型网关，从而使用当次选择的模型和凭据。文本支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。主子任务的模型输入、输出与用量写入会话轨迹。

当前 headless profile 开启 Hyperbot 的 `local-tools`、Bot Memory 和 context history，仅关闭 `bot-handoff`、`run-steering`（它们的交接及控制语义尚未映射为 ScienceDiscovery 产品能力）。Hyperbot 原生 Bot Memory 提供偏好召回/保存；ScienceMemory Graph 继续由 ScienceDiscovery 保存科研实体、证据和出处，两者用途不同。这个部署按一个 ScienceDiscovery 身份绑定专用 Hyperbot Bot 运行，不支持多个产品用户共用该 Bot。

正式 profile 加载 Hyperbot `@hyperbot/web-search` 插件。给 Bot 启用 `web_search` 和 `fetch_webpage`。启用原生网页读取后，适配器会从执行工具目录中移除重复的 `web_fetch`。每次读取一个 URL 并直接返回文本，供 ScienceDiscovery 会话继续使用。使用执行级模型网关时，可在 ScienceDiscovery 的「设置 → 联网搜索」保存 DeepSeek 密钥，并设置 DuckDuckGo 和 Bing 的开关。Hyperbot 优先使用页面密钥，其次复用服务端 `HYPERBOT_WEB_SEARCH_API_KEY` 或 `DEEPSEEK_API_KEY`。均未配置时，通过 ScienceDiscovery 尝试已启用的免费引擎。服务端密钥仍可配合可选的 `HYPERBOT_WEB_SEARCH_URL` 使用。工具调用由 Hyperbot 原生插件/provider 执行；ScienceDiscovery 的工具目录仍按 run 经现有工具注册表执行，产品审批和权限不变。发行部署必须把 `@hyperbot/web-search` 包包含在 Hyperbot server 部署中。

使用支持 host 提交工具目录的 Hyperbot 构建时，在两个服务设置相同的 `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG=science-tools` 和 `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION=1`。ScienceDiscovery 按 run 提交工具目录，并通过现有工具注册表执行调用和处理产品审批。图像输入仍待接入。JiuwenSwarm 继续作为默认后端；此处记录的是已实现的试点能力，不代表 18 项全量迁移验收完成。

Hyperbot 连接在工具审批期间中断时，ScienceDiscovery 可重连并补送已产生的结果。如果 ScienceDiscovery API 进程退出，重启后的恢复流程将该产品运行标为中断，并在 Hyperbot 恢复连接后取消遗留的执行。可以基于产品保存的上下文发起后续运行。

启用工具目录时，会话可在任务中通过配置卡请求启用已安装的 MCP 连接器。原任务等待用户决定。批准配置后，调用连接器仍需通过独立的执行权限检查。关闭配置卡后，原任务使用已有连接器继续。停止任务会取消待处理的决定。构建 API 后，运行 `node test/api/jiuwen-configuration-on-demand.mjs --isolated-hyperbot` 可在本地通过 Agent Core Worker 验证这些路径。

将 `SCIENCE_E2E_HYPERBOT_HOME` 指向解包目录。使用已有 Worker 环境时，设置 `SCIENCE_E2E_HYPERBOT_PYTHON`。用 `node --import tsx test/api/model-protocol-journey.mjs --hyperbot` 运行模型协议 journey。构建 API 和 Runner 后，用 `node test/api/direct-execution-journey.mjs --hyperbot` 运行工具回调和 Runner 审批 journey，追加 `--hyperbot-recovery` 覆盖断线、取消和两侧进程重启。远程 Runner 场景需要 Linux。在 macOS 上可用 `--local-only` 验证本地路径。追加 `--ready` 验证沙箱就绪的场景，Linux 使用 bubblewrap，macOS 使用 Seatbelt。

## JiuwenSwarm 行为与开关

以下设置只在 `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` 时生效，修改后需重启。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `prepend` | 产品提示词放在 JiuwenSwarm 提示词之前；`replace` 仅使用产品提示词及显式运行规则。 |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | JiuwenSwarm 的网页、记忆、技能等可用工具与产品工具一起提供；`ours` 改用产品工具集。Swarm 直接操作宿主机的 `bash`、文件读写、`glob`、`grep`、`read_pdf` 会被拦截；命令请使用产品的 `run_shell` 等工作区工具。 |
| `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS` | `jiuwenswarm` | `jiuwenswarm` 用 JiuwenSwarm 自己的 `free_search`/`paid_search` 和 `fetch_webpage` 替代产品的 `web_search`/`web_fetch`；`ours` 保留产品网页工具并隐藏 JiuwenSwarm 的，产品 Web 设置、缓存和审计随之生效。审批仍走 JiuwenSwarm 自己的引擎：联网权限由会话的连接器选择决定，不会出现逐主机审批卡。 |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | 启用规划时由 JiuwenSwarm todo 工具维护计划；`update_plan` 改用产品工具。 |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | 平台 `task` 派发独立子运行，子运行也由 JiuwenSwarm 执行，并保留产品沙箱、权限、交接和审计；`jiuwenswarm` 改用原生 `subagent_spawn`/`subagent_wait`。 |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | 默认提示词和工具模式下，把选中的技能安装给 `skill_tool`；`ours` 使用产品技能加载方式。JiuwenSwarm 加载失败时可回退到 `read_skill` 和 `read_skill_resource`。 |

使用默认 JiuwenSwarm 技能机制时，其持久化全局开关是唯一依据：运行不会改写开关，读取开关状态失败会中止启用了技能的运行。ScienceDiscovery 内置技能默认启用。任务启动时会在首轮模型请求前导入所选且已启用的内置技能包，不会延迟到实际加载技能时才导入；已有全局禁用状态仍然优先。Desktop（`SCIENCE_AGENT_SKILL_SELECTION=desktop`）自建目录技能包在首次显式启用时导入；非 Desktop 部署选中的技能和召回的 Skill Library 技能包保留首次运行导入行为。已有的全局禁用始终优先，包括 Library 技能包。这些开关不控制 `ours` 技能/工具模式或 `replace` 提示词模式。native 模式保留目录浏览和新建功能，不提供 JiuwenSwarm 开关。

使用默认 JiuwenSwarm 工具和 `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS=jiuwenswarm` 时，模型工具表里的产品 `web_search`/`web_fetch` 换成 JiuwenSwarm 的 `free_search` 或 `paid_search`、`fetch_webpage`；把该变量设为 `ours` 则保留产品网页工具、隐藏 JiuwenSwarm 的，产品 Web 设置随之生效。没有对应替代的产品工具继续可用。Swarm 原生子代理不具备平台 `task` 的工作区、产品工具、审批、交接、溯源及任务卡片，需要这些能力时应保持默认的 `task`。

部分实现文档**仅适用于 native executor**，包括[原生 Agent 后端](../developer-docs/agent-backend.md)中的上下文压缩、重复工具调用阈值和原生延迟工具可见性；不能直接套用于 JiuwenSwarm。另见[运行时架构](../developer-docs/architecture.md)、[子代理编排](../developer-docs/subagent-orchestration.md)及[历史迁移记录](jiuwenswarm-migration-status.md)。
