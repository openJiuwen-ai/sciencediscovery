# Agent 后端

本地源码和新版桌面安装包、Linux 二进制包默认使用 Hyperbot。源码模式连接已配置的 Hyperbot Headless 服务。Docker 镜像默认自动启动内置的 Hyperbot。源码模式如需切到 JiuwenSwarm，先运行一次 `scripts/jiuwenswarm.sh setup`，启动时加 `--jiuwenswarm`。使用 `--no-jiuwenswarm` 或 `SCIENCE_AGENT_EXECUTOR=native` 可选择 Node 原生循环。绕过启动器直接启动 API 时，未设置 `SCIENCE_AGENT_EXECUTOR` 会选择 native。

| 启动方式 | Agent executor | 对外 `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | Hyperbot | API | `:4310` |
| `./scripts/start-stack.sh --mode local --jiuwenswarm` | JiuwenSwarm | adapter | `:4410` |
| `docker compose up` | Hyperbot | API | `:4310` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

adapter 把运行请求转给 JiuwenSwarm，其余 HTTP 路由代理到 API。Project、Session、权限、工作区工具、Runner 执行、Artifact、溯源和运行事件仍由 API 管理。JiuwenSwarm 保存自己的模型对话与上下文；在 API 可见历史里编辑或回退消息，不会重写它的对话。模型调用经 adapter 和 API 模型网关转发。JiuwenSwarm 模式下可用带访问令牌的 `GET /agent/info` 检查对外入口。

## 使用 Hyperbot 后端

### Windows x64、macOS ARM64 与 Linux 安装包

安装 Windows 安装包（`ScienceDiscovery-<version>-win-x64-setup.exe`）、macOS DMG（`ScienceDiscovery-<version>-mac-arm64.dmg`），或 Linux 的 `ScienceDiscovery-<version>-linux-{x86_64|aarch64}` 二进制后启动 ScienceDiscovery（Linux 上执行 `serve`）。官方 0.4.x 的 Windows、macOS 与 Linux 发行包默认使用 Hyperbot。应用会自动启动随包提供的 Hyperbot headless 和 Python Worker；首次启动会在所选数据目录的 `hyperbot/` 下创建专用 Bot 及绑定，之后启动复用该数据。退出应用（Linux 上对 `serve` 按 Ctrl-C）会关闭本次启动的服务。模型在 **设置 → 模型** 中配置，正常使用无需设置 Hyperbot 环境变量。

### Docker Compose

在仓库根目录执行 `docker compose up`，然后打开 <http://127.0.0.1:4310>。Hyperbot Headless 和 Python Worker 在容器内自动启动，Bot 和凭据保存在挂载的数据目录中。首次对话前请在模型注册表配置模型。已有旧镜像的部署可用 `docker compose up --build` 更新。需要 JiuwenSwarm 时，在 `.env` 设置 `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` 后重建容器。

设置中不再提供 Hyperbot 连接页。如需接入外部 Hyperbot，可在 `./data/hyperbot/connection.json` 中提供完整的连接配置，或通过 Compose override 为服务设置对应的 `SCIENCE_AGENT_HYPERBOT_*` 环境变量。

### 源码构建

源码方式默认连接独立部署的 Hyperbot headless（除非已指向某个打包好的 Hyperbot 目录）。ScienceDiscovery 提供会话、审批、Runner 和科研工作流，Hyperbot 负责模型和工具调用循环。

### 1. 安装并初始化 Hyperbot

准备支持执行级模型网关、host-submitted tool catalog、原生网页读取、Bot 记忆与 Agent Core Skills 的 Hyperbot headless 构建。从 [Hyperbot 提交 `1f13db3`](https://github.com/ThinkFlowLab/hyperbot/tree/1f13db33df26698a9f89b94243f83f71c2d2a54d) 构建，部署中须包含 `@hyperbot/web-search` 与 `@hyperbot/skills`（ScienceDiscovery 的 macOS Hyperbot 打包会把 Skills 包打进 server deploy）。按照 [headless 安装指南](https://github.com/ThinkFlowLab/hyperbot/blob/1f13db33df26698a9f89b94243f83f71c2d2a54d/docs/operations.md#installed-headless-server) 配置 Node 24、Python 3.12、Worker 依赖、`HYPERBOT_HOME`、管理员令牌、数据库路径和默认模型。

首次启动使用 `HYPERBOT_PROFILE=minimal`。按照 [trusted-host provisioning 示例](https://github.com/ThinkFlowLab/hyperbot/tree/1f13db33df26698a9f89b94243f83f71c2d2a54d/examples/trusted-host) 创建应用、服务主体及专用 Bot。示例会生成 `binding.json`（含 `appId`、`userId` 和 `botId`）以及应用令牌文件 `token`。将 `web_search`、`fetch_webpage`、`propose_bot_memory` 与 `revise_bot_memory` 加到这个 Bot 的工具列表（ScienceDiscovery 桌面开通脚本会一并打开 memory capture）。`search_bot_memory` 是 scoped 工具，无需 Bot tool grant。停止临时实例，再用同一数据库和 ScienceDiscovery 的 `config/hyperbot/profile.json` 启动（`base: personal` 以保留私有 specialist；schedules/webhooks/desktop/app-connections 与 handoff/steering 关闭）。该 profile 保持 `bot-memory` 与 `local-tools`，通过 `@hyperbot/skills` 贡献 Skills，并启用 Hyperbot 原生 `spawn_agent` / `wait_agent` specialist。

#### Hyperbot 原生记忆 / Skills 与产品工具

- **产物。** 使用 Hyperbot 后端时，`download_public_file` 等原生工具返回的任务附件 ID 用 `read_artifact` 读取。ScienceDiscovery 项目产物及其版本用 `read_project_artifact` 读取。

- **记忆。** Hyperbot 后端以 Bot memory（`propose_bot_memory` / `revise_bot_memory` / `search_bot_memory`，以及自动抽取与召回）为准。propose/revise 仍需 Hyperbot owner 审批。打包版 ScienceDiscovery 会签发 human owner 凭证（`SCIENCE_AGENT_HYPERBOT_OWNER_TOKEN`）并以权限卡展示审批；无该凭证的无头/CI 更适合用 `remember:`、capture 或预置笔记验证记忆。
- **Skills。** profile 通过 `nativeSkillsPlugin` 把捆绑 Skills 贡献为 Hyperbot `skillSources`；平台 `skillCatalogPlugin` 再按需暴露 `read_skill`（目录较大时还有 `search_skills`）。超大 Skill 会拆成 `references/part-NN.md`。包内 `references/`、`assets/`、`scripts/` 资源在剩余槽位内按原包路径附加，上游每个 Skill 最多 12 个资源、每个不超过 4096 字节；超限的 Markdown 资源拆成 `references/x.part-NN.md`，首段保留原路径，后续段在文末给出下一段路径；其余超限资源不附加，脚本仍按正文给出的包路径执行。Hyperbot 主机目录会**去掉**产品侧 `read_skill` / `read_skill_resource`，避免与原生工具重名导致运行期 Duplicate scoped tool。非 Hyperbot 执行器仍使用产品 Skill 工具。左侧 **技能** 页面列出 Hyperbot 实际可加载的技能——捆绑技能根目录（`skills/`）以及用户在技能目录中创建或导入的托管技能包——并通过共享状态文件 `<dataDir>/hyperbot/skills-state.json` 控制开关；扩展在每次查询技能目录时按状态过滤，因此切换、新建、导入、编辑或删除都无需重启 Hyperbot。托管技能包从 `<dataDir>/skills` 的目录索引按 revision 动态暂存，遵守与捆绑技能相同的体积和资源限制；不满足 Hyperbot 目录规则（如缺少描述或 frontmatter 超过 2048 字节）的包会保留在目录中但不会被加载，技能页也不提供开关。单独启动的 Hyperbot 服务需在 Hyperbot 侧把 `SCIENCE_AGENT_HYPERBOT_SKILLS_STATE` 指向 API 使用的同一文件，并把 `SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT` 指向 API 的技能目录（随包启动和 `start-stack` 会自动设置）。Hyperbot 与 API 必须能访问同一份状态文件和技能目录（同机或共享挂载）；Hyperbot 部署在另一台机器且无法共享文件时，开关与新建的托管包都不会生效。
- **Specialists。** 上游 Hyperbot `#95` 私有 specialist（`spawn_agent` / `fork_agent` / `list_agents` / `wait_agent` / `send_message` / `interrupt_agent`）需要开启 `subagents`。产品 profile 使用 `personal`（不用会关掉 specialist 的 `minimal`），并继续关闭 schedules/webhooks/desktop/app-connections 与 handoff/steering。ScienceDiscovery 的研究委派仍走产品 `task`；Hyperbot 私有 run 内可使用原生 specialist。

