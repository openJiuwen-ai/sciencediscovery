<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/logo-horizontal-dark.png">
  <img src="docs/images/readme/logo-horizontal-light.png" width="420" alt="ScienceDiscovery">
</picture>

**Your all-in-one AI research workspace.**

Papers, code, experiments, and conclusions in one local workspace — every step leaves a record, and every result is traceable.

[![Website](https://img.shields.io/badge/Website-sciencediscovery--ai.com-1f6feb?style=flat-square)](https://sciencediscovery-ai.com/)
[![Release](https://img.shields.io/github/v/release/openJiuwen-ai/sciencediscovery?label=Release&style=flat-square)](https://github.com/openJiuwen-ai/sciencediscovery/releases)
[![License](https://img.shields.io/badge/License-Apache%202.0-6e7781?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6e7781?style=flat-square)](#requirements)
[![Docs](https://img.shields.io/badge/Docs-EN%20%7C%20ZH-6e7781?style=flat-square)](https://sciencediscovery-ai.com/docs/)

English · [简体中文](README_zh.md)

[Download](https://sciencediscovery-ai.com/) · [Quick Start](#quick-start) · [Product Tour](#product-tour) · [Documentation](https://sciencediscovery-ai.com/docs/) · [ScienceDiscovery Hub](https://agentichub.sciencediscovery-ai.com/) · [Slides](https://github.com/ScienceDiscovery/sciencediscovery.github.io/blob/main/site/src/media/ScienceDiscovery-Slides.pdf)

<a href="https://sciencediscovery-ai.com/"><img src="https://raw.githubusercontent.com/ScienceDiscovery/sciencediscovery.github.io/main/site/src/media/demo.gif" width="720" alt="ScienceDiscovery product demo: scientific MCP, protein 3D viewer, artifact evolution and provenance"></a>

</div>

## News

- **[2026-12]** 🎁 **Free Tokens for New Users** — Sign in with **HUAWEI ID** in the desktop app to claim **600 credits (~24M tokens)** on Day 1, **+100 credits (~4M tokens)** for each daily check-in, and a **+50 credits** bonus for a 7-day streak — start running research tasks immediately with no API key required.
- **[2026-12]** 🌐 **Official Website & macOS Support** — Visit [sciencediscovery-ai.com](https://sciencediscovery-ai.com/) for one-click downloads (**Windows x64**, **macOS ARM64**, **Linux x64/ARM64**) and full documentation.

## Why ScienceDiscovery

ScienceDiscovery runs locally on your machine: the agent reads literature, writes and runs sandboxed Python/R/shell code, and delivers traceable reports, tables, and figures alongside your own files and model keys.

- **Scientific MCP** — Retrieve papers and datasets from PubMed, arXiv, PDB, UniProt, and more without glue code or manual API setup.
- **Built-in Protein 3D Viewer** — Inspect PDB structures interactively in place with automatic protein, pocket, and ligand coloring (Mol*).
- **Self-Evolving Artifacts (Evolve / RSI)** — Auto-tune code, parameters, or prompts with search algorithms and held-out validation using fewer tokens.
- **End-to-End Provenance (Science Memory)** — Trace any claim or number back to the exact run, dataset, code, inputs, and outputs.
- **Local-First & Sandboxed** — Files and API keys stay on your machine; pinned scientific environments (`micromamba`) and background runs work out of the box.

### Proven on Scientific Benchmarks

**BiomniBench-DA — 77.4 with GLM-5.2 (August 2026).** In this biomedical data-analysis benchmark, ScienceDiscovery scored **77.4**, outperforming Claude Code + Opus 4.7 (**73.3**, labelled the previous industry SOTA in the report) and Claude Code + GLM-5.2 (**69**).

| Configuration | BiomniBench-DA score |
| --- | --- |
| **ScienceDiscovery + GLM-5.2** | **77.4** |
| Claude Code + Opus 4.7 (previous industry SOTA in the report) | 73.3 |
| Claude Code + GLM-5.2 | 69 |

![BiomniBench-DA comparison: ScienceDiscovery with GLM-5.2 scores 77.4, Claude Code with Opus 4.7 scores 73.3, and Claude Code with GLM-5.2 scores 69](docs/images/readme/benchmark-biomnibench-da.png)

Source: [published report](https://mp.weixin.qq.com/s/XSaX6oyok9qqZmwBUiQCFg) (Machine Heart, 2026-08-16).

## Quick Start

1. **Download & install** — Get the installer for **Windows (x64)**, **macOS (Apple Silicon / ARM64)**, or **Linux (x64 / ARM64)** from the [official website](https://sciencediscovery-ai.com/) (see [GitHub Releases](https://github.com/openJiuwen-ai/sciencediscovery/releases) for release notes).
2. **Start with free tokens or connect your own model** — Sign in with **HUAWEI ID** in the desktop app to use your free credits right away, or configure any preset/custom model provider in **Settings → Models** ([API compatibility](docs/en/model-api-compatibility.md)).
3. **Run your first task** — Create a Project and Session, drop in a CSV, PDF, or PDB file, and describe the analysis you want.

> Full setup steps and walkthrough: [Installation Guide](https://sciencediscovery-ai.com/docs/getting-started/deployment.html) · [Quick Start Walkthrough](https://sciencediscovery-ai.com/docs/getting-started/quick-start.html)

Local source builds and new desktop and Linux packages use Hyperbot by default. See [Use the Hyperbot backend](docs/en/reference/agent-backends.md#use-the-hyperbot-backend) for setup details.

## Requirements

<details>
<summary>View platform requirements</summary>

| Platform | Requirements |
| --- | --- |
| **Windows** | Windows 10+ (x64); ~5 GB free disk space; no Node.js, Python, or WSL required |
| **macOS** | Packaged desktop app: Apple Silicon (ARM64), macOS 14 or later; source development: macOS x64/arm64 (see [CONTRIBUTING.md](CONTRIBUTING.md)) |
| **Linux** | glibc-based x86_64 or aarch64 (incl. WSL 2); Bubblewrap 0.6+ with unprivileged user namespaces; no system Python, R, or conda required |

Managed scientific environments are provisioned automatically via pinned `micromamba`.

</details>

## Product Tour

### 1. Flexible Scientific MCP
Enable research connectors on demand on the **MCP** page — PubMed, arXiv, Europe PMC, PDB, UniProt, Reactome, and custom MCP servers — with permissions and governance in one session. [Learn more →](https://sciencediscovery-ai.com/docs/core/mcp-skills.html)

![Scientific MCP settings: enabling PubMed, bioRxiv, PDB, UniProt and other research connectors](docs/images/connector-en.png)

### 2. Interactive Protein 3D Structures
Drop a PDB file into the workspace to rotate, zoom, inspect the sequence panel, and view auto-layered protein, pocket, and ligand atoms. [Learn more →](https://sciencediscovery-ai.com/docs/domains/antibody-design.html)

![The protein 3D structure viewer showing 1ATP with sequence and structure panels](docs/images/readme/tour-protein.jpg)

### 3. Self-Evolving Artifacts (Evolve)
Hand over a measurable program, parameter table, or prompt — ScienceDiscovery generates variants, scores each candidate, validates the winner on held-out data, and keeps every version for rollback. [Learn more →](https://sciencediscovery-ai.com/docs/core/evolve.html)

![The Evolve run panel: score curve, candidate stream and search tree](docs/images/evolve/live-panel-en.png)

### 4. Instant Artifact Provenance
Open an artifact's details (click its artifact reference in a report or reply) and switch to the **Provenance** tab to verify which run, dataset, code, and inputs/outputs produced a result. [Learn more →](https://sciencediscovery-ai.com/docs/core/science-memory-reviewer.html)

![The artifact Provenance view showing version history, preview and provenance tabs](docs/images/evidence1.jpg)

## Community

Join the ScienceDiscovery community on Slack or Feishu to ask questions, share results, and shape the roadmap.

| [Slack][slack-invite] | Feishu |
| :---: | :---: |
| <img src="docs/images/slack.png" alt="ScienceDiscovery Slack community invite QR code" width="200"> | <img src="docs/images/feishu.png" alt="ScienceDiscovery Feishu community invite QR code" width="200"> |

[slack-invite]: https://join.slack.com/t/sciencediscovery-hq/shared_invite/zt-4avv6fbom-uLrBalsUBR45N9sC2mGO~A

Bug reports and feature ideas are welcome on [GitHub Issues](https://github.com/openJiuwen-ai/sciencediscovery/issues), and contributions are described in [CONTRIBUTING.md](CONTRIBUTING.md). If ScienceDiscovery helps your work, a star on the repository helps more researchers find it.

## Star History

<a href="https://www.star-history.com/?repos=openJiuwen-ai%2Fsciencediscovery&type=date&legend=top-right">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=openJiuwen-ai/sciencediscovery&type=date&theme=dark&legend=top-right" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=openJiuwen-ai/sciencediscovery&type=date&legend=top-right" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=openJiuwen-ai/sciencediscovery&type=date&legend=top-right" />
 </picture>
</a>

## License

[Apache License 2.0](LICENSE). ScienceDiscovery is open source and self-hosted.

This product serves solely as a workflow orchestration tool and does not embed any AI model capabilities. When users integrate AI models for specific business scenarios, they shall bear full responsibility for compliance obligations under the EU AI Act and other relevant regulatory frameworks.
