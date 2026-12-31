# 方法与限制（pdb-structure-qc）

## 输入解析

- 只读 PDB 格式的第一个模型，遇到 `ENDMDL` 停止。mmCIF 不在本技能范围内。
- 列位置按 PDB 规范：原子名 13–16、altLoc 17、残基名 18–20、链 22、残基号 23–26、插入码 27、坐标 31–54、占有率 55–60、B 因子 61–66、元素 77–78。元素列缺失时按原子名推断（列 13 起始的四字符名取前两位；以数字开头的原子名如 `1HB` 取其后的字母作元素）。坐标、占有率、B 因子含 NaN/Inf 的记录按 malformed 计数并跳过。
- altLoc 为空或 `A` 的原子参与分析，其余只计数（`residues_with_altloc`）。

## 残基分类

| 类别 | 判定 |
|---|---|
| protein | 20 种标准氨基酸三字母码 |
| protein-modified | 在父氨基酸映射表中（MSE/FME→MET，SEC/CME/CSO→CYS，SEP→SER，TPO→THR，PTR→TYR，HSD/HSE/HSP→HIS，ASH→ASP，GLH→GLU，PYL/MLY/KCX→LYS 等） |
| nucleic | DA/DT/DG/DC/A/U/G/C/I 等核苷酸三字母码 |
| water | HOH / WAT / DOD |
| ion | 常见金属与卤素离子（NA、CL、MG、K、ZN、CA、MN、FE、NI、CO、CU 等） |
| protein-unknown | ATOM 记录但不在 AA3 / 父氨基酸映射表中（未知残基） |
| ligand | 其余 HETATM 基团 |

序列中，protein-modified 残基写成父氨基酸的单字母码；protein-unknown 残基写成 `X`，并在该链 `unknown_residues` 中列出残基名、数量与位置（残基号+插入码）。非蛋白链同样给出 `residue_count` 与 `residue_range`。

## 缺失

- **编号缺口**：同一链相邻两个蛋白残基（均无插入码）的残基号差大于 1 时记为缺口，`missing_count = 差值 - 1`。这只是编号推断，不读取 SEQRES。
- **骨架缺失**：残基的原子名集合中缺少 N、CA、C、O 之一即记入 `residues_missing_backbone`。末端残基缺 OXT 不算。

## 接触 / 碰撞对

- 只考虑元素非 H/D、非金属离子、占有率 > 0 的原子，空间网格加速（格子边长 = 阈值）。
- 排除同一残基内的原子对，以及**同一链中相邻聚合物残基之间（按聚合物残基序号相邻，中间夹着配体不影响）、双方原子名都属于 LINKER 集合**（C、N、O、OXT、P、OP1–3、O3'、O5'）的对，即肽键 / 磷酸二酯键连接的原子。
- 其余距离严格小于阈值（默认 2.0 Å）的对写入 `clashes.pairs`（最多 200 对）。蛋白–HETATM 之间约 1.7 Å 以下的接触通常来自共价连接（如 7PZB 中 PCG 配体与 ALA88），需结合 LINK 记录判断。

## 已知限制

- 不处理 mmCIF、多模型、ANISOU；不对 altloc B 及以后的构象做任何几何分析。
- 离子配位距离（约 2.0–2.5 Å）因金属被排除而不计入碰撞，这是有意为之。
- 糖基（NAG 等）按 ligand 处理，不解析共价连接关系。
- 所有阈值都是用户可调参数，默认值不代表任何"合格"标准。

## 自测

`scripts/test_structure_qc.py` 用合成 PDB 覆盖：非标准残基映射、未知 ATOM 残基记为 X 并列入 `unknown_residues`、编号缺口、骨架缺失、配体 / 核酸 / 水分类、碰撞检出与阈值退出码、配体夹在聚合物残基之间不影响肽键排除、NaN 坐标按 malformed 处理、非蛋白链 `residue_range`、缺元素列的数字开头氢原子不计重原子、缺失文件处理。
