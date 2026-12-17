# 用户反馈功能 — 部署与点验手册

本手册覆盖「用户反馈功能」上线前的两件手工事项：

1. 部署 Cloudflare Worker（`packages/feedback-worker`）并在控制台配置变量、密钥与 KV 绑定
2. 在两个前端（Linux Web 端 + Windows 桌面端）点验反馈提交，核对回执码与 GitHub issue

## 架构速览

| 组件 | 作用 |
| --- | --- |
| `packages/operational-logging` | 共享契约：payload 构建、脱敏、回执码、端点常量、校验、图片校验；`feedback-client` 子路径还共享两端的草稿/历史存储、打开钩子和提交请求 |
| `packages/feedback-worker` | Cloudflare Worker：每仓库一个 SQLite Durable Object 原子预留去重/限流/配额，保留旧 KV 回执，Origin 白名单、CORS，中转成私有 GitHub issue，并把截图写入仓库 |
| `apps/web` | **Linux Web 端**（旧界面，改指 `apps/web/dist` 时加载） |
| `apps/desktop` | **桌面端**新工作台（默认根路径 `apps/desktop/dist`，也是打包 renderer 载荷） |
| `application`（sd-shell） | Electron 外壳，拉起后端栈并加载 UI |
| `services/launcher` | 后端栈入口，4310 服务 UI、4410 服务控制 API |

> `apps/desktop` 是默认前端：API 的 `SCIENCE_AGENT_WEB_DIR` 默认 `apps/desktop/dist`，打包后的桌面端也在 `application/src/bootstrap.ts` 显式指向它；改指 `apps/web/dist` 仍可加载旧 Web 界面。两端反馈功能均已实现。

> **并发额度由持久协调器预留。** 同一仓库的所有 Worker 都使用同一个命名的 SQLite Durable Object。短事务先写 pending 回执并预留日配额、installId 日额度和 IP 小时额度，再执行 GitHub HTTP 请求；重复请求不会再次扣额度或上传截图。已完成的重复提交返回 `409` 和原回执，正在处理的重复提交返回 `503 processing` 和同一回执。计数包含已创建及尚未确认结果的预留。

> **不能将未知结果当作安全重试。** GitHub 响应丢失、5xx 或协调器提交结果失败时，上游可能已经创建 issue。保留原回执、截图和额度，后续相同报告不再次 POST；已标记未知的回执返回 `503 delivery_unverified`。这些预留不会随普通去重 TTL 自动释放，也不会因 Worker 重启而消失。明确拒绝创建的 4xx（408 除外）会清理本次截图并退回预留。该协议不承诺 GitHub 一般意义上的 exactly-once。

已完成回执到达去重 TTL 后，由 Durable Object 原生 alarm 清理；计数到达原有窗口 TTL 且没有未确认预留时才可清理。每次 alarm 最多扫描 128 条持久记录，分页游标与扫描期间新完成请求的清理通知都保存在 SQLite 中。pending/unverified 回执及它们引用的计数不因时间过期而删除，避免清理动作重新放出未知 issue 所占的额度。

---

## 一、部署 Worker

### 前置条件

- 一个 Cloudflare 账号
- 一个**私有** GitHub 仓库 `sciencediscovery-feedback`
- 一份 **fine-grained PAT**，仅授权该仓库：
  - `Issues → Read and write`（创建 issue）
  - `Contents → Read and write`（把截图写入 `feedback-images/`）
- 该仓库已建好以下 issue 标签：`kind:bug`、`kind:idea`、`kind:other`、`needs-triage`，以及联系方式会用到的 `contact:email`、`contact:github`。创建 issue 时一并附带标签，**缺任何一个 GitHub 都会返回 422**；Worker 遇到 422 会自动去掉标签重试一次，反馈不会丢，但 issue 会缺标签、需要人工补。仓库 Settings → Labels 里逐个新建即可。

### 从旧 KV 写入实现升级

