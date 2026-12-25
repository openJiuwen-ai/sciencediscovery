# 抗体设计（CDR 序列搜索）实验记录与工程说明

> 2026-12-10 · 本文记录 ScienceDiscovery 客户端里 CDR/纳米抗体序列搜索这一支的实现、与
> OpenDDE Harness v2 的对齐过程、性能数据与踩坑清单。面向后续接手的人，不重复 README。

## 1. 这条线在做什么

输入端是一条固定长度结合子序列 + 靶点序列 + CDR 区间注释；搜索在**CDR 位点**上做突变，
每次候选都用 OpenDDE 折叠一次、按置信度打分，按分数维护一个受约束的精英种群，
再进入下一轮。产出是"分数更好、且通过结构门禁"的序列。

```text
Electron/React 客户端
        │  create_evolve_run(mode=npu_job, algorithm=cdr, ...)
        ▼
services/api ──► services/evolve（Python sidecar，cdr_engine.py）
                    │  每轮：选父本 → 生成候选 → 折叠 → 打分 → gate → 种群
                    ▼
            services/runner（NPU 机器 10.1.3.100 上的 sandbox 执行器）
                    │  一次执行 = 一个候选/一批候选的评估器进程
                    ▼
      评估器 cdr_opendde_evaluator.py
         ├─ 本机模式：python runner/inference.py（v1/v2 权重，进程内加载）
         └─ 服务模式：POST http://10.1.3.100:8080/fold（harness v2 compute 服务）
```

## 2. 关键配置（起点 JSON 字段）

```jsonc
{
  "chain": "D",                       // 结合子链
  "sequence": "EVQL...VSSAA",         // 起点序列
  "target_chain": "A",
  "target_sequence": "ATAS...FYAE",   // 靶点序列
  "target_hotspots": [27, 28, 29, 30],// 1-based；空数组时热点门禁自动通过
  "cdr_regions": [[26,35],[50,59],[99,110]], // 必须按 CDR1/CDR2/CDR3 顺序
  "designable_residues": "99:110",    // 只让 CDR3 可变（其余当框架）
  "cdr_contact_fraction_threshold": 0.0,     // gate 的 CDR 界面占比阈值，0 表示关闭
  "hotspot_contact_cutoff_a": 7.0,           // 热点接触距离（campaign 用 7 Å）
  "candidates_per_cycle": 8,
  "population_size": 40,
  "fold_batch": true,                 // 一批候选合成一个 job
  "opendde_service": {
    "url": "http://10.1.3.100:8080",  // harness v2 compute 服务（主机地址，不是沙箱内 127.0.0.1）
    "options": { "gpus": "none", "use_msa": true }
  },
  "msa": { "A": { "paired": "/junyu/ddev2/msa_local/A_pairing.a3m",
                  "unpaired": "/junyu/ddev2/msa_local/A_non_pairing.a3m" } },
  "cycle_schedule": [ /* 分阶段：探索 / 过渡 / 精修，种群与温度、技能权重逐段变化 */ ]
}
```

语义要点：

- `cdr_regions` 里**最后一段是 CDR3**；门禁与"只改 CDR3"都以它为准。
- `designable_residues` 与 `cdr_regions` 分开：前者决定**允许改哪里**，后者决定**门禁怎么判**。
  只给 `cdr_regions` 时二者相同（全部 CDR 可改）。
- `target_hotspots` 为空时，CDR3-热点那一项自动通过，门禁只剩"界面 CDR 占比"一项。

## 3. 折叠性能：三段演进

同一任务（VHH 120 aa + 靶点 280 aa）、同一台 910C 机器：

| 方案 | 5 个候选一轮 | 单候选均摊 | 50 节点总时长 |
|---|---|---|---|
| 每个候选起一个进程（最初） | 8.2 min | 3.3 min | 116 min |
| **批量折叠**（一个 job 折一批） | 5.0–5.6 min | ~2.0 min | **66 min** |
| **harness v2 compute 服务**（常驻模型） | 1.0–1.3 min/候选 | 1.0 min | 未完整跑（口径对齐用） |

