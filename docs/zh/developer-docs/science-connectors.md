# 科研 MCP 与外部数据源

## 1. 唯一运行路径

科研检索、记录查询和文件候选解析统一走 MCP：

```text
Agent MCP tool
  → Node MCP Governance Broker
  → Node 进程内 MCP 客户端(mcp/node-client.ts,官方 TypeScript SDK)
  → MCP server(stdio 子进程 / SSE / streamable-HTTP)
  → CAS、缓存、权限、审计
  → 规范化 McpToolResult
```

旧 `invoke_connector`、`ConnectorBroker`、`ScienceSource` 和 Node 直连 provider 的路径已经移除。
完整接口与生命周期见 [MCP 工具与协议设计](mcp-tool-protocol.md)。

## 2. 职责边界

- MCP server 负责实际查询与 provider 参数/响应校验;瞬时错误重试、超时与响应大小上限由 Node 的进程内客户端按治理契约执行。
- Node 负责统一注册、会话授权、来源身份与 URL 白名单复核、并发/速率限制（限流底座与 MCP 调用流程见 [rate-limiting.md](rate-limiting.md) 第 2 节）、缓存、CAS 和审计。
- Agent 只接收规范化结果；MCP 返回的外部内容始终视为不可信数据。
- PDF worker 只处理已完成下载的本地 PDF，不负责联网检索。

实现位置：

| 路径 | 作用 |
|---|---|
| `packages/mcp-sources` | Source/Tool manifest、输入与信任边界校验 |
| `services/gateway/src/sciencediscovery_gateway/*_mcp.py` | 随包的 Python MCP server 实现(由 Node 以 stdio 子进程拉起,解释器取自 gateway venv) |
| `services/api/src/mcp` | Broker、进程内 MCP 客户端(`node-client.ts`)、`extensions_config.json` 解析、Catalog、CAS 审计、缓存和 Artifact 下载 |
| `packages/data-source` | MCP Broker、Catalog、缓存、限流、代理与 Web 数据源 |
| `packages/artifact-manager` | MCP 工具暴露、`artifact_download`、`paper_extract_pdf` 与受治理下载 |
| `packages/workspace` | 将数据源能力装配为 Agent 工作区工具 |
| `services/paper` | 有界 PDF 抽取 |

## 3. 工具注入与模型可见性

Agent 并不能直接看到全部 MCP 工具。从 connector 定义到进入模型请求,链路上有三层过滤,
最后一层是"延迟可见"(deferred):模型初始只看到工具名字清单,完整 schema 需要发现并晋升后才暴露。

### 3.1 注入链路(Node 侧)

| 步骤 | 实现模块 | 行为 |
|---|---|---|
| 1. 注册 | `packages/mcp-sources/src/registry.ts`、`builtins.ts` | 每个 connector 是一个 `McpSourceAdapter`,manifest 声明工具的 `inputSchema`、`mcpToolName`、权限模板、缓存策略和 prompt 片段,统一注册进 `McpSourceRegistry` |
| 2. 可用性过滤 | `packages/data-source/src/catalog.ts` | `McpSourceCatalog` 通过进程内 MCP 客户端 `listTools` 拉取真实 server/tool 目录,按 `mcpToolName` 匹配远端工具并用 `inputSchemasCompatible` 做 schema 兼容检查;匹配失败的进 `missingTools`,不会暴露给 Agent |
| 3. 会话启用过滤与包装 | `packages/artifact-manager/src/mcp-workspace-tools.ts` | `createMcpWorkspaceTools` 只保留会话 `enabledConnectorIds` 中启用且 catalog 判定可用的工具,包装为 `mcp__<sourceId>__<toolId>`;description 拼接工具描述、`promptFragment` 与来源 summary/citationPolicy/caveats;execute 统一走 `McpGovernanceBroker.invoke`(权限门、输入校验、缓存、限流、CAS 审计,见 `packages/data-source/src/broker.ts`) |
| 4. 标记 deferred | `packages/workspace/src/workspace.ts` | `createWorkspaceTools` 把每个 MCP 工具包成 `AgentTool` 时统一打 `deferred: true` 并携带 `routing`(keywords/mode/priority);非核心内置工具遵循 `packages/tools/src/tool-visibility.ts` 的共享延迟策略,提示词点名的 eager 工具保持首轮可见 |
| 5. 绑定给模型 | `packages/tools/src/registry.ts`、`services/api/src/native-agent/index.ts` | `ToolRegistry.visibleSpecs()` 把当前可见工具(name/description/schema)随模型请求下发;工具执行时直接在进程内 `await` 同一个处理器,治理链路不变 |

