# CDR 的 CPU 试跑（cdr-mock）

2026-12-02。给没有 NPU 的机器一条能跑通 CDR 全链路的路径：只把 NPU 测量那一层换掉，
其余仍是生产代码。

## 它替换了什么

| 环节 | 真实 CDR | `cdr_mock` |
|---|---|---|
| 折叠打分 | OpenDDE + 检查点（NPU） | 序列启发的确定性启发式（CPU） |
| 候选生成 | ESM-2 / SolubleMPNN / 对话模型 | 在 CDR 区间内向固定 motif 做点突变（CPU） |
| 分析工具 | PLIP / epitope / ProTreK | 合成证据（`analyze_*` 返回 `available: true` 的占位） |
| NPU 环境预检 | 逐项检查卡、rdkit、权重 | 不执行（注入 measure 后 `CdrEngine` 本就跳过 `_preflight`） |
| 对话阶段 | 真实模型 | **真实模型**（有 model proxy 时）或跳过（没有时走纯生成路径） |

种群、5 Å 门、质检、重试、预算、事件、终止状态全部是生产实现。

## 边界（必须知道）

- 分数是**合成的**。每个 reading 都带 `metrics.mock = true` 和
  `formula = "cdr-mock-v1"`，运行日志第一行会写明这一点。不要拿它当结构证据或亲和力结论。
- 它验证不了 NPU 路径本身：OpenDDE 调用、ESM-2 权重、SolubleMPNN、bubblewrap 沙箱都不在覆盖内。
- `structure_id` 是序列的 sha256，不是真结构产物；`backbone_pdb` 是一段固定占位骨架。
- 搜索景观由起点 JSON 决定（`target_sequence` + `target_hotspots` 派生 motif），
  同一份起点永远得到同一条轨迹。

## 用法一：不接 API，直接跑一次

```sh
PYTHONPATH=services/evolve/src python -m sciencediscovery_evolve.cdr_mock \
  --baseline start.json --expansions 4 --candidates-per-cycle 2 --workers 2
```

输出是日志、evaluated 分数、merged 判定和最终状态。`--json` 打印原始事件，`--fold-delay 1`
让每次折叠慢一秒，便于观察或按 Ctrl-C 打断（停止门与生产一致）。

## 用法二：在客户端 / API 里跑

把 run 的 `engine` 设为 `cdr_mock`（`goal.engine`，`create_evolve_run` 已支持该字段），
其余与真实 CDR 完全一样：`algorithm: "cdr"`、`mode: "npu_job"`、
`editableFields: ["sequence"]`、起点 JSON 照常提供。sidecar 的引擎表已注册该名字，
API 不需要改。

此时对话框、事件流、候选面板、预算条看到的都是真实数据结构；只有分数和结构是假的。
模型阶段照常调用 run 的模型代理，因此这也是唯一能在 CPU 上验证“对话→阶段→搜索”整条链的方式。

## 场景（`CDR_MOCK_SCENARIO` 环境变量，或直接构造 spec 时的 `spec.options["mockScenario"]`）

| 场景 | 行为 | 用来测什么 |
|---|---|---|
| `normal` | 正常爬山 | 主路径、种群、种群容量 |
| `gate_fail` | 强制 CDR 接触占比低于门限 | 门控拒绝、working parent、零入选终态 |
| `runner_lost_once` | 第一次折叠报 runner 丢失 | 失败终态与 `runner_lost` 传播 |
| `empty` | 生成阶段永远返回空 | 整轮重试、跳过轮次、零候选终态 |
| `slow` | 每次折叠睡眠 `--fold-delay` 秒 | 停止、并行折叠、面板实时刷新 |

## 代码

- `services/evolve/src/sciencediscovery_evolve/cdr_mock.py`：`MockCdrMeasure`（measure 接缝）、
  `MockCdrEngine`（复用 `CdrEngine`）、CLI。
- `services/evolve/src/sciencediscovery_evolve/server.py`：引擎表新增 `cdr_mock`。
- `services/evolve/tests/test_cdr_mock.py`：7 项回归（CPU 全流程、确定性、门控、runner 丢失、
  空提议、阶段链路）。

## 验证记录

在 Windows + 随安装包附带的 `sd-services` 环境（Python 3.12、pydantic 2.14、pytest 9.0）上：

- `pytest services/evolve/tests/test_cdr_mock.py` → 7 passed
- `pytest test_cdr_engine.py test_cdr_offline.py test_cdr_parallel.py` → 61 passed
- CLI 冒烟：`expansions=4, candidates_per_cycle=2, workers=2`，seed 分数 −2.245，
  最优 −0.978，4 个候选提交，`status=succeeded`
- sidecar HTTP 冒烟：`uvicorn sciencediscovery_evolve.server:app --port 4599`，
  `GET /health` 的 engine 列表包含 `cdr_mock`；`POST /runs`（`engine: "cdr_mock"`）返回 27 条
  NDJSON 事件，以 `search_finished {status: succeeded, candidates: 4, bestNodeIndex: 3}` 结束。
