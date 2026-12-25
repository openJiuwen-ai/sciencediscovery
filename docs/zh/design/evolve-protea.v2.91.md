# 默认演进预算与公开创建路由

设计评审稿 v2.91　2026 年 12 月 25 日　SD 基线 `1873240c8`

本稿承接 [v2.90](evolve-protea.v2.90.md)。v2.0 至 v2.90 保留原文。本次把默认程序搜索的 token 与时间上限收回 GitHub main 的契约，并取消公开的 `POST /api/evolve/runs`。

## 默认预算

`create_evolve_run` 的扩展次数仍接受 1–1000，供 CDR 按 NPU 折叠计数。默认程序搜索的运行上限回到 `600000` tokens 与 `7200` 秒。`npu_job` 继续使用独立的 `24000000` tokens 与 `86400` 秒。

关闭思考时，默认上限按每次 `16000` tokens 最多留下 37 次扩展；PUCT 思考留下 6 次，OpenEvolve 思考留下 4 次。对话框、预算工具和相关测试都读同一组数字。

冻结旅程在注入约 `600061` tokens 后，默认程序搜索必须以 `budget_exhausted` 结束。

## 公开创建路由

新的搜索由 Agent 通过 `create_evolve_run` 进入编排器。公开 HTTP 只保留 `GET /api/evolve/runs` 以及已有的停止、重试、继续和只读查询。`POST /api/evolve/runs` 不存在，对该路径的 POST 返回 `404`。

E01 测试通过编排器启动 stub 运行，不再走这条公开创建路由。

## 原生序列与结构通道

仍按 v2.90。

## CDR 轮间反思与跨轮经验

仍按 v2.90。

## 验收

1. 默认 `get_evolve_budget` 报告 `600000` tokens 与 `7200` 秒。
2. `npu_job` 仍写入 `24000000` tokens 与 `86400` 秒。
3. 注入超过默认 token 上限的用量后，程序搜索以 `budget_exhausted` 结束。
4. `POST /api/evolve/runs` 返回 `404`，且不会创建运行。
5. E01 通过编排器启动的 stub 运行仍能发布第一轮并继续。
6. 记忆通道、损坏行修复和跨轮复用仍按 v2.90 验收。