有效来源（包括 Specialist 添加的来源）不可用或降级时，运行会显示状态及被省略的工具，健康工具仍会挂载。Agent 通过 `mcp_readiness` 判断对任务的重要性：不阻塞时记录原因并继续；重要时等待对话中的修复卡片。修复指引包含 MCP 设置和目录重新加载；重新检查不授予权限，也不修改主机。修复后，同一运行可通过 `mcp_recovered_call` 调用原先省略的工具，仍受原始来源选择和 Broker 权限约束。取消或重新检查失败不代表恢复成功。此行为与连接器选择器的状态显示互补，不代表已定位原始 0.2.0 部署故障。

连接器选择器会显示已选择但不可用或降级来源的目录错误和未注入工具 ID，并区分部分可用与完全不可用。当前专家挂载的来源会自动勾选并标明原因；更换专家可移除这些来源。插件已禁用的来源仍被排除。打开选择器会检查当前状态，“重新加载 MCP 工具目录”会重试发现，但不会修改服务器配置或授予权限。MCP 设置变化和运行结束也会更新状态。状态请求失败时显示为未知，不会误报为就绪。

JiuwenSwarm 在桥接调用时按具体的 `mcp__<source>__<tool>` 资源检查恢复工具的授权。记住一个恢复工具不会授权其他来源或工具，通用恢复入口不会获得长期授权。

### 3.2 模型可见性(Node 原生 loop 侧)

延迟工具的目录与晋升状态由 `packages/tools/src/deferred-tools.ts` 和 `registry.ts` 实现；下表描述 **native loop** 如何延迟披露，细节见
[agent-backend.md](agent-backend.md) §6。

| 机制 | 实现 | 行为 |
|---|---|---|
| 延迟目录组装 | `buildDeferredToolState` + `deferredToolsPromptSection` | 只要存在 deferred 工具,就建立目录、追加合成的 `tool_search` 工具,并在 system prompt 注入只含工具名的 `<available-deferred-tools>` 清单（维持 names-only 以避免增加固定 system prompt 字节数） |
| schema 隐藏与调用拦截 | `hiddenDeferredNames` + `ToolRegistry.visibleSpecs` / `execute` | 未晋升的 deferred 工具不进入模型请求的工具表;直接调用未晋升工具会被拦截,返回"先调 `tool_search`"的可重试错误结果 |
| 晋升状态 | `DeferredToolState.promoted`(run 级) | 晋升在本次 run 内有效;目录带 `hash`,可用于检测工具改名或 schema 漂移 |
| 关键词自动晋升 | `autoPromoteFromRouting` | 用户消息命中工具 `routing.keywords`(`mode: "prefer"`)时,在首轮模型调用前自动晋升优先级最高的最多 3 个,省去一次 `tool_search` 往返 |

因此模型的视野是:核心工作区工具首轮可见;延迟的内置工具与 MCP 工具初始只见名字,schema 经 `tool_search`
晋升或路由自动晋升后按需暴露。而哪些 MCP 工具能进入名字清单,又先经过会话启用开关(步骤 3)
和 catalog 可用性(步骤 2)两道过滤。

JiuwenSwarm 保持 SDK `progressive_tool_enabled: false`，在模型网关内通过 `registry.visibleSpecs()` 过滤实际发给模型的工具表，使延迟工具在通过 `tool_search` 或路由自动晋升前保持隐藏。Hyperbot 使用自身原生的 `tool_search`，接收带 `discover: true` 标记的完整允许目录；已挂载的 MCP 连接器与非核心内置工具遵循同一发现策略，schema 按需加载。无论哪种执行器，catalog 可用性与 Session 启用过滤仍然生效。

## 4. 首期数据源

- 文献：PubMed、arXiv、Europe PMC、bioRxiv、medRxiv。
- 科学数据库：UniProt、PDB、Ensembl、Reactome、ClinVar、ChEMBL、GEO。

Source Catalog 只暴露 MCP server 中实际存在且 schema 兼容的工具。缺失或不兼容的工具使来源进入
`degraded`，不会作为可调用工具交给 Agent。

## 5. 本地 LLM Wiki

