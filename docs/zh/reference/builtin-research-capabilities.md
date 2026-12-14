# 预置科研能力参考

本文集中记录当前版本随产品提供的科研连接器、Skill 和 Specialist。它们会随版本演进；概念和使用方式见[核心能力](../README.md#核心能力)。

## 预置科研连接器

| 研究需求 | 预置来源 | 典型用途 |
| --- | --- | --- |
| 论文与预印本 | PubMed、Europe PMC、arXiv、bioRxiv、medRxiv | 检索研究、保留标识与来源链接 |
| 蛋白功能与结构 | UniProt、PDB | 查询注释、结构条目与结构文件 |
| 基因与变异 | Ensembl、ClinVar | 查询基因、转录本、变异和相关注释 |
| 通路与实验数据 | Reactome、GEO | 检索通路信息和公共表达研究 |
| 化合物与活性 | ChEMBL | 查询化合物、靶点与活性记录 |

在配置可用时，LLM Wiki 连接器还可以提供知识页面检索与读取。

当同一台机器上运行着 [Stevin](https://github.com/ThinkFlowLab/stevin) 工作区并完成配置时，Stevin 连接器可以让 Agent 在 Stevin 页面上写入数学命题、请求其 Lean 陈述与证明、检索 Mathlib、编译 Lean，并引用被 Stevin 的 Lean 内核标记为 `proved` 的行。每条陈述由人在 Stevin 自己的页面上签署，相关工作由 Stevin 安装自身的模型密钥和每日限额支付。

预置接入不代表外部服务始终在线、所有内容都可免费下载，或返回记录等于已阅读全文。实际工具范围与连接状态以当前 Session 为准。

## 预置 Skill

| 工作方向 | Skill | 用途 |
| --- | --- | --- |
| 研究组织与证据简报 | `science-research-team`、`life-science-evidence-brief` | 组织文献与数据研究，形成可追溯摘要 |
| 检索、阅读与成文 | `literature-searcher`、`evidence-extractor`、`report-writer` | 从来源发现到证据提取和报告综合 |
| 计算与结果评价 | `code-engineer`、`result-evaluator` | 编写可复现分析并检查结果 |
| 引用与计算核查 | `citation-reviewer`、`computation-reviewer` | 检查引用支撑和数值一致性 |
| 材料方案探索 | `creative-material-design`、`assessment-screening`、`insight-aggregator` | 生成候选、分视角评价并汇总反馈 |
| 自主研究与产物改进 | `idea-tree-team`、`evolve-design` | 准备 Idea Tree 输入、设计和发起产物演进 |
| 结构与抗体工作流 | `structure-pocket-inspection`、`antibody-design` | 检查结构并组织抗体设计流程 |
| 方法沉淀 | `skill-creator` | 起草可审核的 Skill 包 |
| 数学推理 | `derivation-planning`、`adversarial-review`、`verbatim-citation`、`claim-testing`、`stevin-mathematics` | 以带标签的步骤作答、尝试击破答案、逐字引用并核对、用程序检验主张，并在挂载该来源时主持 Stevin 工作区页面 |

Skill 是否安装或可用，不等于模型本次一定读取或执行。应以执行记录和最终产物为准。

## 预置 Specialist

| Specialist | 适合承担的工作 | 主要交付 |
| --- | --- | --- |
| `literature-searcher` | 检索学术来源、去重、记录覆盖缺口 | 来源清单与检索说明 |
| `evidence-extractor` | 提取发现、方法、统计量和局限 | 带来源定位的结构化证据 |
| `code-engineer` | 编写、执行和调试 Python/R 分析 | 脚本、结果和复现说明 |
| `result-evaluator` | 检查分析准确性、完整性和稳健性 | 修订建议和评价 |
| `report-writer` | 综合已有研究摘要和来源关系 | 最终报告 |
| `creative-material-design` | 提出材料候选方案 | 候选材料设计 |
| `assessment-screener` | 按指定视角评价材料候选 | 分维度评价和验证建议 |
| `insight-aggregator` | 比较多个评估结果 | 共识、分歧与改进洞察 |
| `mathematician` | 以带标签的步骤推导答案、攻击它、用程序检验主张，并在挂载 `stevin` 来源时主持用户的 Stevin 工作区页面 | 标明已核查或未核查的带标签推导，以及 Stevin 页面记录给出的结论 |

预置角色名称不代表专业资格，也不意味着多个角色提供独立科学验证。

`stevin` 来源是另一项提案，默认关闭；没有它时 Mathematician 仍交付带标签的推导，并说明它未经核查。五个数学 Skill 不依赖该来源；来源关闭时 Skill 仍然保留。

## 审查结论的四种状态

引用与数值核查对每条主张给出四种结论之一，报告与审查记录必须区分它们：

| 状态 | 含义 | 不能推断出什么 |
| --- | --- | --- |
| 已支撑（`SUPPORTED`） | 锁定快照中的证据明确支持该主张，并给出可用定位（如 PMID/DOI 与摘要、页码或段落） | 不等于整篇报告或整次交付已经过审 |
| 不支持（`CONTRADICTED`） | 证据与主张明确冲突，或主张范围过宽 | 不等于作者造假，也不覆盖其他未核查的主张 |
| 不可验证（`INCONCLUSIVE`） | 需要全文或更多上下文，或来源不可得（身份未解析、提供方不可用、超时、拒绝访问） | **不等于**主张为假。提供方故障只是验证受限，不是伪造证据 |
| 未核查（`notChecked`） | 本次审查没有执行该检查，记录里同时写明原因 | 不能当作通过。快速审查只检查引用格式与溯源，不读来源判断支撑 |

`INCONCLUSIVE` 保留原因与受影响的主张或引用；`notChecked` 保留检查项名称与原因。两者都会出现在审查记录与主 Agent 反馈中；记录不会把两者折叠成"通过"。

## 扩展入口

- [接入自定义 MCP](../advanced-setup/configure-custom-mcp.md)
- [导入与管理 Skill](../advanced-setup/configure-skills.md)
- [创建与使用自定义 Specialist](../advanced-setup/configure-specialists.md)

`assessment-screener` → `assessment-screening` 是有意保留的角色名／方法包映射。稳定专家 ID `builtin-assessment-screener` 不改名；`pnpm skills:check` 校验这条例外及其他内置映射。
