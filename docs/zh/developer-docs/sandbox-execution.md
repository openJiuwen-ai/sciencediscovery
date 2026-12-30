# 沙箱执行：services/runner

Runner 是无 root 的代码执行器：Agent 的常规执行统一使用 `run_shell`，包括 `python -m`、Python 文件与 `Rscript`，在 bubblewrap + seccomp 沙箱内访问当前 Agent×Runner 的 Workspace。每次调用启动新进程，不跨调用继承 cwd、export 或解释器内存。沙箱网络默认 `none`；见 §3.1。Runner 同时管理 micromamba 科学环境，默认监听回环 `127.0.0.1:4311`，由 API 调用。

## 1. 源码结构

| 文件 | 作用 |
|---|---|
| `server.ts` | HTTP 路由、Bearer + HMAC 鉴权、Workspace 准入与执行队列、启动预检 |
| `executor.ts` | 一次性沙箱执行：bwrap 参数组装、配额与超时、工作区快照 |
| `execution-manager.ts` | 受管理 Shell 的生命周期、状态/日志/取消与已提交 Workspace 回执 |
| `kernel-manager.ts`、`shell-session-manager.ts`、`session-env-profile.ts` | 旧内部基础组件；HTTP 执行不再启动持久 worker，也不注入历史 profile |
| `environment-store.ts` | 科学环境 provisioning：micromamba、目录 catalog、命名环境原地更新与 revision 记录 |
| `seccomp.ts` | x86_64/aarch64 seccomp BPF（拒绝同一类高风险 syscall，`EPERM`），baseline、network 与无 egress 的 NPU 兼容 profile 按宿主架构写入 `.sciencediscovery-data/runner-runtime/seccomp-*.bpf` |
| `egress-gateway.ts` | 沙箱网络访问的宿主侧出口：按 policy revision 复用的 UDS HTTP 服务，域名允许列表与地址分类 |
| `egress-bridge.ts` | 沙箱内 TCP→UDS 桥接脚本、宿主解释器探测与 bwrap 绑定参数 |
| `request-auth.ts` | HMAC-SHA256（token + 时间戳 + body SHA256），30 秒新鲜度窗口 |

## 2. HTTP 面

- 无鉴权：`GET /health`（沙箱模式、科学环境能力）。
- Bearer 鉴权：`GET /status`、`GET/POST /environments…`（含 install/uninstall/delete）、`GET /environment-revisions…`、`GET/POST /environment-setup`、`GET /kernels`、`POST /kernels[/:id]/teardown`。
- Bearer + 签名头（`x-science-execution-timestamp` / `x-science-execution-signature`）：`POST /execute`（Python/R，仅 ephemeral）、`POST /execute-shell`。
- 启用 NPU Broker 时：`GET /npu/workloads` 使用 Bearer；`GET /npu/jobs?session_id=...` 与单个 job 的 status/log/result 使用 Bearer + Session 校验；`POST /npu/jobs` 与 job cancel 额外要求签名头。

执行请求带 executionId 幂等（60 秒内重复 → 409）。

## 3. 沙箱构造

### 可用性与修复

安装、构建和启动工作台不再要求本地沙箱可用。源码/Docker 启动脚本与二进制启动器在本地 Runner 不可用时仍保持 API/UI 可用。无需代码执行的 Agent 任务可以继续；本地 Runner 的状态不能代替远端执行能力的检查。

每个 Runner 在自己的进程中探测可执行文件及沙箱配置。携带有效 bearer token 的 `GET /health` 响应中，`execution` 包含 `instanceId`、`checkedAt`、依赖可用性、沙箱可用性、就绪状态与原因。带鉴权的 `GET /execution-capability` 读取缓存；`POST` 在修复后刷新，同时刷新共用的沙箱配置缓存。API 对应入口为 `/api/runners/{runnerId}/execution-capability`。没有此接口的旧 Runner 视为能力未知，需要升级，不能直接视为安全可用。

Runner 设置保留能力状态与**重新检查**按钮。Agent 可调用 `check_runner(runner_id?)`，不依赖沙箱即可刷新目标 Runner 的能力报告。该工具只诊断，不执行代码、不挂起等待。

会话字段 `runnerRecovery` 控制派发前受阻的处理方式，主 Agent 与子 Agent 共用。未配置或设为 `"fail"` 时保留原行为：立即返回 `RUNNER_UNAVAILABLE`，不自动弹卡，Agent 可说明阻塞后结束、继续无关工作或显式调用 `wait_for_runner`。创建会话或通过 `PATCH /api/sessions/{sessionId}` 设置 `runnerRecovery: "ask"`，可为后续任务启用框架等待；该字段不授予执行权限，目前没有设置界面入口。

设为 `"ask"` 后，执行派发前确认 Runner 不可用时，框架暂停执行工具及其外部等待计时，并显示恢复卡，无需模型发现或调用 `wait_for_runner`，也不依赖模型口头表示等待。卡片展示 Agent、待执行操作、原因和建议，提供修复后重检、选择可用且已授权的其他 Runner、取消本次操作。展示卡片不执行修复、安装、切换机器或代码；不同操作的选择彼此独立。

重检与切换会刷新执行能力。所选执行路径仍不可用时，框架更新诊断并继续等待用户选择，不自动轮询。恢复就绪或取消后，原调用返回 `RUNNER_UNAVAILABLE`、`dispatched: false`、`operationId`、诊断与 `recovery` 决策，**绝不执行或重放旧调用**。后续执行须由 Agent 发起新工具调用，仍需正常授权；换机器时先准备目标工作区、输入与环境。取消后，Agent 不得在没有用户新请求时重新提交该操作。`wait_for_runner` 保留用于 `"fail"` 路径返回的尚未处理的 operationId。

任务取消、进程关闭或十分钟未决定会清理等待。刷新浏览器通过 `GET /api/sessions/{sessionId}/execution-blocks` 恢复卡片，响应经 `POST /api/sessions/{sessionId}/execution-blocks/{id}` 提交；重复或过期响应不会下发代码。等待存于内存，不提供 API 重启后的任务恢复。设置页定期读取能力缓存，也能反映 Agent 发起检查后的状态。

Runner 自身也会在占用执行 ID 前，以 HTTP 503 和 `EXECUTION_UNAVAILABLE` 拒绝不可用的沙箱执行，读取/取消/管理接口仍可使用。**没有无沙箱兜底**，Always Allow 也不会关闭沙箱。探测成功仅证明沙箱可以构建，不保证每个科学依赖包或 GPU 配置正确。检查与受阻结果记录在工具轨迹中；API 操作日志记录 `runner_wait_requested`、`execution_decision`，Runner 记录 `execution_unavailable`。宿主机执行与扩大授权范围属于后续独立特性。

### 沙箱配置

执行能力要求 bwrap 支持：`--cap-drop --die-with-parent --new-session --seccomp --unshare-all --unshare-user`，并实际运行一次探针；失败时标记计算不可用，不阻止管理服务启动。

沙箱形态有两处会被环境拒绝，都由运行时实测决定，并按「先定 `/proc`，再定 `--disable-userns`」的顺序判定，
避免两者互相误判。检测实现见 `packages/sandbox-capability`，按二进制路径缓存；能力探测与执行共享该缓存。
launcher 启动工作台不再强制通过沙箱预检，实际执行以目标 Runner 的能力为准。

**其一，`/proc` 的提供方式。** 默认 `--proc /proc`，让沙箱拥有自己的 procfs，只看得见自己的进程。
Docker 默认的 readonlyPaths / maskedPaths 会让内核拒绝在沙箱自己的 pid 命名空间里挂载新的 procfs
（报 `Can't mount proc on /newroot/proc: Operation not permitted`）。此时自动回退为 `--ro-bind /proc /proc`
并打印 warning：执行仍可进行，但沙箱看见的是容器的进程列表。官方 Compose 通过 `systempaths=unconfined`
保住默认的强形态；回退不是默认，也不应改用 `privileged` 消除。

| 探测结果 | 结论 | 行为 |
|---|---|---|
| 能新建 procfs | `new` | 使用 `--proc /proc` |
| 新建被拒但 bind 可用 | `bind` | 改用 `--ro-bind /proc /proc` 并告警 |

