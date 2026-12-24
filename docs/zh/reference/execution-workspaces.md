# Shell、环境与 Workspace

运行命令时，命令会在一个受管的运行端（Runner）中执行；所选的软件环境（Environment）提供 Python、R
等工具。运行中创建和保存的文件位于工作区（Workspace），工作区与软件环境不是同一对象。本文讲用户可见
的执行行为；Runner 内部与沙箱设计见[沙箱执行](../developer-docs/sandbox-execution.md)。

| 对象 | 身份与生命周期 |
|---|---|
| Runner | 已注册的本地、经 SSH 隧道或直接连接的受管执行端；命令在 Linux/macOS/Windows 上分别经过 Bubblewrap/Seatbelt/AppContainer 沙箱，沙箱无法启动时退回无沙箱直接执行并在设置页提示 |
| Workspace | 一个 Agent 实例在一个 Runner 上使用的持久文件夹；Session 主 Agent 和每个子 Agent 各有独立根目录 |
| Environment | 在 Runner 内按 ID 选择、解析为最新版本的受管环境，可同时安装 Python 和 R |
| Revision | 记录包状态与来源，不是可选择执行的历史环境副本 |
| Execution | 一条可持久保存、且独立于请求它的模型回合的命令记录；停止该 run（或其所属子 Agent）会取消它的非终态执行 |
| Transfer | 显式发起的文件复制操作，将已提交源快照中的文件映射到目标 Workspace |

## 执行与观察

统一使用 `run_shell`，通过 `command` 或 `scriptPath` 二选一传入命令，可选 `runner_id`、`environment_id`。`scriptPath` 仅接受 Bash 脚本并以 `/usr/bin/bash` 执行；Python 和 R 脚本通过 `command` 指定显式解释器，例如 `command="python -m module"`、`command="python analysis.py"`、`command="Rscript analysis.R"`。每次都从 Workspace 根目录启动新进程，`cd`、`export` 和解释器内存不跨调用保留；本期不提供 Notebook。

前台 `wait_ms` 是等待响应的预算，默认 10 秒、最多 30 秒，不是杀进程的超时。到期返回仍在运行的 Execution ID；`background: true` 在接受任务后立即返回。`execution_status`、`execution_logs`、`execution_cancel` 不另起 Shell、不取 Workspace 写锁。执行在显式取消、用户停止启动它的 run 或子 Agent、所属 Agent/Session 销毁时停止；终态必须等进程清理和文件版本提交。停止 run 会取消它（及其子 Agent）启动的全部非终态执行（包括 `background: true` 提交），并压制这些执行的完成通知，使其不会唤醒新 run 或回答下一条用户消息。

会话的 **轨迹** 标签页展示工具调用、执行、日志、复制与系统提醒。`unknown` 表示最终结果尚未确认，例如响应丢失或 API 重启，并不证明命令没运行；先检查 Runner 状态，再决定是否主动重试。Runner 已接受命令后，API 查询状态时遇到短暂错误会继续用原 Execution ID 查询，不重新提交命令。连续 5 次可重试的状态查询失败也会使结果保持 `unknown`；中间查询成功则重新计数。

### 读懂已结束的执行

三个字段回答三个不同的问题，彼此不能互相替代：

| 字段 | 回答的问题 | 命令以 7 退出时 |
|---|---|---|
| `state` | 执行是否以已发布的结果结束？ | `completed` |
| `outcome` | 命令自己的退出说明了什么？ | `command-failed` |
| 溯源记录中的 `status` | 这条执行在溯源上算成功吗？ | `failed` |

对记录了 `outcome` 的执行，`state: "failed"` 表示它结束时没有已发布的结果：要么什么都没跑（提交被拒、沙箱没能启动、配额超限），要么结果没能提交。有两种形态仍会在 `state: "failed"` 下带着结果，所以在下"什么都没跑"的结论之前，先看 `outcome` 和结果本身。在 `outcome` 字段出现之前写入的记录，把跑过且非零退出的命令记为 `state: "failed"`，退出码和 stderr 都在结果里，应读作 `command-failed`。进程退出后结果没能提交的执行，记为 `state: "failed"` + `outcome: "infrastructure-failed"`，记录上仍带着结果。非零退出码是命令自己的判定，不是 Runner 的失败，所以记为 `completed` + `outcome: "command-failed"`；退出码和 stderr 都在结果里，这次工具调用也不会被报成错误。要区分"命令失败"和"执行坏了"，看 `outcome`。当命令以 0 退出、但沙箱拒绝了至少一个外部主机时，它是 `network-denied`；被取消停止时是 `cancelled`。只有 `command-failed` 可以从检查点续跑，其余结果都没有留下可恢复的检查点。

## 文件归因

同一 Workspace 同时只允许一个写入者，Shell、编辑、上传、复制、删除与恢复共用边界。并行写入使用独立 Workspace。读取与复制使用已提交快照，不把后台命令的半成品作为输入。命令完成清理并提交文件快照后才会报告成功。文件、日志和执行记录会分别保留，便于之后追溯；迟到的记录更新不会替换最新保存的文件。

