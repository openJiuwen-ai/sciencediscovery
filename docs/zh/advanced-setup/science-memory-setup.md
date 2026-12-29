# 安装 Neo4j 与配置科学记忆

科学记忆（ScienceMemory）是 ScienceDiscovery 的可选功能，把一个会话的研究目标、每一步任务、运行的代码、产出的文件，到最终报告里每条带引用的断言及其证据，存成一张图谱，让"这个结论是怎么来的"可被点击回溯。源码、Docker 与单文件新安装均自动启动 memory-graph 服务，本地文件后端无需 Neo4j。单文件包内置服务及 Python 依赖；如果该可选服务启动失败，启动器报告原因并在关闭科学记忆的情况下继续启动。

## 单文件发行包

照常运行 `ScienceDiscovery serve` 即可。图谱保存在 `<数据目录>/memory-graph/`，不在解包缓存内，升级程序时保留。该服务无需额外安装系统 Python 或 Neo4j。已在设置中关闭科学记忆的用户需要自行开启，启动器不会覆盖已有设置。

- 设置 `SCIENCE_AGENT_MEMORY_GRAPH_AVAILABLE=0` 可跳过服务启动。
- 多实例使用 `SCIENCE_AGENT_MEMORY_GRAPH_PORT`（默认 `17674`）区分端口；已有图谱可用 `SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR` 指向原目录，不自动迁移数据。
- 内置服务仅监听 `127.0.0.1`。启动器自动生成与 API 共享的内部令牌，不是浏览器登录令牌。
- 连接自行部署的服务时，设置 `SCIENCE_AGENT_MEMORY_GRAPH_URL` 和匹配的 `SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN`；启动器不会启动或停止外部服务。
- 服务失败后，修正原因并重启。使用不含该服务的旧 payload 时仍默认不可用，除非配置外部服务地址。

> 本文讲内置的本地文件存储、怎么装 Neo4j 并让后端使用它、怎么在前端用。功能本身的架构、节点/边类型、API 接口见[科学记忆说明](../developer-docs/science-memory.md)；环境变量与端口见[配置参考](../reference/configuration.md)。

## 0. 零配置：本地文件存储

科学记忆不需要任何外部服务。默认使用本地文件存储时，图谱由 memory-graph 侧车自己维护，并以纯文本落盘到：

- 由 `scripts/start-stack.mjs`（桌面宿主进程）或单文件启动器（`ScienceDiscovery serve`）拉起时，是 `<数据目录>/memory-graph/`，其中 `<数据目录>` 即 `SCIENCE_DISCOVERY_DATA_DIR`（默认为 `.sciencediscovery-data/`；原 `SCIENCE_AGENT_DATA_DIR` 仍作为带日志的兼容回退读取）；
- 由 `scripts/start-stack.sh`（源码与 Docker 入口）拉起，或直接启动服务时，是 `~/.science-agent/memory-graph/`——那是服务自身的默认值。

`SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR` 会原样覆盖两种默认值；图谱不会自动迁移：仍留在 `~/.science-agent/memory-graph/` 的安装，一旦改由传入 `<数据目录>/memory-graph` 的入口启动，读到的就是空库。要保留旧图谱，在首次启动前把 `SCIENCE_AGENT_MEMORY_GRAPH_DATA_DIR` 指向旧目录（或直接移动该目录）。

存储内容：

- `nodes.jsonl`：每个节点一行 JSON（`id`、`labels`、`props`）；删除的节点是一行 `{"id": ..., "deleted": true}`。
- `edges.jsonl`：每条关系一行 JSON（`id`、`type`、`src`、`dst`、`props`）。

回放按 `id` 取最后一次写入，所以文件只追加，写到一半崩溃也不丢数据（损坏的末行会被跳过），加载时还会压缩。可以直接 `grep`、`jq`、diff，也方便附在问题报告里。所有会话共用一个存储，每个节点都带 `session_id`。`/health` 返回 `{"status": "healthy", "backend": "local"}`。

后端是后端设置（`backend` 为 `local` 或 `neo4j`），通过 `PUT /api/memory/settings` 选择；Neo4j 的地址、用户名、密码也在同一接口设置（见第 2 节）。只保存凭据不会切换存储；选了 Neo4j 但连不上时保持 `degraded`，不会悄悄回退，两边的历史不会分叉。`SCIENCE_AGENT_MEMORY_GRAPH_BACKEND`（`local` 或 `neo4j`）只决定侧车在 API 首次推送之前的取值。

本地存储适合单用户、每个会话几千个节点以内的图。更大或多人共享的部署，或想用 Neo4j Browser 时，请选 Neo4j。要把本地历史迁到 Neo4j（单向、可重复执行）：

```bash
NEO4J_PASSWORD=yourpassword python -m sciencediscovery_memory_graph.export_to_neo4j \
  --http http://127.0.0.1:7474 --user neo4j
```

下面各节只有在你想用 Neo4j 时才需要。

## 1. 可选：安装 Neo4j

需要的是：

