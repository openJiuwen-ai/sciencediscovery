# CLI 参考

本文记录 ScienceDiscovery 单文件启动器与本地源码模式的命令行行为。部署步骤见[部署指南](../getting-started/deployment.md)。

## 命令

```text
ScienceDiscovery serve [选项]        启动 Desktop 客户端、控制 API 和沙箱 Runner
ScienceDiscovery run [输入] [选项]    作为命令行客户端连接一个已运行的 serve，执行 Agent 任务
ScienceDiscovery extract --to <目录>  只解包内嵌运行时，不启动
ScienceDiscovery update [选项]        检查并安装更新（Linux 二进制）
ScienceDiscovery version             打印版本及内置 Node / CPython / micromamba 版本
ScienceDiscovery help                显示帮助
```

本地源码模式没有 `ScienceDiscovery` 单文件。对应的 CLI 客户端入口是：

```bash
node services/launcher/dist/main.js run ...
```

## `serve`

常用选项：

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `--data-dir <路径>` | `./.sciencediscovery-data` | 运行时数据目录 |
| `--host <地址>` | `127.0.0.1` | Desktop 客户端 / API 绑定地址 |
| `--port <端口>` | `4310` | Desktop 客户端 / API 端口 |
| `--runner-port <端口>` | `4311` | Runner 端口，仅回环 |
| `--env-file <路径>` | — | 启动前读取 `KEY=VALUE`；已存在的环境变量优先 |
| `--bwrap <路径>` | PATH 中的 `bwrap` | Bubblewrap 可执行文件 |
| `--skip-sandbox-check` | 关 | 缺少 Bubblewrap 时仍启动 UI；沙箱执行不可用 |
| `--seatbelt <路径>` | `/usr/bin/sandbox-exec` | macOS Seatbelt 启动器 |
| `--sandbox-provider <p>` | `auto` | `auto`、`bubblewrap` 或 `seatbelt` |
| `--no-scientific-envs` | 关 | 不初始化托管科学环境 |
| `--jiuwenswarm` | 关 | 使用内嵌的 JiuwenSwarm 运行时（覆盖包默认后端） |
| `--hyperbot` | 关 | 使用 Hyperbot（包内嵌 Hyperbot 时随包启动；覆盖包默认后端） |
| `--no-jiuwenswarm` | 关 | 使用原生 Agent loop；等价于 `SCIENCE_AGENT_EXECUTOR=native` |

不指定 `--jiuwenswarm`、`--hyperbot` 或 `--no-jiuwenswarm` 时，使用包声明的默认后端（官方 0.4.x 安装包与 Linux 二进制为 Hyperbot）；本地源码由 `scripts/start-stack.sh` 启动时也默认使用 Hyperbot。完整环境变量、端口与存储布局见[配置参考](configuration.md)。

API 与 Runner 默认只监听回环。确需对外暴露 API 时，应先更换 `SCIENCE_AGENT_AUTH_TOKEN`，并只在受保护网络中显式设置 `--host 0.0.0.0`。

## `run`

`run` 是已运行 `serve` 的命令行前端。它适合直接从终端执行任务，或把任务接入脚本和管道。

先启动服务：

```bash
./ScienceDiscovery serve
```

再在另一个终端运行：

```bash
./ScienceDiscovery run "分析当前工作区里的 CSV，并生成报告"
```

默认连接 `http://127.0.0.1:4310`，并从与 `serve` 相同的 `--data-dir` 中读取认证令牌。只要两者使用同一个数据目录，通常无需显式传 token。

Agent 生成的文件位于：

```text
<data-dir>/projects/<project-id>/sessions/<session-id>/workspace/
```

它们不写入当前 shell 工作目录。

### 交互模式

直接在终端运行时默认使用 text 模式：

- 最终答案写 stdout；
- 进度写 stderr；
- 权限请求以交互选择呈现。

### 非交互模式

通过管道或脚本运行时默认使用 JSONL 输出。非交互环境无法回答权限卡片，因此必须传入 `--auto-approve`（或 `--approval always_allow`），否则任务会拒绝启动。自动批准作用于本次运行所在会话的工具操作；沙箱失效后直接在主机上执行仍须明确同意，因此请求这类执行的非交互运行会停下等待。

如果只想把答案写入文件，请显式选择 text 输出：

```bash
./ScienceDiscovery run --auto-approve --output text "用一段话解释 p 值能说明什么、不能说明什么" > answer.md
```

精确选项以当前版本的：

```bash
./ScienceDiscovery run --help
```

为准。

### 最终回复与终止原因

