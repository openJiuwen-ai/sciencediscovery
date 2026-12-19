# 运行时行为参考

根目录 [README_zh.md](../../../README_zh.md) 覆盖基础使用流程。本文集中说明模型、设置继承、技能、权限与评审、超时、会话生命周期和执行限制的当前行为。

## 模型

每个配置包含显示名、base URL（如 `https://api.openai.com/v1`）、模型 ID、可选 **Vision capable** 标志，以及外部模型 API Key。

- **任务模型** — 用于聊天与 agent 运行
- **证据评审模型** — 可选的独立语义评审模型
- 提供方 API Key 静态加密存储（数据目录中的 `model-secrets.key`，AES-256-GCM，仅属主可读）。API **从不**返回原始密钥（只返回是否已存储）。
- 数据目录须与密钥文件一并保护与备份。这不是 OS 钥匙串。

## 运行时设置与继承

运行时设置包括任务模型、证据评审模型、启用的连接器、语义评审开关，以及技能选择（模式与可选白名单）。除技能选择外，各字段按以下顺序**独立**解析：

1. **系统配置 → Global defaults** 中的全局默认
2. Project 旁齿轮动作中的 Project 覆盖
3. Session 标题栏 **Settings** 中的 Session 覆盖

全局设置直接定义系统默认。在 Project / Session 编辑器中，字段保持 **Inherit** 时会跟随上一级可用值（含父级之后的变更）。作用域编辑器会显示生效值及其来源（global / Project / Session）。连接器列表是**整表替换**而非合并：显式覆盖为空列表会禁用全部继承项。这张列表包含三类条目，输入区的连接器选择和各级设置编辑器都按同样的分组显示：**数据源**（内置文献与数据库连接器）、**Web 访问**（`web`）和**自定义 MCP**（每个已保存的服务器一项，id 为 `custom-…`，显示服务器名称）。Web 访问是内置默认：新数据目录只启用 `web`，全局设置清空回默认后也一样；任何一层保存的列表（包括空列表）都会替换这个默认。取消勾选 `web` 后，Agent 既拿不到产品 `web_search`、`web_fetch`，也拿不到 JiuwenSwarm 执行器自带的搜索与抓取工具，因此不会出现 Web 权限卡；Hyperbot 原生网页工具由 Bot 授权决定，不受这个开关影响；勾选后用哪些搜索引擎和密钥，仍由 Web 设置页决定。自定义 MCP 服务器的工具只有在 Session 列表包含它**并且**系统设置里“启用此 MCP 服务器”已打开时才会提供给 Agent，只满足其中一项不够。技能选择从 Project 层起独立解析：默认模式为 **all**，即所有已安装技能对运行与 `/` 均可用，Global 不携带技能设置；Project 可切换为 **selected** 并以白名单收窄，Session 可继承或覆盖 Project 的模式与白名单。在 selected 模式下，`/` 只提示生效集合内的技能，运行会拒绝白名单外的技能附件。

新 Session 默认继承。创建 Session 时仍要求解析后的任务模型存在且已保存提供方 token。运行开始时会快照设置；修改父级只影响之后的运行，不会改写进行中或历史运行已记录的配置。

### 按角色的思考力度

会话的思考设置（在输入框中选择，或用 `run --thinking` / `--effort` 设置）作用于主 Agent。Reviewer 可以改用自己的力度。它默认是继承，也就是保持这个设置出现之前的行为：使用模型配置自身的思考设置。

- **Reviewer**：运行时设置 `reviewThinkingEffort`，与任务模型一样按 Global、Project、Session 依次解析（`PUT /api/settings`、`PUT /api/projects/:projectId/settings`、`PATCH /api/sessions/:sessionId`）。它作用于 Deep（语义）评审，该评审使用 Session 的任务模型。

Idea Tree 的各阶段没有单独的力度设置：`ideate`、`design`、每个评估者、`aggregate` 与 `propagate` 都跟随研究模型自身的思考档位。旧版本存下的表在加载设置时被丢弃，客户端仍然发送它也不会生效。

角色力度会以该档位开启思考，并像已保存的会话力度一样收窄到模型接受的最接近档位；没有力度控制字段的模型会忽略它。Desktop 客户端暂时没有这个设置的控件。

## 技能管理