先停止旧版本所有入口接收新反馈，等待已接收的 GitHub 请求结束。对结果未知的旧请求先按原回执核对 issue 和截图；不能只确认旧 Worker 不在运行就假设请求从未创建 issue。选择停写之后的下一个 UTC 日期，写入 `FEEDBACK_LEGACY_DRAINED_BEFORE`。在该日期开始前，新版本保持 503，避免在旧 KV 尚未收敛或旧配额日仍有写入时清零计数。

部署时一并创建 `FEEDBACK_COORDINATOR` 绑定和 `feedback-coordinator-v1` 的 `new_sqlite_classes` migration；保留原 `FEEDBACK_KV` namespace。不能把绑定省略后降级成无协调的旧写入逻辑，缺绑定会返回 503。首次全新仓库、确认没有旧写入方时，可设置当天 UTC 日期。上线过的 migration tag 不应改写，后续变更添加新 tag。

旧 KV 仍提供历史回执查询，以及首次预留某个计数键时的保守下限；新回执和计数写入 Durable Object，不再回写 KV。不要在历史回执保留期内删除旧 namespace，也不要让旧版本与新版本并行写入。

对 `processing` 长期不结束或 `delivery_unverified` 的回执，应在受控维护流程里按回执核对 GitHub issue 与 `feedback-images/<回执>/`。确认已经创建时，将原记录完成为 committed，并原子扣除其 `counterKeys` 对应计数的 `unresolvedCount`，保留已创建的 `count`；确认没有创建时，才可原子退还其预留并清除该记录。维护完成后应安排清理 alarm。当前没有公开的 HTTP 重置接口；禁止仅凭超时删除预留或直接重发 POST。

### 所有可配置项都在 Cloudflare 控制台

仓库里的 `wrangler.toml` 保留 Worker 名称、入口、兼容日期、可观测性、旧 KV 绑定，以及 `FEEDBACK_COORDINATOR` Durable Object 绑定和首次 SQLite migration。限额与目标仓库必须配置在：

> Cloudflare Dashboard → Workers & Pages → `sciencediscovery-feedback` → Settings → Variables and Secrets

| 变量 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `REPO_OWNER` | 文本 | 是 | 反馈 issue 所在仓库的 owner |
| `REPO_NAME` | 文本 | 是 | 反馈 issue 所在仓库名（通常 `sciencediscovery-feedback`） |
| `INSTALL_DAILY_LIMIT` | 文本（正整数） | 否 | 同一 installId 每日最多提交次数，缺省 `5` |
| `IP_HOURLY_LIMIT` | 文本（正整数） | 否 | 同一 IP 每小时最多提交次数，缺省 `10` |
| `DAILY_ISSUE_LIMIT` | 文本（正整数） | 是 | 所有来源每日最多创建 issue 数（总护栏），例如 `200` |
| `DEDUP_TTL_SECONDS` | 文本（正整数，≥60） | 否 | 去重记录保留秒数（KV 要求 ≥60），缺省 `604800`（7 天） |
| `RECEIPT_TTL_SECONDS` | 文本（正整数，≥60） | 否 | 回执→issue 映射保留秒数，缺省 `7776000`（90 天）；去重记录过期后，状态查询仍靠它 |
| `STATUS_IP_HOURLY_LIMIT` | 文本（正整数） | 否 | 同一 IP 每小时状态查询次数，缺省 `60` |
| `FOLLOWUP_INSTALL_DAILY_LIMIT` | 文本（正整数） | 否 | 同一 installId 每日补充信息次数，缺省 `10` |
| `FOLLOWUP_IP_HOURLY_LIMIT` | 文本（正整数） | 否 | 同一 IP 每小时补充信息次数，缺省 `20` |
| `FEEDBACK_LEGACY_DRAINED_BEFORE` | 文本（UTC `YYYY-MM-DD`） | 是 | 运营确认旧 KV 写入方已在该 UTC 日开始前停写且请求已排空；该日期前新入口返回 503 |
| `PUBLIC_NOTE_AUTHORS` | 文本 | 否 | 额外受信的评论作者登录名，逗号分隔、大小写不敏感；`OWNER`/`MEMBER`/`COLLABORATOR` 始终受信，bot 需要列在这里（如 `sciencediscovery-bot[bot]`），否则它的 `public-note` 评论不会返回给应用 |
| `ALLOWED_ORIGINS` | 文本 | 否 | 追加放行的 Origin，逗号分隔；本地 5173/5174/4310 已内置 |
| `GITHUB_TOKEN` | Secret | 是 | 上面的 fine-grained PAT，**只能**放 Secret |

