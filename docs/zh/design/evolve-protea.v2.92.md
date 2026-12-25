# 并发作用域测试的候选目录隔离

设计评审稿 v2.92　2026 年 12 月 25 日　SD 基线 `b65d04995`

本稿承接 [v2.91](evolve-protea.v2.91.md)。v2.0 至 v2.91 保留原文。本次把并发作用域单元测试的候选文件收到测试临时目录，避免未配置数据目录时把 `project:a` 这类搜索号写进检出目录。

## 默认预算

仍按 v2.91。

## 公开创建路由

仍按 v2.91。

## 原生序列与结构通道

仍按 v2.90。

## CDR 轮间反思与跨轮经验

仍按 v2.90。同一引擎实例并发跑两个作用域时，记录仍留在各自目录。该单元测试会临时去掉 `SCIENCE_AGENT_DATA_DIR`，因此候选存储必须显式指向测试临时目录。搜索号 `project:a` 与 `project:b` 不得落到 `services/evolve/data/evolve-candidates/`。仓库技能引用检查会遍历检出目录，带冒号的目录名会被当成非文件 URL。

## 验收

1. 默认 `get_evolve_budget` 报告 `600000` tokens 与 `7200` 秒。
2. `npu_job` 仍写入 `24000000` tokens 与 `86400` 秒。
3. 注入超过默认 token 上限的用量后，程序搜索以 `budget_exhausted` 结束。
4. `POST /api/evolve/runs` 返回 `404`，且不会创建运行。
5. E01 通过编排器启动的 stub 运行仍能发布第一轮并继续。
6. 记忆通道、损坏行修复和跨轮复用仍按 v2.90 验收。
7. 并发作用域单元测试结束后，检出目录里不出现 `services/evolve/data/evolve-candidates/project:a` 或 `project:b`。
