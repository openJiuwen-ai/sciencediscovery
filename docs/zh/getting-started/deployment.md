# 安装 ScienceDiscovery

Windows 与 macOS 使用桌面安装程序，装完之后直接打开应用即可：不需要打开浏览器，也不需要手动粘贴本地服务访问令牌。

Linux 使用预编译单文件发行包：下载后在终端执行一条命令启动服务，再用浏览器打开 Desktop 工作台。

以下截图展示 Windows 首次启动向导；其中工作区选择与环境准备窗口目前为中文界面。

## 前置条件

### Windows

- Windows x64；
- 安装目录约需 2.6 GB 空闲空间；
- 数据目录建议预留 5 GB 以上（首次启动会在其中准备 Python 运行时）；
- 至少一个模型服务商的 API Key（也可以用华为账号登录，通过积分使用模型）。

### Linux

- 使用 glibc 的 Linux x86_64 或 aarch64；Alpine Linux 等使用 musl 的发行版不能直接运行此发行包；
- 整个 Linux 发行包（内置 Node.js、CPython、micromamba，以及内嵌 Hyperbot worker 及其原生 Python 扩展）都要求 glibc 2.28+，且需要兼容的 libstdc++；
- Bubblewrap 0.6+，推荐 0.8+，并允许非特权用户命名空间（Debian 11 自带的 0.4.1 版本过低）；
- 首次启动可访问互联网，用于准备运行依赖；
- 至少一个模型服务商的 API Key。

### macOS

- Apple Silicon（M 系列）Mac；macOS 14 或更高；
- 至少一个模型服务商的 API Key（也可以用华为账号登录，通过积分使用模型）。

## Windows 首次启动设置

第一次启动会依次完成三步：选择工作区目录、准备运行环境、登录或配置模型。只需要走一次。

### 配置研究工作区

首次启动会弹出「初始设置」窗口。产物、中间结果和运行环境都会写在这个目录下。
默认目录是 `C:\Users\<你的用户名>\AppData\Local\ScienceDiscovery`，
下方会显示 **目录可写** 和当前磁盘剩余空间（建议 ≥5 GB）。确认后点击 **下一步**。

![配置研究工作区](../../images/install/win-07-workspace.png)

### 等待准备工作环境

首次启动要在数据目录中准备 Python 运行时和依赖，可能需要几分钟到十几分钟，取决于磁盘速度与杀毒软件。
窗口会显示剩余时间；中途可以最小化窗口，准备过程不会中断。

![正在准备工作环境](../../images/install/win-08-preparing.png)

### 登录或配置模型

环境准备完成后进入账号登录页：

- **使用华为账号登录**：登录后即可获得积分，并通过积分免费使用模型；
- **暂不登录，配置自定义模型**：使用自己的模型服务商 API Key。

![账号登录](../../images/install/win-09-login.png)

选择 **暂不登录，配置自定义模型** 后进入 **自定义模型配置**：

- 在 **服务商类型** 中选择预置服务商（DeepSeek、Moonshot Kimi、智谱 GLM、Z.AI、MiniMax、
  Alibaba Cloud Model Studio、OpenAI、Anthropic、Google Gemini、SiliconFlow、OpenRouter、Ollama 等）；
- 如果要接自建或中转服务，选择 **自定义（手填地址）**，再填写 **接口协议**、**基础URL**、**API key** 和 **模型名称**；
- **刷新列表** 可以重新拉取模型列表，**测试时限（秒）** 控制连通性测试的等待时间。

![自定义模型配置](../../images/install/win-10-model.png)

![服务商类型](../../images/install/win-10b-provider-list.png)

![自定义服务商](../../images/install/win-11-provider-custom.png)

填写完成后点击 **测试并继续**。测试通过后，点击 **保存并进入工作台**，保存配置并进入主界面。

![主界面](../../images/install/win-12-home.png)

## macOS 安装与首次启动

