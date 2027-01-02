# REST API 参考

本页记录当前 Desktop 客户端 使用的关键 HTTP 接口，内容来自 `services/api/src/http/index.ts` 与 `packages/schema/src/` 的类型。接口当前没有版本前缀或独立稳定性承诺；仓库内路由和共享 schema 是事实源。面向外部集成时，应固定所使用的 ScienceDiscovery 提交或 Release，并在升级时重新核对。

## 地址、认证与通用响应

- 本地模式默认基址与绑定地址：`http://127.0.0.1:4310`。
- Docker 默认发布地址：`http://127.0.0.1:4310`。
- 使用 JiuwenSwarm 后端时，`:4310` 是 adapter 对外入口，产品路由转发到 `:4410` 的 API；带令牌的 `GET /agent/info` 可查看 executor 与网关连通性。使用 Hyperbot（Docker 与官方 0.4.x 发行包的默认后端）或 native 时，API 直接监听 `:4310`。详见 [Agent 后端](agent-backends.md)。
- `GET /health` 与 `GET /api/health` 无需认证。
- MCP OAuth 浏览器回调 `GET /api/mcp/oauth/callback` 不使用本地 bearer token，而是校验待处理的一次性 OAuth state，并通过 PKCE 交换授权码。
- 其他 `/api/*` 请求必须携带 `Authorization: Bearer <SCIENCE_AGENT_AUTH_TOKEN>`。没有默认 token：该变量未设置时，服务端在首次启动生成本地服务访问令牌，打印 `Open to sign in` 链接与令牌，并保存在 `<数据目录>/secrets/auth-token`。
- JSON 客户端应发送 `Content-Type: application/json`；服务端对通用 JSON body 设置 1,500,000 bytes 上限。工作区上传使用 multipart 及独立配额。
- JSON 错误至少包含 `{"error":"..."}`；部分业务错误还可包含 `code` 或 `details`。

通用状态码来自当前路由与错误映射：

| 状态码 | 当前语义 |
|---|---|
| `200` | 查询、更新、删除或取消成功 |
| `201` | Project、Session、Run、代理记录或上传等资源创建成功 |
| `400` | 已识别的输入错误、无效 JSON 或非法查询参数 |
| `401` | 缺少或错误的 bearer token |
| `404` | 路由或目标资源不存在 |
| `409` | 资源冲突、只读 Session，或资源仍被引用/正在运行 |
| `413` | JSON/multipart body、单文件或工作区超出对应配额 |
| `415` | 不支持的媒体类型 |
| `500` | 未分类的服务端错误；响应不会返回内部异常细节 |

## 健康检查

```bash
curl -fsS http://127.0.0.1:4310/health
```

未携带有效 bearer token 时，`/health` 和 `/api/health` 返回 HTTP `200`，仅包含 `{"service":"sciencediscovery-api","liveness":"ok"}`；Runner 仅返回 `{"status":"ok"}`。公开响应只表示进程存活，不探测依赖。公开的 API 响应体只带 `liveness`，不带 `status`：认证响应里的 `status` 由 Runner 推导而来，因此只认 `status: "ok"` 的读取方读到的一定是已授权的详情。

携带有效 token 时，API 返回以下部署详情：

```bash
curl -fsS -H "authorization: Bearer $TOKEN" http://127.0.0.1:4310/health
```

```json
{
  "memoryGraph": "disabled",
  "milestone": "M4",
  "runner": { "status": "ok" },
  "service": "sciencediscovery-api",
  "status": "ok",
  "workspace": {
    "maxFileBytes": 1073741824,
    "maxRequestBytes": 10737418240,
    "maxWorkspaceBytes": 10737418240
  }
}
```

