# 内容寻址存储（CAS）

ScienceDiscovery 通过 `@sciencediscovery/cas` 包保存不可变的审计与产物内容。业务模块调用统一 API，不各自实现存储布局；引用统一使用 `CasObjectRef { hash, size }`。

## 地址与布局

`CasStore` 对原始字节计算 SHA-256。64 位小写十六进制摘要同时是对象身份与地址：

```text
<data-dir>/versioning/data/blobs/sha256/<完整摘要>
<data-dir>/versioning/agent-state/blobs/sha256/<完整摘要>
```

两池均采用 OCI image layout（oci-layout、index.json、blobs/sha256）。只有本地沙箱工作区文件字节进入 Data Pool；stdin/stdout/stderr、读取观察、Prompt、响应、tree 元数据和状态记录进入 Agent State Pool。CasStore 默认写 State Pool，工作区文件写入方显式选择 data。旧裸 hash 接口兼容读取两池和原 cas/sha256/<前两位>/<hash>，旧对象无需移动。新 DataRef/AgentStateRef 接口在类型和运行时均校验所属池。

包提供 hash、sha256File、put/putFile、has、read 和 verify。新对象写临时文件并 fsync，以不覆盖的原子 hard link 发布，再同步目录（Windows 上目录同步为 no-op：NTFS 无目录 fsync 语义，持久化由卷级策略保证）；已有对象必须校验，不静默覆盖损坏内容。putFile 流式读取；read 校验 hash，typed read 额外校验 size 和 pool。

## CAS 与工作区变更检测

Runner/API 的 UI 变化投影仍比较 size:mtimeMs；版本化 WorkspaceTree 不信任该缓存，在写入者完成后全量 hash。Linux 文件名和 symlink target 按原始字节 base64url 保存，名称按字节排序、大小写敏感、不做 Unicode 规范化；保存执行位和空目录，mtime/uid/gid/xattr 不进入身份。拒绝 FIFO/socket/设备文件，不跟随符号链接。采集期间检测到变化会失败；未受控后台写入不属于 barrier 保证范围。

- 工作区快照负责路径级变化、执行审计和 UI 事件。
- CAS 负责不可变字节与内容去重。
- 产物目录决定哪些归档值成为用户可见 Artifact。

因此只改时间戳可能产生新的 derivation、但复用已有 CAS 对象；反过来，CAS 中存在的未声明执行输出不会自动成为用户可见产物。

## 写入方与消费方

| 写入方 | 内容 |
|---|---|
| `ProvenanceRecorder` | 代码、stdout、stderr、环境快照和文件 derivation |
| 产物注册 | 上传、下载或显式声明的产物内容与版本 |
| Prompt Manifest | 模型输入、系统提示、响应和错误文本 |
| MCP / Web 治理 broker | 请求、原始响应和规范化结果快照 |
| Paper 服务 | PDF、视觉输入、请求、响应和 manifest |
| API 环境镜像 | 从 Runner 复制的环境快照 |

完整性检查与 Reviewer 使用 `verify`；产物内容、diff、预览、看板和候选解析使用 `read`。记录只保存 `CasObjectRef`，不重复保存内容。Runner 环境存储有独立的 revision 生命周期，虽也使用 SHA-256 校验，但不是 `CasStore` 消费方。

## 生命周期与恢复

VersionStore.putRecord 使用 RFC 8785 JCS、schemaVersion 和强引用依赖计算内容身份，validateClosure 是全量审计，始终重新哈希全部可达字节。ref 提交使用 validateClosureForCommit：只重新哈希当前 `VersionStore` 实例尚未准入的对象，遇到已准入对象即停止向下遍历，因此单次提交的开销取决于上次提交后新发布的对象，而不是轨迹长度。一次成功的提交校验或全量审计验证了对象字节（record 还包括其完整依赖闭包）后，该对象被准入；准入只在完整闭包通过后发布。以普通 blob 身份准入的字节，被后续引用声明为 record 时仍会解析。信任边界：准入依赖 CAS 只追加、对象发布后从不改写或删除（见下文），并假设本进程校验过的对象不会被存储之外的操作修改；不把文件元数据当作证据。这类带外修改不会被同一实例后续的提交发现，而由每次 `read`、`readRecord` 和导出读取（都会重新哈希）、validateClosure，以及新实例的首次提交（准入集合为空）发现。每个 Agent run 打开自己的存储，因此首次提交会把继承的历史完整校验一次。实例一旦观察到已准入对象读取失败，就清空全部准入，正在进行的校验也不会准入其结果。未知 schemaVersion 拒绝读取，不做隐式原地升级。

生产 createAgentRun 创建行为 AgentManifest、血缘 AgentRevision 和初始状态；每个模型 turn 通过可等待 Runtime lifecycle 顺序提交 before state、实际 context/model input、整批工具结果、after state、actions/eventSegments、TrajectoryStep。State 将完整运行 transcript 与压缩后的模型 history 分开，另保存原始观察、工具可见性/loop 状态，以及计划、Artifact、权限、环境和子 Agent 权威记录。DurableContextStore 仅作为上下文投影。ModelContextSnapshot 的精确边界为 ProviderModelClient.invoke 输入，不保存 HTTP 认证。