`llm-wiki` 通过随包的 stdio MCP 桥接服务读取任意领域的 LLM Wiki 知识库。
来源类型为 `knowledge-base`，不预设学科、页面分类或领域标签；服务需符合下述 HTTP 接口约定。
启用分两层：`extensions_config.json` 中 `mcpServers.llm-wiki.enabled`（默认 `true`，与其他内置 MCP 一致）
控制是否允许拉起桥接进程。会话数据源开关默认关闭（`enabledByDefault: false`），
需在会话中启用 **LLM Wiki** 后 Agent 才能调用。LLM Wiki 依赖一个本机运行的 LLM Wiki HTTP 服务：
未配置地址时探测 `http://127.0.0.1:8100`，服务未启动时数据源显示为「待启动本地服务」并不向 Agent 提供工具，
服务启动后自动变为已连接。当前桌面端没有 Wiki URL / token 编辑页：请在 API 进程环境中配置
`SCIENCE_AGENT_LLM_WIKI_URL`（HTTP origin，例如 `http://127.0.0.1:8100`，不加 `/api/v1`）和可选的 `SCIENCE_AGENT_LLM_WIKI_TOKEN`，或通过受认证的 `PUT /api/mcp/llm-wiki/settings` 写入 `{"url": "...", "token": "..."}`（`GET` 返回 `{url, hasToken}`；保存不会测试检索接口）。API 保存的值覆盖环境值；把 `url` 设为 `""` 会移除该覆盖并恢复部署环境值。
URL 同时供 Node 引用生成和 Python HTTP 请求使用，
请保留配置文件中的 `$SCIENCE_AGENT_LLM_WIKI_URL` 映射。服务地址应从 API/桥接进程所在机器访问；
容器内的 `127.0.0.1` 指向容器自身。
Docker Compose 会转发这两个环境变量；Wiki 地址必须从容器内可达。

提供三个只读工具：

| 工具 | HTTP 接口约定 | 参数 |
|---|---|---|
| `search` | `POST /api/v1/query/structured` | `query`、`limit`（默认 5，最多 25） |
| `get_page` | `GET /api/v1/wiki/{path}` | `path`（检索返回的相对页面路径） |
| `get_pages` | `POST /api/v1/wiki/pages/batch` | `paths`（最多 20）、`max_tokens`（默认 8000，100–16000） |

检索使用 hybrid 模式，不调用知识库的答案生成接口。批量结果保留 `missing` 和预算统计，
另提供 `omitted_paths` 表示因预算未读取的页面；这些页面不等同于不存在。
检索请求发送 `question`、`top_k`、`mode: "hybrid"`，响应使用 `sources` 数组；
页面以 `page_id` 或 `path` 标识，正文、分类、标签等字段原样保留在 `structuredData` 中。
单页接口返回页面对象；批量接口接收 `paths`、`max_tokens`、`token_budget_enabled: true`，
返回 `pages` 和 `missing`。来源标识通过页面的 `source_refs` 或 `sources` 字符串数组提供，
可以指向任意类型的原始资料。批量响应未提供来源或更新时间时，可用单页工具补取。

Wiki 被声明为私有来源，结果缓存关闭。记录使用 `curated-record`，以 Wiki 页面为主引用、
原始资料标识为交叉引用，并保存页面响应的 SHA-256 作为引用版本。
读取 Wiki 不代表读取了其引用资料的全文。HTTP 引用仅由配置的 origin 和经过校验的页面路径生成；
其他科研来源的 HTTPS 校验保持原有规则。此 connector 只提供检索与读取功能。

## 6. 本地 Stevin

