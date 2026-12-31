---
name: pdb-interface-contacts
description: Compute residue-level interface contacts between chains of a local PDB complex - heavy-atom contact pairs (default 4 Å), the CA 8 Å epitope on each side, candidate hydrogen-bond and salt-bridge atom pairs, interface residue lists and hydrophobic fractions for every chain pair (or one named pair). Writes JSON and a residue-pair CSV. Use when a user drops an antibody-antigen, protein-protein, protein-DNA or protein-ligand complex and asks which residues form the interface, how large the epitope is, or which polar interactions exist. Python 3 standard library only; geometric proximity only - it does not estimate binding affinity, bury surface area, or predict hotspots.
compatibility: Requires Python 3.9+ standard library only; reads a local PDB file in an authorized workspace and writes JSON/CSV next to it.
metadata:
  version: 1.0.1
---

# 链对界面接触分析（pdb-interface-contacts）

对本地 PDB 复合物做**残基级界面接触**统计：对每一对链（或用户指定的一对）给出重原子接触对、两侧 CA 8 Å 表位、候选氢键与盐桥原子对、界面残基列表与疏水比例，输出 `<stem>.interfaces.json` 与 `<stem>.interface_pairs.csv`。用于回答"哪些残基构成界面、表位有多大、有哪些极性相互作用"。**只做几何邻近统计，不估算结合能、不计算埋藏面积、不预测热点**。

## 工作流程

1. 确认输入 PDB 路径；确认用户是否指定链对（`--chain-a` / `--chain-b` 必须成对给出，缺省分析所有链对）与阈值（默认重原子 4.0 Å、CA 8.0 Å、氢键 3.5 Å、盐桥 4.0 Å）。
2. 用 `run_shell` 运行只读的技能脚本（包已挂载，不要复制或改写）：

   ```sh
   python3 "$SCIENCEDISCOVERY_SKILLS_DIR/pdb-interface-contacts/scripts/interface_contacts.py" <复合物.pdb> --out-dir <工作区输出目录>
   python3 "$SCIENCEDISCOVERY_SKILLS_DIR/pdb-interface-contacts/scripts/interface_contacts.py" <复合物.pdb> --chain-a H --chain-b A --out-dir <输出目录>
   ```

3. 退出码：`0` 完成；`2` 文件不存在、没有有效原子记录、指定的链不存在（stderr 列出已有链），或 `--chain-a` 与 `--chain-b` 为同一条链。
4. 读取 JSON 中有接触的链对，按下面的顺序汇报，并用 `declare_artifact` 登记 JSON 与 CSV。

## 汇报内容（固定顺序）

1. **链对概览**：每对链的重原子接触残基对数、两侧界面残基数。
2. **界面残基**：`interface_residues_a` / `interface_residues_b`（残基编号 + 插入码）。
3. **CA 8 Å 表位**：`ca_epitope_a` / `ca_epitope_b`，与 `pdb-gp-np-epitope` 的 CA 8 Å 定义一致，便于交叉核对。
4. **极性相互作用**：`hydrogen_bond_contacts`（极性原子对 ≤ 3.5 Å 的原子对计数：N/O，另含 CYS 的 SG）与 `salt_bridge_contacts`（ASP/GLU 羧基氧 ↔ LYS/ARG 氮 ≤ 4 Å 的原子对计数）。
5. **组成**：两侧界面残基的疏水比例（ALA/VAL/ILE/LEU/MET/PHE/TRP/TYR/PRO）。

## 硬性规则

- 接触、氢键、盐桥都是**距离判据**：氢键不检查供体 / 受体方向与质子化状态；盐桥不含 HIS；不得把它们表述为"已确认的氢键 / 盐桥"。
- 水分子被忽略；altLoc 非空且非 `A` 的原子被忽略；只读第一个模型。汇报时说明。
- 核酸、配体链按原子参与接触，但 CA 表位只对蛋白–蛋白链对有定义。
- 不修改结构，不估算 ΔG、埋藏面积或 hotspot；需要这些时另走专门工具的工作流。
- 链对没有重原子接触时如实报告"无接触"，不要调整阈值直到出现结果。

## 质量门

- 脚本自测：`python3 "$SCIENCEDISCOVERY_SKILLS_DIR/pdb-interface-contacts/scripts/test_interface_contacts.py"`。
- 判据细节见 [references/criteria.md](references/criteria.md)。