**其二，`--disable-userns`（禁止嵌套 userns）。** 是否追加同样由实测决定，而不是看版本号或 `--help`：
该选项的实现是往 `user.max_user_namespaces` 写值，因此在 LXC 和把 `/proc/sys` 挂成只读的容器里，
即使 bwrap ≥ 0.8 认识该选项，写入也会失败并让整个 launch 中止。检测方式是先用带该选项的最小沙箱探一次，
失败再用不带该选项的最小沙箱探一次（两次都在上面已定好的 `/proc` 形态上进行），从而区分三种情况：

| 探测结果 | 结论 | 行为 |
|---|---|---|
| 带选项即可启动 | `supported` | 追加 `--disable-userns` |
| 旧版 bwrap 不认识该选项 | `option-unknown` | 省略并告警，提示升级 bubblewrap |
| 认识但环境拒绝写 sysctl | `option-rejected` | 省略并告警，说明只读 `/proc/sys` |
| 不带选项也起不来 | `sandbox-unusable` | 沙箱整体不可用，预检告警 |

两处降级都只减少对应的那一项，其余隔离（命名空间、seccomp、挂载白名单）不受影响，
常规 Shell（包括其中启动的 Python/R）与旧 ephemeral 语言端点共用同一结论。

核心参数（`buildSandboxLaunch`，同时产出注入的 env 映射与 cwd 用于溯源）：

```text
--die-with-parent --new-session
--unshare-all --unshare-user [--disable-userns]  # 全命名空间隔离（含网络）；实测可用时才禁止嵌套 userns
--cap-drop ALL
--ro-bind /usr /usr（+ /bin /lib /lib64 symlink、/dev、--tmpfs /tmp）
--proc /proc | --ro-bind /proc /proc              # 默认新建 procfs；被拒时回退为 bind 并告警
--ro-bind /dev/null /usr/bin/{python3*,R,Rscript}   # 启用科学环境时屏蔽宿主解释器
--ro-bind <所选环境前缀> /opt/science-env          # 科学环境只读挂载
--ro-bind <realpath(授权宿主目录)> <批准路径>    # D1 对话内目录授权：每执行额外只读挂载（≤16，按挂载路径去重；敏感根及其子目录/服务账号 home/dataDir 全拒绝，含 macOS /private 别名；挂载点=用户批准的路径）
--bind <Agent×Runner 工作区> /workspace --chdir /workspace|<本次显式 cwd>
--clearenv --setenv HOME /tmp --setenv PATH …（Python 另加 PYTHONNOUSERSITE=1；不注入历史 profile）
--seccomp 3                                          # BPF 过滤器经 fd 3 传入
```

旧同步端点在客户端断开时 abort。受管理 Shell Execution 不因客户端等待期限或断开而自动停止，取消须走 Execution 管理端点。

macOS 的 Seatbelt 后端没有挂载这一步：它默认拒绝，只对系统目录放行读与执行。其 Shell 的 `PATH` 由
`sandboxPathEntries`（`services/runner/src/executor.ts`）与 `services/runner/src/system-path.ts`
统一拼装：存在 Command Line Tools 目录或所选环境时，对应的 `bin` 目录位于最前；其后是系统核心目录
（`/usr/bin:/bin:/usr/sbin:/sbin`），再追加 `/etc/paths`、`/etc/paths.d/*`（例如
`/Library/TeX/texbin`）以及 Homebrew（`/opt/homebrew/bin`、`/opt/homebrew/sbin`、
`/usr/local/bin`、`/usr/local/sbin`）中**实际存在且解析后真实路径位于
`SEATBELT_EXECUTABLE_SUBPATHS`（`services/runner/src/seatbelt.ts`）之内**的目录。
系统核心目录始终排在第三方目录之前，避免 Homebrew 悄悄覆盖系统 `python3`、`git` 或 `bash`；
按 `SEATBELT_EXECUTABLE_SUBPATHS` 过滤则保证 `PATH` 与沙箱权限严格一致，不扩大沙箱读取范围
（#2072、#2969）。这只改变命令按名称解析的结果：依赖沙箱所禁止能力的工具仍会失败，例如 `ping`
能被找到，但会以 `ping: sendto: Operation not permitted` 失败；`~/.local/bin`、`~/.cargo/bin`
等用户家目录工具仍位于沙箱读取范围之外。Linux 沙箱仍为 `/usr/bin:/bin`，因此依赖 macOS 专有工具的
命令在两者之间不可移植；需要在两边都能跑时，用 `cksum`、`shasum` 或
`python3 -c 'import hashlib …'`。

Seatbelt 配置还允许命令使用自己的文件描述符：`/dev/fd/N` 可读可写（`/dev/stdin`、`/dev/stdout`、
`/dev/stderr` 都指向它），`/dev/zero` 可读，因此进程替换（`cat <(…)`）、重定向到 `/dev/stdout` 以及
`dd if=/dev/zero` 都能在沙箱内运行。`/dev` 下的其他设备一律不放行，`/dev/zero` 也不可写（#2280）。`node test/api/sandbox-shell-idioms-journey.mjs`
会在 Mac 上对着生产 Runner 逐项验证这些用法。

### 3.1 沙箱网络访问

沙箱网络访问是 **设置 → 沙箱网络** 中的策略，由 API 在创建 Permission Epoch 时快照进 epoch（`networkPolicy` + `networkAccess`，含内容派生的 `revision`），Runner 按该快照决定沙箱形态。它与「网络代理」设置无关：后者管的是 API / Gateway / MCP 自身的出站，不影响沙箱代码。

| 模式 | 沙箱形态 |
|---|---|
| `none`（默认） | 与历史行为完全一致：`--unshare-all`、无 `--share-net`、基线 seccomp 拒绝全部 socket 系统调用，不挂通道、不注入出站 env |
| `domain-allowlist` | **仍然** `--unshare-all` 且**不加** `--share-net`。沙箱唯一的出口是挂载进来的 Unix domain socket |

`domain-allowlist` 的数据面：

```text
沙箱进程（独立 netns，无网卡）
  └─ HTTP_PROXY=http://127.0.0.1:18118
       └─ egress bridge（沙箱内，监听沙箱自己的回环）
            └─ /run/sciencediscovery/egress.sock（bind-mount）
                 └─ egress gateway（Runner 进程内，与 Runner 同用户）
                      └─ 按域名允许列表放行 → 公网
```

要点：

- **无 root、无 CAP_NET_ADMIN、不依赖 socat**。bridge 是产品自带的标准库 Python 脚本，解释器与标准库以只读方式绑到 `/opt/sciencediscovery-net/`；宿主没有可用 python3 时该模式直接失败（fail-closed），并在 `/health.sandboxNetwork` 报告原因。
- **宿主侧 socket 放在短的运行时目录**，而不是数据目录：依次尝试 `$RUNTIME_DIRECTORY`（systemd `RuntimeDirectory=`）、`$XDG_RUNTIME_DIR`、`/run/user/<uid>`、`/tmp`，全部不可用时才退回 `<dataDir>/eg`。每个候选目录都以 `0700` 创建并校验属主后才使用，因此 `SCIENCE_DISCOVERY_DATA_DIR` 的长度不再决定网络功能能否使用；沙箱内看到的始终是固定的 `/run/sciencediscovery/egress.sock`。
- bridge 先监听再 fork，真实负载是它的子进程并继承 stdin/stdout/stderr；退出码透传。
- seccomp 换成 network profile：只放行 socket 族调用（`socket/connect/bind/listen/accept/accept4/socketpair`），ptrace、mount、setns、bpf、keyring、io_uring 等继续拒绝；raw/packet socket 需要 `CAP_NET_RAW`，已被 `--cap-drop ALL` 挡住。
- 允许列表条目为 `example.org`、`*.example.org`（只在 label 边界匹配，且不含 apex），可加 `:443` 限定端口；IP 字面量既不能作为条目，也不能作为请求目标，**唯一例外是环回主机** `127.0.0.1` 与 `localhost`（可带端口），它们作为显式环回条目被接受。
- **环回条目（#2817）** 只授权一个环回主机与端口：`127.0.0.1:8000` 仅放行 `127.0.0.1:8000`；不带端口的 `127.0.0.1` 放行该主机任意端口；`localhost` 与 `127.0.0.1` 互不等效（条目匹配的是程序自己请求的主机字符串）。不做任何解析：gateway 直接拨 Runner 所在宿主的 `127.0.0.1`——本机打分服务（如 `npu_job` 评估器调用 `http://127.0.0.1:<port>`）由此对沙箱内程序可达。请求同样经 bridge 与审计日志；条目与其他允许条目一样是常设授权：配置后沙箱内代码即可访问该主机端口，只应为「确实需要被沙箱内负载访问」的服务添加。`none` 模式行为不变——环回调用会被沙箱自己的空命名空间拒绝（`Connection refused`，结果携带 `SANDBOX_LOOPBACK_REFUSED` 诊断说明允许列表这条路径）。
- gateway 先解析域名再按地址分类：默认拒绝回环、链路本地与私网地址，并连接被批准的那个 IP，避免解析与连接之间被换掉。内网镜像场景可显式打开「允许私网地址」。
- 边界：**不解密 TLS**，只按 CONNECT / 绝对 URI 的主机名判定，因此宽泛条目仍是宽泛授权。
- 策略变更会轮换 Permission Epoch；新执行使用新的策略快照。
- 科学环境 install 的网络（conda 频道 / pip index / 离线缓存）与本策略互不影响。

