---
name: pdb-structure-qc
description: Run first-pass quality control on a local PDB file and write JSON, CSV and Markdown reports. Reports per-chain sequence and composition, numbering gaps, non-standard residues with their parent amino acid (MSE→MET etc.), residues missing backbone atoms, alternate locations, occupancy, CA B-factors, ligand / ion / nucleic-acid groups, and heavy-atom clash pairs. Use when a user drops a PDB and asks what is in it, whether it is complete or clean enough for modeling (Protenix, RFdiffusion, docking), or why a structure file was rejected by a downstream tool. Python 3 standard library only; does not fetch structures, predict quality, or modify the file.
compatibility: Requires Python 3.9+ standard library only; reads a local PDB file in an authorized workspace and writes reports next to it.
metadata:
  version: 1.0.1
---

# PDB 结构质控（pdb-structure-qc）

对本地 PDB 文件做**第一遍、可复现的质控**，产出 `<stem>.qc.json`、`<stem>.qc.chains.csv`、`<stem>.qc.md` 三个文件。用于回答"这个结构里有什么、缺什么、脏不脏"，作为建模（Protenix / RFdiffusion / 对接）前的检查，或解释下游工具为什么拒绝了该文件。本技能**不预测质量好坏、不修改结构、不下载文件**。

## 工作流程

1. 确认输入 PDB 路径；确认用户是否指定阈值（否则不设阈值，只报告）。
2. 用 `run_shell` 运行只读的技能脚本（包已挂载在 `$SCIENCEDISCOVERY_SKILLS_DIR`，不要复制或改写脚本）：

   ```sh
   python3 "$SCIENCEDISCOVERY_SKILLS_DIR/pdb-structure-qc/scripts/structure_qc.py" <结构.pdb> --out-dir <工作区输出目录>
   ```

   需要把检查当作闸门时追加阈值（任一超限则退出码为 3，报告文件仍会写出）：

   ```sh
   python3 "$SCIENCEDISCOVERY_SKILLS_DIR/pdb-structure-qc/scripts/structure_qc.py" <结构.pdb> --out-dir <输出目录> --clash-cutoff 2.0 --max-clashes 0 --max-missing-backbone 0
   ```

3. 退出码：`0` 完成；`2` 输入文件不存在或没有原子记录；`3` 超过用户设定的阈值。
4. 读取 `<stem>.qc.json` 中的 `totals`、`chains`、`hetero_groups`、`clashes`，按下面的顺序向用户汇报。
5. 用 `declare_artifact` 登记 JSON / CSV / Markdown 报告。

## 汇报内容（固定顺序）

1. **链组成**：每条链的类型（protein / nucleic / ligand / ion / water）、残基数、编号范围。
2. **非标准残基**：列出残基名与父氨基酸（如 `MSE→MET`）。说明序列已按父氨基酸给出，但下游工具是否接受非标准残基需要单独确认（见硬性规则）。
3. **缺失**：按编号缺失的残基数（`numbering_gaps`）与缺骨架原子的残基（`residues_missing_backbone`，N/CA/C/O）。
4. **几何**：`clashes` 列出的重原子非键合接触对（默认 < 2.0 Å）。低于约 1.7 Å 且一方为 HETATM 基团的，通常是共价连接（查 LINK 记录），不是错误。
5. **其他观察**：altloc 残基数、占有率低于 1 的原子数、CA B 因子 min/mean/max、水分子数。

## 硬性规则

- 只读第一个模型；altloc 非空且非 `A` 的原子只计数，不参与分析。汇报时要说明这一点。
- 序列中的 `X` 表示无法映射到标准氨基酸的残基；不得猜测其身份。
- 质控结果是**观察**，不是"结构好不好"的结论；不要据此给出分辨率、可信度或生物学判断。
- 不修改输入文件，不联网补全缺失残基，不安装软件包。缺失残基的填补属于另一个需要用户授权的工作流。
- 文件没有 ATOM/HETATM 记录或路径不存在时，停止并报告退出码 2 的原因，不要编造结果。

## 质量门

- 脚本自测：`python3 "$SCIENCEDISCOVERY_SKILLS_DIR/pdb-structure-qc/scripts/test_structure_qc.py"`（合成结构，标准库 unittest）。
- 方法与限制见 [references/method.md](references/method.md)。