`INSTALL_DAILY_LIMIT`、`IP_HOURLY_LIMIT`、`DEDUP_TTL_SECONDS` 缺省时使用它们原先在 `wrangler.toml` 里的值，避免一次没带变量的部署让所有反馈变成 503。`REPO_OWNER`、`REPO_NAME`、`DAILY_ISSUE_LIMIT` 没有兜底：缺失，或任何变量写了非法值（非正整数、TTL <60），Worker 都会返回 `503 {"error":"misconfigured"}`，并在 `wrangler tail` 里打印缺失的变量名，避免“带着没人选过的限额悄悄上线”。

`wrangler.toml` 里的 `keep_vars = true` 不能删。没有它时，`wrangler deploy` 会把「配置文件里没写 `[vars]`」理解成「删掉全部变量」，于是一次普通部署就会清空上面这些控制台变量，Worker 随即变成 503 `misconfigured`。它只保留「部署那一刻 Worker 上已有的变量」：变量已经丢了的话，先按上表补回来再部署。Secret 与 KV 绑定不受该行为影响。

### 步骤（在仓库根 `E:\MyCode\sciencediscovery` 下执行）

1. 登录 Cloudflare 并创建 KV namespace，拿到 id：

   ```powershell
   npx wrangler login
   cd packages/feedback-worker
   npx wrangler kv namespace create FEEDBACK_KV
   # 输出形如 { id = "0123abcd..." }，记下 id
   ```

2. 把 id 填进 `packages/feedback-worker/wrangler.toml` 已有的 `[[kv_namespaces]]` 段（`binding = "FEEDBACK_KV"`）。也可以改用 Dashboard 的 KV 绑定，二选一。

3. 构建共享层（Worker 依赖 `@sciencediscovery/operational-logging/feedback` 的运行时 `dist/feedback.js`）：

   ```powershell
   pnpm --filter @sciencediscovery/operational-logging build
   ```

4. 按上表在 Dashboard 添加变量，并写入 GitHub token：

   ```powershell
   npx wrangler secret put GITHUB_TOKEN
   # 回车后粘贴 PAT
   ```

5. 部署：

   ```powershell
   npx wrangler deploy
   ```

6. 端到端验证（不必等前端，直接打 Worker）。

   > 地址格式是 `<Worker 名>.<workers.dev 子域名>.workers.dev`。本项目的值是
   > `https://sciencediscovery-feedback.sciencediscovery.workers.dev`，与
   > `packages/operational-logging/src/feedback.ts` 的 `FEEDBACK_ENDPOINT` 必须一致。

   ```powershell
   curl.exe -X POST "https://sciencediscovery-feedback.sciencediscovery.workers.dev/api/feedback" -H "Content-Type: application/json" -H "Origin: http://localhost:5173" -d "{\"v\":1,\"kind\":\"bug\",\"title\":\"deploy smoke test\",\"body\":\"This is a real smoke test feedback sent after deployment.\",\"clientTs\":\"2026-11-04T00:00:00.000Z\"}"
   ```

   > 上面刻意写成**单行**、正文用 ASCII：多行反引号续行在 PowerShell 里粘贴容易失效，
   中文正文可能被本地代码页改写。若连不上，尝试加代理 `--proxy http://127.0.0.1:7890`。

   期望 `201` + `{"receipt":"FB-XXXX-XXXX",...}`；错误会返回 `{error,...}`。