打开 **系统配置 → Skills** 可查看内置的 `life-science-evidence-brief`、`structure-pocket-inspection` 或管理本地技能。可移植包遵循 Agent Skills 布局：

```text
my-skill/
  SKILL.md          # 必需：YAML frontmatter + Markdown 说明
  scripts/          # 可选；会保存但不会自动执行或自动复制
  references/       # 可选文本资源
  assets/           # 可选包资源
```

`SKILL.md` 要求小写连字符形式的 `name`（与包目录名一致）以及非空 `description`。管理器支持手工编辑、自然语言工作流草稿、从当前 Session 蒸馏的可审草稿、本地文件夹/`SKILL.md`/ZIP 导入，以及 HTTPS/SSH URL + 可选 ref/子目录的 Git 导入。用户也可以在对话中明确要求创建技能：主 Agent 必须先按需加载内置 `skill-creator`，再调用 `create_skill` 生成持久化但未激活的审核草稿；子 Agent 不具备该工具。同名待审 Skill 的再次修改会更新同一个审核项，并保留提案历史用于比较。草稿会出现在「系统配置 > Skills」但不会自动弹出审核框；完成 `create_skill` 后，对话中也会显示跳转入口。Skills Explorer 会列出全部 Skill 与包内文件，把已安装 revision 和 Agent 提案放在同一时间线上，并允许将任意两个版本指定为 A/B 后查看逐行对齐 Diff。托管 Skill 中的任意 UTF-8 文件都可编辑，保存会生成下一不可变 revision；内置 Skill 保持只读。只有用户明确确认后才会安装待审 revision；放弃草稿不会改变当前技能目录。文件夹导入会在浏览器中保留相对路径并打包，然后复用 ZIP 校验链路。Git 凭证只存在于本机 credential helper 或 SSH 配置中，**不会**出现在仓库 URL 或模型上下文里。不支持注册表、市场、签名与自动更新。

技能只在全局库中存一份。创建或导入后默认即可用（all 模式），无需在 Global 中勾选——Global 不参与技能设置；如需收窄，在 Project 或 Session 运行时设置中切换为 selected 并勾选白名单。每次托管编辑产生不可变 revision；运行开始时冻结所选 revision，Prompt Manifest 记录技能 ID、revision、version 与包哈希。仅在 selected 模式下引用某技能的 Project 或 Session 会阻止该技能删除；all 模式下的存储列表不阻止删除。

下述按沙箱路径加载技能的说明适用于 **native executor**。Hyperbot 后端不提交产品 `read_skill` / `read_skill_resource`，并在提示词中要求模型只用原生 `read_skill` / `search_skills`、不要用 `read_file` 直读包。JiuwenSwarm 后端将选中技能安装给 `skill_tool`；加载失败时 `read_skill` 和 `read_skill_resource` 仍可回退。见 [Agent 后端](agent-backends.md)。

导入内容视为不可信本地数据。ZIP 条目会检查路径穿越、符号链接、加密、重复路径，以及归档限制（上传 25 MiB、解压 50 MiB、500 个文件、单资源 10 MiB、`SKILL.md` 512 KiB）。运行时 Prompt 列出生效技能的名称、描述、revision、包路径与包 hash，而不是包正文。沙箱启动前，每个已选技能的**完整冻结包**已放入只读的 `$SCIENCEDISCOVERY_SKILLS_DIR/<skillId>`，因此模型把 `SKILL.md`、supporting text 和捆绑文件当作普通路径读取，并可直接在包路径上用显式 argv 执行捆绑脚本。引用时一律走该变量：它在 bubblewrap 下展开为 bind 路径 `/skills`，在 macOS Seatbelt 下展开为宿主真实目录，写死 `/skills` 只在 Linux 成立。同一个已选技能集合在一个 Session 内按内容寻址只放入一次，选择相同冻结 revision 的多次运行共享同一份。`read_skill` 与有界的 `read_skill_resource` 作为兼容通道保留。**放入不等于安装**：仅选择技能不会自动运行 `scripts/`，也不会自动安装依赖，且默认包目录拒绝写入和删除。`$SCIENCEDISCOVERY_SKILL_EXTENSIONS_DIR` 是为后续自演进预留的可写目录，初始为空。不要为寻找包资源而全盘搜索文件系统（Prompt 已给出路径），也不要把捆绑大脚本重新读回上下文。