- 一个 Neo4j 5.x 服务（Community 版即可）；
- 它的 HTTP 端口 7474 可被 ScienceDiscovery 进程访问（默认都在同一台机器、走回环）；
- 用户名（默认 `neo4j`）和密码。

> 注意：连接走的是 Neo4j 的 HTTP 端口（7474），不是 Bolt 端口（7687）。Bolt 端口不用配。Neo4j 装好后会在 7474 提供 HTTP、7687 提供 Bolt，科学记忆只用前者。

### 1.1 方式 A：用 Docker（推荐，最简）

这是 UI 里也提示的快速启动方式。在装好 Docker 的机器上：

```bash
docker run -d --name neo4j \
  -p 7474:7474 -p 7687:7687 \
  -e NEO4J_AUTH=neo4j/你的密码 \
  -v neo4j-data:/data \
  neo4j:5
```

- `-e NEO4J_AUTH=neo4j/你的密码`：首次启动设置初始用户名（固定 `neo4j`）与密码。把"你的密码"换成你自己的强密码，这个密码稍后要填进 ScienceDiscovery 的 **设置 → 科学记忆**。
- `-p 7474:7474`：暴露 HTTP 端口，科学记忆用这个端口连。
- `-v neo4j-data:/data`：用 Docker 命名卷持久化图数据，删容器不丢数据。

启动后等几十秒，访问 <http://127.0.0.1:7474> 能打开 Neo4j Browser 登录页即说明 Neo4j 已就绪（用 `neo4j` / 你设的密码登录验证）。

如果要随 ScienceDiscovery 一起拉起、一起停，把上面的 Neo4j 容器加进你自己的 Compose 文件即可，但不要改 ScienceDiscovery 自带的 `docker-compose.yml`，那个文件只负责 ScienceDiscovery 自己。

### 1.2 方式 B：Linux 原生安装（不想用 Docker 时）

以 Debian/Ubuntu 为例，安装 Neo4j 官方仓库后用 apt 安装：

```bash
# 导入 Neo4j 官方签名 key 与仓库
sudo install -d /etc/apt/keyrings && \
wget -qO- https://debian.neo4j.com/neotechnology.gpg.key | \
  sudo gpg --dearmor -o /etc/apt/keyrings/neotechnology.gpg
sudo chmod a+r /etc/apt/keyrings/neotechnology.gpg
echo "deb [signed-by=/etc/apt/keyrings/neotechnology.gpg] https://debian.neo4j.com stable latest" | \
  sudo tee /etc/apt/sources.list.d/neo4j.list
sudo apt-get update && sudo apt-get install -y neo4j
```

