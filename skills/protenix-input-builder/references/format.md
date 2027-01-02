# 格式依据与方法（protenix-input-builder）

## 依据

输出结构遵循 Protenix 仓库 `docs/infer_json_format.md`：

| 实体 | JSON 键 | 必填 | 可选 |
|---|---|---|---|
| 蛋白 | `proteinChain` | `sequence`（20 种标准氨基酸 + X）、`count` | `id`、`modifications[{ptmType, ptmPosition}]`、`pairedMsaPath`、`unpairedMsaPath`、`templatesPath` |
| DNA | `dnaSequence` | `sequence`（ACGT…）、`count` | `id` |
| RNA | `rnaSequence` | `sequence`（ACGU…）、`count` | `id` |
| 配体 | `ligand` | `ligand`（`CCD_代码`、`CCD_A_B` 多 CCD、SMILES 或 `FILE_路径`）、`count` | `id` |
| 离子 | `ion` | `ion`（CCD 代码，不加前缀）、`count` | `id` |

顶层为列表，每个元素 `{"name", "sequences", "covalent_bonds"?}`；`covalent_bonds` 元素字段为 `entity1/copy1/position1/atom1/entity2/copy2/position2/atom2`，实体序号从 1 起，`position` 对聚合物是序列位置，对多 CCD 配体是 CCD 序号，对单 CCD 配体为 1。

## 残基判定

- 蛋白链：标准氨基酸，或在父氨基酸映射表中（MSE/FME→MET、SEC/CME/CSO/CSD→CYS、SEP→SER、TPO→THR、PTR→TYR、HSD/HSE/HSP/HID/HIE/HIP→HIS、ASH→ASP、GLH→GLU、PYL/MLY/KCX/M3L→LYS、PCA→GLU、HYP→PRO 等）。ATOM 记录的未知残基也留在聚合体中，交给 `--nonstandard` 策略处理。
- 核酸：DNA 三字母码（DA/DT/DG/DC/DU/DI/5MC/6MA）→ `dnaSequence`；RNA（A/U/G/C/I/PSU/5MU/M2G/H2U）→ `rnaSequence`。出现表外残基即报错。
- 链类型按链内残基多数判定（水与离子不参与投票）；全由未知 ATOM 残基组成的链按蛋白链处理，交给 `--nonstandard` 策略（不会静默变成配体）；同链中不属于聚合体的 HETATM 残基按配体处理。
- 离子（NA/MG/ZN/CL 等）无论出现在哪条链里都单独输出为 `ion` 实体，不受 `--ligands` 影响；水始终忽略。
- `--nonstandard error` 对任何非标准残基（含 MSE 等有父氨基酸映射的修饰残基）都以退出码 2 停止。
- 糖链：链内全部为单糖 CCD（NAG、BMA、MAN、GAL、GLC、FUC、SIA、BGC、XYP、ADA、KDO 等）且多于一个残基时，合并为一个多 CCD 配体，顺序按残基号。

## 实体合并

实体键（如 `proteinChain`）相同、且除 `id` 与 `count` 之外的字段完全相同，则合并：`count = 份数`，`id = [各链 ID]`。输入来自多个文件时再次合并，因此两个文件中的相同链会落在同一实体里。

## 共价键

对每个聚合物实体成员与每个配体实体成员，原子距离 ≤ `--bond-cutoff`（默认 1.8 Å）的原子对写入 `covalent_bonds`；涉及离子的对被忽略。这是几何推断，不等价于 SSBOND / LINK 记录解析。

## 已知限制

- 只读 PDB 第一个模型，忽略 altLoc 非 `A` 的原子；mmCIF 不支持。
- 不解析 SSBOND / LINK 记录，不生成聚合物–聚合物共价键。
- `--msa-dir` 只按 `<链ID>.a3m` 查找，不校验 MSA 内容与序列是否一致。
- 修饰残基的 `ptmType` 直接使用残基三字母码（`CCD_MSE`）；目标 predictor 是否支持该 CCD 需另行确认。

## 自测

`scripts/test_build_protenix_input.py` 覆盖：相同链合并、MSE 修饰、糖链配体、离子与水的处理、全未知 ATOM 链、同链离子、跨文件离子计数与重复链 ID 重命名、MSE 严格模式、`--nonstandard error/X` 策略、FASTA 输入与 MSA 路径。