versioning/refs.sqlite 使用 WAL/FULL 保存 live refs 和只追加的 history refs。StepCommitCoordinator 校验类型、归属和闭包后，在比较交换事务中更新 head 与 history；失败传播给 run。崩溃后 head 只能是旧完整值或新完整值。开发者可用 readRecord、roots、validateClosure 检查，不新增 Web 接口。版本存储必须位于 Agent 工作区之外。

持久 kernel 堆、远端副作用、Memory Graph 不做快照，显式标注仅引用或不可回退。deferred 提升只改变 State/Context，不改变 Manifest。当前不实现 Fork、跨实例恢复、GC、OCI 导入/导出、Evaluation 或版本浏览器。

CAS 只追加，没有修改、删除、清理或列举接口。删除 Session 可以删除物理工作区与执行记录，但保留的 Project Artifact 仍从 CAS 解析；删除 Project 可能留下无引用对象。

垃圾回收尚未实现。未来收集器必须先标记 Artifact 版本、derivation、执行与 Prompt Manifest、MCP/Web 审计、Paper 记录和环境镜像中的全部活引用，再清除未标记对象；不能只按年龄删除，因为长期 Project Artifact 可能比来源 Session 工作区存活更久。

中断写入可能留下 `.tmp`，但不会留下半截正式对象。仅在没有写入方运行时才可清理过期临时文件。`verify` 失败表示内容与地址不符，应报告损坏，不应原地覆盖不可变地址。

## Agent 编辑已有 Artifact

`materialize_artifact({artifact_id, version, path})` 从当前 Project 的固定版本流式复制原始字节到调用 agent 自己的本地工作区。主 agent 和 native task 分发的 Swarm 子 agent 使用同一接口；工作区仍然隔离。返回 `artifact_id`、`version_id`、版本号、路径、SHA-256 和大小，不返回文件正文。

复制复用工作区写入锁、临时文件、哈希/大小校验和原子发布。同路径同内容可重试；不同内容、路径越界、符号链接、跨 Project 或源内容损坏会失败，不覆盖本地编辑。

agent 随后用适合格式的工具修改文件，或重新运行生成工具（例如修改数据后重新生成 PDF），再调用：

```json
{"artifact_id":"original-id","base_version_id":"materialized-version-id","path":"edited-report.md","force_new_version":false}
```

以上参数传给 `declare_artifact`。显式修订沿用原 Artifact ID 和名称，新增不可变版本，并将基准版本记录为输入依赖。当显式 publish 的 `content.hash`、`content.size` 和 `mediaType` 与最新版本完全一致时，该调用是 no-op：直接返回该最新版本，既不写新版本，也不写基准版本的输入依赖边，`currentVersion`/`updatedAt` 不变；`force_new_version` 默认为 `false`；需要为未变化的字节强制生成新版本号（例如仅补充注释或说明的重发）时，显式传 `true` 退出该行为。现有引用 chip 映射随版本保留，新声明的同名映射覆盖旧映射；这不替代对引用正确性的审核。文件内容不会被通用文本转换，二进制和特殊格式仍由相应工具负责编辑；已有 Artifact 的 kind 不允许跨版本改变。

发布要求基准版本仍为最新；否则返回 `ARTIFACT_VERSION_CONFLICT`，本地编辑保留。agent 应获取最新版本到另一条路径并显式合并，不能静默覆盖。相同工具调用的重放复用已发布版本（持久化 publication ID），不同内容的重放报冲突。比较与目录更新在当前单进程 SessionStore 内同步完成，沿用现有目录持久化机制，不提供多 API 写进程之间的分布式锁。

旧的 `declare_artifact(path/name/paths)` 调用在同一 Session 的链上保持兼容。Project 级链仍然保留：同 path 同名产物在同一研究范围内是一个产物。仅凭 path 的声明若解析到的产物由另一个 Session 创建，则不再静默追加，而是返回 `ARTIFACT_SESSION_CONFLICT`，消息中给出解析到的 `artifact_id` 与当前版本 ID；同时提供 `artifact_id` + `base_version_id` 续写该链（CAS 生效），或传 `new_artifact: true` 声明为独立产物。若新产物名与已有产物仅大小写或 Unicode 拼写不同，则返回 `ARTIFACT_NAME_COLLISION`：在大小写不敏感的桌面文件系统上二者是同一个文件；请改用已有拼写，或带 `artifact_id` + `base_version_id` 续写已有链，`new_artifact: true` 不能绕过该规则。显式修订只接受单文件 path，不接受 name 或 paths。本接口不共享父子目录，不自动分发依赖，不限制工具生成文件；远端 Runner 的文件应先通过已有 workspace transfer 流程转入本地工作区。