> 上面的 key 下载地址与仓库地址以 [Neo4j 官方安装文档](https://neo4j.com/docs/operations-manual/current/installation/linux/debian/)为准，不同发行版步骤不同，请按官方文档对号入座。RHEL/openEuler 用 `dnf`，Alpine 用 `apk`。

安装后设初始密码并启动：

```bash
sudo neo4j-admin dbms set-initial-password 你的密码   # 首次设置
sudo systemctl enable --now neo4j                       # 开机自启 + 立即启动
```

启动后同样访问 <http://127.0.0.1:7474> 验证。如果需要远程访问或改端口，编辑 `/etc/neo4j/neo4j.conf` 后 `sudo systemctl restart neo4j`，但本地部署默认回环配置即可，不用改。

### 1.3 验证 Neo4j 就绪

不管哪种安装方式，确保这两点成立：

1. `curl -s http://127.0.0.1:7474` 返回 JSON（含 `neo4j_version`）；
2. 能用 `neo4j` / 你设的密码登录 <http://127.0.0.1:7474>。

Neo4j 不必与 ScienceDiscovery 同时启动，但科学记忆要写图或读图时它必须在线。Neo4j 临时不可达时科学记忆会静默降级，不报错、不阻断对话。

## 2. 在设置里启用并查看科学记忆

存储后端与 Neo4j 连接由后端设置管理；当前桌面端的 **设置 → 科学记忆** 只提供记忆开关和实时状态，不再显示“存储后端”或 Neo4j 地址、用户名、密码的编辑控件。

### 2.1 打开设置

1. 打开 ScienceDiscovery Desktop 客户端（默认 <http://127.0.0.1:4310>）并登录。
2. 点左侧窄栏底部的 **设置** 按钮，打开设置面板。
3. 在左侧分组列表的 **智能** 分类下选择 **科学记忆**。

### 2.2 页面上的控件

| 控件 | 行为 | 默认 |
|---|---|---|
| 启用科学记忆（开关） | 关闭后不再写入或读取记忆，已有图谱数据保留 | 开（新安装；Docker 中为关） |
| 状态与 **重新检查** | 开关开启时显示记忆服务当前状态，并可手动重新检查；关闭时隐藏 | — |

- 状态标签取自 `/api/health` 的 `memoryGraph`：**运行正常**（`healthy`）、**连接失败**（`degraded`；API 的 `needs-password` 也显示为此状态）、**凭据被拒绝**（`unauthorized`）和**状态未知**（读取失败）。开关关闭时页面不显示状态行。状态每 15 秒自动刷新一次。
- 密码只写不回。后端用 AES-256-GCM 加密存进数据目录，浏览器永远拿不到原文。保存密码不会自动打开开关；需要单独切换开关。
- 要选择 Neo4j 后端，调用受认证的 `PUT /api/memory/settings`，提供 `backend: "neo4j"`、`neo4jHttp`、`neo4jUser` 和只写的 `neo4jPassword`（`null` 清除密码）。保存时后端会把后端选择与连接信息经回环、Bearer 保护的内部端点推给记忆图侧车（sidecar）；如果侧车重启后回到 `local`，读取设置时会再次尝试推送所选后端。
- 启动时的 `SCIENCE_AGENT_MEMORY_GRAPH_BACKEND`（`local` 或 `neo4j`）只决定侧车在 API 首次推送之前的取值；`.env` 里的 `SCIENCE_AGENT_MEMORY_GRAPH_NEO4J_PASSWORD` 仅作为旧安装的一次性密码种子。

### 2.3 确认连上了

打开 **设置 → 科学记忆**，查看开关旁的状态；需要时点 **重新检查**。显示“运行正常”表示所选存储可用。也可以在报告中点击引用 chip：开关关闭、服务不可达或内部令牌不一致时，记忆卡会说明对应情况。

## 3. 在前端使用科学记忆

开关开启且状态为“运行正常”时，会话执行过程中会自动把任务链、产物、引用链写进图。前端只读；所有读请求经控制 API 反向代理到侧车，浏览器不直连 7474 或 17674。

### 3.1 从报告引用打开记忆卡

最终报告里的引用 chip 可点击：

- 证据、上传数据文件或数据库记录 chip（如 `[evidence1]`、`[sourcefile1]`）打开 **Scientific memory** 记忆卡。卡片有 **预览** 与 **溯源** 两个标签：前者展示证据内容与来源摘录，后者把上游来源（证据来自的论文、上传文件或网页）以卡片列出，便于逐条核验“结论从哪来”。上传文件的来源预览优先显示引用时的快照：按 SourceFile 记录的 `content_hash` 匹配产物版本或哈希一致的工作区内容，即使文件被编辑或发布了更新版本也显示引用快照；无法解析引用快照时，会明确标注当前显示的是已变更的最新内容，而不是静默替换。证据记录可以在卡片中删除；仍引用它的报告仍可打开，但该引用会显示“未找到”。
- 产物 chip（如 `[artifact1]`）直接打开对应产物，而不是记忆卡。
- 记忆服务不可达、拒绝内部令牌或开关关闭时，卡片会说明对应情况，并提供重试或 **打开科学记忆设置** 的入口。

当前客户端没有图谱画布或独立记忆浏览页；需要程序化查询节点或链路时，使用 [科学记忆说明](../developer-docs/science-memory.md) 中的控制 API。

## 4. 报告里的引用 chip

科学记忆开启后，智能体写最终总结报告时会带可点击的 `[alias]` chip（引用标签）。报告正文里的每个 chip 对应一段被引用的内容，可能是从论文或上传 PDF 抽取的证据、上传的数据文件、数据库记录，也可能是代码跑出的产物。证据/文件 chip 打开记忆卡，产物 chip 打开对应产物；无 chip 的报告会被视为未完成。

## 5. 排查

| 现象 | 排查方向 |
|---|---|
| 设置页显示“连接失败”（`degraded`） | 侧车不可达，或选了 Neo4j 但 Neo4j 没起、7474 不通、缺少密码，或地址/密码不对。`curl -s http://127.0.0.1:7474` 看是否返回 JSON；检查 `docker ps` / `systemctl status neo4j`；再点 **重新检查**。 |
| 设置页显示“凭据被拒绝”（`unauthorized`） | 记忆服务可达，但拒绝了 API 使用的内部令牌；确认 API 与侧车使用同一个 `SCIENCE_AGENT_MEMORY_GRAPH_INTERNAL_TOKEN` 后重试。 |
| 设置页显示“状态未知” | 读取 `/api/health` 失败；确认 API 进程在运行后重试。 |
| 改了 `src` 重新跑还是旧行为 | 改源码后要先 `pnpm build` 重建再重启，否则跑的是旧产物。 |
| 图谱是空的 | 本会话还没产生执行事件（任务链是在代码执行/文献检索完成时才镜像写图的）。先跑一个任务再说。 |
| Docker 里连不上宿主 Neo4j | 容器走回环时，`127.0.0.1:7474` 指的是容器自己。把 Neo4j HTTP 地址改成宿主在容器内可达的地址（如 `host.docker.internal:7474` 或宿主 IP），并确保 Neo4j 监听非回环。 |

## 6. 下一步

- 功能架构、节点/边类型、完整 API：[科学记忆说明](../developer-docs/science-memory.md)
- 端到端文献调研案例（含科学记忆实战）：[文献调研案例指南](../domains/literature-research.md)
- 环境变量、端口、数据布局：[配置参考](../reference/configuration.md)