## 托管科学环境

Runner 启动与健康检查不会等待环境安装。新数据目录会在后台下载并校验自管 micromamba，然后只创建 Python base；在 **系统配置 → Environments** 可查看当前 state、phase、说明、失败原因与时间，失败后可重试。默认不会下载 R；第一次显式创建 R 命名环境时才按需准备 R base，升级前已经存在的 R base 不会删除。

每个 Runner 拥有自己的环境 catalog，在该 Runner 的 Project 之间共享。Python/R base 只读且不可删除；命名环境可以同时安装两种语言。受控装包/卸包原地更新 prefix，并推进 `currentRevisionId`；Revision 是追溯记录，不是可执行的历史环境副本。执行按 Environment ID 解析最新版。沙箱内托管 prefix 只读，Prompt 提示使用环境管理工具，不拦截或改写 Shell 命令。详见[执行与 Workspace 生命周期](../core/execution-workspaces.md)。

## 权限与评审器

启用连接器或具备运行时**不等于**执行授权。首次匹配的代码或连接器动作会暂停并弹出权限卡片（除非已有未撤销授权）。持久授权列于 **系统配置 → Permissions**；撤销后下一次匹配动作会再次询问。目录类工具仍限制在工作区内，授权**不会**关闭 bubblewrap 文件系统隔离。沙箱网络设置是每次执行的起始策略，而不是全部决定：在对话中批准的网络申请会把那些主机加入该次执行的策略（配置为「无网络」时，该次执行临时变为仅含这些主机的白名单），但不改动系统设置；主机直执行运行在沙箱之外，完全不受该策略约束。详见[沙箱执行](../developer-docs/sandbox-execution.md#对话内网络授权)。

新安装默认启用 Reviewer Specialist 和会话自动审查，已有的显式关闭设置会保留。符合条件的报告产物在同一工作流中自动触发后台评审，无需第二次用户操作。输入框的 Approval mode 旁提供 **自动审查** 开关；工作区保留 **Run review** 与 Quick/Deep 设置。系统能力关闭时，输入框旁会显示原因，报告评审记录也会说明跳过原因。旧字段 `reviewMode` / `semanticReviewEnabled` 不是当前控制开关。Quick 档位执行 Citation 格式检查与 Computation 溯源链检查，结果以独立卡片持久化并注入后续主 Agent 上下文，但不会阻塞当前对话。文本产物版本提供 diff，同时保留两个不可变版本。

## 超时与运行状态

在 **系统配置 → Timeouts** 中可设置 Agent 无响应、Agent 单轮、Runner 执行、持久内核空闲、权限等待五项产品墙钟超时。**Agent 无响应**会在本轮长时间没有流式输出或进度时自动停止；**Agent 单轮**限制完整一轮（模型、工具与流式输出）的总时长。每个字段均支持 **Unlimited**（API 与环境变量中用 `0` 表示）。默认 Agent 无响应 900 秒（十五分钟），其余四项无限。环境变量仅作为新数据目录的初值；首次持久化后，以设置页中的值为准。请求签名新鲜度等内部协议安全窗口刻意不暴露。

**系统配置 → Runtime status** 展示活跃 Session 运行、Runner 队列/在执行任务与持久内核。页面自动刷新。请求达到配置超时时，流会给出精确原因与时长，并在 Session 历史中保留为同样的超时说明。

要停止长时间运行或卡住的请求，使用 Composer 中的 **Stop run**：它会取消当前 Agent run，将中止信号经 Gateway 与工具回调贯通，杀掉在途的 bubblewrap 执行，并立即从运行状态中移除排队的 Runner 任务。停止不会再自动开始队列里的下一条等待消息：它们留在队列中保持 `queued`，等用户逐条处理；停止期间再发一条消息会直接发送并立即执行，旧等待行保持停住。桌面端队列行提供 **立即发送**，在停住空闲时直接发送该行，其余等待行继续停住。停止不撤回已写进对话的消息，被直接发送的消息只回答一次。运行状态页可为单个持久内核按 ID 执行 **Teardown** 回收。有这些控制后，默认无限执行在正常用户取消时无需重启 Runner。外部 HTTP 传输超时（语义评审模型调用、paper worker、science-sources 检索/下载）属下游 IO 护栏，刻意不纳入这些产品运行时设置。

## 会话生命周期与删除

新会话默认名为 **Untitled session**，首次提问后自动生成简短的主题标题。主 Agent 可在运行中调用 `rename_session`，在主要话题明确变化或用户明确要求时重新命名。Agent 生成的标题最多包含 24 个 Unicode 字符。仍可手动重命名；首次命名不会覆盖已有标题，使用过期标题的工具调用也不能覆盖更新后的手动编辑。如果后台自动优化在 Agent 读取标题后完成，用户明确提出的重命名请求仍可替换该自动标题。

在 Session 导航中使用 **Active**、**Archived**、**All** 过滤。归档保留消息、工作区文件、论文与审计历史，但会话变为只读：运行、改设置、上传、连接器调用、论文变更与权限变更均被阻止。恢复后可再写。

**Delete** 是永久删除，不同于归档。删除前 UI 会请求服务端生成的影响预览，展示受影响的活跃/归档 Session 与数据类别，并要求精确输入资源名称。删除 Session 会移除其全部工作区与历史。删除 Project 会级联删除其下全部活跃与归档子 Session 以及 Project 设置。两者均不可撤销；若数据可能仍需使用，请先备份数据目录。

## 执行限制

没有计算资源档位，也没有 CPU/内存配额：沙箱代码可使用主机能提供的资源。仍保留的护栏是：可配置的单次执行墙钟超时（本地模式默认无限）、Runner 工作区总量默认 10 GiB、单次执行 stdout+stderr 默认保留 1 GiB（超限截断），以及全局单一执行 worker（同一时刻只跑一个沙箱任务）。Runner 当前不设置独立的单文件执行配额，但文件仍计入工作区总量。API 上传另有单文件 1 GiB、单请求 10 GiB 和累计工作区 10 GiB 的入口限制；这些上传限制不等同于 Runner 输出限制。完整变量和层级见[配置参考](configuration.md#配额层级)。隔离本身不变：bubblewrap 命名空间、seccomp，且主机文件系统只暴露会话工作区。网络是可配置策略而不是常量：默认 `none`（沙箱无网卡）；管理员在 **系统配置 → 沙箱网络** 开启 **域名允许列表** 后，沙箱仍然没有网卡，出站只经本部署的 egress gateway，并按允许域名以及该次执行获批的主机过滤。生效策略随 Permission Epoch 快照，可在 `/api/health.sandboxNetwork` 查看；详见[沙箱执行](../developer-docs/sandbox-execution.md#31-沙箱网络访问)。

## 论文阅读器限制

每个 PDF 最大 50 MiB、200 页；抽取上限为 2000 万文本字符、256 张表、128 个插图、24 页预览。**无 OCR**。嵌入文本很少的页面可标记为需要视觉模型；具备视觉能力的模型配置最多分析 4 张图。视觉输出是模型解读，不是权威转录。

文章级许可约束复用。Europe PMC 开放获取 PDF 路径使用遗留的 PMC OA Web Service / HTTPS 布局（计划于 2026 年 8 月退役）。

## 新会话审批默认值

在系统配置的全局默认值与项目设置中，可以选择新会话的审批模式并明确保存。项目覆盖优先于全局默认值；清除项目覆盖后继承全局设置，清除全局设置后恢复内置的「危险操作时询问」。选择「始终允许」会跳过审批提示。

创建时的优先级为：显式会话模式 → 项目默认值 → 全局默认值 → 询问，包括新项目的首个会话。默认值仅在创建时复制，修改后不会重写已有会话。输入框的审批开关仅修改当前会话，不保存项目或全局默认值；兄弟会话的活动也不影响继承。创建时的权限纪元记录来源。

新建 CLI 会话在未提供审批参数时显式使用询问，包括 CLI 新建项目的首个会话。通过 `--session` 复用已有会话时，未提供审批参数则保留其已保存模式，并显示 `approval=preserve_session`；显式参数仍可覆盖该模式。非交互运行仍需 `--auto-approve` 或 `--approval always_allow`，保存的默认值不授权无人值守的 CLI 执行。内部插件实验会话显式使用询问。
