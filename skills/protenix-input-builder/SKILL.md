---
name: protenix-input-builder
description: Build a Protenix / AlphaFold3-style inference input JSON from local PDB or FASTA files, following the Protenix infer_json_format (proteinChain, dnaSequence, rnaSequence, ligand with CCD_ codes, ion; explicit chain ids and count; optional CCD modifications, MSA paths and covalent_bonds). Merges identical chains into one entity, treats sugar-only HETATM chains as one glycan ligand, reports every modified or unknown residue instead of silently writing X, and writes a chain map so predicted chain ids can be traced back to the input. Use when a user has a PDB or FASTA and needs the JSON that Protenix (or an AF3-compatible predictor) consumes, or when a hand-written Protenix JSON failed because of non-standard residues, missing chain ids or ligands. Python 3 standard library only; does not run inference.
compatibility: Requires Python 3.9+ standard library only; reads local PDB/FASTA files in an authorized workspace and writes JSON/Markdown next to them.
metadata:
  version: 1.0.1
---

# Protenix 推理输入构建（protenix-input-builder）

把本地 PDB / FASTA 转成 **Protenix `infer_json_format`** 的输入 JSON（与 AlphaFold3 Server 格式同构），同时输出链映射表与报告。本技能**只构建输入，不运行推理，不下载 MSA 或权重**。

## 工作流程

1. 确认输入文件（PDB 和/或 FASTA）与任务名 `--name`。FASTA 头格式 `>链ID|说明`（第一条 `|` 前为链 ID），序列按字母表自动判为蛋白 / DNA / RNA。
2. 用 `run_shell` 运行只读的技能脚本（包已挂载，不要复制或改写）：

   ```sh
   python3 "$SCIENCEDISCOVERY_SKILLS_DIR/protenix-input-builder/scripts/build_protenix_input.py" <结构.pdb> [<更多.pdb|*.fasta>] \
     --name <任务名> --out-dir <工作区输出目录>
   ```

   常用选项：`--nonstandard parent|X|error`（默认 `parent`：MSE 等映射为父氨基酸并写入 `modifications`；`error`：遇到任何非标准残基即停止）；`--no-modifications`；`--ligands`（关闭则丢弃 HETATM 配体，离子仍保留）；`--no-covalent-bonds`；`--msa-dir <目录>` / `--pairing-msa-dir <目录>`（FASTA 模式下按 `<链ID>.a3m` 填 `unpairedMsaPath` / `pairedMsaPath`）。
3. 退出码：`0` 成功；`2` 输入错误或按策略拒绝（stderr 给出残基与位置）。
4. 读取 `<name>.report.md`，向用户逐条汇报：实体列表（类型、count、链 ID、长度）、修饰残基、糖链配体、离子、共价键、缺失的 MSA 文件。
5. 用 `declare_artifact` 登记 `<name>.json`、`<name>.chain_map.json`、`<name>.report.md`。

## 输出约定

- `<name>.json`：`[{"name", "sequences": [...], "covalent_bonds"?: [...]}]`。相同实体（序列、修饰、配体完全一致）合并为一个实体，`count` 为份数，`id` 列出每份的链 ID，顺序与输入一致。
- 配体写成 `CCD_<残基名>`；仅由单糖 CCD 组成的 HETATM 链写成一个多 CCD 糖链配体（如 `CCD_NAG_NAG_BMA`）。离子写成 `ion`（不加 `CCD_`），水被忽略。
- 聚合体–配体之间原子距离小于 1.8 Å（`--bond-cutoff`）的对写入 `covalent_bonds`，字段为 `entity1/copy1/position1/atom1/entity2/copy2/position2/atom2`（实体序号从 1 起，位置为序列中的残基序号）。
- `<name>.chain_map.json`：每条原始链对应的实体序号、copy、类型、长度，以及配体 / 糖链的组成。

## 硬性规则

- 不得手写或"修正"脚本输出的序列。序列只能来自输入文件；非标准残基按 `--nonstandard` 策略处理并在报告中列出。
- 原始链 ID 会写进 `id` 字段，这样预测输出中的链 ID 可以回溯到输入；不要为了"好看"改写它们。配体的 `id` 形如 `A-ligand-301`，糖链形如 `A-glycan-301`。若多个来源出现重复链 ID，重复者自动加 `_2`、`_3` 后缀，并记入 `chain_map.json` 的 `renamed_ids` 与报告。
- 脚本不能验证 CCD 代码是否被目标 predictor 的组件库支持；汇报时要说明"配体 / 修饰是否可用需由 Protenix 侧确认"。
- 共价键是按几何距离推断的，只覆盖聚合物–配体；二硫键、环肽等聚合物–聚合物共价键需要用户另行指定。
- 不运行 Protenix，不下载 MSA；`--msa-dir` 只引用工作区已有文件。

## 质量门

- 脚本自测：`python3 "$SCIENCEDISCOVERY_SKILLS_DIR/protenix-input-builder/scripts/test_build_protenix_input.py"`。
- 格式依据与方法细节见 [references/format.md](references/format.md)。
