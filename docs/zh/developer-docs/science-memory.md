# 科学记忆（任务链与引用链）

科学记忆是 ScienceDiscovery 的一个**实验性**可选功能（本地源码与 Docker 新数据目录均默认开启），把一个会话的执行过程与论证过程存成一张图，默认以本地文本文件保存，也可选择存到 Neo4j。它的价值是让"这个结论是怎么来的"可被回溯与点击：从研究目标，到每一步任务、跑的代码、产出的文件，再到最终报告里的每一条带引用的断言（Claim）及其支撑证据。

图谱里两条核心链路：

- **任务链（Task chain）**：`ResearchGoal → Task → ToolCall → Code/Artifact/Paper`，由 `next` 时序边与 `produces` 产出边串起来，回答"做了哪些事、按什么顺序"。
- **引用链（Citation chain）**：`报告 Artifact ←stated_in— Claim ←supports— Evidence ←extracts— Paper`，由 declare 工具显式写入，回答"报告里每句话引用了什么"。

两者在 **Claim** 与 **Artifact** 节点交汇：一条 Claim 既被其支撑的 Evidence/Artifact 通过 `supports` 边指向，又被报告 Artifact 通过 `stated_in` 边记录；一个 Artifact 既是任务链里 `ToolCall -produces->` 的产物，又可能是引用链里被 `supports` 指向的对象。