---

## 二、截图上传

- 反馈对话框右下角的「上传图片」按钮可选本地图片，最多 8 张。客户端先压缩（最长边 1600px、WebP，必要时逐级降质/缩小），再以 Base64 随文字一起提交，**原图不会离开浏览器**。
- 单张压缩后 ≤ 2 MB，整个请求 ≤ 24 MiB（8 张满配 Base64 约 21.4 MiB）。超限会先被客户端拦下（`too_large`），Worker 再做一次同样的校验。
- Worker 通过 GitHub Contents API 把图片写到目标仓库的 `feedback-images/<回执码>/<序号>.<png|jpg|webp>`，文件名与用户选择的文件名无关；用户填写的文件名只作为 issue 正文里的说明文字。
- 图片上传失败不会丢掉反馈：issue 仍会创建，正文「截图」一节会标注哪些图片上传失败，原因只记录在 `wrangler tail`。如果 issue 本身创建失败，Worker 会尽力删除本次已上传的图片，避免重试时在仓库里留下孤儿文件。
- 隐私提示：截图会进入私有仓库的历史（即使日后删除文件也仍可从提交历史恢复），并且对仓库协作者可见。反馈对话框里应提示用户先遮挡敏感信息。

---

## 三、本地点验

### Web 端（Linux）

1. 起后端：

   ```powershell
   pnpm dev
   # = pnpm --filter @sciencediscovery/api dev（tsx watch，起控制 API）
   ```

   需要完整栈（runner/memory-graph 等）时用 `pnpm server`（bash 脚本，Windows 需 Git Bash/WSL）。

2. 起前端（另开终端）：

   ```powershell
   pnpm --filter @sciencediscovery/web dev
   # 浏览器开 http://localhost:5173（/api、/health 已代理到 4310）
   ```

3. 登录 → 侧栏底部「反馈」→ 填写提交 → 记录回执码。可选附图后再提交，确认 issue 正文出现截图。

### 桌面端（Windows）

**A. 轻量点验（先做，验证 renderer 反馈流程即可）**

```powershell
pnpm --filter @sciencediscovery/desktop build      # -> apps/desktop/dist
$env:SCIENCE_AGENT_WEB_DIR="apps/desktop/dist"
pnpm start                                          # 起栈并让 4310 服务 desktop
# 浏览器开 http://localhost:4310
# 或用纯前端热更：pnpm --filter @sciencediscovery/desktop dev  # 5174，代理到 4310
```

**B. 真实 Electron 外壳**

```powershell
cd application
pnpm install
pnpm start        # = node scripts/build.mjs && electron .
```

它会自己拉起后端栈并 `loadURL`；首次走数据目录/模型向导（可用 `SD_SHELL_UI_URL` / `SD_SHELL_TOKEN` 跳过）。

### 核对回执码 + GitHub issue

- 前端：提交成功后显示回执码，历史记录里也留一份。
- GitHub：私有仓库 `sciencediscovery-feedback` 的 Issues 中出现标题 `[FB-XXXX-XXXX] <你的标题>`，正文含回执码/类型/版本/系统/语言/install Id/诊断/截图/联系方式（联系方式单独标注「私有，勿外传」）。
- 图片：仓库内出现 `feedback-images/FB-XXXX-XXXX/1.png` 等文件；issue 正文用 raw 链接内嵌。

---

## 端口与 Origin 白名单速查

默认端口（epoch 0）：

| 端口 | 服务 |
| --- | --- |
| 4310 | Web UI（adapter） |
| 4311 | runner |
| 4410 | 控制 API（health + Bearer） |
| 4313 | evolve |
| 17674 | memory-graph |

Worker 默认放行的 Origin（`DEFAULT_ALLOWED_ORIGINS`）：

```text
http://127.0.0.1:4310   http://localhost:4310
http://127.0.0.1:5173   http://localhost:5173
http://127.0.0.1:5174   http://localhost:5174
```

