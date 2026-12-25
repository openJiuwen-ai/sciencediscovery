# CDR 分支同步主仓 main v2

2026-12-17。把主仓 `openJiuwen-ai/sciencediscovery` 的 main
`2e6b5ac885f31342523644113c3e9c472b68e66f` 合入 CDR 分支。父提交是
`6ad4e1895548632d99598d57077bd39cb629a02f`。使用合并提交保留双方历史，
不改主仓 main，也不推送。

## 保留的契约

- SYNC-101：保留 [v14](evolve-cdr.v14.md) 的批次配额，以及 v14 之前已经合入的
  CDR 搜索、门禁着色、种群标记、离线 CDR 和内容过滤诊断。
  `cdr_engine.py` 与 `cdr_opendde_evaluator.py` 这次没有和 main 冲突。
- SYNC-102：主仓把内置技能名单移到 `bundled-skills.ts`。名单仍包含
  antibody-design、antigen-epitope-evolve、developability-filter、
  epitope-analysis、evolutionary-analysis、evolve-design、pdb-lookup、
  pubmed-lookup、structure-analysis、uniprot-lookup。
- SYNC-103：接入 main 的未评估候选、事件流重排、`--allow-direct` 取值、
  未知事件说明、模型输入观测、探针超时和 422 截断重试。
  CDR 的算法名 `cdr`、门禁色和进行中的节点仍保留。
  完成调用同时保留 429 的 Retry-After 和截断流的一次重试。
- SYNC-104：未提交的收尾重折修复仍留在 `codex/cdr-batch-quota` 工作区，
  短批次实验仍留在 `codex/cdr-short-batch`。这次合并不覆盖它们。
