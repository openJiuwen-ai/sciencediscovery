#!/usr/bin/env python3
"""Rank structure-predictor outputs (Protenix, AlphaFold3, ColabFold, OpenDDE, ...)
with foldmetrics and write CSV tables plus a Markdown summary.

Requires the `foldmetrics` package (pip install foldmetrics) in the selected
scientific environment. Reads a prediction directory or model files, never
the reference structure; every number comes from the predictor's own
confidence outputs. Writes <name>.metrics.csv, <name>.interfaces.csv,
<name>.by_target.csv, <name>.best_models.csv and <name>.report.md.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

RANK_COLUMNS = ("ranking_score", "iptm", "ptm", "ipsae", "pdockq2", "pdockq", "lis", "plddt_mean")
SUMMARY_COLUMNS = ["ptm", "iptm", "ranking_score", "plddt_mean", "iplddt", "ipsae", "pdockq2", "lis"]
INTERFACE_COLUMNS = ["chain_a", "chain_b", "kind_a", "kind_b", "n_contacts", "iplddt", "pdockq2", "ipsae", "ipae_mean"]


def fmt(value, digits: int = 3) -> str:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return "-"
    if number != number:  # NaN
        return "-"
    return f"{number:.{digits}f}"


def markdown(df, interfaces, by_target, best, args, rank: str) -> str:
    lines = [f"# foldmetrics 置信度报告：{args.name}", "",
             f"- 输入：`{args.input}`；模型数：{len(df)}；预测器：{', '.join(sorted(df['tool'].unique()))}",
             f"- 排序依据：`{rank}`（每个 target 取最高的 {args.top} 个）",
             "- 所有数值来自预测器自身的置信度输出，不是与实验结构的比对结果。", ""]
    lines += ["## 每个 target 的汇总", "", "| target | tool | 模型数 | 最佳模型 | ipTM 均值 | ipTM 最大 | ipSAE 均值 | pDockQ2 最大 | pLDDT 均值 |", "|---|---|---|---|---|---|---|---|---|"]
    for _, row in by_target.iterrows():
        lines.append(f"| {row['target']} | {row['tool']} | {int(row['n_models'])} | {row['best_model']} | {fmt(row.get('iptm_mean'))} | {fmt(row.get('iptm_max'))} | {fmt(row.get('ipsae_mean'))} | {fmt(row.get('pdockq2_max'))} | {fmt(row.get('plddt_mean'))} |")
    lines += ["", f"## 排名前 {args.top} 的模型（按 target）", "",
              "| target | model | tool | " + " | ".join(SUMMARY_COLUMNS) + " | n_chains |", "|---|---|---|" + "---|" * len(SUMMARY_COLUMNS) + "---|"]
    for _, row in best.iterrows():
        values = " | ".join(fmt(row.get(c)) for c in SUMMARY_COLUMNS)
        lines.append(f"| {row['target']} | {row['model']} | {row['tool']} | {values} | {int(row.get('n_chains', 0))} |")
    if interfaces is not None and not interfaces.empty:
        best_keys = set(zip(best["target"], best["model"]))
        top_if = interfaces[interfaces.apply(lambda r: (r["target"], r["model"]) in best_keys, axis=1)] if "target" in interfaces.columns else interfaces
        if not top_if.empty:
            top_if = top_if.sort_values(["pdockq2" if "pdockq2" in top_if.columns else top_if.columns[0]], ascending=False)
            lines += ["", "## 排名模型的链对界面（按 pDockQ2 降序）", "",
                      "| model | " + " | ".join(INTERFACE_COLUMNS) + " |", "|---|" + "---|" * len(INTERFACE_COLUMNS)]
            for _, row in top_if.head(20).iterrows():
                values = " | ".join(str(row.get(c, "-")) if c in ("chain_a", "chain_b", "kind_a", "kind_b", "n_contacts") else fmt(row.get(c)) for c in INTERFACE_COLUMNS)
                lines.append(f"| {row['model']} | {values} |")
    warnings = [str(w) for w in df["warnings"].dropna().unique() if str(w).strip()] if "warnings" in df.columns else []
    if warnings:
        lines += ["", "## foldmetrics 提示", ""] + [f"- {w}" for w in warnings[:10]]
    lines += ["", "## 解读边界", "",
              "- ipTM / pDockQ2 / ipSAE 高说明模型对界面**有信心**，不等于界面正确；需要实验结构或功能数据验证。",
              "- 单体（只有一条链）没有界面指标，应看 pTM 与 pLDDT。",
              "- 不同预测器的 ranking_score 定义不同，跨预测器比较优先用 ipTM / ipSAE / pDockQ2。", ""]
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("input", type=Path, help="prediction output directory or model file")
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--name", default="foldmetrics_report", help="output file stem")
    parser.add_argument("--rank-by", default="ranking_score", choices=RANK_COLUMNS, help="column used to pick the best models per target")
    parser.add_argument("--top", type=int, default=3, help="models listed per target")
    args = parser.parse_args()
    if args.top < 1:
        parser.error("--top must be >= 1")
    if not args.input.exists():
        print(f"error: input not found: {args.input}", file=sys.stderr)
        return 2
    try:
        import foldmetrics as fmx  # noqa: WPS433
    except ImportError:
        print("error: foldmetrics is not installed in this environment; install it with environment_* tools (pip install foldmetrics), then rerun", file=sys.stderr)
        return 2
    try:
        df = fmx.evaluate(str(args.input))
    except Exception as error:
        print(f"error: foldmetrics could not read {args.input}: {error}", file=sys.stderr)
        return 2
    if df is None or len(df) == 0:
        print(f"error: no prediction models were recognised under {args.input}", file=sys.stderr)
        return 3
    interfaces = None
    try:
        interfaces = fmx.evaluate_interfaces(str(args.input))
    except Exception as error:  # interfaces are optional for monomer-only runs
        print(f"note: interface table unavailable ({error})", file=sys.stderr)
    try:
        by_target = fmx.aggregate_by_target(df)
    except Exception as error:
        print(f"error: foldmetrics could not aggregate results: {error}", file=sys.stderr)
        return 2
    if args.rank_by in df.columns:
        rank = args.rank_by
    else:
        rank = next((c for c in RANK_COLUMNS if c in df.columns), None)
        if rank is None:
            print(f"error: none of the rank columns {', '.join(RANK_COLUMNS)} is present in the foldmetrics table", file=sys.stderr)
            return 2
        print(f"note: --rank-by {args.rank_by} not found; ranking by {rank} instead", file=sys.stderr)
    df = df.sort_values(["target", rank], ascending=[True, False], na_position="last") if "target" in df.columns else df.sort_values(rank, ascending=False, na_position="last")
    best = df.groupby("target", sort=True).head(args.top) if "target" in df.columns else df.head(args.top)
    args.out_dir.mkdir(parents=True, exist_ok=True)
    df.to_csv(args.out_dir / f"{args.name}.metrics.csv", index=False)
    best.to_csv(args.out_dir / f"{args.name}.best_models.csv", index=False)
    if by_target is not None and len(by_target):
        by_target.to_csv(args.out_dir / f"{args.name}.by_target.csv", index=False)
    if interfaces is not None and len(interfaces):
        interfaces.to_csv(args.out_dir / f"{args.name}.interfaces.csv", index=False)
    (args.out_dir / f"{args.name}.report.md").write_text(markdown(df, interfaces, by_target if by_target is not None else df.head(0), best, args) + "\n", encoding="utf-8")
    print(f"Wrote {args.name}.metrics.csv, {args.name}.best_models.csv, {args.name}.report.md to {args.out_dir} ({len(df)} models, {df['target'].nunique() if 'target' in df.columns else 1} targets)")
    for _, row in best.iterrows():
        print(f"  {row.get('target', '-')}  {row['model']}  tool={row['tool']}  {rank}={fmt(row.get(rank))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
