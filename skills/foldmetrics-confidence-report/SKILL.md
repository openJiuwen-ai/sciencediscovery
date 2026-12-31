---
name: foldmetrics-confidence-report
description: Rank structure-predictor outputs (Protenix, AlphaFold3, ColabFold, Boltz, Chai, OpenDDE, HelixFold3, SeedFold) with the foldmetrics package and write CSV tables plus a Markdown report - per-model ptm, ipTM, ranking_score, pLDDT, iPLDDT, ipSAE, pDockQ, pDockQ2, LIS, per-chain-pair interface metrics, per-target aggregates and the top models per target. Use when a user has a prediction output folder (or model files with confidence JSON/PAE) and asks which sample or seed to trust, how confident the interface is, or wants a table comparing many predicted models. Requires foldmetrics in the selected scientific environment (install via environment tools, never pip inside run_shell); does not run predictions and does not compare against experimental structures.
compatibility: Requires Python 3.9+ with the `foldmetrics` package (pip name foldmetrics) and its dependencies (numpy, pandas) in the managed scientific environment; reads a prediction directory in the workspace.
metadata:
  version: 1.0.1
---

# 预测结果置信度报告（foldmetrics-confidence-report）

对结构预测器的输出目录（Protenix / AlphaFold3 / ColabFold / Boltz / Chai / OpenDDE 等，可混放）用 **foldmetrics** 统一计算置信度指标，输出每个模型、每个链对界面、每个 target 的汇总表与排名，回答"这批样本该选哪个、界面有多可信"。**所有数值来自预测器自己的置信度输出，不是与实验结构的比对**；不运行预测，不计算 DockQ（需要参考结构时另走工作流）。

## 工作流程

1. 确认预测输出目录（含模型结构文件与 `*_summary_confidence_*.json` / PAE 文件等）。目录里没有可识别的模型时脚本以退出码 `3` 结束，如实汇报。
2. 确认当前受管环境里有 `foldmetrics`：先用短 `run_shell` 运行 `python3 -c "import foldmetrics"`。缺少时通过 `environment_*` 工具安装 `foldmetrics`，**不要**在 `run_shell` 里 pip 安装。安装失败则停止并说明。
3. 运行只读的技能脚本（包已挂载，不要复制）：

   ```sh
   python3 "$SCIENCEDISCOVERY_SKILLS_DIR/foldmetrics-confidence-report/scripts/foldmetrics_report.py" <预测输出目录> \
     --out-dir <工作区输出目录> --name <报告名> --rank-by ranking_score --top 3
   ```

   `--rank-by` 可选 `ranking_score | iptm | ptm | ipsae | pdockq2 | pdockq | lis | plddt_mean`；跨预测器比较时优先 `iptm` 或 `ipsae`。
4. 退出码：`0` 完成；`2` 输入不存在 / 环境缺 foldmetrics / 目录无法解析；`3` 没有识别到任何模型。
5. 读取 `<name>.report.md`，按下面的顺序汇报，并用 `declare_artifact` 登记 CSV 与 Markdown。

## 汇报内容（固定顺序）

1. **每个 target 的汇总**：预测器、模型数、最佳模型、ipTM 均值 / 最大、ipSAE 均值、pDockQ2 最大、pLDDT 均值。
2. **排名前 N 的模型**：ptm、ipTM、ranking_score、pLDDT、iPLDDT、ipSAE、pDockQ2、LIS。
3. **排名模型的链对界面**：链对、类型（protein / ligand / DNA…）、接触数、iPLDDT、pDockQ2、ipSAE。
4. **foldmetrics 提示**（`warnings` 列）与解读边界。

## 硬性规则

- 只报告 foldmetrics 算出的数值，不自行估算或补齐缺失指标；缺失显示为 `-`。
- 高 ipTM / pDockQ2 / ipSAE 只说明预测器**对界面有信心**，不等于界面正确；不得据此给出"结合真实""可以不做实验"等结论。
- 单链单体没有界面指标，不要为其编造界面行。
- 不修改预测输出目录，不把参考结构混入输入目录（DockQ 评估属于另一个工作流）。
- 不同预测器的 `ranking_score` 定义不同，跨预测器排序必须说明依据列。

## 质量门

- 脚本自测：`python3 "$SCIENCEDISCOVERY_SKILLS_DIR/foldmetrics-confidence-report/scripts/test_foldmetrics_report.py"`（缺少 foldmetrics 或示例数据时自动跳过）。
- 指标定义与支持的预测器见 [references/metrics.md](references/metrics.md)。
