# 指标与支持范围（foldmetrics-confidence-report）

## 依赖

`foldmetrics`（PyPI 包名 `foldmetrics`，导入名 `foldmetrics`，CLI 别名 `fmx`），依赖 numpy / pandas。本技能只调用三个 Python API：

| API | 作用 | 输出 |
|---|---|---|
| `fmx.evaluate(path)` | 递归扫描目录，自动识别预测器，逐模型计算指标 | 每行一个模型 |
| `fmx.evaluate_interfaces(path)` | 链对界面指标 | 每行一个链对 |
| `fmx.aggregate_by_target(df)` | 按 target + 预测器聚合种子 / 样本 | 每行一个 target×tool |

支持的输出格式：AlphaFold2 / AlphaFold-Multimer、ColabFold、AlphaFold3、Boltz、Chai-1、Protenix、OpenDDE、HelixFold3、SeedFold。

## 模型级指标（`<name>.metrics.csv`）

| 列 | 含义 | 来源 |
|---|---|---|
| `ptm`, `iptm` | 全局 / 界面预测 TM-score | 读取预测器输出 |
| `ranking_score` | 预测器原生排序分（AF3 `ranking_score`、Boltz `confidence_score`、Chai `aggregate_score`、AF2 `ranking_confidence`） | 读取预测器输出 |
| `plddt_mean` | 平均 pLDDT | 计算 |
| `iplddt` | 界面残基（跨链 8 Å 接触原子）平均 pLDDT | 计算 |
| `pae_mean`, `ipae_mean` | PAE 均值（全部分块 / 链间分块） | 计算 |
| `ipsae` | 基于 PAE、按残基 d0 的界面得分（Dunbrack 2025） | 计算 |
| `pdockq`, `pdockq2` | 接触 + pLDDT（Bryant 2022）；再加 PAE（Zhu 2023） | 计算 |
| `lis` | Local Interaction Score（Kim 2024） | 计算 |
| `n_chains`, `n_res`, `n_tokens`, `n_interfaces`, `has_pae`, `warnings` | 结构与数据完整性描述 | 计算 |

## 界面级指标（`<name>.interfaces.csv`）

每个链对一行：`chain_a`, `chain_b`, `kind_a`, `kind_b`, `n_contacts`, `n_if_res`, `iplddt`, `pdockq`, `pdockq2`, `ipsae`, `ipae_mean/min/max`, `iptm_pae`, `lis` 等。

## target 级汇总（`<name>.by_target.csv`）

`target`, `tool`, `n_models`, `best_model`, `iptm_mean/std/max`, `ipsae_mean/std/max`, `pdockq2_max`, `plddt_mean`。

## 排名规则

按 `--rank-by` 列降序，每个 target 取前 `--top` 个；NaN 排在最后。默认 `ranking_score`，列不存在时回退到 `iptm`。

## 已知限制

- 指标全部来自预测器输出，不是与实验结构的比对；DockQ 需要参考结构，不在本技能范围。
- 预测器未输出的指标为 NaN，报告中显示 `-`。
- 大型输出目录（数百模型）评估耗时随模型数线性增长；先用子目录或单文件缩小范围。
- `warnings` 列记录 foldmetrics 对缺失文件的提示，汇报时应原样转述。

## 自测

`scripts/test_foldmetrics_report.py`：缺少输入退出码 2；在 foldmetrics 自带示例数据上生成 CSV 与 Markdown（示例缺失时跳过）。
