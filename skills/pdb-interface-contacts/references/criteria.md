# 判据与限制（pdb-interface-contacts）

## 解析

- 只读第一个模型；altLoc 为空或 `A` 的原子参与计算；水（HOH/WAT/DOD）被忽略。
- 残基键 = (链, 残基号, 插入码, 残基名)；元素列缺失时用原子名首字母推断，元素为 H 的原子不参与重原子接触。

## 判据

| 项目 | 判据 | 输出 |
|---|---|---|
| 重原子接触 | 两侧各任一非氢原子距离 ≤ `--heavy-cutoff`（默认 4.0 Å） | 残基对，`min_heavy_angstrom` 为最近距离 |
| CA 表位 | 两侧均为标准氨基酸，且 CA–CA ≤ `--ca-cutoff`（默认 8.0 Å） | `ca_epitope_a/b` |
| 候选氢键 | 距离 ≤ `--hbond-cutoff`（默认 3.5 Å），且两个原子名都属于极性集合 {N, O, NE, NH1, NH2, ND1, ND2, NZ, OG, OG1, OH, OE1, OE2, OD1, OD2, SG} | `polar_pairs`（原子对计数） |
| 盐桥 | 距离 ≤ `--salt-cutoff`（默认 4.0 Å），一方为 OD1/OD2/OE1/OE2，另一方为 NZ/NH1/NH2/NE | `salt_bridge_pairs`（原子对计数） |
| 疏水比例 | 界面残基中 ALA/VAL/ILE/LEU/MET/PHE/TRP/TYR/PRO 的占比 | `hydrophobic_fraction_a/b` |

`hydrogen_bond_contacts` / `salt_bridge_contacts` 是**原子对**计数，一个残基对可贡献多对（例如一个 LYS NZ 与同一个 ASP 的两个氧），因此数值可大于残基对数。

## 输出

- `<stem>.interfaces.json`：`cutoffs`、每个链对的汇总、`limitations`。
- `<stem>.interface_pairs.csv`：每个重原子接触残基对一行，含最近距离、极性原子对数、盐桥原子对数、是否同时在 CA 8 Å 内。

## 已知限制

- 不计算埋藏面积（需要 SASA）、ΔG、hotspot；不识别糖基或辅因子的化学类型。
- 复杂度随两侧残基数乘积增长（残基对 × 原子对），数千残基的多链复合物建议先用 `--chain-a/--chain-b` 限定链对。
- 几何邻近不是结合证据；同一晶体堆积产生的链间接触也会被统计，需要用户判断哪些链对在生物学上有意义。

## 自测

`scripts/test_interface_contacts.py`：LYS NZ–ASP OD1 盐桥与氢键计数、CA 表位、未知链退出码、同链配对被拒、非带电残基不产生盐桥、空 PDB 退出码 2。