#### 对话内网络授权

Skill 脚本或命令需要 HTTP 访问前，Agent 调用 `request_sandbox_network`，显式提供准确的
`hosts`（可带端口）、简短 `purpose` 和目标 `runner_id`。询问模式会暂停并展示包含主机及用途的
对话权限卡。批准返回一次性 `authorizationId`，需在新的 `run_shell` 调用中作为
`network_authorization_id` 传入；始终允许模式自动批准准确主机的权限请求：显式工具调用事先声明主机，执行归属明确的
白名单拒绝也可在失败后生成同一请求并返回令牌，但绝不自动重放。仅新增批准的主机，
原有配置的白名单继续保留，原有 open 模式不收窄。
本路径不接受通配符、URL 或 IP 地址；本机打分服务请通过允许列表的环回条目（上文）授权，而不是对话内授权——evolve 评分执行读取的是会话常设 Epoch，而非一次性授权 Epoch。

请**事先一次声明所有已知的必需主机**。例如脚本同时需要 `a.example.org` 和 `b.example.org`，
应在同一个 `hosts` 列表中请求两者。批准不会跨执行累积；观测到的拒绝只包含该次执行实际尝试的主机。
脚本若遇到首个失败便停止，逐个申请可能造成两个主机交替请求。发现其他必需主机时，先核对上次执行的
副作用，再为安全的**新执行**请求完整的已知主机集合。授权绝不重放脚本。

令牌仅属于当前 Agent、运行和 Runner，提交前即消耗，提交结果不明时也不能重用。同类授权
仅匹配本次 Agent 运行的相同目标和主机集合，撤销后未用令牌失效；不能继承给子 Agent、
其他 Runner 或后续运行。执行使用独立网络 Epoch，保留既有配置并仅新增批准主机，保持部署的私网过滤和出口路由，
不修改全局配置或共享会话 Epoch。未携带令牌的调用仍遵循原有策略。

令牌还绑定产生它的执行所使用的命令、cwd 和 Runner。新的 `run_shell` 只有在命令、cwd 和 Runner
完全一致时才复用已给出的 shell 授权，因此网络卡片是唯一新增决定；命令或 cwd 变化、使用显式预检
请求得到的令牌，或原 shell 授权由“始终允许”自动给出时，会重新询问 shell 审批（仍处于“始终允许”
时依然自动批准）。换到其他 Runner、令牌已消费或不属于当前作用域时，会在弹出任何卡片之前被拒绝；
授权被撤销时会重新询问 shell 审批，然后在消费令牌时拒绝。重新审批后的调用仍只消费令牌一次。
此复用不会继承始终允许或 direct-execution 授权。

白名单模式下，每次 Shell 执行的网关独立归属该执行。未放行域名通过 `networkDeniedHosts`
返回，即使脚本吞掉 HTTP 错误也标记托管执行失败；所属运行仍活动时会弹出同一对话权限卡。
`networkPermission` 返回决定及批准后的新调用令牌，绝不自动重放。重试前先核对输出、文件及
远端副作用；结果不明的执行必须先查明。不支持的主机以 `networkPermission.blockedHosts` 逐项说明并保持阻塞，不妨碍为其他合法主机弹卡。
私网地址过滤或出口路由错误不会通过此卡绕过。

拒绝、取消、关闭或超时保持离线。必需的检索应明确显示阻塞/未完成及原因，禁止静默退化成
看似完成的 web_search 报告。默认 `none` 保留原有 socket 过滤、独立网络命名空间且无桥接；
不透明脚本失败不能可靠揭示主机，因此不保证自动弹出带具体域名的卡片。Agent/Skill 必须显式
声明已知主机；由于 socket 过滤在网关之下就拒绝了出站连接，被挡住的命令看起来可能像 DNS
故障（`curl: (6) Could not resolve host: …`）。当 `none` 模式下失败的 Shell 执行出现这类解析
或不可达措辞时，结果会附带稳定的 `SANDBOX_NETWORK_DISABLED` 诊断，其 `instruction` 说明本次
执行已关闭沙箱网络访问以及如何申请，`run_shell` 的模型视图也会给出本次生效的 `networkPolicy`。
该诊断说明的是策略而不是主机：没有网关观测到拒绝，所以 `networkDeniedHosts` 仍然不出现。
成功的命令和不含这类措辞的失败不会附带该诊断。Skill 作者应写明所需主机并要求执行前申请。MCP/Web 的宿主访问和系统配置的
持久网络白名单独立管理；预检横幅只是辅助，不能替代执行时的对话授权。

#### 对话内目录授权（D1，只读）

用户在对话中让 Agent 读取沙箱外的宿主路径（如 `/HyperAI-Data/.../报告.md`）时，bwrap
挂载白名单默认使该路径不可见（`ENOENT`）。Agent 调用 `request_directory_access`，显式提供
用户点名的**绝对路径**（1–8 条目录路径）、简短 `purpose` 与目标 `runner_id`。询问模式暂停并
展示对话权限卡，用户**批准（只读）或拒绝**——不存在读写选项（读写需走
`request_direct_execution`）。

![目录权限卡（zh-CN）](../../images/directory-card.png)

![Directory permission card (en)](../../images/directory-card-en.png)

批准返回一次性 `authorizationId`，在新的 `run_shell` 调用中作为
`directory_authorization_id` 传入。Runner 在挂载前逐条 re-validate：`realpath` 归一、必须是
目录、拒绝敏感根（`/`、`/etc`、`/root` 等根目录**及其全部子目录**——`/etc/ssh`、`/root/.ssh`
这类凭据目录正是拒绝要阻止的读取；macOS 的 `/private` 整树及其数据卷别名
`/System/Volumes/Data`——realpath 会把 `/etc`、`/var` 解析到 `/private` 之下，拒绝父树才能
封住别名子树；服务账号 home 树整棵拒绝；Runner dataDir 及其父目录等）、与 dataDir 重叠
拒绝、挂载点不得占用沙箱保留路径（`/workspace`、`/skills`、`/tmp`、`/usr` 等**及其子树**
——`/workspace/sub` 这类批准会遮蔽 launch 拥有的 workspace 子树）、挂载路径含 `.`/`..` 段
拒绝、最多 16 条、按挂载路径去重；随后以 `--ro-bind <realpath> <批准路径>` 并入该次执行的
bwrap 参数——**沙箱树看到的就是用户批准的那条路径**，即便批准路径是宿主 symlink，也在批准
位置挂载 canonical 目标。挂载**只读**：沙箱内对该目录的写操作在文件系统层直接失败
（EROFS），不做拦截代码。需修改的输入应先复制进 `/workspace`。敏感根清单在 schema 包定义
一次（`DENIED_DIRECTORY_MOUNT_ROOTS` / `DENIED_DIRECTORY_MOUNT_ROOT_ALIASES`），API
consent 关卡与 Runner 守卫导入同一常量，两层不会漂移。