做法（对应 `cdr_folds.py` + 评估器 `predict_many`）：

1. 一轮的候选按 worker 数分组，一组一个 job；
2. 评估器把整组写成同一个 batch input，只调一次 `runner/inference.py`；
3. 输出按 `out/input_0000…` 分目录，逐个解析打分；
4. 任何一批失败都自动退回"一个候选一次"，只是慢，不会错。

> 曾尝试复刻 harness 的常驻 worker（`persistent_inference_worker.py` + 文件队列）：
> 本 runner 的沙箱按执行回收**整个进程组**，worker 活不过一个 job，每轮仍重新加载模型，
> 实测 5.4/6.1 min，没有收益，因此 `fold_worker` 默认关闭，留给"会保留进程"的部署形态。

## 4. 与 OpenDDE Harness v2 的口径对齐

同事的 910C 部署（`/junyu/ddev2`）用 harness 0.0.6 + OpenDDE v2 权重，并把模型服务化为
`POST /fold`；v2 的推理入口里 **v1 权重会被直接拒绝**（"opendde_v1 checkpoints are
incompatible with OpenDDE-Kernel"），所以对齐必须用 v2。

接口形状（实测）：

```json
POST /fold
{
  "task_id": "...", "backend": "opendde",
  "candidates": [{ "chains": {
      "A": { "sequence": "<target>", "pairedMsaPath": "...a3m", "unpairedMsaPath": "...a3m" },
      "D": "<binder>"
  }}],
  "options": { "gpus": "none", "use_msa": true }
}
→ { "job_id": "..." }
GET /fold/{job_id}
→ { "status": "succeeded", "result": { "candidates": [{
      "objective": …, "metrics": { "iptm":…, "ptm":…, "plddt":…, "ipsae":…, "ranking_score":…, "gate_passed":… },
      "structure_path": "/data1/harness_data/output/..." }]}}
```

### 对齐证据（同一条种子序列）

| 请求 | ranking_score | ipTM | pTM | pLDDT |
|---|---|---|---|---|
| 不带 MSA | 0.7918388843536377 | 0.7772883176803589 | 0.8500410318374634 | 0.8941079711914063 |
| **带 campaign MSA** | **0.8896587491035461** | **0.883973240852356** | 0.9124007225036621 | 0.9019857788085938 |
| 同事 C 组 search_history 的 seed | 0.8896587491035461 | 0.883973240852356 | 0.9124007225036621 | 0.9019857788085938 |

**逐位相同** → 同模型、同折叠配置、同 MSA 下，两边的分数是同一把尺子。
关键结论：**MSA 是把 0.79 抬到 0.89 的唯一变量**。

### 同事"正常版"（exp_C_mixed）基线

```text
n_cycles 50 × num_sequences 8 = 389 个候选
cdr_contact_fraction_threshold 0.0（关闭）/ hotspot_contact_cutoff_a 7.0
cdr_regions 26:35,50:59,99:110；designable_residues 99:110
分阶段：0-19 探索(pop40/T1.5) → 20-34 过渡(pop30/T0.5) → 35-49 精修(pop20/T0.15)
fold: opendde local, seeds [42], use_msa true, gpus none
seed        ranking 0.8897 / iptm 0.8840 / ptm 0.9124 / plddt 0.9020
前 80 个     ranking 0.8939 / iptm 0.8887
全部 389 个  ranking 0.8942 / iptm 0.8889（cycle 38）
自己的 loss  1.1498 → 1.004
```

注意：他们的 ranking 从 seed 到最优只涨 +0.004，提升几乎全在自家 loss 目标上。

### 我们客户端同任务、同 v2 服务（50 个候选）