### 2. 配置两个服务

下面用同机部署举例。Hyperbot 使用 `8701`，ScienceDiscovery API 使用 `4310`。把变量放入各自的服务环境，服务间令牌可用 `openssl rand -hex 32` 生成一份，两端填同一个值。应用令牌、服务间令牌和 Hyperbot 管理员令牌分别使用独立值。

| 变量 | 放在哪里 | 值 |
| --- | --- | --- |
| `HYPERBOT_PROFILE` | Hyperbot | SD 的 `config/hyperbot/profile.json` 绝对路径 |
| `SCIENCE_HYPERBOT_BINDING_FILE` | Hyperbot | provisioning 生成的 `binding.json` 的绝对路径 |
| `SCIENCE_HYPERBOT_MODEL_GATEWAY_URL` | Hyperbot | `http://127.0.0.1:4310/internal/hyperbot-model` |
| `SCIENCE_HYPERBOT_MODEL_ROUTE_VERSION` | Hyperbot | `1` |
| `SCIENCE_AGENT_HYPERBOT_SKILLS_STATE` | Hyperbot 与 SD | 共享技能开关状态文件绝对路径，例如 `<dataDir>/hyperbot/skills-state.json`（随包启动和 `start-stack` 会自动设置） |
| `SCIENCE_AGENT_HYPERBOT_MANAGED_SKILLS_ROOT` | Hyperbot | 托管技能包目录绝对路径，例如 `<dataDir>/skills`（随包启动和 `start-stack` 会自动设置） |
| `SCIENCE_AGENT_HYPERBOT_URL` | SD | `http://127.0.0.1:8701`。远程地址需用 HTTPS |
| `SCIENCE_AGENT_HYPERBOT_TOKEN` | SD | provisioning 生成的应用令牌 |
| `SCIENCE_AGENT_HYPERBOT_BOT_ID` | SD | `binding.json` 中的 `botId`，用于检查 Bot 已授权的原生工具 |
| `SCIENCE_AGENT_HYPERBOT_MODEL_ROUTE` | 两边 | `science-gateway` |
| `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` | 两边 | 同一个独立的服务间令牌 |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG` | 两边 | `science-tools`，启用 SD 工作区工具、Skill 读取、任务委派和 MCP |
| `SCIENCE_AGENT_HYPERBOT_TOOL_CATALOG_VERSION` | 两边 | `1` |

### 2a. 在产品内保存连接（可选）

Hyperbot 连接不完整时，应用会显示首次启动连接引导，列出缺少的配置项。可在引导中填写并保存，也可请管理员配置环境变量或 `<dataDir>/hyperbot/connection.json`。通过引导保存后写入 `<dataDir>/hyperbot/connection.json`（权限 `0600`），下一条消息即可使用，无需重启服务栈。也可通过带鉴权的 `PUT /api/hyperbot/connection` API 更新已保存的连接。`GET /api/hyperbot/connection` 返回状态但不回传令牌；带鉴权的 `GET /api/health` 在 Hyperbot 后端会带上 `hyperbotConfigured` 与 `hyperbotMissing`。

读取优先级为：非空环境变量 > 数据目录文件 > 安装目录下只读的 `<install>/config/hyperbot/connection.json` 预置文件。自行管理配置的部署仍可用环境变量覆盖。文件格式错误会作为可读的配置错误上报，不会阻止 API 启动。Windows/Linux 安装包在随包 Hyperbot 无法启动时改为打开该连接引导页，而不是让整个服务栈退出；未配置时不能发消息，但仍可进入设置和访问 API。

### 3. 启动和验证

在各自配置好的终端启动服务。源码构建及首次启动的通用要求见[部署文档](../getting-started/deployment.md)。

```bash
# Hyperbot 终端
node "$HYPERBOT_HOME/server/dist/headless.js" serve

