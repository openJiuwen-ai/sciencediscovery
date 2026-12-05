# Agent 后端

ScienceDiscovery 的本地源码、Docker 和发行包启动器**默认使用 JiuwenSwarm**。需要旧版 Node 原生循环时，使用 `--no-jiuwenswarm`（或 `SCIENCE_AGENT_EXECUTOR=native`）。源码模式第一次启动前先运行 `scripts/jiuwenswarm.sh setup`；Docker 镜像和发行包自带运行环境。若绕过启动器直接启动 API，未设置 `SCIENCE_AGENT_EXECUTOR` 时仍会选择 native。

| 启动方式 | Agent executor | 对外 `:4310` | API |
| --- | --- | --- | --- |
| `./scripts/start-stack.sh --mode local` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode docker` | JiuwenSwarm | adapter | `:4410` |
| `./scripts/start-stack.sh --mode local --no-jiuwenswarm` | native | API | `:4310` |

adapter 把运行请求转给 JiuwenSwarm，其余 HTTP 路由代理到 API。Project、Session、权限、工作区工具、Runner 执行、Artifact、溯源和运行事件仍由 API 管理。JiuwenSwarm 保存自己的模型对话与上下文；在 API 可见历史里编辑或回退消息，不会重写它的对话。模型调用经 adapter 和 API 模型网关转发。JiuwenSwarm 模式下可用带访问令牌的 `GET /agent/info` 检查对外入口。

## JiuwenSwarm 行为与开关

以下设置只在 `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` 时生效，修改后需重启。

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `SCIENCE_AGENT_JIUWENSWARM_PROMPT` | `replace` | 默认仅使用产品提示词及显式运行规则；`prepend` 将产品提示词放在 JiuwenSwarm 提示词之前。 |
| `SCIENCE_AGENT_JIUWENSWARM_TOOLS` | `jiuwenswarm` | JiuwenSwarm 的网页、记忆、技能等可用工具与产品工具一起提供；`ours` 改用产品工具集。Swarm 直接操作宿主机的 `bash`、文件读写、`glob`、`grep`、`read_pdf` 会被拦截；命令请使用产品的 `run_shell` 等工作区工具。 |
| `SCIENCE_AGENT_JIUWENSWARM_PLANNING` | `todo` | 启用规划时由 JiuwenSwarm todo 工具维护计划；`update_plan` 改用产品工具。 |
| `SCIENCE_AGENT_JIUWENSWARM_SUBAGENTS` | `task` | 平台 `task` 派发独立子运行，子运行也由 JiuwenSwarm 执行，并保留产品沙箱、权限、交接和审计；`jiuwenswarm` 改用原生 `subagent_spawn`/`subagent_wait`。 |
| `SCIENCE_AGENT_JIUWENSWARM_SKILLS` | `jiuwenswarm` | 默认提示词和工具模式下，把选中的技能安装给 `skill_tool`；`ours` 使用产品技能加载方式。JiuwenSwarm 加载失败时可回退到 `read_skill` 和 `read_skill_resource`。 |

使用默认 JiuwenSwarm 技能机制时，其持久化全局开关是唯一依据：运行不会改写开关，读取开关状态失败会中止启用了技能的运行。ScienceDiscovery 内置技能默认启用。任务启动时会在首轮模型请求前导入所选且已启用的内置技能包，不会延迟到实际加载技能时才导入；已有全局禁用状态仍然优先。Desktop（`SCIENCE_AGENT_SKILL_SELECTION=desktop`）自建目录技能包在首次显式启用时导入；非 Desktop 部署选中的技能和召回的 Skill Library 技能包保留首次运行导入行为。已有的全局禁用始终优先，包括 Library 技能包。这些开关不控制 `ours` 技能/工具模式或 `replace` 提示词模式。native 模式保留目录浏览和新建功能，不提供 JiuwenSwarm 开关。

使用默认 JiuwenSwarm 工具时，模型工具表里的产品 `web_search`/`web_fetch` 换成 JiuwenSwarm 的 `free_search` 或 `paid_search`、`fetch_webpage`；没有对应替代的产品工具继续可用。Swarm 原生子代理不具备平台 `task` 的工作区、产品工具、审批、交接、溯源及任务卡片，需要这些能力时应保持默认的 `task`。

部分实现文档**仅适用于 native executor**，包括[原生 Agent 后端](../developer-docs/agent-backend.md)中的上下文压缩、重复工具调用阈值和原生延迟工具可见性；不能直接套用于 JiuwenSwarm。另见[运行时架构](../developer-docs/architecture.md)、[子代理编排](../developer-docs/subagent-orchestration.md)及[历史迁移记录](jiuwenswarm-migration-status.md)。

## 工具归属与发现决策

| 能力组 | JiuwenSwarm 默认归属 | 原因及另一侧的适用条件 |
| --- | --- | --- |
| 网页 | `free_search` / `paid_search`、`fetch_webpage` | 复用 SDK 检索；native 或 `TOOLS=ours` 使用产品 `web_search` / `web_fetch`。会话未启用 Web 时，两侧均不可用。 |
| 计划 | SDK todo | 避免两套计划状态；native 或 `PLANNING=update_plan` 使用产品 `update_plan`。 |
| 委派 | 平台 `task` | 保留工作区、审批、交接和审计；显式 `SUBAGENTS=jiuwenswarm` 才选择 SDK 子代理生命周期。 |
| 工具可见性 | 产品模型网关的 `tool_search` | 执行器一次注册允许的工具，网关按运行内发现状态发送 schema；native 使用产品注册表渐进发现。 |
| SDK 宿主工具拦截名单 | `bash`, `read_file`, `write_file`, `edit_file`, `glob`, `list_files`, `grep`, `read_pdf` | 禁止 SDK 工具绕过产品工作区与沙箱；同名产品 `read_file` / `list_files` 仍走产品处理器。 |

表中简写变量均带 `SCIENCE_AGENT_JIUWENSWARM_` 前缀。工具发现不授予权限，提升后的工具继续经过原有执行注册表、范围检查、审批和审计。

保留 SDK `progressive_tool_enabled: false`：当前由产品网关维护唯一的发现／提升状态，SDK 注册表保留固定的执行目录。`scripts/jiuwenswarm.sh` 在 setup/start 时有意重写此值，手改实例配置不会持久生效。这是集成选择，不能解释为 SDK 缺少渐进发现能力。代价是 SDK 到产品网关的请求仍包含完整的已绑定 schema；网关到模型的输入才按需筛选。未来启用 SDK 开关前，需要统一搜索映射、来源集合和提升状态，并验证权限／审计链，不能同时独立开启两套机制。

## 技能目录与描述

技能按三层披露：首轮目录提供名称和描述，选中后通过已有加载器读取完整 `SKILL.md`，引用资源按需读取，不额外引入技能搜索工具。ScienceDiscovery 和用户技能直接使用源 `description`，仅归一化空白；内置技能在自己的 `SKILL.md` 中维护简洁且包含用途、触发条件和关键限制的描述，不另存产品摘要表。修改源描述即可更新目录，无须同步另一份文本。目录不按字符数截断描述，也不因体积丢弃条目。

部分 SDK 内置技能保留人工审核摘要，因为它们的源描述不由产品控制。摘要表位于 `services/api/src/agent-run/jiuwenswarm-skill-catalog.ts` 的 `SDK_BUILTIN_SUMMARIES`；只有来源为 SDK 内置、没有 ScienceDiscovery id 且完整描述归一化后的 SHA-256 与审核值一致时才使用摘要。描述变化即回退到当前完整描述，同名导入或自定义技能不套用 SDK 摘要；没有适用摘要的新技能也保留完整描述。SDK 升级后重新审核时须同步更新指纹和摘要。

## Skill 校验与回退记录

保留 Specialist 与 Skill 两种载体：前者承载调度、连接器和运行配置，后者承载方法及资源。`enabledSkillIds` 是对技能目录的引用，运行时由该目录解析冻结版本，不另存一份专家专属技能正文。`pnpm skills:check` 校验全部内置目录和专家映射，并通过 `docs:check` 接入 L1；它直接读取源码和资源，不要求先构建 workspace 包。

新导入／编辑的技能包校验 frontmatter 名称与目录、非空且最多 1024 字符的描述、Markdown 相对资源引用与围栏闭合，以及 Markdown/JSON/YAML 的 UTF-8 和结构。外部 URL、锚点和显式 URL 模板不当作文件；代码示例中的链接不解析。已持久化旧修订保留兼容读取，下一次编辑仍须通过新校验。内置包始终执行严格检查。

默认 SDK 技能加载方式保留 `read_skill` / `read_skill_resource`，native 保留冻结包 `read_file` 与兼容读取器；没有删除任何加载通道。运行流中的 `skill.fallback` 记录 `agentId`、技能 ID、阶段和原因：`available` 表示导入失败或导入结果缺失后可回退，`used` 表示兼容读取器实际成功；后者不推断 SDK loader 必然失败。取消导入不记为回退，失败或越权读取不记为成功使用；事件不保存 SDK 原始错误正文。

## 模型输入计量

主代理和平台子代理的运行流记录 `model.input`，包含 `agentId`、`metrics.requestId`、可用时的 `responseId`、`toolsSchemaBytes`、`systemPromptBytes`、`deferredToolCount`、`selectedSkillCount` 和 `visibleToolCount`。可通过既有运行事件读取／导出路径获取，持久化后可重放；与 #1808 共用该记录，不另建计量存储或对外接口。

字节数在模型客户端调用前按最终可见 `tools[]` 的紧凑 JSON 和系统提示 UTF-8 计量，不是字符数、provider token 数或特定协议的完整 HTTP 请求体积。deferred 数只统计本次允许且尚未暴露的工具，技能包数按当前运行允许目录计数。Swarm 网关流重试逐次产生独立 requestId；native 在模型客户端 invoke 边界计量，客户端内部的传输重试不另计。SDK 压缩和会话命名等辅助调用不计入任务输入。provider usage 沿用独立的用量记录；此实现未设置硬预算。