单文件启动器默认打包并托管 memory-graph sidecar，复用内置 Python，数据保存在 `<数据目录>/memory-graph/`。API 启动前先探活该可选服务，启动失败时关闭科学记忆但不阻断对话。参见[部署选项](../advanced-setup/science-memory-setup.md#单文件发行包)。

## 1. 主要模块

科学记忆横跨四个层，各自职责：

- **前端 `apps/desktop`**：只读。为报告里的证据、上传文件与数据库记录引用 chip 渲染 **Scientific memory** 记忆卡，把 `[alias]` 渲染成可点 chip，并把产物 chip 分发到产物详情；当前客户端不渲染图谱画布或图谱浏览器。不直接连图谱，所有读请求经 Node API。
- **共享包 `packages`**：`schema` 定义跨包类型（节点/边、Declare 输入、ComposerReference、报告版本 references）；`agent-runtime` 定义 LLM 可调的工具（`query_graph` / `declare_*`）并在功能开启时把 declare 流程注入系统提示。两者让前端、Node、工具三者不漂移。
- **控制面 `services/api`（Node）**：唯一与图谱直连的客户端。做两件事——① 执行事件发生时 fire-and-forget 镜像写图、接收 LLM 工具回调做 declare；② 对浏览器反向代理 `/api/memory/*` 读请求。报告版本落盘时把 chip references drain 到版本上。
- **图侧车 `services/memory-graph`（Python）**：FastAPI 服务，回环 `:17674`，Bearer 鉴权。把 Node 发来的写入落成图节点/边（`persistence.py`），响应读查询（`query.py`）。读写都经过同一个存储接缝（`backend.py`），有两种实现：默认的本地 JSONL 存储（`local_graph.py`，由 `_cypher.py` 里的小型 Cypher 解释器驱动）和 Neo4j。所选的 Neo4j 不可达时静默降级，不抛错。

四层交互流向（写与读两条独立路径，都经 Node API）：

```text
【写】执行事件 / LLM 工具回调 ──触发──> Node API ──fire-and-forget 写──> Python 侧车 ──Cypher──> 本地文件 / Neo4j
【读】浏览器 ────────────────────────> Node API ──反向代理──────────> Python 侧车 ──Cypher──> 本地文件 / Neo4j

旁路：agent-runtime 定义 LLM 工具、schema 定义跨包类型（约束工具/类型，不直接参与数据流）
```

写图全部由 Node API 发起（执行镜像 + declare），浏览器只读、gateway 与 runner 不参与；Python 侧车只被 Node API 访问，是闭环单客户端。

### 1.1 节点类型（9 类）

| 节点 label | 代表 | 唯一键 / 来源 |
|------------|------|---------------|
| `ResearchGoal` | 本会话的研究目标 | `goal_id`（Node 侧确定性生成，重发幂等） |
| `Task` | subagent 的 scope（每个 subagent 运行一个节点，`task_type='subagent'`） | `task_id` |
| `ToolCall` | 一步具体任务——一次代码执行或一次检索/抓取调用 | `task_id` |
| `Code` | 一段执行的代码 | `code_id` |
| `Artifact` | 产出文件版本（图、CSV、报告本身……） | `artifact_id` |
| `Paper` | 文献记录 | 复合 `(session_id, link)`，`link` 经 `_normalize_link` 归一化 |
| `Evidence` | 从 Paper 抽取的一条证据 | `evidence_id` |
| `Claim` | 报告里一条带引用的断言 | `claim_id` |
| `SourceFile` | 用户上传的输入文件（CSV/图片/JSON/PDF……） | `file_id`（确定性 `source_file:session:<sid>:<path>`，重传幂等） |

### 1.2 边类型（9 类）

| 边类型 | 方向 | 含义 | 属于 | 写入方 |
|--------|------|------|------|--------|
| `next` | ResearchGoal→head / ToolCall→ToolCall / Task(scope)→首个 ToolCall | 时序链：按 `finished_at` 排序的执行先后（subagent 的 scope 通过 `next` 连到其首个子 ToolCall） | 任务链 | `_link_subtasks_by_finish_time`（重建式幂等） |
| `produces` | ToolCall→Code/Artifact/Paper；Task(scope)→子 ToolCall 的 Code/Artifact | 一步任务产出了什么（subagent 的 scope 产出的是其子任务的产品，scope 自身不产） | 任务链 + 引用链 | `upsert_execution` / `upsert_mcp_search` / `declare_claim` |
| `extracts` | Paper→Evidence | 证据从哪篇文献抽取 | 引用链 | `declare_evidence` |
| `supports` | Evidence/Artifact→Claim | 断言的支撑来自什么 | 引用链 | `declare_claim` |
| `stated_in` | Claim→报告 Artifact | 这条 claim 记录在哪份报告 Artifact 里 | 引用链（任务链↔引用链交汇） | `declare_claim`（传 artifact_id 时）/ `link_claims_to_report` |
| `supersedes` | Artifact(新)→Artifact(旧) | 该版本取代其前驱 | 版本谱系（任务链） | `upsert_execution` |
| `input` | Artifact(读取版本)/SourceFile→Code | 这次代码执行把该 artifact 版本或上传文件作为输入读了 | 数据依赖（任务链） | `upsert_execution` |
| `contains` | Task(scope)→首个子 ToolCall | subagent 的 scope 把它的子任务步归组 | 任务链（subagent 作用域） | `_link_subtasks_by_finish_time` |
| `feeds` | SourceFile→ResearchGoal | 该上传文件为本研究提供输入 | 上传镜像（任务链前置） | `upsert_source_file`（上传完成即 fire-and-forget） |

## 2. 主要流程

### 2.1 任务链的被动镜像（无 LLM 参与）

任务链不需要 LLM 显式声明，由 Node API 在执行事件发生时 fire-and-forget 镜像到图：

1. **上传文件** → `MemoryGraphSink.observeUploadFile` → sidecar `POST /observe/upload-file` → `upsert_source_file`：MERGE `SourceFile`（`file_id` 确定性）+ 建 `SourceFile -[:feeds]-> ResearchGoal`。上传完成即镜像，fire-and-forget（图谱不可达 = no-op，上传本身不受影响）。`ResearchGoal` 可能尚未存在（上传可能早于首条消息），此时**不建占位 goal 节点**——文件先悬空（有节点、无 `feeds` 边），等首条消息时由 `upsert_session_first_message` MERGE 真实 goal 后统一补挂本会话所有悬空 SourceFile。重传同名文件 MERGE 命中同一 `file_id`，不造重复节点。
2. **首条用户消息** → `MemoryGraphSink.observeSessionFirstMessage` → sidecar `POST /observe/session-first-message` → 写 `Session` + `ResearchGoal` + `has_goal`。
3. **每次代码执行完成** → `observeExecution` → `POST /observe/execution` → `upsert_execution`：
   - MERGE 一个 `ToolCall`（`tool_type='execution'`）+ `Code`，建 `ToolCall -[:produces]-> Code`；
   - 执行 diff 只记录 Derivation 与 CAS，不把尚未声明的文件作为 `produced_artifacts` 写图；
   - 调 `_link_subtasks_by_finish_time` 重建本会话 `next` 时序链（先删本会话旧 `temporal_chain` 边再重连，`ResearchGoal → head → … → last`）。
4. **每次文献检索（MCP）完成** → `observeMcpInvocation` → `POST /observe/mcp-search` → `upsert_mcp_search`：MERGE `ToolCall`（`task_id="subtask:mcp:<invocation_id>"`）+ 批量 MERGE `Paper`（按 `(session_id, normalized_link)` 去重，命中则 `retrieval_count+1`），建 `ToolCall -[:produces]-> Paper`。
5. **subagent 运行** → `observeSubagent` → `POST /observe/subagent` → MERGE 一个 scope `Task`（`task_type='subagent'`）；subagent 内部的代码执行/文献检索镜像成子 `ToolCall` 节点，通过 `contains` + `next` 挂到 scope 下，`produces` 边走 `scope → 子的 Code/Artifact`（scope 拥有其子的产品，自身不产）。

轻量 Plan 有意不作为 ResearchGoal 的权威来源，不会覆盖根据首条用户消息推断出的目标。未来如需修正研究目标，应提供独立的 Goal 生命周期，而不是让 Memory 与 Plan 进度快照重新耦合。

任务链成型后，从前端"工作区面板"即可看到一张随执行增长的有向图：研究目标在顶，`ToolCall` 沿 `next` 排成时间线（subagent 的 scope 通过 `contains` 归组其子 `ToolCall`），每个 `ToolCall` 向下 `produces` 它的代码、文件、文献。

### 2.2 引用链的显式 declare（LLM 在最终报告时驱动）

引用链只在 LLM 写**最终总结报告**时建立。系统提示（`runtime.ts`，仅功能开启时注入）规定了三条核心约束：

- **只在写最终报告时 declare**：中间闲聊/进度回复不建 Claim、不进图；
- **必须建立引用链**：报告要带可点 `[alias]` chip，无 chip 报告视为未完成；
- **静默**：绝不向用户叙述图谱/工具/节点/id。

两条 cite 路径（同一 claim 可混用）：

**路径 A — 文献证据（`[evidence1]`）**

```text
declare_evidence(content, source_paper_link, locator, evidence_type, …)
  → sidecar 校验 Paper 存在 → CREATE Evidence + extracts→Paper → 返回 evidence_id
declare_claim(content, cites_evidence_aliases={"evidence1": evidence_id}, …)
  → CREATE Claim + supports←Evidence → 返回 chip_map={"evidence1": {kind:"evidence", id, label:"evidence1"}}
报告正文写 [evidence1]
```

**路径 B — 代码产出（`[artifact1]`，无文献）**

```text
run_shell → 写工作区文件并记录 Derivation/CAS
declare_artifact(path) → 注册 Project 产物版本并返回 artifact_id
  → 将已声明的该版本镜像为 Code -produces-> Artifact
declare_claim(content, cites_artifact_aliases={"artifact1": artifact_id}, …)
  → CREATE Claim + supports←Artifact → 返回 chip_map={"artifact1": {kind:"artifact", id, label:"artifact1"}}
报告正文写 [artifact1]
```

> `declare_claim` 的 `cites_*_aliases` 两件套（evidence/artifact）是对称设计：alias 是 LLM 写进报告的短 token，对应的 id（evidence_id / artifact_id）在图里解析。代码生成的文件必须先经 `declare_artifact` 取得稳定 `artifact_id`，未声明文件不能成为图谱 Artifact。最终报告文件同样必须显式声明；声明时会把本轮 claims 与报告版本通过 `stated_in` 边（Claim → 报告 Artifact）关联。

> 被引用的 Artifact 版本可以来自同一 Project 的另一个 Session：Artifact 身份是 Project 级（`list_artifacts` / `read_artifact` 列出整个 Project），所以新 Session 的报告可以引用旧 Session 产出的版本。Node 侧按 Project catalog 解析 `cites_artifact_aliases`，并把该版本的 catalog 记录作为 `cites_artifact_metadata` 随 `declare_claim` 发送；如果图谱镜像没有写过这个版本（fire-and-forget 失败、没有 execution run、研究包导入或后端切换），sidecar 先按该记录 MERGE Artifact 节点，再写 `supports`。catalog 里没有的版本返回工具错误 `artifact_version_not_found`；catalog 有但图里缺失的返回 `artifact_version_not_mirrored`，指示模型重试或省略该引用，而不是去查 `list_artifacts`。没有 execution run 的版本也会在注册时通过 `POST /observe/artifact-version` 补齐。

### 2.3 前端渲染与点击分发

报告打开时（`MarkdownRenderer` + `version.references`），`remarkGraphChips` 插件把 `[alias]` token 替换成 `graph://<kind>/<id>` 链接，渲染成可点 button（`Markdown.tsx`）。`App.tsx` 的 `handleChipClick` 按 `reference.kind` 分发：

| chip kind | 点击行为 |
|-----------|----------|
| `evidence` | 打开 **Scientific memory** 记忆卡（`MemoryCardDialog`）：展示证据内容、来源摘录与溯源；来源 Paper 通过链路 API 读取 |
| `artifact` | 在 Project 产物目录中按 artifact_id 找到稳定身份 → 打开产物详情直接看图/数据 |

### 2.4 链路查看（View chain）

`get_chain` 是链路查询的后端 API，以 `kind` 为键——一个按按钮区分的遍历 key，查 `_BUTTON_CHAIN_HOPS` 表（`query.py`）。每个 `kind` 选一小段定向跳表（一组 `(edge, direction, target_label, …)` 元组），由 `_walk_hops` 逐跳展开。已不再有全局的 `full`/`task`/`artifact` 分派——每条链都是一段短而 label 专属的走法。旧的桌面端图谱浏览器（`MemoryGraphExplorer.tsx`，承载 `CHAIN_BUTTONS` 矩阵）已移除；下列 kind 仍对 API 调用方可用。

| 源 label | 按钮（`kind`） | 各走什么 |
|---|---|---|
| `Task` | `viewPrevTask` / `viewNextTask` | 沿 `next` 的单侧最近 `Task`（in/out，limit 1） |
| `Task` | `viewGoal` | 沿 `next` 回溯到 `ResearchGoal`（`1..`，变长） |
| `Code` | `viewInput` / `viewOutput` / `viewProducingTask` | 该 Code 读过的 Artifact 版本（`input`）；它 `produces` 的 Artifact；产出该 Code 的 `ToolCall` |
| `Paper` | `viewExtractedEvidence` / `viewCitingClaim` / `viewCitingArtifact` | 正向引用链：`extracts→Evidence`，再 `+supports→Claim`，再 `+stated_in→报告 Artifact` |
| `Paper` | `viewSearchingTask` | 产出该 Paper 的 `ToolCall` |
| `Evidence` | `viewSourcePaper` / `viewCitingClaimForEvidence` / `viewCitingArtifactForEvidence` | 上游 `extracts←Paper`；下游 `supports→Claim`、`+stated_in→Artifact` |
| `Claim` | `viewCitingEvidenceForClaim` / `viewCitingDbRecordForClaim` / `viewCitingSourceFileForClaim` / `viewContainingArtifact` | 支撑该 Claim 的 Evidence（`supports` in，按 `Evidence` 标签过滤）；支撑它的 DbRecord（`supports` in，按 `DbRecord` 标签过滤）；支撑它的 SourceFile（`supports` in，按 `SourceFile` 标签过滤）——`supports` in 还会命中 Artifact，它在 Claim 上没有按钮；它 `stated_in` 的报告 Artifact |
| `Artifact` | `viewContainedClaims` / `viewCitingClaimForArtifact` / `viewProducingCode` / `viewCitingEvidenceForArtifact` / `viewCitedPaper` / `viewRelatedTask` | `stated_in` 该报告的 claims；该 Artifact `supports` 的 claims；产出它的 `Code`；多跳引用溯源 `stated_in→Claim→supports→Evidence`；再 `+extracts→Paper`；以及完整任务尾巴 `produces→Code→ToolCall→next→ResearchGoal` |

定向逐跳行走让每条链短且只走一条有向路径（每跳到达的节点作为下一跳的种子，所以是"追踪"而非"扇出"）。某跳找不到边就把整条链清空（全或无），因此客户端可先调 `chain_exists` 判断链是否为空。`ResearchGoal` 与 `ToolCall` 没有链路 kind（它们是上述走法的端点）。

当前桌面端入口：点击报告或回复中的证据、上传文件或数据库记录引用 chip，会打开 **Scientific memory** 记忆卡。当前客户端没有图谱画布、`MemoryGraphExplorer` 或“在 ScienceMemory 中查看此 {x}”按钮；链路查询仍可通过 API 程序化使用。

### 2.5 产物真实性溯源（trace_provenance，reviewer specialist 用）

`get_chain` 给的是**无向子图**（上下游都走，给人看），适合"链路查看"。而 reviewer specialist 检查产物真实性时需要的是另一件东西：**一条有序的上游链 + 链断没断的判定**——"这个 artifact 能追溯到 ResearchGoal 吗？"这个问题不能让 reviewer 自己拿子图拼、自己推断断点，要接口直接给结论。`trace_provenance` 就是干这个的。

与 `get_chain` 的关键区别：

| | `get_chain`（链路查看） | `trace_provenance`（真实性溯源） |
|---|---|---|
| 产出 | 无序子图 `{nodes[], edges[]}` | 有序线性链 `{chain[], broken, truncated, reason}` |
| 方向 | 上下游双向 | **固定 upstream**（从起点往源头走，不暴露 direction） |
| 判定 | 无 | `broken`/`truncated`/`reason` 三个真实性信号 |
| 消费者 | 前端渲染给人看 | reviewer specialist 据此派生 `decision` |

`trace_provenance` 复用 `get_chain` 的 `_CHAIN_HOPS` 逐跳扩展引擎，但只取 `direction=="in"`（upstream）的条目，逐跳记录到达的节点 + `via_edge` 跳序，并判定：

- 走到 `target_label`（默认 ResearchGoal）→ `broken:false`，末跳标 `is_terminal`（链完整，产物可追溯）
- 某跳找不到上游边（链断）→ `broken:true`，`reason` 指向链尾节点（断点定位）
- 走到 `max_hops`（默认 8）仍未到终点 → `truncated:true` + `broken:false`（链没断只是没走完，区别于断链）
- 起点不存在 → HTTP 404（产物完全无记忆，比 broken 更严重）
- Artifact 起点按 `(artifact_id, version)` 精确解析：显式 `version` 或 `artifact_id#vN` 指定确切的版本；未指定版本的裸 id 回退到最新版本（`max(version)`）。`start_node` 返回解析到的复合 id 与 `version`；指定的版本不存在时返回 HTTP 404 `artifact_version_not_found`，与真实断链或裸节点缺失可区分。
- 图不可达 → `broken:true` + `reason:"memory_graph_unreachable"`，HTTP 200（降级不崩，与所有 read 端点一致）
- sidecar 拒绝查询（非 2xx，例如本地 work 预算耗尽时的 HTTP 503 `memory_graph_query_limit`）→ `broken:true`，浏览器侧仍是 HTTP 200，`reason` 透传 sidecar 的 `detail.code`；`memory_graph_unreachable` 只表示网络不可达，避免把"服务健康但查询过重"误报成服务挂了。消费方把 `memory_graph_query_limit` 当作暂时不可用、而不是"节点不存在"：计算复核会给出 inconclusive 而不再报 "provenance marker missing"，桌面端显示可重试的记忆服务错误，而不是"未找到"或空溯源。

reviewer 据返回的 `broken` 派生 `decision`：`broken:false` → `ACCEPT_AND_PROCEED`；`broken:true` 或 `truncated:true` → `REVISE_AND_RETRY`。**接口只输出 `broken`，不输出 verdict/decision**——后者是 reviewer agent 内部的事，保持"只要接口、不要 specialist 决策逻辑"的边界。

## 3. 新增 API 接口

科学记忆新增了三类 HTTP 接口：**sidecar 原生路由**（Python，回环 `:17674`，Bearer 鉴权）、**Node API 反向代理路由**（浏览器入口 `:4310`，`/api/memory/*`）、**LLM 工具回调**（Node 内部，非 HTTP 面向浏览器）。

### 3.1 sidecar 路由（`services/memory-graph/.../server.py`，Bearer 保护）

**写 / 镜像（observe + persist）**

| 方法 + 路径 | 作用 |
|-------------|------|
| `POST /observe/execution` | 镜像一次代码执行 → ToolCall + Code；仅 `declare_artifact` 后重放的已声明版本携带 Artifact + produces；并重建 next 链 |
| `POST /observe/artifact-version` | 按 Project catalog 记录重建一个 Artifact 版本节点（在 `(artifact_id, version)` 上幂等 MERGE；保留归属 Session，Code 节点仍在时恢复 `Code -[:produces]-> Artifact`）。用于没有 execution run 的注册（上传、MCP 下载、读者发布）以及执行镜像从未写过的版本 |
| `POST /observe/mcp-search` | 镜像一次文献检索 → ToolCall + Papers + produces |
| `POST /observe/subagent` | 镜像 subagent 生命周期 → 一个 scope `Task`（`task_type='subagent'`）；其子执行/检索通过 `contains` + `next` 挂到 scope 下 |
| `POST /observe/session-first-message` | 写 Session + ResearchGoal + has_goal |
| `POST /persist/evidence` | CREATE Evidence + extracts→Paper（Paper 不存在 → 422 `source_paper_not_found`） |
| `POST /persist/claim` | CREATE Claim + supports（Evidence/Artifact→Claim）+ 可选 produces + 可选 stated_in；返回 `chip_map`。被引用的 Artifact 版本可携带 `cites_artifact_metadata`（Project catalog 记录）：sidecar 在写 `supports` 前先按 `(artifact_id, version)` MERGE 缺失的 Artifact 节点，跨 Session 引用不会因镜像缺失被挡住。catalog 没有该版本 → `artifact_version_not_found`（Node 侧判定）；catalog 有但图里没有记录 → `artifact_version_not_mirrored`。无支撑目标 → 422 `no_cites_target`（在降级分支前触发，图挂了也报） |
| `POST /persist/stated_in` | MERGE stated_in（Claim→报告 Artifact）；Artifact 可能尚未镜像，轮询等待最多 10×0.3s |
| `POST /delete/node` | 物理删除一个白名单节点（当前仅 `Evidence`）及其全部边；可选 `session_id` 限定归属。节点不存在 → HTTP 404 `node_not_found`；类型不在白名单 → HTTP 400 `node_type_not_deletable`；图不可达 → HTTP 200 `{status:"degraded",reason:"memory_graph_unreachable"}`。同一 Session / project 的其他节点与边保持不变 |
| `POST /internal/backend` | 选择存储后端（`local` 或 `neo4j`） |
| `POST /internal/neo4j-password` | 推送 Neo4j 密码 + ensure_schema |

**读 / 查询**

| 方法 + 路径 | 作用 |
|-------------|------|
| `GET /health` | 状态：`needs-password`/`degraded`/`healthy`（无鉴权）。`disabled` 与 `unauthorized` 是 API 侧概念：开关关着，或已鉴权的 `GET /internal/ping` 探测被拒（HTTP 401/403）——sidecar 本身只报图可达性 |
| `GET /internal/ping` | Bearer。O(1) 路由返回 `{status:"ok"}`，不触碰任何图数据；API 状态行用它检验内部令牌，使结果不依赖图规模或查询预算。旧版 sidecar 没有该路由（404/405）时回退到已鉴权的 by-node-type 读，其预算拒绝仍沿用 `/health` 读数 |
| `GET /subgraph?session_id=` | 全节点 + 全"有意义的"边（白名单：produces/next/extracts/supports/stated_in/supersedes/input/contains；前端绘制时过滤掉 `supersedes`，版本谱系不入链路视图） |
| `POST /query/match` | 跨会话子串搜索（按命中数+字段优先排序）；`mode=all_terms` term-AND（前端搜索框用，输入论文标题只回该论文），`mode=any_term` OR（默认，agent `query_graph` 工具用，宽松召回避免零结果）；`session_id=null` 跨会话 |
| `POST /query/by-node-type` | 按 label 过滤节点 |
| `POST /query/by-edge-type` | 按边类型过滤，返回边 + 去重端点 |
| `POST /query/chain` | 链路遍历（`node_id` + `kind` + 可选 `session_id`/`version`）：`kind` 是按钮 key，查 `_BUTTON_CHAIN_HOPS`（见 §2.4）；未找到 → 404 |
| `POST /query/chain-exists` | 批量检查某节点的按钮 `kind` 是否有链 → `{<kind>: bool}`；前端据此在用户点击前置灰空链按钮 |
| `POST /query/scope-expansion` | 把一个 subagent scope `Task` 展开成其子 ToolCall + 真实 produces/contains/next 边（"点开 scope"的载荷）；非 scope id → 404 |
| `POST /query/group-expansion` | 把折叠的聚合节点（多个同 kind 的 Artifact/Paper 合并成一个）展开成其成员产物 |
| `POST /trace/provenance` | 产物真实性溯源（`node_id` + 可选 `version`/`target_label`/`max_hops`/`session_id`）；固定 upstream，返回有序链 + `broken`/`truncated`/`reason`；Artifact 起点可由 `version` 或 `#vN` 指定；起点不存在 → 404，指定版本不存在 → 404 `artifact_version_not_found` |
| `GET /query/artifact-provenance` | 经图聚合某个 Artifact 版本的 derived-from 依赖（四个 provenance 字段留在旧 SessionStore 端点） |

**清理**

| 方法 + 路径 | 作用 |
|-------------|------|
| `POST /cleanup/session` | 把该会话的 Artifact 软标记为会话级（保留节点，调整留存策略） |
| `POST /cleanup/project` | 物理删除某 project 的全部图节点（project 拆除） |

### 3.2 Node API 反向代理路由（`services/api/src/http/`，浏览器入口）

浏览器只读，全部反向代理到 sidecar；功能关闭（client=null）返回空结果 + `reason:"memory_graph_disabled"`；传输失败返回 `reason:"memory_graph_unreachable"`；内部令牌被拒返回 `reason:"memory_graph_unauthorized"`。桌面端记忆卡片额外提供一条写路径——删除单条 Evidence 记录——经已鉴权路由完成，并以明确状态拒绝而不是返回空载荷：

| 方法 + 路径 | 客户端方法（`apps/desktop/src/api/`） |
|-------------|--------------------------------------|
| `GET /api/memory/subgraph?session_id=` | `getMemorySubgraph` |
| `POST /api/memory/query/match` | `queryMemoryMatch` |
| `POST /api/memory/query/by-node-type` | `byMemoryNodeType` |
| `POST /api/memory/query/by-edge-type` | `byMemoryEdgeType` |
| `POST /api/memory/query/chain` | `getMemoryChain` |
| `POST /api/memory/query/chain-exists` | `chainExists`（API 调用方判断链是否为空） |
| `POST /api/memory/query/scope-expansion` | `getScopeExpansion` |
| `POST /api/memory/query/group-expansion` | `getGroupExpansion` |
| `POST /api/memory/trace/provenance` | `traceProvenance`（reviewer 真实性溯源；返回 `broken`/`truncated`/`reason`） |
| `GET /api/memory/query/artifact-provenance` | —（桌面端无调用；产物弹窗读取 `/api/sessions/:sid/artifact-versions/:vid/provenance`，其中会解析 `source_file` 依赖） |
| `POST /api/memory/delete/node` | `deleteMemoryNode`（桌面卡片；仅 Evidence——404 未知节点、400 类型被拒、409 记忆未开启、502 sidecar 不可达） |
| `GET /health`（含 `memoryGraph` 字段） | `getMemoryHealth` |

> declare/persist 类**不在浏览器客户端上**：`declareEvidence`/`declareClaim`/`linkClaimsToReport` 是 Node 内 LLM 工具回调（见 4.3），经 `MemoryGraphClient` 直接打 sidecar `/persist/*`。
>
> `cleanup/session` 与 `cleanup/project` 保持原有批量语义，卡片不使用它们。单条删除只摘除指定节点；引用它的报告仍可打开，chip 落到既有的 `missing` 卡片状态。

### 3.3 LLM 工具（`packages/workspace/src/workspace.ts`，功能开启时注册）

| 工具名 | 输入 | 作用 |
|--------|------|------|
| `query_graph` | `{query}` | 本会话图节点子串搜索；最多调一次，仅最终报告前解析要 cite 的节点 id |
| `declare_evidence` | `{content, source_paper_link, locator, evidence_type, confidence, strength}` | 建 Evidence + `extracts`（Paper→Evidence），返回 `evidence_id` |
| `declare_claim` | `{content, claim_type, confidence, locator, cites_node_ids[], cites_evidence_aliases{}, cites_artifact_aliases{}, cites_artifact_versions{}, artifact_id?, artifact_version?, task_id?}` | 建 Claim + `supports`（Evidence/Artifact→Claim）+ 可选 produces/stated_in，返回 `chip_map`（alias→{kind,id,label}） |
| `declare_claims_batch` | `{claims: [declare_claim 输入项，1-50 条]}` | 一次调用记录 1-50 条 claim，逐条返回结果并聚合一条 alias 提示；单条失败不中断其余条目 |
| `trace_provenance` | `{node_id, target_label?, max_hops?, version?}` | 溯源产物真实性：返回有序上游链 + `broken`/`truncated`/`reason`；Artifact 可用 `version`（或 `node_id` 传 `artifact_id#vN`）指定解析节点，`startNode.version` 返回实际版本。reviewer specialist 据此派生 `decision`，无需自己拼链 |

系统提示要求 Agent 调用 `query_graph` 和声明类工具时保持静默，无需向用户叙述这些步骤。

> **`trace_provenance` 的可见性不同于其他工具**：`query_graph`/`declare_*` 在科学记忆功能开启时对所有 workspace 注册；`trace_provenance` 仅在 **reviewer specialist 激活时**（`reviewerSpecialistAvailable(enabled, message)` gating，用户消息含 "reviewer specialist" + 开关开）才注册，主 agent 平时看不到。且其 description 含 RESTRICTED USE 强约束（仅真实性审查时调、禁探索），双重保险防误用——因为 reviewer specialist 当前是"主 agent + gated 工具"模式（非独立 subagent），激活后主 agent 仍可见该工具。

## 4. 新增存储

科学记忆自身的数据在图存储里（默认本地 JSONL 文件，或 Neo4j），但为支持 chip 渲染与跨刷新存活，Node 侧的既有存储模型扩展了字段：

### 4.1 Node 侧文件存储扩展

| 位置 | 新增内容 |
|------|----------|
| `.sciencediscovery-data/scientific-artifacts/`（catalog） | `ScientificArtifactVersion.references?: ComposerReference[]` —— 报告版本的 chip 别名→图节点映射，让 chip 跨刷新存活（`store/catalog.ts`） |
| Project 产物目录 | `ScientificArtifact` 保存稳定 `artifact_id`、`projectId`、`origin` 与创建 Session 快照；`ScientificArtifactVersion` 保存 CAS 引用和源路径 |
| 报告版本 | `declare_artifact` 落盘时 drain `chipMapBuffer`→`references` + `claimIds`→`stated_in` 边 |
| `ComposerReferenceKind` | 扩展为 `artifact | session | skill | paper | evidence | claim`，承载 chip 的 kind |

### 4.2 环境变量

sidecar 与 Node 客户端的连接、鉴权、日志变量：

| 变量 | 默认 | 作用 |
|------|------|------|
| `SCIENCE_AGENT_MEMORY_GRAPH_HOST` / `_PORT` | `127.0.0.1` / `17674` | sidecar 绑定地址与端口（服务进程使用） |
| `SCIENCE_AGENT_MEMORY_GRAPH_URL` | `http://127.0.0.1:17674` | Node API 客户端访问 sidecar 的端点（尾斜杠会被裁掉） |
| `SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN` | `sciencediscovery-memory-graph-local` | sidecar Bearer token；Node 与 sidecar 双向校验 |
| `SCIENCE_AGENT_MEMORY_GRAPH_LOG_LEVEL` | `INFO` | sidecar 与 Node 两侧的日志级别（同源传递） |

> ScienceMemory 的启停由 **设置 → 科学记忆** 管理（单一 toggle，无需改 `.env`、无需重启 stack）。存储后端（本地文件或 Neo4j）与 Neo4j 地址、用户名、密码属于后端设置：通过 `PUT /api/memory/settings`（`backend`、`neo4jHttp`、`neo4jUser`、只写的 `neo4jPassword`）写入，或由环境变量播种；桌面端设置页不提供这些编辑控件。

启动：`scripts/start-stack.sh` 无条件用 `.sciencediscovery-data/envs/memory-graph/bin/python -m sciencediscovery_memory_graph.server` 拉起 sidecar（环境随栈启动无条件 provision），并 `wait_healthy` 等 `http://127.0.0.1:17674/health`。toggle 关时 sidecar 空跑，sink 写入与读路径 short-circuit 返回 `memory_graph_disabled`。