```text
seed 0.8738（未做折叠选项逐项对齐，仍差 0.016）
最优 0.8914（node 32）
前五 0.8914 / 0.8897 / 0.8856 / 0.8836 / 0.8812
47 个打分，28 个进池，12 个被 gate 拒
```

**结论**：50 个候选已经落在他们前 80 个候选的 0.3% 以内（0.8914 vs 0.8939）；
从各自种子算，我们 +0.0176，他们 +0.0042。

低分候选（0.2–0.35）几乎全部来自 `cdr-full-redesign`（整段 CDR3 重写、折叠塌陷），
高分候选来自 `point-mutation` / `esm2-guided-mutation` 在好父本上叠加——这和他们
"全重设计探索 + 点突变精修"的分阶段策略一致，也是 `cycle_schedule` 分段的依据。

## 5. 踩坑清单（按出现顺序）

| # | 现象 | 原因 / 解法 |
|---|---|---|
| 1 | 服务 fold 报 `/usr/bin/nvidia-smi` 缺失 | `options` 必须带 `"gpus": "none"`（NPU 机器） |
| 2 | 批量折叠后每个候选都 `score missing` | `npu_job` 只认顶层 `score`：单候选要顶层输出，批量才用 `readings` 列表 |
| 3 | 单候选改成 `readings` 后 seed 判 `score missing` | 同上，二者形状必须分开 |
| 4 | 折叠成功但候选被判"folded sequence does not match mutations" | 批量读数要带上该 job 提交的候选序列（`None` 不等于相同） |
| 5 | `409 Invalid CDR worker execution or structure ID` | 服务折叠的结构在主机上，不能当 `structure_id` 回传 runner 发布 |
| 6 | `the position is outside the CDRs` 大批拒绝 | 只给了 `cdr_regions`，没把 `designable_residues` 下发给提案技能 |
| 7 | 折叠分数 0.79 vs 同事 0.89 | 请求没带 MSA；MSA 必须以 per-chain dict 形式给 `pairedMsaPath`/`unpairedMsaPath` |
| 8 | runner 所有执行 409 `EXECUTION_RESOURCE_QUARANTINED` | 中断/停止的 run 留下未确认执行；清 `~/.local/share/sciencediscovery/remote-runner/runner-executions` 目录后重连 runner |
| 9 | 沙箱起不来：`NPU 7 ... dcmi_init -8020` | 卡被别的容器占用；换空闲卡（本机 0–6 空闲，7 常被占） |
| 10 | 沙箱访问 `127.0.0.1:8080` 失败 | 沙箱内的 127.0.0.1 不是主机；用主机 IP（并确认网络策略为 open/allowlist） |
| 11 | SSH 连续登录被断 | fail2ban 封源 IP；后续操作合并成单条长连接，或解封后再操作 |

## 6. 复查用命令

```bash
# 服务健康
curl -s http://127.0.0.1:8080/health | head -c 200

# 清 runner 隔离（会丢执行历史，不丢工作区）
pkill -f "remote-runner/bi[n]"
rm -rf ~/.local/share/sciencediscovery/remote-runner/runner-executions
# 之后在客户端里重新连接 runner

# 看一次 run 的分数序列
grep -o '"reward": [-0-9.]*' <run>/events.ndjson | head
```

## 7. 待办

1. **折叠选项对齐**：我们的 seed 0.8738 vs 同事 0.8897（同一序列、同一服务；单发请求能精确
   复现 0.8897），差异在候选的 seeds / templates / atom-confidence 组合，逐项对齐后即可给出
   "同种子、同预算"的严格对比。
2. **reflection_interval**：当前每轮都反思（1.5–2.7 min/轮），改 3 可再省 8–10 min/50 节点。
3. **seed-sweep 规模**：扫描 20 个单点 → 12 个，省 ~4 min，但起点可能略低，需要对照。
4. **常驻 worker**：若换到会保留进程的 runner（Docker 常驻型），`fold_worker=true` 可直接启用。