JSONL 模式下最后一行是 `result` 记录。其中两个字段供程序评分或归档答案使用，其余字段供人阅读。

| 字段 | 含义 |
| --- | --- |
| `stopReason` | 任务为何结束，取值 `completed`、`no_answer`、`token_truncated`、`turn_limit`、`failure`、`timeout`、`cancelled` 之一。请直接读取该字段，不要解析提示文案。 |
| `finalReply` | 主 Agent 的最终回复：**仅最后一个模型轮次**的文本；该轮没有文本时为 `null`。之前的轮次、工具输出和思考过程都不会混入。 |
| `content` | 整个任务所有助手文本拼接而成，仅供展示。模型先建议 A、调用工具后改选 B 时，这里两者都有；模型没有作答时，这里是一条系统提示。不要用它评分。 |

Issue 中要求的两种输出形态：

模型先建议 A、调用工具后改选 B：

```json
{"type":"result","status":"completed","stopReason":"completed","finalReply":"我选择 B。","content":"我建议 A。我选择 B。","error":null}
```

任务结束但模型没有给出回复：

```json
{"type":"result","status":"completed","stopReason":"no_answer","finalReply":null,"content":"The run completed without a text response.","error":null}
```

`stopReason` 来自终止事件（`run.completed`、`run.failed` 或 `run.cancelled`）。`timeout` 由 CLI 在任务超出 `--timeout` 时写入；失败的任务在 `error` 中保留更细的错误码，同时 `stopReason` 为 `failure`；达到模型轮次上限的任务报告 `turn_limit`。使用 Native 执行器时，被 Token 上限截断的轮次会在同一轮内续写，因此续写成功的回复为 `completed`。模型未完成的回复（被输出上限截断且没有执行器续写成功）在 `run.failed` 上报告 `token_truncated`，并在 `finalReply` 中携带目前已产出的回复文本；`no_answer` 表示任务结束时没有任何回复。
### 无需预先启动服务

在准备好的沙箱里，没有人先启动 `serve`。加上 `--serve` 后，当 `--host`/`--port` 上没有服务应答时，`run` 会自行启动控制 API，并在退出前将其停止：

```bash
./ScienceDiscovery run --serve --auto-approve --output jsonl "总结 paper.pdf 的方法部分"
```

`--serve` 只启动 Agent 运行所在的 API，不启动沙箱 Runner 以及 `serve` 会拉起的其他服务，因此该模式下无法执行需要 Runner 的工具。若已有服务在监听，`--serve` 不会干预，行为与普通 `run` 相同。被启动的 API 把自身日志写到 stderr，stdout 始终保持每行一个 JSON 对象。

API 入口按以下顺序查找：`SCIENCE_AGENT_API_ENTRYPOINT`，其次是 launcher 为本次调用解析到的运行时 payload（单文件二进制的形态），最后是已构建的源码目录中的 `services/api/dist/server.js`。被启动的 API 与发起它的 `run` 使用同一个 `--data-dir`，因此也使用同一个认证令牌。

被启动的 API 的工作目录与 `serve` 或 `scripts/start-stack.mjs` 启动它时一致：payload 的应用根目录，源码目录下则是仓库根目录。API 就在这个目录下查找 `extensions_config.json` 与 `services/gateway/.venv`，因此源码目录的默认 MCP 服务器无需额外配置即可加载。打包的 payload 两者都没有，`--serve` 会像 `serve` 一样把 payload 自带的 Python 解释器交给 API（payload 带首次启动引导时先执行引导），其 MCP 工具同样无需额外配置即可使用。已经导出的 `SCIENCE_AGENT_EXTENSIONS_CONFIG_PATH` 或 `SCIENCE_AGENT_GATEWAY_PYTHON_PATH` 原样透传；导出了解释器路径时不再执行引导。

每一条退出路径都会停止被启动的 API：任务正常完成、建项目/建会话阶段的请求失败或被拒绝、API 仍在启动时收到 Ctrl-C 或 SIGTERM、任务执行中，以及等待取消确认期间。在 `jsonl` 输出中，准备阶段的失败是一条 `error` 记录（后端自己的错误码，或 `SETUP_ERROR`）并以退出码 1 结束；任务开始前收到中断，是一条 code 为 `INTERRUPTED` 的 `error` 记录并以退出码 130（SIGINT）或 143（SIGTERM）结束。若中断到达时任务已经创建，`run` 会先按下文「确认任务已经停止」所述流程请求后端取消，该 `INTERRUPTED` 记录随之带上 `stopConfirmed`、`finalStatus`，未确认时再带上 `stopConfirmReason`，与 `result` 记录一致。健康探测若一直得不到应答，5 秒后放弃；收到信号则立即结束。

