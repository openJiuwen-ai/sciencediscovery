"""T14: does semantic recall actually find cases keywords miss?

Builds a small labelled set from realistic case records, embeds them with the real
BGE service, and compares keyword recall with semantic recall at the same page
size. The point is the *gap*: if semantic retrieval does not beat keywords on
paraphrase queries, the extra dependency is not worth carrying.

Run against a live service:
    python bench_case_recall.py --url http://127.0.0.1:18080
"""

import argparse
import json
import math
import statistics
import time
import urllib.request

# Each record is (id, goal, action, outcome, conditions, limitations, paraphrase query).
# The queries are written the way a researcher would ask *later*, not the way the
# case was recorded — that is the whole question this benchmark answers.
RECORDS = [
    ("c01", "清洗对统计结果的影响", "比较去重前后的统计表", "样本数减少，分组均值未变", "数据集 A", "单批次",
     "去掉重复样本以后结论还稳吗"),
    ("c02", "抗体亲和力成熟", "对 CDR3 做定点突变", "亲和力提升 3 倍", "靶点 EGFR", "仅体外验证",
     "怎样让抗体结合得更紧"),
    ("c03", "蛋白结构预测精度", "用扩散模型生成骨架", "与晶体结构 RMSD 1.2Å", "单链", "未做多聚体",
     "预测出来的结构准不准"),
    ("c04", "表达量异常排查", "检查培养温度与诱导时间", "低温延长诱导提高可溶表达", "BL21", "未做放大",
     "蛋白老是沉淀怎么办"),
    ("c05", "序列相似性检索", "用 mmseqs 在 UniRef 中搜索", "找到 12 条同源序列", "阈值 0.5", "未做结构比对",
     "有哪些长得像的序列"),
    ("c06", "结合位点残基分析", "统计界面接触频率", "3 个残基贡献超过一半接触面积", "复合物晶体", "静态结构",
     "哪些氨基酸在接触面上更重要"),
    ("c07", "批次间重复性", "三个批次分别测活", "批间 CV 低于 8%", "同一质粒", "未跨实验室",
     "不同批次做出来一致吗"),
    ("c08", "亲和力测定方法对比", "SPR 与 BLI 平行测定", "两种方法偏差小于 15%", "同一批蛋白", "仅一个样品",
     "两种仪器测出来的数值能对上吗"),
    ("c09", "文库构建效率", "比较三种连接体系", "效率差异不显著", "同一插入片段", "未做多样本",
     "建库到底哪种方法更好"),
    ("c10", "热稳定性筛选", "用 DSF 测熔解温度", "突变体 Tm 提高 4℃", "缓冲液 pH 7.4", "未做长期稳定性",
     "改造之后蛋白更耐热了吗"),
    ("c11", "多聚体状态确认", "SEC-MALS 测分子量", "主要为二聚体", "浓度 1 mg/mL", "未做浓度梯度",
     "这个蛋白是单体还是多聚体"),
    ("c12", "活性测定条件优化", "梯度调整底物浓度", "Km 为 12 μM", "25℃", "未测 kcat",
     "酶反应的动力学参数是多少"),
]


def post(url, path, payload, timeout):
    body = json.dumps(payload).encode()
    request = urllib.request.Request(url.rstrip("/") + path, data=body,
                                     headers={"content-type": "application/json"}, method="POST")
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read())


def case_text(record):
    _, goal, action, outcome, conditions, limitations, _ = record
    return "\n".join([goal, action, outcome, conditions, limitations]).lower()


def keyword_rank(records, query, k):
    """Score by shared character bigrams — the fair stand-in for substring matching.

    Splitting on spaces would hand every Chinese query to the semantic lane as one
    term, which would make the comparison meaningless. Bigrams are what a
    substring-based scorer effectively sees.
    """
    def bigrams(text):
        return {text[index:index + 2] for index in range(len(text) - 1)}

    query_grams = bigrams(query.lower())
    scored = []
    for record in records:
        text = case_text(record)
        hits = len(query_grams & bigrams(text))
        if not hits:
            continue
        scored.append((hits, record[0]))
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [case_id for _, case_id in scored[:k]]


def semantic_rank(records, vectors, query_vector, k):
    scored = []
    for record, vector in zip(records, vectors):
        dot = sum(a * b for a, b in zip(query_vector, vector))
        na = math.sqrt(sum(a * a for a in query_vector))
        nb = math.sqrt(sum(b * b for b in vector))
        scored.append((dot / (na * nb or 1.0), record[0]))
    scored.sort(key=lambda item: (-item[0], item[1]))
    return [case_id for _, case_id in scored[:k]]


def recall_at_k(ranking, relevant, k):
    return 1.0 if relevant in ranking[:k] else 0.0


def percentile(values, fraction):
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round(fraction * (len(ordered) - 1)))))
    return ordered[index]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="http://127.0.0.1:18080")
    parser.add_argument("--model", default="bge-small-en-v1.5")
    parser.add_argument("--k", type=int, default=5)
    parser.add_argument("--timeout", type=float, default=30.0)
    args = parser.parse_args()

    started = time.perf_counter()
    documents = [case_text(record) for record in RECORDS]
    document_vectors = post(args.url, "/embed", {"texts": documents, "model": args.model},
                            args.timeout)["embeddings"]
    index_ms = (time.perf_counter() - started) * 1000

    keyword_hits, semantic_hits = [], []
    keyword_latency, semantic_latency = [], []
    misses = []
    for record in RECORDS:
        query = record[6]
        expected = record[0]

        began = time.perf_counter()
        keyword_ranking = keyword_rank(RECORDS, query, args.k)
        keyword_latency.append((time.perf_counter() - began) * 1000)

        began = time.perf_counter()
        query_vector = post(args.url, "/embed", {"texts": [query], "model": args.model},
                            args.timeout)["embeddings"][0]
        semantic_ranking = semantic_rank(RECORDS, document_vectors, query_vector, args.k)
        semantic_latency.append((time.perf_counter() - began) * 1000)

        keyword_hit = recall_at_k(keyword_ranking, expected, args.k)
        semantic_hit = recall_at_k(semantic_ranking, expected, args.k)
        keyword_hits.append(keyword_hit)
        semantic_hits.append(semantic_hit)
        if not keyword_hit and semantic_hit:
            misses.append({"query": query, "found_by": "semantic", "case": expected})
        elif keyword_hit and not semantic_hit:
            misses.append({"query": query, "found_by": "keyword", "case": expected})

    summary = {
        "cases": len(RECORDS),
        "k": args.k,
        "keyword_recall_at_k": round(sum(keyword_hits) / len(keyword_hits), 3),
        "semantic_recall_at_k": round(sum(semantic_hits) / len(semantic_hits), 3),
        "index_build_ms": round(index_ms, 1),
        "keyword_latency_ms": {"p50": round(percentile(keyword_latency, 0.5), 2),
                               "p95": round(percentile(keyword_latency, 0.95), 2)},
        "semantic_latency_ms": {"p50": round(percentile(semantic_latency, 0.5), 2),
                                "p95": round(percentile(semantic_latency, 0.95), 2)},
        "divergent_queries": misses,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
