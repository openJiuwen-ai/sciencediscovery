# Agent 后端

ScienceDiscovery 的本地源码、Docker 和发行包启动器**默认使用 JiuwenSwarm**。需要旧版 Node 原生循环时，使用 `--no-jiuwenswarm`（或 `SCIENCE_AGENT_EXECUTOR=native`）。源码模式第一次启动前先运行 `scripts/jiuwenswarm.sh setup`；Docker 镜像和发行包自带运行环境。若绕过启动器直接启动 API，未设置 `SCIENCE_AGENT_EXECUTOR` 时仍会选择 native。

| 启动方式 | Agent executor | 对外 `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode docker` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

adapter 把运行请求转给 JiuwenSwarm，其余 HTTP 路由代理到 API。Project、Session、权限、工作区工具、Runner 执行、Artifact、溯源和运行事件仍由 API 管理。JiuwenSwarm 保存自己的模型对话与上下文；在 API 可见历史里编辑或回退消息，不会重写它的对话。模型调用经 adapter 和 API 模型网关转发。JiuwenSwarm 模式下可用带访问令牌的 `GET /agent/info` 检查对外入口。

## 使用 Hyperbot 后端

### Windows x64 和 macOS ARM64 安装包

使用对应的安装包安装后，打开 ScienceDiscovery。应用会自动启动随包提供的 Hyperbot headless 和 Python Worker，首次启动会在所选数据目录的 `hyperbot/` 下创建专用 Bot 及绑定。之后启动会复用该数据。退出 ScienceDiscovery 会关闭本次启动的服务。模型在「系统设置 → 模型注册表」配置，正常使用无需设置 Hyperbot 环境变量。

### 源码和 Linux

这些方式连接独立部署的 Hyperbot headless 服务。ScienceDiscovery 提供会话、审批、Runner 和科研工作流，Hyperbot 负责模型和工具调用循环。

### 1. 安装并初始化 Hyperbot