1. 从[官网下载页](https://sciencediscoveryai.com/)（点击 **下载 ScienceDiscovery**）或 [Releases 页面](https://github.com/openJiuwen-ai/sciencediscovery/releases)下载 `ScienceDiscovery-<version>-mac-arm64.dmg`。
2. 打开 DMG，把 ScienceDiscovery 拖入「应用程序」。
3. 首次打开若被系统拦截，到「系统设置 → 隐私与安全性」中允许打开。
4. 首次启动与 Windows 相同：选择研究工作区（默认 `~/Library/Application Support/ScienceDiscovery`）、等待准备运行环境，然后登录华为账号或配置自定义模型。登录与模型配置页面随应用语言显示。

> 当前只发布 Apple Silicon（ARM64）安装包，不支持 Intel Mac。

## Linux 安装与启动

### 安装 Bubblewrap

```bash
sudo apt-get install -y bubblewrap   # Debian / Ubuntu
# 或
sudo dnf install -y bubblewrap       # Fedora / RHEL / openEuler
```

### 下载发行包

从[官网下载页](https://sciencediscoveryai.com/)（点击 **下载 ScienceDiscovery**）或 [Releases 页面](https://github.com/openJiuwen-ai/sciencediscovery/releases)下载与你的架构匹配的文件：

```text
ScienceDiscovery-<version>-linux-x86_64
ScienceDiscovery-<version>-linux-aarch64
```

请把文件放在本地磁盘（例如用户主目录），不要放在网络盘或压缩包内直接运行。

### 启动服务

在下载文件所在目录执行：

```bash
mv ScienceDiscovery-*-linux-"$(uname -m)" ScienceDiscovery
chmod +x ./ScienceDiscovery
./ScienceDiscovery serve
```

第一次 `serve` 会准备部分运行依赖，因此需要联网；后续启动会复用已准备好的环境。
如果主机无法联网，请在联网环境提前准备数据目录，或配置可访问的软件源，变量见[配置参考](../reference/configuration.md)。

### 打开界面

直接打开 <http://127.0.0.1:4310>。如果出现连接引导，将 `<数据目录>/secrets/auth-token`
（默认 `.sciencediscovery-data/secrets/auth-token`）中的本地服务访问令牌粘贴到连接页面并保存；
设置了 `SCIENCE_AGENT_AUTH_TOKEN` 时使用该配置值。终端打印的 `Open to sign in` 链接只是快捷方式，无需查找启动日志。

如果 ScienceDiscovery 跑在远程服务器上，推荐用 SSH 转发，不要直接把服务暴露到公网：

```bash
ssh -N -L 4310:127.0.0.1:4310 <user>@<remote-host>
```

然后在本地浏览器打开 <http://127.0.0.1:4310>。

### 常用命令

```text
ScienceDiscovery serve [options]        启动 Desktop 客户端、控制 API 和沙箱 Runner
ScienceDiscovery run [input] [options]  向运行中的 serve 提交 Agent 任务
ScienceDiscovery extract --to <dir>     解出内置运行时，但不启动服务
ScienceDiscovery update [options]       检查并安装更新（Linux 二进制）
ScienceDiscovery version                打印发布版本和内置运行时版本
ScienceDiscovery help                   显示全部命令和选项
```

最常用的启动选项：

| 选项 | 作用 |
| --- | --- |
| `--data-dir <path>` | 指定数据目录 |
| `--host <address>` | 指定 Web/API 监听地址 |
| `--port <port>` | 指定 Web/API 端口 |
| `--runner-port <port>` | 指定 Runner 回环端口（默认 4311） |
| `--env-file <path>` | 从文件读取环境变量 |
| `--skip-sandbox-check` | 允许在沙箱不可用时只启动 UI；此时代码执行不可用 |

默认只监听本机。若必须对外提供服务，请先配置独立认证令牌，并只在可信网络中开放。

## 华为账号登录

华为账号登录是可选的：使用本地访问令牌或自定义模型同样可以进入工作台。默认配置指向公开的账号服务。由 CI 构建的可分发产物——Docker 镜像、binary release 以及 Windows/macOS 安装包——已经内置该地址，直接安装即可，不需要额外设置。

账号服务的源码不在本仓，默认使用公开部署。服务地址由两个变量决定，均从根目录 `.env` 读取：`SCIENCE_AGENT_ACCOUNTS_URL`（本地 API 运行时校验令牌）与 `VITE_ACCOUNTS_API`（Desktop 构建时内联）。把两者都指向另一个部署即可切换；留空 `SCIENCE_AGENT_ACCOUNTS_URL` 则关闭登录；修改 `VITE_ACCOUNTS_API` 后需要重新构建，Docker 部署用 `docker compose build --build-arg VITE_ACCOUNTS_API=...` 传入。

## 常见问题

### 安装时提示需要管理员权限

只有勾选 **所有用户** 时才需要提权。改选 **仅为我安装** 即可用普通用户完成安装。

### 安装程序打开后停在加载窗口

这是安装包自检和解压，通常几十秒内结束。长时间无进展时，把安装包移到本地磁盘（不要放在网络盘或压缩包内）后重试。

### 首次启动准备环境很慢

首次启动会下载并解压 Python 运行时和科学计算依赖。杀毒软件的实时扫描会明显拖慢这一过程；
可以先将安装目录和数据目录加入信任列表。准备完成后，后续启动只需要几秒。

### 模型连接测试失败

按顺序检查：API Key 是否有效、**基础URL** 是否包含 `/v1` 之类的正确路径、
**模型名称** 是否与服务商提供的名称一致、这台机器能否访问该服务。需要代理时见[配置网络代理](../advanced-setup/configure-network-proxy.md)。

### 想更换工作区目录

当前桌面端的 **设置** 中没有修改数据目录的入口：首次启动「初始设置」选定目录后，应用每次启动都会固定沿用该目录，无法在应用内更改。要迁移数据，请先退出应用，把数据目录整体移动到新位置，并在启动配置中指向新位置（源码启动与 `ScienceDiscovery serve` 通过 `SCIENCE_DISCOVERY_DATA_DIR` 指定，见[配置参考](../reference/configuration.md)）；桌面安装包目前不提供更换数据目录的选项。

### 卸载

- Windows：打开 **Windows 设置 → 应用 → 已安装的应用**，找到 ScienceDiscovery 卸载。卸载程序默认保留用户数据（界面设置、运行环境与密钥、智能体实例数据）；只有勾选卸载器中的「同时删除用户数据」，才会一并删除数据目录。
- macOS：打开应用菜单的 **帮助 → 卸载与数据清理…**。把应用拖入废纸篓不会删除数据；在该对话框可查看数据位置，并选择 **删除全部用户数据…**（不可恢复）。
- Linux：删除 `ScienceDiscovery` 二进制；如需同时清除状态，删除数据目录（默认 `.sciencediscovery-data`，或首次启动/`--data-dir` 指定的目录）。

卸载应用本体不会自动改动项目文件；彻底清理前请先确认数据目录和工作区位置。

### Linux 提示缺少 `bwrap`

按上文安装 Bubblewrap 后重试：

```bash
bwrap --version
```

### Linux 代码执行失败，日志提示 `could not build a sandbox`

先确认沙箱条件，再决定是否修改系统设置：

```bash
sysctl kernel.unprivileged_userns_clone
sysctl kernel.apparmor_restrict_unprivileged_userns
```

某些内核没有其中一个 sysctl 键，这是正常情况。若 `kernel.unprivileged_userns_clone` 存在且为 `0`，
说明当前环境禁用了非特权用户命名空间，需要开启后重试；无法修改时联系系统管理员。
若 AppArmor 键为 `1` 且报错为权限不足，先用 `sudo aa-status` 确认 AppArmor 是否启用，
再参考 [Ubuntu 的 AppArmor 说明](https://discourse.ubuntu.com/t/understanding-apparmor-user-namespace-restriction/58007)
为 bwrap 配置 profile。机制细节见[沙箱执行设计](../developer-docs/sandbox-execution.md)。

即使 `/health` 返回 `ok`，代码执行仍可能失败；此时以启动日志中的沙箱错误为准。

### Linux 浏览器提示令牌无效

读取 `<数据目录>/secrets/auth-token` 中的当前令牌，或使用 `SCIENCE_AGENT_AUTH_TOKEN` 配置值，
粘贴到连接页面并保存，无需查找启动日志。请确认填写的是**本地服务访问令牌**，不是模型 API Key。

## 下一步

安装完成后，跟着[端到端体验案例](quick-start.md)用一个完整任务把统计、外部证据、复核和追溯走一遍。
