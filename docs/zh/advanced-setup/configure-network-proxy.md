# 配置网络代理

本操作指南说明如何在设置页注册代理，并让 LLM、Web 工具或 MCP server 继承默认值、强制直连或使用指定记录。策略解析和出站接入原理见[网络代理机制](../developer-docs/network-proxy.md)，接口字段见 [REST API 参考](../reference/rest-api.md#代理配置)。

## 配置模型

代理记录支持三种来源：

| 类型 | 行为 | 适用场景 |
|---|---|---|
| `custom_url` | 使用加密保存的 `http://`、`https://` 或 `socks5://` URL | 企业提供固定代理地址或带凭据 URL |
| `environment` | 读取服务进程的 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 与 `NO_PROXY`（含小写形式） | 容器、systemd 或启动脚本统一注入代理 |
| `system` | 读取后端所在主机当前用户的 Windows 手动代理或 GNOME 手工 HTTP/HTTPS 代理 | Windows 或使用 GNOME 桌面的 Linux 工作站 |

模块策略统一使用以下值：

- `inherit`：继承全局默认值；这是 LLM、Web 和未单独配置 MCP server 的默认策略。
- `none`：明确直连，并忽略进程代理环境变量。
- `proxy:<id>`：选择注册表中的一条代理。

全局默认值只能是 `none` 或 `proxy:<id>`，避免形成递归继承。仍被全局默认、模型或提供方、Web、MCP 或沙箱网络访问引用的代理记录不能删除，必须先修改引用方。

## Web 配置

打开 **设置 → 网络代理**：

1. 在 **全局设置** 的 **默认策略** 中选择 **不使用代理** 或已登记的代理；在 **代理服务器** 中点击 **新增代理**，选择 **自定义 URL**、**环境变量** 或 **系统设置** 并保存。通常让各模块保持 **继承全局默认** 即可。
2. **默认策略** 与模块策略的修改会立即保存；**代理服务器** 的新增/编辑，以及 **绕过代理** 的新增/编辑，在各自弹窗中点击 **保存**；删除 **绕过代理** 条目会立即保存。**代理服务器** 标题栏的 **测试连接** 会逐个测试已登记的代理服务器（自定义 URL 与环境变量条目；系统设置条目跳过），每项向下载源发一次请求，并把结果显示在对应行上；它不保存设置，也不代表模型认证或所有目标均可达。
3. **模块代理** 中，**内置 Web 搜索与读取** 和每个 MCP 服务各自选择代理或 **继承全局默认**；这些条目直接列在 **模块代理** 下，没有单独的 **Web 策略** / **MCP 策略** 分组标题。
4. 已命名的代理可在 **代理服务器** 中编辑或删除；页面同时保留逗号分隔的 **绕过代理** 列表和模块策略。既有的模型专属代理策略会继续保存并在运行时生效，但当前 **设置 → 模型** 表单没有修改它们的入口。删除代理前需解除对它的引用。

代理列表行隐藏凭据；登录后的用户仍可编辑完整地址。认证 settings API 为编辑器提供自定义完整地址，存储保持加密，请勿分享原始响应。把记录改为 `environment` 或 `system` 会删除旧密文。

环境条目的认证 settings 响应会给出实际生效变量名与已配置/未配置/无效状态，凭据和查询参数脱敏。小写变量优先，包括显式空值。HTTP 使用 HTTP_PROXY，再回退 ALL_PROXY；HTTPS 使用 HTTPS_PROXY，再回退 ALL_PROXY。平台本地回环 HTTP/WebSocket 通信自动直连，不受外网代理故障影响。

## 安装、Runner 环境与失败恢复

UI 尚未启动时，在实际执行安装的终端或服务中导出 `HTTP_PROXY`、`HTTPS_PROXY`，或 `ALL_PROXY`。浏览器使用系统代理不代表终端继承了代理。构建时 micromamba 下载使用这些变量，内置 Runner 的新环境准备和安装操作使用已保存的全局路由。版本固定、SHA-256 和 TLS 校验不变。

保存不打断在途请求。另一个终端修改环境变量不能更新已有进程，需要重启相关服务。远程 Runner 环境操作同样接收全局策略；环境模式在远程解析其自身变量，不复制 API 宿主机环境。指定代理若使用 localhost，会被远程环境操作拒绝，请使用远程可达地址或远程进程的环境配置。代理凭据不写入环境产物、不注入沙箱代码。

指定代理失败不会静默回退直连。根据失败组件、阶段和底层网络错误修正配置，再重试环境准备；已验证工具与缓存继续复用，无需重装应用或清空数据。不新增外网启动预检门禁；代理配置也不会授予沙箱联网权限。

### URL 协议与认证格式

- 普通 HTTP 代理：`http://host:port`，例如 `http://proxy.example.test:8080`。
- 代理服务器端自身使用 TLS 时：`https://host:port`，例如 `https://proxy.example.test:8443`。目标网站是 HTTPS 并不表示代理 URL 必须使用 `https://`。
- SOCKS5 代理：`socks5://host:port`，例如 `socks5://proxy.example.test:1080`。项目当前使用的 Undici 8.12 对 SOCKS5 的支持为实验性但已端到端启用（Windows 桌面壳会把系统 `socks=` 条目镜像为栈的 `ALL_PROXY=socks5://…`）；不承诺 `socks5h://` 或其他未验证协议。
  - SOCKS 策略只通过 `all_proxy` 传递给子进程：`pip`/`conda`（requests 系）拒绝 `http_proxy`/`https_proxy` 中的 `socks5://` 值，而 `micromamba`（curl 系）两种方式都能从 `all_proxy` 解析。受管 Python 初始环境内置 `pysocks`——pip 的 SOCKS 支持正需要这个模块。对于在本契约生效前克隆出的存量任务环境，Runner 会在其首次走 SOCKS 路由的 `pip install` 之前把 `pysocks` 装入该环境，因此无需重建存量任务环境。离线缓存安装（`SCIENCE_AGENT_PACKAGE_CACHE_DIR`）要求已种缓存中本来就有 `pysocks`；在离线主机上启用 SOCKS 策略前请先更新缓存。
- 用户名/密码认证：`scheme://username:password@host:port`。

用户名或密码包含 `@`、`:`、`/`、`#`、`%`、空格等 URL 保留字符时，必须先进行 percent-encode。例如用户名 `research@team`、密码 `p@ss:word` 可以写成：

```text
http://research%40team:p%40ss%3Aword@proxy.example.test:8080
```

上例仅为合成格式示例。不要在文档、命令历史、日志或截图中记录真实凭据。