### 确认任务已经停止

`--timeout` 到期或进程收到 Ctrl-C 后，`run` 会请求后端取消，然后等待后端报告任务已进入终态。终态之后，后端不会再为该任务发起任何推理请求。此时 `result` 记录会多出三个字段：

| 字段 | 含义 |
| --- | --- |
| `stopConfirmed` | 后端报告了终态为 `true`；在确认窗口内未报告则为 `false` |
| `finalStatus` | 后端报告的终态（`cancelled`、`completed`、`failed` 或 `interrupted`），否则为 `null` |
| `stopConfirmReason` | 仅在 `stopConfirmed` 为 `false` 时出现：放弃等待的原因（与上文的 `stopReason`——任务为何结束——不是同一个字段） |

```json
{"type":"result","runId":"…","sessionId":"…","status":"timed_out","stopReason":"timeout","stopConfirmed":true,"finalStatus":"cancelled"}
```

任务未被取消时，这些字段不会出现。`run` 最多等待 10 秒以获取确认；退出码不取决于确认结果，因此需要确认任务不再发起推理请求的调用方应读取 `stopConfirmed`，而不是退出码。

### 思考与推理力度

`--thinking` 与 `--effort` 设置本次运行所用模型的思考方式。与 `--model` 一样，选择会保存在本次运行所在的会话上。

| 选项 | 效果 |
| --- | --- |
| `--thinking off` | 关闭思考 |
| `--thinking auto` | 由模型默认决定 |
| `--thinking on` | 开启思考，沿用会话当前的力度 |
| `--effort <level>` | 以 `low`、`medium`、`high`、`xhigh` 或 `max` 力度思考，等同于同时开启 `--thinking on` |

可接受的取值与输入框为该模型提供的选项完全一致。检查发生在 `--model` 生效之后、保存任何设置和启动运行之前。模型不接受的取值会让命令以退出码 1 失败，并列出该模型实际接受的取值；JSONL 模式下这条信息是一行 `"code": "THINKING_NOT_ACCEPTED"` 的 `error`。这包括模型没有对应档位的力度、不能关闭思考的模型上的 `off`，以及没有思考控制字段的模型上的任一选项。`--effort` 与 `--thinking off` 或 `--thinking auto` 同时给出属于自相矛盾，会被拒绝。两个选项都不给时，会话的思考设置保持不变。

比较不同力度时，对同一任务每档运行一次：

```bash
for level in high max; do
  ./ScienceDiscovery run --auto-approve --output text --effort "$level" "总结这个数据集" > "answer-$level.md"
done
```