`workspace_transfer` 可发现有权访问的 Workspace，显式启动、查询、列出和取消复制。记录源快照和逐文件结果；部分失败或取消保留已提交文件，传输字节数不等于发布成功。本地↔远端、主↔子交接使用同一机制，不自动镜像、不重放交接。仅本地所属 Workspace 中的文件可以声明 Artifact；远端产物必须先显式复制回本地，复制本身也不会自动声明 Artifact。

## 导入任务数据

任务数据使用 Workspace 相对路径。Linux 沙箱将 Session 工作区挂载到 `/workspace`，宿主上的
`/workspace/NatureBench/data` 在沙箱中指向另一个位置；指向宿主绝对路径的软链不会授予目标访问权。
执行用户代码前，Runner 会在实际沙箱中检查工作区软链，目标不存在或不可读时明确报错，指出软链路径
并提示如何导入数据。复用已有内核时也会重新检查。

请上传真实文件，或由操作人员在 Runner 宿主侧先将真实数据复制进工作区目录。例如复制到
`<session-workspace>/nb_data/`，删除原来的外部软链，然后直接使用 `nb_data/`，或创建
`naturebench_data -> nb_data` 这样的相对软链。产品不会自动复制外部软链的目标。
`workspace_transfer` 用于受管 Workspace 之间的文件复制，不导入任意宿主目录。
修正数据后重新执行计算并核对真实产物，不应以合成数据替代被阻塞的数据。

### 读取沙箱外的宿主路径（只读授权）

数据已经在宿主机上（如 `/HyperAI-Data/.../报告.md`）且不便复制时，可直接在对话中告诉
Agent 该路径。沙箱默认看不到它（挂载白名单隔离）；Agent 会调用
`request_directory_access` 申请**只读**挂载：对话权限卡显示具体路径与用途，用户批准或
拒绝。批准后 Agent 在下一次 `run_shell` 中携带一次性令牌，该次执行的沙箱即以只读方式挂载
该目录：文件可读、写操作直接失败（EROFS）。需要修改的内容应先复制进工作区。

- 授权按路径精确匹配：批准的是用户确认的那一条（或几条，一次声明）绝对路径，不自动扩展
  到父目录、不含通配。沙箱在**批准的路径位置**可读该目录（即便批准路径是宿主 symlink，
  读到的是其 canonical 目标，而位置仍是用户批准的那条路径）。Linux 用 bind 把目标挂到该
  路径；macOS Seatbelt 没有 bind 能力，因此同时授权「批准路径」与「canonical 目标」两条
  读路径，两个平台保持同一套「按批准时的写法可读」的承诺。
- 全放行（Full access / `always_allow`）模式**也不会**跳过目录授权卡：每一次只读目录授权
  都必须由用户在对话中确认。目录卡片也是唯一不提供「允许同类操作」的卡片——卡片上不给、
  web/桌面端的回答按钮不给、决策接口也不接受：每个目录授权都绑定其卡片上的具体路径与一次
  性令牌，matching grant 会对用户没看过卡片的请求回答「哪些路径」。
- 令牌一次性，仅当次执行、当前 Agent、当前 Runner 有效；拒绝则路径保持不可见，Agent 会
  明确报告读取被阻塞。
- 不提供读写挂载：需要写宿主时走 `request_direct_execution` 的显式直连授权。
- 持久会话（`persistent` 内核/Shell）不接受一次性目录令牌；目录授权对临时执行生效。
- **适用范围（Agent 发起的授权）：Runner 服务账号的整个 home 树（及其任何父目录）不可授权。**
  这是为实验室服务器设计的边界：该账号持有 SSH 密钥、云凭据、Agent socket 等，一次授权绝不能把
  home 整棵树（包括 `.ssh`）暴露给沙箱。`request_directory_access` 当前不提供 home 子目录例外，
  因为可以放行哪些子目录需要一份会过时的凭据黑名单（`.ssh`、`.aws`、`.gnupg`、
  `~/Library/Keychains`、`.netrc`……漏一项就等于泄漏一把凭据）。桌面场景请让 Agent 请求的数据目录
  放在 home 之外的数据盘（如 `/Volumes/...`、`/data/...`），或先复制进工作区。输入框中由用户显式
  选择的本地文件/文件夹是另一条用户发起路径，有单独且更窄的 home 规则，见下一节。
- 细节（校验、敏感根及其子目录拒绝、Epoch 快照语义）见开发者文档《沙箱执行》3.1.5。

### 在输入框中选择的本地文件与文件夹（只读 Session 挂载）