> 桌面端 Electron 无 `Origin` 头会被放行；只有部署到公网域名时才需用 `ALLOWED_ORIGINS` 追加。

---

## 故障排查

| 状态码 | 含义 | 排查方向 |
| --- | --- | --- |
| 503 + `{"error":"misconfigured"}` | 控制台配置缺失/非法 | `wrangler tail` 会打印缺失的变量名；按上表补齐后重新部署。若变量原本配过、只是刚部署完就 503，多半是 `keep_vars` 被删所致 |
| 502 | GitHub 调用失败 | `REPO_OWNER`/`REPO_NAME` 错误、PAT 缺 `issues:write` 或 `contents:write`、仓库不存在 |
| 403 | Origin 被拒 | 来源不在 `DEFAULT_ALLOWED_ORIGINS` 且未配置 `ALLOWED_ORIGINS` |
| 409 | 重复提交 | `DEDUP_TTL_SECONDS` 内相同 `installId + kind + body + 图片内容` 已提交过，返回原回执码 |
| 429 | 限流 | 超过 `INSTALL_DAILY_LIMIT`（按 installId）或 `IP_HOURLY_LIMIT`（按 IP） |
| 503 + `{"error":"unavailable"}` | 每日 issue 配额耗尽 | `DAILY_ISSUE_LIMIT` 已达上限 |
| 413 | 体积超限 | 请求体超过 `FEEDBACK_MAX_BYTES`（24 MiB）；单图 ≤2 MB 由共享校验拦截 |
| 400 | 字段校验失败 | `body` 需 ≥10 字符，`title` ≤120，`kind` 合法，图片 MIME/Base64 合法等 |

---

## 处理进展查询（`GET /api/feedback/status`）

提交成功后 Worker 会在 KV 写入 `receipt:<回执码>` → `{ issueNumber, installIdHash, createdAt }`，保留 `RECEIPT_TTL_SECONDS`（缺省 90 天）。客户端查询时同时带上回执码与本机 `installId`；两者匹配才返回状态，否则一律 404，不区分“不存在”和“不是你的”。

```text
GET /api/feedback/status?receipt=FB-XXXX-XXXX&installId=<本机 id>
200 { receipt, status, result?, updatedAt }
400 invalid (fields.receipt / fields.installId) / 404 no_record / 429 rate_limited / 502 upstream_failed / 503 misconfigured
```

`status` 取值与工单标签的对应关系：

| 私有仓 issue 的标签/状态 | 返回值 |
| --- | --- |
| `feedback:resolved` | `resolved` |
| `feedback:declined` | `declined` |
| `feedback:in-progress` | `in-progress` |
| open，无上述标签 | `received` |
| closed，无上述标签 | `closed`（只表示已关闭，不等于已完成） |

**对外处理结果**只从 issue body 里这一段读取，且上限 500 字；正文、评论、截图、联系方式永远不会出现在响应里：

```text
<!-- sd-feedback:public-result:start -->
已修复，请更新到最新版本后重试。
<!-- sd-feedback:public-result:end -->
```

维护者在私有仓维护 `feedback:in-progress` / `feedback:resolved` / `feedback:declined` 三个标签即可；标签不存在时 Worker 不报错，按表回退。隐私边界：回执码 40 bit 可被转发，所以查询必须匹配 `installId`，并按 `STATUS_IP_HOURLY_LIMIT` 限流；不要把工单正文复制进结果块。

---

## 补充信息接口（`POST /api/feedback/follow-up`）

用户在「我的反馈」里对同一条反馈追加说明，不会新建 issue，也不会换回执码。

```text
POST /api/feedback/follow-up
{ "v": 1, "receipt": "FB-XXXX-XXXX", "installId": "...", "body": "...", "meta": {...}, "images": [...], "clientTs": "..." }
201 { receipt, commentId, createdAt }
400 invalid / 404 no_record / 409 duplicate (with commentId when already committed) / 413 too_large / 429 rate_limited / 502 upstream_failed / 503 processing|delivery_unverified|unavailable
```

