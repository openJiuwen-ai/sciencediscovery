# 内置工具清单（模型可见）

本文列出 Agent 循环中模型可见的全部工具。工具由 `packages/workspace` 的 `createWorkspaceTools` 构建，并由 `packages/tools` 注册和调度：**实现全部在 Node 控制面**，模型请求里只带名称、描述与 JSON Schema（见 [agent-backend.md](../developer-docs/agent-backend.md)）。除标注「恒有」外，工具是否出现取决于会话配置；最终列表还会经 `toolPolicy` 过滤（子 Agent 可被限制为白名单子集）。

下表描述**产品自有工具**及 native executor 的可见名称。Hyperbot 后端提交同一张表，但去掉或改名其中几项，并叠加 Hyperbot 原生工具，清单见 [Agent 后端](agent-backends.md#使用-hyperbot-后端)。JiuwenSwarm 后端的替换关系与开关同样见 [Agent 后端](agent-backends.md)。

## 基础工具（恒有）

| 工具 | 参数 | 行为与边界 |
|---|---|---|
| `list_files` | 无 | 递归列出会话工作区文件（路径/大小/修改时间），根目录和浅层文件优先，跳过符号链接，最多 500 个 |
| `read_file` | `path`，可选 `offset`、`limit` | 分页读工作区文本：单次最多 2000 行或 40 KiB，用 `offset` 续读；路径经工作区逃逸校验。二进制文件只返回媒体类型与大小，正文与 base64 都不进入模型输入 |
| `get_file_provenance` | `path` | 返回后端已记录的文件身份、当前来源、修订历史、执行上下文、上游来源链和关联产物版本；`origin: unknown` 表示来源不可证实，Agent 不得自行推断 |
| `list_artifacts` | 无 | 列出当前 Project 中跨 Session 的用户可见产物，包含来源、创建 Session 快照和最新版本元数据 |
| `read_artifact` | `artifact_id` 或 `name`，可选 `version`、`offset`、`limit` | 按 Project 产物身份分页读取指定版本：文本返回 UTF-8，单页最多 2000 行或 40 KiB，并给出行范围与下一 `offset`；二进制版本只返回 `binary: true` 与媒体类型、大小，不返回正文或 base64。Hyperbot 下改名为 `read_project_artifact`，原名留给 Hyperbot 原生的任务附件读取 |
| `declare_artifact` | `path` 或 `paths`（1–50 项），可选 `name`、`description`、`new_artifact`；修订需同时给 `artifact_id` 与 `base_version_id` | 将当前 Agent 可写工作区内的文件显式声明为 Project 产物。仅凭 path 且同名产物由另一个 Session 创建时返回 `ARTIFACT_SESSION_CONFLICT`，并给出解析到的 `artifact_id` 与当前版本：同时带上二者重试即有意续写该链（CAS 生效），或传 `new_artifact: true` 声明为独立产物。若新产物名与已有产物仅大小写或 Unicode 拼写不同，返回 `ARTIFACT_NAME_COLLISION`：在大小写不敏感的桌面文件系统上二者是同一个文件；消息会给出已有产物及其拼写。请改用已有拼写，或带 `artifact_id` + `base_version_id` 续写已有链；`new_artifact: true` 不能绕过该规则。单 `path` 保留原返回，`name` 默认等于规范化后的工作区相对 `path`，可显式覆盖为其它安全逻辑路径；`paths` 优先且逐项返回 `ok/error`，成功项不回滚，每项使用自身完整相对 path 并忽略顶层 `name/description`；name 中的 `/` 在产物侧边栏显示为虚拟目录，不创建或移动物理文件；预览 kind 由服务端内部推断，最终报告也必须声明 |
| `run_shell` | `command` 或 `scriptPath` 二选一，可选 `arguments`、`runner_id`、`environment_id`、`wait_ms`、`background` | Agent × Runner Workspace 中的新沙箱进程；按环境 ID 使用最新版，无跨调用 cd/export/解释器内存；`scriptPath` 仅接受 Bash 脚本并以 `/usr/bin/bash` 执行，Python/R 脚本须通过 `command` 指定显式解释器（例如 `command="python analysis.py"` 或 `command="Rscript analysis.R"`）；等待到期不停止进程，停止 run 会取消其非终态执行 |
| `execution_status` / `execution_logs` / `execution_cancel` | Execution ID；状态支持列举/等待，日志支持 cursor | 独立管理通道，不另起 Shell、不取 Workspace 写锁 |
| `workspace_transfer` | workspaces/start/list/status/cancel；显式 Workspace ID 与文件映射 | 复制已提交快照，记录逐文件结果与部分成功，不自动声明 Artifact |
| `timer_create` / `timer_list` / `timer_cancel` | `after_ms` 与 `at` 二选一，message，可选 execution_id；取消用 timer_id | 所属 Agent 的一次性提醒；Stop/Archive 禁止自动唤醒并取消待触发提醒 |
| `schedule_create` / `schedule_list` / `schedule_view` / `schedule_edit` | 创建：`title`（≤120）、`prompt`、`target`（`this_session` / `new_once` / `new`），以及 `rrule`（DTSTART + RRULE）、`cron`（5 段，显式 IANA 时区）、`every_seconds`、`after_seconds` 四选一。列表：可选 `active`、`limit`、`offset`。查看：`id`。编辑：`id`、`action`（`update` / `pause` / `resume` / `delete`），可选 `title`、`prompt`、`rrule`、`cron`、`every_seconds`、`after_seconds`、`timezone`、`target`、`active`、`expectedUpdatedAt` | Host 定时任务；最小间隔 60 秒，每个 Agent 最多 10 个活跃任务，投递历史保留 50 条。创建、更新和恢复需要用户明确授权；所属 Agent 暂停或删除运行中的任务不需要新的授权卡片。每次到点按 target 把 prompt 作为正常模型回合入队。重启后错过的发生时间最多补投一次，随后计算下一次未来时间；目标会话不可用或已归档时记录失败并暂停任务 |
| `read_tool_output` | `ref`；可选且互斥的行范围（`offset`、`limit`）、字符范围（`charOffset`、`charLimit`）或文本搜索（`query`、`contextChars`、`maxMatches`、`caseSensitive`） | 从已存工具结果中恢复一个明确缺失的事实；重复或累计读取过多会提示收敛，但不会阻止合理读取 |

所有工具结果在进入模型输入前经过同一个边界：普通的非自限界结果超过 8 KiB 时原样落盘并在消息元数据中附结构化 ref，保证后续压缩可恢复；超过 2000 行或 50 KiB 时，首次展示即改为 head/tail 预览 + ref。完整正文按 Session 保存在 `<dataDir>/tool-outputs/<sessionId>/`。`read_tool_output` 应优先用 `query` 做普通文本搜索，常规文本使用行范围，只有单行过宽时才使用字符范围；三种模式的返回都限制在约 40 KiB。工具在单次 AgentRun 内按 ref 统计读取，重复范围/查询或累计约 64/96 KiB 时会提醒模型只为明确缺失信息继续读取，但不会阻断合理操作。阈值可通过 `.env.example` 中的 `SCIENCE_AGENT_TOOL_OUTPUT_*` 环境变量调整。

`run_shell` 首次执行会触发 `code` 类权限卡片（见[运行时行为参考](runtime-behavior.md#权限与评审器)）。执行产生的文件仍保留 diff 与 derivation 审计，但不会仅因出现在工作区就进入产物目录；Agent 必须调用 `declare_artifact`，用户上传与 MCP 下载由控制面在入口处注册；远程文件必须先显式复制到本地 Workspace，再声明 Artifact，复制本身不自动声明。

`run_shell.recovery_metadata_path` 可选采集适配器提供的失败恢复证据；
`execution_status` 返回持久化的能力、完成/失败工作及固定检查点引用。
显式 `recovery_context` 仅在当前前提条件与正常权限通过后建立关联的新尝试；
读取元数据不会启动任务。

## 产品 Web 工具（native 默认可见；Hyperbot 目录在 Bot 授权原生 `web_search` / `fetch_webpage` 时不提交对应的产品工具）

| 工具 | 参数 | 行为与边界 |
|---|---|---|
| `web_search` | `query`（1-2000 字符） | 自动聚合搜索：先试已配置 key 的付费 Provider，再试开启的免费引擎，取第一个出结果的；返回片段与 URL，不代表已读全文 |
| `web_fetch` | `url`（完整 http(s) URL） | 抽取指定公开网页；拒绝凭证 URL、内网/环回地址；不做跨 Provider 降级 |

选择这两个产品工具时，由 Node 发起权限检查、写 CAS 快照和 `WebInvocation` 审计，并在进程内调用厂商。详见 [web-tools.md](web-tools.md)。

## 编排工具

| 工具 | 出现条件 | 参数要点 |
|---|---|---|
| `update_plan` | native 或 Hyperbot Agent run，或设置 `SCIENCE_AGENT_JIUWENSWARM_PLANNING=update_plan` 的 JiuwenSwarm run | 完整替换的 `plan` 快照（0–20 项，每项包含 `step` 与状态），以及可选 `explanation`；空列表表示清空计划 |
| `list_specialists` | Hyperbot 紧凑 `task`（延迟工具，白名单放行 `task` 时一同保留） | 无参数；通过 `tool_search` 按需返回已启用专家 ID、名称、描述、技能、连接器、工具上限与 workflow 配置 |
| `task` | 主运行注入（子 Agent 内不可再派生） | `description`（≤80 字符）、`prompt`（≤20000）、可选 `brief`（Brief v1 契约，见 [subagent-orchestration.md](../developer-docs/subagent-orchestration.md#41-subagent-brief-v1-契约)）、`inputPaths`（≤50）、`max_turns`（≤300）、`timeout_seconds`（≤3600）、`specialistId`、`tools`（白名单，≤32）；同轮多次调用可并行 |
| `query_graph` | 在 **设置 → 科学记忆** 中启用科学记忆 | `query`：跨会话记忆图的大小写不敏感子串搜索，返回 `{hits, total, truncated}` |

`update_plan` 是 run 范围内的轻量进度快照，不是审批门禁，也不是治理实体。每次调用都会完整替换计划，因此新增、删除、重排和状态更新共用一个接口。同一 LLM step 声明多个 `update_plan` 时，只提交模型声明顺序中的最后一次；此前调用以 superseded 成功结束。成功提交的 `plan.updated` 写入 run event stream，并折叠后注入下一次模型调用；主 Agent 与各子 Agent 分别维护自己的快照。

面向模型的契约要求 Agent 在实质性工具调用前检查计划，在语义步骤开始、完成、阻塞或调整时更新，而不是每次工具调用后机械更新；不得事后批量补记完成项；证据改变路径时应修订计划；最终回答前应完成或明确调整未完成项。这些是行为提示，不是执行门禁。开启 context trace 后，`planProgress` 会记录最近一次更新之后、当前可见历史中经过的模型步骤数和已完成的非 Plan 工具结果数，但不会强制模型继续运行。

计划更新是否及时，最终取决于所选模型的指令遵从能力。即使上述提示存在于每次请求中，模型仍可能偶发延迟更新，或在后续快照中一次性补记多个已完成步骤。Harness 有意将其视为可观测的模型行为，而不是运行时一致性错误：框架负责校验快照结构、持久化模型的最新声明并提供进度观测，但不会按固定 LLM 轮数或工具调用数强制更新，不会从工具输出猜测某个语义步骤已经完成，也不会因为仍有未完成项而拦截最终回答。这类限制会增加控制调用、误判领域相关的步骤边界，并可能打断原本有效的任务执行；如确有需要，应先根据真实轨迹评估具体模型的遵从表现，再增加范围明确的策略。

## 科学环境工具

出现条件：科学环境已启用且完成 setup（`executeScientific` + 环境列表注入）。

| 工具 | 参数 | 说明 |
|---|---|---|
| Python / R | 统一经 `run_shell` | 原地更新环境、Revision 仅追溯；详见 [执行与 Workspace 生命周期](../core/execution-workspaces.md) |
| `environment_list` | 可选 `runner_id` | 列出该 Runner 共享的只读 base 与命名环境；Revision 仅追溯，执行选择 Environment ID 的最新版 |
| `environment_create` | `name`、`language: python\|r`，可选 `baseEnvironmentId` | 从对应只读 base（或指定 base）克隆命名环境；首次显式创建 R 环境时按需准备 R base |
| `environment_delete` | `environmentId` | 删除命名环境；base 拒绝删除 |
| `environment_install` | `environmentId`、`packages[]`，可选 `manager` / `channels[]` / `indexUrl` | `manager` 默认 `conda`；Python 环境可选 `pip` 安装一个或多个 PyPI 规格或当前 Session workspace 相对 `.whl`。仅 `manager=pip` 可传独立 HTTPS `indexUrl`，效果等价于单次 `pip --index-url` 并覆盖全局 pip 源。包规格不接受远程 URL；本地 wheel 按 SHA-256 持久保存并写入 revision snapshot。conda 渠道仍须在白名单或内置镜像预设内 |
| `environment_uninstall` | `environmentId`、`packages[]` | 使用 conda package spec 卸载；成功产生新 revision |

四个 mutation 工具使用独立的 `code / scientific-environments` 权限资源；base 始终只读。Agent 系统提示明确要求通过这些工具治理托管前缀，不把 `run_shell` 中直调 conda/mamba/micromamba/pip 作为支持路径。在 **设置 → 运行环境** 的 **全局安装源** 中，pip 源可选 `Official upstream`、`Tsinghua TUNA`、`USTC` 或 `Huawei Cloud`，其中 `Huawei Cloud` 使用 `https://mirrors.huaweicloud.com/repository/pypi/simple`；conda 源可选前三项，不提供 Huawei Cloud 预设。该页只显示来源名称，不附加地区描述。源优先级为“单次显式源 > 全局选择 > 官方上游”。该页没有 Session workspace 上下文，因此 pip 只能使用 PyPI 名称规格，不能提交本地 wheel 路径。`indexUrl` 仅在 `manager=pip` 时有效，必须是符合实现校验的 HTTPS 且不得含凭据、query 或 fragment（长度 ≤2048、无空白/控制字符，首尾空白会被裁剪）。离线缓存模式仍校验该字段，但安装命令会静默忽略网络 index，改用 `--no-index --find-links`。pip 自定义源应通过结构化的 `indexUrl` 表达，不要用 `run_shell` 直调 pip 拼参数。等价于 `pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu` 的受控调用示例：

```json
{
  "environmentId": "<named-python-env-id>",
  "manager": "pip",
  "packages": ["torch", "torchvision"],
  "indexUrl": "https://download.pytorch.org/whl/cpu"
}
```

## 科研 MCP 工具（动态）

出现条件：会话启用了对应 MCP 来源。命名 `mcp__<source>__<tool>`（如 `mcp__pubmed__search`），描述与输入 schema 来自来源 manifest，按需发现（`deferred: true`，模型初始只见工具名，schema 经 `tool_search` 晋升后暴露），返回内容视为不可信外部数据。注入链路、逐层过滤与模型可见性见 [science-connectors.md](../developer-docs/science-connectors.md) 第 3 节。

配套的文件工具：

| 工具 | 出现条件 | 参数与边界 |
|---|---|---|
| `artifact_download` | 任一 MCP 来源启用 | `mcpInvocationId` + `candidateId`（来自此前 MCP 调用返回的 `ArtifactCandidate`），可选 `destinationPath`；等待权限与下载终态，**不**解析 PDF |
| `paper_extract_pdf` | 论文抽取接线 | `artifactJobId`（必须是已完成的下载任务）或 `path`（工作区里已有的 PDF，例如用户上传的文件），二选一；触发有界 PDF 抽取（见 [../developer-docs/paper-worker.md](../developer-docs/paper-worker.md)） |

下载与抽取必须分属不同模型回合——同回合工具并行执行，没有 `dependsOn` 机制。

## 其他条件工具

| 工具 | 出现条件 | 参数要点 |
|---|---|---|
| `run_npu_job` | Runner 启用 `SCIENCE_AGENT_NPU_BROKER=1` 且加载到 NPU workload 白名单 | `operation=list_workloads\|submit\|status\|logs\|result\|cancel`；`workload_id` 来自白名单，`config_path` 为 Workspace 相对路径；`environment_id` 选择环境最新版，省略时使用 Session 所选环境；内置 workload 为 `npu.smoke_test` 与 `antibody.protenix.v1` |
| `create_evolve_run` | 部署注册了演进能力 | 提交搜索方案 —— 起点、打分模式、分片划分、预算与算法（`puct` 或 `openevolve`）。服务端负责校验、跑判别力探针并掌握预算；Agent 只负责提交。启动前会弹出审批卡片，搜索随后运行数分钟到数小时，并有自己的实时面板 |
| `get_evolve_budget` | 部署注册了演进能力 | 读取当前 Session 模型上一次搜索实际会拿到的预算 —— run 将记录的 thinking 设置、每种算法的单次调用上限、以及整次 run 的 token 与时长上限。应在向用户请求花钱的 checkpoint 之前读取，使用户批准的是上限与总量，而不是被请求的设置 |
| `get_evolve_run` | 部署注册了演进能力 | 读取某次搜索的状态与结果。不是等待机制 —— 面板会自行流式显示进度，轮询它只会花掉搜索需要的预算 |
| `stop_evolve_run` | 部署注册了演进能力且能停止 run | `runId`（必填，`create_evolve_run` 返回的 id）。用户的评分公式或评估器改变时，先停掉正在跑的搜索再提新的：同时跑两个搜索会平分预算、各按不同公式打分，用户也无法判断哪个结果算数。停止一个已结束的搜索不会报错，只回它的终态 |
| `read_skill` | 本次运行至少选择一个技能（Hyperbot 目录不提交，改用原生 `read_skill`） | `skillId`（枚举限定为本次运行选中的技能）；按需读取冻结 revision 的完整 `SKILL.md` instructions，并列出可选 supporting resources |
| `read_skill_resource` | 选中的技能中至少一个带文本资源（Hyperbot 目录不提交，改用原生 `read_skill` 的资源路径） | `skillId`（枚举限定为本次运行选中的技能）+ `path`；读取 `read_skill` 后按需加载 supporting resource，返回有界 UTF-8 内容，**从不**执行或安装 |
| `create_skill` | 主 Agent 本次运行选中且已通过 `read_skill` 加载 `skill-creator` | 从用户明确描述生成持久化但未激活的 Skill 草稿；同名待审 Skill 的再次修改会更新同一个审核项，并与上一次 Agent 提案做 Diff。草稿的审核、确认与发布目前只通过 API 提供（`/api/skill-review-drafts`、`/api/skill-libraries`），桌面端 **技能** 页面没有草稿审核或发布入口 |
| `propose_skill_library_update` | 本次运行有可写的 Skill Library（内置库只读） | 根据 `libraryId`、可选 `baseVersionId`、1–16 个操作和理由创建待处理的自进化提案；执行 dry-run 提交并返回 diff、诊断与冲突，不移动库的 head |
| `publish_skill_library_update` | 本次运行有可写的 Skill Library，且用户已授权 | 在 `host` 权限提示下（资源 `skill-library-proposals:<ids>`，审批卡片 `skill-publish`）发布同一库的 1–50 个提案。所有仍待处理的提案会合并为一个新的不可变库版本；已发布的 id 视为已满足并返回其既有 `publishedVersionId`，因此重试丢失的响应是安全的，全部为已发布提案的批次不会创建新版本。已拒绝或不存在的 id 会报错，并点明 id 与状态 |

技能加载流程见 [skill-progressive-disclosure.md](../developer-docs/skill-progressive-disclosure.md)。本次运行已选技能的**完整冻结包**在沙箱启动前就已放入只读的 `$SCIENCEDISCOVERY_SKILLS_DIR/<skillId>`，Prompt 逐个给出包路径和包 hash。引用时用该变量而不是它展开后的值——`/skills` 只在 bubblewrap 下成立。`read_file` 与 `list_files` 可直接分页读取包内文件，并接受 `$SCIENCEDISCOVERY_SKILLS_DIR/...`、`${SCIENCEDISCOVERY_SKILLS_DIR}/...` 和裸 bind 路径三种写法；`run_shell` 的 `scriptPath` 也可以直接指向包内 Bash 脚本并用 `arguments` 传显式 argv，无需先复制到工作区（非 Bash 脚本会在派发前被拒绝，须通过 `command` 指定显式解释器执行）。`$SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR` 是为后续自演进预留的可写目录，默认为空。放入技能包**不等于**自动执行或安装其中的 `scripts/`；执行必须由 Agent 显式发起。`read_skill` / `read_skill_resource` 作为兼容通道保留。Hyperbot 后端不提交这两个工具，并在提示词中要求模型只用原生 `read_skill` / `search_skills`、不要用 `read_file` 直读包。

`run_npu_job` 是独立、显式启用的 Host NPU Broker，不是通用宿主 Shell。Broker 只启动白名单固定入口并校验 Session 归属。Agent 传 `environment_id`，API 将其最新版转换为 Broker 内部审计字段；旧 Revision ID 不能作为环境选择项。通过 `environment_list` 和受控环境工具准备依赖后传入环境 ID。NPU 硬件可用性和特定 workload 验证与常规沙箱 Shell 分开管理。

## 一致性说明

- 工具描述文本以 `packages/workspace/src/workspace.ts` 中的 `description` 字段为准，本文为摘要。
- 会话禁用某来源/能力时，相应工具不进入 `tools[]`，模型完全看不到——这是「不可见即不可调」的治理边界，而非运行时拒绝。
- 权限拒绝、配额超限等失败以结构化工具错误（`{ok: false, error: {code, message, retryable}}`）返回给模型，模型可解释或换路径。

## 相关文档

- [agent-backend.md](../developer-docs/agent-backend.md) — 工具规格如何下发到 gateway、回调如何执行
- [control-plane.md](../developer-docs/control-plane.md) — 权限系统与工具回调注册
- [sandbox-execution.md](../developer-docs/sandbox-execution.md) — `run_shell`（含 Python/R 命令）背后的沙箱
- [Ascend NPU 宿主 Broker](../developer-docs/ascend-npu-runner.md) — Ascend NPU Broker 的设计背景与文档入口