准备支持执行级模型网关、host-submitted tool catalog、原生网页读取、Bot 记忆与 Agent Core Skills 的 Hyperbot headless 构建。可从 [Hyperbot 提交 `bd3d667`](https://github.com/ThinkFlowLab/hyperbot/tree/bd3d667f5f29cac8ded27a73d50d336aba105217) 构建，部署中须包含 `@hyperbot/web-search` 与 `@hyperbot/skills`（ScienceDiscovery 的 macOS Hyperbot 打包会把 Skills 包打进 server deploy）。按照 [headless 安装指南](https://github.com/ThinkFlowLab/hyperbot/blob/bd3d667f5f29cac8ded27a73d50d336aba105217/docs/operations.md#installed-headless-server) 配置 Node 24、Python 3.12、Worker 依赖、`HYPERBOT_HOME`、管理员令牌、数据库路径和默认模型。

首次启动使用 `HYPERBOT_PROFILE=minimal`。按照 [trusted-host provisioning 示例](https://github.com/ThinkFlowLab/hyperbot/tree/bd3d667f5f29cac8ded27a73d50d336aba105217/examples/trusted-host) 创建应用、服务主体及专用 Bot。示例会生成 `binding.json`（含 `appId`、`userId` 和 `botId`）以及应用令牌文件 `token`。将 `web_search`、`fetch_webpage`、`propose_bot_memory` 与 `revise_bot_memory` 加到这个 Bot 的工具列表（ScienceDiscovery 桌面开通脚本会一并打开 memory capture）。`search_bot_memory` 是 scoped 工具，无需 Bot tool grant。停止临时实例，再用同一数据库和 ScienceDiscovery 的 `config/hyperbot/profile.json` 启动（`base: personal` 以保留私有 specialist；schedules/webhooks/desktop/app-connections 与 handoff/steering 关闭）。该 profile 保持 `bot-memory` 与 `local-tools`，通过 `@hyperbot/skills` 贡献 Skills，并启用 Hyperbot 原生 `spawn_agent` / `wait_agent` specialist。

#### Hyperbot 原生记忆 / Skills 与产品工具

- **记忆。** Hyperbot 后端以 Bot memory（`propose_bot_memory` / `revise_bot_memory` / `search_bot_memory`，以及自动抽取与召回）为准。propose/revise 仍需 Hyperbot owner 审批；ScienceDiscovery 尚未接好该审批 UI，无头/CI 更适合用 `remember:`、capture 或预置笔记验证记忆。
- **Skills。** profile 通过 `nativeSkillsPlugin` 把捆绑 Skills 贡献为 Hyperbot `skillSources`；平台 `skillCatalogPlugin` 再按需暴露 `read_skill`（目录较大时还有 `search_skills`）。超大 Skill 会拆成 `references/part-NN.md`。Hyperbot 主机目录会**去掉**产品侧 `read_skill` / `read_skill_resource`，避免与原生工具重名导致运行期 Duplicate scoped tool。非 Hyperbot 执行器仍使用产品 Skill 工具。
- **Specialists。** 上游 Hyperbot `#95` 私有 specialist（`spawn_agent` / `fork_agent` / `list_agents` / `wait_agent` / `send_message` / `interrupt_agent`）需要开启 `subagents`。产品 profile 使用 `personal`（不用会关掉 specialist 的 `minimal`），并继续关闭 schedules/webhooks/desktop/app-connections 与 handoff/steering。ScienceDiscovery 的研究委派仍走产品 `task`；Hyperbot 私有 run 内可使用原生 specialist。

### 2. 配置两个服务

下面用同机部署举例。Hyperbot 使用 `8701`，ScienceDiscovery API 使用 `4310`。把变量放入各自的服务环境，服务间令牌可用 `openssl rand -hex 32` 生成一份，两端填同一个值。应用令牌、服务间令牌和 Hyperbot 管理员令牌分别使用独立值。

| 变量 | 放在哪里 | 值 |
| --- | --- | --- |
| `HYPERBOT_PROFILE` | Hyperbot | SD 的 `config/hyperbot/profile.json` 绝对路径 |
| `SCIENCE_HYPERBOT_BINDING_FILE` | Hyperbot | provisioning 生成的 `binding.json` 的绝对路径 |
| `SCIENCE_HYPERBOT_MODEL_GATEWAY_URL` | Hyperbot | `http://127.0.0.1:4310/internal/hyperbot-model` |
| `SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION` | Hyperbot | `1` |
| `SCIENCE_AGENT_HYPERBOT_URL` | SD | `http://127.0.0.1:8701`。远程地址需用 HTTPS |
| `SCIENCE_AGENT_HYPERBOT_TOKEN` | SD | provisioning 生成的应用令牌 |
| `SCIENCE_AGENT_HYPERBOT_BOT_ID` | SD | `binding.json` 中的 `botId`，用于检查 Bot 已授权的原生工具 |
| `SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE` | 两边 | `science-gateway` |
| `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` | 两边 | 同一个独立的服务间令牌 |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG` | 两边 | `science-tools`，启用 SD 工作区工具、Skill 读取、任务委派和 MCP |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION` | 两边 | `1` |

### 3. 启动和验证

在各自配置好的终端启动服务。源码构建及首次启动的通用要求见[部署文档](../getting-started/deployment.md)。

```bash
# Hyperbot 终端
node "$HYPERBOT_HOME/server/dist/headless.js" serve

# ScienceDiscovery 终端（在 SD 仓库根目录）
./scripts/start-stack.sh --mode local --hyperbot
```

按终端提示登录 ScienceDiscovery。在「系统设置 → 模型注册表」配置并选择模型，然后发起一轮对话。带 SD 登录令牌请求 `GET /api/health`，应看到 `"agentExecutor":"hyperbot"`。已启用原生联网工具时，可开启「设置 → 联网搜索」中的免费引擎，或保存 DeepSeek 搜索密钥，再发起一次联网测试。使用模型网关时，模型选择、上下文压缩和记忆提取都使用本轮的 SD 模型配置。

### 打包 Hyperbot 版本

在 GitHub Actions 的 **Package** 选择 `package-backend: hyperbot` 和所需平台。也可在相应系统上构建：

```bash
# Linux（可将 aarch64 换成 x86_64 或 all）
bash scripts/package-binary-release.sh --backend hyperbot --arch aarch64 --keep-payload

# macOS ARM64（包含 Hyperbot 运行时）
SD_PACKAGE_BACKEND=hyperbot bash application/scripts/build-mac-from-scratch.sh

# Windows（Git Bash）
SD_PACKAGE_BACKEND=hyperbot bash scripts/package-sd-windows.sh all
```

Hyperbot 版使用 Hyperbot 执行器。Windows x64 安装包和 macOS ARM64 DMG 均内置 Hyperbot Headless、Node.js、Python Worker 及其依赖。也可以通过 `SD_PACKAGE_BACKEND=jiuwenswarm` 或 GitHub Actions 的 `package-backend: jiuwenswarm` 构建 JiuwenSwarm 版。

Linux 包可用 `./ScienceDiscovery-…-hyperbot-linux-aarch64 extract --to ./sd-payload` 解包，再把 `HYPERBOT_PROFILE` 指向 `app/config/hyperbot/profile.json`，并用 `./ScienceDiscovery-…-hyperbot-linux-aarch64 serve --env-file /path/to/sd-hyperbot.env` 启动 SD。也可把兼容版本源码树中的 `config/hyperbot/` 整目录复制到 Hyperbot 主机。

### 其他配置和测试

固定模型部署可用 OpenAI Chat Completions 端点。将上表的模型网关地址和服务间令牌替换为 Hyperbot 端的 `SCIENCE_HYPERBOT_MODEL_URL`、`SCIENCE_HYPERBOT_MODEL_KEY`，并在两边填相同的 `SCIENCE_AGENT_HYPERBOT_MODEL`。如需联网搜索，在 Hyperbot 服务端设 `HYPERBOT_WEB_SEARCH_API_KEY` 或 `DEEPSEEK_API_KEY`。

设置 `SCIENCE_E2E_HYPERBOT_HOME` 指向 headless 部署目录，使用已有 Worker 环境时再设置 `SCIENCE_E2E_HYPERBOT_PYTHON`。构建 SD 后可运行 `node --import tsx test/api/model-protocol-journey.mjs --hyperbot` 和 `node test/api/direct-execution-journey.mjs --hyperbot`。工具调用和恢复的本地测试可在 macOS 加 `--local-only`，远程 Runner 场景使用 Linux。

## JiuwenSwarm 行为与开关

以下设置只在 `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` 时生效，修改后需重启。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `prepend` | 产品提示词放在 JiuwenSwarm 提示词之前；`replace` 仅使用产品提示词及显式运行规则。 |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | JiuwenSwarm 的网页、记忆、技能等可用工具与产品工具一起提供；`ours` 改用产品工具集。Swarm 直接操作宿主机的 `bash`、文件读写、`glob`、`grep`、`read_pdf` 会被拦截；命令请使用产品的 `run_shell` 等工作区工具。 |
| `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS` | `ours` | `ours` 保留产品网页工具并隐藏 JiuwenSwarm 的，产品 Web 设置、缓存和审计随之生效；`jiuwenswarm` 改回 JiuwenSwarm 自己的 `free_search`/`paid_search` 和 `fetch_webpage`。审批仍走 JiuwenSwarm 自己的引擎：联网权限由会话的连接器选择决定，不会出现逐主机审批卡。 |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | 启用规划时由 JiuwenSwarm todo 工具维护计划；`update_plan` 改用产品工具。 |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | 平台 `task` 派发独立子运行，子运行也由 JiuwenSwarm 执行，并保留产品沙箱、权限、交接和审计；`jiuwenswarm` 改用原生 `subagent_spawn`/`subagent_wait`。 |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | 默认提示词和工具模式下，把选中的技能安装给 `skill_tool`；`ours` 使用产品技能加载方式。JiuwenSwarm 加载失败时可回退到 `read_skill` 和 `read_skill_resource`。 |

使用默认 JiuwenSwarm 技能机制时，其持久化全局开关是唯一依据：运行不会改写开关，读取开关状态失败会中止启用了技能的运行。ScienceDiscovery 内置技能默认启用。任务启动时会在首轮模型请求前导入所选且已启用的内置技能包，不会延迟到实际加载技能时才导入；已有全局禁用状态仍然优先。Desktop（`SCIENCE_AGENT_SKILL_SELECTION=desktop`）自建目录技能包在首次显式启用时导入；非 Desktop 部署选中的技能和召回的 Skill Library 技能包保留首次运行导入行为。已有的全局禁用始终优先，包括 Library 技能包。这些开关不控制 `ours` 技能/工具模式或 `replace` 提示词模式。native 模式保留目录浏览和新建功能，不提供 JiuwenSwarm 开关。

使用默认 JiuwenSwarm 工具时，模型工具表里保留产品的 `web_search`/`web_fetch`，隐藏 JiuwenSwarm 的 `free_search`、`paid_search` 和 `fetch_webpage`，产品 Web 设置随之生效。设置 `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS=jiuwenswarm` 则改回 JiuwenSwarm 自己的网页工具。没有对应替代的产品工具继续可用。Swarm 原生子代理不具备平台 `task` 的工作区、产品工具、审批、交接、溯源及任务卡片，需要这些能力时应保持默认的 `task`。

部分实现文档**仅适用于 native executor**，包括[原生 Agent 后端](../developer-docs/agent-backend.md)中的上下文压缩、重复工具调用阈值和原生延迟工具可见性；不能直接套用于 JiuwenSwarm。另见[运行时架构](../developer-docs/architecture.md)、[子代理编排](../developer-docs/subagent-orchestration.md)及[历史迁移记录](jiuwenswarm-migration-status.md)。