每次运行生效的思考方式记录在 `GET /api/sessions/:sessionId/runs/:runId` 的 `settingsSnapshot.thinkingMode` 与 `settingsSnapshot.thinkingEffort` 中；力度只在模式为 `enabled` 时生效。Reviewer 可以有自己的力度，它属于设置而不是 `run` 选项，见[按角色的思考力度](runtime-behavior.md#按角色的思考力度)。

### 让训练网关能够区分模型调用

`--no-auxiliary-calls` 与 `--model-retries` 让一次运行可以安全地经由强化学习网关录制：网关必须为每个 turn 只奖励一个答案，并可能排除所有不属于 Agent 自身推理的调用。

| 选项 | 作用 |
| --- | --- |
| `--no-auxiliary-calls` | 本次运行不发起标题生成与上下文压缩调用，会话保留本地生成的临时标题。 |
| `--model-retries <n>` | 每个模型 turn 的重发次数，取值 `0` 到 `5`，在所有可能重发的层之间合并计数：传输层对连接中断、`429` 或 `5xx` 的自身重试、空终轮的重放，以及流中断后的重放。`0` 表示连接中断时直接失败而不重发。不给出该选项时使用部署默认值 `SCIENCE_AGENT_LLM_MAX_RETRIES`。 |

每个发往上游的模型请求都带有 `x-sd-request-purpose`，取值为 `main`（Agent 自身的 turn）、`title`、`compaction` 或 `probe`（连接检查）之一。辅助请求（`title`、`compaction`、`probe`）还会在 OpenAI 兼容协议的请求体中以 `metadata.sd_purpose` 回显同一取值，让只读请求体的网关也能看到；`main` 请求则通过该 header 以及不携带这一 metadata 来识别。`main` 请求带有 `x-request-id`：每个模型 turn 一个新 id，同一 turn 的每次重发（包括流中断后的重放）都复用同一 id，已经记录过该 id 对应答案的网关可以据此丢弃重发结果。使用 `--no-auxiliary-calls` 时，标题生成与上下文压缩在所有支持该策略的执行器上都不会发起上游请求（见下文）。取值超出 `0` 到 `5` 会在创建运行之前使命令失败。

当任何层都不会再重发该 turn 时——预算已用尽，或网关因该 turn 已产生可见输出、或已达流重放上限而放弃重放——模型网关对该请求返回不可重试的 `400`（`retry-budget-exhausted`）而不是 `5xx`，这样 Agent 侧客户端不会以新的预算发起新请求、重发本次运行明确要求不重发的 turn。已开始的流若中途失败，其错误事件中带有同一错误码。

**Hyperbot 的 fixed 路由不支持这两个选项。** 当执行器为 Hyperbot 且未设置 `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN` 时，模型调用经由 Hyperbot 宿主执行，宿主按自身部署设置重试，本地网关看不到本次运行的策略。在该路由上，`run` 会在创建运行之前以 `400` 拒绝 `--model-retries` 或 `--no-auxiliary-calls`。Hyperbot 的 gateway 路由（设置了 `SCIENCE_AGENT_HYPERBOT_GATEWAY_TOKEN`）与 JiuwenSwarm 均会执行这两项约束。

不用 CLI 也能设置同一策略：在 JSON 输入对象或 `POST /api/sessions/:sessionId/runs` 的请求体中传入 `modelCallPolicy`，形如 `{ "disableAuxiliaryCalls": true, "modelRequestRetries": 0 }`。CLI 选项优先于输入对象；未知字段或越界取值会得到 `400`，运行会把实际生效的策略记录在 `modelCallPolicy` 中。
### 按运行约束 Agent 行为

四个选项只约束本次运行的主 Agent，不修改会话或服务设置。它们随运行请求的 `agentLimits` 发送并冻结在运行记录上，因此同一会话的下一次运行仍按会话默认值启动（默认行为不变）。

| 选项 | 作用 |
| --- | --- |
| `--max-turns <n>` | 模型轮数达到 `n`（`1`–`128`）后停止本次运行，运行以 `turn-limit` 码失败 |
| `--allowed-tools <a,b>` | 只向模型提供这些工具（逗号分隔，精确名称） |
| `--no-subagents` | 不提供子 Agent 工具（`task`、`list_specialists`、`propose_remote_job`） |
| `--no-human-input` | 从不等待权限卡片：需要卡片的能力立即被拒绝；非交互运行不再需要 `--auto-approve` |

达到 `--max-turns` 上限的运行以 `failed` 结束，并在 `run.failed` 事件上带 `errorCode: "turn-limit"`。执行器无法满足的约束会在运行启动前以 HTTP 400 拒绝（例如 JiuwenSwarm 执行器上的 `--max-turns`，或 Hyperbot 固定路由上的 `--allowed-tools`）。

### 本地源码模式

本地源码模式通过：

```bash
node services/launcher/dist/main.js run ...
```

连接由 `start-stack.sh` 启动的服务，地址与数据目录规则与单文件模式相同。

### Docker

`docker compose up` 启动内置 Hyperbot，API 直接监听容器端口 `4310`。在 Compose 的 `.env` 中设置 `SCIENCE_AGENT_EXECUTOR=jiuwenswarm` 可切换到 JiuwenSwarm。客户端仍连接发布端口，由 adapter 在容器内的 `4310` 接收请求并转发给 `4410` 上的 API。

容器内不需要运行 `run`。若希望从宿主 CLI 连接 Docker 中的服务，可让客户端指向相同发布端口，并使用 Docker bind mount 对应的数据目录或显式 token。

## `extract`

```bash
./ScienceDiscovery extract --to <目录>
```

只解包单文件中内嵌的运行时，不启动任何服务。该命令主要用于调试、检查发行包或提前准备运行环境。

## `update`

```bash
./ScienceDiscovery update [--channel release|daily] [--check] [--json] [--data-dir <目录>]
```

仅 Linux 单文件二进制提供：检查并安装较新构建。`--channel` 选择 `release`（默认）或 `daily`，选择会保存到 `<data-dir>/update-channel` 供后续不带该选项的更新沿用；`--check` 只报告是否有更新，不下载或替换；`--json` 输出机器可读结果。其他平台请从[官网下载页](https://sciencediscoveryai.com/)或 Releases 重新安装。

## `version`

```bash
./ScienceDiscovery version
```

用于查看 ScienceDiscovery 构建版本以及随包运行时版本。构建标识的生成规则见[二进制打包与发行](../developer-docs/binary-packaging.md)。