# ScienceDiscovery 终端（在 SD 仓库根目录）
./scripts/start-stack.sh --mode local --hyperbot
```

按终端提示登录 ScienceDiscovery。在 **设置 → 模型** 中配置并选择模型，然后发起一轮对话。带 SD 登录令牌请求 `GET /api/health`，应看到 `"agentExecutor":"hyperbot"`。已启用原生联网工具时，可开启「设置 → 联网搜索」中的免费引擎，或保存 DeepSeek 搜索密钥，再发起一次联网测试。使用模型网关时，模型选择、上下文压缩和记忆提取都使用本轮的 SD 模型配置。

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

使用 Hyperbot 执行器的构建会把 Hyperbot Headless、Node.js、Python Worker 及其依赖打进包内；官方 0.4.x 的 Windows x64 安装包、macOS ARM64 DMG 与 Linux 发行包默认使用 Hyperbot；Linux 上的 `serve` 与桌面安装包一样自动拉起该运行时。Linux 需在目标架构的原生机器上打包（`--arch x86_64` 或 `--arch aarch64`），不能跨架构捆绑 Hyperbot（打包过程要执行目标 Node）。仍可用 `SD_PACKAGE_BACKEND=jiuwenswarm` 或 GitHub Actions 的 `package-backend: jiuwenswarm` 构建不含 Hyperbot 的 JiuwenSwarm 版。

检查 Linux 发行包内容：`./ScienceDiscovery-<version>-linux-aarch64 extract --to ./sd-payload`（本地 `--backend hyperbot` 构建的产物名带 `-hyperbot`，请按实际文件名替换），运行时在 `hyperbot/`，profile 在 `app/config/hyperbot/`。可选校验：`node application/scripts/verify-packaged-hyperbot.mjs ./sd-payload`。若仍要接外部 Hyperbot，设置 `SCIENCE_AGENT_HYPERBOT_URL`（及相关变量）即可跳过随包服务。

### 其他配置和测试

固定模型部署可用 OpenAI Chat Completions 端点。将上表的模型网关地址和服务间令牌替换为 Hyperbot 端的 `SCIENCE_HYPERBOT_MODEL_URL`、`SCIENCE_HYPERBOT_MODEL_KEY`，并在两边填相同的 `SCIENCE_AGENT_HYPERBOT_MODEL`。如需联网搜索，在 Hyperbot 服务端设 `HYPERBOT_WEB_SEARCH_API_KEY` 或 `DEEPSEEK_API_KEY`。

设置 `SCIENCE_E2E_HYPERBOT_HOME` 指向 headless 部署目录，使用已有 Worker 环境时再设置 `SCIENCE_E2E_HYPERBOT_PYTHON`。构建 SD 后可运行 `node --import tsx test/api/model-protocol-journey.mjs --hyperbot` 和 `node test/api/direct-execution-journey.mjs --hyperbot`。工具调用和恢复的本地测试可在 macOS 加 `--local-only`，远程 Runner 场景使用 Linux。

## JiuwenSwarm 行为与开关

以下设置只在 `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` 时生效，修改后需重启。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `replace` | 默认仅使用产品提示词及显式运行规则；`prepend` 将产品提示词放在 JiuwenSwarm 提示词之前。 |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | JiuwenSwarm 的网页、记忆、技能等可用工具与产品工具一起提供；`ours` 改用产品工具集。Swarm 直接操作宿主机的 `bash`、文件读写、`glob`、`grep`、`read_pdf` 会被拦截；命令请使用产品的 `run_shell` 等工作区工具。 |
| `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS` | `ours` | `ours` 保留产品网页工具并隐藏 JiuwenSwarm 的，产品 Web 设置、缓存和审计随之生效；`jiuwenswarm` 改回 JiuwenSwarm 自己的 `free_search`/`paid_search` 和 `fetch_webpage`。审批仍走 JiuwenSwarm 自己的引擎：联网权限由会话的连接器选择决定，不会出现逐主机审批卡。 |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | 启用规划时由 JiuwenSwarm todo 工具维护计划；`update_plan` 改用产品工具。 |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | 平台 `task` 派发独立子运行，子运行也由 JiuwenSwarm 执行，并保留产品沙箱、权限、交接和审计；`jiuwenswarm` 改用原生 `subagent_spawn`/`subagent_wait`。 |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | 默认提示词和工具模式下，把选中的技能安装给 `skill_tool`；`ours` 使用产品技能加载方式。JiuwenSwarm 加载失败时可回退到 `read_skill` 和 `read_skill_resource`。 |

使用 JiuwenSwarm 默认技能机制时，其持久化全局开关是唯一依据：运行不会改写开关，读取开关状态失败会中止启用了技能的运行。ScienceDiscovery 内置技能默认启用。任务启动时会在首轮模型请求前导入所选且已启用的内置技能包，不会延迟到实际加载技能时才导入；已有全局禁用状态仍然优先。Desktop（`SCIENCE_AGENT_SKILL_SELECTION=desktop`）自建目录技能包在首次显式启用时导入；非 Desktop 部署选中的技能和召回的 Skill Library 技能包保留首次运行导入行为。已有的全局禁用始终优先，包括 Library 技能包。这些开关不控制 `ours` 技能/工具模式或 `replace` 提示词模式。native 模式保留目录浏览和新建功能，不提供 JiuwenSwarm 开关。Hyperbot 模式列出并切换其可加载的技能（捆绑技能根目录与托管技能包），状态写入共享状态文件，切换后立即生效；托管技能包按 revision 动态暂存，不满足 Hyperbot 目录规则的包不会被加载。

使用默认 JiuwenSwarm 工具时，模型工具表里保留产品的 `web_search`/`web_fetch`，隐藏 JiuwenSwarm 的 `free_search`、`paid_search` 和 `fetch_webpage`，产品 Web 设置随之生效。设置 `SCIENCE_AGENT_JIUWENSWARM_WEB_TOOLS=jiuwenswarm` 则改回 JiuwenSwarm 自己的网页工具。没有对应替代的产品工具继续可用。Swarm 原生子代理不具备平台 `task` 的工作区、产品工具、审批、交接、溯源及任务卡片，需要这些能力时应保持默认的 `task`。

部分实现文档**仅适用于 native executor**，包括[原生 Agent 后端](../developer-docs/agent-backend.md)中的上下文压缩、重复工具调用阈值和原生延迟工具可见性；不能直接套用于 JiuwenSwarm。另见[运行时架构](../developer-docs/architecture.md)、[子代理编排](../developer-docs/subagent-orchestration.md)及[历史迁移记录](jiuwenswarm-migration-status.md)。

## 工具归属与发现决策

### JiuwenSwarm

| 能力组 | JiuwenSwarm 默认归属 | 原因及另一侧的适用条件 |
| --- | --- | --- |
| 网页 | `free_search` / `paid_search`、`fetch_webpage` | 复用 SDK 检索；native 或 `TOOLS=ours` 使用产品 `web_search` / `web_fetch`。会话未启用 Web 时，两侧均不可用。 |
| 计划 | SDK todo | 避免两套计划状态；native 或 `PLANNING=update_plan` 使用产品 `update_plan`。 |
| 委派 | 平台 `task` | 保留工作区、审批、交接和审计；显式 `SUBAGENTS=jiuwenswarm` 才选择 SDK 子代理生命周期。 |
| 工具可见性 | 产品模型网关的 `tool_search` | 执行器一次注册允许的工具，网关按运行内发现状态发送 schema；native 使用产品注册表渐进发现。 |
| SDK 宿主工具拦截名单 | `bash`, `read_file`, `write_file`, `edit_file`, `glob`, `list_files`, `grep`, `read_pdf` | 禁止 SDK 工具绕过产品工作区与沙箱；同名产品 `read_file` / `list_files` 仍走产品处理器。 |

表中简写变量均带 `SCIENCE_AGENT_JIUWENSWARM_` 前缀。工具发现不授予权限，提升后的工具继续经过原有执行注册表、范围检查、审批和审计。

### Hyperbot

Hyperbot 后端没有上表的环境变量开关；归属由 Bot 授权决定。

| 能力组 | Hyperbot 默认归属 | 原因及另一侧的适用条件 |
| --- | --- | --- |
| 网页 | Hyperbot 原生 `web_search`、`fetch_webpage`（Bot 已授权时） | 复用执行器的联网工具与网页读取。会话启用 Web 时，Bot 授权的原生工具各自替换对应的产品工具：原生 `web_search` 替换产品 `web_search`，原生 `fetch_webpage` 替换产品 `web_fetch`；没有对应授权的产品工具照常提交。 |
| 计划 | 产品 `update_plan` | 保留 run 范围内的计划快照与 `plan.updated` 事件。Hyperbot 侧没有 todo 工具，没有另一侧。 |
| 委派 | 产品 `task` | 保留工作区、审批、交接和审计。Hyperbot 私有 run 内另有原生 `spawn_agent`、`fork_agent`、`wait_agent` 等 specialist 工具；profile 保持开启，产品侧没有关闭它们的开关。 |
| 工具可见性 | Hyperbot 自己的 `tool_search` | SD 提交完整允许目录并标记延迟工具，由 Hyperbot 决定首屏可见工具；SD 的 `tool_search` 不提交。gateway 模式核对模型是否见过该工具。 |
| 主机目录去掉或改名的产品工具 | `web_search`、`web_fetch` 只在 Bot 有对应原生授权时不提交；`read_skill`、`read_skill_resource`、`tool_search` 不提交；`read_artifact` 改名为 `read_project_artifact` | 与原生工具重名会冲突（Skill 读取、网页搜索），或由原生工具接管（工具发现）；`read_artifact` 留给 Hyperbot 原生的任务附件读取。网页两个工具只在会话启用 Web 且 Bot 有对应原生授权时不提交。其余产品工具按原名提交。 |

Hyperbot 路径使用执行器自己的 `tool_search`：ScienceDiscovery 提交完整允许目录，由 Hyperbot 决定首屏可见工具，发现的工具按原名调用。gateway 模式下 ScienceDiscovery 只执行本次运行中曾提供给模型的工具；拒绝一个尚未提供的延迟工具时，会把该工具的 schema 随拒绝结果一并返回，因此这次披露即视为已提供，重试直接执行，不必再发一次 tool_search。每次披露都记成独立的 `tool.schema_disclosed` run-stream 事件，`model.input` 除 `visibleToolCount`、`deferredToolCount` 外还报告 `disclosedToolCount`，三个计数互斥地划分目录，同一个工具不会被算两次。披露记录按 agent 身份保存在会话内，同一会话的后续运行直接继承，不会为同一个工具再付一次拒绝；reviewer 与主 agent 的目录不同，两者的披露互不继承。该记录只存在于内存：进程重启后丢失，代价是多一次拒绝，不影响正确性。fixed 模式不经产品模型网关，无法核对模型输入，按信任处理。系统提示词在提交时固定，因此延迟工具的规则随该工具的 description 提供；提示词只保留常驻规则和首屏可见工具的规则。提示词按名字点到的工具必须保持常驻首屏：提示词让模型"用 task 工具"、让它在拿到 tool-output ref 时用 `read_tool_output`，却把这两个工具藏起来，只会换来一次拒绝加一次重试，代价高于省下的 schema 字节。延迟工具目录由 Hyperbot 提供。模型可用 `list:all` 浏览工具名，用 `select:<名字>` 加载指定 schema。用户已挂载的连接器与非核心内置工具遵循共享发现策略，通过 `tool_search` 按需请求；已启用但未授权的连接器以延迟占位条目提交其声明的工具，模型可发现它、得知需要授权并据此申请，调用占位条目只返回该指引，不会执行。Hyperbot 保持固定提示词紧凑：详细工具流程随延迟工具的 description 提供，固定提示词只保留安全、权限、诚实与简洁的委派/引用提示，并由 CI 棘轮锁定新会话的 `systemPromptBytes`、`toolsSchemaBytes` 和 eager 工具数，防止提示词重新膨胀。紧凑的 `task` schema 保留 specialist 与 workflow id 的可选性，完整目录由 `list_specialists` 经 `tool_search` 按需加载；`report-writer` 的紧凑提示词仍保留其点名的引用工具。

保留 SDK `progressive_tool_enabled: false`：当前由产品网关维护唯一的发现／提升状态，SDK 注册表保留固定的执行目录。`scripts/jiuwenswarm.sh` 在 setup/start 时有意重写此值，手改实例配置不会持久生效。这是集成选择，不能解释为 SDK 缺少渐进发现能力。代价是 SDK 到产品网关的请求仍包含完整的已绑定 schema；网关到模型的输入才按需筛选。未来启用 SDK 开关前，需要统一搜索映射、来源集合和提升状态，并验证权限／审计链，不能同时独立开启两套机制。

## 技能目录与描述

技能按三层披露：首轮目录提供名称和描述，选中后通过已有加载器读取完整 `SKILL.md`，引用资源按需读取，不额外引入技能搜索工具。ScienceDiscovery 和用户技能直接使用源 `description`，仅归一化空白；内置技能在自己的 `SKILL.md` 中维护简洁且包含用途、触发条件和关键限制的描述，不另存产品摘要表。修改源描述即可更新目录，无须同步另一份文本。目录不按字符数截断描述，也不因体积丢弃条目。

部分 SDK 内置技能保留人工审核摘要，因为它们的源描述不由产品控制。摘要表位于 `services/api/src/agent-run/jiuwenswarm-skill-catalog.ts` 的 `SDK_BUILTIN_SUMMARIES`；只有来源为 SDK 内置、没有 ScienceDiscovery id 且完整描述归一化后的 SHA-256 与审核值一致时才使用摘要。描述变化即回退到当前完整描述，同名导入或自定义技能不套用 SDK 摘要；没有适用摘要的新技能也保留完整描述。SDK 升级后重新审核时须同步更新指纹和摘要。

## Skill 校验与回退记录

保留 Specialist 与 Skill 两种载体：前者承载调度、连接器和运行配置，后者承载方法及资源。`enabledSkillIds` 是对技能目录的引用，运行时由该目录解析冻结版本，不另存一份专家专属技能正文。`pnpm skills:check` 校验全部内置目录和专家映射，并通过 `docs:check` 接入 L1；它直接读取源码和资源，不要求先构建 workspace 包。同一命令按 Hyperbot 原生目录预算校验每个内置包：声明的资源必须满足上游限制（否则整个技能会被上游目录静默丢弃），被服务的 Markdown 里的包内链接必须能由原生 `read_skill` 读到。已知放不下的链接以显式例外记录（当前是 `evolve-design` 的 `references/custom-script.md`：拆分后的正文占满 7 个槽位），例外一旦可被服务即报错。

新导入／编辑的技能包校验 frontmatter 名称与目录、非空且最多 1024 字符的描述、Markdown 相对资源引用与围栏闭合，以及 Markdown/JSON/YAML 的 UTF-8 和结构。外部 URL、锚点和显式 URL 模板不当作文件；代码示例中的链接不解析。已持久化旧修订保留兼容读取，下一次编辑仍须通过新校验。内置包始终执行严格检查。

默认 SDK 技能加载方式保留 `read_skill` / `read_skill_resource`，native 保留冻结包 `read_file` 与兼容读取器；没有删除任何加载通道。运行流中的 `skill.fallback` 记录 `agentId`、技能 ID、阶段和原因：`available` 表示导入失败或导入结果缺失后可回退，`used` 表示兼容读取器实际成功；后者不推断 SDK loader 必然失败。取消导入不记为回退，失败或越权读取不记为成功使用；事件不保存 SDK 原始错误正文。

## 模型输入计量

主代理和平台子代理的运行流记录 `model.input`，包含 `agentId`、`metrics.requestId`、可用时的 `responseId`、`toolsSchemaBytes`、`systemPromptBytes`、`deferredToolCount`、`selectedSkillCount` 和 `visibleToolCount`。可通过既有运行事件读取／导出路径获取，持久化后可重放；与 #1808 共用该记录，不另建计量存储或对外接口。

字节数在模型客户端调用前按最终可见 `tools[]` 的紧凑 JSON 和系统提示 UTF-8 计量，不是字符数、provider token 数或特定协议的完整 HTTP 请求体积。deferred 数只统计本次允许且尚未暴露的工具，技能包数按当前运行允许目录计数。Swarm 网关流重试逐次产生独立 requestId；native 在模型客户端 invoke 边界计量，客户端内部的传输重试不另计。Hyperbot 路径在 gateway 模式下按每次网关请求计量，延迟集合取自注册表；fixed 模式不经网关，不记录输入计量。SDK 压缩和会话命名等辅助调用不计入任务输入。provider usage 沿用独立的用量记录；此实现未设置硬预算。
