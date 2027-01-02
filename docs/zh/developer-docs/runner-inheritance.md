# Project 与 Session 的 Runner 继承

Project 提供 Session 的默认设置，不是 Session 可选机器的权限上限。

## 三层职责

- **设置 → 运行环境**维护全局机器目录、连接方式、凭据和可用状态。选中一台 Runner 后进入**连接与资源**和**科学环境**区块，按 Runner 管理 Python/R 环境；全局软件包源位于概览底部。
- **Project**：Project 的 `runnerIds` 字段是其下 Session 可使用的完整机器列表。桌面端不再渲染按 Project 的机器白名单，该字段通过 `PATCH /api/projects/:id` 设置。未单独选择的 Session 跟随它，包括后续修改。
- **Session**：显式设置的 Session `runnerIds` 会替换 Project 列表。桌面端没有会话级 Runner 行，需通过 `PATCH /api/sessions/:id` 设置。

内置 Runner（`local`）始终在目录中。远程名单只是让机器成为候选，主 Agent 和子 Agent 的实际命令仍按本次选择的 Runner ID 执行；文件仍显式同步。

## 精确定义

| Session 的 `runnerIds` | 生效规则 |
|---|---|
| 未设置 | 继承 `Project.runnerIds`；历史 Project 的 `remoteRunnerHostIds` 读作 `local` 加这些主机；两者都没有时使用实时目录 |
| 数组（含 `[]`） | 完整替换 Project 列表；`[]` 禁用该 Session 的所有 Runner，包括 `local` |
| 更新请求传 null | 清除覆盖，恢复动态继承 |
| 更新请求省略字段 | 保持现有选择 |

例如 Project 只允许 A 时，Session 可以独立允许 B 或 A+B。Project 之后移除 A，不影响已覆盖的 Session；只影响仍处于继承模式的 Session。Project 列表为空，也不妨碍 Session 独立选择 B。由于 `local` 是 `runnerIds` 中的普通 ID，显式列表必须包含它才能保留内置执行。写入 `runnerIds` 时还会同步派生旧的 `remoteRunnerHostIds` 字段（不含 `local`），供旧读取方使用。

### Evolve 的 NPU 调度（v2）

Evolve 每次提交新任务时读取上述生效列表。仅选择 `local` 时，内置 Runner 使用会话工作区和本机已勾选的 NPU。空列表禁用执行。列表中有远程 Runner 时，继续按列表顺序选择第一个已连接的远程 Runner。所有远程 Runner 离线时，任务不会自动转到本机。

目标 Runner 至少要勾选一颗 NPU 芯片。检测到设备并不会自动授权使用。即使后续更改选择，查询和取消仍发往原来接收任务的 Runner。

## 校验与安全边界

独立选择并非跳过校验：主机必须在全局目录中已登记、具有当前支持的执行能力；未知或不可用机器不能新增到选择中。实际执行和提示目录仍只使用该 Session 的有效候选，并过滤当前不可用机器。不得再用 Project 名单做第二次交集或作为 Session 选项过滤条件。

已被 Project 或 Session 引用的全局机器不能直接删除，需先解除对应选择。保存密码、主机密钥信任、Runner 沙箱与工作区边界不因继承规则改变。

## 设置写入

设置没有统一的底部保存按钮：每个面板在操作时即写入，关闭设置不会回滚已保存的修改。桌面端不再渲染按 Project 或按 Session 的机器白名单（也没有会话级 Runner 行）；请通过 `PATCH /api/projects/:id` 或 `PATCH /api/sessions/:id` 的 `runnerIds` 修改，Session 上传 `null` 可恢复继承。连接/断开机器、编辑其资源或环境，都是**设置 → 运行环境**下各自独立的逐行写入。

## 运行环境与工作区管理

每次为远程 Runner 建立连接、准备远端环境时（首次部署与之后的重连都算），控制面除了确保 Runner 自身的二进制就位，还会把固定版本的 micromamba 按 SHA-256 校验后放到该机器的 `<数据目录>/scientific-envs/bin/micromamba`。这是为隔离网络上的算力机器准备的：它们通常没有到发布站点的出口，而部署它们的控制面有。机器上已有同一固定版本时只读一次校验和，不传输；控制面自己也拿不到发布件时不阻断连接，Runner 会在自己的环境初始化状态里说明缺什么、以及可以用镜像（`SCIENCE_AGENT_MICROMAMBA_BASE_URL`）还是本机路径（`SCIENCE_AGENT_PROVISIONER_PATH`）解决。

远程机器的时钟与本安装不一致是内网常态（有些机器根本连不上 NTP 源）。Runner 校验执行签名时只接受与自身时钟相差 30 秒以内的时间戳，因此控制面在连接时就从 Runner 自己的应答里量出固定偏差，并在为该 Runner 签名时按它的时钟写时间戳；偏差超过 30 秒会在机器卡片上提示，提醒把机器的 NTP 配好——机器自身的日志和文件时间仍然是偏的。

反过来，**记录一律用本安装的时钟**：Runner 报回来的执行开始/结束时间在客户端边界就按同一偏差换算回本地时钟，既保留 Runner 实测的时长，又不会让某台机器的时钟把时间线搅乱。

在**设置 → 运行环境**中先选择 Runner，再进入**科学环境**管理其 Python/R 环境。远端操作经主程序 API 转发到对应 Runner，SSH 仍只走隧道，自行部署仍走已配置端点；未连接不会回退到本地。包源偏好保持全局，远端环境及 revision 不合并到本地同名目录。

已知的远端 workspace 及其同步历史仅通过 API 提供：`GET /api/runners/:runnerId/workspaces` 列出本程序已知的 Session workspace（包括已归档 Session 和取消选机后的历史使用），`GET /api/sessions/:sessionId/remote-workspace/sync-records` 返回单个 Session 的同步记录。位置可能为空或尚未创建；这不是扫描远程机器全部磁盘目录。桌面端没有工作区清理页面。删除通过 `DELETE /api/runners/:runnerId/workspaces/:sessionId` 或 `DELETE /api/sessions/:sessionId/remote-workspace/delete?hostId=…` 完成，清理该 Session 在该 Runner 上的目录（含子 Agent 子目录），不清理本地文件、产物或历史记录；活跃运行期间拒绝。文件传输仍由模型显式发起。

桌面端不提供会话级 Runner 选择或远端工作区清理控件。

## 回归入口

- services/api/src/store.test.ts：独立选机、默认值变化、清空与恢复继承、未知/不可用机器校验及重载。
- services/api/src/remote-runner.test.ts：Project 默认为空时主/子 Agent 工作区操作仍按 Session 选择授权。
- apps/desktop/e2e/remote-hosts.spec.ts：运行环境导航、机器注册与连接、按 Runner 管理环境、NPU 勾选，以及浏览目录不改变 Project 可用性。