- 回执码 + installId 必须匹配；否则 404（和状态查询一样，不区分“不存在”和“不是你的”）。
- 评论正文以 `<!-- sd-feedback:user-reply -->` 开头，bot 据此识别为用户补充。
- 图片写到 `feedback-images/<回执码>/followup-<时间>-<install hash 前 8 位>/`，不会覆盖原始截图。
- 去重键独立于首次提交（`followup:<hash>`，保留 `DEDUP_TTL_SECONDS`），同一内容重复提交返回 409 并带上原 `commentId`；客户端把它当成成功（幂等重放）。
- 503 的 `misconfigured` 表示还没开始投递；`unavailable`（包括协调器调用失败或响应读不到）是**未知**：评论可能尚未创建，也可能已经提交但 Worker 没读到结果。客户端按 `unavailable` 处理，可以安全重试——重试会返回 409 `commentId`（已提交）或 503 `processing`（仍在处理），不会重复追加评论。
- 预约、去重和限流都走 `FeedbackCoordinator` 的原子存储：并发双击只会产生一条评论；5xx/丢响应会留下 `unverified` 记录，重试返回 503 `delivery_unverified`，不会追加第二条评论，也不会删除已上传的截图。
- 限流使用 `FOLLOWUP_INSTALL_DAILY_LIMIT` 与 `FOLLOWUP_IP_HOURLY_LIMIT`，与提交、状态查询分开计数。
- 评论正文在 Worker 侧再做一次 `redactFeedbackText`，即使调用方漏了脱敏也不会把 key/token/家目录带进仓库。
## 对外评论与主仓链接（合同基线；bot 接入后如需调整走新 PR）

> 这一节的 marker、作者白名单和 20 KB 上限是当前基线。feedback 仓的 bot 接入后如格式不符，按新 PR 调整本节与 `operational-logging/src/feedback.ts` 中的常量。

状态响应在原有 `receipt / status / result / updatedAt` 基础上增加：

```json
{
  "notes": [
    { "id": "123", "body": "请补充复现步骤。", "createdAt": "2026-12-09T10:00:00Z" }
  ],
  "issueUrl": "https://github.com/openJiuwen-ai/sciencediscovery/issues/123"
}
```

- `notes`：只包含带 `<!-- sd-feedback:public-note -->` 标记、且作者是以下之一；每次返回当前完整集合（上限 100 条）：
  - 私有仓里 `OWNER` / `MEMBER` / `COLLABORATOR` 的评论；
  - 环境变量 `PUBLIC_NOTE_AUTHORS` 中列出的登录名（逗号分隔，用于 bot）。
  未标记评论、外部作者评论一律不返回。返回的正文会去掉其中所有 HTML 注释（包括标记本身和发帖平台追加的内部标记），只留给人看的文字。单条超过 20 KB 目前会跳过（不截断），后续改为 Worker 代理的文档下载。
- `issueUrl`：从 feedback issue body 的 `<!-- sd-feedback:main-issue -->` 块中提取，只接受 `https://github.com/<owner>/<repo>/issues/<n>`。同步任务负责写入该块。
- **每次读取都返回当前全部对外评论**（GitHub comments 单页最多 100 条，正文合计最多 256 KB）。客户端用返回的集合替换本地 `notes`：维护者去掉标记或删除评论后，下一次读取里就不再有它。`notes` 缺失表示评论读取失败（保留本地副本）；`notes: []` 表示当前没有对外评论。超过字节预算时优先保留**最新**的评论，并置 `notesTruncated: true`（更旧的评论被省略）；超过 100 条评论需要分页，另行补。
- 没有 KV 游标写入：静默轮询不会产生额外写。
- 评论读取失败不会影响状态返回（状态仍 200，只是没有 `notes`）。