`runner` 的完整字段由 Runner 健康响应决定；Runner 不可用时 API 返回 `status: "degraded"` 和 `runner.status: "unavailable"`，HTTP 状态仍为 `200`。`workspace.maxFileBytes` 与 `maxRequestBytes` 是上传入口配额，`maxWorkspaceBytes` 是 Runner 工作区配额；输出限制不在此响应中，层级见[配置参考](configuration.md#配额层级)。

## Project 与 Session

以下是创建和浏览主流程所需的接口：

| 方法与路径 | 请求 | 成功响应 |
|---|---|---|
| `GET /api/projects` | 无 | `200`，`Project[]` |
| `POST /api/projects` | `CreateProjectRequest` | `201`，Project 字段位于根，同时含 `project` 与自动创建的 `firstSession` |
| `PATCH /api/projects/:projectId` | `{"name":"新名称"}` | `200`，更新后的 `Project` |
| `GET /api/projects/:projectId/sessions?state=active|archived|all` | 无 | `200`，`Session[]`；`state` 默认 `active` |
| `POST /api/projects/:projectId/sessions` | `CreateSessionRequest` | `201`，创建后的 `Session` |
| `GET /api/sessions/:sessionId/thinking-controls` | 无 | `200`，`SessionThinkingControls`：Session 生效模型接受的 `modes` 与 `efforts`，与输入框提供的选项一致 |
| `GET /api/sessions/:sessionId/files` | 无 | `200`，工作区文件数组（根目录和浅层文件优先）；超过 500 个文件被扫描上限截断时响应带 `X-Workspace-Files-Truncated: true` 头 |
| `POST /api/sessions/:sessionId/workspace/upload?conflict=reject|overwrite|rename` | multipart `file` 字段 | `201`，`WorkspaceUploadResult` |
| `POST /api/sessions/:sessionId/workspace/artifacts` | `{"path":"stats.csv","runId":"<提示所属的 run>"}` | `201`，`ScientificArtifact` 与新的 `ScientificArtifactVersion`；`turnId` 取该文件最新修订记录里的 run；仅当该修订没有记录 Session run（写入被中断，或产生者是论文分析任务 id、`system` 传输等）时回退到 `runId`，已知真实产生者时版本以其名义出现在 `artifact-outputs`。导入文件（上传、MCP 下载、远端计算）返回 `409 WORKSPACE_FILE_NOT_RUN_OUTPUT` |

最小 Project 请求：

```bash
curl -X POST http://127.0.0.1:4310/api/projects \
  -H "Authorization: Bearer ${SCIENCE_AGENT_AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"name":"Research plan"}'
```

`CreateProjectRequest` 的字段是 `name: string` 与可选 `settingsOverrides`。`CreateSessionRequest` 可包含 `title`、`modelId`、`settingsOverrides`、`approvalMode`、`reviewMode`、`reviewCriteria` 和 `specialistId`；可选字段的精确类型见 `packages/schema/src/session.ts`。

删除 Project 或 Session 不是无请求体的 DELETE：客户端应先查询对应的 `.../deletion-impact`，再把服务端给出的 `targetId` 作为 `confirmationId` 提交。若目标含活跃运行或确认值不匹配，删除会失败。

## Run 与事件

| 方法与路径 | 请求/查询 | 成功响应 |
|---|---|---|
| `GET /api/sessions/:sessionId/runs` | 无 | `200`，`SessionRun[]` |
| `POST /api/sessions/:sessionId/runs` | `SendMessageRequest` | `201`，排队后的 `SessionRun` |
| `GET /api/sessions/:sessionId/runs/:runId` | 无 | `200`，`SessionRun` |
| `GET /api/sessions/:sessionId/runs/:runId/events?after=0` | `Accept: application/json` 或 `text/event-stream` | `200`，事件数组或 SSE；`after` 必须是非负数 |
| `POST /api/sessions/:sessionId/runs/:runId/cancel` | 无 | `200`，取消结果 |
| `POST /api/sessions/:sessionId/runs/:runId/send-now` | 无 | `200`，该 `SessionRun`；不存在 `404`，只读会话 `409` |
| `GET /api/sessions/:sessionId/artifacts` | 无 | `200`，Session Artifact 数组 |

最小 Run 请求只要求 `content`：

```json
{
  "content": "概括当前研究目标，并给出下一步分析计划"
}
```

`SendMessageRequest` 还可包含 `annotationIds`、`references`、`webForceRefresh` 和 `uiLocale`（`"zh-CN"` 或 `"en"`，其他值返回 `400`）。`uiLocale` 是桌面端界面语言，在请求未显式指定报告语言时决定报告语言。`SessionRun.status` 当前可能为 `queued`、`running`、`blocked`、`completed`、`failed`、`cancelled` 或 `interrupted`。

停止（`POST /api/sessions/:sessionId/runs/current/cancel`）只取消当前 `running`/`blocked` 的运行：后面的 `queued` 消息留在队列中保持 `queued`，不会自动开始执行；队列空闲时停止只停住队列（返回 `{ "cancelled": false, "sessionId": "..." }`），不改动任何等待行。停住期间（`SessionDetail.queuePaused === true`）再发一条消息会直接发送并立即执行（该运行标为 `directSend: true`），不排到旧队列后面，旧等待行继续停住。`POST /api/sessions/:sessionId/runs/:runId/send-now` 是桌面端队列行「立即发送」在停住空闲时使用的接口：只把目标等待行标为 `directSend: true` 并立即调度，其余等待行保持停住；对非等待行幂等返回该行。停止与 `send-now` 都不撤回已写进对话的消息，被直接发送的消息只回答一次。队列随会话持久化，重启后停住状态仍生效。

## 手写与草图

输入框的画板使用以下接口；参见[手写与草图](../core/handwriting.md)。

| 方法与路径 | 请求/查询 | 成功 |
|---|---|---|
| `GET /api/ink` | 无 | `200`，`InkStatus`：`available`、可选的 `profiles`，以及未安装时说明原因的 `why` |
| `POST /api/sessions/:sessionId/ink/read` | `InkReadRequest` | `200`，`InkReading`；模型的回答无法读出时为 `ok: false` 并附 `why` |

`InkReadRequest` 为 `{ modelId, profile?, items?, language?, source }`，其中 `language`（`zh-CN` 或 `en`）是描述图和书写条目所用的语言， `source` 是 `{ kind: "strokes", strokes }`（最多 400 笔、每笔 4000 个点、总计 40 000 个点；每个点为 `[x, y, pressure, tiltX, tiltY, dt]`），或 `{ kind: "workspace-file", path }`（Session 工作区内不超过 5 MB 的 PNG 或 JPEG）。所选模型必须标记为可读取图像（`vision`）且已保存密钥。拒绝时附带 `code`：`400 INK_REQUEST_INVALID`；`404 INK_MODEL_NOT_FOUND` 或 `INK_FILE_NOT_FOUND`；`409 INK_MODEL_NOT_VISION`、`INK_MODEL_NO_TOKEN` 或 `INK_BUSY`（每个 Session 同时只识别一项）；`413 INK_IMAGE_TOO_LARGE`；`502 INK_WORKER_FAILED`；`503 INK_UNAVAILABLE`（未安装识别库）；`504 INK_TIMEOUT`（两分钟）。模型消耗记入该 Session 的用量，类型为 `ink-reading`。

## 演进搜索

`/evolve-design` 运行的只读视图，以及停止一次运行、从失败运行自己持久化的目标重试。新的搜索通常由 Agent 通过 `create_evolve_run` 工具发起，不经由本 API。参见[程序演进](../core/evolve.md)。

| 方法与路径 | 请求/查询 | 成功 |
|---|---|---|
| `GET /api/evolve/runs` | 无 | `200`，演进运行数组 |
| `GET /api/evolve/runs/:runId/events?after=0` | `after` 为非负游标 | `200`，事件数组或 SSE；用最后看到的游标续传 |
| `GET /api/evolve/runs/:runId/candidates/:codeHash` | 无 | `200`，候选源码及其分数 |
| `POST /api/evolve/runs/:runId/stop` | 无 | `200`，停止结果 |
| `POST /api/evolve/runs/:runId/retry` | 无；仅限可写 Session 中 `failed` 的运行 | `201`，复用已存目标的新运行；运行未失败、Session 只读或已有搜索在运行时返回 `409`；持久化目标损坏或不完整（例如缺少 `goal.scorecard.criteria`）时返回 `422` 和 `EVOLVE_RUN_RECORD_INVALID` |

## 全局搜索

`GET /api/search` 是全库搜索的唯一入口，Desktop 侧栏的搜索框使用此入口。

| 方法与路径 | 请求/查询 | 成功响应 |
|---|---|---|
| `GET /api/search` | `q`（查询词，空则列出全部）、`limit`（默认 20，上限 250）、`offset`（默认 0） | `200`，`WorkbenchSearchResponse` |

响应结构：

```json
{
  "hasMore": false,
  "limit": 20,
  "offset": 0,
  "total": 3,
  "results": [
    {
      "detail": "晶体材料研究 · run",
      "id": "artifact:6f1c…",
      "kind": "artifact",
      "label": "运行记录.md",
      "path": "运行记录.md",
      "projectId": "…",
      "projectName": "晶体材料研究",
      "sessionId": "…",
      "sessionTitle": "晶体结构分析",
      "snippet": "膜压升到 8%",
      "updatedAt": "2026-12-07T08:43:29.000Z"
    }
  ]
}
```

`id` 按类型加前缀（`project:`、`session:`、`artifact:`），调用动作时取冒号后的裸 id；`kind` 决定分组与图标；`detail` 是给客户端自己排版的一行说明，`label` 才是条目本身的名字。

### 匹配范围

| 类型 | 命中的字段 |
|---|---|
| Project | 项目名 |
| Session（名称命中） | 标题、项目名、Session id |
| Session（正文命中） | 最近活跃的 200 个会话里消息正文的匹配行 |
| Artifact（名称命中） | 文件名、标题、创建者 Session 的标题、项目名 |
| Artifact（正文命中） | 最新版本里的匹配行（文本类产物） |

`q` 会去掉首尾空白并截断到 200 字符。`q` 为空时只列出名称，不读任何正文；`q` 恰好等于某个 Session id 时按「打开这个会话」处理，同样不读正文。

### 可选字段 `snippet`

内容命中的行内片段，带省略号，用于显示「为什么会命中」。Session 正文命中和 Artifact 正文命中都带它；只按名称命中的结果没有这个字段。旧客户端忽略它也不受影响。

### 可选字段 `contentUnsearchable`

只出现在 Artifact 的**名称命中**上：当这次查询本来会读正文、而这个产物的正文读不了时，给出原因，客户端据此说明「有名字命中的结果，但正文没有检索」。取值与判定（`services/api/src/search/searchability.ts`）一致：

| 取值 | 含义 |
|---|---|
| `binary` | 类型是图片、音视频、字体、压缩包、PDF、Office 文档等，不是文本 |
| `not_text` | 类型与扩展名都没说它是文本，不做猜测（避免把二进制当 UTF-8 读） |
| `too_large` | 是文本，但超过单文件 2 MB 上限 |

正文是文本（或小于上限）时该字段缺失：那只是「名称命中」，不是「读不了」。空查询或调用方没有传 CAS 读取器时也不会出现。

### 预算

搜索是查询时惰性扫描，不建索引，所以四处都有上限，超出的部分只按名称命中：

| 预算 | 上限 |
|---|---|
| 单产物正文 | 2 MB（`MAX_SEARCHABLE_ARTIFACT_BYTES`） |
| 单次查询打开的产物 | 200 个 |
| 单次查询产物字节 | 16 MB |
| 单会话扫描的消息 | 500 条、2M 字符，从最新往回 |
| 单次查询会话正文 | 8 MB 序列化字节 |
| 单次查询为名称命中查「为什么不可检索」的目录读取 | 200 次 |

### 客户端行为

桌面端在结果行下方另起一行显示 `snippet`（会话与产物同样处理）；`contentUnsearchable` 则显示为灰色说明，例如「内容不可检索（二进制文件）」。点击产物结果会打开它所在的 Session 并打开该产物文档，打开行为与改动前一致。

这些字段都是增量：`hasMore` / `limit` / `offset` / `total` 的语义、分页边界和排序规则没有变化。

## 自定义 MCP 服务器与 Inspector

界面操作见[配置自定义 MCP](../advanced-setup/configure-custom-mcp.md)。路由位于 `services/api/src/http/custom-mcp.ts`，请求和响应类型位于 `packages/schema/src/custom-mcp.ts`。下表接口均需本地服务访问令牌（Bearer token）。

| 方法与路径 | 请求 | 响应 |
|---|---|---|
| `GET /api/mcp/servers` | 无 | `200`，`CustomMcpServerDetails[]` |
| `POST /api/mcp/servers` | 服务器配置 | `201`，`CustomMcpServerDetails` |
| `PUT /api/mcp/servers/:id` | 完整更新配置，不是局部 PATCH | `200`，`CustomMcpServerDetails` |
| `DELETE /api/mcp/servers/:id` | 无 | `200`，`{"deleted":true}`；清理配置引用和本地 OAuth 凭据 |
| `POST /api/mcp/servers/import` | `{"mcpServers":{"名称":{...}}}` | `201`，导入的 `CustomMcpServerDetails[]`；整批校验，导入项默认停用 |
| `POST /api/mcp/servers/:id/test` | 无 | `200`，包含发现的 `tools` 和可选 `error` 的详情；可探测停用服务器，不自动启用 |
| `POST /api/mcp/servers/:id/inspect` | `{"sessionId":"...","toolName":"...","input":{...}}` | `200`，`McpInspectorResult`，含 `ok`、`invocationId`、`durationMs`，以及可选 `raw`、`result`、`error` |
| `POST /api/mcp/servers/:id/oauth/start` | `{"redirectUrl":"http://127.0.0.1:4310/api/mcp/oauth/callback"}` | `200`，`{authorizationUrl, expiresAt}`；回调必须与浏览器访问的应用同源 |
| `POST /api/mcp/servers/:id/oauth/cancel` | 无 | `200`，`{"ok":true}`；取消本地待处理授权流程 |
| `POST /api/mcp/servers/:id/oauth/clear` | 无 | `200`，`{"ok":true}`；清除本地凭据并重新探测服务器 |

服务器 ID 为 `custom-` 加 12 位十六进制字符。最多保存 50 台自定义服务器，名称不区分大小写且不能重复。最小停用 HTTP 配置示例：

```json
{
  "name": "Research tools",
  "transport": "http",
  "url": "https://mcp.example.com/mcp",
  "enabled": false,
  "timeoutSeconds": 60,
  "authMode": "headers",
  "headers": {}
}
```

`transport` 为 `stdio`、`http` 或 `sse`。STDIO 使用 `command`、`args`、`cwd`、`env`，HTTP/SSE 使用 `url`、`headers`。`timeoutSeconds` 默认 60，必须为 1-600 的整数。OAuth 模式接受 `oauth: {clientId, clientSecret, scope, clientMetadataUrl}`，不能同时配置手动 Authorization 请求头。示例 URL 是占位地址，不可直接用于连接。

响应中的 `env`、`headers` 只返回键名和值为 `null` 的映射，不返回秘密值。更新时，`null` **只保留同名 key 的旧值**；字符串（包括 `""`）替换旧值，省略映射中的 key 表示删除。因此重命名必须明确提供新值，对原本不存在的 key 传 `null` 会失败。界面对已保存键名的重命名要求重新填写值，未填时阻止保存。OAuth 的 `clientSecret: null` 同样保留已保存的值；详情不会返回 access/refresh token。

连接失败可能通过 HTTP `200` 测试结果内的 `error` 返回。进入治理链路后的 Inspector 失败返回 `ok: false`；无效输入或调用记录建立前的错误可能返回 `400`，服务器不存在返回 `404`。不能只根据 HTTP 成功判断工具成功。Inspector 要求服务器已启用、Session 存在且工具已被发现；手动调用会记录审计，但不会替该 Session 的 Agent 启用连接器。

### OAuth 浏览器回调

| 方法与路径 | 查询参数 | 响应 |
|---|---|---|
| `GET /api/mcp/oauth/callback` | 待处理的 `state` 与 `code`，或服务商 `error` | HTML 完成页：成功 `200`，state 无效/过期、拒绝授权或交换失败为 `400` |

这是上述本地 bearer 认证的例外，不是通用免认证配置接口。OAuth state 一次性使用，10 分钟过期；回调必须来自通过认证的 start 接口发起的流程。清除本地授权不等于撤销服务商端授权。远程 OAuth 端点要求 HTTPS，本机回环 HTTP 可用于开发。

## 代理配置

以下接口均需 bearer 认证。配置步骤与凭据注意事项见[配置网络代理](../advanced-setup/configure-network-proxy.md)。

| 方法与路径 | 请求 | 成功响应 |
|---|---|---|
| `GET /api/proxy/settings` | 无 | `200`，`{defaultPolicy, servers}`；认证设置响应会包含可用的完整代理 URL |
| `PUT /api/proxy/settings` | `{"defaultPolicy":"none"}` 或 `proxy:<id>` | `200`，更新后的设置 |
| `POST /api/proxy/test` | `{mode: "environment" \| "direct" \| "url", url?, noProxy?}` | 下载源连通性诊断；不保存设置 |
| `POST /api/proxy/servers` | `{name, kind, url?}` | `201`，创建后的代理记录 |
| `PUT /api/proxy/servers/:id` | `{name?, kind?, url?}` | `200`，更新后的代理记录 |
| `DELETE /api/proxy/servers/:id` | 无 | `200`，`{"deleted":"<id>"}`；仍被引用时为 `409` |
| `GET /api/mcp/proxy-policies` | 无 | `200`，`{"policies":{...}}` |
| `PUT /api/mcp/proxy-policies` | `{"policies":{"server-id":"inherit|none|proxy:<id>"}}` | `200`，规范化后的策略 map |

`GET/PUT /api/proxy/settings` 还支持可选的 `noProxy`（逗号分隔的绕过代理主机）；传空值会清除已保存的列表，重新采用进程环境变量里的 `NO_PROXY`。环境变量摘要会隐藏代理凭据。

`kind` 只能是 `custom_url`、`environment` 或 `system`；`custom_url` 创建时必须提供 `url`。示例：

```bash
curl -H "Authorization: Bearer ${SCIENCE_AGENT_AUTH_TOKEN}" \
  http://127.0.0.1:4310/api/proxy/settings

curl -X POST http://127.0.0.1:4310/api/proxy/servers \
  -H "Authorization: Bearer ${SCIENCE_AGENT_AUTH_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"name":"Corporate proxy","kind":"custom_url","url":"http://proxy.company.example:8080"}'
```

不要把真实代理凭据写入文档、脚本或 shell history。认证设置接口会按当前产品设计返回完整 URL，因此应按凭据管理界面保护 bearer token 和浏览器会话。
