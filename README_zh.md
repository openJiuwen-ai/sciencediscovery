<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/logo-horizontal-dark.png">
  <img src="docs/images/readme/logo-horizontal-light.png" width="420" alt="ScienceDiscovery">
</picture>

**你的一站式 AI 科研工作站。**

文献、代码、实验、结论全部在本地一站式完成；每一步都留痕，每一个结果都可溯源。

[![官网](https://img.shields.io/badge/%E5%AE%98%E7%BD%91-sciencediscovery--ai.com-1f6feb?style=flat-square)](https://sciencediscovery-ai.com/zh/)
[![Release](https://img.shields.io/github/v/release/openJiuwen-ai/sciencediscovery?label=Release&style=flat-square)](https://github.com/openJiuwen-ai/sciencediscovery/releases)
[![License](https://img.shields.io/badge/License-Apache%202.0-6e7781?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6e7781?style=flat-square)](#系统要求)
[![Docs](https://img.shields.io/badge/Docs-EN%20%7C%20ZH-6e7781?style=flat-square)](https://sciencediscovery-ai.com/zh/docs/)

[English](README.md) · 简体中文

[立即下载](https://sciencediscovery-ai.com/zh/) · [快速开始](#快速开始) · [产品导览](#产品导览) · [文档](https://sciencediscovery-ai.com/zh/docs/) · [ScienceDiscovery Hub](https://agentichub.sciencediscovery-ai.com/) · [获取 Slides](https://github.com/ScienceDiscovery/sciencediscovery.github.io/blob/main/site/src/media/ScienceDiscovery-Slides.pdf)

<a href="https://sciencediscovery-ai.com/zh/"><img src="https://raw.githubusercontent.com/ScienceDiscovery/sciencediscovery.github.io/main/site/src/media/demo.gif" width="720" alt="ScienceDiscovery 产品演示：科学 MCP 配置、蛋白质 3D 结构、产物自进化与溯源"></a>

</div>

## 最新动态

- **[2026-12]** 🎁 **新用户免费 Token 福利** — 在桌面端使用 **华为账号** 登录，首日即领 **600 积分（约 2400 万 tokens）**，每日登录签到再领 **+100 积分（约 400 万 tokens）**，连续签到满 7 天额外赠送 **+50 积分**，无需配置 API Key 即可直接开跑科研任务。
- **[2026-12]** 🌐 **官网上线 & 新增 macOS 支持** — 访问 [sciencediscovery-ai.com/zh/](https://sciencediscovery-ai.com/zh/) 一键下载 **Windows（x64）**、**macOS（ARM64）** 与 **Linux（x64 / ARM64）** 安装包并查阅完整文档。

## 为什么选择 ScienceDiscovery

ScienceDiscovery 在你的本机运行：智能体阅读文献、在沙箱中编写并运行 Python / R / Shell 代码，直接交付可核对的报告、表格与图表；数据与模型密钥始终留在本地。

- **科学 MCP** — 一键接入 PubMed、arXiv、PDB、UniProt 等科研数据源，无需写胶水代码或手工配置 API Key。
- **蛋白质 3D 结构查看** — 拖入 PDB 文件即可交互式旋转、缩放、查看序列，蛋白、口袋与配体自动分层着色（内嵌 Mol*）。
- **产物自进化（Evolve）** — 基于搜索算法对代码、参数表或提示词自动调优并做留出集验证，消耗更少 token，全程可回退。
- **结果即时溯源** — 每条结论、每份产物都关联运行记录、数据集、代码与输入输出，随时核对出处。
- **本地优先、沙箱执行** — 科研环境由固定版本 `micromamba` 自动准备，支持后台长任务与任意兼容模型端点。

### 基准评测表现

**BiomniBench-DA — 77.4（GLM-5.2，2026 年 8 月）。** 在生物医学数据分析基准中，ScienceDiscovery 取得 **77.4** 分，超越同一公开报道中对比的 Claude Code + Opus 4.7（**73.3**，报道称之为此前的业界 SOTA）和 Claude Code + GLM-5.2（**69**）。

| 配置 | BiomniBench-DA 得分 |
| --- | --- |
| **ScienceDiscovery + GLM-5.2** | **77.4** |
| Claude Code + Opus 4.7（报道中标注为此前的业界 SOTA） | 73.3 |
| Claude Code + GLM-5.2 | 69 |

![BiomniBench-DA 对比：ScienceDiscovery + GLM-5.2 为 77.4，Claude Code + Opus 4.7 为 73.3，Claude Code + GLM-5.2 为 69](docs/images/readme/benchmark-biomnibench-da.png)

图表与分数来自[公开报道](https://mp.weixin.qq.com/s/XSaX6oyok9qqZmwBUiQCFg)（机器之心，2026-08-16）。

## 快速开始

1. **下载与安装** — 前往 [官方网站](https://sciencediscovery-ai.com/zh/) 下载对应安装包，支持 **Windows（x64）**、**macOS（Apple Silicon / ARM64）** 与 **Linux（x64 / ARM64）**（版本发布说明见 [GitHub Releases](https://github.com/openJiuwen-ai/sciencediscovery/releases)）。
2. **领取免费额度或连接自有模型** — 在桌面端使用 **华为账号** 登录即可直接使用赠送的免费 Token；也可以在首次引导或 **设置 → 模型** 中配置预置服务商或自定义兼容端点（[模型 API 兼容性](docs/zh/model-api-compatibility.md)）。
3. **运行第一个任务** — 新建项目与会话，拖入 CSV、PDF 或 PDB 文件并描述分析需求。

> 完整部署步骤与端到端示例：[安装指南](https://sciencediscovery-ai.com/zh/docs/getting-started/deployment.html) · [快速开始教程](https://sciencediscovery-ai.com/zh/docs/getting-started/quick-start.html)

本地源码和新版桌面安装包、Linux 二进制包默认使用 Hyperbot。配置方式请参阅[使用 Hyperbot 后端](docs/zh/reference/agent-backends.md#使用-hyperbot-后端)。

## 系统要求

<details>
<summary>查看各平台系统要求</summary>

| 平台 | 系统要求 |
| --- | --- |
| **Windows** | Windows 10 及以上（x64）；约 5 GB 可用磁盘空间；无需 Node.js、Python 或 WSL |
| **macOS** | 桌面安装包：Apple Silicon（ARM64）、macOS 14 及以上；源码开发：macOS x64 / arm64（见 [CONTRIBUTING.md](CONTRIBUTING.md)） |
| **Linux** | 基于 glibc 的 x86_64 或 aarch64（含 WSL 2）；Bubblewrap 0.6+ 与免特权用户命名空间；无需系统 Python、R 或 conda |

科研环境由固定版本的 `micromamba` 自动准备，Python 与 R 依赖无需手动配置。

</details>

## 产品导览

### 1. 灵活选择科学 MCP
在左侧 **MCP** 页面按需启用 PubMed、arXiv、Europe PMC、PDB、UniProt、Reactome 等科研连接器，或接入自定义 MCP 服务器，统一权限治理。 [了解更多 →](https://sciencediscovery-ai.com/zh/docs/core/mcp-skills.html)

![科学 MCP 配置页：一键勾选 UniProt、PubMed、PDB、arXiv、欧洲 PMC 等科研数据源](docs/images/readme/tour-mcp-zh.jpg)

### 2. 查看蛋白质 3D 结构
把 PDB 文件放进工作区即可打开交互式 3D 结构：旋转、缩放、序列面板与残基局部视图，蛋白、口袋与配体自动分层着色。 [了解更多 →](https://sciencediscovery-ai.com/zh/docs/domains/antibody-design.html)

![蛋白质 3D 结构查看器：3dwt_HLT.pdb 的交互式结构、序列面板与残基局部视图](docs/images/readme/tour-protein-zh.jpg)

### 3. 科研产物自进化
给出可评价的程序、参数表或提示词，自动成批生成变体、打分并用留出数据检验，交付最优版本并保留全过程版本记录。 [了解更多 →](https://sciencediscovery-ai.com/zh/docs/core/evolve.html)

![Evolve 程序演进面板：得分曲线、搜索树与候选流水，并在保留过程记录的同时降低 token 消耗](docs/images/readme/tour-evolve-zh.jpg)

### 4. 科研产物可追溯
打开产物详情（在报告或回复中点击产物引用），切换到 **溯源** 标签页，即可核对结论出自哪次运行、哪份数据、哪段代码及当时的输入输出。 [了解更多 →](https://sciencediscovery-ai.com/zh/docs/core/science-memory-reviewer.html)

![产物溯源面板：descriptive_absolute_risk.csv 的版本、run_shell 脚本与执行记录](docs/images/readme/tour-trace-zh.jpg)

## 社区

欢迎加入 ScienceDiscovery 的 Slack 或飞书社区，提问、分享结果，一起决定产品方向。

| [Slack][slack-invite] | 飞书 |
| :---: | :---: |
| <img src="docs/images/slack.png" alt="ScienceDiscovery Slack 社区邀请二维码" width="200"> | <img src="docs/images/feishu.png" alt="ScienceDiscovery 飞书社区邀请二维码" width="200"> |

[slack-invite]: https://join.slack.com/t/sciencediscovery-hq/shared_invite/zt-4avv6fbom-uLrBalsUBR45N9sC2mGO~A

问题反馈与功能建议请提交到 [GitHub Issues](https://github.com/openJiuwen-ai/sciencediscovery/issues)，贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。如果 ScienceDiscovery 对你的研究有帮助，欢迎点一个 Star，让更多研究者发现它。

## Star History

<a href="https://www.star-history.com/?repos=openJiuwen-ai%2Fsciencediscovery&type=date&legend=top-right">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=openJiuwen-ai/sciencediscovery&type=date&theme=dark&legend=top-right" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=openJiuwen-ai/sciencediscovery&type=date&legend=top-right" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=openJiuwen-ai/sciencediscovery&type=date&legend=top-right" />
 </picture>
</a>

## 许可证

[Apache License 2.0](LICENSE)。ScienceDiscovery 是开源、自托管的工作区。

本产品仅作为工作流编排工具，不内置任何 AI 模型能力。用户将 AI 模型接入具体业务场景时，须自行承担《欧盟人工智能法案》（EU AI Act）及其他相关监管框架下的合规责任。