用户在输入框的**文件**/**文件夹**选择器中选择本地路径后，它只作为只读上下文引用记录，**不会复制**
到会话工作区。发送时 API 会校验该路径（批准时的写法及其 canonical 目标），并以只读挂载加入 Session
的 Permission Epoch：

- 在支持沙箱的本机 Runner 上，选中的文件或文件夹以只读方式挂载在批准路径位置；写操作会被拒绝
  （Linux 上为 EROFS，macOS Seatbelt 上为只读路径）。Windows 没有操作系统级沙箱，桌面端会明确提示
  无法强制只读。
- 挂载属于 Session 级，会跨多次发送累积（最多 16 个不同条目，按路径去重；已挂载文件夹内的文件会
  并入该文件夹）。从输入框移除 chip 不会撤销已经加入的挂载，后续 Epoch 轮转也会保留它们。
- 与 Agent 发起的 `request_directory_access` 不同，用户显式选择的路径可以位于 home 下，但 home
  目录本身、其祖先目录，以及 schema 包列出的敏感凭据子树（`~/.ssh`、`~/.gnupg`、`~/.aws`、
  `~/.azure`、`~/.kube`、`~/.docker`、`~/.config/gcloud`、`~/.config/gh`、`~/.netrc`、
  `~/.git-credentials`、`~/.npmrc`、`~/.pypirc`、`~/Library/Keychains`）都会被拒绝，这些凭据子树的
  任何祖先目录（例如 `~/.config` 或 `~/Library`）也会被拒绝。
- 只有本机 Runner 会收到这些文件/文件夹挂载；远端 Runner 仍只收到不带 `kind` 的 D1 ticket 挂载，
  收不到用户本地上下文路径，API 在派发前会将其过滤掉。

细节（校验、敏感根、Epoch 原子性与远端过滤）见开发者文档《沙箱执行》。

## 环境管理

用 `environment_create`、`environment_install`、`environment_uninstall` 管理依赖。创建时的语言只是初始工具；之后可用 conda 增加 Python 或 R，再在同一环境用 pip、CRAN/Bioconductor 安装包。更新在原前缀进行，不为每个 Revision clone 环境；执行按环境 ID 使用最新版并记录实际 Revision。历史重建不开放给 Agent。

沙箱把受管前缀只读挂载。Prompt 提示使用环境管理工具，不拦截或自动改写 Shell 包管理命令。长任务使用环境时与更新协调，避免执行途中看到半更新的依赖。

## 完成、提醒与停止

任务完成后，空闲的所属 Agent 开新回合，忙碌时通知留在持久队列。所属 Agent 已经通过工具调用读到的结果（前台 `run_shell` 等到了终态，或对已结束的执行调用 `execution_status` / `execution_logs`）会在那一刻标记为已读，不再开新回合；只有它没看过的结果（`background: true` 提交、等待用尽、提醒到期）才会唤醒它。子 Agent 用原 ID、原上下文、原 Workspace 续跑，不把通知转给主 Agent；唤醒回合也不会改写子 Agent 原任务的终态。`timer_create` 的 `after_ms` 与带时区的 `at` 二选一；`timer_list`、`timer_cancel` 查询和取消一次性提醒。关联 `execution_id` 后，完成事件取消尚未触发的提醒。提醒只投递文本，不执行命令、不取 Workspace 写锁；不提供循环定时器。

Stop 关闭对应唤醒门；Session Stop 和 Archive 关闭整个 Session 门并取消待触发定时器。Stop 还会取消被停止 run 的非终态执行并压制它们的完成通知；其他 run 的执行结果和通知照常保留。用户新请求恢复 Session，汇总主 Agent 未读通知但不重放命令；被单独停止的子 Agent 需要用户显式 Resume。恢复归档本身不重开自动化，旧定时器不会复活。

运行在模型声明产物之前被取消或失败时，对话里会列出工作区（名称与大小）。列表与完成事件一样有界（最多 500 个文件），在运行结束时扫描；到达该上限时，提示会说工作区中“至少有”这么多文件。运行写入的每个文件都保留自己的发布操作；导入文件会标注为已导入，服务端拒绝将其发布。是否发布由用户决定，停止本身不会自动声明任何产物。

发布时的产生 run 取自该文件最新的工作区修订记录，而不是打开提示的这次运行：列表是整个工作区，可能包含上传文件或更早运行的产出。读取该修订前会先核对文件当前的大小与修改时间，因此之后被改写的内容不会算到写旧内容的 run 名下。若最新修订记录了某个 Session run，版本就记在该 run 名下，即使读者是在之后某次取消的提示里点击的。最新修订没有记录 Session run 时，才回退到提示所属的 run：包括没有任何执行记录的文件（例如写入在记录前被中断），以及产生者本身不是 Session run 的文件（例如论文分析任务 id，或以 `system` 记录的传输）。导入文件（上传、MCP 下载、远端计算结果）不通过这条路径发布：它们在到达时已登记产物，不会把某个 run 记为作者。发布创建新产物时，其 `originMeta` 会记录 `publishedBy: reader` 和读者发起发布时所属的 run；`origin` 仍为 `llm_declared`（评审工作流依赖该来源），因此读者发布的产物仍和以前一样是评审候选。若产物已存在，读者追加版本时保留该产物原有的 `originMeta`，这次读者操作不会被记录在其中（按版本记录需要新增 schema 字段）。