`stevin` 通过随包的 stdio MCP 桥接服务 `sciencediscovery_gateway.stevin_mcp` 访问同一台机器上的 Stevin 工作区。
[Stevin](https://github.com/ThinkFlowLab/stevin) 是面向数学的开源（Apache-2.0）工作区：页面由若干行组成（命题、定义、假设、问题、备注），每条 Lean 陈述由人在 Stevin 自己的页面上回读并签署，
只有 Stevin 的 Lean 内核可以把一行标记为 `proved`。桥接服务把每次调用原样转发给 Stevin 自带的 MCP 服务 [`stevin-mcp`](https://github.com/ThinkFlowLab/stevin/blob/main/mcpserver/README.md)，
该服务监听回环地址，并要求 Bearer 令牌。
启用同样分两层：`extensions_config.json` 中 `mcpServers.stevin.enabled`（默认 `true`）只控制是否拉起桥接进程；
会话数据源开关默认关闭（`enabledByDefault: false`），需在会话中启用 **Stevin** 后 Agent 才能调用。
连接同一台机器上的 Stevin 安装：

1. 安装并启动 Stevin 2026.12-rc3 或更新版本（见其 README 中的 [Trying it](https://github.com/ThinkFlowLab/stevin#trying-it)；[发布页](https://github.com/ThinkFlowLab/stevin/releases)）。`./stevinctl start` 会连同其他服务一起启动其 MCP 服务 `stevin-mcp`；更早的版本不会。
2. 在 Stevin 的齿轮（⚙）**Services** 标签页中勾选 **MCP**，再在其下方的 **MCP** 一节中勾选 ScienceDiscovery 可以访问的看板（或 **All boards**）；
   如果允许它新建看板，再勾选 **New boards**。在此之前，所有工具都会被拒绝，或访问不到任何看板。
3. 在同一节中，在运行 Stevin 的那台计算机上使用 **Copy address** 和 **Copy token**。在 Stevin 检出目录的终端中，
   `./stevinctl mcp url` 和 `./stevinctl mcp token` 输出相同的内容。
4. 在 API 进程的环境中（例如 `.env`）配置 `SCIENCE_AGENT_STEVIN_URL`（该地址，默认 `http://127.0.0.1:8620/mcp`）和
   `SCIENCE_AGENT_STEVIN_TOKEN`（该令牌），然后重启 ScienceDiscovery。请保留配置文件中的两个 `$…` 映射，
   因为 Node 用该 URL 校验文件地址，Python 用它发送请求。
5. 在会话的数据源中启用 **Stevin**。

无论 `stevin` MCP server 采用何种代理策略，Stevin 的地址始终直连：该条目的 `direct_endpoints` 列出所配置的地址和默认地址，API 把它们的主机写入桥接服务的 `NO_PROXY`。代理无法访问本机上的地址，而且会拿到令牌。

Docker Compose 会转发这两个变量。`stevin-mcp` 监听运行 Stevin 的那台机器的回环地址，并且只应答发往 IP 地址或 `localhost` 的请求，
因此容器只有与该机器共用网络时才能访问它（在 Linux 上为 `network_mode: host`）。在默认的桥接网络中，`127.0.0.1` 是容器自身，
每次调用都会回答 Stevin 未运行。

桥接服务自行声明工具，而不是镜像 Stevin 的 `tools/list`，因此 Stevin 未运行时来源仍为 `ready`，调用会返回一句 Agent 可以直接转述的话：
`Stevin is not running at <url>; start it with ./stevinctl start in Stevin's checkout, which starts its MCP server too`。
令牌缺失或错误时同样返回一句话，指出需要设置的变量以及令牌在哪里。
因此对这个来源而言，`ready` 表示桥接服务在运行，而不表示 Stevin 在运行。Stevin 是使用者在 ScienceDiscovery 运行期间随时启动和停止的应用，
所以 Stevin 稍后启动时，来源无需重启，也无需重新加载目录；Stevin 已停止或令牌错误，任何状态界面都不会事先提示，只有调用才会给出。

程序能访问什么，由 Stevin 的使用者在 Stevin 的设置中决定（齿轮中的 Services 标签页，MCP 一节）：是否开启 MCP 本身，
逐个开放给程序的看板或全部看板（**All boards**），以及是否允许程序新建看板（**New boards**）。
这个勾选项就是开关：启动 Stevin 的各项服务不会改变它。在终端中手动执行 `./stevinctl mcp start` 也会开启 MCP；如果此前没有开放任何看板，还会同时开启全部看板和新建看板。
MCP 关闭时，所有工具都会被拒绝；未开放的看板与不存在的看板得到完全相同的回答；`page_list` 只列出已开放的看板；
在尚不存在的看板上执行 `page_create` 或 `formalise` 需要开启 **New boards**。
`stevin_status` 会说明 **All boards** 和 **New boards** 是否开启以及开放了多少个看板，但不列出看板名称。
桥接服务把这些拒绝以 Stevin 自己的措辞、作为一句话交给 Agent（`Stevin: MCP is off in Stevin's settings: …`、
`Stevin: no board … is open to programs: …`），manifest 也要求 Agent 原样转述：没有任何工具可以开放看板。

Stevin 与公开数据源有三点不同，manifest 会把这些告诉用户和 Agent。它保存状态：页面保存在 Stevin 中，并且会被写入。
它会启动可能运行数小时的工作：没有任何工具等待证明完成。这些工作由 Stevin 安装自身的模型密钥和每日限额支付；
ScienceDiscovery 的模型提供方不会交给它。
该来源被声明为私有来源，结果缓存关闭（只有 `mathlib_search` 的结果仅取决于固定版本的 Mathlib，在会话内缓存十分钟）。
写入或启动工作的工具不是幂等的，只尝试一次，也不会并行执行。
每个工具都以资源 `stevin:<tool>` 申请 `connector` 权限；`row_request` 使用 `stevin:row_request.<verb>`，
因此对 `formalise` 选择 **Allow same type** 不会同时放行 `prove`。
没有任何工具可以签署陈述、设置标记、解除暂停，或更改 Stevin 的许可与每日限额。

| 工具 | 作用 | 结果 |
|---|---|---|
| `stevin_status` | 内核（Lean 工具链、Mathlib 版本）、许可及对程序开放的范围、相对每日限额的花费、是否暂停 | `data` |
| `page_list`、`page_create` | 列出对程序开放的看板及其页面；新建页面并返回供人在浏览器中打开的 `url` | `data` |
| `page_read` | 读取页面的各行 | 每行一条记录；`data.seq` |
| `row_read` | 完整读取一行：陈述、签名、证书、回答、证据、任务、花费 | 一条记录 |
| `row_write` | 以文字写入命题、定义、假设、问题或备注 | 新行作为记录返回 |
| `row_request` | 对一行启动动作：`formalise`、`prove`、`ideas`、`literature`、`attack`、`test`、`compute` | `data.job`、`data.seq` |
| `row_adopt`、`job_stop` | 把回答中的一步变成独立的一行；停止任务 | 一条记录；`data` |
| `page_changes` | 页面记录某一点之后发生的事情；最多等待十秒 | `data.events`；每个被改动的行一条记录 |
| `formalise` | 把一句话写成一行，并请 Stevin 的 Formaliser 给出 Lean 陈述 | 该行作为记录返回；`data.job` |
| `mathlib_search` | 按名称、词语、类型模式或含义检索固定版本的 Mathlib | `data.hits` |
| `lean_compile` | 在固定版本的 Mathlib 上编译 Lean 文本，受限且无网络 | `data.messages`、`data.axioms` |
| `row_offer_proof` | 为某行已签署的陈述提交 Lean 证明文件；由 Stevin 的内核裁决 | `data.job` |
| `archive_recheck` | 对页面的归档重新执行证书检查 | `data.pairs` |
| `page_export` | 把页面导出为文件：归档、Markdown 形式的命题、报告 | 下载候选 |

工作先提交，之后再询问。`row_request`、`formalise` 和 `row_offer_proof` 立即返回任务；
用 `page_changes`（`wait_s` 最多 10）从返回的 `seq` 开始跟踪。`formalise` 未指定页面时，会在所指定的看板
（未指定则为 `scratch`）上新建一个只属于它的页面并写在那里，同时返回该页面的 `board`、`page` 和 `url`。
`lean_compile`、`page_export` 和 `archive_recheck` 在 `wait_s`（最多 40）内未完成时返回 `status: "running"` 和 `job`，
之后带着该 `job` 再次询问；Stevin 自己限制这类工作的数量（同时最多一个重新检查、四个编译、两个导出），
同一工作在运行期间再次请求时返回正在运行的任务，超出限制的请求立即被拒绝，并指出正在运行的任务。
`row_offer_proof` 提交的证明被接受后，由 Stevin 自己写出可读的证明说明；
当 Stevin 自己的证明器或另一次提交正在处理该行时，提交会被拒绝。
工具超时为 30 秒；接受最多 40 秒 `wait_s` 的工具以及 `mathlib_search` 为 60 秒。

一行就是一条 `structured-record` 记录。标识为 `<board>/<page>/<ref>`，这样数据库记录的引用形式 `<source>:<identifier>`
正好是 Stevin 自己给该行的 id：`stevin:<board>/<page>/<ref>`。记录的 `abstract` 以 Stevin 对该行的判定及读取位置开头
（`[proved; statement signed by …; read at seq 407]`）；`structuredData` 保留 Stevin 返回的整行，
包括 `marks`、`signer` 和 `statement.lean`；引用版本是读取时的 `seq`。
`mcp__stevin__page_read` 和 `mcp__stevin__row_read` 在 `TOOL_GRAPH_REGISTRY` 中登记为 `db_record`，
因此读到的每一行都会成为记忆图谱中的 DbRecord 节点，Agent 在 `declare_claim` 中用
`cites_dbrecord_aliases: {"dbrecord1": "stevin:<board>/<page>/<ref>"}` 引用它。
`proved` 的行就是证据；`open` 的行不支撑任何主张；`refuted` 的行支撑的是该主张的否定。
这条规则是清单告诉 Agent 的，并没有任何机制强制执行：读到的每一行无论标记如何都是可引用的记录，`declare_claim` 把每条被引用的 DbRecord
都记为 `supports`，图谱中也没有表示记录与主张相矛盾的关系。被引用行的标记保存在其记录的 `abstract` 和 `structuredData` 中。
DbRecord 节点保留首次读取时的标题和摘要，因此一行先以 `open` 被读到，在被证明之后图谱中仍是最初的描述；工具结果始终是最新的。
图谱还会按论文链接的规则规范化该行的链接（改为 `https` 并去掉查询串），这样的链接打不开 Stevin 页面；工具结果和引用中的 `url` 可以。
行的 `url` 是该页面在 Stevin 中的地址，人就在那里签署陈述；只要它是不带凭据的 HTTP(S) 地址，就按返回值原样使用。

完成的 `page_export` 把文件作为带大小和 SHA-256 的 `ArtifactCandidate` 给出，且只接受所配置源地址上的
`/files/<key>/<name>`，其中 `<key>` 是该次导出自己的密钥，`<name>` 是 `archive.zip`、`claims.md`、`report.zip` 之一。
地址中的密钥就是获取该文件的唯一凭证：`artifact_download` 不带任何凭据、用普通 GET 获取它，
有效期为一天，且仅在其看板仍对程序开放时有效。任何结果都不会写出运行 Stevin 的机器名或本地路径。

测试入口为 `services/gateway/tests/test_stevin_mcp.py`（桥接服务对接伪造的 `stevin-mcp`）、
`packages/mcp-sources/src/stevin.test.ts`（manifest、输入边界与结果标准化），以及 API 旅程
`test/api/stevin-source.mjs`（自有的伪造 Stevin 和脚本化模型，覆盖会话启用、权限决定和 Stevin 停止的情形）。

## 7. 下载与 PDF 抽取

检索和文件传输是不同动作：

1. MCP 查询或 prepare 工具返回 `ArtifactCandidate`，不下载文件。
2. Agent 下一步调用 `artifact_download`；主循环等待下载进入终态。
3. 下载成功后，Agent 在新的模型回合调用 `paper_extract_pdf`。
4. 抽取任务完成后，Agent 根据文本路径、manifest 和警告继续推理。

同一模型回合中的多个独立工具并行执行，主循环等待全部结束。下载及其依赖的抽取不能放在同一回合；
首期不提供工具 DAG 或 `dependsOn` 接口。

## 8. 审计与引用

每次 MCP 调用保存请求、原始响应和规范化响应的 CAS 引用，并记录 source、tool、尝试次数、缓存命中、
权限授权、许可证和错误。记录与候选文件必须保持 source/identifier/citation 身份一致，URL 必须使用
HTTPS 且命中来源 manifest 的 host 白名单。

数据库记录、论文摘要和已抽取全文具有不同 `contentScope`；只有 `paper_extract_pdf` 成功后才能声称读取
了全文。Claim/Evidence 评审只消费受治理的 MCP 调用或可追溯执行结果。

## 9. UI 状态

本轮以后端为主，只提供基础 Artifact 下载候选、任务状态、取消/重试视图，并显示 MCP Invocation
审计数量。旧 Connector 搜索/导入入口已移除，避免调用已删除接口或绕过治理链路。Source、Tool、
Invocation、ExtractionJob 和权限管理的完整 UI 尚未实现。

危险动作默认逐次审批；Allow same type 创建 Session 级 Grant，并立即放行当前审批队列中的同类动作，Always allow
按动作追加 Authorization 而不创建通配 Grant。并发卡片彼此独立。