授权语义与网络授权同构：令牌属于当前 Agent、运行和 Runner，提交前消耗、不可重放、不跨
执行累积；授权快照记入派生 Permission Epoch 的 `directoryMounts`（Epoch id 加
`:directory:` 后缀），持久 kernel/持久 shell 会话因此自动重启绑定新快照。持久会话不接受
请求级一次性令牌。拒绝、消费、跨 Runner 或撤销的令牌都会在弹出任何卡片之前被拒绝。旧
Epoch / 旧 Runner（无 `directoryMounts` 字段）行为不变（读取函数降级为“无额外挂载”）。与
网络授权的一点刻意差异：**目录授权永不自动批准**——`always_allow`（全放行）模式下也必须
弹卡（与 `direct_code` 同类：这一授权把宿主数据交给模型驱动的调用方，属于必须由人确认的
动作），因此不存在 `permission.auto_authorized` 的时间线记录路径。

Windows（provider `none`）不解析 POSIX 挂载，行为不变；macOS Seatbelt 侧授权目录并入
`readPaths`，保持“可读不可写”的跨平台语义。

#### 在输入框中选择的本地上下文（只读 Session 挂载）

这条路径与上面的 Agent 发起 D1 授权相互独立。用户在输入框的**文件**/**文件夹**选择器中选择
本地路径后，桌面端记录一条 `local_path` 上下文引用；它是只读上下文，不会复制到工作区。
`localContextMountsFromReferences` 会同时校验批准时的写法及其 canonical 目标（绝对路径、不含
`.`/`..` 段、长度与控制字符限制、存在且 file/folder 类型匹配、不是敏感根或沙箱保留路径、不触发
home/凭据拒绝），随后 API 通过 `extendSessionPermissionEpoch` 把 `{ kind, path }` 条目加入
Session 的 Permission Epoch。

- **home 规则。** 用户显式选择的路径可以位于服务账号 home 目录下；但 home 目录本身、home 的任何
  祖先，以及 `DENIED_HOME_CONTEXT_SUBTREES` 中的凭据子树（`.ssh`、`.gnupg`、`.aws`、`.azure`、
  `.kube`、`.docker`、`.config/gcloud`、`.config/gh`、`.netrc`、`.git-credentials`、`.npmrc`、
  `.pypirc`、`Library/Keychains`）都会被拒绝，这些凭据子树的任何祖先目录也会被拒绝：`~/.config`
  会暴露 `~/.config/gcloud`、`~/.config/gh`，`~/Library` 会暴露 `~/Library/Keychains`，因此两者
  同样被拒。`~/.config/other` 与 `~/Documents` 仍然允许。schema 包的 `homeContextPathDenial` 是
  API admission 与 Runner 守卫共用的唯一校验入口。
- **何时加入。** 普通 run 会在校验通过后、消息持久化前扩展 Epoch，因此被拒绝的消息（包括超过 16
  项上限的）不会扩大权限。被运行中回答消费的 queued 消息不会启动自己的 run；其投递路径会在消息于
  下一个回合边界交给模型之前校验引用并扩展 Session Epoch。校验或扩展失败时，该 queued run 以该错误
  失败，消息不会写入。挂载是 Session 级、按类型与路径去重，已挂载文件夹内的文件会被剪枝，总数最多
  16 项；从输入框移除 chip 不撤销挂载，后续 Epoch 轮转保留累积集合。
- **Runner 与远端过滤。** 本机 Runner 在绑定前会重新校验每个挂载：`realpath`、存在性与类型必须
  匹配；D1 敏感根、沙箱保留路径、home/凭据拒绝以及 Runner dataDir 重叠都会被拒绝；Linux 使用
  `--ro-bind <realpath> <批准路径>`，macOS 使用只读 Seatbelt 路径。`permissionEpochForRunner` 只把
  Epoch 原样交给本机 Runner（`LOCAL_RUNNER_ID`）；远端 Runner 收到的 Epoch 会去掉 `directoryMounts`
  中带 `kind` 的条目，只保留 D1 ticket 挂载。Windows（provider `none`）没有操作系统级沙箱，无法
  强制只读，输入框会明确提示这一点。

### 3.2 沙箱内的 Ascend NPU

选中的昇腾芯片会被交进沙箱。这份文档早先写的是做不到——因为在 bwrap namespace 里探测会报 `Container ID verify failed (session ct_id=0; device ct_id=...)`。那次测量是在宿主整个 `/dev` 都可见的情况下做的，这个报错是驱动在那种情况下的正常反应，而不是设备直通的限制：进入 mount namespace 后，驱动按调用者 `/dev` 里可见的卡枚举，且是 all-or-nothing，只要有一张卡被别的租户占着，整次调用就对所有卡失败。只暴露选中的芯片就不再满足这个条件，910B3 上沙箱内的 `npu-smi info` 与 MindSpore 都能正常跑。

launch 具体做的事：

- 保留 bubblewrap 新建的 `--dev /dev`，再对每颗选中的芯片加一条 `--dev-bind`，外加宿主实际存在的管理节点（`davinci_manager`、`devmm_svm`、`hisi_hdc`）。没被选中的芯片在沙箱里根本不存在。
- 选中的芯片按设备号升序从 0 重新编号，因此不论宿主怎么编号，rank 0..n-1 就是 `/dev/davinci0..n-1`。
- 重述 `--clearenv` 会清掉的 CANN 环境，其中 `LD_LIBRARY_PATH` 必须包含 `/usr/local/Ascend/driver/lib64/common`（`libascend_hal.so` 依赖的 `libc_sec.so` 只在这里）；宿主有 `/etc/ascend_install.info` 时以只读绑入。
- 只有携带芯片的 launch 才把 `/usr/local/bin` 前置到 `PATH`，让 `npu-smi` 能作为命令直接执行；不带芯片的沙箱 PATH 一个字节不变。
- 保留 `--unshare-all --unshare-user --cap-drop ALL` 与生效网络策略。沙箱为 Runner 当前 UID/GID 挂入各一条记录的 `passwd/group`，因为基础 MindSpore 张量运算虽能容忍 `getpwuid` 失败，CANN GE/TBE 初始化却会把它当成致命错误。NPU 执行使用独立 seccomp 变体，放行 CANN/TE Python 模块导入时使用的 socket-family 调用；它不挂 egress bridge，仍在独立 network namespace 内，所以 `networkPolicy=none` 仍无外部网络路由。普通非 NPU 执行继续使用 baseline profile；NPU 执行也继续拒绝 ptrace、mount、setns、bpf、keyring、io_uring 等基线拒绝项。

**哪些芯片可选由逐芯片的真实探针决定，不看宿主清单**：用一个与真实执行同形态的一次性沙箱只绑那一颗芯片，在里面跑 `npu-smi info`。宿主会把沙箱根本打不开的卡报成健康，所以只有探针通过的芯片才能勾选；而且每次执行前会对它点名的芯片重探一遍——期间被别的租户占走的芯片会让执行以卡号明确失败，而不是在框架深处报一个不指名的错。支持范围是昇腾 910 系列，其他芯片会列出但拒绝，理由里写明芯片名。

机器状态优先通过驱动自带的 DCMI 接口读取（用宿主 Python，不编译任何东西），不可用时回退到 `npu-smi info -m` 加 `npu-smi info`。设备身份一律用 chip logic id（即 `/dev/davinciN` 的 N），不用卡号，因为一张卡可能带不止一颗计算 die。

### 3.3 Ascend NPU Broker（可选的宿主执行）

与上面那条路径相互独立，Runner 仍然提供按需开启的宿主 NPU Broker，用于不属于普通 Agent 执行的白名单宿主作业：`SCIENCE_AGENT_NPU_BROKER=1` 时才暴露 `run_npu_job`，只接受白名单里的 `workloadId` 并以 `shell: false` 启动固定 entrypoint，作业子进程在宿主 namespace 中运行。设计背景见 [Ascend NPU 宿主 Broker](ascend-npu-runner.md)。

### 3.4 沙箱内的只读 GitHub 令牌

用户可在 **设置 → 连接 → GitHub 访问** 登记一个仅授权本仓库、权限为只读（Pull requests / Issues / Contents 的 Read-only）的 fine-grained token。API 负责加密保存并交给本地 Runner；沙箱内的 `gh` 通过 `GH_TOKEN` 读到它，只读查询不必再升级成宿主直接执行。这是使用者的显式选择：不配置时没有任何令牌，行为与之前一致。

- **设置与存储**：`GET /api/github-access-settings` 只回答 `tokenConfigured` 与可选的 `updatedAt`，不返回令牌本身；`PUT` 请求体只接受 `{ "token": string | null }`，字符串为替换，`null` 为移除。令牌以共享主密钥的 AES-256-GCM 加密存入 `github_sandbox_secret` 表（独立的密钥上下文），不落明文。仅校验格式（细粒度 `github_pat_…` 或经典 `gh[pousr]_…`），不联网探测；非法格式、未知字段一律 400。
- **变更即生效**：新增、替换或移除令牌后，API 对所有未归档会话调用 `teardownKernels`。持久终端与持久内核只在启动时拿到一次 `GH_TOKEN`，不重启就会一直用旧值。若这次 teardown 未送达 Runner，Runner 在复用持久终端前会比对启动时的令牌与本次请求的令牌，不一致（新增、替换或移除）就停掉旧终端并以当前令牌重新启动，返回结果带 `memoryStateLost` 说明。
- **注入范围**：只有本地 Runner（`runnerId === "local"`）读取令牌，远端 Runner 不送——它属于本机，不应跨机器传输。只注入 `run_shell`（一次性执行与持久终端启动时）；`run_direct_shell`（显式授权的宿主直连）与 `direct_code` 永不注入，独立 Python/R 内核也不注入。令牌不写宿主环境变量、不进入权限卡片内容；`prepareShellExecutionContext` 与执行摘要在持久化前剥离该字段。
- **环境档案**：令牌在会话 env profile 之后写入沙箱环境，profile 不能覆盖或清除它；`GH_TOKEN`、`GITHUB_TOKEN`、`GH_ENTERPRISE_TOKEN` 是保留键，持久终端导出的环境与 `env -0` 不会把令牌沉淀进会话档案。
- **三端注入方式**：Linux 的 bubblewrap 用 `--setenv GH_TOKEN`（因 `--clearenv`，这是令牌进入沙箱的唯一途径；宿主 `/proc/<pid>/cmdline` 在执行窗口内可见，属残余风险，见下）；macOS 的 Seatbelt 通过 `launchEnvironment` 注入（spawn 环境，不进 argv）；Windows / `none` provider 的 `buildDirectLaunch` 注入（经 m2-bash 执行 `run_shell`）。
- **网络前提**：沙箱网络默认 `none`，即使配好令牌，`gh` 仍需放行 `api.github.com:443` 才能访问 GitHub——把沙箱网络设为开放，或在域名白名单中列入 `api.github.com`（`*.github.com` 同样覆盖；带端口的条目只匹配该端口，例如 `api.github.com:8443` 不覆盖 HTTPS）。设置页在沙箱不可达时给出提示，并可跳转到 **沙箱网络** 页。
- **脱敏**：令牌值在入库、输出流、执行结果、返回的环境变量、持久终端求值结果与 provenance 快照中都被替换为 `[REDACTED]`；持久终端求值同时脱敏本次请求的令牌与终端启动时的令牌；`github_pat_` 形态在日志与反馈文本中按模式脱敏；Runner 与 API 的新日志只记录状态，不写令牌或请求体。
- **残余风险**：沙箱内的进程本身能读到 `GH_TOKEN`，并可把它写进工作区文件或输出——令牌限定为只读、仅本仓库、可在设置页一键移除，泄露面因此受限；Linux 的 bwrap 参数会让同用户在进程存活期间于 cmdline 看到令牌（Runner 数据目录与主密钥本就可被同一用户读取，信任模型不变）；`adoptShellOutcome` 外部采用的结果没有令牌值可用于脱敏，只能依赖 Runner 侧已脱敏与 `GH_TOKEN` 等键名兜底。
- **Auto 档只读 `gh` 白名单**：自动审批档（Auto approve）下，只读的 `gh` 子命令（`pr`/`issue` 的 list、view、status、diff、checks，`repo view`，`label`/`release`/`run`/`workflow`/`search`/`cache`/`variable`/`secret`/`project`/`gist`/`org` 等列表与查看，`auth status`，`status`）直接放行，规则为 `github-read-only`，不弹出权限卡片；写操作、`gh api` 的写方法与带字段的请求、`--web`、`--show-token`、未知参数一律仍按普通授权流程处理。默认的「请求批准」档不受影响；远端 Runner 的 shell 不参与该自动判定。

### 3.5 受治理的程序化工具调用（PTC）

当 `run_shell` 显式传入 `ptc_sources`（例如 `["pubmed", "pdb", "uniprot"]`）时，API 会为本次执行启动临时的 HTTP/1.1 JSON 桥接服务（后端直连 `McpGovernanceBroker`），并通过 `PYTHONPATH` 只读注入纯标准库 Python 客户端 `sd_tools`（不修改 `/opt/science-env`）。脚本即可在单次 shell 调用内批量查询、过滤并关联只读 MCP 数据，同时将凭证、限流、缓存和溯源保留在 API 侧。

`sd_tools.batch_call` 自动将长列表分批发送（默认每批最多 20 次调用），按输入顺序返回各项结果，包括失败项。每批请求分别使用指定的超时时间，所有批次共享本次执行的预算。请求失败时停止发送后续批次，可通过 `PtcToolError.partial_results` 获取已完成批次的结果。

支持 `queries` 数组的工具按提交的查询条数占用预算，其他调用每次占 1 个单位。Bridge 在调用前一次扣除整组额度，缓存命中和部分失败也计入预算。余额不足时整组返回 `CALL_BUDGET_EXCEEDED`，不扣减余额。单次提交多条文献查询时，PTC 对支持的工具默认使用 `detail="compact"`。需要摘要时可指定 `detail="full"`。即使调用成功，也应检查 `result.data.groups` 中的失败项。

- **独立于 `networkPolicy`：** 即使 `networkPolicy` 为 `none`，PTC 仍经由 API 的 MCP broker 访问已启用的内置只读源。该能力默认关闭，按单次 `run_shell` 显式开启。授权卡默认提示即使沙箱禁网，查询内容仍可能发送给外部数据源。展开详情可了解 API 如何代为查询，脚本自身的网络权限保持不变。
- **平台矩阵与传输协议：** 所有支持的本地 Runner 共用同一套 HTTP/1.1 JSON + 256-bit CSPRNG Bearer Token（`timingSafeEqual` 校验）协议：
  - **Linux / Docker bubblewrap：** 以 `--bind` 挂载单次执行的 Unix domain socket（目录 `0700` / socket `0600`，校验 `sun_path` ≤100 字节）至 `/run/sciencediscovery/ptc.sock`，并以 `--ro-bind` 挂载辅助包至 `/opt/sciencediscovery-ptc`。seccomp 切换为 `"ptc"` 变体（`multiarch-v1-ptc-af-unix`），对 `socket` / `socketpair` 做参数级 BPF（同时校验 `args[0]` 高低 32 位），仅放行 `AF_UNIX`；仍保持 `--unshare-all` 且无 egress bridge，`AF_INET` / `AF_INET6` 继续被内核以 `EPERM` 拒绝。
  - **macOS Seatbelt：** 使用 `127.0.0.1:0` 回环 TCP 监听，profile 仅放行 `(allow network-outbound (remote ip "localhost:<port>"))` 并只读开放暂存的辅助目录。
  - **Windows / POSIX 直执（`sandbox: "none"`）：** 使用 `127.0.0.1:0` 回环 TCP 并设置 `NO_PROXY=127.0.0.1,localhost`。授权卡默认提示本次运行无沙箱隔离，查询内容可能发送给外部数据源。展开详情可了解工具权限和额度由 API 控制。
  - **远程 SSH Runner 与未知 sandbox 类型：** 在弹卡和起桥前 fail-closed 报错 `PTC_UNSUPPORTED`。
- **双门控启动前预授权：** 保持 `action: "code"`（`workspace-code`）与 `action: "connector"`（`ptc:<sha256-24>`）分离，遵循最小权限原则，避免 shell 的 `always_allow` 静默放行外部数据读取。哈希放在第二个冒号分段中，确保服务端的 `permissionMatcherResource` 与桌面端的 `permissionMatchingKey` 不会把不同 PTC 工具集合折叠到同一个 `ptc:read-only` 前缀；Auto 模式下 `ptc:<hash>` 始终弹卡询问。Hyperbot 与 JiuwenSwarm 均原样透传 `ptc_sources` 并经过同一 `prepareShell` 门控，脚本执行期间零弹窗。
- **Fail-closed 只读白名单：** 仅放行经人工审校的内置 `sourceId:toolId`，且同时要求 `readOnly === true`、`kind !== "artifact-plan"`、`permission.action === "connector"`（见 `packages/mcp-sources/src/ptc-allowlist.ts`）。所有 `artifact-plan` / 下载准备工具、缺失或为 `false` 的 `readOnly` 工具以及自定义 MCP 连接器一律拒绝。
- **预算、取消与脱敏：** API 侧默认限制单次执行最多 100 个预算单位、并发 4、单批 20、请求体 256 KiB、累计响应 10 MiB、单次超时 60 s、总 TTL 10 min。执行结束（`finally`）或父信号取消时关闭 bridge 并清理 UDS socket。`SD_PTC_SOCKET`、`SD_PTC_TOKEN`、`SD_PTC_URL` 已加入 `PROFILE_RESERVED_KEYS` 防止会话环境覆盖；`ptcBridge` 会从重启安全的 `ShellExecutionContext` 中剥离，token 在 Runner 与 `ProvenanceRecorder` 双层脱敏。
- **审计与 Memory Graph：** 嵌套调用（成功、缓存命中、失败）均写入完整 `McpInvocation`，通过 `parentToolCallId`、`ptcExecutionId` 和唯一合成子 `toolCallId` 关联到父 `run_shell`；轨迹归属通过 `parentToolCallId` 解析且不伪造模型工具步骤。已在图谱注册的工具按调用顺序分配镜像额度，单次调用最多 20 条，每次执行共 200 条，缓存命中同样计入。PTC 对每次图写入最多等待 3 秒确认。超限或写入未确认时，查询结果仍会返回，并在 warnings 中提示。引用未覆盖的记录前，请通过已注册的工具单独检索。

## 4. 执行模型与配额

工作区路径的写法取决于目标 Runner 的沙箱。bubblewrap 把工作区读写挂载到 `/workspace`，因此 `run_shell` 会把命令中的工作区宿主路径改写为该挂载路径。Seatbelt 与直接执行（`sandbox: "none"`，包括 Windows 桌面 Runner）不做任何挂载：`pwd`、`workingDirectory` 与会话环境 profile 携带工作区的宿主路径，`run_shell` 也原样透传宿主路径而不再改写成 `/workspace`（#2071、#2283）。在这类后端上使用宿主路径或相对于 cwd 的路径；bubblewrap 之外 `/workspace` 既不存在也不会被合成。

- **同一 Workspace 单写**：同一物理 Workspace 的写入跨进程串行，不同 Workspace 可并行。执行进程退出并完成 CAS 快照/ref 提交后才释放租约；状态和日志查询不取写锁。
- **配额**（可配置）：
  - 工作区总量默认 **10 GiB**（`SCIENCE_AGENT_MAX_WORKSPACE_BYTES` / 设置项 `runnerMaxWorkspaceBytes`）；**`0` = 不限制**。有限时执行前检查，执行中每 100 ms 轮询，超限 `SIGKILL`。已经超限的工作区不会被拒绝（#2279）：其中的执行可以删除内容，或用同样大小或更小的文件替换现有文件，但不能让工作区超过它首次超限时的大小。Runner 会为该工作区记住这个大小，并且只下调它。让工作区变大的执行会失败，它创建的文件会被移除。如果变大的文件是原本就存在的文件，则在执行之外移除这部分内容或调高配额之前，这个工作区无法启动其他执行。
  - **无单文件配额**（`/health.maxFileBytes` 固定为 `0`）。
  - 执行输出默认保留 **1 GiB**（`SCIENCE_AGENT_MAX_OUTPUT_BYTES` / `runnerMaxOutputBytes`）；超限时截断首尾并标注，**不判失败**；`0` = 不截断。
  - 上传单文件默认 **1 GiB**、单次 multipart 请求默认 **10 GiB**（`uploadMaxFileBytes` / `uploadMaxRequestBytes`）；`0` = 不限制。
- **超时**：旧同步端点支持执行时限（默认无限），到时终止进程；受管理 Shell Execution 的客户端等待期限不触发自动终止。
- 无 CPU/内存 cgroup 配额（`RESOURCE_LIMIT_MODE = "none"`）；Linux 上可通过 `taskset -c` 亲和性限制 Runner CPU 核数：按数量取允许核列表的前 N 个（`SCIENCE_AGENT_MAX_CPU_CORES` / 请求 `maxCpuCores`）或按核号列表（`SCIENCE_AGENT_CPU_CORE_IDS`，如 `0-1,4` / 请求 `cpuCoreIds`），两者互斥；所有任务共享所选核，非 Linux 不生效；修改限制会让下一次执行重建持久内核/Shell。

### 如何查看 / 修改配额

```bash
# 查看 API 上传限额与 runner 回退值
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:4310/health | jq '.workspace, .runner.maxWorkspaceBytes, .runner.maxFileBytes, .runner.maxOutputBytes'

# 查看/修改持久化系统配额（对新执行立即生效）
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:4310/api/quota-settings
curl -s -X PUT -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
  http://127.0.0.1:4310/api/quota-settings \
  -d '{"runnerMaxWorkspaceBytes":10737418240,"runnerMaxOutputBytes":1073741824,"uploadMaxFileBytes":1073741824,"uploadMaxRequestBytes":10737418240}'
```

也可在 Desktop → 设置 → **配额** 中调整（Upload per file / Upload per request / Workspace total / Execution output，单位均为 GiB；勾选 Unlimited = 0）。上传区提示与 `/health.workspace` 使用同一套持久化值。

环境变量（需重启对应服务；首次播种设置初始值）：

| 变量 | 默认 | 含义 |
|---|---|---|
| `SCIENCE_AGENT_MAX_WORKSPACE_BYTES` | `10737418240`（10 GiB） | 执行侧工作区总量；`0` = 不限 |
| `SCIENCE_AGENT_MAX_OUTPUT_BYTES` | `1073741824`（1 GiB） | 执行输出保留预算；`0` = 不截断 |
| `SCIENCE_AGENT_WORKSPACE_MAX_BYTES` | `10737418240` | API 上传累计工作区上限；`0` = 不限 |
| `SCIENCE_AGENT_WORKSPACE_UPLOAD_MAX_FILE_BYTES` | `1073741824` | 上传单文件上限；`0` = 不限 |
| `SCIENCE_AGENT_WORKSPACE_UPLOAD_MAX_REQUEST_BYTES` | `10737418240` | 单次 multipart 请求体上限；`0` = 不限 |

## 5. 语言运行时

| 入口 | 执行进程 |
|---|---|
| 常规 `run_shell` | 新建严格模式 Bash；`scriptPath` 仅接受 Bash 脚本，`command` 可启动所选环境的 Python 模块/文件、Rscript 等工具 |
| 旧 Python HTTP 端点 | ephemeral `python3 -I -` |
| 旧 R HTTP 端点 | ephemeral `R --vanilla --slave` |

解释器来自宿主 `/usr/bin` 或科学环境 `/opt/science-env/bin`。

## 6. 科学环境

- **Provisioner**：固定版本 micromamba（Linux x86_64/aarch64 URL + SHA256 来自 Runner、Docker 与发布脚本共用的 `micromamba-releases.json`）。宿主机进程模式首次 setup 按架构下载校验后缓存到 `.sciencediscovery-data/scientific-envs/bin/micromamba`；Docker 镜像构建期下载校验，并在空 data bind mount 首启时从 `/opt/sciencediscovery/provisioner/micromamba` 播种到同一默认路径，所以运行时无需为 micromamba 访问 GitHub。`SCIENCE_AGENT_PROVISIONER_PATH` 可覆盖默认路径。
- **异步 bootstrap**：Runner 监听并可响应 `/health` 后，在后台准备 Python base；`GET /environment-setup` 返回 state、phase、message、error 与时间戳，`POST` 只触发串行重试/补装并立即返回进度。失败不会终止 Runner。
- **基础环境**（固定版本）：冷启动默认只创建只读 Python base（Python 3.12 + numpy/pandas/scipy/matplotlib），不默认下载 R。用户或 Agent 显式创建第一个 R 命名环境时，才按需创建只读 R base（R 4.4 + tidyverse/data.table）。升级前已有的 `starter-r` 会保留。
- **全局 catalog**：base 与命名环境是实例级共享资源，不按 Project 隔离。兼容性上 catalog 仍使用 `starter` / `task` kind；产品语义分别是 base / named。
- **受控软件源**（实例级/全局，不按 Project 隔离）：源设置存于系统级 catalog，不进 Project/Session 覆盖；`condaSource` 与 `pipSource` 各自独立。pip 可选 `Official upstream`（`upstream`）、`Tsinghua TUNA`（`tsinghua`）、`USTC`（`ustc`）或 `Huawei Cloud`（`huawei`），其中 Huawei Cloud 的精确 index 为 `https://mirrors.huaweicloud.com/repository/pypi/simple`；conda 可选前三项，不提供 Huawei Cloud 预设。设置页只显示来源名称，不附加地区描述。解析优先级全程为 **单次显式源 > 全局默认 > 官方上游**：pip 取 `environment_install` 的 `indexUrl`，缺省回落到所选 `pipSource` 预设，再缺省为 `https://pypi.org/simple`；conda 取请求 `channels`，缺省回落到所选 `condaSource` 预设，再缺省为 `conda-forge`。Browser 环境安装入口与 Agent 安装入口共用同一 resolver；`GET|PUT /api/environment-source-settings` 负责读取和保存全局预设。旧 catalog 缺字段或含未知预设时按非严格模式回落 `upstream` 并回写迁移后的设置。conda 安装以 `--override-channels --strict-channel-priority` 强制；`SCIENCE_AGENT_SCIENTIFIC_CHANNELS`（兼容默认仍为 `conda-forge`）依旧是 operator 侧的频道白名单，但 TUNA/USTC 内置预设中的精确频道 URL 始终被 Runner 视作受控白名单的一部分，即便 operator 仅列出 `conda-forge` 也会接受——这是落实全局镜像选择的必要扩展，副作用是 operator 无法仅凭该变量完全禁止这些预设镜像；自定义任意频道仍须显式列入 operator 白名单，否则被拒绝。设置 `SCIENCE_AGENT_PACKAGE_CACHE_DIR` 后进入离线缓存模式：pip `indexUrl` 仍执行 HTTPS 安全校验，conda channel 仍执行白名单校验；校验通过后，安装命令不访问网络源，而是分别使用 `--no-index --find-links <dir>` 和 `--offline`。pip 网络 index 因而被静默忽略，revision 记 `offline-cache:pip`；CRAN/Bioconductor 在离线模式下被拒绝；本地 wheel 仍从内容寻址副本安装。
- **布局**：`.sciencediscovery-data/scientific-envs/{catalog.json, provisioner/, bin/micromamba, revisions/<env-dir>/<rev-dir>/, snapshots/rev-<uuid>.json, wheels/<sha256>/<filename>.whl}`。新目录只取公开 ID 的前 12 位十六进制（`task-xxxxxxxxxxxx/rev-xxxxxxxxxxxx`），使默认 Windows 数据目录在 `LongPathsEnabled=0` 时仍处于 `MAX_PATH` 内；catalog 与 API 继续使用完整 `task-<uuid>`/`rev-<uuid>`。旧 full-ID 目录原位解析、不改名，因为 conda prefix 一旦移动，其中记录的绝对路径即失效。命名环境通过 `runtimeRevisionId` 复用同一运行前缀，不为每次更新克隆一份环境。
- **原地更新与追溯 revision**：base 不可删除或直接安装/卸载包；命名环境在环境锁保护下原地更新，成功后生成新快照并前移 `currentRevisionId`。Revision 是追溯记录，不是可供 Agent 选择的历史运行前缀。
- **受控变更**：设置页和 Agent 的 `environment_create/environment_delete/environment_install/environment_uninstall` 都经 API、权限门禁与 Runner 校验；`environment_install` 默认使用 conda，Python 命名环境也可选 pip。pip 的显式源是单独校验的 HTTPS `indexUrl`：仅允许 HTTPS、非空 hostname、不得含凭据、query 或 fragment、长度 ≤2048、无空白/控制字符（首尾空白会被裁剪），Runner 用参数数组传入，不拼接 shell；包列表不接受选项式注入或远程 URL。Agent 可提交当前 Session workspace 相对 `.whl`，Runner 会拒绝路径逃逸/URL，复制到内容寻址 wheel store，复核 SHA-256 后只从持久副本安装，并把来源路径、hash、发行名/版本写入 revision snapshot。设置页没有 Session workspace 上下文，只允许 pip 名称规格。不要用 `run_shell` 直接执行 conda/mamba/micromamba/pip 修改托管前缀；沙箱只读挂载也会阻止该旁路成为正式变更方式。

## 7. 执行生命周期与迁移

HTTP `/execute`、`/execute-shell`、`/shell-executions` 在创建 Workspace 或启动代码之前拒绝 `kernelMode=persistent`。一次性授权也不再静默降级该请求。省略此字段或使用 `ephemeral`；长任务使用受管理 Shell Execution。

持久解释器可能在一次调用返回后留下线程或子进程，越过 Workspace 写锁与快照提交边界继续写入。Linux ephemeral 执行在最终快照和释放租约前结束整个 Bubblewrap PID namespace。在 macOS 上，以及在 POSIX 系统的 `none` provider 上，每次执行使用独立的进程组，命令退出后 Runner 会终止该进程组中剩余的进程，因此后台进程同样无法在执行结束后继续存活；自行创建新会话的进程是例外（#2278）。Windows 的 `none` provider 没有进程组，仍然通过终止进程树来结束执行。受管理后台 Execution 则在真实负载运行期间持续持有写入权；它不是可跨调用复用的交互式 Shell。

服务停止（`SIGTERM` 或 `SIGINT`）会取消所有仍在运行的执行，并在进程退出前把每一项记录为已取消，与请求取消走同一条路径。Runner 最多为此等待八秒；届时仍未结束的执行保持原状，Runner 以状态码 1 退出。`SIGHUP` 以同样的方式停止 socket 模式的 Runner，因为这种 Runner 属于启动它的 SSH 会话；监听端口的 Runner 不处理 `SIGHUP`。被直接杀死的 Runner 无法取消任何执行：在 macOS 和 `none` provider 上，正在运行的执行所启动的进程会留存到自行结束，下次启动时这些执行会被标记为 `unknown`，其工作区被隔离。

历史 Session profile 不再注入。每次显式选择 cwd 与环境，需要的 export 和命令写在同一个脚本中。Python/R 内存不跨调用保留；Notebook 式共享内存不属于本次实现。

终态 Execution 记录携带两个判定，而不是一个。`state` 表示执行是否以已发布的结果结束；`outcome` 表示命令自己的退出码意味着什么（`succeeded`、`command-failed`、`network-denied`、`infrastructure-failed`、`cancelled`）。非零退出是 `completed` + `outcome: "command-failed"`，不会是 `state: "failed"`。对带有 `outcome` 的记录，该状态表示执行结束时没有已发布的结果：什么都没跑，例如提交被拒或沙箱从未启动；或者结果没能提交——这时记录为 `failed` + `outcome: "infrastructure-failed"`，记录上仍带着结果。在 `outcome` 字段出现之前写入的记录，把跑过且非零退出的命令记为 `state: "failed"` 加非零退出码，按同一规则读取。在下"什么都没跑"的结论之前，先看 `outcome` 和结果本身。检查点续跑读的同样是 `outcome`：它只从"跑过且失败"的命令继续，而沙箱从未启动就没有可续的东西。

## 8. Runner 恢复的真实模型 E2E

[`apps/desktop/e2e-real/runner.real.spec.ts`](../../../apps/desktop/e2e-real/runner.real.spec.ts)
包含两条 `tier:l3` 用例，由 merge queue 的 `merge` profile 选入串行 basic
worker，每日与 release 测试也继承执行；普通 PR L2 不调用真实模型。

- **等待分支**：自然语言要求实际执行，受阻时等待用户决定，不直接指定工具名或要求弹卡片。
  检查模型主动调用 `wait_for_runner`，operation ID 对应失败操作，真实前端显示卡片且刷新后保留；
  浏览器取消后，选择进入下一次模型输入，Agent 正常结束且不重新提交代码。
- **结束分支**：用户明确要求环境不可用时解释原因并结束，不等待。
  检查模型实际收到 Runner 故障、给出最终答复，且从未调用等待工具或遗留等待卡片。

故障通过真实 Runner HTTP 服务指向临时目录中不存在的沙箱程序产生，不修改宿主机安全设置，
不模拟模型、不插入卡片、不强制工具选择。Session 仅允许使用该 Runner，执行请求不得进入
Runner 的执行端点。另有不使用模型的 ST 检查故障环境仍可连接、直接执行被拒绝。

在隔离测试实例准备好后，配置 `E2E_API_TOKEN`、`E2E_BASE_URL`（或 `E2E_API_URL`）、
`E2E_LLM_BASE_URL`、`E2E_LLM_MODEL`、`E2E_LLM_TOKEN`，执行：

```bash
cd .e2e
E2E_REAL=1 npx playwright test ../apps/desktop/e2e-real/runner.real.spec.ts --project=real
```

每例限时四分钟，不自动重试。不使用 LLM Judge，保留标准 journey 报告、模型输入与工具协议、
Runner 请求、执行时间和 Provider 返回的 token 用量，失败时也收集。
单次通过不是对模型指令遵循能力的普遍保证；通过轨迹区分模型决策错误与工具未暴露、结果丢失、
前端渲染等框架问题。证据记录所选后端，native 通过不能替代 Swarm 验证，反之亦然。

## 相关文档

- [Shell、环境与 Workspace](../core/execution-workspaces.md)：用户可见的执行行为。
- [control-plane.md](control-plane.md) — API 如何调用 Runner（签名、端点）
- [architecture.md](architecture.md) — 进程模型与端口
- [配置参考](../reference/configuration.md) — 相关环境变量、配额与数据落点
- [Ascend NPU 宿主 Broker](ascend-npu-runner.md) — Ascend NPU Broker 设计背景

## 显式授权的直执恢复

已配置的本机或远程 Runner 可达但沙箱不可用时，Agent 可通过 `request_direct_execution`
提交失败操作 ID、确切 Shell 命令和工作区相对目录。对话中的独立授权卡展示目标
Runner 实例、OS 账号、工作区、命令及失去隔离的影响。拒绝不执行任何命令；批准
只返回决策，Agent 必须用新的 `run_direct_shell` 调用确认返回的范围再执行。
系统 Shell 可以调用 Python，不会自动提升权限。

直执 Shell 不加载 Shell 启动配置，也不继承已激活的 conda 环境。Linux 上启动时使用
`PATH=/usr/bin:/bin`；macOS 上先放 `/usr/bin:/bin:/usr/sbin:/sbin`，再追加 `/etc/paths`、
`/etc/paths.d/*` 以及 Homebrew（`/opt/homebrew/{bin,sbin}`、`/usr/local/{bin,sbin}`）中
实际存在的目录（直执本身已获用户授权且无沙箱限制，因此不做 Seatbelt 目录过滤，#2969）。
系统核心目录仍排在最前，因此裸命令 `python3` 依旧优先命中 `/usr/bin/python3`。使用 Homebrew
或 conda Python 时，应在提交授权的命令中写明已安装解释器的绝对路径，例如目标机器上存在相应
解释器时使用 `/opt/homebrew/bin/python3 -c 'print(42)'` 或
`/usr/local/bin/python3 -c 'print(42)'`。conda 应使用目标环境中 `bin/python` 的绝对路径。
`~/.local/bin`、`~/.cargo/bin` 等用户家目录工具不会自动加入直执 `PATH`，需要时请使用绝对路径。
更换解释器或路径会改变命令，需要匹配的直执授权。

沙箱的 Always Allow 会把主机执行当作普通动作授权，切换到该模式也会结算已在等待的
主机请求。“允许同类操作”按命令类别保留本会话级授权：取程序加上该 CLI 声明的子命令
（`gh issue edit …` 同属 `gh issue edit`，`kubectl get pods …` 同属 `kubectl get pods`，
`gh issue close …` 则是另一类）；未声明子命令的程序只按整条命令匹配，因此
`rm -rf build` 不覆盖 `rm -rf build /etc`，而每条 `git` 命令各自成类
（git 未声明子命令，它的破坏力在 flag 与后续操作数上）。子命令尚未取全就遇到 flag
（如 `gh --repo x issue edit …`）、串联、重定向、命令替换、带引号或经
`sudo`/`env`/`sh -c` 包装的行只按原样匹配。
该授权绑定批准时的 Runner、目标、账号、工作区与目录（同样的命令换到另一台 Runner 或
工作区会重新询问），覆盖本会话的后续 run 与子 Agent，直到通过现有权限管理撤销，
不设固定 TTL。
每个返回的授权在提交前即被消耗，即使提交失败也不可
重用。Runner 重启会改变实例标识，需要重新授权。当前仅支持沙箱故障后的恢复。

执行仍使用 Execution ID、日志、取消、超时、工作区版本和产物溯源；记录包含
`sandbox: none`、`networkPolicy: host`、授权引用及目标/账号/run/Agent。
结果未知时须先核实，不会自动重放命令。通过 `execution_status`、
`execution_logs` 和 `execution_cancel` 观察或取消任务。

直执不等同于沙箱：可访问主机文件、进程、网络和主机存储的凭据，没有 CPU
带宽、内存或网络隔离；已配置的 CPU 核数/核号亲和性限制在 Linux 上仍会生效。Shell 仅注入最小环境而不注入 Runner 服务凭据，但不能保护主机
文件中的凭据。工作区配额和产物记录不代表完整主机审计，主机副作用通常不可回滚。
取消会终止进程组，无法保证终止已逃离该进程组的后代进程。

#276 当前交付范围包括本机和已配置且可达的远程 Runner 临时系统 Shell 恢复。
失败操作固定目标 Runner，授权展示 Runner ID、实例、OS 账号及目标工作区。
Runner 在授权前校验远程逻辑工作区与实际目录，执行前再次校验。授权不能跨
本机/远程 Runner、工作区或账号使用。输入须显式传输，不会隐式复制本机文件。
远程输出保留在该 Runner 工作区，带已提交的工作区版本和执行审计；通过显式
工作区传输取回文件，不把远程路径当成本机产物。

提交前断连不执行命令。提交确认丢失或无法完成状态观察代表结果未知，不能据此
认定未执行。API 保留 Execution ID，不重新提交；须先核实该 ID 和目标工作区。
同一 Agent 在该 Runner 上有未知结果时，阻止新的直执授权。远程超时/取消继续
使用现有执行控制，保留最终错误和工作区版本。

托管环境选择、独立 SSH 运维或故障前直执仍不支持。Runner 不可达时，须使用
独立配置并获授权的连接；本路径不创建 SSH 凭据，也不修复连接。#276 仍保留
未交付的运维范围。提交并构建后可运行 `node test/api/direct-execution-journey.mjs`。
该旅程的远程目标是独立数据目录、显式配置的 loopback Runner，不代表真实跨机
网络或 SSH 验证；模型只使用本地脚本，不调用付费服务。
